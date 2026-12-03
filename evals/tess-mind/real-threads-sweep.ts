// Dev-split only: where the mind's real-thread recall is lost (ranking vs. budget vs. thresholds).
// It only ever loads the dev file, so tuning never sees the test split.
import * as NodeUtil from "node:util";

import {
  DEFAULT_CONTEXT_POLICY,
  DEFAULT_RETRIEVAL_SETTINGS,
  sanitizeContextPolicy,
} from "../../packages/tess-kernel/src/index.ts";
import { PRIVATE_ROOT, loadRealThreadIndex, mindProbe, summarize } from "./lib/realThreads.ts";

const { values } = NodeUtil.parseArgs({
  options: {
    embedder: { type: "string", default: "/Volumes/DellSSD/tess-models/bge-small-en-v1.5" },
  },
});
const index = await loadRealThreadIndex(
  `${PRIVATE_ROOT}/sealed/real-threads-v2-dev.json`,
  values.embedder!,
);
try {
  const table: Record<string, Record<string, number>> = {};
  for (const rrfK of [5, 15, 30, 60])
    for (const [ftsWeight, vectorWeight] of [
      [1, 1],
      [1.5, 1],
      [1, 1.5],
    ] as const) {
      const firsts: number[] = [];
      for (const p of index.set.probes) {
        const r = index.retriever.retrieve({
          query: p.text,
          queryEmbedding: await index.embedder!.embedQuery(p.text),
          subject: "owner",
          limit: 12,
          settings: {
            ...DEFAULT_RETRIEVAL_SETTINGS,
            rrfK,
            ftsWeight,
            vectorWeight,
            minRelevance: 0,
          },
          now: p.at,
        });
        firsts.push(r.memories.findIndex((m) => index.threadOf.get(m.id) === p.thread));
      }
      const at = (k: number) => firsts.filter((f) => f >= 0 && f < k).length / firsts.length;
      table[`k${rrfK} f${ftsWeight} v${vectorWeight}`] = {
        "hit@1": at(1),
        "hit@2": at(2),
        "hit@4": at(4),
        "hit@6": at(6),
        "hit@12": at(12),
      };
    }
  console.table(table);

  const rows: Record<string, unknown>[] = [];
  const modes = [
    ...[
      [240, 75],
      [260, 65],
    ].map(([b, i]) => ({ mode: "voice" as const, b: b!, i: i!, n: 4 })),
    ...[
      [600, 150, 4],
      [600, 120, 5],
      [700, 140, 5],
    ].map(([b, i, n]) => ({ mode: "chat" as const, b: b!, i: i!, n: n! })),
  ];
  for (const [rrfK, ftsWeight] of [
    [60, 1],
    [15, 1.5],
    [30, 1.5],
  ] as const)
    for (const retrievalMin of [0.5])
      for (const minRel of [0.55, 0.5])
        for (const m of modes) {
          const mem = DEFAULT_CONTEXT_POLICY.slots.memories;
          const knobs = sanitizeContextPolicy({
            ...DEFAULT_CONTEXT_POLICY,
            slots: {
              ...DEFAULT_CONTEXT_POLICY.slots,
              memories: {
                ...mem,
                minRelevance: minRel,
                maxItems: m.n,
                ...(m.mode === "voice"
                  ? { voiceBytes: m.b, voiceItemBytes: m.i }
                  : { textBytes: m.b, textItemBytes: m.i }),
              },
            },
          });
          const results = [];
          for (const p of index.set.probes)
            results.push(
              await mindProbe(index, p, {
                mode: m.mode,
                knobs,
                retrieval: {
                  ...DEFAULT_RETRIEVAL_SETTINGS,
                  minRelevance: retrievalMin,
                  rrfK,
                  ftsWeight,
                },
              }),
            );
          const sum = summarize(results);
          rows.push({
            mode: m.mode,
            rrf: `${rrfK}/${ftsWeight}`,
            minRel,
            slot: `${m.b}/${m.i}/${m.n}`,
            hit: +sum.sameThreadHitRate.toFixed(3),
            off: +sum.offThreadPerTurn.toFixed(2),
            bytes: sum.meanBytes,
            empty: +sum.emptyRate.toFixed(2),
          });
        }
  console.table(
    rows.sort(
      (a, b) => String(a.mode).localeCompare(String(b.mode)) || Number(b.hit) - Number(a.hit),
    ),
  );
} finally {
  index.close();
}
