import { assert, describe, it } from "@effect/vitest";
import type { LoadGuardSettings } from "@t3tools/contracts";

import { admits, gradeLoad, type LoadSignals } from "./admission.ts";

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

it("starts everything when turned off", () => {
  assert.isTrue(admits({ ...context, level: "severe", settings: { ...settings, enabled: false } }));
});
});
