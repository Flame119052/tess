// @effect-diagnostics nodeBuiltinImport:off - synchronous kernel hashing cannot yield Effect values.
import * as NodeCrypto from "node:crypto";

import type { TessDatabase } from "../storage/TessDatabase.ts";
import {
  DEFAULT_SELECTION_SETTINGS,
  sanitizeSelectionSettings,
  selectMemories,
  selectionForSlot,
  resolveQuery,
  type SelectionSettings,
} from "./AdaptiveRetrieval.ts";
import {
  memoryCandidates,
  planContext,
  sanitizeContextPolicy,
  type ContextPolicyKnobs,
} from "./ContextPolicy.ts";
import {
  sanitizeRetrievalSettings,
  type HybridRetriever,
  type RetrievalSettings,
  type RetrievedMemory,
} from "./HybridRetriever.ts";

/**
 * Self-probes for the mind's context knobs, built from the owner's own turns: each probe is one
 * raw turn used as the query, and a hit is any other raw turn from the same session reaching the
 * planned context. Only ids leave this module; text stays in the database it came from.
 */
export interface PolicyProbe {
  readonly id: string;
  readonly session: string;
  readonly text: string;
  readonly at: number;
  /** The turns just before it in the same session, for pronoun resolution. */
  readonly recent: readonly string[];
}

export interface PolicySettings {
  readonly contextPolicy: ContextPolicyKnobs;
  readonly retrieval: RetrievalSettings;
  readonly selection: SelectionSettings;
}

export interface PolicyVariant extends PolicySettings {
  readonly label: string;
}

export interface ModeScore {
  readonly n: number;
  readonly hits: number;
  readonly offThread: number;
  readonly bytes: number;
  /** Summed (prior − 0.5) over the memories this mode injected; zero until feedback exists. */
  readonly useful: number;
}

export interface PolicyScore {
  readonly voice: ModeScore;
  readonly chat: ModeScore;
}

export const MIN_GATE_PROBES = 20;
const MIN_SESSION_TURNS = 3;
const OFF_THREAD_PENALTY = 0.05;
/** One injected memory that feedback favours counts for a little less than one recalled turn. */
const USEFUL_WEIGHT = 0.5;
const RECENT_TURNS = 4;

export const policySettingsJson = (s: PolicySettings) =>
  JSON.stringify({
    contextPolicy: sanitizeContextPolicy(s.contextPolicy),
    retrieval: sanitizeRetrievalSettings(s.retrieval),
    selection: sanitizeSelectionSettings(s.selection ?? DEFAULT_SELECTION_SETTINGS),
  });

const promptText = (text: string) => text.replace(/^(typed|said):\s*/i, "");

/** Every raw owner turn that has enough siblings in its session to be a fair probe. */
export function policyProbeSet(db: TessDatabase): {
  readonly probes: readonly PolicyProbe[];
  readonly sessionOf: ReadonlyMap<string, string>;
} {
  const rows = db.sql
    .prepare(
      `SELECT m.id, m.text, mm.session_id AS session, COALESCE(mm.event_at, m.created) AS at
       FROM memories m JOIN mind_memory_meta mm ON mm.memory_id=m.id
       WHERE m.subject='owner' AND m.layer='episodic' AND m.archived=0 AND m.supersededBy IS NULL
         AND mm.session_id IS NOT NULL AND mm.source IN ('typed','voice')`,
    )
    .all()
    .map((r) => ({
      id: String(r.id),
      session: String(r.session),
      text: promptText(String(r.text)),
      at: Number(r.at),
    }));
  const sessionOf = new Map(rows.map((r) => [r.id, r.session]));
  const perSession = new Map<string, number>();
  for (const r of rows) perSession.set(r.session, (perSession.get(r.session) ?? 0) + 1);
  const bySession = new Map<string, typeof rows>();
  for (const r of rows.toSorted((a, b) => a.at - b.at)) {
    const list = bySession.get(r.session) ?? [];
    list.push(r);
    bySession.set(r.session, list);
  }
  const probes = rows
    .filter((r) => (perSession.get(r.session) ?? 0) >= MIN_SESSION_TURNS && r.text.length >= 24)
    .toSorted((a, b) => a.id.localeCompare(b.id))
    .map((r) => ({
      ...r,
      recent: (bySession.get(r.session) ?? [])
        .filter((other) => other.at < r.at && other.id !== r.id)
        .slice(-RECENT_TURNS)
        .map((other) => other.text),
    }));
  return { probes, sessionOf };
}

/** A salted, fixed split: the cheap half ranks variants, the gate half only judges survivors. */
export function splitProbeIds(ids: readonly string[], salt: string, perHalf: number) {
  const keyed = ids
    .map((id) => ({ id, h: NodeCrypto.createHash("sha256").update(`${salt}:${id}`).digest() }))
    .toSorted((a, b) => Buffer.compare(a.h, b.h));
  const cheap = keyed.filter((k) => k.h[0]! % 2 === 0).slice(0, perHalf);
  const gate = keyed.filter((k) => k.h[0]! % 2 === 1).slice(0, perHalf);
  return { cheap: cheap.map((k) => k.id), gate: gate.map((k) => k.id) };
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const round = (v: number, step: number) => Math.round(v / step) * step;

/**
 * One-knob steps around the current settings. The voice and text byte totals are never varied:
 * only which memories earn those bytes may change.
 */
export function policyNeighbors(base: PolicySettings): PolicyVariant[] {
  const r = base.retrieval;
  const mem = base.contextPolicy.slots.memories;
  const sel = base.selection ?? DEFAULT_SELECTION_SETTINGS;
  const retrieval = (label: string, patch: Partial<RetrievalSettings>): PolicyVariant => ({
    label,
    contextPolicy: base.contextPolicy,
    retrieval: sanitizeRetrievalSettings({ ...r, ...patch }),
    selection: sel,
  });
  const slot = (label: string, patch: Partial<typeof mem>): PolicyVariant => ({
    label,
    retrieval: r,
    selection: sel,
    contextPolicy: sanitizeContextPolicy({
      ...base.contextPolicy,
      slots: { ...base.contextPolicy.slots, memories: { ...mem, ...patch } },
    }),
  });
  const selection = (label: string, patch: Partial<SelectionSettings>): PolicyVariant => ({
    label,
    retrieval: r,
    contextPolicy: base.contextPolicy,
    selection: sanitizeSelectionSettings({ ...sel, ...patch }),
  });
  const variants = [
    retrieval("sharper fusion", { rrfK: clamp(Math.round(r.rrfK / 2), 1, 200) }),
    retrieval("flatter fusion", { rrfK: clamp(r.rrfK * 2, 1, 200) }),
    retrieval("more keyword weight", { ftsWeight: clamp(round(r.ftsWeight + 0.5, 0.25), 0, 3) }),
    retrieval("less keyword weight", { ftsWeight: clamp(round(r.ftsWeight - 0.5, 0.25), 0, 3) }),
    retrieval("looser retrieval floor", {
      minRelevance: clamp(round(r.minRelevance - 0.05, 0.05), 0, 0.95),
    }),
    retrieval("stricter retrieval floor", {
      minRelevance: clamp(round(r.minRelevance + 0.05, 0.05), 0, 0.95),
    }),
    slot("looser memory floor", {
      minRelevance: clamp(round(mem.minRelevance - 0.05, 0.05), 0, 1),
    }),
    slot("stricter memory floor", {
      minRelevance: clamp(round(mem.minRelevance + 0.05, 0.05), 0, 1),
    }),
    slot("one more memory", { maxItems: clamp(mem.maxItems + 1, 0, 8) }),
    slot("one fewer memory", { maxItems: clamp(mem.maxItems - 1, 0, 8) }),
    slot("shorter voice snippets", { voiceItemBytes: clamp(mem.voiceItemBytes - 15, 0, 400) }),
    slot("longer chat snippets", { textItemBytes: clamp(mem.textItemBytes + 30, 0, 1500) }),
    // The adaptive-selection knobs: how wide the pool is, and how hard an item must earn its bytes.
    selection("wider pool", { poolSize: clamp(Math.round(sel.poolSize * 1.5), 4, 200) }),
    selection("narrower pool", { poolSize: clamp(Math.round(sel.poolSize / 1.5), 4, 200) }),
    selection("higher relevance floor", {
      relevanceFloor: clamp(round(sel.relevanceFloor + 0.05, 0.05), 0, 0.95),
    }),
    selection("lower relevance floor", {
      relevanceFloor: clamp(round(sel.relevanceFloor - 0.05, 0.05), 0, 0.95),
    }),
    selection("stricter marginal cutoff", {
      marginalCutoff: clamp(round(sel.marginalCutoff + 0.04, 0.02), 0, 1),
    }),
    selection("looser marginal cutoff", {
      marginalCutoff: clamp(round(sel.marginalCutoff - 0.04, 0.02), 0, 1),
    }),
    selection("trust the reranker more", {
      rerankWeight: clamp(round(sel.rerankWeight + 0.15, 0.05), 0, 3),
    }),
    selection("trust the reranker less", {
      rerankWeight: clamp(round(sel.rerankWeight - 0.15, 0.05), 0, 3),
    }),
    selection("lean on relevance", {
      relevanceWeight: clamp(round(sel.relevanceWeight + 0.15, 0.05), 0, 3),
    }),
    selection("query expansion off", { queryExpansion: false }),
    selection("deeper query expansion", { expandTurns: clamp(sel.expandTurns + 1, 1, 8) }),
  ];
  const baseKey = policySettingsJson(base);
  const seen = new Set([baseKey]);
  return variants.filter((v) => {
    const key = policySettingsJson(v);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export type RetrievalCache = Map<string, readonly RetrievedMemory[]>;

/**
 * Scores one probe in both modes. Retrieval is cached per (probe, settings, pool), and the caller
 * supplies rerank scores it computed ahead of time, so the tuner itself stays synchronous.
 */
export function scorePolicyProbe(input: {
  readonly retriever: HybridRetriever;
  readonly probe: PolicyProbe;
  readonly queryEmbedding: Float32Array | undefined;
  readonly settings: PolicySettings;
  readonly sessionOf: ReadonlyMap<string, string>;
  readonly cache: RetrievalCache;
  readonly usefulness?: (id: string) => number;
  /** Cross-encoder score in 0..1 per memory id, for this probe's text. */
  readonly rerankScores?: ReadonlyMap<string, number>;
}) {
  const { probe, settings } = input;
  const selection = settings.selection ?? DEFAULT_SELECTION_SETTINGS;
  const select = (mode: "voice" | "chat") => {
    const modeSelection = selectionForSlot(
      mode,
      selection,
      settings.contextPolicy.slots.memories.maxItems,
    );
    const key = `${probe.id}|${JSON.stringify(settings.retrieval)}|${modeSelection.poolSize}`;
    let pool = input.cache.get(key);
    if (!pool) {
      const resolved = resolveQuery({
        query: probe.text,
        recentTurns: probe.recent,
        now: probe.at,
        settings: modeSelection,
      });
      pool = input.retriever.retrieve({
        query: resolved.text,
        queryEmbedding: input.queryEmbedding,
        subject: "owner",
        limit: modeSelection.poolSize,
        settings: settings.retrieval,
        now: probe.at,
        excludeIds: new Set([probe.id]),
      }).memories;
      input.cache.set(key, pool);
    }
    return selectMemories({
      candidates: pool.map((m) => ({
        id: m.id,
        text: m.text,
        relevance: m.relevance,
        score: m.score,
        rerank: input.rerankScores?.get(m.id) ?? null,
        pinned: m.pinned,
        created: m.created,
        eventAt: m.eventAt,
      })),
      query: probe.text,
      settings: modeSelection,
      ...(input.usefulness ? { usefulness: input.usefulness } : {}),
    }).selected;
  };
  const score = (mode: "voice" | "chat") => {
    const picked = select(mode);
    const plan = planContext({
      mode,
      turnSubject: "owner",
      isSessionStart: false,
      windowText: "",
      candidates: memoryCandidates({
        memories: picked,
        query: probe.text,
        mode,
        knobs: settings.contextPolicy,
        subject: "owner",
      }),
      knobs: settings.contextPolicy,
      now: probe.at,
    });
    // Only raw turns count either way: a derived fact tagged with the session is not a recall.
    const sessions = plan.includedIds.flatMap((id) => {
      const s = input.sessionOf.get(id);
      return s === undefined ? [] : [s];
    });
    const useful = input.usefulness
      ? plan.includedIds.reduce((a, id) => a + (input.usefulness!(id) - 0.5), 0)
      : 0;
    return {
      hit: sessions.includes(probe.session),
      offThread: sessions.filter((s) => s !== probe.session).length,
      bytes: plan.bytes,
      useful,
    };
  };
  return { voice: score("voice"), chat: score("chat") };
}

export function summarizePolicy(
  results: readonly ReturnType<typeof scorePolicyProbe>[],
): PolicyScore {
  const mode = (m: "voice" | "chat"): ModeScore => ({
    n: results.length,
    hits: results.filter((r) => r[m].hit).length,
    offThread: results.reduce((a, r) => a + r[m].offThread, 0),
    bytes: results.reduce((a, r) => a + r[m].bytes, 0),
    useful: results.reduce((a, r) => a + r[m].useful, 0),
  });
  return { voice: mode("voice"), chat: mode("chat") };
}

/** In probes: hits gained, minus a small charge for every off-session memory carried, plus feedback. */
const objective = (s: ModeScore) =>
  s.hits - OFF_THREAD_PENALTY * s.offThread + USEFUL_WEIGHT * s.useful;

/**
 * The cheap half only orders work. The gate half decides: at least two probes better overall,
 * neither mode worse, and voice bytes no more than a fifth heavier than now.
 */
export function policyVerdict(
  base: PolicyScore,
  candidate: PolicyScore,
  stage: "cheap" | "gate",
): { readonly accepted: boolean; readonly delta: number; readonly reasons: readonly string[] } {
  const dv = objective(candidate.voice) - objective(base.voice);
  const dc = objective(candidate.chat) - objective(base.chat);
  const delta = dv + dc;
  const reasons: string[] = [];
  if (stage === "gate" && base.voice.n < MIN_GATE_PROBES)
    reasons.push(`only ${base.voice.n} gate probes; need ${MIN_GATE_PROBES}`);
  if (delta < (stage === "gate" ? 2 : 0.5)) reasons.push("not enough better overall");
  if (dv < -0.5 || dc < -0.5) reasons.push("one mode got worse");
  if (base.voice.n && candidate.voice.bytes > base.voice.bytes * 1.2)
    reasons.push("voice context grew by more than a fifth");
  return { accepted: reasons.length === 0, delta, reasons };
}
