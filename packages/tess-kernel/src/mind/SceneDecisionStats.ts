// @effect-diagnostics globalDate:off nodeBuiltinImport:off -- standalone kernel package derives time buckets from persisted epoch timestamps.
import * as NodeCrypto from "node:crypto";

import type { TessDatabase } from "../storage/TessDatabase.ts";
import type {
  ProactivityFeedbackEvent,
  ProactivityMeter,
  ProactivityMeterState,
} from "./ProactivityMeter.ts";
import type { LearningClips, LearningClipKind } from "./LearningClips.ts";
import { timeOfDayBucket } from "./ProactivityMeter.ts";
import type { MindReviewEntry, MindReviewJournal } from "./ReviewJournal.ts";
import { ensureMindSchema } from "./schema.ts";

export type SceneState = "owner_alone" | "others_present" | "on_call";
export type SpeakDecision = "answer" | "micro_ack" | "soft_offer" | "park" | "silent";
export type SceneReaction = "engaged" | "ignored" | "not_now" | "repeated";

export const SCENE_STATES = ["owner_alone", "others_present", "on_call"] as const;
const SPOKEN_DECISIONS: ReadonlySet<SpeakDecision> = new Set(["answer", "micro_ack", "soft_offer"]);

export interface SceneThresholds {
  readonly name_fusion_threshold: Readonly<Record<SceneState, number>>;
  readonly speak_threshold: Readonly<Record<SceneState, number>>;
}

export const DEFAULT_SCENE_THRESHOLDS: SceneThresholds = {
  name_fusion_threshold: {
    owner_alone: 0.35,
    others_present: 0.6,
    on_call: 0.9,
  },
  speak_threshold: {
    owner_alone: 0.3,
    others_present: 0.65,
    on_call: 0.95,
  },
};

/** One voice decision outcome. Ids and labels only: never audio, a transcript, or screen text. */
export interface SceneDecisionEvent {
  readonly id: string;
  readonly momentId: string;
  readonly sceneState: SceneState;
  readonly decision: SpeakDecision;
  readonly reaction: SceneReaction;
  readonly topic: string;
  readonly app: string | null;
  readonly time: string;
  readonly at: number;
}

export interface SceneReactionCounts {
  readonly samples: number;
  readonly engaged: number;
  readonly ignored: number;
  readonly notNow: number;
  readonly repeated: number;
  readonly spoken: number;
  readonly updated: number;
}

export interface SceneDecisionSceneStats extends SceneReactionCounts {
  readonly name_fusion_threshold: number;
  readonly speak_threshold: number;
}

export interface SceneDecisionStatsState {
  readonly scenes: Readonly<Record<SceneState, SceneDecisionSceneStats>>;
  readonly topics: Readonly<Record<string, SceneReactionCounts>>;
  readonly apps: Readonly<Record<string, SceneReactionCounts>>;
  readonly times: Readonly<Record<string, SceneReactionCounts>>;
  readonly recent: readonly SceneDecisionEvent[];
  readonly updated: number;
}

export interface SceneDecisionDreamConsolidation {
  readonly entry: MindReviewEntry | null;
  readonly refId: string | null;
  readonly proactivityRefId: string | null;
  readonly patterns: readonly string[];
  readonly processedCount: number;
  readonly state: SceneDecisionStatsState;
  readonly thresholds: SceneThresholds;
  readonly meterState: ProactivityMeterState;
}

const KV_STATS = "scene_decisions.stats";
const KV_PENDING = "scene_decisions.pending";
const snapshotKey = (refId: string) => `scene_decisions.snapshot.${refId}`;
const MAX_EVENTS = 500;
const NAME_STEP = 0.008;
const EAGER_STEP = 0.012;
const ENGAGED_STEP = 0.006;
const MAX_DREAM_SHIFT = 0.08;

const BOUNDS: Readonly<
  Record<
    SceneState,
    { readonly name: readonly [number, number]; readonly speak: readonly [number, number] }
  >
> = {
  owner_alone: { name: [0.25, 0.55], speak: [0.15, 0.55] },
  others_present: { name: [0.45, 0.8], speak: [0.4, 0.85] },
  on_call: { name: [0.85, 0.98], speak: [0.8, 0.99] },
};

const clamp = (n: number, min: number, max: number) =>
  Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : min;
const round = (n: number) => Number(n.toFixed(4));
const normKey = (raw: string) =>
  raw
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_-]+/gu, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 60);

const emptyCounts = (now: number): SceneReactionCounts => ({
  samples: 0,
  engaged: 0,
  ignored: 0,
  notNow: 0,
  repeated: 0,
  spoken: 0,
  updated: now,
});

const emptyScene = (scene: SceneState, now: number): SceneDecisionSceneStats => ({
  ...emptyCounts(now),
  name_fusion_threshold: DEFAULT_SCENE_THRESHOLDS.name_fusion_threshold[scene],
  speak_threshold: DEFAULT_SCENE_THRESHOLDS.speak_threshold[scene],
});

const defaultScenes = (now: number): Record<SceneState, SceneDecisionSceneStats> =>
  Object.fromEntries(SCENE_STATES.map((scene) => [scene, emptyScene(scene, now)])) as Record<
    SceneState,
    SceneDecisionSceneStats
  >;

const defaultState = (now: number): SceneDecisionStatsState => ({
  scenes: defaultScenes(now),
  topics: {},
  apps: {},
  times: {},
  recent: [],
  updated: now,
});

function addReaction(
  counts: SceneReactionCounts | undefined,
  event: SceneDecisionEvent,
): SceneReactionCounts {
  const base = counts ?? emptyCounts(event.at);
  const spoken = SPOKEN_DECISIONS.has(event.decision);
  return {
    samples: base.samples + 1,
    engaged: base.engaged + (event.reaction === "engaged" ? 1 : 0),
    ignored: base.ignored + (event.reaction === "ignored" ? 1 : 0),
    notNow: base.notNow + (event.reaction === "not_now" ? 1 : 0),
    repeated: base.repeated + (event.reaction === "repeated" ? 1 : 0),
    spoken: base.spoken + (spoken ? 1 : 0),
    updated: event.at,
  };
}

const clampSceneThresholds = (
  scene: SceneState,
  stats: SceneReactionCounts & {
    readonly name_fusion_threshold: number;
    readonly speak_threshold: number;
  },
): SceneDecisionSceneStats => ({
  ...stats,
  name_fusion_threshold: round(
    clamp(stats.name_fusion_threshold, BOUNDS[scene].name[0], BOUNDS[scene].name[1]),
  ),
  speak_threshold: round(
    clamp(stats.speak_threshold, BOUNDS[scene].speak[0], BOUNDS[scene].speak[1]),
  ),
});

function applyEvent(
  current: SceneDecisionStatsState,
  event: SceneDecisionEvent,
): SceneDecisionStatsState {
  const scene = current.scenes[event.sceneState] ?? emptyScene(event.sceneState, event.at);
  const counted = addReaction(scene, event);
  const sceneNext = clampSceneThresholds(event.sceneState, {
    ...counted,
    name_fusion_threshold: scene.name_fusion_threshold,
    speak_threshold: scene.speak_threshold,
  });
  const topic = event.topic || "general";
  return {
    scenes: { ...current.scenes, [event.sceneState]: sceneNext },
    topics: { ...current.topics, [topic]: addReaction(current.topics[topic], event) },
    apps: event.app
      ? { ...current.apps, [event.app]: addReaction(current.apps[event.app], event) }
      : current.apps,
    times: { ...current.times, [event.time]: addReaction(current.times[event.time], event) },
    recent: [event, ...current.recent].slice(0, MAX_EVENTS),
    updated: event.at,
  };
}

const proactivityOutcome = (reaction: SceneReaction): ProactivityFeedbackEvent["outcome"] => {
  switch (reaction) {
    case "engaged":
      return "welcomed";
    case "repeated":
      return "acted";
    case "ignored":
      return "ignored";
    case "not_now":
      return "dismissed";
  }
};

/** A miss or a false call is worth listening to again; a call she answered rightly, less so. */
const clipKind = (event: SceneDecisionEvent): LearningClipKind | null => {
  if (event.reaction === "repeated") return "miss";
  if (event.reaction === "not_now" || event.reaction === "ignored")
    return SPOKEN_DECISIONS.has(event.decision) ? "false_call" : null;
  return event.reaction === "engaged" && event.sceneState !== "owner_alone" ? "call" : null;
};

function recordClips(clips: LearningClips, events: readonly SceneDecisionEvent[]) {
  const since = Math.min(...events.map((event) => event.at));
  const span = Math.max(1, Math.max(...events.map((event) => event.at)) - since);
  for (const event of events) {
    const kind = clipKind(event);
    if (kind === null) continue;
    clips.record({
      momentId: event.momentId,
      kind,
      sceneState: event.sceneState,
      at: event.at,
      recent: 1 - (event.at - since) / span,
    });
  }
}

const copyThresholds = (state: SceneDecisionStatsState): SceneThresholds => ({
  name_fusion_threshold: Object.fromEntries(
    SCENE_STATES.map((scene) => [scene, state.scenes[scene].name_fusion_threshold]),
  ) as Record<SceneState, number>,
  speak_threshold: Object.fromEntries(
    SCENE_STATES.map((scene) => [scene, state.scenes[scene].speak_threshold]),
  ) as Record<SceneState, number>,
});

/** Scene-decision outcome store and the reversible dreaming calibration over it. */
export class SceneDecisionStats {
  readonly #db: TessDatabase;
  constructor(db: TessDatabase) {
    ensureMindSchema(db);
    db.sql.prepare("DELETE FROM mind_kv WHERE substr(key, 1, 11) = 'soft_check.'").run();
    db.sql.prepare("DELETE FROM mind_reviews WHERE system='soft-check'").run();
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

  state(): SceneDecisionStatsState {
    const row = this.#db.sql.prepare("SELECT value FROM mind_kv WHERE key=?").get(KV_STATS);
    if (!row) return defaultState(this.#db.now());
    try {
      const parsed = JSON.parse(String(row.value)) as Partial<SceneDecisionStatsState>;
      const fallback = defaultState(this.#db.now());
      const scenes = { ...fallback.scenes };
      for (const scene of SCENE_STATES) {
        const saved = parsed.scenes?.[scene];
        if (!saved) continue;
        scenes[scene] = clampSceneThresholds(scene, {
          ...emptyCounts(typeof saved.updated === "number" ? saved.updated : fallback.updated),
          ...saved,
        });
      }
      return {
        scenes,
        topics: parsed.topics ?? {},
        apps: parsed.apps ?? {},
        times: parsed.times ?? {},
        recent: Array.isArray(parsed.recent) ? parsed.recent : [],
        updated: typeof parsed.updated === "number" ? parsed.updated : fallback.updated,
      };
    } catch {
      return defaultState(this.#db.now());
    }
  }

  pending(): SceneDecisionEvent[] {
    const row = this.#db.sql.prepare("SELECT value FROM mind_kv WHERE key=?").get(KV_PENDING);
    if (!row) return [];
    try {
      const parsed = JSON.parse(String(row.value));
      return Array.isArray(parsed) ? (parsed as SceneDecisionEvent[]) : [];
    } catch {
      return [];
    }
  }

  /** Records one decision as ids and labels only. Dreaming, not this write, changes thresholds. */
  record(input: {
    readonly momentId: string;
    readonly sceneState: SceneState;
    readonly decision: SpeakDecision;
    readonly reaction: SceneReaction;
    readonly topic?: string | null;
    readonly app?: string | null;
    readonly time?: string | null;
    readonly now?: number;
  }): SceneDecisionEvent {
    const now = input.now ?? this.#db.now();
    const event: SceneDecisionEvent = {
      id: NodeCrypto.randomUUID(),
      momentId: input.momentId.trim().slice(0, 160),
      sceneState: input.sceneState,
      decision: input.decision,
      reaction: input.reaction,
      topic: input.topic ? normKey(input.topic) || "general" : "general",
      app: input.app ? normKey(input.app) || null : null,
      time: input.time ? normKey(input.time) || timeOfDayBucket(now) : timeOfDayBucket(now),
      at: now,
    };
    if (!event.momentId) throw new Error("A scene decision needs a moment id.");
    this.#putKv(KV_PENDING, JSON.stringify([...this.pending(), event].slice(-MAX_EVENTS)), now);
    return event;
  }

  /** Drops decision envelopes inside an inclusive millisecond time range, including rollback copies. */
  eraseTimeRange(input: { readonly from?: number; readonly to?: number }): number {
    if (input.from === undefined && input.to === undefined) return 0;
    const from = input.from ?? 0;
    const to = input.to ?? Number.MAX_SAFE_INTEGER;
    const inRange = (event: SceneDecisionEvent) => event.at >= from && event.at <= to;
    const pending = this.pending();
    const keptPending = pending.filter((event) => !inRange(event));
    if (keptPending.length !== pending.length) {
      this.#putKv(KV_PENDING, JSON.stringify(keptPending), this.#db.now());
    }

    const current = this.state();
    const keptRecent = current.recent.filter((event) => !inRange(event));
    if (keptRecent.length !== current.recent.length) {
      this.#putKv(
        KV_STATS,
        JSON.stringify({ ...current, recent: keptRecent, updated: this.#db.now() }),
        this.#db.now(),
      );
    }

    const stateHasRange = (value: unknown) => {
      if (!value || typeof value !== "object") return false;
      const recent = (value as { readonly recent?: unknown }).recent;
      return Array.isArray(recent) && recent.some((event) => inRange(event as SceneDecisionEvent));
    };
    const snapshotHasRange = (value: unknown) => {
      if (!value || typeof value !== "object") return false;
      const snapshot = value as { readonly before?: unknown; readonly after?: unknown };
      return (
        stateHasRange(value) || stateHasRange(snapshot.before) || stateHasRange(snapshot.after)
      );
    };
    for (const row of this.#db.sql
      .prepare(
        "SELECT key, value FROM mind_kv WHERE substr(key, 1, 25) = 'scene_decisions.snapshot.'",
      )
      .all()) {
      try {
        if (snapshotHasRange(JSON.parse(String(row.value)))) {
          this.#db.sql.prepare("DELETE FROM mind_kv WHERE key=?").run(String(row.key));
        }
      } catch {
        // Ignore malformed snapshots during erasure.
      }
    }
    for (const row of this.#db.sql
      .prepare("SELECT id, ref_id, before, after FROM mind_reviews WHERE system='scene-decision'")
      .all()) {
      let eraseEntry = false;
      for (const column of [row.before, row.after]) {
        if (column === null) continue;
        try {
          eraseEntry ||= stateHasRange(JSON.parse(String(column)));
        } catch {
          // Ignore malformed review JSON during erasure.
        }
      }
      if (!eraseEntry) continue;
      const [, meterRef] = String(row.ref_id).split(":");
      if (meterRef) {
        this.#db.sql
          .prepare("DELETE FROM mind_kv WHERE key=?")
          .run(`proactivity.snapshot.${meterRef}`);
      }
      this.#db.sql.prepare("DELETE FROM mind_reviews WHERE id=?").run(String(row.id));
    }

    return pending.length - keptPending.length + current.recent.length - keptRecent.length;
  }

  /** Calibrated thresholds in the exact shape the voice side polls. */
  thresholds(): SceneThresholds {
    return copyThresholds(this.state());
  }

  consolidateDream(input: {
    readonly journal: MindReviewJournal;
    readonly proactivity: ProactivityMeter;
    readonly actor: string;
    readonly now?: number;
    /** Where a name-head retrain's later clips are recorded; the retrain itself is still a stub. */
    readonly clips?: LearningClips;
  }): SceneDecisionDreamConsolidation {
    const now = input.now ?? this.#db.now();
    const events = this.pending();
    const beforeStats = this.state();
    const beforeThresholds = copyThresholds(beforeStats);
    const beforeMeter = input.proactivity.state();
    if (events.length === 0) {
      return {
        entry: null,
        refId: null,
        proactivityRefId: null,
        patterns: [],
        processedCount: 0,
        state: beforeStats,
        thresholds: beforeThresholds,
        meterState: beforeMeter,
      };
    }
    return this.#db.transaction(() => {
      const sceneRef = NodeCrypto.randomUUID();
      const meterRef = NodeCrypto.randomUUID();
      const feedback = events.map((event) => ({
        id: `scene-decision:${event.id}`,
        topic: event.topic,
        outcome: proactivityOutcome(event.reaction),
        activity: event.sceneState,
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

      const deltas = Object.fromEntries(
        SCENE_STATES.map((scene) => [
          scene,
          { name: 0, speak: 0, repeated: 0, eager: 0, engaged: 0 },
        ]),
      ) as Record<
        SceneState,
        { name: number; speak: number; repeated: number; eager: number; engaged: number }
      >;
      for (const event of events) {
        const delta = deltas[event.sceneState];
        if (event.reaction === "repeated") {
          delta.name -= NAME_STEP;
          delta.repeated += 1;
        }
        if (!SPOKEN_DECISIONS.has(event.decision)) continue;
        if (event.reaction === "ignored" || event.reaction === "not_now") {
          delta.speak += EAGER_STEP;
          delta.eager += 1;
        } else if (event.reaction === "engaged") {
          delta.speak -= ENGAGED_STEP;
          delta.engaged += 1;
        }
      }

      const scenes = { ...nextStats.scenes };
      const patterns: string[] = [];
      const moves: string[] = [];
      for (const scene of SCENE_STATES) {
        const delta = deltas[scene];
        const current = scenes[scene];
        const nameShift = clamp(delta.name, -MAX_DREAM_SHIFT, MAX_DREAM_SHIFT);
        const speakShift = clamp(delta.speak, -MAX_DREAM_SHIFT, MAX_DREAM_SHIFT);
        const calibrated = clampSceneThresholds(scene, {
          ...current,
          name_fusion_threshold: current.name_fusion_threshold + nameShift,
          speak_threshold: current.speak_threshold + speakShift,
        });
        scenes[scene] = calibrated;
        if (delta.repeated > 0) patterns.push(`${scene} missed ${delta.repeated} repeated calls`);
        if (delta.eager > 0) patterns.push(`${scene} was too eager ${delta.eager} times`);
        if (delta.engaged > 0)
          patterns.push(`${scene} engaged with ${delta.engaged} spoken replies`);
        const nameBefore = beforeStats.scenes[scene].name_fusion_threshold;
        const speakBefore = beforeStats.scenes[scene].speak_threshold;
        if (calibrated.name_fusion_threshold !== nameBefore)
          moves.push(
            `${scene} name ${nameBefore.toFixed(2)}→${calibrated.name_fusion_threshold.toFixed(2)}`,
          );
        if (calibrated.speak_threshold !== speakBefore)
          moves.push(
            `${scene} speak ${speakBefore.toFixed(2)}→${calibrated.speak_threshold.toFixed(2)}`,
          );
      }
      nextStats = { ...nextStats, scenes, updated: now };

      if (input.clips) recordClips(input.clips, events);
      this.#putKv(
        snapshotKey(sceneRef),
        JSON.stringify({ before: beforeStats, after: nextStats }),
        now,
      );
      this.#putKv(KV_STATS, JSON.stringify(nextStats), now);
      this.#putKv(KV_PENDING, "[]", now);

      const entry = input.journal.record({
        system: "scene-decision",
        refId: `${sceneRef}:${meterRef}`,
        summary: `Scene decisions: ${events.length} outcomes${moves.length > 0 ? `; ${moves.join(", ")}` : ""}`,
        before: JSON.stringify(beforeStats),
        after: JSON.stringify(nextStats),
        evidence: events.map((event) => event.id),
        actor: input.actor,
        status: "applied",
      });
      return {
        entry,
        refId: sceneRef,
        proactivityRefId: meterRef,
        patterns,
        processedCount: events.length,
        state: nextStats,
        thresholds: copyThresholds(nextStats),
        meterState: meter.state,
      };
    });
  }

  /** Restores the counts and thresholds behind one dream entry. The paired meter ref is restored by DreamApplier. */
  restoreSnapshot(refId: string): boolean {
    const row = this.#db.sql
      .prepare("SELECT value FROM mind_kv WHERE key=?")
      .get(snapshotKey(refId));
    if (!row) return false;
    try {
      const parsed = JSON.parse(String(row.value)) as Partial<{
        before: SceneDecisionStatsState;
        after: SceneDecisionStatsState;
      }>;
      const prior = parsed.before ?? (parsed as SceneDecisionStatsState);
      if (parsed.after && JSON.stringify(this.state()) !== JSON.stringify(parsed.after)) {
        return false;
      }
      this.#putKv(KV_STATS, JSON.stringify(prior), prior.updated);
      return true;
    } catch {
      return false;
    }
  }
}
