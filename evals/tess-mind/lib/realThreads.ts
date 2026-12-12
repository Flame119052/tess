// oxlint-disable effecttsgo/node-builtin-import -- synchronous local eval code runs outside Effect.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { TessEmbedder } from "../../../apps/server/src/tess/mind/TessEmbedder.ts";
import {
  DEFAULT_CONTEXT_POLICY,
  DEFAULT_RETRIEVAL_SETTINGS,
  HybridRetriever,
  MemoryStore,
  TessDatabase,
  planContext,
  memoryCandidates,
  type ContextPolicyKnobs,
  type RetrievalSettings,
} from "../../../packages/tess-kernel/src/index.ts";

export const PRIVATE_ROOT = "/Volumes/DellSSD/tess-eval-private";
/** Tuning only ever reads the dev split; v1 is retired as contaminated and test is run once. */
export const SEALED_REAL_THREADS_DEV = `${PRIVATE_ROOT}/sealed/real-threads-v2-dev.json`;
/** Held out: read once, for the report, never for a decision. */
export const SEALED_REAL_THREADS_TEST = `${PRIVATE_ROOT}/sealed/real-threads-v2-test.json`;

export interface SealedSet {
  readonly version: 1;
  readonly createdAt: string;
  readonly memories: { id: string; thread: string; at: number; text: string }[];
  readonly probes: { id: string; thread: string; at: number; text: string }[];
}
export type Probe = SealedSet["probes"][number];

export interface RealThreadIndex {
  readonly set: SealedSet;
  readonly db: TessDatabase;
  readonly memory: MemoryStore;
  readonly retriever: HybridRetriever;
  readonly threadOf: ReadonlyMap<string, string>;
  readonly embedder: TessEmbedder | null;
  readonly close: () => void;
}

/** Verifies the seal, then indexes the scrubbed set in a throwaway database under PRIVATE_ROOT. */
export async function loadRealThreadIndex(
  sealedPath: string,
  embedderDir: string,
): Promise<RealThreadIndex> {
  const body = NodeFS.readFileSync(sealedPath, "utf8");
  const expected = NodeFS.readFileSync(`${sealedPath}.sha256`, "utf8").trim();
  if (NodeCrypto.createHash("sha256").update(body).digest("hex") !== expected)
    throw new Error("Sealed set changed since it was sealed.");
  const set = JSON.parse(body) as SealedSet;
  const tmp = NodeFS.mkdtempSync(NodePath.join(PRIVATE_ROOT, "run-"));
  const db = new TessDatabase(tmp);
  db.sql.exec("PRAGMA synchronous=OFF");
  const memory = new MemoryStore(db);
  const retriever = new HybridRetriever(db);
  const threadOf = new Map<string, string>();
  const ids: string[] = [];
  for (const m of set.memories) {
    if (!m.text.trim()) continue;
    const id = memory.remember({
      text: m.text,
      kind: "episodic",
      scope: "tess/owner",
      provenance: m.thread,
      subject: "owner",
    });
    retriever.setMeta(id, { eventAt: m.at, sessionId: m.thread, source: "import" });
    threadOf.set(id, m.thread);
    ids.push(id);
  }
  const embedder = NodeFS.existsSync(`${embedderDir}/tokenizer.json`)
    ? await TessEmbedder.load(embedderDir)
    : null;
  if (embedder) {
    const stored = ids.map((id) =>
      String(db.sql.prepare("SELECT text FROM memories WHERE id=?").get(id)?.text ?? ""),
    );
    const vectors = await embedder.embedPassages(stored);
    db.transaction(() => vectors.forEach((v, i) => retriever.setEmbedding(ids[i]!, v)));
  }
  return {
    set,
    db,
    memory,
    retriever,
    threadOf,
    embedder,
    close: () => {
      db.close();
      NodeFS.rmSync(tmp, { recursive: true, force: true });
    },
  };
}

export interface ProbeResult {
  readonly hit: boolean;
  readonly included: number;
  readonly offThread: number;
  readonly bytes: number;
  readonly ms: number;
  readonly reasons: Readonly<Record<string, number>>;
}

const queryVectors = new WeakMap<RealThreadIndex, Map<string, Float32Array>>();
async function queryVector(index: RealThreadIndex, probe: Probe) {
  let cache = queryVectors.get(index);
  if (!cache) queryVectors.set(index, (cache = new Map()));
  const hit = cache.get(probe.id);
  if (hit) return hit;
  const v = await index.embedder!.embedQuery(probe.text);
  cache.set(probe.id, v);
  return v;
}

/** One turn through the mind's retrieval and context policy, as the service runs it. */
export async function mindProbe(
  index: RealThreadIndex,
  probe: Probe,
  options: {
    readonly mode: "voice" | "chat";
    readonly knobs?: ContextPolicyKnobs;
    readonly retrieval?: RetrievalSettings;
  },
): Promise<ProbeResult> {
  const knobs = options.knobs ?? DEFAULT_CONTEXT_POLICY;
  const retrieval = options.retrieval ?? DEFAULT_RETRIEVAL_SETTINGS;
  const t = performance.now();
  const queryEmbedding =
    retrieval.mode !== "fts" && index.embedder ? await queryVector(index, probe) : undefined;
  const r = index.retriever.retrieve({
    query: probe.text,
    queryEmbedding,
    subject: "owner",
    limit: 8,
    settings: retrieval,
    now: probe.at,
  });
  const candidates = memoryCandidates({
    memories: r.memories,
    query: probe.text,
    mode: options.mode,
    knobs,
    subject: "owner",
  });
  const plan = planContext({
    mode: options.mode,
    turnSubject: "owner",
    isSessionStart: false,
    windowText: "",
    candidates,
    knobs,
    now: probe.at,
  });
  const reasons: Record<string, number> = { retrieved: r.memories.length };
  for (const d of plan.decisions) reasons[d.reason] = (reasons[d.reason] ?? 0) + 1;
  const threads = plan.includedIds.map((id) => index.threadOf.get(id));
  return {
    hit: threads.includes(probe.thread),
    included: plan.includedIds.length,
    offThread: threads.filter((x) => x !== probe.thread).length,
    bytes: plan.bytes,
    ms: performance.now() - t,
    reasons,
  };
}

export function summarize(results: readonly ProbeResult[]) {
  const n = Math.max(1, results.length);
  const reasons: Record<string, number> = {};
  for (const r of results)
    for (const [k, v] of Object.entries(r.reasons)) reasons[k] = (reasons[k] ?? 0) + v;
  return {
    sameThreadHitRate: results.filter((r) => r.hit).length / n,
    emptyRate: results.filter((r) => r.included === 0).length / n,
    offThreadPerTurn: results.reduce((a, r) => a + r.offThread, 0) / n,
    meanBytes: Math.round(results.reduce((a, r) => a + r.bytes, 0) / n),
    reasons,
  };
}
