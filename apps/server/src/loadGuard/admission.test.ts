import { assert, describe, it } from "@effect/vitest";
import { DEFAULT_LOAD_GUARD_SETTINGS, type LoadGuardSettings } from "@t3tools/contracts";

import {
  admits,
  busiedLoadRatio,
  gradeLoad,
  reserveBlocked,
  sustainedLoadRatio,
  type LoadSignals,
} from "./admission.ts";

const GiB = 1024 ** 3;
const calm: LoadSignals = {
  pressure: { memory: "none", cpu: "none", io: "none" },
  memoryFreeShare: 0.8,
  swapGrowthBytesPerMinute: 0,
  eventLoopStallMs: null,
  sustainedCpuLoadRatio: 0,
  diskFreeBytes: 100 * GiB,
};
const settings: LoadGuardSettings = { ...DEFAULT_LOAD_GUARD_SETTINGS };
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
    assert.deepStrictEqual(gradeLoad(calm, settings), { level: "calm", causes: [] });
    assert.deepStrictEqual(
      gradeLoad(
        {
          ...calm,
          pressure: { ...calm.pressure, memory: "elevated" },
          eventLoopStallMs: 20_000,
        },
        settings,
      ),
      {
        level: "severe",
        causes: [
          { reason: "eventLoop", level: "severe" },
          { reason: "memory", level: "elevated" },
        ],
      },
    );
  });

  it("grades a swap growing a few gigabytes a minute as severe, with its rate", () => {
    const grade = gradeLoad({ ...calm, swapGrowthBytesPerMinute: 4 * GiB }, settings);
    assert.strictEqual(grade.level, "severe");
    assert.deepStrictEqual(grade.causes, [
      { reason: "swap", level: "severe", measure: { value: 4, unit: "gibibytesPerMinute" } },
    ]);
    assert.strictEqual(gradeLoad({ ...calm, eventLoopStallMs: 6_000 }, settings).level, "elevated");
    assert.strictEqual(gradeLoad({ ...calm, eventLoopStallMs: 1_000 }, settings).level, "calm");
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

  it("holds while memory is short, naming the share that is free", () => {
    assert.deepStrictEqual(gradeLoad({ ...calm, memoryFreeShare: 0.05 }, settings), {
      level: "severe",
      causes: [{ reason: "memory", level: "severe", measure: { value: 5, unit: "percentFree" } }],
    });
    assert.deepStrictEqual(
      gradeLoad({ ...calm, memoryFreeShare: 0.05 }, { ...settings, memoryFreePercent: 4 }),
      { level: "calm", causes: [] },
    );
    assert.deepStrictEqual(
      gradeLoad(
        { ...calm, memoryFreeShare: 0.05, pressure: { ...calm.pressure, memory: "severe" } },
        { ...settings, memoryEnabled: false },
      ),
      { level: "calm", causes: [] },
    );
  });

  it("holds while sustained CPU load is over its threshold", () => {
    assert.deepStrictEqual(gradeLoad({ ...calm, sustainedCpuLoadRatio: 4.5 }, settings), {
      level: "severe",
      causes: [{ reason: "cpu", level: "severe", measure: { value: 4.5, unit: "loadPerCore" } }],
    });
    assert.deepStrictEqual(
      gradeLoad({ ...calm, sustainedCpuLoadRatio: 4.5 }, { ...settings, cpuLoadPerCore: 8 }),
      { level: "calm", causes: [] },
    );
    assert.deepStrictEqual(
      gradeLoad(
        { ...calm, sustainedCpuLoadRatio: 9, pressure: { ...calm.pressure, cpu: "severe" } },
        { ...settings, cpuEnabled: false },
      ),
      { level: "calm", causes: [] },
    );
  });

  it("holds while free disk is under its threshold, naming the space left", () => {
    assert.deepStrictEqual(gradeLoad({ ...calm, diskFreeBytes: 4 * GiB }, settings), {
      level: "severe",
      causes: [
        {
          reason: "disk",
          level: "severe",
          measure: { value: 4, unit: "gibibytesFree" },
        },
      ],
    });
    assert.deepStrictEqual(
      gradeLoad({ ...calm, diskFreeBytes: 4 * GiB }, { ...settings, diskFreeGiB: 2 }),
      { level: "calm", causes: [] },
    );
    assert.deepStrictEqual(
      gradeLoad({ ...calm, diskFreeBytes: 4 * GiB }, { ...settings, diskEnabled: false }),
      { level: "calm", causes: [] },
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

  it("holds a run that would dip into this machine's own reserve", () => {
    const signals: LoadSignals = {
      ...calm,
      memoryAvailableGb: 3,
      memoryTotalGb: 16,
      cpuFreeCores: 4,
    };
    const reserved = { ...settings, reserve: { memoryGb: 2.5, cpu: 1 } };
    // 3 GB free leaves 0.5 GB above the reserve: heavy (4 GB) and medium (1.5 GB) dip in, light fits.
    assert.strictEqual(reserveBlocked(signals, reserved, "heavy")?.reason, "memory");
    assert.strictEqual(reserveBlocked(signals, reserved, "medium")?.reason, "memory");
    assert.strictEqual(reserveBlocked(signals, reserved, "light"), null);
    // CPU: 1.2 free cores leaves 0.2 above a 1-CPU reserve; light needs 0.25.
    assert.strictEqual(
      reserveBlocked({ ...signals, memoryAvailableGb: 32, cpuFreeCores: 1.2 }, reserved, "light")
        ?.reason,
      "cpu",
    );
    // No reserve setting: the machine default keeps 15% of RAM (2.4 GB of 16).
    assert.strictEqual(reserveBlocked(signals, settings, "medium")?.reason, "memory");
    assert.strictEqual(reserveBlocked(signals, settings, "light"), null);
    // Unknown free resources prove nothing; admission stays with the other grades.
    assert.strictEqual(
      reserveBlocked(
        { ...signals, memoryAvailableGb: null, cpuFreeCores: null },
        reserved,
        "heavy",
      ),
      null,
    );
  });

  it("counts a load average only while the CPUs are actually busy", () => {
    // A Mac read 9.6 on 8 cores at 85% idle: load counts disk waits, so it must not grade.
    assert.strictEqual(busiedLoadRatio(5, 0.85), 0);
    assert.strictEqual(busiedLoadRatio(5, 0.05), 5);
    assert.strictEqual(busiedLoadRatio(5, null), null);
    assert.strictEqual(busiedLoadRatio(0, 0.85), 0);
    assert.strictEqual(busiedLoadRatio(null, 0.05), null);
  });
});
