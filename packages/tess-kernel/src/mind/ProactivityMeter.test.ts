// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- standalone kernel unit test uses a temp directory and deterministic local timestamps.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import { createMindStores } from "./MindStores.ts";
import { PersonalMemoryStore } from "../memory/PersonalMemoryStore.ts";
import { TessDatabase } from "../storage/TessDatabase.ts";

function makeMind(startMs = Date.UTC(2026, 11, 5, 10, 0, 0)) {
  let now = startMs;
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "tess-proactivity-"));
  const db = new TessDatabase(dir, () => now);
  const personal = new PersonalMemoryStore(db);
  const mind = createMindStores(db, personal);
  return {
    mind,
    setNow: (ms: number) => {
      now = ms;
    },
    cleanup: () => {
      db.close();
      NodeFS.rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe("ProactivityMeter", () => {
  it("rises on acted/welcomed, falls on dismissed/ignored, and has no fixed 3/day cap", () => {
    const { mind, cleanup } = makeMind();
    try {
      const start = mind.proactivity.state();
      expect(start.overall).toBe(0.5);

      mind.proactivity.record({ topic: "ci", outcome: "acted" });
      mind.proactivity.record({ topic: "ci", outcome: "welcomed" });
      const raised = mind.proactivity.state();
      expect(raised.overall).toBeGreaterThan(start.overall);
      expect(raised.topics.ci!.score).toBeGreaterThan(0.5);

      // More than 3 useful notes at natural boundaries are allowed when the meter supports them.
      for (let i = 0; i < 5; i++) {
        const decision = mind.proactivity.shouldSpeak({
          topic: "ci",
          importance: 0.72,
          atBoundary: true,
          inFlow: false,
          reason: `CI check #${i + 1} failed`,
          source: "GitHub",
        });
        expect(decision.allow).toBe(true);
      }

      mind.proactivity.record({ topic: "news", outcome: "dismissed" });
      mind.proactivity.record({ topic: "news", outcome: "ignored" });
      const lowered = mind.proactivity.state();
      expect(lowered.topics.news!.score).toBeLessThan(0.5);
    } finally {
      cleanup();
    }
  });

  it("enforces hard rules: never mid-flow, only at natural boundaries, always with reason and source", () => {
    const { mind, cleanup } = makeMind();
    try {
      expect(
        mind.proactivity.shouldSpeak({
          topic: "ci",
          importance: 0.99,
          atBoundary: true,
          inFlow: true,
          reason: "CI failed",
          source: "GitHub",
        }).reason,
      ).toBe("mid_flow");

      expect(
        mind.proactivity.shouldSpeak({
          topic: "ci",
          importance: 0.99,
          atBoundary: false,
          inFlow: false,
          reason: "CI failed",
          source: "GitHub",
        }).reason,
      ).toBe("not_boundary");

      expect(
        mind.proactivity.shouldSpeak({
          topic: "ci",
          importance: 0.99,
          atBoundary: true,
          inFlow: false,
          reason: "",
          source: "GitHub",
        }).reason,
      ).toBe("missing_reason_or_source");
    } finally {
      cleanup();
    }
  });

  it("suppresses a repeatedly dismissed topic for 7 days and supports owner nudge/set/reset", () => {
    const t0 = Date.UTC(2026, 11, 5, 10, 0, 0);
    const { mind, setNow, cleanup } = makeMind(t0);
    try {
      mind.proactivity.record({ topic: "weather", outcome: "dismissed", now: t0 });
      mind.proactivity.record({ topic: "weather", outcome: "dismissed", now: t0 + 1_000 });
      mind.proactivity.record({ topic: "weather", outcome: "dismissed", now: t0 + 2_000 });

      const blocked = mind.proactivity.shouldSpeak({
        topic: "weather",
        importance: 0.95,
        atBoundary: true,
        inFlow: false,
        reason: "Rain later",
        source: "Weather",
        now: t0 + 3_000,
      });
      expect(blocked.allow).toBe(false);
      expect(blocked.reason).toBe("topic_suppressed");

      // Owner nudge / reset reverses suppression cleanly.
      mind.proactivity.reset({ topic: "weather", now: t0 + 4_000 });
      expect(mind.proactivity.state().topics.weather).toBeUndefined();

      mind.proactivity.nudge({ delta: 0.2, now: t0 + 5_000 });
      expect(mind.proactivity.state().overall).toBeGreaterThan(0.5);

      mind.proactivity.setLevel({ level: 0.85, topic: "ci", now: t0 + 6_000 });
      expect(mind.proactivity.state().topics.ci!.score).toBe(0.85);

      mind.proactivity.reset({ now: t0 + 7_000 });
      expect(mind.proactivity.state().overall).toBe(0.5);
      expect(mind.proactivity.state().topics).toEqual({});

      // After 7 days suppression also expires naturally.
      mind.proactivity.record({ topic: "alerts", outcome: "dismissed", now: t0 + 10_000 });
      mind.proactivity.record({ topic: "alerts", outcome: "dismissed", now: t0 + 11_000 });
      mind.proactivity.record({ topic: "alerts", outcome: "dismissed", now: t0 + 12_000 });
      setNow(t0 + 8 * 86_400_000);
      const expired = mind.proactivity.shouldSpeak({
        topic: "alerts",
        importance: 0.95,
        atBoundary: true,
        inFlow: false,
        reason: "Major outage",
        source: "Monitor",
        now: t0 + 8 * 86_400_000,
      });
      expect(expired.reason).not.toBe("topic_suppressed");
    } finally {
      cleanup();
    }
  });

  it("keeps voice-scene tolerance monotone with the meter", () => {
    const day = Date.UTC(2026, 11, 5, 10, 0, 0);
    const { mind, cleanup } = makeMind(day);
    try {
      mind.proactivity.setLevel({ level: 0.2, now: day });
      const low = mind.proactivity.tolerance("owner_alone");
      mind.proactivity.setLevel({ level: 0.5, now: day + 1_000 });
      const neutral = mind.proactivity.tolerance("owner_alone");
      mind.proactivity.setLevel({ level: 0.8, now: day + 2_000 });
      const high = mind.proactivity.tolerance("owner_alone");
      expect(low).toBeLessThan(neutral);
      expect(neutral).toBeLessThan(high);
      for (const value of [low, neutral, high]) {
        expect(value).toBeGreaterThanOrEqual(0);
        expect(value).toBeLessThanOrEqual(1);
      }
      expect(mind.proactivity.tolerance("owner_alone")).toBeGreaterThan(
        mind.proactivity.tolerance("others_present"),
      );
      expect(mind.proactivity.tolerance("others_present")).toBeGreaterThan(
        mind.proactivity.tolerance("on_call"),
      );
    } finally {
      cleanup();
    }
  });

  it("consolidates a day of feedback in a dream pass and restores the prior meter on journal rollback", () => {
    const day = new Date(2026, 11, 5, 9, 0, 0).getTime();
    const { mind, cleanup } = makeMind(day);
    try {
      const preDream = mind.proactivity.state();
      const feedback = [
        { id: "f1", topic: "ci", outcome: "acted" as const, activity: "coding", at: day },
        { id: "f2", topic: "ci", outcome: "acted" as const, activity: "coding", at: day + 60_000 },
        {
          id: "f3",
          topic: "ci",
          outcome: "welcomed" as const,
          activity: "coding",
          at: day + 120_000,
        },
        {
          id: "f4",
          topic: "social",
          outcome: "dismissed" as const,
          activity: "coding",
          at: day + 180_000,
        },
        {
          id: "f5",
          topic: "social",
          outcome: "dismissed" as const,
          activity: "coding",
          at: day + 240_000,
        },
        {
          id: "f6",
          topic: "social",
          outcome: "dismissed" as const,
          activity: "coding",
          at: day + 300_000,
        },
      ];

      const consolidated = mind.dream.consolidateProactivity({
        actor: "dream:test",
        feedback,
        now: day + 3_600_000,
      });
      expect(consolidated).not.toBeNull();
      expect(consolidated!.entry).not.toBeNull();
      expect(consolidated!.entry!.system).toBe("proactivity");
      expect(consolidated!.processedCount).toBe(6);
      expect(consolidated!.state.topics.ci!.score).toBeGreaterThan(0.7);
      expect(consolidated!.state.topics.social!.suppressedUntil).not.toBeNull();
      expect(consolidated!.briefingLine).toContain("ci");
      expect(consolidated!.briefingLine).toContain("social");
      expect(mind.proactivity.latestDreamBriefing(day + 3_600_000)).toBe(
        consolidated!.briefingLine,
      );

      // Rolling back the review-journal entry restores the exact pre-dream meter and clears the briefing.
      const entry = consolidated!.entry!;
      mind.reviews.decide({
        id: entry.id,
        decision: "rollback",
        expectedRevision: entry.revision,
        reason: "too aggressive",
      });
      const restored = mind.proactivity.state();
      expect(restored.overall).toBe(preDream.overall);
      expect(restored.topics).toEqual(preDream.topics);
      expect(mind.proactivity.latestDreamBriefing(day + 3_600_000)).toBeNull();
    } finally {
      cleanup();
    }
  });
});
