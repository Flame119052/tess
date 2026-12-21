import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import { billingProblem, miniMaxUsageLimits } from "./account.ts";
import { makeMiniMaxCodeUsageLimitsReader } from "./usage.ts";

const CHECKED_AT = "2026-01-01T00:00:00.000Z";
const RESET_MS = Date.parse("2026-01-01T05:00:00.000Z");

const oauth = { providerId: "minimax_oauth", enabled: true, active: true, hasApiKey: false };
const payload = (extra: Record<string, unknown>) =>
  JSON.stringify({ minimaxModelSource: "token_plan", providers: [oauth], ...extra });

describe("MiniMax Code usage", () => {
  it("maps Token Plan quota windows without inventing a reading", () => {
    const limits = miniMaxUsageLimits(
      payload({
        tokenPlanQuotaState: "available",
        tokenPlanQuota: {
          fiveHour: { remainingPercent: 25, resetAtMs: RESET_MS, unlimited: false },
          weekly: { remainingPercent: 80, resetAtMs: RESET_MS, unlimited: false },
          video: { remainingCount: 3, totalCount: 10, resetAtMs: RESET_MS, unlimited: false },
        },
      }),
      CHECKED_AT,
    );
    expect(limits).toEqual({
      checkedAt: CHECKED_AT,
      windows: [
        {
          id: "minimax-five-hour",
          kind: "session",
          label: "5 hour limit",
          usedPercent: 75,
          resetsAt: "2026-01-01T05:00:00.000Z",
        },
        {
          id: "minimax-weekly",
          kind: "weekly",
          label: "Weekly limit",
          usedPercent: 20,
          resetsAt: "2026-01-01T05:00:00.000Z",
        },
        {
          id: "minimax-video",
          kind: "other",
          label: "Video limit",
          usedPercent: 70,
          credits: { total: 10, remaining: 3, used: 7 },
          resetsAt: "2026-01-01T05:00:00.000Z",
        },
      ],
    });
  });

  it("keeps quota fields additive for billing and skips unreadable windows", () => {
    const withQuota = payload({
      tokenPlanQuotaState: "available",
      tokenPlanQuota: { fiveHour: { remainingPercent: 50, unlimited: false } },
    });
    expect(billingProblem(withQuota, "subscription")).toBeUndefined();
    // No quota fields (older CLI): no bars, never a fabricated percentage.
    expect(miniMaxUsageLimits(payload({}), CHECKED_AT)).toMatchObject({
      windows: [],
      unavailable: { reason: "unsupported", message: expect.stringContaining("/usage") },
    });
    expect(miniMaxUsageLimits("invalid", CHECKED_AT)).toBeUndefined();
    expect(
      miniMaxUsageLimits(
        payload({ tokenPlanQuota: { fiveHour: { unlimited: false } } }),
        CHECKED_AT,
      ),
    ).toBeUndefined();
    for (const weekly of [
      { unlimited: true },
      { remainingPercent: -10 },
      { remainingPercent: 101 },
      { remainingPercent: "bad" },
    ]) {
      const source = payload({ tokenPlanQuota: { weekly } });
      expect(miniMaxUsageLimits(source, CHECKED_AT)).toBeUndefined();
      expect(billingProblem(source, "subscription")).toBeUndefined();
    }
    const quota = { weekly: { remainingPercent: 0.4 } };
    expect(
      miniMaxUsageLimits(payload({ tokenPlanQuota: quota }), CHECKED_AT)?.windows[0]?.usedPercent,
    ).toBe(99.6);
    expect(
      miniMaxUsageLimits(
        payload({ tokenPlanQuota: quota, tokenPlanQuotaState: "unavailable" }),
        CHECKED_AT,
      ),
    ).toBeUndefined();
    expect(
      miniMaxUsageLimits(
        payload({ tokenPlanQuota: quota, minimaxModelSource: "minimax_api_key" }),
        CHECKED_AT,
      ),
    ).toBeUndefined();
  });

  it("reports not-subscribed without windows", () => {
    expect(
      miniMaxUsageLimits(payload({ tokenPlanQuotaState: "not-subscribed" }), CHECKED_AT),
    ).toEqual({
      checkedAt: CHECKED_AT,
      windows: [],
      unavailable: {
        reason: "unsupported",
        message: "No MiniMax Token Plan subscription on this account.",
      },
    });
  });

  it.effect("reads quota through the injected probe and honors API billing", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(0);
      const subscription = makeMiniMaxCodeUsageLimitsReader({
        billing: "subscription",
        readProviderList: Effect.succeed(
          payload({
            tokenPlanQuotaState: "available",
            tokenPlanQuota: { weekly: { remainingPercent: 40, unlimited: false } },
          }),
        ),
      });
      expect((yield* subscription.read).windows).toEqual([
        { id: "minimax-weekly", kind: "weekly", label: "Weekly limit", usedPercent: 60 },
      ]);
      const failed = makeMiniMaxCodeUsageLimitsReader({
        billing: "subscription",
        readProviderList: Effect.succeed(payload({ tokenPlanQuotaState: "unavailable" })),
      });
      expect((yield* failed.read).unavailable?.reason).toBe("probeFailed");
      const api = makeMiniMaxCodeUsageLimitsReader({
        billing: "api",
        readProviderList: Effect.die("must not probe"),
      });
      expect((yield* api.read).unavailable?.reason).toBe("unsupported");
    }),
  );
});
