import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { cursorUsageResponseToLimits, readCursorUsageLimits } from "./usageLimits.ts";

describe("Cursor usage limits", () => {
  const checkedAt = "2026-09-16T00:00:00.000Z";

  it("uses the advertised percentages and billing-cycle reset", () => {
    const limits = cursorUsageResponseToLimits(
      {
        billingCycleEnd: "1789876386000",
        planUsage: { totalPercentUsed: 72.4, autoPercentUsed: 69.5, apiPercentUsed: 100 },
      },
      checkedAt,
    );
    expect(limits.windows).toEqual(
      expect.arrayContaining([
        {
          id: "totalPercentUsed",
          kind: "monthly",
          label: "Overall",
          usedPercent: 72.4,
          resetsAt: "2026-09-20T03:53:06.000Z",
        },
        {
          id: "autoPercentUsed",
          kind: "monthly",
          label: "Grok Build Models",
          usedPercent: 69.5,
          resetsAt: "2026-09-20T03:53:06.000Z",
        },
        {
          id: "apiPercentUsed",
          kind: "monthly",
          label: "Other Models",
          usedPercent: 100,
          resetsAt: "2026-09-20T03:53:06.000Z",
        },
      ]),
    );
  });

  it("labels a ~7 day cycle weekly, including the owner's spent unified shape", () => {
    const limits = cursorUsageResponseToLimits(
      {
        // Exactly 7 days before billingCycleEnd 1789876386000.
        billingCycleStart: "1789271586000",
        billingCycleEnd: "1789876386000",
        planUsage: { totalPercentUsed: 100, autoPercentUsed: 100 },
      },
      checkedAt,
    );
    expect(limits.windows.map((window) => window.id)).not.toContain("apiPercentUsed");
    expect(limits.windows).toEqual(
      expect.arrayContaining([
        {
          id: "totalPercentUsed",
          kind: "weekly",
          label: "Overall",
          usedPercent: 100,
          resetsAt: "2026-09-20T03:53:06.000Z",
          windowDurationMins: 10_080,
        },
        {
          id: "autoPercentUsed",
          kind: "weekly",
          label: "Grok Build Models",
          usedPercent: 100,
          resetsAt: "2026-09-20T03:53:06.000Z",
          windowDurationMins: 10_080,
        },
      ]),
    );
  });

  it("labels a ~30 day cycle monthly", () => {
    const limits = cursorUsageResponseToLimits(
      {
        // 30 days before billingCycleEnd 1789876386000.
        billingCycleStart: "1787284386000",
        billingCycleEnd: "1789876386000",
        planUsage: { autoPercentUsed: 25, apiPercentUsed: 50 },
      },
      checkedAt,
    );
    expect(limits.windows).toEqual([
      {
        id: "apiPercentUsed",
        kind: "monthly",
        label: "Other Models",
        usedPercent: 50,
        resetsAt: "2026-09-20T03:53:06.000Z",
        windowDurationMins: 43_200,
      },
      {
        id: "autoPercentUsed",
        kind: "monthly",
        label: "Grok Build Models",
        usedPercent: 25,
        resetsAt: "2026-09-20T03:53:06.000Z",
        windowDurationMins: 43_200,
      },
    ]);
  });

  it.effect("exchanges an API key to read its account limits", () =>
    Effect.gen(function* () {
      const requests: Array<readonly [string, string | undefined]> = [];
      const limits = yield* readCursorUsageLimits(
        { apiEndpoint: "" },
        { CURSOR_API_KEY: "api-key" },
      ).pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((request) => {
            requests.push([request.url, request.headers.authorization]);
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                Response.json(
                  request.url.endsWith("/auth/exchange_user_api_key")
                    ? { accessToken: "api-key-access-token" }
                    : { planUsage: { totalPercentUsed: 37 } },
                ),
              ),
            );
          }),
        ),
      );
      expect(requests).toEqual([
        ["https://api2.cursor.sh/auth/exchange_user_api_key", "Bearer api-key"],
        [
          "https://api2.cursor.sh/aiserver.v1.DashboardService/GetCurrentPeriodUsage",
          "Bearer api-key-access-token",
        ],
      ]);
      expect(limits.windows[0]?.usedPercent).toBe(37);
    }),
  );

  it.effect("does not send an API key to a custom endpoint", () =>
    Effect.gen(function* () {
      for (const [apiEndpoint, environment] of [
        ["http://localhost:3000", { CURSOR_API_KEY: "api-key" }],
        ["", { CURSOR_API_ENDPOINT: "http://localhost:3000", CURSOR_API_KEY: "api-key" }],
        ["", { CURSOR_API_ENDPOINT: "https://cursor-proxy.example", CURSOR_API_KEY: "api-key" }],
        ["https://cursor-proxy.example", { CURSOR_API_KEY: "api-key" }],
      ] as const) {
        const limits = yield* readCursorUsageLimits({ apiEndpoint }, environment).pipe(
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make(() => Effect.die("must not send an API key to a proxy")),
          ),
        );
        expect(limits.unavailable?.reason).toBe("unsupported");
        expect(limits.unavailable?.message).toContain("default Cursor endpoint");
      }
    }),
  );
});
