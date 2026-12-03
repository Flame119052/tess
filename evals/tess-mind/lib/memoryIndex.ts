// Builds a throwaway Tess memory index (the real kernel MemoryStore + HybridRetriever) from a
// benchmark haystack, and runs Tess's reader prompt over what retrieval returns.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { TessEmbedder } from "../../../apps/server/src/tess/mind/TessEmbedder.ts";
import {
  HybridRetriever,
  KnowledgeGraph,
  MemoryStore,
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
}

export interface BuiltIndex {
  readonly db: TessDatabase;
  readonly memory: MemoryStore;
  readonly retriever: HybridRetriever;
  readonly graph: KnowledgeGraph;
  readonly keyOf: Map<string, HaystackItem>;
  readonly embedMs: number;
  readonly dir: string;
  close(): void;
}

const TMP_ROOT = process.env.TESS_EVAL_TMP ?? "/Volumes/DellSSD/tess-bench/tmp";

export async function buildIndex(
  items: readonly HaystackItem[],
  embedder: TessEmbedder | null,
): Promise<BuiltIndex> {
  NodeFS.mkdirSync(TMP_ROOT, { recursive: true });
  const dir = NodeFS.mkdtempSync(NodePath.join(TMP_ROOT ?? NodeOS.tmpdir(), "idx-"));
  const db = new TessDatabase(dir);
  const memory = new MemoryStore(db);
  const graph = new KnowledgeGraph(db);
  const retriever = new HybridRetriever(db, graph);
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
      retriever.setMeta(id, { eventAt: item.at, sessionId: item.group, source: "import" });
      keyOf.set(id, item);
      ids.push(id);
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
  return {
    db,
    memory,
    retriever,
    graph,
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
): Promise<{ items: { memory: RetrievedMemory; item: HaystackItem }[]; ms: number }> {
  const started = performance.now();
  const queryEmbedding = mode !== "fts" && embedder ? await embedder.embedQuery(query) : undefined;
  const result = index.retriever.retrieve({
    query,
    queryEmbedding,
    subject: "owner",
    limit: k,
    now,
    settings: { mode, minRelevance: 0 },
  });
  return {
    items: result.memories.map((memory) => ({ memory, item: index.keyOf.get(memory.id)! })),
    ms: performance.now() - started,
  };
}

const fmtDate = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace("T", " ");

export const READER_SYSTEM = `You are Tess, answering a question using your memory of past conversations with the user.
Memories are dated excerpts. Rules:
- Use only the memories. If they do not contain the answer, say "I don't know".
- When memories conflict, the most recent one is current; older values are history.
- For time questions, compute from the dates shown and today's date.
Write at most three short notes about the relevant memories, then a final line starting with "Answer:" giving a concise answer.`;

export async function readAnswer(
  reader: ModelEndpoint,
  input: {
    question: string;
    today: number;
    memories: readonly { text: string; at: number }[];
    usage?: UsageLedger;
    privateData?: boolean;
    maxContextChars?: number;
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
      { role: "system", content: READER_SYSTEM },
      {
        role: "user",
        content: `Today: ${fmtDate(input.today)}\nMemories:\n${lines.join("\n") || "(none)"}\n\nQuestion: ${input.question}`,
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
