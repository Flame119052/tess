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

describe("Mistral Vibe budget", () => {
  it("reads only the fixed billing origin, preserves both ends of the percentage scale and the last good check time", async () => {
    let call = 0;
    const reader = makeMistralUsageLimitsReader({
      now: () => now + call * 1000,
      fetch: async (url, init) => {
        expect(url).toBe("https://api.mistral.ai/v1/billing/budget");
        expect(init?.redirect).toBe("error");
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
    const r = makeMistralUsageLimitsReader({ fetch: async () => answers.shift()! });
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
          id: "vibe-plan",
          kind: "monthly",
          label: "Vibe plan",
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
      fetch: async () => budget(29),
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
      fetch: async () => Response.json({ vibe_budget: null }),
      readVibePlan: async () => REAL_PLAN,
    });
    expect(await reader.read(api)).toMatchObject({
      windows: [{ id: "vibe-plan", usedPercent: 86 }],
    });
  });

  it("reads the budget with the key from Mistral's settings", async () => {
    const seen: string[] = [];
    const reader = makeMistralUsageLimitsReader({
      fetch: async (_url, init) => {
        seen.push(new Headers(init?.headers).get("Authorization") ?? "");
        return budget(12);
      },
      readVibePlan: async () => {
        throw new Error("Vibe must not be spawned while the budget answers");
      },
    });
    expect(await reader.read(account, "settings-key")).toMatchObject({
      windows: [{ id: "vibe-monthly", usedPercent: 12 }],
    });
    expect(seen).toEqual(["Bearer settings-key"]);
  });

  it("keeps a failed billing read's last budget instead of spawning Vibe", async () => {
    const answers = [budget(41), new Response(null, { status: 503 })];
    let probes = 0;
    const reader = makeMistralUsageLimitsReader({
      fetch: async () => answers.shift()!,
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
