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
