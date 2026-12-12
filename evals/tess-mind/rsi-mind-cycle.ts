// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-date -- synchronous local eval runner script.
// One self-improvement cycle for the mind's context knobs, model in the loop, all local.
// The researcher sees only aggregate numbers, never message text. Variants are scored on half the
// sealed real-thread probes and gated on the other half; survivors are proposals, never applied.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeUtil from "node:util";

import {
  DEFAULT_CONTEXT_POLICY,
  DEFAULT_RETRIEVAL_SETTINGS,
  sanitizeContextPolicy,
  type ContextPolicyKnobs,
  type RetrievalSettings,
} from "../../packages/tess-kernel/src/index.ts";
import { chat, LOCAL_ANSWERER, newUsage } from "./lib/model.ts";
import {
  PRIVATE_ROOT,
  SEALED_REAL_THREADS_DEV,
  loadRealThreadIndex,
  mindProbe,
  summarize,
  type Probe,
  type RealThreadIndex,
} from "./lib/realThreads.ts";

const { values } = NodeUtil.parseArgs({
  options: {
    variants: { type: "string", default: "4" },
    embedder: { type: "string", default: "/Volumes/DellSSD/tess-models/bge-small-en-v1.5" },
    kill: { type: "string", default: `${PRIVATE_ROOT}/rsi-kill` },
  },
});
const MAX_VARIANTS = Math.min(6, Number(values.variants));

interface Variant {
  readonly rationale: string;
  readonly knobs: ContextPolicyKnobs;
  readonly retrieval: RetrievalSettings;
}

const objective = (s: ReturnType<typeof summarize>) =>
  s.sameThreadHitRate - 0.05 * s.offThreadPerTurn;

async function score(index: RealThreadIndex, probes: readonly Probe[], v: Variant) {
  const results = [];
  for (const p of probes)
    results.push(
      await mindProbe(index, p, { mode: "voice", knobs: v.knobs, retrieval: v.retrieval }),
    );
  return summarize(results);
}

const clampRetrieval = (r: Partial<RetrievalSettings>): RetrievalSettings => ({
  ...DEFAULT_RETRIEVAL_SETTINGS,
  minRelevance: Math.max(
    0.2,
    Math.min(0.95, Number(r.minRelevance ?? DEFAULT_RETRIEVAL_SETTINGS.minRelevance)),
  ),
  rrfK: Math.max(1, Math.min(200, Number(r.rrfK ?? 60))),
  vectorWeight: Math.max(0, Math.min(3, Number(r.vectorWeight ?? 1))),
  ftsWeight: Math.max(0, Math.min(3, Number(r.ftsWeight ?? 1))),
});

function parseVariants(text: string, base: Variant): Variant[] {
  const json = /\[[\s\S]*\]/.exec(text)?.[0];
  if (!json) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, MAX_VARIANTS).flatMap((item: Record<string, unknown>) => {
    const m = (item.memories ?? {}) as Record<string, number>;
    const knobs = sanitizeContextPolicy({
      ...base.knobs,
      // The byte budget is never the loop's to move, whatever the researcher proposes.
      voiceTotalBytes: base.knobs.voiceTotalBytes,
      slots: {
        ...base.knobs.slots,
        memories: {
          ...base.knobs.slots.memories,
          minRelevance: Number(m.minRelevance ?? base.knobs.slots.memories.minRelevance),
          maxItems: Number(m.maxItems ?? base.knobs.slots.memories.maxItems),
          voiceBytes: Number(m.voiceBytes ?? base.knobs.slots.memories.voiceBytes),
        },
      },
    });
    // The voice budget is a product constraint, not a knob the loop may trade away.
    if (knobs.voiceTotalBytes !== base.knobs.voiceTotalBytes) return [];
    return [
      {
        rationale: String(item.rationale ?? "").slice(0, 200),
        knobs,
        retrieval: clampRetrieval((item.retrieval ?? {}) as Partial<RetrievalSettings>),
      },
    ];
  });
}

const started = performance.now();
const usage = newUsage();
const index = await loadRealThreadIndex(SEALED_REAL_THREADS_DEV, values.embedder!);
const cheap = index.set.probes.filter((_, i) => i % 2 === 0);
const gate = index.set.probes.filter((_, i) => i % 2 === 1);
const base: Variant = {
  rationale: "current defaults",
  knobs: DEFAULT_CONTEXT_POLICY,
  retrieval: DEFAULT_RETRIEVAL_SETTINGS,
};
const ledger: Record<string, unknown>[] = [];
try {
  const baseCheap = await score(index, cheap, base);
  const baseGate = await score(index, gate, base);
  ledger.push({ type: "baseline", cheap: baseCheap, gate: baseGate });
  const brief = {
    task: "Tune Tess's voice-turn memory policy so more turns get a memory from the same conversation, without padding turns with unrelated ones.",
    hardLimits: {
      voiceTotalBytes: `${base.knobs.voiceTotalBytes} (fixed; never propose a change)`,
      "memories.maxItems": "0-8",
      "memories.voiceBytes": "0-400",
      "memories.minRelevance": "0-1",
      "retrieval.minRelevance": "0.2-0.95",
    },
    current: {
      voiceTotalBytes: base.knobs.voiceTotalBytes,
      memories: {
        minRelevance: base.knobs.slots.memories.minRelevance,
        maxItems: base.knobs.slots.memories.maxItems,
        voiceBytes: base.knobs.slots.memories.voiceBytes,
      },
      retrieval: {
        minRelevance: base.retrieval.minRelevance,
        rrfK: base.retrieval.rrfK,
        vectorWeight: base.retrieval.vectorWeight,
        ftsWeight: base.retrieval.ftsWeight,
      },
    },
    measured: baseCheap,
  };
  const proposal = await chat(
    LOCAL_ANSWERER,
    [
      {
        role: "system",
        content: "You propose configuration changes as JSON only. You cannot run anything.",
      },
      {
        role: "user",
        content: `${JSON.stringify(brief, null, 1)}\n\nReturn a JSON array of up to ${MAX_VARIANTS} variants, each {"rationale": string, "memories": {"minRelevance": number, "maxItems": number, "voiceBytes": number}, "retrieval": {"minRelevance": number, "rrfK": number, "vectorWeight": number, "ftsWeight": number}}. Never propose voiceTotalBytes: the byte budget is fixed.`,
      },
    ],
    { maxTokens: 900, temperature: 0.7, usage, privateData: true, cacheTag: "rsi-mind-v1" },
  );
  const variants = parseVariants(proposal.text, base);
  ledger.push({ type: "proposed", count: variants.length, rawChars: proposal.text.length });
  const accepted: unknown[] = [];
  for (const [i, v] of variants.entries()) {
    if (NodeFS.existsSync(values.kill!)) {
      ledger.push({ type: "kill_switch_stopped", afterVariants: i });
      break;
    }
    const c = await score(index, cheap, v);
    const entry: Record<string, unknown> = { type: "variant", i, rationale: v.rationale, cheap: c };
    if (objective(c) > objective(baseCheap)) {
      const g = await score(index, gate, v);
      entry.gate = g;
      // Acceptance uses the shipped voice total, which the loop may not change.
      entry.kept = objective(g) > objective(baseGate) && g.meanBytes <= base.knobs.voiceTotalBytes;
      if (entry.kept)
        accepted.push({
          rationale: v.rationale,
          contextPolicy: v.knobs,
          retrieval: v.retrieval,
          gateDelta: objective(g) - objective(baseGate),
          gate: g,
        });
    } else entry.kept = false;
    ledger.push(entry);
  }
  const wallMs = performance.now() - started;
  const record = {
    cycleAt: new Date().toISOString(),
    model: LOCAL_ANSWERER.name,
    probes: { cheap: cheap.length, gate: gate.length },
    usage,
    wallMs: Math.round(wallMs),
    accepted: accepted.length,
    costPerAccepted: accepted.length
      ? {
          tokens: Math.round((usage.promptTokens + usage.completionTokens) / accepted.length),
          wallMs: Math.round(wallMs / accepted.length),
          dollars: 0,
        }
      : null,
    // Proposals only: applying one is Krish's call, through the journaled settings route.
    proposals: accepted,
    ledger,
  };
  const body = JSON.stringify(record, null, 2);
  NodeFS.mkdirSync(`${PRIVATE_ROOT}/results`, { recursive: true, mode: 0o700 });
  const file = `${PRIVATE_ROOT}/results/rsi-mind-cycle-${Date.now()}.json`;
  NodeFS.writeFileSync(file, body, { mode: 0o400 });
  console.log(
    JSON.stringify(
      {
        ...record,
        ledger: ledger.map((e) => ({
          ...e,
          cheap: undefined,
          gate: undefined,
          hit: (e.cheap as { sameThreadHitRate?: number } | undefined)?.sameThreadHitRate,
          gateHit: (e.gate as { sameThreadHitRate?: number } | undefined)?.sameThreadHitRate,
        })),
        proposals: accepted.length,
      },
      null,
      1,
    ),
  );
  console.error(
    `wrote ${file} sha256 ${NodeCrypto.createHash("sha256").update(body).digest("hex").slice(0, 16)}`,
  );
} finally {
  index.close();
}
