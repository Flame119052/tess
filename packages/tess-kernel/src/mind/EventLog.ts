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
    const previous =
      (this.#db.sql.prepare("SELECT hash FROM mind_events ORDER BY seq DESC LIMIT 1").get()
        ?.hash as string | undefined) ?? GENESIS;
    const body = JSON.stringify([
      id,
      at,
      input.kind,
      input.subject,
      input.provenance.source,
      input.provenance.sessionId ?? null,
      input.provenance.messageId ?? null,
      payloadText,
      previous,
    ]);
    const hash = NodeCrypto.createHash("sha256").update(body).digest("hex");
    const result = this.#db.sql
      .prepare(
        "INSERT INTO mind_events(id,at,kind,subject,source,session_id,message_id,payload,previous,hash) VALUES(?,?,?,?,?,?,?,?,?,?)",
      )
      .run(
        id,
        at,
        input.kind,
        input.subject,
        input.provenance.source,
        input.provenance.sessionId ?? null,
        input.provenance.messageId ?? null,
        payloadText,
        previous,
        hash,
      );
    return {
      seq: Number(result.lastInsertRowid),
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
        `SELECT * FROM mind_events WHERE seq > ? AND at >= ?
         AND (? = 0 OR kind IN (SELECT value FROM json_each(?)))
         AND (? IS NULL OR subject = ?)
         ORDER BY seq ASC LIMIT ?`,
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
        payload: JSON.parse(String(row.payload)) as Record<string, unknown>,
        hash: String(row.hash),
      }));
  }

  counts(since: number): Readonly<Record<string, number>> {
    return Object.fromEntries(
      this.#db.sql
        .prepare("SELECT kind, COUNT(*) AS n FROM mind_events WHERE at >= ? GROUP BY kind")
        .all(since)
        .map((row) => [String(row.kind), Number(row.n)]),
    );
  }

  /** Recomputes the chain; any edited or reordered row breaks it. */
  verify(): { readonly ok: boolean; readonly checked: number; readonly brokenAt?: number } {
    let previous = GENESIS;
    let checked = 0;
    for (const row of this.#db.sql.prepare("SELECT * FROM mind_events ORDER BY seq").iterate()) {
      const body = JSON.stringify([
        row.id,
        row.at,
        row.kind,
        row.subject,
        row.source,
        row.session_id ?? null,
        row.message_id ?? null,
        row.payload,
        previous,
      ]);
      const hash = NodeCrypto.createHash("sha256").update(body).digest("hex");
      if (row.previous !== previous || row.hash !== hash)
        return { ok: false, checked, brokenAt: Number(row.seq) };
      previous = hash;
      checked++;
    }
    return { ok: true, checked };
  }
}
