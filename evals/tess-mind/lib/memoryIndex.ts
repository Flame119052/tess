// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- synchronous local eval code runs outside Effect.
// Builds a throwaway Tess memory index (the real kernel MemoryStore + HybridRetriever) from a
// benchmark haystack, and runs Tess's reader prompt over what retrieval returns.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { TessEmbedder } from "../../../apps/server/src/tess/mind/TessEmbedder.ts";
import type { TessReranker } from "../../../apps/server/src/tess/mind/TessReranker.ts";
import {
  expandQueryLexicon,
  extractPreferences,
  HybridRetriever,
  KnowledgeGraph,
  MemoryStore,
  OwnerModel,
  PREFERENCE_SCOPE_NAMES,
  PREFERENCE_SCOPES,
  scopesFor,
  TessDatabase,
  type RetrievalMode,
  type RetrievedMemory,
} from "../../../packages/tess-kernel/src/index.ts";
import { chat, type ModelEndpoint, type UsageLedger } from "./model.ts";

export interface HaystackItem {
  readonly key: string;
  readonly text: string;
  readonly at: number;
  readonly group: string;
  /** The conversation session, for neighbor expansion; defaults to `group`. */
  readonly session?: string;
  /** Evidence ids this memory covers when it holds several turns; defaults to [`group`]. */
  readonly groups?: readonly string[];
  /** What the user said, for write-time preference extraction. */
  readonly userText?: string;
}

export interface BuiltIndex {
  readonly db: TessDatabase;
  readonly memory: MemoryStore;
  readonly retriever: HybridRetriever;
  readonly graph: KnowledgeGraph;
  readonly owner: OwnerModel;
  readonly scopeVectors: Float32Array[] | null;
  readonly keyOf: Map<string, HaystackItem>;
  readonly embedMs: number;
  readonly dir: string;
  close(): void;
}

const TMP_ROOT = process.env.TESS_EVAL_TMP ?? "/Volumes/DellSSD/tess-bench/tmp";

export async function buildIndex(
  items: readonly HaystackItem[],
  embedder: TessEmbedder | null,
  options: { readonly preferences?: boolean } = {},
): Promise<BuiltIndex> {
  NodeFS.mkdirSync(TMP_ROOT, { recursive: true });
  const dir = NodeFS.mkdtempSync(NodePath.join(TMP_ROOT ?? NodeOS.tmpdir(), "idx-"));
  const db = new TessDatabase(dir);
  const memory = new MemoryStore(db);
  const graph = new KnowledgeGraph(db);
  const retriever = new HybridRetriever(db, graph);
  const owner = new OwnerModel(db);
  const stated: { id: string; statement: string }[] = [];
  const keyOf = new Map<string, HaystackItem>();
  const ids: string[] = [];
  db.sql.exec("PRAGMA synchronous=OFF");
  {
    for (const item of items) {
      const id = memory.remember({
        text: item.text,
        kind: "episodic",
        scope: "bench",
        provenance: item.group,
        subject: "owner",
      });
      retriever.setMeta(id, {
        eventAt: item.at,
        sessionId: item.session ?? item.group,
        messageId: item.key,
        source: "import",
      });
      keyOf.set(id, item);
      ids.push(id);
      // The same write-time extraction TessMindService.ingestTurn runs on each owner turn.
      if (options.preferences && item.userText)
        for (const preference of extractPreferences(item.userText)) {
          const observed = owner.observePreference({
            preference,
            subject: "owner",
            evidence: [id],
            confidence: 0.75,
          });
          if (observed.change !== "ignored")
            stated.push({ id: observed.trait.id, statement: observed.trait.statement });
        }
    }
  }
  let embedMs = 0;
  if (embedder) {
    const started = performance.now();
    const stored = ids.map((id) =>
      String(db.sql.prepare("SELECT text FROM memories WHERE id=?").get(id)?.text ?? ""),
    );
    const vectors = await embedder.embedPassages(stored);
    db.transaction(() => vectors.forEach((v, i) => retriever.setEmbedding(ids[i]!, v)));
    embedMs = performance.now() - started;
  }
  let scopeVectors: Float32Array[] | null = null;
  if (embedder && stated.length > 0) {
    scopeVectors = await embedder.embedPassages(
      PREFERENCE_SCOPE_NAMES.map((n) => PREFERENCE_SCOPES[n]!),
    );
    const vectors = await embedder.embedPassages(stated.map((p) => p.statement));
    stated.forEach((p, i) =>
      owner.setScope(p.id, scopesFor(p.statement, vectors[i], scopeVectors), vectors[i]),
    );
  }
  return {
    db,
    memory,
    retriever,
    graph,
    owner,
    scopeVectors,
    keyOf,
    embedMs,
    dir,
    close() {
      db.close();
      NodeFS.rmSync(dir, { recursive: true, force: true });
    },
  };
}

export async function retrieveTop(
  index: BuiltIndex,
  embedder: TessEmbedder | null,
  query: string,
  mode: RetrievalMode,
  k: number,
  now: number,
  options: {
    readonly neighbors?: readonly [number, number];
    readonly feedback?: { readonly hits: number; readonly weight: number };
    /** Retrieve `pool` candidates, then keep the cross-encoder's top `k`. */
    readonly rerank?: { readonly model: TessReranker; readonly pool: number };
    readonly timeWeight?: number;
  } = {},
): Promise<{ items: { memory: RetrievedMemory; item: HaystackItem }[]; ms: number }> {
  const started = performance.now();
  const queryEmbedding = mode !== "fts" && embedder ? await embedder.embedQuery(query) : undefined;
  const retrievalQuery = [query, expandQueryLexicon(query)].filter(Boolean).join(" ");
  const result = index.retriever.retrieveWithFeedback(
    {
      query: retrievalQuery,
      queryEmbedding,
      subject: "owner",
      limit: options.rerank ? Math.max(k, options.rerank.pool) : k,
      now,
      settings: { mode, minRelevance: 0, timeWeight: options.timeWeight ?? 1 },
    },
    options.feedback ?? { hits: 0, weight: 0 },
  );
  let ranked = result.memories;
  if (options.rerank) {
    const scores = await options.rerank.model.score(
      query,
      ranked.map((m) => m.text),
    );
    ranked = ranked
      .map((m, i) => ({ m, s: scores[i]! }))
      .toSorted((a, b) => b.s - a.s)
      .slice(0, k)
      .map((x) => x.m);
  }
  const [before, after] = options.neighbors ?? [0, 0];
  const memories = index.retriever.withNeighbors(ranked, {
    subject: "owner",
    before,
    after,
  });
  return {
    items: memories.map((memory) => ({ memory, item: index.keyOf.get(memory.id)! })),
    ms: performance.now() - started,
  };
}

/** The production preferences slot's pick for this question: scope-matched, gated at 0.55. */
export async function statedPreferences(
  index: BuiltIndex,
  embedder: TessEmbedder | null,
  query: string,
  limit: number,
): Promise<{ text: string; at: number }[]> {
  const queryEmbedding = embedder ? await embedder.embedQuery(query) : undefined;
  return index.owner
    .relevantPreferences({
      subject: "owner",
      query,
      queryScopes: scopesFor(query, queryEmbedding, index.scopeVectors),
      queryEmbedding,
      limit,
    })
    .filter((p) => p.relevance >= 0.55)
    .map((p) => ({ text: p.trait.statement, at: p.trait.lastSeen }));
}

const fmtDate = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace("T", " ");

export const READER_SYSTEM = `You are Tess, answering a question using your memory of past conversations with the user.
Memories are dated excerpts. Rules:
- Use only the memories. If they do not contain the answer, say "I don't know".
- When memories conflict, the most recent one is current; older values are history.
- For time questions, compute from the dates shown and today's date.
Write at most three short notes about the relevant memories, then a final line starting with "Answer:" giving a concise answer.`;

/** v2, tuned on the dev splits only: personal recommendations, counts across sessions, updates. */
export const READER_SYSTEM_V2 = `You are Tess, answering a question using your memory of past conversations with the user.
Memories are dated excerpts, oldest first. Rules:
- Check the question's premise against the memories first: if it names a role, place, item or event the memories describe differently or never mention, say the information is not enough and what you do remember.
- For a factual question, use only the memories. If they do not hold the answer, say "I don't know".
- When memories disagree, the most recent one is current; say the current value, not the history.
- For time questions, compute from the dates shown (and dates in parentheses) and today's date; show the arithmetic in a note.
- For "how many" or "list" questions, go through every memory, count each distinct item once, and name them.
- For a suggestion, recommendation or advice, never answer "I don't know": give the suggestion, built on what the memories say about this user (their things, past experiences, successes, likes and constraints), and name the detail you used.
Write at most four short notes about the relevant memories, then a final line starting with "Answer:" giving a concise answer.`;

/** v3: v2's factual discipline plus cautious memory-anchored inference for open-domain questions. */
export const READER_SYSTEM_V3 = `You are Tess, answering a question using your memory of past conversations with the user.
Memories are dated excerpts, oldest first. Rules:
- Check the question's premise against the memories first: if it names a role, place, item or event the memories describe differently or never mention, say the information is not enough and what you do remember.
- For a factual question, the memories control the facts. Use general knowledge only to interpret what a memory already says (for example an abbreviation, demonym, category membership, or an obvious implication); make clear when you are inferring.
- When memories disagree, the most recent one is current; say the current value, not the history.
- For time questions, compute from the dates shown (and dates in parentheses) and today's date; show the arithmetic in a note.
- For "how many" or "list" questions, go through every memory, count each distinct item once, and name them.
- For open-ended, inference, suggestion, recommendation or advice questions, never answer "I don't know" when the memories give partial evidence: synthesize that evidence with cautious general knowledge, name the memory detail you used, and mark the inference as an inference.
- Do not invent personal facts or use general knowledge as a substitute for a missing remembered fact.
Write at most four short notes about the relevant memories, then a final line starting with "Answer:" giving a concise answer.`;

export async function readAnswer(
  reader: ModelEndpoint,
  input: {
    question: string;
    today: number;
    memories: readonly { text: string; at: number }[];
    usage?: UsageLedger;
    privateData?: boolean;
    maxContextChars?: number;
    /** Standing preferences the user stated, from the preferences slot. */
    preferences?: readonly { text: string; at: number }[];
    reader?: "v1" | "v2" | "v3";
  },
): Promise<{ answer: string; raw: string; promptTokens: number; ms: number }> {
  const ordered = input.memories.toSorted((a, b) => a.at - b.at);
  let budget = input.maxContextChars ?? 16_000;
  const lines: string[] = [];
  for (const m of ordered) {
    const line = `[${fmtDate(m.at)}] ${m.text.slice(0, 1600)}`;
    if (line.length > budget) break;
    lines.push(line);
    budget -= line.length;
  }
  const result = await chat(
    reader,
    [
      {
        role: "system",
        content:
          input.reader === "v3"
            ? READER_SYSTEM_V3
            : input.reader === "v2"
              ? READER_SYSTEM_V2
              : READER_SYSTEM,
      },
      {
        role: "user",
        content: `Today: ${fmtDate(input.today)}\n${
          input.preferences?.length
            ? `Preferences the user stated:\n${input.preferences.map((p) => `- ${p.text}`).join("\n")}\n`
            : ""
        }Memories:\n${lines.join("\n") || "(none)"}\n\nQuestion: ${input.question}`,
      },
    ],
    { maxTokens: 320, usage: input.usage, privateData: input.privateData },
  );
  const match = result.text.match(/Answer:\s*([\s\S]*)$/i);
  return {
    answer: (match ? match[1]! : result.text).trim(),
    raw: result.text,
    promptTokens: result.promptTokens,
    ms: result.ms,
  };
}
