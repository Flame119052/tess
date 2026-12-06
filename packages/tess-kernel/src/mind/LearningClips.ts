// @effect-diagnostics extendsNativeError:off nodeBuiltinImport:off - standalone node:sqlite store has no Effect runtime.
import * as NodeCrypto from "node:crypto";

import type { TessDatabase } from "../storage/TessDatabase.ts";
import { ensureMindSchema } from "./schema.ts";

/**
 * What a stored clip is for, which is also how hard it is to learn from: a call she missed or a
 * call she answered when she should not have teaches more than one that already worked.
 */
export type LearningClipKind = "miss" | "false_call" | "call";

export interface LearningClip {
  readonly id: string;
  readonly momentId: string;
  readonly kind: LearningClipKind;
  /** Scene the moment happened in, so the retrain can keep the set diverse across scenes. */
  readonly sceneState: string;
  readonly value: number;
  readonly at: number;
}

/** §4 caps learning clips by value, not age. Rows carry a 3 s clip's identity, not its audio. */
export const DEFAULT_LEARNING_CLIP_ROWS = 256;

const HARDNESS: Readonly<Record<LearningClipKind, number>> = {
  miss: 1,
  false_call: 1,
  call: 0.5,
};

/**
 * The retrain stub: it keeps what a future name-head retrain should listen to, inside a hard row
 * cap, and keeps no audio at all. Audio arrives with the retrain, behind the same budget, so the
 * store's bounds are already the ones that will hold it.
 */
export class LearningClips {
  readonly #db: TessDatabase;
  readonly #maxRows: number;
  constructor(db: TessDatabase, options: { readonly maxRows?: number } = {}) {
    ensureMindSchema(db);
    this.#db = db;
    this.#maxRows = Math.max(1, options.maxRows ?? DEFAULT_LEARNING_CLIP_ROWS);
  }

  /**
   * Records one moment worth learning from. The same moment is recorded once: a repeated call and
   * the reaction to it are two envelopes over one utterance.
   */
  record(input: {
    readonly momentId: string;
    readonly kind: LearningClipKind;
    readonly sceneState: string;
    readonly at?: number;
    /** Where it sat in the day's outcomes, for recency inside the cap. */
    readonly recent?: number;
  }): LearningClip | null {
    const momentId = input.momentId.trim().slice(0, 160);
    if (!momentId) return null;
    const existing = this.#db.sql
      .prepare("SELECT id FROM mind_clips WHERE moment_id=?")
      .get(momentId);
    if (existing) return null;
    const at = input.at ?? this.#db.now();
    const value =
      HARDNESS[input.kind] * Math.max(0, Math.min(1, input.recent ?? 1)) +
      (input.kind === "miss" || input.kind === "false_call" ? 0.25 : 0);
    const clip: LearningClip = {
      id: NodeCrypto.randomUUID(),
      momentId,
      kind: input.kind,
      sceneState: input.sceneState.slice(0, 40),
      value: Number(value.toFixed(3)),
      at,
    };
    // Called from inside the dream's own transaction, so the insert and its eviction stay plain
    // statements: this store never opens a transaction of its own.
    this.#db.sql
      .prepare(
        "INSERT INTO mind_clips(id, moment_id, kind, scene_state, value, at) VALUES(?,?,?,?,?,?)",
      )
      .run(clip.id, clip.momentId, clip.kind, clip.sceneState, clip.value, clip.at);
    this.#evict();
    return clip;
  }

  /** The lowest-value rows go first, and only then the oldest of those. */
  #evict() {
    const count = Number(
      this.#db.sql.prepare("SELECT COUNT(*) AS n FROM mind_clips").get()?.n ?? 0,
    );
    const over = count - this.#maxRows;
    if (over <= 0) return;
    this.#db.sql
      .prepare(
        `DELETE FROM mind_clips WHERE id IN (
           SELECT id FROM mind_clips ORDER BY value ASC, at ASC LIMIT ?
         )`,
      )
      .run(over);
  }

  /** What a retrain would listen to now, hardest first. */
  pending(limit = 64): LearningClip[] {
    return this.#db.sql
      .prepare(
        "SELECT id, moment_id, kind, scene_state, value, at FROM mind_clips ORDER BY value DESC, at DESC LIMIT ?",
      )
      .all(Math.max(1, Math.min(limit, this.#maxRows)))
      .map((r) => ({
        id: String(r.id),
        momentId: String(r.moment_id),
        kind: String(r.kind) as LearningClipKind,
        sceneState: String(r.scene_state),
        value: Number(r.value),
        at: Number(r.at),
      }));
  }

  get size(): number {
    return Number(this.#db.sql.prepare("SELECT COUNT(*) AS n FROM mind_clips").get()?.n ?? 0);
  }

  get maxRows(): number {
    return this.#maxRows;
  }

  /** How many rows sit inside an inclusive millisecond range, for what an erase would remove. */
  countInRange(input: { readonly from?: number; readonly to?: number }): number {
    const from = input.from ?? 0;
    const to = input.to ?? Number.MAX_SAFE_INTEGER;
    return Number(
      this.#db.sql
        .prepare("SELECT COUNT(*) AS n FROM mind_clips WHERE at >= ? AND at <= ?")
        .get(from, to)?.n ?? 0,
    );
  }

  /** Drops rows outside an inclusive millisecond range, for erasing a stretch of time. */
  eraseTimeRange(input: { readonly from?: number; readonly to?: number }): number {
    if (input.from === undefined && input.to === undefined) return 0;
    const from = input.from ?? 0;
    const to = input.to ?? Number.MAX_SAFE_INTEGER;
    const before = this.size;
    this.#db.sql.prepare("DELETE FROM mind_clips WHERE at >= ? AND at <= ?").run(from, to);
    return before - this.size;
  }

  clear(): number {
    const before = this.size;
    this.#db.sql.prepare("DELETE FROM mind_clips").run();
    return before;
  }
}
