// @effect-diagnostics globalDate:off nodeBuiltinImport:off -- standalone kernel package derives local time-of-day buckets from persisted epoch timestamps.
import * as NodeCrypto from "node:crypto";

import type { TessDatabase } from "../storage/TessDatabase.ts";
import type { MindReviewEntry, MindReviewJournal } from "./ReviewJournal.ts";
import { ensureMindSchema } from "./schema.ts";

export type ProactivityOutcome = "acted" | "welcomed" | "ignored" | "dismissed";

export type TimeOfDayBucket = "morning" | "afternoon" | "evening" | "night";
export type ProactivitySceneState = "owner_alone" | "others_present" | "on_call";

export interface ProactivityFeedbackEvent {
  readonly id: string;
  readonly topic: string;
  readonly outcome: ProactivityOutcome;
  readonly activity?: string | null;
  readonly at: number;
}

export interface TopicProactivityState {
  readonly score: number;
  readonly acted: number;
  readonly welcomed: number;
  readonly ignored: number;
  readonly dismissed: number;
  readonly consecutiveDismissals: number;
  readonly suppressedUntil: number | null;
  readonly updated: number;
}

export interface ContextProactivityBucket {
  readonly score: number;
  readonly samples: number;
  readonly updated: number;
}

export interface ProactivityMeterState {
  readonly overall: number;
  readonly topics: Readonly<Record<string, TopicProactivityState>>;
  readonly timeOfDay: Readonly<Partial<Record<TimeOfDayBucket, ContextProactivityBucket>>>;
  readonly activities: Readonly<Record<string, ContextProactivityBucket>>;
  readonly updated: number;
}

export interface ProactivityDecision {
  readonly allow: boolean;
  readonly reason:
    | "explicit_request"
    | "mid_flow"
    | "not_boundary"
    | "missing_reason_or_source"
    | "topic_suppressed"
    | "above_threshold"
    | "below_threshold";
  readonly effectiveScore: number;
  readonly requiredImportance: number;
  readonly suppressedUntil: number | null;
}

export interface ProactivityDreamConsolidation {
  readonly entry: MindReviewEntry | null;
  readonly refId: string | null;
  readonly previousState: ProactivityMeterState;
  readonly briefingLine: string | null;
  readonly patterns: readonly string[];
  readonly processedCount: number;
  readonly state: ProactivityMeterState;
}

const KV_KEY = "proactivity.meter";
const KV_PENDING = "proactivity.pending_feedback";
const KV_BRIEFING = "proactivity.dream_briefing";
const snapshotKey = (refId: string) => `proactivity.snapshot.${refId}`;
const DEFAULT_LEVEL = 0.5;
const SUPPRESSION_MS = 7 * 86_400_000;
const BRIEFING_TTL_MS = 36 * 3_600_000;
const MIN_CONTEXT_SAMPLES = 3;
const MIN_SUPPRESSION_SAMPLES = 3;

const LIVE_DELTAS: Readonly<
  Record<
    ProactivityOutcome,
    { readonly overall: number; readonly topic: number; readonly ctx: number }
  >
> = {
  acted: { overall: 0.03, topic: 0.05, ctx: 0.02 },
  welcomed: { overall: 0.02, topic: 0.03, ctx: 0.015 },
  ignored: { overall: -0.015, topic: -0.025, ctx: -0.01 },
  dismissed: { overall: -0.03, topic: -0.05, ctx: -0.02 },
};

const DREAM_DELTAS: Readonly<
  Record<
    ProactivityOutcome,
    { readonly overall: number; readonly topic: number; readonly ctx: number }
  >
> = {
  acted: { overall: 0.06, topic: 0.1, ctx: 0.06 },
  welcomed: { overall: 0.04, topic: 0.07, ctx: 0.04 },
  ignored: { overall: -0.03, topic: -0.05, ctx: -0.03 },
  dismissed: { overall: -0.06, topic: -0.12, ctx: -0.06 },
};

const clamp01 = (n: number) => (Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : DEFAULT_LEVEL);
const normKey = (raw: string) =>
  raw
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_-]+/gu, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 60);

export function timeOfDayBucket(nowMs: number): TimeOfDayBucket {
  const hour = new Date(nowMs).getHours();
  if (hour >= 5 && hour < 12) return "morning";
  if (hour >= 12 && hour < 18) return "afternoon";
  if (hour >= 18 && hour < 23) return "evening";
  return "night";
}

function defaultTopic(now: number): TopicProactivityState {
  return {
    score: DEFAULT_LEVEL,
    acted: 0,
    welcomed: 0,
    ignored: 0,
    dismissed: 0,
    consecutiveDismissals: 0,
    suppressedUntil: null,
    updated: now,
  };
}

function defaultState(now: number): ProactivityMeterState {
  return {
    overall: DEFAULT_LEVEL,
    topics: {},
    timeOfDay: {},
    activities: {},
    updated: now,
  };
}

function applyFeedbackEvent(
  current: ProactivityMeterState,
  event: ProactivityFeedbackEvent,
  deltas: typeof LIVE_DELTAS,
): ProactivityMeterState {
  const now = event.at;
  const delta = deltas[event.outcome];
  const topicKey = normKey(event.topic) || "general";
  const prevTopic = current.topics[topicKey] ?? defaultTopic(now);
  const acted = prevTopic.acted + (event.outcome === "acted" ? 1 : 0);
  const welcomed = prevTopic.welcomed + (event.outcome === "welcomed" ? 1 : 0);
  const ignored = prevTopic.ignored + (event.outcome === "ignored" ? 1 : 0);
  const dismissed = prevTopic.dismissed + (event.outcome === "dismissed" ? 1 : 0);
  const total = acted + welcomed + ignored + dismissed;
  const usefulRate = total > 0 ? (acted + welcomed) / total : 1;
  const consecutiveDismissals =
    event.outcome === "dismissed"
      ? prevTopic.consecutiveDismissals + 1
      : event.outcome === "acted" || event.outcome === "welcomed"
        ? 0
        : prevTopic.consecutiveDismissals;
  const shouldSuppress =
    (event.outcome === "dismissed" || event.outcome === "ignored") &&
    ((total >= MIN_SUPPRESSION_SAMPLES && usefulRate < 0.3) || consecutiveDismissals >= 3);
  const suppressedUntil =
    event.outcome === "acted" || event.outcome === "welcomed"
      ? null
      : shouldSuppress
        ? now + SUPPRESSION_MS
        : prevTopic.suppressedUntil;

  const nextTopic: TopicProactivityState = {
    score: Number(clamp01(prevTopic.score + delta.topic).toFixed(4)),
    acted,
    welcomed,
    ignored,
    dismissed,
    consecutiveDismissals,
    suppressedUntil,
    updated: now,
  };

  const tod = timeOfDayBucket(now);
  const prevTod = current.timeOfDay[tod] ?? { score: DEFAULT_LEVEL, samples: 0, updated: now };
  const nextTimeOfDay = {
    ...current.timeOfDay,
    [tod]: {
      score: Number(clamp01(prevTod.score + delta.ctx).toFixed(4)),
      samples: prevTod.samples + 1,
      updated: now,
    },
  };

  const nextActivities = { ...current.activities };
  const actKey = event.activity ? normKey(event.activity) : "";
  if (actKey) {
    const prevAct = nextActivities[actKey] ?? { score: DEFAULT_LEVEL, samples: 0, updated: now };
    nextActivities[actKey] = {
      score: Number(clamp01(prevAct.score + delta.ctx).toFixed(4)),
      samples: prevAct.samples + 1,
      updated: now,
    };
  }

  return {
    overall: Number(clamp01(current.overall + delta.overall).toFixed(4)),
    topics: { ...current.topics, [topicKey]: nextTopic },
    timeOfDay: nextTimeOfDay,
    activities: nextActivities,
    updated: now,
  };
}

/**
 * Learned proactivity meter stored in `mind_kv`. Live feedback nudges gently during the day;
 * dreaming consolidates the day's reactions as reversible review-journal entries.
 */
export class ProactivityMeter {
  readonly #db: TessDatabase;
  constructor(db: TessDatabase) {
    ensureMindSchema(db);
    this.#db = db;
  }

  #putKv(key: string, value: string, now: number) {
    this.#db.sql
      .prepare(
        `INSERT INTO mind_kv(key,value,revision,updated) VALUES(?,?,1,?)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value, revision=revision+1, updated=excluded.updated`,
      )
      .run(key, value, now);
  }

  state(): ProactivityMeterState {
    const r = this.#db.sql.prepare("SELECT value FROM mind_kv WHERE key=?").get(KV_KEY);
    if (!r) return defaultState(this.#db.now());
    try {
      const parsed = JSON.parse(String(r.value)) as Partial<ProactivityMeterState>;
      return {
        overall: clamp01(parsed.overall ?? DEFAULT_LEVEL),
        topics: parsed.topics ?? {},
        timeOfDay: parsed.timeOfDay ?? {},
        activities: parsed.activities ?? {},
        updated: typeof parsed.updated === "number" ? parsed.updated : this.#db.now(),
      };
    } catch {
      return defaultState(this.#db.now());
    }
  }

  #save(next: ProactivityMeterState): ProactivityMeterState {
    this.#putKv(KV_KEY, JSON.stringify(next), next.updated);
    return next;
  }

  pendingFeedback(): ProactivityFeedbackEvent[] {
    const r = this.#db.sql.prepare("SELECT value FROM mind_kv WHERE key=?").get(KV_PENDING);
    if (!r) return [];
    try {
      const parsed = JSON.parse(String(r.value));
      return Array.isArray(parsed) ? (parsed as ProactivityFeedbackEvent[]) : [];
    } catch {
      return [];
    }
  }

  /** Records live feedback during the day: gentle immediate nudge + queued for dream consolidation. */
  record(input: {
    readonly topic: string;
    readonly outcome: ProactivityOutcome;
    readonly activity?: string | null;
    readonly now?: number;
  }): ProactivityMeterState {
    const now = input.now ?? this.#db.now();
    const event: ProactivityFeedbackEvent = {
      id: NodeCrypto.randomUUID(),
      topic: normKey(input.topic) || "general",
      outcome: input.outcome,
      ...(input.activity ? { activity: normKey(input.activity) } : {}),
      at: now,
    };
    const next = applyFeedbackEvent(this.state(), event, LIVE_DELTAS);
    const pending = [...this.pendingFeedback(), event].slice(-200);
    this.#putKv(KV_PENDING, JSON.stringify(pending), now);
    return this.#save(next);
  }

  /**
   * Dream consolidation over a day's feedback: updates per-topic, overall, time-of-day, and
   * activity scores, finds notable patterns, records a reversible review-journal entry, and
   * saves a one-line text briefing when the shift is notable.
   */
  consolidateDream(input: {
    readonly journal: MindReviewJournal;
    readonly actor: string;
    readonly feedback?: readonly ProactivityFeedbackEvent[];
    readonly now?: number;
    /** Stable snapshot id; scene-decision consolidation uses it so one rollback can restore both stores. */
    readonly refId?: string;
    /** False when a caller combines this meter shift into its own review-journal entry. */
    readonly recordEntry?: boolean;
  }): ProactivityDreamConsolidation {
    const now = input.now ?? this.#db.now();
    const usingQueue = input.feedback === undefined;
    const events = input.feedback ?? this.pendingFeedback();
    const before = this.state();
    if (events.length === 0) {
      return {
        entry: null,
        refId: null,
        previousState: before,
        briefingLine: null,
        patterns: [],
        processedCount: 0,
        state: before,
      };
    }

    let next = before;
    for (const event of events) {
      next = applyFeedbackEvent(next, event, DREAM_DELTAS);
    }

    const patterns: string[] = [];
    const raisedTopics: string[] = [];
    const suppressedTopics: string[] = [];
    for (const [topic, tState] of Object.entries(next.topics)) {
      const prevScore = before.topics[topic]?.score ?? DEFAULT_LEVEL;
      if (tState.suppressedUntil && tState.suppressedUntil > now) {
        suppressedTopics.push(topic);
        patterns.push(
          `topic "${topic}" suppressed for 7d (${tState.dismissed} dismissed, ${tState.ignored} ignored)`,
        );
      } else if (tState.score - prevScore >= 0.1) {
        raisedTopics.push(topic);
        patterns.push(
          `topic "${topic}" raised (${prevScore.toFixed(2)} -> ${tState.score.toFixed(2)})`,
        );
      } else if (prevScore - tState.score >= 0.1) {
        patterns.push(
          `topic "${topic}" lowered (${prevScore.toFixed(2)} -> ${tState.score.toFixed(2)})`,
        );
      }
    }
    for (const [tod, bucket] of Object.entries(next.timeOfDay)) {
      if (!bucket || bucket.samples < MIN_CONTEXT_SAMPLES) continue;
      if (bucket.score >= 0.65) patterns.push(`more receptive in the ${tod}`);
      else if (bucket.score <= 0.35) patterns.push(`quieter in the ${tod}`);
    }
    for (const [act, bucket] of Object.entries(next.activities)) {
      if (bucket.samples < MIN_CONTEXT_SAMPLES) continue;
      if (bucket.score >= 0.65) patterns.push(`receptive during ${act}`);
      else if (bucket.score <= 0.35) patterns.push(`quieter during ${act}`);
    }

    const overallDelta = next.overall - before.overall;
    const notableShift = Math.abs(overallDelta) >= 0.08 || patterns.length > 0;
    const refId = input.refId ?? NodeCrypto.randomUUID();
    const summaryParts = [
      `Proactivity meter ${before.overall.toFixed(2)} -> ${next.overall.toFixed(2)} from ${events.length} reactions`,
      ...patterns.slice(0, 3),
    ];
    const summary = summaryParts.join("; ");

    const briefingParts: string[] = [];
    if (raisedTopics.length > 0)
      briefingParts.push(`raised for ${raisedTopics.slice(0, 2).join(", ")}`);
    if (suppressedTopics.length > 0)
      briefingParts.push(`suppressed ${suppressedTopics.slice(0, 2).join(", ")} for 7d`);
    const contextPattern = patterns.find((p) => p.includes("receptive") || p.includes("quieter"));
    if (contextPattern) briefingParts.push(contextPattern);
    if (briefingParts.length === 0 && Math.abs(overallDelta) >= 0.08) {
      briefingParts.push(
        `overall ${overallDelta > 0 ? "raised" : "lowered"} to ${next.overall.toFixed(2)}`,
      );
    }
    const briefingLine =
      notableShift && briefingParts.length > 0
        ? `Proactivity updated: ${briefingParts.join("; ")}.`
        : null;

    this.#putKv(snapshotKey(refId), JSON.stringify({ before, after: next }), now);
    this.#save(next);
    if (usingQueue) {
      this.#putKv(KV_PENDING, "[]", now);
    }
    if (briefingLine) {
      this.#putKv(KV_BRIEFING, JSON.stringify({ refId, text: briefingLine, at: now }), now);
    }

    const entry =
      input.recordEntry === false
        ? null
        : input.journal.record({
            system: "proactivity",
            refId,
            summary,
            before: JSON.stringify(before),
            after: JSON.stringify(next),
            evidence: events.map((e) => e.id),
            actor: input.actor,
            status: "applied",
          });

    return {
      entry,
      refId,
      previousState: before,
      briefingLine,
      patterns,
      processedCount: events.length,
      state: next,
    };
  }

  /** Reverses a dream consolidation entry back to its pre-dream meter state. */
  restoreSnapshot(refId: string): boolean {
    const r = this.#db.sql.prepare("SELECT value FROM mind_kv WHERE key=?").get(snapshotKey(refId));
    if (!r) return false;
    try {
      const parsed = JSON.parse(String(r.value)) as Partial<{
        before: ProactivityMeterState;
        after: ProactivityMeterState;
      }>;
      const prior = parsed.before ?? (parsed as ProactivityMeterState);
      if (parsed.after && JSON.stringify(this.state()) !== JSON.stringify(parsed.after)) {
        return false;
      }
      this.#save(prior);
      const b = this.#db.sql.prepare("SELECT value FROM mind_kv WHERE key=?").get(KV_BRIEFING);
      if (b) {
        const parsed = JSON.parse(String(b.value)) as { refId?: string };
        if (parsed.refId === refId) {
          this.#db.sql.prepare("DELETE FROM mind_kv WHERE key=?").run(KV_BRIEFING);
        }
      }
      return true;
    } catch {
      return false;
    }
  }

  /** Latest notable dream proactivity shift line (within 36h), for text-only session-start briefing. */
  latestDreamBriefing(now = this.#db.now()): string | null {
    const r = this.#db.sql.prepare("SELECT value FROM mind_kv WHERE key=?").get(KV_BRIEFING);
    if (!r) return null;
    try {
      const parsed = JSON.parse(String(r.value)) as { text?: string; at?: number };
      if (!parsed.text || typeof parsed.at !== "number") return null;
      return now - parsed.at <= BRIEFING_TTL_MS ? parsed.text : null;
    } catch {
      return null;
    }
  }

  /** Owner reverse state: nudge the overall meter or a single topic up or down. */
  nudge(input: {
    readonly delta: number;
    readonly topic?: string;
    readonly now?: number;
  }): ProactivityMeterState {
    const now = input.now ?? this.#db.now();
    const current = this.state();
    if (input.topic) {
      const topicKey = normKey(input.topic) || "general";
      const prev = current.topics[topicKey] ?? defaultTopic(now);
      return this.#save({
        ...current,
        topics: {
          ...current.topics,
          [topicKey]: {
            ...prev,
            score: Number(clamp01(prev.score + input.delta).toFixed(4)),
            suppressedUntil: input.delta > 0 ? null : prev.suppressedUntil,
            updated: now,
          },
        },
        updated: now,
      });
    }
    return this.#save({
      ...current,
      overall: Number(clamp01(current.overall + input.delta).toFixed(4)),
      updated: now,
    });
  }

  /** Owner reverse state: set the overall meter or a topic to an explicit 0..1 level. */
  setLevel(input: {
    readonly level: number;
    readonly topic?: string;
    readonly now?: number;
  }): ProactivityMeterState {
    const now = input.now ?? this.#db.now();
    const current = this.state();
    const level = Number(clamp01(input.level).toFixed(4));
    if (input.topic) {
      const topicKey = normKey(input.topic) || "general";
      const prev = current.topics[topicKey] ?? defaultTopic(now);
      return this.#save({
        ...current,
        topics: {
          ...current.topics,
          [topicKey]: {
            ...prev,
            score: level,
            suppressedUntil: level >= DEFAULT_LEVEL ? null : prev.suppressedUntil,
            updated: now,
          },
        },
        updated: now,
      });
    }
    return this.#save({ ...current, overall: level, updated: now });
  }

  /** Owner reverse state: reset one topic (clearing suppression) or the entire meter to neutral. */
  reset(input: { readonly topic?: string; readonly now?: number } = {}): ProactivityMeterState {
    const now = input.now ?? this.#db.now();
    if (input.topic) {
      const current = this.state();
      const topicKey = normKey(input.topic) || "general";
      const nextTopics = { ...current.topics };
      delete nextTopics[topicKey];
      return this.#save({ ...current, topics: nextTopics, updated: now });
    }
    this.#putKv(KV_PENDING, "[]", now);
    return this.#save(defaultState(now));
  }

  /** Voice-protocol tolerance for one scene, derived from the meter's overall and scene-specific scores. */
  tolerance(sceneState: ProactivitySceneState): number {
    const current = this.state();
    const scene = current.activities[sceneState];
    const sceneScore = scene?.score ?? current.overall;
    const receptivity = clamp01(current.overall * 0.6 + sceneScore * 0.4);
    const sceneStrictness =
      sceneState === "owner_alone" ? 1 : sceneState === "others_present" ? 0.65 : 0.2;
    return Number(clamp01(receptivity * sceneStrictness).toFixed(4));
  }

  /** Decides whether Tess may speak unprompted for this candidate note. */
  shouldSpeak(input: {
    readonly topic: string;
    readonly importance: number;
    readonly atBoundary: boolean;
    readonly inFlow: boolean;
    readonly reason: string;
    readonly source: string;
    readonly explicitRequest?: boolean;
    readonly activity?: string | null;
    readonly now?: number;
  }): ProactivityDecision {
    const now = input.now ?? this.#db.now();
    const current = this.state();
    const topicKey = normKey(input.topic) || "general";
    const topicState = current.topics[topicKey];

    if (input.inFlow) {
      return {
        allow: false,
        reason: "mid_flow",
        effectiveScore: current.overall,
        requiredImportance: 1,
        suppressedUntil: null,
      };
    }
    if (!input.reason.trim() || !input.source.trim()) {
      return {
        allow: false,
        reason: "missing_reason_or_source",
        effectiveScore: current.overall,
        requiredImportance: 1,
        suppressedUntil: null,
      };
    }
    if (input.explicitRequest) {
      return {
        allow: true,
        reason: "explicit_request",
        effectiveScore: 1,
        requiredImportance: 0,
        suppressedUntil: null,
      };
    }
    if (!input.atBoundary) {
      return {
        allow: false,
        reason: "not_boundary",
        effectiveScore: current.overall,
        requiredImportance: 1,
        suppressedUntil: null,
      };
    }
    if (topicState?.suppressedUntil && topicState.suppressedUntil > now) {
      return {
        allow: false,
        reason: "topic_suppressed",
        effectiveScore: topicState.score,
        requiredImportance: 1,
        suppressedUntil: topicState.suppressedUntil,
      };
    }

    let weighted = current.overall * 0.55 + (topicState?.score ?? current.overall) * 0.45;
    let totalWeight = 1;
    const tod = current.timeOfDay[timeOfDayBucket(now)];
    if (tod && tod.samples >= MIN_CONTEXT_SAMPLES) {
      weighted += tod.score * 0.15;
      totalWeight += 0.15;
    }
    const actKey = input.activity ? normKey(input.activity) : "";
    const act = actKey ? current.activities[actKey] : undefined;
    if (act && act.samples >= MIN_CONTEXT_SAMPLES) {
      weighted += act.score * 0.15;
      totalWeight += 0.15;
    }
    const effectiveScore = Number(clamp01(weighted / totalWeight).toFixed(4));
    // Higher meter lowers the importance bar; lower meter raises it toward urgent-only.
    const requiredImportance = Number(
      Math.max(0.4, Math.min(0.95, 0.95 - 0.55 * effectiveScore)).toFixed(4),
    );
    const allow = clamp01(input.importance) >= requiredImportance;
    return {
      allow,
      reason: allow ? "above_threshold" : "below_threshold",
      effectiveScore,
      requiredImportance,
      suppressedUntil: null,
    };
  }
}
