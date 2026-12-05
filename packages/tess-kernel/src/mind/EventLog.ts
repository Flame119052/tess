// @effect-diagnostics nodeBuiltinImport:off - synchronous kernel hashing cannot yield Effect values.
import * as NodeCrypto from "node:crypto";

import { redact } from "../memory/redact.ts";
import type { MemorySubject } from "../memory/MemoryStore.ts";
import type { TessDatabase } from "../storage/TessDatabase.ts";
import { ensureMindSchema, isSubject } from "./schema.ts";

export const MIND_EVENT_KINDS = [
  "awareness.activity",
  "turn.user",
  "turn.assistant",
  "signal.correction",
  "signal.repeat",
  "signal.cancel",
  "signal.failure",
  "signal.success",
  "voice.affect",
  "dream.run",
  "review.decision",
  "context.decision",
  "rsi.proposal",
] as const;
export type MindEventKind = (typeof MIND_EVENT_KINDS)[number];

/** Where a piece of knowledge came from. One provenance model for every mind subsystem. */
export interface MindProvenance {
  readonly source: "typed" | "voice" | "awareness" | "dream" | "tool" | "import" | "system";
  readonly sessionId?: string | undefined;
  readonly messageId?: string | undefined;
}

export interface MindEvent {
  readonly seq: number;
  readonly id: string;
  readonly at: number;
  readonly kind: MindEventKind;
  readonly subject: MemorySubject;
  readonly provenance: MindProvenance;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly hash: string;
}

const GENESIS = "0".repeat(64);
const MAX_PAYLOAD_BYTES = 8 * 1024;

const scrub = (value: unknown): unknown => {
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map(scrub);
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, scrub(v)]));
  return value;
};

const sha256 = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");

/** The chain covers ids and hashes only, never content, so erasing content never breaks it. */
const chainHash = (row: Record<string, unknown>, previous: string) =>
  sha256(
    JSON.stringify([
      row.id,
      row.at,
      row.kind,
      row.subject,
      row.source,
      row.session_id ?? null,
      row.message_id ?? null,
      row.payload_hash,
      previous,
    ]),
  );

/** Append-only, hash-chained log every mind subsystem writes to and the improvement loop reads. */
export class MindEventLog {
  readonly #db: TessDatabase;
  constructor(db: TessDatabase) {
    ensureMindSchema(db);
    this.#db = db;
  }

  append(input: {
    readonly kind: MindEventKind;
    readonly subject: MemorySubject;
    readonly provenance: MindProvenance;
    readonly payload: Readonly<Record<string, unknown>>;
    readonly at?: number;
  }): MindEvent {
    if (!(MIND_EVENT_KINDS as readonly string[]).includes(input.kind))
      throw new Error("Unknown mind event kind.");
    if (!isSubject(input.subject)) throw new Error("Invalid mind event subject.");
    const payloadText = JSON.stringify(scrub(input.payload));
    if (Buffer.byteLength(payloadText) > MAX_PAYLOAD_BYTES)
      throw new Error("Mind event payload is too large.");
    const id = NodeCrypto.randomUUID();
    const at = input.at ?? this.#db.now();
    const nonce = NodeCrypto.randomBytes(16).toString("hex");
    const payloadHash = sha256(`${nonce}:${payloadText}`);
    const previous =
      (this.#db.sql.prepare("SELECT hash FROM mind_log ORDER BY seq DESC LIMIT 1").get()?.hash as
        | string
        | undefined) ?? GENESIS;
    const row = {
      id,
      at,
      kind: input.kind,
      subject: input.subject,
      source: input.provenance.source,
      session_id: input.provenance.sessionId ?? null,
      message_id: input.provenance.messageId ?? null,
      payload_hash: payloadHash,
    };
    const hash = chainHash(row, previous);
    let seq: number;
    // A savepoint, not BEGIN, because callers often append inside their own transaction.
    this.#db.sql.exec("SAVEPOINT mind_log_append");
    try {
      const result = this.#db.sql
        .prepare(
          "INSERT INTO mind_log(id,at,kind,subject,source,session_id,message_id,payload_hash,previous,hash) VALUES(?,?,?,?,?,?,?,?,?,?)",
        )
        .run(
          id,
          at,
          input.kind,
          input.subject,
          row.source,
          row.session_id,
          row.message_id,
          payloadHash,
          previous,
          hash,
        );
      this.#db.sql
        .prepare("INSERT INTO mind_log_bodies(event_id,nonce,payload) VALUES(?,?,?)")
        .run(id, nonce, payloadText);
      this.#db.sql.exec("RELEASE mind_log_append");
      seq = Number(result.lastInsertRowid);
    } catch (error) {
      this.#db.sql.exec("ROLLBACK TO mind_log_append");
      this.#db.sql.exec("RELEASE mind_log_append");
      throw error;
    }
    return {
      seq,
      id,
      at,
      kind: input.kind,
      subject: input.subject,
      provenance: input.provenance,
      payload: JSON.parse(payloadText) as Record<string, unknown>,
      hash,
    };
  }

  list(
    input: {
      readonly kinds?: readonly MindEventKind[];
      readonly since?: number;
      readonly subject?: MemorySubject;
      readonly afterSeq?: number;
      readonly limit?: number;
    } = {},
  ): MindEvent[] {
    const kinds = input.kinds ?? [];
    return this.#db.sql
      .prepare(
        `SELECT l.*, b.payload FROM mind_log l LEFT JOIN mind_log_bodies b ON b.event_id = l.id
         WHERE l.seq > ? AND l.at >= ?
         AND (? = 0 OR l.kind IN (SELECT value FROM json_each(?)))
         AND (? IS NULL OR l.subject = ?)
         ORDER BY l.seq ASC LIMIT ?`,
      )
      .all(
        input.afterSeq ?? 0,
        input.since ?? 0,
        kinds.length,
        JSON.stringify(kinds),
        input.subject ?? null,
        input.subject ?? null,
        Math.max(1, Math.min(input.limit ?? 500, 5000)),
      )
      .map((row) => ({
        seq: Number(row.seq),
        id: String(row.id),
        at: Number(row.at),
        kind: String(row.kind) as MindEventKind,
        subject: String(row.subject) as MemorySubject,
        provenance: {
          source: String(row.source) as MindProvenance["source"],
          ...(row.session_id ? { sessionId: String(row.session_id) } : {}),
          ...(row.message_id ? { messageId: String(row.message_id) } : {}),
        },
        payload:
          row.payload === null
            ? { erased: true }
            : (JSON.parse(String(row.payload)) as Record<string, unknown>),
        hash: String(row.hash),
      }));
  }

  counts(since: number): Readonly<Record<string, number>> {
    return Object.fromEntries(
      this.#db.sql
        .prepare("SELECT kind, COUNT(*) AS n FROM mind_log WHERE at >= ? GROUP BY kind")
        .all(since)
        .map((row) => [String(row.kind), Number(row.n)]),
    );
  }

  /** Deletes event content in any of the sessions or the time range; the chain stays valid. */
  erase(input: {
    readonly sessionIds?: readonly string[];
    readonly subject?: string;
    readonly from?: number;
    readonly to?: number;
  }): number {
    const ranged = input.from !== undefined || input.to !== undefined;
    return Number(
      this.#db.sql
        .prepare(
          `DELETE FROM mind_log_bodies WHERE event_id IN (
             SELECT id FROM mind_log
             WHERE session_id IN (SELECT value FROM json_each(?))
             OR (? AND at >= ? AND at <= ?)
             OR (? IS NOT NULL AND subject = ?))`,
        )
        .run(
          JSON.stringify(input.sessionIds ?? []),
          ranged ? 1 : 0,
          input.from ?? 0,
          input.to ?? Number.MAX_SAFE_INTEGER,
          input.subject ?? null,
          input.subject ?? null,
        ).changes,
    );
  }

  /** Recomputes the chain; any edited or reordered row breaks it. */
  verify(): { readonly ok: boolean; readonly checked: number; readonly brokenAt?: number } {
    let previous = GENESIS;
    let checked = 0;
    for (const row of this.#db.sql.prepare("SELECT * FROM mind_log ORDER BY seq").iterate()) {
      const hash = chainHash(row, previous);
      if (row.previous !== previous || row.hash !== hash)
        return { ok: false, checked, brokenAt: Number(row.seq) };
      previous = hash;
      checked++;
    }
    return { ok: true, checked };
  }
}
