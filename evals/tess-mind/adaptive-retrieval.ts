// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - synchronous local eval code runs outside Effect.
// Retrieval-only before/after for adaptive per-turn selection. No answer model runs: every number
// here is retrieval, selection, the context plan, and the latency they add. The dev split is for
// tuning; the held-out split is evaluated once with the settings dev chose, and never tuned on.
// Prints aggregates only, never message text.
import * as NodeUtil from "node:util";

import { TessReranker } from "../../apps/server/src/tess/mind/TessReranker.ts";
import {
  DEFAULT_CONTEXT_POLICY,
  DEFAULT_RETRIEVAL_SETTINGS,
  DEFAULT_SELECTION_SETTINGS,
  memoryCandidates,
  planContext,
  resolveQuery,
  sanitizeSelectionSettings,
  snippet,
  selectMemories,
  selectionForMode,
  selectionForSlot,
  SpeculativeRetrieval,
  type RetrievedMemory,
  type SelectionSettings,
} from "../../packages/tess-kernel/src/index.ts";
import {
  PRIVATE_ROOT,
  SEALED_REAL_THREADS_DEV,
  SEALED_REAL_THREADS_TEST,
  loadRealThreadIndex,
  type Probe,
  type RealThreadIndex,
} from "./lib/realThreads.ts";

const { values } = NodeUtil.parseArgs({
  options: {
    split: { type: "string", default: "dev" },
    embedder: { type: "string", default: "/Volumes/DellSSD/tess-models/bge-small-en-v1.5" },
    reranker: { type: "string", default: "/Volumes/DellSSD/tess-models/ms-marco-MiniLM-L-6-v2" },
    /** Dev-chosen settings JSON, required for a held-out run. */
    settings: { type: "string" },
    /** How wide the dev sweep is. */
    sweep: { type: "string", default: "full" },
    draftShare: { type: "string", default: "0.6" },
  },
});

type Mode = "voice" | "chat";

interface Arm {
  readonly label: string;
  readonly selection: SelectionSettings;
  readonly pool: "fixed" | "adaptive";
  readonly expand: boolean;
  readonly rerank: boolean;
}

interface Sample {
  readonly hit: boolean;
  readonly injected: number;
  readonly onThread: number;
  readonly offThread: number;
  readonly bytes: number;
  readonly planMs: number;
  readonly retrievalMs: number;
}

const percentile = (values: readonly number[], p: number) => {
  if (values.length === 0) return 0;
  const sorted = [...values].toSorted((a, b) => a - b);
  const at = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[at]!;
};

const mean = (values: readonly number[]) =>
  values.length === 0 ? 0 : values.reduce((a, b) => a + b, 0) / values.length;

/** The turns just before each probe in its own thread, for pronoun resolution. */
function recentTurnsOf(index: RealThreadIndex) {
  const byThread = new Map<string, { at: number; text: string }[]>();
  for (const m of index.set.memories) {
    const list = byThread.get(m.thread) ?? [];
    list.push({ at: m.at, text: m.text });
    byThread.set(m.thread, list);
  }
  for (const list of byThread.values()) list.sort((a, b) => a.at - b.at);
  return (probe: Probe) =>
    (byThread.get(probe.thread) ?? [])
      .filter((m) => m.at < probe.at)
      .slice(-4)
      .map((m) => m.text);
}

/** One turn's retrieval, from a query to the plan, measured the way the service runs it. */
function planTurn(input: {
  readonly index: RealThreadIndex;
  readonly probe: Probe;
  readonly mode: Mode;
  readonly arm: Arm;
  readonly pool: readonly RetrievedMemory[];
  readonly scores: ReadonlyMap<string, number> | null;
  readonly queryText: string;
}): Omit<Sample, "retrievalMs"> {
  const started = performance.now();
  const slot = DEFAULT_CONTEXT_POLICY.slots.memories;
  const modeSelection = selectionForSlot(input.mode, input.arm.selection, slot.maxItems);
  // The same trimming the plan will apply, so selection sees the bytes it is really spending.
  const whole = (input.mode === "voice" ? slot.voiceBytes : slot.textBytes) - 10;
  const item = input.mode === "voice" ? slot.voiceItemBytes : slot.textItemBytes;
  const trimBytes = Math.max(60, item > 0 ? Math.min(item, whole) : whole);
  const picked =
    input.arm.pool === "fixed"
      ? input.pool
      : selectMemories({
          candidates: input.pool.map((m) => ({
            id: m.id,
            text: m.text,
            relevance: m.relevance,
            score: m.score,
            rerank: input.scores?.get(m.id) ?? null,
            pinned: m.pinned,
            created: m.created,
            eventAt: m.eventAt,
          })),
          query: input.queryText,
          settings: modeSelection,
          bytesOf: (c) => Buffer.byteLength(snippet(c.text, input.queryText, trimBytes)),
          budgetBytes: input.mode === "voice" ? slot.voiceBytes : slot.textBytes,
        }).selected;
  const plan = planContext({
    mode: input.mode,
    turnSubject: "owner",
    isSessionStart: false,
    windowText: "",
    candidates: memoryCandidates({
      memories: picked,
      query: input.queryText,
      mode: input.mode,
      knobs: DEFAULT_CONTEXT_POLICY,
      subject: "owner",
    }),
    knobs: DEFAULT_CONTEXT_POLICY,
    now: input.probe.at,
  });
  const threads = plan.includedIds.map((id) => input.index.threadOf.get(id));
  const onThread = threads.filter((t) => t === input.probe.thread).length;
  return {
    hit: onThread > 0,
    injected: plan.includedIds.length,
    onThread,
    offThread: threads.filter((t) => t !== undefined && t !== input.probe.thread).length,
    bytes: plan.bytes,
    planMs: performance.now() - started,
  };
}

/** Query understanding plus the wide scan: everything a warm turn has already paid for. */
function gather(input: {
  readonly index: RealThreadIndex;
  readonly text: string;
  readonly probe: Probe;
  readonly arm: Arm;
  readonly mode: Mode;
  readonly vectors: ReadonlyMap<string, Float32Array>;
  readonly rerankScores: ReadonlyMap<string, ReadonlyMap<string, number>>;
  readonly recent: (probe: Probe) => readonly string[];
}) {
  const modeSelection = selectionForMode(input.mode, input.arm.selection);
  const queryText = input.arm.expand
    ? resolveQuery({
        query: input.text,
        recentTurns: input.recent(input.probe),
        now: input.probe.at,
        settings: modeSelection,
      }).text
    : input.text;
  const pool = input.index.retriever.retrieve({
    query: queryText,
    queryEmbedding: input.vectors.get(input.probe.id),
    subject: "owner",
    limit: input.arm.pool === "fixed" ? 8 : modeSelection.poolSize,
    settings: DEFAULT_RETRIEVAL_SETTINGS,
    now: input.probe.at,
    excludeIds: new Set([input.probe.id]),
  }).memories;
  return {
    queryText,
    pool,
    scores: input.arm.rerank ? (input.rerankScores.get(input.probe.id) ?? null) : null,
  };
}

/**
 * Runs the whole split for one arm. `speculate` reproduces the shipped path: retrieval runs on the
 * partial transcript, then the final turn reads the cache, so the number that matters is what the
 * final turn paid. Without it every turn is cold and the deadline is what caps it.
 */
async function run(
  index: RealThreadIndex,
  probes: readonly Probe[],
  mode: Mode,
  arm: Arm,
  input: {
    readonly vectors: ReadonlyMap<string, Float32Array>;
    readonly rerankScores: ReadonlyMap<string, ReadonlyMap<string, number>>;
    readonly recent: (probe: Probe) => readonly string[];
    readonly draftShare: number;
    readonly speculate: boolean;
  },
): Promise<{ samples: Sample[]; hits: number; misses: number }> {
  const cache = new SpeculativeRetrieval<{ pool: readonly RetrievedMemory[] }>({ minChars: 8 });
  const key = `${mode}|owner|${JSON.stringify(arm.selection)}`;
  const samples: Sample[] = [];
  let hits = 0;
  let misses = 0;

  for (const probe of probes) {
    const tokens = probe.text.split(/\s+/).filter(Boolean);
    const draft = tokens
      .slice(0, Math.max(3, Math.floor(tokens.length * input.draftShare)))
      .join(" ");
    if (input.speculate) {
      // While he is still speaking: this work is off the turn's clock.
      const early = gather({ ...input, index, text: draft, probe, arm, mode });
      cache.put(key, draft, { pool: early.pool }, probe.at);
    }
    const warm = input.speculate ? cache.get(key, probe.text, probe.at) : null;
    const started = performance.now();
    const turn = warm
      ? planTurn({
          index,
          probe,
          mode,
          arm,
          pool: warm.value.pool,
          scores: arm.rerank ? (input.rerankScores.get(probe.id) ?? null) : null,
          queryText: probe.text,
        })
      : (() => {
          const gathered = gather({ ...input, index, text: probe.text, probe, arm, mode });
          return planTurn({
            index,
            probe,
            mode,
            arm,
            pool: gathered.pool,
            scores: gathered.scores,
            queryText: gathered.queryText,
          });
        })();
    if (warm) hits++;
    else misses++;
    samples.push({ ...turn, retrievalMs: performance.now() - started });
  }
  return { samples, hits, misses };
}

function summarize(label: string, samples: readonly Sample[]) {
  const injected = samples.reduce((a, s) => a + s.injected, 0);
  const onThread = samples.reduce((a, s) => a + s.onThread, 0);
  return {
    arm: label,
    turns: samples.length,
    recall: +(samples.filter((s) => s.hit).length / Math.max(1, samples.length)).toFixed(3),
    precision: +(onThread / Math.max(1, injected)).toFixed(3),
    empty: +(samples.filter((s) => s.injected === 0).length / Math.max(1, samples.length)).toFixed(
      3,
    ),
    items: +mean(samples.map((s) => s.injected)).toFixed(2),
    offThreadPerTurn: +mean(samples.map((s) => s.offThread)).toFixed(2),
    bytes: Math.round(mean(samples.map((s) => s.bytes))),
    planP50: Math.round(
      percentile(
        samples.map((s) => s.planMs),
        50,
      ),
    ),
    planP95: Math.round(
      percentile(
        samples.map((s) => s.planMs),
        95,
      ),
    ),
    retrievalP50: Math.round(
      percentile(
        samples.map((s) => s.retrievalMs),
        50,
      ),
    ),
    retrievalP95: Math.round(
      percentile(
        samples.map((s) => s.retrievalMs),
        95,
      ),
    ),
  };
}

/** The production path from before this work: fixed k = 8, no reranker, no expansion. */
const BEFORE: Arm = {
  label: "before (fixed k=8)",
  selection: DEFAULT_SELECTION_SETTINGS,
  pool: "fixed",
  expand: false,
  rerank: false,
};

const adaptive = (selection: SelectionSettings): Arm => ({
  label: "after (adaptive)",
  selection: sanitizeSelectionSettings(selection),
  pool: "adaptive",
  expand: selection.queryExpansion,
  rerank: true,
});

async function score(
  index: RealThreadIndex,
  probes: readonly Probe[],
  mode: Mode,
  arm: Arm,
  shared: {
    readonly vectors: ReadonlyMap<string, Float32Array>;
    readonly rerankScores: ReadonlyMap<string, ReadonlyMap<string, number>>;
    readonly recent: (probe: Probe) => readonly string[];
    readonly draftShare: number;
  },
) {
  return summarize(
    arm.label,
    (await run(index, probes, mode, arm, { ...shared, speculate: false })).samples,
  );
}

const objective = (s: ReturnType<typeof summarize>) => s.recall - 0.02 * (1 - s.precision);

const splitPath = values.split === "test" ? SEALED_REAL_THREADS_TEST : SEALED_REAL_THREADS_DEV;
if (values.split === "test" && !values.settings)
  throw new Error("A held-out run needs the dev-chosen settings: pass --settings '<json>'.");

const index = await loadRealThreadIndex(splitPath, values.embedder!);
const close = index.close;
try {
  const probes = [...index.set.probes].toSorted((a, b) => a.id.localeCompare(b.id));
  const vectors = new Map<string, Float32Array>();
  if (index.embedder)
    for (const p of probes) vectors.set(p.id, await index.embedder.embedQuery(p.text));
  const recent = recentTurnsOf(index);

  // Cross-encoder scores are independent of the knobs, so they are computed once per probe over
  // the widest pool any arm will ask for, and reused by every variant.
  const reranker = await TessReranker.load(values.reranker!).catch(() => null);
  const rerankScores = new Map<string, Map<string, number>>();
  if (reranker) {
    const widest = selectionForMode("chat", DEFAULT_SELECTION_SETTINGS).poolSize;
    for (const probe of probes) {
      const pool = index.retriever.retrieve({
        query: probe.text,
        queryEmbedding: vectors.get(probe.id),
        subject: "owner",
        limit: widest,
        settings: DEFAULT_RETRIEVAL_SETTINGS,
        now: probe.at,
        excludeIds: new Set([probe.id]),
      });
      const raw = await reranker.score(
        probe.text,
        pool.memories.map((m) => m.text),
      );
      rerankScores.set(
        probe.id,
        new Map(pool.memories.map((m, i) => [m.id, 1 / (1 + Math.exp(-(raw[i] ?? 0)))])),
      );
    }
  }
  const shared = {
    vectors,
    rerankScores,
    recent,
    draftShare: Number(values.draftShare),
  };

  const out: Record<string, unknown> = {
    split: values.split,
    probes: probes.length,
    reranker: reranker !== null,
    before: {
      voice: await score(index, probes, "voice", BEFORE, shared),
      chat: await score(index, probes, "chat", BEFORE, shared),
    },
  };

  // Tuning happens on dev only, and only here.
  let chosen = sanitizeSelectionSettings(
    values.settings
      ? (JSON.parse(values.settings) as SelectionSettings)
      : DEFAULT_SELECTION_SETTINGS,
  );
  if (values.split === "dev" && !values.settings) {
    const floors = [0.45, 0.5, 0.55];
    const cutoffs = [0.1, 0.16, 0.24];
    const pools = values.sweep === "full" ? [40, 60] : [60];
    const rerankWeights = values.sweep === "full" ? [0.2, 0.35] : [0.35];
    const expansions = [true, false];
    const rows: {
      selection: SelectionSettings;
      voice: ReturnType<typeof summarize>;
      chat: ReturnType<typeof summarize>;
    }[] = [];
    for (const relevanceFloor of floors)
      for (const marginalCutoff of cutoffs)
        for (const poolSize of pools)
          for (const rerankWeight of rerankWeights)
            for (const queryExpansion of expansions) {
              const selection = sanitizeSelectionSettings({
                ...DEFAULT_SELECTION_SETTINGS,
                relevanceFloor,
                marginalCutoff,
                poolSize,
                rerankWeight,
                queryExpansion,
              });
              const arm = adaptive(selection);
              rows.push({
                selection,
                voice: await score(index, probes, "voice", arm, shared),
                chat: await score(index, probes, "chat", arm, shared),
              });
            }
    rows.sort(
      (a, b) => objective(b.voice) + objective(b.chat) - (objective(a.voice) + objective(a.chat)),
    );
    const best = rows[0]!;
    chosen = best.selection;
    out.sweep = {
      tried: rows.length,
      objective: "recall - 0.02 × (1 − precision), summed over both modes",
      top: rows.slice(0, 5).map((r) => ({
        relevanceFloor: r.selection.relevanceFloor,
        marginalCutoff: r.selection.marginalCutoff,
        poolSize: r.selection.poolSize,
        rerankWeight: r.selection.rerankWeight,
        queryExpansion: r.selection.queryExpansion,
        voice: `${r.voice.recall} / ${r.voice.precision}`,
        chat: `${r.chat.recall} / ${r.chat.precision}`,
      })),
      chosen: JSON.stringify(chosen),
    };
  }

  const after = adaptive(chosen);
  const afterVoice = await score(index, probes, "voice", after, shared);
  const afterChat = await score(index, probes, "chat", after, shared);
  out.after = { settings: chosen, voice: afterVoice, chat: afterChat };

  // What a turn pays for retrieval, measured two ways. Cold is the whole scan on the final text,
  // which the deadline caps. Warm is the shipped path: a partial transcript already ran the scan,
  // so the final turn only re-ranks and selects.
  const warmVoice = await run(index, probes, "voice", after, { ...shared, speculate: true });
  const warmChat = await run(index, probes, "chat", after, { ...shared, speculate: true });
  const latencyFor = (
    warm: Awaited<ReturnType<typeof run>>,
    cold: ReturnType<typeof summarize>,
    deadlineMs: number,
  ) => {
    const paid = summarize("warm", warm.samples);
    return {
      deadlineMs,
      // What the turn pays when the partial transcript already ran the scan.
      addedToFirstTokenP50: paid.retrievalP50,
      addedToFirstTokenP95: paid.retrievalP95,
      // What it pays with no draft at all, and what the deadline then caps it at.
      coldFallbackP50: cold.retrievalP50,
      coldFallbackP95: cold.retrievalP95,
      planOnlyP50: paid.planP50,
      cacheHitRate: +(warm.hits / Math.max(1, warm.hits + warm.misses)).toFixed(2),
    };
  };
  out.latency = {
    voice: latencyFor(warmVoice, afterVoice, 30),
    chat: latencyFor(warmChat, afterChat, 150),
    note: "addedToFirstToken is the whole warm turn as shipped; coldFallback is what a turn without a draft pays, which the deadline caps.",
  };
  out.privateRoot = PRIVATE_ROOT;
  console.log(JSON.stringify(out, null, 1));
} finally {
  close();
}
