// @effect-diagnostics globalDate:off nodeBuiltinImport:off -- standalone kernel package derives time buckets from persisted epoch timestamps.
import * as NodeCrypto from "node:crypto";

import type { TessDatabase } from "../storage/TessDatabase.ts";
import type {
  ProactivityFeedbackEvent,
  ProactivityMeter,
  ProactivityMeterState,
} from "./ProactivityMeter.ts";
import { timeOfDayBucket, type TimeOfDayBucket } from "./ProactivityMeter.ts";
import type { MindReviewEntry, MindReviewJournal } from "./ReviewJournal.ts";
import { ensureMindSchema } from "./schema.ts";

export type SoftCheckOutcome = "yes" | "no" | "silence" | "dismissed";

/** One soft-check outcome. Labels and timestamps only: never audio, a transcript, or screen text. */
export interface SoftCheckEvent {
  readonly id: string;
  readonly outcome: SoftCheckOutcome;
  readonly confidence: number;
  readonly topic: string;
  readonly app: string | null;
  readonly activity: string | null;
  readonly at: number;
}

export interface SoftCheckContextCounts {
  readonly samples: number;
  readonly yes: number;
  readonly no: number;
  readonly silence: number;
  readonly dismissed: number;
  readonly updated: number;
}

export interface SoftCheckStatsState {
  readonly overall: SoftCheckContextCounts;
  readonly topics: Readonly<Record<string, SoftCheckContextCounts>>;
  readonly timeOfDay: Readonly<Partial<Record<TimeOfDayBucket, SoftCheckContextCounts>>>;
  readonly apps: Readonly<Record<string, SoftCheckContextCounts>>;
  readonly activities: Readonly<Record<string, SoftCheckContextCounts>>;
  readonly updated: number;
}

export type SoftCheckThresholdSource = "overall" | "topic" | "time_of_day" | "app" | "activity";

export interface SoftCheckThresholds {
  /** Directedness below `low` stays silent; inside `low..high` Tess asks the soft check. */
  readonly low: number;
  readonly high: number;
  readonly samples: number;
  readonly acceptanceRate: number;
  readonly rejectionRate: number;
  readonly source: SoftCheckThresholdSource;
  readonly updated: number;
}

export interface SoftCheckDreamConsolidation {
  readonly entry: MindReviewEntry | null;
  readonly refId: string | null;
  readonly proactivityRefId: string | null;
  readonly patterns: readonly string[];
  readonly processedCount: number;
  readonly state: SoftCheckStatsState;
  readonly meterState: ProactivityMeterState;
}

const KV_STATS = "soft_check.stats";
const KV_PENDING = "soft_check.pending";
const snapshotKey = (refId: string) => `soft_check.snapshot.${refId}`;

export const SOFT_CHECK_DEFAULT_LOW = 0.55;
export const SOFT_CHECK_DEFAULT_HIGH = 0.78;
const MIN_CONTEXT_SAMPLES = 3;
const MIN_BAND_GAP = 0.12;
const LOW_MIN = 0.45;
const LOW_MAX = 0.68;
const HIGH_MIN = 0.7;
const HIGH_MAX = 0.9;

const clamp = (n: number, min: number, max: number) =>
  Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : min;
const clamp01 = (n: number) => clamp(n, 0, 1);
const normKey = (raw: string) =>
  raw
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_-]+/gu, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 60);

const emptyCounts = (now: number): SoftCheckContextCounts => ({
  samples: 0,
  yes: 0,
  no: 0,
  silence: 0,
  dismissed: 0,
  updated: now,
});

const defaultState = (now: number): SoftCheckStatsState => ({
  overall: emptyCounts(now),
  topics: {},
  timeOfDay: {},
  apps: {},
  activities: {},
  updated: now,
});

const rates = (counts: SoftCheckContextCounts) => ({
  acceptanceRate: counts.samples > 0 ? counts.yes / counts.samples : 0,
  rejectionRate: counts.samples > 0 ? (counts.no + counts.dismissed) / counts.samples : 0,
});

/**
 * Converts a context's outcomes into the directedness band. Silence counts as half a rejection:
 * it is weaker evidence than "no" or a dismissal. Accepted contexts widen the band; rejected
 * contexts narrow it. The result can never leave the safe bounds or collapse into a point.
 */
export function calibrateSoftCheckBand(
  counts: SoftCheckContextCounts,
): Omit<SoftCheckThresholds, "source"> {
  const { acceptanceRate, rejectionRate } = rates(counts);
  if (counts.samples < MIN_CONTEXT_SAMPLES) {
    return {
      low: SOFT_CHECK_DEFAULT_LOW,
      high: SOFT_CHECK_DEFAULT_HIGH,
      samples: counts.samples,
      acceptanceRate,
      rejectionRate,
      updated: counts.updated,
    };
  }
  const silenceRate = counts.silence / counts.samples;
  const evidence = clamp(acceptanceRate - rejectionRate - silenceRate * 0.5, -1, 1);
  let low = clamp(SOFT_CHECK_DEFAULT_LOW - evidence * 0.07, LOW_MIN, LOW_MAX);
  let high = clamp(SOFT_CHECK_DEFAULT_HIGH + evidence * 0.07, HIGH_MIN, HIGH_MAX);
  if (high - low < MIN_BAND_GAP) {
    const middle = clamp((low + high) / 2, LOW_MIN + MIN_BAND_GAP / 2, HIGH_MAX - MIN_BAND_GAP / 2);
    low = Number((middle - MIN_BAND_GAP / 2).toFixed(4));
    high = Number((middle + MIN_BAND_GAP / 2).toFixed(4));
  } else {
    low = Number(low.toFixed(4));
    high = Number(high.toFixed(4));
  }
  return {
    low,
    high,
    samples: counts.samples,
    acceptanceRate: Number(acceptanceRate.toFixed(4)),
    rejectionRate: Number(rejectionRate.toFixed(4)),
    updated: counts.updated,
  };
}

function addOutcome(
  counts: SoftCheckContextCounts | undefined,
  outcome: SoftCheckOutcome,
  at: number,
): SoftCheckContextCounts {
  const base = counts ?? emptyCounts(at);
  return {
    samples: base.samples + 1,
    yes: base.yes + (outcome === "yes" ? 1 : 0),
    no: base.no + (outcome === "no" ? 1 : 0),
    silence: base.silence + (outcome === "silence" ? 1 : 0),
    dismissed: base.dismissed + (outcome === "dismissed" ? 1 : 0),
    updated: at,
  };
}

function applyEvent(current: SoftCheckStatsState, event: SoftCheckEvent): SoftCheckStatsState {
  const topic = normKey(event.topic) || "general";
  const app = event.app ? normKey(event.app) : "";
  const activity = event.activity ? normKey(event.activity) : "";
  const bucket = timeOfDayBucket(event.at);
  return {
    overall: addOutcome(current.overall, event.outcome, event.at),
    topics: {
      ...current.topics,
      [topic]: addOutcome(current.topics[topic], event.outcome, event.at),
    },
    timeOfDay: {
      ...current.timeOfDay,
      [bucket]: addOutcome(current.timeOfDay[bucket], event.outcome, event.at),
    },
    apps: app
      ? { ...current.apps, [app]: addOutcome(current.apps[app], event.outcome, event.at) }
      : current.apps,
    activities: activity
      ? {
          ...current.activities,
          [activity]: addOutcome(current.activities[activity], event.outcome, event.at),
        }
      : current.activities,
    updated: event.at,
  };
}

const percent = (n: number) => `${Math.round(n * 100)}%`;
const proactivityOutcome = (outcome: SoftCheckOutcome): ProactivityFeedbackEvent["outcome"] => {
  switch (outcome) {
    case "yes":
      return "welcomed";
    case "no":
    case "dismissed":
      return "dismissed";
    case "silence":
      return "ignored";
  }
};

/** The soft-check outcome store and the reversible dreaming calibration over it. */
export class SoftCheckStats {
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

  state(): SoftCheckStatsState {
    const row = this.#db.sql.prepare("SELECT value FROM mind_kv WHERE key=?").get(KV_STATS);
    if (!row) return defaultState(this.#db.now());
    try {
      const parsed = JSON.parse(String(row.value)) as Partial<SoftCheckStatsState>;
      return {
        overall: parsed.overall ?? emptyCounts(this.#db.now()),
        topics: parsed.topics ?? {},
        timeOfDay: parsed.timeOfDay ?? {},
        apps: parsed.apps ?? {},
        activities: parsed.activities ?? {},
        updated: typeof parsed.updated === "number" ? parsed.updated : this.#db.now(),
      };
    } catch {
      return defaultState(this.#db.now());
    }
  }

  pending(): SoftCheckEvent[] {
    const row = this.#db.sql.prepare("SELECT value FROM mind_kv WHERE key=?").get(KV_PENDING);
    if (!row) return [];
    try {
      const parsed = JSON.parse(String(row.value));
      return Array.isArray(parsed) ? (parsed as SoftCheckEvent[]) : [];
    } catch {
      return [];
    }
  }

  /** Records one outcome as labels only. Dreaming, not this write, changes the meter or band. */
  record(input: {
    readonly outcome: SoftCheckOutcome;
    readonly confidence: number;
    readonly topic: string;
    readonly app?: string | null;
    readonly activity?: string | null;
    readonly now?: number;
  }): SoftCheckEvent {
    const now = input.now ?? this.#db.now();
    const event: SoftCheckEvent = {
      id: NodeCrypto.randomUUID(),
      outcome: input.outcome,
      confidence: Number(clamp01(input.confidence).toFixed(4)),
      topic: normKey(input.topic) || "general",
      app: input.app ? normKey(input.app) || null : null,
      activity: input.activity ? normKey(input.activity) || null : null,
      at: now,
    };
    this.#putKv(KV_PENDING, JSON.stringify([...this.pending(), event].slice(-500)), now);
    return event;
  }

  /** Reads the calibrated directedness band for the most specific context with enough evidence. */
  thresholds(
    input: {
      readonly topic?: string | null;
      readonly app?: string | null;
      readonly activity?: string | null;
      readonly now?: number;
    } = {},
  ): SoftCheckThresholds {
    const now = input.now ?? this.#db.now();
    const state = this.state();
    const topic = input.topic ? normKey(input.topic) : "";
    const app = input.app ? normKey(input.app) : "";
    const activity = input.activity ? normKey(input.activity) : "";
    const candidates: Array<{
      readonly source: SoftCheckThresholdSource;
      readonly counts: SoftCheckContextCounts | undefined;
      readonly specificity: number;
    }> = [
      { source: "topic", counts: topic ? state.topics[topic] : undefined, specificity: 4 },
      {
        source: "activity",
        counts: activity ? state.activities[activity] : undefined,
        specificity: 3,
      },
      { source: "app", counts: app ? state.apps[app] : undefined, specificity: 2 },
      {
        source: "time_of_day",
        counts: state.timeOfDay[timeOfDayBucket(now)],
        specificity: 1,
      },
    ];
    const matched = candidates
      .filter((candidate) => (candidate.counts?.samples ?? 0) >= MIN_CONTEXT_SAMPLES)
      .sort((a, b) => b.specificity - a.specificity)[0];
    const source = matched?.source ?? "overall";
    const counts = matched?.counts ?? state.overall;
    return { ...calibrateSoftCheckBand(counts), source };
  }

  /**
   * Dream consolidation: fold pending outcomes into context rates, feed the same outcomes into
   * the proactivity meter, and record one journal entry whose rollback restores both stores.
   */
  consolidateDream(input: {
    readonly journal: MindReviewJournal;
    readonly proactivity: ProactivityMeter;
    readonly actor: string;
    readonly now?: number;
  }): SoftCheckDreamConsolidation {
    const now = input.now ?? this.#db.now();
    const events = this.pending();
    const beforeStats = this.state();
    const beforeMeter = input.proactivity.state();
    if (events.length === 0) {
      return {
        entry: null,
        refId: null,
        proactivityRefId: null,
        patterns: [],
        processedCount: 0,
        state: beforeStats,
        meterState: beforeMeter,
      };
    }
    return this.#db.transaction(() => {
      const softRef = NodeCrypto.randomUUID();
      const meterRef = NodeCrypto.randomUUID();
      const feedback = events.map((event) => ({
        id: `soft-check:${event.id}`,
        topic: event.topic,
        outcome: proactivityOutcome(event.outcome),
        activity: event.activity ?? event.app,
        at: event.at,
      }));
      const meter = input.proactivity.consolidateDream({
        journal: input.journal,
        actor: input.actor,
        feedback,
        now,
        refId: meterRef,
        recordEntry: false,
      });

      let nextStats = beforeStats;
      for (const event of events) nextStats = applyEvent(nextStats, event);
      this.#putKv(snapshotKey(softRef), JSON.stringify(beforeStats), now);
      this.#putKv(KV_STATS, JSON.stringify(nextStats), now);
      this.#putKv(KV_PENDING, "[]", now);

      const patterns: string[] = [];
      for (const [topic, counts] of Object.entries(nextStats.topics)) {
        if (counts.samples < MIN_CONTEXT_SAMPLES) continue;
        const r = rates(counts);
        if (r.acceptanceRate >= 0.67)
          patterns.push(`topic "${topic}" accepted ${percent(r.acceptanceRate)}`);
        else if (r.rejectionRate >= 0.67)
          patterns.push(`topic "${topic}" rejected ${percent(r.rejectionRate)}`);
      }
      for (const [bucket, counts] of Object.entries(nextStats.timeOfDay)) {
        if (!counts || counts.samples < MIN_CONTEXT_SAMPLES) continue;
        const r = rates(counts);
        if (r.acceptanceRate >= 0.67) patterns.push(`soft checks accepted in the ${bucket}`);
        else if (r.rejectionRate >= 0.67) patterns.push(`soft checks rejected in the ${bucket}`);
      }
      for (const [activity, counts] of Object.entries(nextStats.activities)) {
        if (counts.samples < MIN_CONTEXT_SAMPLES) continue;
        const r = rates(counts);
        if (r.acceptanceRate >= 0.67) patterns.push(`accepted during ${activity}`);
        else if (r.rejectionRate >= 0.67) patterns.push(`rejected during ${activity}`);
      }

      const beforeBand = calibrateSoftCheckBand(beforeStats.overall);
      const afterBand = calibrateSoftCheckBand(nextStats.overall);
      const entry = input.journal.record({
        system: "soft-check",
        refId: `${softRef}:${meterRef}`,
        summary: `Soft checks ${events.length} outcomes; overall band ${beforeBand.low.toFixed(2)}–${beforeBand.high.toFixed(2)} -> ${afterBand.low.toFixed(2)}–${afterBand.high.toFixed(2)}`,
        before: JSON.stringify(beforeStats),
        after: JSON.stringify(nextStats),
        evidence: events.map((event) => event.id),
        actor: input.actor,
        status: "applied",
      });
      return {
        entry,
        refId: softRef,
        proactivityRefId: meterRef,
        patterns,
        processedCount: events.length,
        state: nextStats,
        meterState: meter.state,
      };
    });
  }

  /** Restores the counts behind one dream entry. The paired meter ref is restored by DreamApplier. */
  restoreSnapshot(refId: string): boolean {
    const row = this.#db.sql
      .prepare("SELECT value FROM mind_kv WHERE key=?")
      .get(snapshotKey(refId));
    if (!row) return false;
    try {
      const prior = JSON.parse(String(row.value)) as SoftCheckStatsState;
      this.#putKv(KV_STATS, JSON.stringify(prior), prior.updated);
      return true;
    } catch {
      return false;
    }
  }
}
