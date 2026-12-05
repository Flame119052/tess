// @effect-diagnostics nodeBuiltinImport:off globalDate:off -- standalone kernel unit test uses a temp directory and deterministic local timestamps.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import { PersonalMemoryStore } from "../memory/PersonalMemoryStore.ts";
import { TessDatabase } from "../storage/TessDatabase.ts";
import { createMindStores } from "./MindStores.ts";
import {
  SOFT_CHECK_DEFAULT_HIGH,
  SOFT_CHECK_DEFAULT_LOW,
  calibrateSoftCheckBand,
} from "./SoftCheckStats.ts";

function makeMind(startMs = Date.UTC(2026, 11, 5, 10, 0, 0)) {
  let now = startMs;
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "tess-soft-check-"));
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

describe("SoftCheckStats", () => {
  it("keeps raw outcomes pending until dreaming, then moves the meter and calibrated band", () => {
    const day = Date.UTC(2026, 11, 5, 10, 0, 0);
    const { mind, cleanup } = makeMind(day);
    try {
      const beforeMeter = mind.proactivity.state();
      const beforeBand = mind.softCheck.thresholds({ topic: "ci", now: day });
      expect(beforeBand.low).toBe(SOFT_CHECK_DEFAULT_LOW);
      expect(beforeBand.high).toBe(SOFT_CHECK_DEFAULT_HIGH);

      for (let i = 0; i < 8; i++) {
        mind.softCheck.record({
          outcome: "yes",
          confidence: 0.62,
          topic: "ci",
          app: "T3 Code",
          activity: "coding",
          now: day + i * 60_000,
        });
      }
      for (let i = 0; i < 8; i++) {
        mind.softCheck.record({
          outcome: i < 6 ? "no" : "dismissed",
          confidence: 0.68,
          topic: "social",
          app: "Messages",
          activity: "coding",
          now: day + (8 + i) * 60_000,
        });
      }

      expect(mind.proactivity.state()).toEqual(beforeMeter);
      expect(mind.softCheck.thresholds({ topic: "ci", now: day })).toEqual(beforeBand);

      const consolidated = mind.dream.consolidateSoftChecks({
        actor: "dream:test",
        now: day + 3_600_000,
      });
      expect(consolidated).not.toBeNull();
      expect(consolidated!.entry?.system).toBe("soft-check");
      expect(consolidated!.processedCount).toBe(16);
      expect(mind.softCheck.pending()).toEqual([]);

      const meter = mind.proactivity.state();
      expect(meter.overall).not.toBe(beforeMeter.overall);
      expect(meter.topics.ci!.score).toBeGreaterThan(beforeMeter.topics.ci?.score ?? 0.5);
      expect(meter.topics.social!.score).toBeLessThan(0.5);
      expect(meter.activities.coding!.samples).toBe(16);

      const ciBand = mind.softCheck.thresholds({
        topic: "ci",
        app: "T3 Code",
        activity: "coding",
        now: day + 3_600_000,
      });
      const socialBand = mind.softCheck.thresholds({
        topic: "social",
        app: "Messages",
        activity: "coding",
        now: day + 3_600_000,
      });
      expect(ciBand.source).toBe("topic");
      expect(ciBand.low).toBeLessThan(SOFT_CHECK_DEFAULT_LOW);
      expect(ciBand.high).toBeGreaterThan(SOFT_CHECK_DEFAULT_HIGH);
      expect(socialBand.low).toBeGreaterThan(SOFT_CHECK_DEFAULT_LOW);
      expect(socialBand.high).toBeLessThan(SOFT_CHECK_DEFAULT_HIGH);
      expect(consolidated!.patterns.join(" ")).toContain("ci");
      expect(consolidated!.patterns.join(" ")).toContain("social");

      const entry = consolidated!.entry!;
      mind.reviews.decide({
        id: entry.id,
        decision: "rollback",
        expectedRevision: entry.revision,
        reason: "too much change",
      });
      expect(mind.proactivity.state()).toEqual(beforeMeter);
      expect(mind.softCheck.state().overall.samples).toBe(0);
      expect(mind.softCheck.thresholds({ topic: "ci", now: day })).toEqual(beforeBand);
    } finally {
      cleanup();
    }
  });

  it("keeps every calibrated band inside safe bounds with a minimum width", () => {
    const now = Date.UTC(2026, 11, 5, 10, 0, 0);
    for (const outcome of ["yes", "no", "silence", "dismissed"] as const) {
      const band = calibrateSoftCheckBand({
        samples: 100,
        yes: outcome === "yes" ? 100 : 0,
        no: outcome === "no" ? 100 : 0,
        silence: outcome === "silence" ? 100 : 0,
        dismissed: outcome === "dismissed" ? 100 : 0,
        updated: now,
      });
      expect(band.low).toBeGreaterThanOrEqual(0.45);
      expect(band.low).toBeLessThanOrEqual(0.68);
      expect(band.high).toBeGreaterThanOrEqual(0.7);
      expect(band.high).toBeLessThanOrEqual(0.9);
      expect(band.high - band.low).toBeGreaterThanOrEqual(0.12);
    }
  });
});
