// @effect-diagnostics extendsNativeError:off nodeBuiltinImport:off - this standalone node:sqlite package has no Effect runtime.
import * as NodeCrypto from "node:crypto";

import type { TessDatabase } from "../storage/TessDatabase.ts";
import { ensureMindSchema } from "./schema.ts";

export type MindReviewSystem =
  | "dream"
  | "graph"
  | "skill"
  | "trait"
  | "context-policy"
  | "retrieval"
  | "persona"
  | "proactivity"
  | "scene-decision"
  | "rsi"
  | "scratch";
export type MindReviewStatus = "pending" | "applied" | "accepted" | "rejected" | "rolled_back";
export type MindReviewDecision = "accept" | "reject" | "rollback";

export interface MindReviewEntry {
  readonly id: string;
  readonly created: number;
  readonly system: MindReviewSystem;
  readonly refId: string;
  readonly summary: string;
  readonly before: string | null;
  readonly after: string | null;
  readonly evidence: readonly string[];
  readonly actor: string;
  readonly status: MindReviewStatus;
  readonly decided: number | null;
  readonly reason: string | null;
  readonly revision: number;
}

/** How a subsystem applies or reverses one of its own automatic changes. Runs inside the journal's transaction. */
export interface MindReviewHandler {
  readonly apply?: (refId: string) => void;
  readonly revert: (refId: string) => void;
}

export class MindReviewConflict extends Error {}

const row = (r: Record<string, unknown>): MindReviewEntry => ({
  id: String(r.id),
  created: Number(r.created),
  system: String(r.system) as MindReviewSystem,
  refId: String(r.ref_id),
  summary: String(r.summary),
  before: r.before === null ? null : String(r.before),
  after: r.after === null ? null : String(r.after),
  evidence: JSON.parse(String(r.evidence)) as string[],
  actor: String(r.actor),
  status: String(r.status) as MindReviewStatus,
  decided: r.decided === null ? null : Number(r.decided),
  reason: r.reason === null ? null : String(r.reason),
  revision: Number(r.revision),
});

/**
 * One review journal for every automatic change Tess makes to herself: dream consolidation,
 * graph edits, skills, inferred traits, policy knobs and accepted RSI proposals. Each entry can
 * be accepted, rejected, or rolled back; the owning subsystem performs the actual reversal.
 */
export class MindReviewJournal {
  readonly #db: TessDatabase;
  readonly #handlers = new Map<MindReviewSystem, MindReviewHandler>();
  constructor(db: TessDatabase) {
    ensureMindSchema(db);
    this.#db = db;
  }

  register(system: MindReviewSystem, handler: MindReviewHandler) {
    this.#handlers.set(system, handler);
  }

  record(input: {
    readonly system: MindReviewSystem;
    readonly refId: string;
    readonly summary: string;
    readonly before?: string | null;
    readonly after?: string | null;
    readonly evidence: readonly string[];
    readonly actor: string;
    readonly status: "pending" | "applied";
  }): MindReviewEntry {
    const id = NodeCrypto.randomUUID();
    this.#db.sql
      .prepare(
        "INSERT INTO mind_reviews(id,created,system,ref_id,summary,before,after,evidence,actor,status) VALUES(?,?,?,?,?,?,?,?,?,?)",
      )
      .run(
        id,
        this.#db.now(),
        input.system,
        input.refId,
        input.summary.slice(0, 600),
        input.before ?? null,
        input.after ?? null,
        JSON.stringify(input.evidence.slice(0, 50)),
        input.actor,
        input.status,
      );
    return this.get(id)!;
  }

  /** The latest entry a subsystem filed for one of its own changes, by that subsystem's id. */
  find(system: MindReviewSystem, refId: string): MindReviewEntry | null {
    const r = this.#db.sql
      .prepare(
        "SELECT * FROM mind_reviews WHERE system=? AND ref_id=? ORDER BY created DESC, revision DESC LIMIT 1",
      )
      .get(system, refId);
    return r ? row(r) : null;
  }

  get(id: string): MindReviewEntry | null {
    const r = this.#db.sql.prepare("SELECT * FROM mind_reviews WHERE id=?").get(id);
    return r ? row(r) : null;
  }

  list(
    input: {
      readonly status?: MindReviewStatus;
      readonly system?: MindReviewSystem;
      readonly limit?: number;
    } = {},
  ) {
    return this.#db.sql
      .prepare(
        "SELECT * FROM mind_reviews WHERE (? IS NULL OR status=?) AND (? IS NULL OR system=?) ORDER BY created DESC, id LIMIT ?",
      )
      .all(
        input.status ?? null,
        input.status ?? null,
        input.system ?? null,
        input.system ?? null,
        Math.max(1, Math.min(input.limit ?? 100, 1000)),
      )
      .map(row);
  }

  decide(input: {
    readonly id: string;
    readonly decision: MindReviewDecision;
    readonly expectedRevision: number;
    readonly reason?: string;
  }): MindReviewEntry {
    return this.#db.transaction(() => {
      const entry = this.get(input.id);
      if (!entry) throw new MindReviewConflict("Review entry not found.");
      if (entry.revision !== input.expectedRevision)
        throw new MindReviewConflict("Review entry changed since it was read.");
      const handler = this.#handlers.get(entry.system);
      if (!handler) throw new MindReviewConflict(`No handler for ${entry.system} changes.`);
      const next = transition(entry.status, input.decision);
      if (next === null)
        throw new MindReviewConflict(`Cannot ${input.decision} a ${entry.status} change.`);
      if (input.decision === "accept" && entry.status === "pending") handler.apply?.(entry.refId);
      if (input.decision !== "accept" && entry.status !== "pending") handler.revert(entry.refId);
      this.#db.sql
        .prepare(
          "UPDATE mind_reviews SET status=?, decided=?, reason=?, revision=revision+1 WHERE id=? AND revision=?",
        )
        .run(next, this.#db.now(), input.reason ?? null, entry.id, entry.revision);
      return this.get(entry.id)!;
    });
  }

  counts(since: number): Readonly<Record<MindReviewStatus, number>> {
    const base: Record<MindReviewStatus, number> = {
      pending: 0,
      applied: 0,
      accepted: 0,
      rejected: 0,
      rolled_back: 0,
    };
    for (const r of this.#db.sql
      .prepare("SELECT status, COUNT(*) AS n FROM mind_reviews WHERE created >= ? GROUP BY status")
      .all(since))
      base[String(r.status) as MindReviewStatus] = Number(r.n);
    return base;
  }
}

function transition(from: MindReviewStatus, decision: MindReviewDecision): MindReviewStatus | null {
  if (decision === "accept") return from === "pending" || from === "applied" ? "accepted" : null;
  if (decision === "reject") return from === "pending" || from === "applied" ? "rejected" : null;
  return from === "accepted" || from === "applied" ? "rolled_back" : null;
}
