import { describe, expect, it } from "vite-plus/test";
import * as Redacted from "effect/Redacted";
import type { MistralAccount } from "./local.ts";
import { makeMistralUsageLimitsReader } from "./mistralUsageLimits.ts";

const now = Date.parse("2026-11-01T00:00:00Z");
const account: MistralAccount = {
  principal: "account-a",
  plan: "EDU",
  auth: { status: "authenticated" },
  models: [],
};
const api = { ...account, apiKey: Redacted.make("fixture-key") };
const budget = (used: number, initial = 10) =>
  Response.json({
    vibe_budget: {
      initial_budget: initial,
      usage_percentage: used,
      reset_at: "2026-12-01T00:00:00Z",
    },
  });
const spendLimit = (
  totalUsage: number,
  usageLimit: number | null,
  noMonthlyLimit = false,
  currency = "USD",
) =>
  Response.json({
    limits: {
      completion: {
        monthly_limit_reached: false,
        no_monthly_limit: noMonthlyLimit,
        total_usage: totalUsage,
        usage_limit: usageLimit,
      },
      currency,
      last_payment_failure: false,
      last_payment_failure_protection: null,
    },
  });

describe("Mistral Vibe budget", () => {
  it("uses Mistral's customer id as the shared account identity across login credentials", async () => {
    const reader = makeMistralUsageLimitsReader({ fetch: async () => budget(29) });
    const throughLogin = await reader.read({
      ...api,
      principal: "oidc:v1:login",
      customerId: "customer-1",
    });
    const throughKey = await reader.read({
      ...api,
      principal: "api-key-hash",
      customerId: "customer-1",
    });
    expect(throughLogin.credentialFingerprint).toBeDefined();
    expect(throughKey.credentialFingerprint).toBe(throughLogin.credentialFingerprint);
    expect(throughLogin.credentialFingerprint).not.toBe("oidc:v1:login");
  });

  it("reads only the fixed billing origin, preserves both ends of the percentage scale and the last good check time", async () => {
    let call = 0;
    const reader = makeMistralUsageLimitsReader({
      now: () => now + call * 1000,
      fetch: async (url, init) => {
        expect(init?.redirect).toBe("error");
        if (String(url) === "https://api.mistral.ai/v1/admin/spend-limit") {
          expect(new Headers(init?.headers).get("x-api-key")).toBe("fixture-key");
          return new Response(null, { status: 503 });
        }
        expect(url).toBe("https://api.mistral.ai/v1/billing/budget");
        expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer fixture-key");
        return [budget(0), budget(100), new Response(null, { status: 503 })][call++]!;
      },
    });
    expect((await reader.read(api)).windows[0]?.usedPercent).toBe(0);
    const empty = await reader.read(api);
    expect(empty).toMatchObject({
      plan: "EDU",
      windows: [{ usedPercent: 100, kind: "monthly", resetsAt: "2026-12-01T00:00:00.000Z" }],
    });
    expect(await reader.read(api)).toEqual(empty);
  });

  it("does not transfer last-good budgets between credentials or turn a missing allowance into a percentage", async () => {
    const answers = [
      budget(29),
      new Response(null, { status: 503 }),
      budget(0, 0),
      new Response(null, { status: 403 }),
    ];
    const r = makeMistralUsageLimitsReader({
      fetch: async (url) =>
        String(url) === "https://api.mistral.ai/v1/admin/spend-limit"
          ? new Response(null, { status: 503 })
          : answers.shift()!,
    });
    await r.read(api);
    const second = { ...api, principal: "account-b" };
    expect(await r.read(second)).toMatchObject({
      windows: [],
      unavailable: { reason: "probeFailed" },
    });
    expect(await r.read(second)).toMatchObject({
      windows: [],
      unavailable: { reason: "unsupported" },
    });
    expect(await r.read(second)).toMatchObject({
      windows: [],
      unavailable: { reason: "unsupported" },
    });
  });

  it("shows a real rate limit without a billing key and clears it at reset or after success", async () => {
    let time = now;
    const r = makeMistralUsageLimitsReader({
      now: () => time,
      fetch: () => {
        throw new Error("unexpected billing request");
      },
    });
    expect(await r.read(account)).toMatchObject({
      plan: "EDU",
      windows: [],
      unavailable: { reason: "unsupported" },
    });
    r.onRateLimited("Rate limited. Retry in 2 minutes.");
    expect(r.current()).toMatchObject({
      plan: "EDU",
      windows: [{ usedPercent: 100, resetsAt: "2026-11-01T00:02:00.000Z" }],
    });
    time += 120_000;
    expect(r.current()?.windows).toEqual([]);
    r.onRateLimited("Resets at 2026-12-01T03:04:05Z");
    expect(r.current()?.windows[0]?.resetsAt).toBe("2026-12-01T03:04:05.000Z");
    r.onTurnSucceeded();
    expect(r.current()?.unavailable?.reason).toBe("unsupported");
    r.onRateLimited("Quota exceeded");
    expect(r.current()?.windows[0]?.resetsAt).toBeUndefined();
  });
});

const REAL_PLAN = "Vibe plan: 86% used, resets on 1 Jan 2027.";
const checkedAt = "2026-11-01T00:00:00.000Z";

describe("Mistral Vibe plan", () => {
  it("shows Vibe's own plan when no API key can read the billing budget", async () => {
    const reader = makeMistralUsageLimitsReader({
      now: () => now,
      fetch: () => {
        throw new Error("unexpected billing request");
      },
      readVibePlan: async () => REAL_PLAN,
    });
    expect(await reader.read(account)).toEqual({
      checkedAt,
      plan: "EDU",
      credentialFingerprint: "account-a",
      windows: [
        {
          id: "vibe-monthly",
          kind: "monthly",
          label: "Vibe monthly budget",
          checkedAt,
          usedPercent: 86,
          resetsAt: "2027-01-01T00:00:00.000Z",
        },
      ],
    });
  });

  it("keeps the billing budget ahead of the plan read, so a key never spawns Vibe", async () => {
    let probes = 0;
    const reader = makeMistralUsageLimitsReader({
      fetch: async (url) =>
        String(url) === "https://api.mistral.ai/v1/admin/spend-limit"
          ? new Response(null, { status: 503 })
          : budget(29),
      readVibePlan: async () => {
        probes++;
        return REAL_PLAN;
      },
    });
    expect(await reader.read(api)).toMatchObject({
      windows: [{ id: "vibe-monthly", label: "Vibe monthly budget", usedPercent: 29 }],
    });
    expect(probes).toBe(0);
  });

  it("asks Vibe when the key's budget reports no Vibe allowance", async () => {
    const reader = makeMistralUsageLimitsReader({
      fetch: async (url) =>
        String(url) === "https://api.mistral.ai/v1/admin/spend-limit"
          ? new Response(null, { status: 503 })
          : Response.json({ vibe_budget: null }),
      readVibePlan: async () => REAL_PLAN,
    });
    expect(await reader.read(api)).toMatchObject({
      windows: [{ id: "vibe-monthly", usedPercent: 86 }],
    });
  });

  it("reads the budget with the key from Mistral's settings", async () => {
    const seen: string[] = [];
    const reader = makeMistralUsageLimitsReader({
      fetch: async (url, init) => {
        const headers = new Headers(init?.headers);
        if (String(url) === "https://api.mistral.ai/v1/admin/spend-limit") {
          seen.push(`admin:${headers.get("x-api-key") ?? ""}`);
          return new Response(null, { status: 503 });
        }
        seen.push(`budget:${headers.get("Authorization") ?? ""}`);
        return budget(12);
      },
      readVibePlan: async () => {
        throw new Error("Vibe must not be spawned while the budget answers");
      },
    });
    expect(await reader.read(account, "settings-key")).toMatchObject({
      windows: [{ id: "vibe-monthly", usedPercent: 12 }],
    });
    expect(seen).toEqual(["budget:Bearer settings-key", "admin:settings-key"]);
  });

  it("keeps a failed billing read's last budget instead of spawning Vibe", async () => {
    const answers = [budget(41), new Response(null, { status: 503 })];
    let probes = 0;
    const reader = makeMistralUsageLimitsReader({
      fetch: async (url) =>
        String(url) === "https://api.mistral.ai/v1/admin/spend-limit"
          ? new Response(null, { status: 503 })
          : answers.shift()!,
      readVibePlan: async () => {
        probes++;
        return REAL_PLAN;
      },
    });
    expect((await reader.read(api)).windows[0]?.usedPercent).toBe(41);
    expect(await reader.read(api)).toMatchObject({
      windows: [{ id: "vibe-monthly", usedPercent: 41 }],
    });
    expect(probes).toBe(0);
  });

  it("repeats Vibe's own words when its reply holds no percentage", async () => {
    const reply =
      "Vibe plan usage only counts Mistral models. Switch to a Mistral model to see it.";
    const reader = makeMistralUsageLimitsReader({ readVibePlan: async () => reply });
    expect(await reader.read(account)).toMatchObject({
      windows: [],
      unavailable: { reason: "probeFailed", message: reply },
    });
  });

  it("reuses a reading for five minutes and reports a probe that then fails", async () => {
    let time = now;
    let probes = 0;
    const reader = makeMistralUsageLimitsReader({
      now: () => time,
      readVibePlan: async () => {
        probes++;
        return probes === 1 ? REAL_PLAN : undefined;
      },
    });
    const first = await reader.read(account);
    expect(first.windows[0]?.usedPercent).toBe(86);
    time += 60_000;
    const repeated = await reader.read(account);
    expect(repeated.windows).toEqual(first.windows);
    expect(repeated.checkedAt).not.toBe(first.checkedAt);
    expect(probes).toBe(1);
    time += 5 * 60_000;
    expect(await reader.read(account)).toMatchObject({
      unavailable: { reason: "probeFailed", message: "Could not read your Vibe plan usage." },
    });
    expect(probes).toBe(2);
  });
});

describe("Mistral API spending", () => {
  const fetchBudgetAndSpend =
    (spend: Response, budgetResponse: Response = budget(29), seen: string[] = []) =>
    async (url: string | URL | Request, init?: RequestInit) => {
      const text = String(url);
      seen.push(text);
      if (text === "https://api.mistral.ai/v1/billing/budget") return budgetResponse;
      expect(text).toBe("https://api.mistral.ai/v1/admin/spend-limit");
      expect(init?.redirect).toBe("error");
      expect(new Headers(init?.headers).get("x-api-key")).toBe("fixture-key");
      return spend;
    };

  it("adds a monthly API spending window with spend divided by the limit and a UTC month reset", async () => {
    const seen: string[] = [];
    const reader = makeMistralUsageLimitsReader({
      now: () => now,
      fetch: fetchBudgetAndSpend(spendLimit(20, 50), budget(29), seen),
    });
    const result = await reader.read(account, "fixture-key");
    expect(result.windows).toEqual([
      expect.objectContaining({ id: "vibe-monthly", usedPercent: 29 }),
      expect.objectContaining({
        id: "api-spending-monthly",
        kind: "monthly",
        label: "API spending",
        usedPercent: 40,
        resetsAt: "2026-12-01T00:00:00.000Z",
      }),
    ]);
    expect(seen).toEqual([
      "https://api.mistral.ai/v1/billing/budget",
      "https://api.mistral.ai/v1/admin/spend-limit",
    ]);
  });

  it("reports unlimited monthly spending as detail without inventing a percentage", async () => {
    const reader = makeMistralUsageLimitsReader({
      now: () => now,
      fetch: fetchBudgetAndSpend(spendLimit(12.34, null, true)),
    });
    expect(await reader.read(account, "fixture-key")).toMatchObject({
      windows: [{ id: "vibe-monthly" }],
      notes: ["API spending this month: 12.34 USD. No monthly limit is set."],
    });
  });

  it("keeps the Vibe plan window and adds the admin-key note when the key cannot read spending", async () => {
    const reader = makeMistralUsageLimitsReader({
      now: () => now,
      fetch: fetchBudgetAndSpend(
        new Response(null, { status: 403 }),
        Response.json({ vibe_budget: null }),
      ),
      readVibePlan: async () => REAL_PLAN,
    });
    expect(await reader.read(account, "fixture-key")).toMatchObject({
      windows: [{ id: "vibe-monthly", usedPercent: 86 }],
      notes: ["This key can't read API spending. Use a Mistral Admin API key."],
    });
  });

  it("keeps the Vibe window without an API window or note when the spending read times out", async () => {
    const reader = makeMistralUsageLimitsReader({
      now: () => now,
      fetch: async (url) => {
        if (String(url) === "https://api.mistral.ai/v1/billing/budget") return budget(29);
        throw new DOMException("The operation timed out.", "TimeoutError");
      },
    });
    expect(await reader.read(account, "fixture-key")).toMatchObject({
      windows: [{ id: "vibe-monthly", usedPercent: 29 }],
    });
    expect(
      (await reader.read(account, "fixture-key")).windows.map((window) => window.id),
    ).not.toContain("api-spending-monthly");
  });

  it("shows the spending bar without a notice when the key cannot read the Vibe budget", async () => {
    const reader = makeMistralUsageLimitsReader({
      now: () => now,
      fetch: fetchBudgetAndSpend(spendLimit(20, 50), new Response(null, { status: 403 })),
    });
    const result = await reader.read(account, "fixture-key");
    expect(result.windows.map((window) => window.id)).toEqual(["api-spending-monthly"]);
    expect(result.unavailable).toBeUndefined();
  });

  it("never sends Vibe's own login key to the admin endpoint", async () => {
    const seen: string[] = [];
    const reader = makeMistralUsageLimitsReader({
      now: () => now,
      fetch: fetchBudgetAndSpend(new Response(null, { status: 401 }), budget(29), seen),
    });
    const result = await reader.read(api);
    expect(seen).toEqual(["https://api.mistral.ai/v1/billing/budget"]);
    expect(result.notes).toBeUndefined();
  });
});
