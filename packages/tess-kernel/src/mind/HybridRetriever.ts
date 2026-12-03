import type { MemorySubject } from "../memory/MemoryStore.ts";
import type { TessDatabase } from "../storage/TessDatabase.ts";
import type { GraphFact, KnowledgeGraph } from "./KnowledgeGraph.ts";
import { ensureMindSchema } from "./schema.ts";

export type RetrievalMode = "fts" | "vector" | "hybrid";

/** Retrieval knobs; the improvement loop may tune these, only through the sealed gate. */
export interface RetrievalSettings {
  readonly mode: RetrievalMode;
  readonly rrfK: number;
  readonly vectorWeight: number;
  readonly ftsWeight: number;
  readonly episodicHalfLifeDays: number;
  readonly minRelevance: number;
  readonly expandGraph: boolean;
}

export const DEFAULT_RETRIEVAL_SETTINGS: RetrievalSettings = {
  mode: "hybrid",
  rrfK: 60,
  vectorWeight: 1,
  ftsWeight: 1,
  episodicHalfLifeDays: 120,
  minRelevance: 0.5,
  expandGraph: true,
};

export interface RetrievedMemory {
  readonly id: string;
  readonly text: string;
  readonly layer: string;
  readonly subject: MemorySubject;
  readonly created: number;
  readonly eventAt: number | null;
  readonly pinned: boolean;
  /** Fused rank score, only meaningful for ordering within one query. */
  readonly score: number;
  /** Absolute 0..1 relevance used for thresholds: cosine when available, else a BM25 proxy. */
  readonly relevance: number;
  readonly cosine: number | null;
  readonly ftsRank: number | null;
}

export interface RetrievalResult {
  readonly memories: readonly RetrievedMemory[];
  readonly facts: readonly GraphFact[];
  readonly expandedTerms: readonly string[];
  readonly candidates: number;
}

const ftsQuery = (q: string) =>
  [...new Set((q.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []).filter((w) => w.length > 1))]
    .slice(0, 40)
    .map((s) => `"${s}"`)
    .join(" OR ");

function cosineBytes(query: Float32Array, bytes: Uint8Array) {
  if (query.byteLength !== bytes.byteLength) return 0;
  const view = new Float32Array(
    bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  );
  let dot = 0;
  let a = 0;
  let b = 0;
  for (let i = 0; i < query.length; i++) {
    const q = query[i]!;
    const v = view[i]!;
    dot += q * v;
    a += q * q;
    b += v * v;
  }
  return a && b ? dot / Math.sqrt(a * b) : 0;
}

/**
 * Hybrid memory retrieval: FTS5 BM25 and local-embedding cosine fused with reciprocal rank,
 * then recency-weighted for episodes, filtered by subject, supersession and archive state,
 * and expanded through the knowledge graph for entities the query names.
 */
export class HybridRetriever {
  readonly #db: TessDatabase;
  readonly #graph: KnowledgeGraph | undefined;
  constructor(db: TessDatabase, graph?: KnowledgeGraph) {
    ensureMindSchema(db);
    this.#db = db;
    this.#graph = graph;
  }

  setEmbedding(memoryId: string, vector: Float32Array) {
    if (!vector.length || !vector.every(Number.isFinite)) throw new Error("Invalid embedding.");
    this.#db.sql
      .prepare("UPDATE memories SET embedding=? WHERE id=?")
      .run(Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength), memoryId);
  }

  /** Memories that still need an embedding, oldest first (for idle backfill). */
  missingEmbeddings(limit = 64): { id: string; text: string }[] {
    return this.#db.sql
      .prepare(
        "SELECT id, text FROM memories WHERE embedding IS NULL AND archived=0 AND supersededBy IS NULL ORDER BY created LIMIT ?",
      )
      .all(limit)
      .map((r) => ({ id: String(r.id), text: String(r.text) }));
  }

  setMeta(
    memoryId: string,
    meta: {
      readonly eventAt?: number | null;
      readonly validFrom?: number | null;
      readonly sessionId?: string | null;
      readonly messageId?: string | null;
      readonly source?: string;
    },
  ) {
    this.#db.sql
      .prepare(
        `INSERT INTO mind_memory_meta(memory_id,event_at,valid_from,session_id,message_id,source,last_confirmed)
         VALUES(?,?,?,?,?,?,?) ON CONFLICT(memory_id) DO UPDATE SET event_at=excluded.event_at,
         valid_from=excluded.valid_from, session_id=excluded.session_id, message_id=excluded.message_id,
         source=excluded.source`,
      )
      .run(
        memoryId,
        meta.eventAt ?? null,
        meta.validFrom ?? meta.eventAt ?? null,
        meta.sessionId ?? null,
        meta.messageId ?? null,
        meta.source ?? "unknown",
        this.#db.now(),
      );
  }

  retrieve(input: {
    readonly query: string;
    readonly queryEmbedding?: Float32Array | undefined;
    readonly subject: MemorySubject;
    readonly limit?: number;
    readonly settings?: Partial<RetrievalSettings>;
    readonly now?: number;
  }): RetrievalResult {
    const settings = { ...DEFAULT_RETRIEVAL_SETTINGS, ...input.settings };
    const limit = Math.max(1, Math.min(input.limit ?? 8, 100));
    const now = input.now ?? this.#db.now();

    const mentioned =
      settings.expandGraph && this.#graph
        ? this.#graph.mentionedIn(input.query, input.subject)
        : [];
    const expandedTerms = mentioned.map((e) => e.name);
    const facts = mentioned.flatMap((e) => this.#graph!.factsAbout(e.id)).slice(0, 8);

    const where = "m.subject=? AND m.archived=0 AND m.supersededBy IS NULL";
    const ftsRanks = new Map<string, { rank: number; bm25: number }>();
    if (settings.mode !== "vector") {
      const q = ftsQuery([input.query, ...expandedTerms].join(" "));
      if (q) {
        this.#db.sql
          .prepare(
            `SELECT m.id, bm25(memory_fts) AS s FROM memory_fts JOIN memories m ON m.rowid=memory_fts.rowid
             WHERE memory_fts MATCH ? AND ${where} ORDER BY s LIMIT 200`,
          )
          .all(q, input.subject)
          .forEach((r, i) => ftsRanks.set(String(r.id), { rank: i, bm25: -Number(r.s) }));
      }
    }
    const cosines = new Map<string, number>();
    const vectorRanks = new Map<string, number>();
    if (settings.mode !== "fts" && input.queryEmbedding) {
      const scored: { id: string; c: number }[] = [];
      for (const r of this.#db.sql
        .prepare(
          `SELECT m.id, m.embedding FROM memories m WHERE ${where} AND m.embedding IS NOT NULL`,
        )
        .iterate(input.subject)) {
        if (!(r.embedding instanceof Uint8Array)) continue;
        const c = cosineBytes(input.queryEmbedding, r.embedding);
        cosines.set(String(r.id), c);
        scored.push({ id: String(r.id), c });
      }
      scored
        .sort((a, b) => b.c - a.c || a.id.localeCompare(b.id))
        .slice(0, 200)
        .forEach((s, i) => vectorRanks.set(s.id, i));
    }
    const ids = new Set([...ftsRanks.keys(), ...vectorRanks.keys()]);
    if (ids.size === 0) return { memories: [], facts, expandedTerms, candidates: 0 };
    const maxBm25 = Math.max(1e-9, ...[...ftsRanks.values()].map((v) => v.bm25));
    const rows = this.#db.sql
      .prepare(
        `SELECT m.id, m.text, m.layer, m.subject, m.created, m.pinned, m.confidence, mm.event_at
         FROM memories m LEFT JOIN mind_memory_meta mm ON mm.memory_id=m.id
         WHERE m.id IN (SELECT value FROM json_each(?))`,
      )
      .all(JSON.stringify([...ids]));
    const results = rows.map((r) => {
      const id = String(r.id);
      const fts = ftsRanks.get(id);
      const vRank = vectorRanks.get(id);
      let score = 0;
      if (fts) score += settings.ftsWeight / (settings.rrfK + fts.rank + 1);
      if (vRank !== undefined) score += settings.vectorWeight / (settings.rrfK + vRank + 1);
      const eventAt = r.event_at === null || r.event_at === undefined ? null : Number(r.event_at);
      if (String(r.layer) === "episodic") {
        const ageDays = Math.max(0, now - (eventAt ?? Number(r.created))) / 86_400_000;
        score *= 0.85 + 0.15 * 0.5 ** (ageDays / settings.episodicHalfLifeDays);
      }
      score *= 1 + (r.pinned === 1 ? 0.1 : 0) + Number(r.confidence) * 0.02;
      const cosine = cosines.get(id) ?? null;
      const bm25Rel = fts ? 0.35 + 0.45 * (fts.bm25 / maxBm25) : 0;
      const relevance =
        cosine === null ? bm25Rel : Math.min(1, Math.max(cosine, 0) + (fts ? 0.05 : 0));
      return {
        id,
        text: String(r.text),
        layer: String(r.layer),
        subject: String(r.subject) as MemorySubject,
        created: Number(r.created),
        eventAt,
        pinned: r.pinned === 1,
        score,
        relevance,
        cosine,
        ftsRank: fts?.rank ?? null,
      } satisfies RetrievedMemory;
    });
    return {
      memories: results
        .filter((m) => m.relevance >= settings.minRelevance || m.pinned)
        .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
        .slice(0, limit),
      facts,
      expandedTerms,
      candidates: ids.size,
    };
  }
}
