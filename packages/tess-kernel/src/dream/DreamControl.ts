// @effect-diagnostics nodeBuiltinImport:off - standalone kernel storage runs outside Effect services.
import * as NodeCrypto from "node:crypto";
import { containsSecretLike } from "../memory/redact.ts";
import type { TessDatabase } from "../storage/TessDatabase.ts";

export interface DreamSettings {
  readonly enabled: boolean;
  readonly allowRemote: boolean;
  readonly idleMs: number;
  readonly intervalMs: number;
  readonly dailyInputBytes: number;
  readonly outputTokens: number;
}

const bounded = (value: number, min: number, max: number) =>
  Number.isSafeInteger(value) && value >= min && value <= max;
const day = (now: number) => Math.floor(now / 86_400_000);

export class DreamControl {
  readonly #db: TessDatabase;
  constructor(db: TessDatabase) {
    this.#db = db;
  }

  get() {
    const row = this.#db.sql.prepare("SELECT * FROM dream_settings WHERE singleton=1").get();
    if (!row) throw new Error("Dream settings unavailable.");
    const now = this.#db.now();
    const active = row.active_id !== null && Number(row.lease_until) > now;
    return {
      settings: {
        enabled: row.enabled === 1,
        allowRemote: row.allow_remote === 1,
        idleMs: Number(row.idle_ms),
        intervalMs: Number(row.interval_ms),
        dailyInputBytes: Number(row.daily_input_bytes),
        outputTokens: Number(row.output_tokens),
      },
      status: active ? "running" : row.active_id !== null ? "interrupted" : String(row.last_status),
      usedInputBytes: Number(row.budget_day) === day(now) ? Number(row.used_input_bytes) : 0,
      lastStarted: row.last_started === null ? null : Number(row.last_started),
      lastModel: row.last_model === null ? null : String(row.last_model),
    };
  }

  update(settings: DreamSettings) {
    if (
      !bounded(settings.idleMs, 60_000, 86_400_000) ||
      !bounded(settings.intervalMs, 60_000, 604_800_000) ||
      !bounded(settings.dailyInputBytes, 1000, 10_000_000) ||
      !bounded(settings.outputTokens, 64, 8192)
    ) {
      throw new Error("Invalid dream settings.");
    }
    this.#db.transaction(() =>
      this.#db.sql
        .prepare(`UPDATE dream_settings SET enabled=?,allow_remote=?,idle_ms=?,interval_ms=?,
      daily_input_bytes=?,output_tokens=? WHERE singleton=1`)
        .run(
          Number(settings.enabled),
          Number(settings.allowRemote),
          settings.idleMs,
          settings.intervalMs,
          settings.dailyInputBytes,
          settings.outputTokens,
        ),
    );
    return this.get();
  }

  claim(input: {
    readonly inputBytes: number;
    readonly model: string;
    readonly remote: boolean;
    readonly machineIdleMs: number;
    readonly sessionIdleMs: number;
  }) {
    if (
      !bounded(input.inputBytes, 1, 10_000_000) ||
      !Number.isFinite(input.machineIdleMs) ||
      !Number.isFinite(input.sessionIdleMs) ||
      !input.model.trim() ||
      input.model.length > 500 ||
      containsSecretLike(input.model)
    )
      throw new Error("Invalid dream reservation.");
    return this.#db.transaction(() => {
      const current = this.get();
      const now = this.#db.now();
      if (!current.settings.enabled) throw new Error("Dreaming is disabled.");
      if (input.remote && !current.settings.allowRemote)
        throw new Error("Remote dreaming is disabled.");
      if (
        input.machineIdleMs < current.settings.idleMs ||
        input.sessionIdleMs < current.settings.idleMs
      )
        throw new Error("Not idle.");
      if (current.status === "running") throw new Error("A dream is already running.");
      if (current.lastStarted !== null && now - current.lastStarted < current.settings.intervalMs)
        throw new Error("Dream rate limit.");
      if (current.usedInputBytes + input.inputBytes > current.settings.dailyInputBytes)
        throw new Error("Dream budget exhausted.");
      const id = NodeCrypto.randomUUID();
      this.#db.sql
        .prepare(`UPDATE dream_settings SET active_id=?,lease_until=?,last_started=?,last_status='running',
        last_model=?,budget_day=?,used_input_bytes=? WHERE singleton=1`)
        .run(
          id,
          now + 1_800_000,
          now,
          input.model.trim(),
          day(now),
          current.usedInputBytes + input.inputBytes,
        );
      return { id, outputTokens: current.settings.outputTokens };
    });
  }

  cancel() {
    return this.#db.transaction(() => {
      const result = this.#db.sql
        .prepare(
          "UPDATE dream_settings SET active_id=NULL,lease_until=NULL,last_status='cancelled' WHERE singleton=1 AND active_id IS NOT NULL",
        )
        .run();
      return result.changes > 0;
    });
  }

  finish(id: string, outcome: "completed" | "failed" | "cancelled", model?: string) {
    this.#db.transaction(() => {
      const result = this.#db.sql
        .prepare(
          "UPDATE dream_settings SET active_id=NULL,lease_until=NULL,last_status=?,last_model=COALESCE(?,last_model) WHERE singleton=1 AND active_id=?",
        )
        .run(outcome, model ?? null, id);
      if (!result.changes) throw new Error("Dream lease changed.");
    });
  }
}
