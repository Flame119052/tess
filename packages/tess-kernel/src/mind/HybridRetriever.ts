import { contentWords } from "./ContextPolicy.ts";
import type { MemorySubject } from "../memory/MemoryStore.ts";
import type { TessDatabase } from "../storage/TessDatabase.ts";
import type { GraphFact, KnowledgeGraph } from "./KnowledgeGraph.ts";
import { ensureMindSchema } from "./schema.ts";
import { queryTimeWindow } from "./TimeExpressions.ts";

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
  /** Weight of memories from a period the query names ("on 25 May", "last week"); 0 turns it off. */
  readonly timeWeight: number;
}

export const sanitizeRetrievalSettings = (r: RetrievalSettings): RetrievalSettings => ({
  mode: r.mode === "fts" || r.mode === "vector" ? r.mode : "hybrid",
  rrfK: Math.max(1, Math.min(200, Number(r.rrfK) || 60)),
  vectorWeight: Math.max(0, Math.min(3, Number(r.vectorWeight) || 0)),
  ftsWeight: Math.max(0, Math.min(3, Number(r.ftsWeight) || 0)),
  episodicHalfLifeDays: Math.max(1, Math.min(3650, Number(r.episodicHalfLifeDays) || 120)),
  minRelevance: Math.max(0, Math.min(0.95, Number(r.minRelevance) || 0)),
  expandGraph: r.expandGraph !== false,
  timeWeight: Math.max(0, Math.min(3, Number(r.timeWeight ?? 1) || 0)),
});

export const DEFAULT_RETRIEVAL_SETTINGS: RetrievalSettings = {
  mode: "hybrid",
  // Tuned on the real-thread dev split: a sharper fusion that leans on exact words.
  rrfK: 15,
  vectorWeight: 1,
  ftsWeight: 1.5,
  episodicHalfLifeDays: 120,
  minRelevance: 0.5,
  expandGraph: true,
  timeWeight: 1,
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
  [
    ...new Set(
      (q.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []).filter(
        (w) => w.length > 1 || /^\d+$/.test(w),
      ),
    ),
  ]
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
/**
 * An absolute 0..1 relevance, comparable across queries (rank fusion is not). Word coverage of the
 * query, a mentioned graph entity, and bge-small cosine rescaled from its observed range
 * (unrelated pairs sit near 0.45, related ones near 0.7) each count; the strongest wins.
 */
function relevanceOf(input: {
  readonly text: string;
  readonly queryWords: ReadonlySet<string>;
  readonly entityNames: readonly string[];
  readonly cosine: number | null;
}): number {
  const textWords = contentWords(input.text);
  const covered = [...input.queryWords].filter((w) => textWords.has(w)).length;
  const coverage = input.queryWords.size ? covered / input.queryWords.size : 0;
  const norm = (t: string) =>
    ` ${t
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .trim()} `;
  const haystack = norm(input.text);
  const entityHit = input.entityNames.some((name) => haystack.includes(norm(name)));
  const semantic = input.cosine === null ? 0 : Math.min(1, Math.max(0, (input.cosine - 0.5) / 0.3));
  return Math.max(coverage > 0 ? 0.3 + 0.6 * coverage : 0, entityHit ? 0.75 : 0, semantic);
}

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

  /** Owner conversation history with assistant continuation detail excluded before the window limit. */
  conversationMemoryIds(subject: MemorySubject, limit = 100): string[] {
    const bounded = Number.isSafeInteger(limit) ? Math.max(1, Math.min(limit, 500)) : 100;
    return this.#db.sql
      .prepare(
        `SELECT m.id FROM memories m
         LEFT JOIN mind_memory_meta mm ON mm.memory_id = m.id
         WHERE m.subject = ? AND m.supersededBy IS NULL AND m.archived = 0
           AND COALESCE(mm.source, '') NOT LIKE '%:assistant'
           AND m.text NOT LIKE 'Tess (continued%'
           AND m.text NOT LIKE 'I (continued%'
         ORDER BY m.pinned DESC, m.created DESC, m.id LIMIT ?`,
      )
      .all(subject, bounded)
      .map((r) => String(r.id));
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

  /**
   * The turns said right before and after each hit in the same session: an answer often sits one
   * turn away from the words that match ("When?" … "Last Friday."). Each comes after its hit.
   */
  withNeighbors(
    memories: readonly RetrievedMemory[],
    input: { readonly subject: MemorySubject; readonly before: number; readonly after: number },
  ): RetrievedMemory[] {
    if (input.before <= 0 && input.after <= 0) return [...memories];
    const seen = new Set(memories.map((m) => m.id));
    const out: RetrievedMemory[] = [];
    const side = (op: "<" | ">", n: number, session: string, at: number) =>
      n <= 0
        ? []
        : this.#db.sql
            .prepare(
              `SELECT m.id, m.text, m.layer, m.subject, m.created, m.pinned, mm.event_at
               FROM mind_memory_meta mm JOIN memories m ON m.id=mm.memory_id
               WHERE mm.session_id=? AND mm.event_at ${op} ? AND m.subject=? AND m.archived=0
               AND m.supersededBy IS NULL ORDER BY mm.event_at ${op === "<" ? "DESC" : "ASC"} LIMIT ?`,
            )
            .all(session, at, input.subject, n);
    for (const hit of memories) {
      out.push(hit);
      const meta = this.#db.sql
        .prepare("SELECT session_id, event_at FROM mind_memory_meta WHERE memory_id=?")
        .get(hit.id);
      if (!meta?.session_id || meta.event_at === null || meta.event_at === undefined) continue;
      const session = String(meta.session_id);
      const at = Number(meta.event_at);
      const rows = [
        ...side("<", input.before, session, at).toReversed(),
        ...side(">", input.after, session, at),
      ];
      for (const r of rows) {
        const id = String(r.id);
        if (seen.has(id)) continue;
        seen.add(id);
        out.push({
          id,
          text: String(r.text),
          layer: String(r.layer),
          subject: String(r.subject) as MemorySubject,
          created: Number(r.created),
          eventAt: Number(r.event_at),
          pinned: r.pinned === 1,
          score: hit.score * 0.99,
          relevance: hit.relevance * 0.9,
          cosine: null,
          ftsRank: null,
        });
      }
    }
    return out;
  }

  /**
   * Two-pass retrieval for questions whose answer spans turns that share no words with it: the top
   * hits of the first pass move the query toward them (Rocchio on stored vectors, plus their
   * words), and both passes are fused by rank. No model call.
   */
  retrieveWithFeedback(
    input: Parameters<HybridRetriever["retrieve"]>[0],
    feedback: { readonly hits: number; readonly weight: number },
  ): RetrievalResult {
    const first = this.retrieve(input);
    if (feedback.hits <= 0 || first.memories.length === 0) return first;
    const top = first.memories.slice(0, feedback.hits);
    let queryEmbedding = input.queryEmbedding;
    if (queryEmbedding) {
      const next = Float32Array.from(queryEmbedding);
      let n = 0;
      for (const r of this.#db.sql
        .prepare("SELECT embedding FROM memories WHERE id IN (SELECT value FROM json_each(?))")
        .all(JSON.stringify(top.map((m) => m.id)))) {
        if (!(r.embedding instanceof Uint8Array) || r.embedding.byteLength !== next.byteLength)
          continue;
        const v = new Float32Array(
          r.embedding.buffer.slice(
            r.embedding.byteOffset,
            r.embedding.byteOffset + r.embedding.byteLength,
          ),
        );
        for (let i = 0; i < next.length; i++) next[i]! += (feedback.weight * v[i]!) / top.length;
        n++;
      }
      if (n > 0) queryEmbedding = next;
    }
    const words = [...contentWords(top.map((m) => m.text).join(" "))].slice(0, 24).join(" ");
    const second = this.retrieve({ ...input, query: `${input.query} ${words}`, queryEmbedding });
    const fused = new Map<string, { m: RetrievedMemory; score: number }>();
    const k = 10;
    for (const [list, w] of [
      [first.memories, 1],
      [second.memories, 0.8],
    ] as const)
      list.forEach((m, i) => {
        const prev = fused.get(m.id);
        // Relevance stays the first pass's: the gate is about the question, not the expansion.
        fused.set(m.id, {
          m: prev?.m ?? m,
          score: (prev?.score ?? 0) + w / (k + i + 1),
        });
      });
    const limit = Math.max(1, Math.min(input.limit ?? 8, 100));
    return {
      ...first,
      memories: [...fused.values()]
        .sort((a, b) => b.score - a.score || a.m.id.localeCompare(b.m.id))
        .slice(0, limit)
        .map((x) => x.m),
      candidates: first.candidates + second.candidates,
    };
  }

  retrieve(input: {
    readonly query: string;
    readonly queryEmbedding?: Float32Array | undefined;
    readonly subject: MemorySubject;
    readonly limit?: number;
    readonly settings?: Partial<RetrievalSettings>;
    readonly now?: number;
    /** Left out before ranking, so a self-probe does not shift every other rank by one. */
    readonly excludeIds?: ReadonlySet<string>;
  }): RetrievalResult {
    const keep = (id: string) => !input.excludeIds?.has(id);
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
          .filter((r) => keep(String(r.id)))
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
        if (!(r.embedding instanceof Uint8Array) || !keep(String(r.id))) continue;
        const c = cosineBytes(input.queryEmbedding, r.embedding);
        cosines.set(String(r.id), c);
        scored.push({ id: String(r.id), c });
      }
      scored
        .sort((a, b) => b.c - a.c || a.id.localeCompare(b.id))
        .slice(0, 200)
        .forEach((s, i) => vectorRanks.set(s.id, i));
    }
    // A period the query names pulls in what was said then, ranked among itself by similarity.
    const windowRanks = new Map<string, number>();
    const period = settings.timeWeight > 0 ? queryTimeWindow(input.query, now) : null;
    if (period)
      this.#db.sql
        .prepare(
          `SELECT m.id FROM mind_memory_meta mm JOIN memories m ON m.id=mm.memory_id
           WHERE ${where} AND mm.event_at >= ? AND mm.event_at < ? LIMIT 400`,
        )
        .all(input.subject, period.from, period.to)
        .map((r) => String(r.id))
        .filter(keep)
        .toSorted(
          (a, b) =>
            (cosines.get(b) ?? 0) - (cosines.get(a) ?? 0) ||
            (ftsRanks.get(a)?.rank ?? 999) - (ftsRanks.get(b)?.rank ?? 999),
        )
        .forEach((id, i) => windowRanks.set(id, i));
    const ids = new Set([...ftsRanks.keys(), ...vectorRanks.keys(), ...windowRanks.keys()]);
    if (ids.size === 0) return { memories: [], facts, expandedTerms, candidates: 0 };
    const queryWords = contentWords(input.query);
    const entityNames = expandedTerms.map((t) => t.toLowerCase());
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
      const wRank = windowRanks.get(id);
      if (wRank !== undefined) score += settings.timeWeight / (settings.rrfK + wRank + 1);
      const eventAt = r.event_at === null || r.event_at === undefined ? null : Number(r.event_at);
      if (String(r.layer) === "episodic") {
        const ageDays = Math.max(0, now - (eventAt ?? Number(r.created))) / 86_400_000;
        score *= 0.85 + 0.15 * 0.5 ** (ageDays / settings.episodicHalfLifeDays);
      }
      score *= 1 + (r.pinned === 1 ? 0.1 : 0) + Number(r.confidence) * 0.02;
      const cosine = cosines.get(id) ?? null;
      const relevance = relevanceOf({ text: String(r.text), queryWords, entityNames, cosine });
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
