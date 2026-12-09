import { assert, describe, it } from "@effect/vitest";
import type { LoadGuardSettings } from "@t3tools/contracts";

import {
  admits,
  busiedLoadRatio,
  DEFAULT_LOAD_THRESHOLDS,
  gradeLoad,
  sustainedLoadRatio,
  type LoadSignals,
} from "./admission.ts";

const calm: LoadSignals = {
  pressure: { memory: "none", cpu: "none", io: "none" },
  swapGrowthBytesPerMinute: 0,
  eventLoopStallMs: null,
};
const settings: LoadGuardSettings = {
  enabled: true,
  pauseAt: "severe",
  startSpacingSeconds: 45,
  maxWaitMinutes: 20,
  cpuLoadElevatedRatio: 2,
  cpuLoadSevereRatio: 4,
  diskFreeElevatedGiB: 20,
  diskFreeSevereGiB: 8,
};
const context = {
  now: 1_000_000,
  level: "calm" as const,
  settings,
  lastAdmittedAt: null,
  isOldestWaiter: true,
  anyoneWaiting: false,
  waitingSince: null,
};

describe("admission", () => {
  it("grades the busiest signal and lists the others after it", () => {
    assert.deepStrictEqual(gradeLoad(calm), { level: "calm", reasons: [] });
    assert.deepStrictEqual(
      gradeLoad({
        ...calm,
        pressure: { ...calm.pressure, memory: "elevated" },
        eventLoopStallMs: 20_000,
      }),
      { level: "severe", reasons: ["eventLoop", "memory"] },
    );
  });

  it("treats a swap growing a few gigabytes a minute as severe and a stall of seconds as elevated", () => {
    assert.strictEqual(
      gradeLoad({ ...calm, swapGrowthBytesPerMinute: 4 * 1024 ** 3 }).level,
      "severe",
    );
    assert.strictEqual(gradeLoad({ ...calm, eventLoopStallMs: 6_000 }).level, "elevated");
    assert.strictEqual(gradeLoad({ ...calm, eventLoopStallMs: 1_000 }).level, "calm");
  });

  it("starts everything while calm and nothing while severe", () => {
    assert.isTrue(admits(context));
    assert.isFalse(admits({ ...context, level: "severe" }));
  });

  it("lets one run through per spacing while elevated, or none when set to pause at elevated", () => {
    const elevated = { ...context, level: "elevated" as const };
    assert.isTrue(admits(elevated));
    assert.isFalse(admits({ ...elevated, lastAdmittedAt: elevated.now - 10_000 }));
    assert.isTrue(admits({ ...elevated, lastAdmittedAt: elevated.now - 60_000 }));
    assert.isFalse(admits({ ...elevated, settings: { ...settings, pauseAt: "elevated" } }));
  });

  it("lets only the oldest waiter start once calm again, one per spacing", () => {
    const draining = { ...context, anyoneWaiting: true };
    assert.isFalse(admits({ ...draining, isOldestWaiter: false }));
    assert.isTrue(admits(draining));
    assert.isFalse(admits({ ...draining, lastAdmittedAt: draining.now - 5_000 }));
  });

  it("stops holding a run that has waited past the limit", () => {
    const stuck = {
      ...context,
      level: "severe" as const,
      anyoneWaiting: true,
      waitingSince: context.now - 21 * 60_000,
    };
    assert.isTrue(admits(stuck));
    assert.isFalse(admits({ ...stuck, settings: { ...settings, maxWaitMinutes: 0 } }));
  });

  it("lets expired waiters out one at a time, oldest first and spaced", () => {
    const expired = {
      ...context,
      level: "severe" as const,
      anyoneWaiting: true,
      waitingSince: context.now - 21 * 60_000,
    };
    assert.isFalse(admits({ ...expired, isOldestWaiter: false }));
    assert.isFalse(admits({ ...expired, lastAdmittedAt: expired.now - 5_000 }));
    assert.isTrue(admits({ ...expired, lastAdmittedAt: expired.now - 60_000 }));
  });

  it("starts everything when turned off", () => {
    assert.isTrue(
      admits({ ...context, level: "severe", settings: { ...settings, enabled: false } }),
    );
  });

  it("grades sustained CPU load against the configured ratios", () => {
    assert.deepStrictEqual(gradeLoad({ ...calm, sustainedCpuLoadRatio: 2.5 }), {
      level: "elevated",
      reasons: ["cpu"],
    });
    assert.deepStrictEqual(gradeLoad({ ...calm, sustainedCpuLoadRatio: 9 }), {
      level: "severe",
      reasons: ["cpu"],
    });
    assert.deepStrictEqual(gradeLoad({ ...calm, sustainedCpuLoadRatio: 1.2 }), {
      level: "calm",
      reasons: [],
    });
    assert.deepStrictEqual(
      gradeLoad(
        { ...calm, sustainedCpuLoadRatio: 1.2 },
        { ...DEFAULT_LOAD_THRESHOLDS, cpuElevatedRatio: 1, cpuSevereRatio: 3 },
      ),
      { level: "elevated", reasons: ["cpu"] },
    );
  });

  it("takes the sustained floor across the sample window and needs two samples", () => {
    const samples = [
      { at: 0, ratio: 5 },
      { at: 10_000, ratio: 3 },
      { at: 20_000, ratio: 4 },
    ];
    assert.strictEqual(sustainedLoadRatio(samples, 20_000, 30_000), 3);
    assert.strictEqual(sustainedLoadRatio(samples.slice(0, 1), 20_000, 30_000), null);
    assert.strictEqual(sustainedLoadRatio(samples, 20_000, 5_000), null);
  });

  it("counts a load average only while the CPUs are actually busy", () => {
    // A Mac read 9.6 on 8 cores at 85% idle: load counts disk waits, so it must not grade.
    assert.strictEqual(busiedLoadRatio(5, 0.85), null);
    assert.strictEqual(busiedLoadRatio(5, 0.05), 5);
    assert.strictEqual(busiedLoadRatio(5, null), null);
    assert.strictEqual(busiedLoadRatio(0, 0.85), 0);
    assert.strictEqual(busiedLoadRatio(null, 0.05), null);
  });

  it("grades free disk against the configured thresholds", () => {
    const GiB = 1024 ** 3;
    assert.deepStrictEqual(gradeLoad({ ...calm, diskFreeBytes: 10 * GiB }), {
      level: "elevated",
      reasons: ["disk"],
    });
    assert.deepStrictEqual(gradeLoad({ ...calm, diskFreeBytes: 4 * GiB }), {
      level: "severe",
      reasons: ["disk"],
    });
    assert.deepStrictEqual(gradeLoad({ ...calm, diskFreeBytes: 40 * GiB }), {
      level: "calm",
      reasons: [],
    });
    assert.deepStrictEqual(
      gradeLoad(
        { ...calm, diskFreeBytes: 4 * GiB },
        { ...DEFAULT_LOAD_THRESHOLDS, diskElevatedBytes: 3 * GiB, diskSevereBytes: 2 * GiB },
      ),
      { level: "calm", reasons: [] },
    );
  });
});
