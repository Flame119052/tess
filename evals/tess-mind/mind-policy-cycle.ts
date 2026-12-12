// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- synchronous local eval code runs outside Effect.
// The server's mind-knob cycle (kernel PolicyTuner) on the sealed real-thread dev split: every
// message becomes a raw owner turn, probes are self-probes split by a salted hash, and the gate
// verdict is the one the server applies. Prints aggregates only, never text.
import * as NodeCrypto from "node:crypto";
import * as NodeUtil from "node:util";

import {
  DEFAULT_CONTEXT_POLICY,
  DEFAULT_RETRIEVAL_SETTINGS,
  DEFAULT_SELECTION_SETTINGS,
  policyNeighbors,
  policyProbeSet,
  policyVerdict,
  scorePolicyProbe,
  splitProbeIds,
  summarizePolicy,
  type PolicyProbe,
  type PolicySettings,
  type RetrievalCache,
} from "../../packages/tess-kernel/src/index.ts";
import { PRIVATE_ROOT, SEALED_REAL_THREADS_DEV, loadRealThreadIndex } from "./lib/realThreads.ts";

const { values } = NodeUtil.parseArgs({
  options: {
    embedder: { type: "string", default: "/Volumes/DellSSD/tess-models/bge-small-en-v1.5" },
    salt: { type: "string", default: "dev-cycle-1" },
  },
});

const index = await loadRealThreadIndex(SEALED_REAL_THREADS_DEV, values.embedder!);
try {
  // The loader tags imports as "import"; the server only probes raw typed or spoken turns.
  index.db.sql.exec("UPDATE mind_memory_meta SET source='typed'");
  const { probes, sessionOf } = policyProbeSet(index.db);
  const split = splitProbeIds(
    probes.map((p) => p.id),
    values.salt!,
    60,
  );
  const byId = new Map(probes.map((p) => [p.id, p]));
  const cheap = split.cheap.map((id) => byId.get(id)!);
  const gate = split.gate.map((id) => byId.get(id)!);
  const vectors = new Map<string, Float32Array>();
  for (const p of [...cheap, ...gate]) vectors.set(p.id, await index.embedder!.embedQuery(p.text));
  const cache: RetrievalCache = new Map();
  const score = (set: PolicyProbe[], settings: PolicySettings) =>
    summarizePolicy(
      set.map((probe) =>
        scorePolicyProbe({
          retriever: index.retriever,
          probe,
          queryEmbedding: vectors.get(probe.id),
          settings,
          sessionOf,
          cache,
        }),
      ),
    );
  const started = performance.now();
  const base = {
    contextPolicy: DEFAULT_CONTEXT_POLICY,
    retrieval: DEFAULT_RETRIEVAL_SETTINGS,
    selection: DEFAULT_SELECTION_SETTINGS,
  };
  const baseline = { cheap: score(cheap, base), gate: score(gate, base) };
  const fmt = (s: ReturnType<typeof score>) =>
    `voice ${s.voice.hits}/${s.voice.n} off ${s.voice.offThread} ${Math.round(s.voice.bytes / Math.max(1, s.voice.n))}B | ` +
    `chat ${s.chat.hits}/${s.chat.n} off ${s.chat.offThread} ${Math.round(s.chat.bytes / Math.max(1, s.chat.n))}B`;
  const rows = policyNeighbors(base).map((v) => {
    const c = score(cheap, v);
    const cv = policyVerdict(baseline.cheap, c, "cheap");
    const g = cv.accepted ? score(gate, v) : null;
    const verdict = g ? policyVerdict(baseline.gate, g, "gate") : cv;
    return {
      variant: v.label,
      cheap: fmt(c),
      gate: g ? fmt(g) : "-",
      delta: +verdict.delta.toFixed(2),
      kept: Boolean(g) && verdict.accepted,
      why: verdict.reasons.join("; "),
    };
  });
  console.log(
    JSON.stringify(
      {
        probes: { eligible: probes.length, cheap: cheap.length, gate: gate.length },
        seal: NodeCrypto.createHash("sha256")
          .update(JSON.stringify([values.salt, split]))
          .digest("hex")
          .slice(0, 12),
        baseline: { cheap: fmt(baseline.cheap), gate: fmt(baseline.gate) },
        ms: Math.round(performance.now() - started),
      },
      null,
      1,
    ),
  );
  console.table(rows);
  console.error(`private root ${PRIVATE_ROOT}; nothing written`);
} finally {
  index.close();
}
