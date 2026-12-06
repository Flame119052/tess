// @effect-diagnostics nodeBuiltinImport:off globalDate:off -- standalone kernel unit test uses a temp directory and deterministic timestamps.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import { PersonalMemoryStore } from "../memory/PersonalMemoryStore.ts";
import { TessDatabase } from "../storage/TessDatabase.ts";
import { compareCallEval } from "./CallEval.ts";
import { createMindStores } from "./MindStores.ts";

function makeMind(startMs = Date.UTC(2026, 11, 5, 9, 0, 0)) {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "tess-scenes-"));
  const db = new TessDatabase(dir, () => startMs);
  const mind = createMindStores(db, new PersonalMemoryStore(db));
  return {
    mind,
    cleanup: () => {
      db.close();
      NodeFS.rmSync(dir, { recursive: true, force: true });
    },
  };
}

const record = (
  mind: ReturnType<typeof makeMind>["mind"],
  input: {
    readonly sceneState: "owner_alone" | "others_present" | "on_call";
    readonly decision: "answer" | "micro_ack" | "soft_offer" | "park" | "silent";
    readonly reaction: "engaged" | "ignored" | "not_now" | "repeated";
  },
  index: number,
  day: number,
) =>
  mind.sceneDecisions.record({
    momentId: `moment-${input.sceneState}-${index}`,
    sceneState: input.sceneState,
    decision: input.decision,
    reaction: input.reaction,
    topic: "calendar",
    app: "voice",
    time: "morning",
    now: day + index * 60_000,
  });

describe("SceneDecisionStats dreaming", () => {
  it("moves a day of synthetic outcomes in the signal direction inside safe bounds", () => {
    const day = Date.UTC(2026, 11, 5, 9, 0, 0);
    const { mind, cleanup } = makeMind(day);
    try {
      const before = mind.sceneDecisions.thresholds();
      const events = [
        ...Array.from({ length: 4 }, () => ({
          sceneState: "owner_alone" as const,
          decision: "silent" as const,
          reaction: "repeated" as const,
        })),
        ...Array.from({ length: 2 }, () => ({
          sceneState: "others_present" as const,
          decision: "answer" as const,
          reaction: "ignored" as const,
        })),
        ...Array.from({ length: 2 }, () => ({
          sceneState: "others_present" as const,
          decision: "soft_offer" as const,
          reaction: "not_now" as const,
        })),
        ...Array.from({ length: 3 }, () => ({
          sceneState: "on_call" as const,
          decision: "answer" as const,
          reaction: "engaged" as const,
        })),
      ];
      events.forEach((event, index) => record(mind, event, index, day));

      const dream = mind.dream.consolidateSceneDecisions({
        actor: "dream:test",
        now: day + 23 * 3_600_000,
      });

      expect(dream).not.toBeNull();
      expect(dream!.entry).not.toBeNull();
      expect(dream!.entry!.system).toBe("scene-decision");
      expect(dream!.processedCount).toBe(events.length);
      const after = dream!.thresholds;
      expect(after.name_fusion_threshold.owner_alone).toBeLessThan(
        before.name_fusion_threshold.owner_alone,
      );
      expect(after.speak_threshold.others_present).toBeGreaterThan(
        before.speak_threshold.others_present,
      );
      expect(after.speak_threshold.on_call).toBeLessThan(before.speak_threshold.on_call);
      for (const scene of ["owner_alone", "others_present", "on_call"] as const) {
        expect(after.name_fusion_threshold[scene]).toBeGreaterThanOrEqual(0);
        expect(after.name_fusion_threshold[scene]).toBeLessThanOrEqual(1);
        expect(after.speak_threshold[scene]).toBeGreaterThanOrEqual(0);
        expect(after.speak_threshold[scene]).toBeLessThanOrEqual(1);
      }
      expect(dream!.meterState.activities.owner_alone?.samples).toBeGreaterThan(0);
    } finally {
      cleanup();
    }
  });

  it("never lowers the on-call name threshold below its strict floor", () => {
    const day = Date.UTC(2026, 11, 5, 9, 0, 0);
    const { mind, cleanup } = makeMind(day);
    try {
      for (let index = 0; index < 30; index++) {
        record(
          mind,
          { sceneState: "on_call", decision: "silent", reaction: "repeated" },
          index,
          day,
        );
      }
      const dream = mind.dream.consolidateSceneDecisions({
        actor: "dream:test",
        now: day + 86_400_000,
      });
      expect(dream!.thresholds.name_fusion_threshold.on_call).toBeGreaterThanOrEqual(0.85);
      expect(dream!.thresholds.name_fusion_threshold.on_call).toBe(0.85);
    } finally {
      cleanup();
    }
  });

  it("refuses to roll back an older dream over a newer one", () => {
    const day = Date.UTC(2026, 11, 5, 9, 0, 0);
    const { mind, cleanup } = makeMind(day);
    try {
      const initialThresholds = mind.sceneDecisions.thresholds();
      const initialMeter = mind.proactivity.state();
      for (let index = 0; index < 2; index++) {
        record(
          mind,
          { sceneState: "owner_alone", decision: "answer", reaction: "ignored" },
          index,
          day,
        );
      }
      const first = mind.dream.consolidateSceneDecisions({
        actor: "dream:test",
        now: day + 3_600_000,
      })!;
      for (let index = 2; index < 4; index++) {
        record(
          mind,
          { sceneState: "owner_alone", decision: "answer", reaction: "ignored" },
          index,
          day,
        );
      }
      const second = mind.dream.consolidateSceneDecisions({
        actor: "dream:test",
        now: day + 7_200_000,
      })!;
      expect(second.thresholds).not.toEqual(first.thresholds);
      const latestThresholds = mind.sceneDecisions.thresholds();
      const latestMeter = mind.proactivity.state();

      expect(() =>
        mind.reviews.decide({
          id: first.entry!.id,
          decision: "rollback",
          expectedRevision: first.entry!.revision,
        }),
      ).toThrow("rollback snapshot");
      expect(mind.sceneDecisions.thresholds()).toEqual(latestThresholds);
      expect(mind.proactivity.state()).toEqual(latestMeter);

      mind.reviews.decide({
        id: second.entry!.id,
        decision: "rollback",
        expectedRevision: second.entry!.revision,
      });
      expect(mind.sceneDecisions.thresholds()).toEqual(first.thresholds);
      expect(mind.proactivity.state()).toEqual(first.meterState);

      mind.reviews.decide({
        id: first.entry!.id,
        decision: "rollback",
        expectedRevision: first.entry!.revision,
      });
      expect(mind.sceneDecisions.thresholds()).toEqual(initialThresholds);
      expect(mind.proactivity.state()).toEqual(initialMeter);
    } finally {
      cleanup();
    }
  });

  it("leaves both stores unchanged when one rollback snapshot is unreadable", () => {
    const day = Date.UTC(2026, 11, 5, 9, 0, 0);
    const { mind, cleanup } = makeMind(day);
    try {
      for (let index = 0; index < 4; index++) {
        record(
          mind,
          { sceneState: "owner_alone", decision: "answer", reaction: "ignored" },
          index,
          day,
        );
      }
      const dream = mind.dream.consolidateSceneDecisions({
        actor: "dream:test",
        now: day + 86_400_000,
      })!;
      const entry = dream.entry!;
      const afterThresholds = mind.sceneDecisions.thresholds();
      const afterMeter = mind.proactivity.state();
      const [, meterRef] = entry.refId.split(":");
      const meterKey = `proactivity.snapshot.${meterRef}`;
      const snapshot = mind.kv.get(meterKey)!;
      mind.kv.set(meterKey, "not json", snapshot.revision);

      expect(() =>
        mind.reviews.decide({
          id: entry.id,
          decision: "rollback",
          expectedRevision: entry.revision,
          reason: "bad calibration",
        }),
      ).toThrow("Scene-decision meter rollback snapshot");
      expect(mind.sceneDecisions.thresholds()).toEqual(afterThresholds);
      expect(mind.proactivity.state()).toEqual(afterMeter);
      expect(mind.reviews.get(entry.id)!.status).toBe("applied");
    } finally {
      cleanup();
    }
  });

  it("rolls back one dream entry to the previous thresholds and meter state", () => {
    const day = Date.UTC(2026, 11, 5, 9, 0, 0);
    const { mind, cleanup } = makeMind(day);
    try {
      const beforeThresholds = mind.sceneDecisions.thresholds();
      const beforeMeter = mind.proactivity.state();
      for (let index = 0; index < 6; index++) {
        record(
          mind,
          { sceneState: "others_present", decision: "answer", reaction: "ignored" },
          index,
          day,
        );
      }
      const dream = mind.dream.consolidateSceneDecisions({
        actor: "dream:test",
        now: day + 86_400_000,
      });
      expect(dream!.thresholds).not.toEqual(beforeThresholds);
      const entry = dream!.entry!;
      mind.reviews.decide({
        id: entry.id,
        decision: "rollback",
        expectedRevision: entry.revision,
        reason: "bad calibration",
      });
      expect(mind.sceneDecisions.thresholds()).toEqual(beforeThresholds);
      expect(mind.proactivity.state()).toEqual(beforeMeter);
    } finally {
      cleanup();
    }
  });
});

describe("SceneDecisionStats keep or rollback", () => {
  const day = Date.UTC(2026, 11, 5, 9, 0, 0);

  const dayOfOutcomes = () => {
    const made = makeMind(day);
    for (let index = 0; index < 6; index++) {
      record(
        made.mind,
        { sceneState: "others_present", decision: "answer", reaction: "ignored" },
        index,
        day,
      );
      record(
        made.mind,
        { sceneState: "owner_alone", decision: "silent", reaction: "repeated" },
        index + 100,
        day,
      );
      record(
        made.mind,
        { sceneState: "on_call", decision: "answer", reaction: "engaged" },
        index + 200,
        day,
      );
    }
    return made;
  };

  it("keeps a calibration the held-out calls did not lose on", () => {
    const { mind, cleanup } = dayOfOutcomes();
    try {
      const dream = mind.dream.consolidateSceneDecisions({
        actor: "dream:test",
        now: day + 86_400_000,
      });
      const entry = dream!.entry!;
      const calibrated = mind.sceneDecisions.thresholds();
      // The gate grades before and after; no worse on either count keeps the change.
      const verdict = compareCallEval(
        { takes: 26, caught: 18, falseCalls: 3 },
        { takes: 26, caught: 18, falseCalls: 3 },
      );
      expect(verdict.keep).toBe(true);
      const kept = mind.reviews.decide({
        id: entry.id,
        decision: "accept",
        expectedRevision: entry.revision,
        reason: verdict.reason,
      });
      expect(kept.status).toBe("accepted");
      expect(mind.sceneDecisions.thresholds()).toEqual(calibrated);
      expect(kept.reason).toContain("held-out");
    } finally {
      cleanup();
    }
  });

  it("rolls the whole night's change back when the held-out calls regress", () => {
    const { mind, cleanup } = dayOfOutcomes();
    try {
      const beforeThresholds = mind.sceneDecisions.thresholds();
      const beforeMeter = mind.proactivity.state();
      const dream = mind.dream.consolidateSceneDecisions({
        actor: "dream:test",
        now: day + 86_400_000,
      });
      const entry = dream!.entry!;
      const verdict = compareCallEval(
        { takes: 26, caught: 18, falseCalls: 3 },
        { takes: 26, caught: 15, falseCalls: 3 },
      );
      expect(verdict.keep).toBe(false);
      const rolled = mind.reviews.decide({
        id: entry.id,
        decision: "rollback",
        expectedRevision: entry.revision,
        reason: verdict.reason,
      });
      expect(rolled.status).toBe("rolled_back");
      // Thresholds and the interruption tolerance both go back, not just the thresholds.
      expect(mind.sceneDecisions.thresholds()).toEqual(beforeThresholds);
      expect(mind.proactivity.state()).toEqual(beforeMeter);
    } finally {
      cleanup();
    }
  });

  it("records what a later name-head retrain should listen to, once per moment", () => {
    const { mind, cleanup } = dayOfOutcomes();
    try {
      expect(mind.clips.size).toBe(0);
      mind.dream.consolidateSceneDecisions({ actor: "dream:test", now: day + 86_400_000 });
      // Misses and false calls are worth another listen; answered calls count for less.
      const clips = mind.clips.pending(64);
      expect(clips.length).toBeGreaterThan(0);
      expect(clips.length).toBeLessThanOrEqual(mind.clips.maxRows);
      expect(new Set(clips.map((clip) => clip.momentId)).size).toBe(clips.length);
      expect(clips.some((clip) => clip.kind === "miss")).toBe(true);
      expect(clips.some((clip) => clip.kind === "false_call")).toBe(true);
      // The same moment never lands twice, however many dreams pass over it.
      mind.sceneDecisions.record({
        momentId: clips[0]!.momentId,
        sceneState: "owner_alone",
        decision: "silent",
        reaction: "repeated",
        now: day + 200_000_000,
      });
      mind.dream.consolidateSceneDecisions({ actor: "dream:test", now: day + 200_000_000 });
      expect(mind.clips.size).toBe(clips.length);
    } finally {
      cleanup();
    }
  });
});
