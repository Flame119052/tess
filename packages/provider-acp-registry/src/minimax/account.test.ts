import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import { accountEnvironment, billingProblem, loginArgs, loginMethods } from "./account.ts";
import { MiniMaxCodeSettings } from "./settings.ts";

const decode = Schema.decodeUnknownSync(MiniMaxCodeSettings);
describe("MiniMax Code accounts", () => {
  it("never picks a login region or injects an ambient key by default", () => {
    const settings = decode({});
    expect(loginArgs(settings)).toBeUndefined();
    expect(loginMethods(settings).map((method) => loginArgs(settings, method.id))).toEqual([
      ["login", "--region", "global", "--no-browser"],
      ["login", "--region", "cn", "--no-browser"],
    ]);
    expect(
      accountEnvironment(
        { MINIMAX_API_KEY: "unused", MCODE_PROVIDER_API_KEY: "unused", MINIMAX_PROFILE: "work" },
        settings,
      ),
    ).toEqual({ MINIMAX_PROFILE: "work" });
    const international = decode({ region: "global" });
    expect(accountEnvironment({}, international).MAVIS_REGION).toBe("en");
    expect(loginArgs(international, "minimax-code-login")).toBeUndefined();
    expect(loginArgs(decode({ billing: "api", region: "cn" }))).toBeUndefined();
  });

  it("requires a single matching CLI source even when a model ID is shared", () => {
    const oauth = { providerId: "minimax_oauth", enabled: true, active: true, hasApiKey: false };
    const api = { ...oauth, providerId: "minimax_api", hasApiKey: true };
    const plan = JSON.stringify({ minimaxModelSource: "token_plan", providers: [oauth] });
    const key = JSON.stringify({ minimaxModelSource: "minimax_api_key", providers: [api] });
    expect(billingProblem(plan, "subscription")).toBeUndefined();
    expect(billingProblem(key, "api")).toBeUndefined();
    expect(billingProblem(key, "subscription")).toBeDefined();
    expect(billingProblem(plan, "api")).toBeDefined();
    expect(billingProblem("invalid", "subscription")).toBeDefined();
    expect(
      billingProblem(
        JSON.stringify({
          minimaxModelSource: "token_plan",
          providers: [oauth, { ...api, providerId: "custom_provider:work" }],
        }),
        "subscription",
      ),
    ).toBeDefined();
    expect(
      billingProblem(
        JSON.stringify({
          minimaxModelSource: "minimax_api_key",
          providers: [{ ...api, hasApiKey: false }],
        }),
        "api",
      ),
    ).toBeDefined();
  });
});
