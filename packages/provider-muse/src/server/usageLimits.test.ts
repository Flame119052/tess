import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

import type { MuseSubscriptionUsage } from "./protocol.ts";
import {
  isMuseUsageLimitFailure,
  museCurrentUsageWindows,
  museUsageLimitResetAt,
  museUsageRefreshDue,
  museWaitUntil,
} from "./usageLimits.ts";

const usage = {
  observedAtMs: 1791447762610,
  tier: "tier-1",
  window: { usedPercent: 0, windowDurationMins: 300, resetsAtMs: 1791465557000 },
  weekly: { usedPercent: 5, resetsAtMs: 1791763200000 },
} satisfies MuseSubscriptionUsage;
const nowMs = usage.observedAtMs;
const realRefusal =
  "API error 429: All credentials for model muse-wonder-1.0-contributor are cooling down (last error: rate_limit_exceeded: Subscription quota exhausted. Your usage window resets at 2026-10-13T10:45:52Z.) (after 10 provider attempts)";

describe("Muse usage limit failures", () => {
  it("recognizes Meta's quota refusal and no other failure", () => {
    expect(
      isMuseUsageLimitFailure(
        "API error 429: Subscription quota exhausted. Your usage window resets soon. (rate_limit_error)",
      ),
    ).toBe(true);
    expect(isMuseUsageLimitFailure(realRefusal)).toBe(true);
    expect(isMuseUsageLimitFailure("API error 429: Rate limit exceeded. (rate_limit_error)")).toBe(
      false,
    );
    expect(isMuseUsageLimitFailure("Subscription quota exhausted.")).toBe(false);
    expect(isMuseUsageLimitFailure(undefined)).toBe(false);
  });

  it("resumes once every exhausted window has reset", () => {
    const sessionOut = { ...usage, window: { ...usage.window, usedPercent: 103 } };
    expect(museUsageLimitResetAt(sessionOut, nowMs)).toBe("2026-10-08T13:19:17.000Z");
    const bothOut = { ...sessionOut, weekly: { ...usage.weekly, usedPercent: 100 } };
    expect(museUsageLimitResetAt(bothOut, nowMs)).toBe("2026-10-12T00:00:00.000Z");
  });
});

describe("Muse reset windows", () => {
  const session = {
    id: "session",
    kind: "session" as const,
    label: "Session",
    usedPercent: 100,
    resetsAt: "2026-10-08T13:19:17.000Z",
  };
  const weekly = {
    id: "weekly",
    kind: "weekly" as const,
    label: "Weekly",
    usedPercent: 40,
    resetsAt: "2026-10-12T00:00:00.000Z",
  };
  const afterSessionReset = Date.parse("2026-10-08T13:20:00.000Z");

  it("drops a window whose reset has passed and keeps the active one", () => {
    expect(museCurrentUsageWindows([session, weekly], afterSessionReset)).toEqual([weekly]);
    expect(museCurrentUsageWindows([session], afterSessionReset)).toBeUndefined();
  });

  it("keeps a window whose reset is unknown rather than guessing it reset", () => {
    const unknown = { ...session, resetsAt: undefined };
    expect(museCurrentUsageWindows([unknown], afterSessionReset)).toEqual([unknown]);
  });

  it("is due only while a reading still names a window that has reset", () => {
    expect(museUsageRefreshDue({ windows: [session, weekly] }, afterSessionReset)).toBe(true);
    expect(museUsageRefreshDue({ windows: [weekly] }, afterSessionReset)).toBe(false);
    expect(museUsageRefreshDue(undefined, afterSessionReset)).toBe(false);
  });
});

describe("Muse reset waits", () => {
  it.effect("waits again when the wall clock is still before the reset instant", () =>
    Effect.gen(function* () {
      const at = 10_000;
      let now = 9_000;
      let sleeps = 0;
      const clock: Clock.Clock = {
        currentTimeMillisUnsafe: () => now,
        currentTimeMillis: Effect.sync(() => now),
        currentTimeNanosUnsafe: () => BigInt(now) * 1_000_000n,
        currentTimeNanos: Effect.sync(() => BigInt(now) * 1_000_000n),
        monotonicTimeNanosUnsafe: () => 0n,
        monotonicTimeNanos: Effect.succeed(0n),
        sleep: (duration) =>
          Effect.sync(() => {
            sleeps += 1;
            now =
              sleeps === 1
                ? now + Duration.toMillis(duration) - 500
                : now + Duration.toMillis(duration);
          }),
      };
      yield* museWaitUntil(at).pipe(Effect.provideService(Clock.Clock, clock));
      expect(sleeps).toBe(2);
      expect(now).toBe(at);
    }),
  );
});
