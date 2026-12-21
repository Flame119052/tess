import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import {
  accountEnvironment,
  accountInstanceEnvironment,
  applyMiniMaxSnapshotGuards,
  billingProblem,
  loginArgs,
  loginMethods,
} from "./account.ts";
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

  it("gives the status probe the same region and key-free account as login and run", () => {
    const variable = (name: string, value: string) => ({ name, value, sensitive: false });
    const global = accountInstanceEnvironment(
      [
        variable("MINIMAX_API_KEY", "ambient"),
        variable("MAVIS_REGION", "cn"),
        variable("OTHER", "kept"),
      ],
      decode({ region: "global" }),
    );
    expect(global.filter((entry) => entry.name === "MAVIS_REGION")).toEqual([
      variable("MAVIS_REGION", "en"),
    ]);
    expect(global.find((entry) => entry.name === "MINIMAX_API_KEY")?.value).toBe("");
    expect(global.find((entry) => entry.name === "OTHER")?.value).toBe("kept");
    expect(global.at(-1)).toEqual(variable("MAVIS_REGION", "en"));

    const mainland = accountInstanceEnvironment([], decode({ region: "cn" }));
    expect(mainland.at(-1)).toEqual(variable("MAVIS_REGION", "cn"));

    // "existing" keeps the saved CLI region: no probe override is added.
    const existing = accountInstanceEnvironment(
      [variable("MAVIS_REGION", "cn")],
      decode({ region: "existing" }),
    );
    expect(existing.filter((entry) => entry.name === "MAVIS_REGION")).toEqual([
      variable("MAVIS_REGION", "cn"),
    ]);
    expect(existing.find((entry) => entry.value === "cn")?.name).toBe("MAVIS_REGION");
  });

  const snapshot = (overrides: Partial<ServerProvider>): ServerProvider => ({
    instanceId: ProviderInstanceId.make("minimax-work"),
    driver: ProviderDriverKind.make("minimaxCode"),
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "unknown", canLogout: false },
    checkedAt: "2026-01-01T00:00:00.000Z" as ServerProvider["checkedAt"],
    models: [],
    slashCommands: [],
    skills: [],
    ...overrides,
  });
  const model = (slug: string) => ({ slug, name: slug, isCustom: false, capabilities: null });

  it("lets only positive login-required evidence call a snapshot signed out", () => {
    const settings = decode({ region: "global" });
    // Synthetic-default readiness is refused, but no auth result is invented.
    const synthetic = applyMiniMaxSnapshotGuards(
      snapshot({ models: [{ ...model("default"), isDefault: true }] }),
      settings,
    );
    expect(synthetic.status).toBe("warning");
    expect(synthetic.auth.status).toBe("unknown");
    expect(synthetic.models).toEqual([]);
    expect(synthetic.message).toContain("no usable model");
    expect(synthetic.message).not.toContain("Sign in");

    const signedOut = applyMiniMaxSnapshotGuards(
      snapshot({
        auth: { status: "unauthenticated", canLogout: false },
        models: [model("minimax/M3")],
      }),
      settings,
    );
    expect(signedOut.status).toBe("warning");
    expect(signedOut.auth.status).toBe("unauthenticated");
    expect(signedOut.message).toContain("Sign in to MiniMax Code (International)");
    expect(signedOut.models.map((entry) => entry.slug)).toEqual(["minimax/M3"]);

    const signedOutNoModels = applyMiniMaxSnapshotGuards(
      snapshot({
        auth: { status: "unauthenticated", canLogout: false },
        models: [{ ...model("default"), isDefault: true }],
      }),
      decode({ region: "cn" }),
    );
    expect(signedOutNoModels.status).toBe("warning");
    expect(signedOutNoModels.auth.status).toBe("unauthenticated");
    expect(signedOutNoModels.message).toContain("China");
    expect(signedOutNoModels.models).toEqual([]);

    const foreign = applyMiniMaxSnapshotGuards(
      snapshot({ models: [model("custom_provider:test/example")] }),
      decode({ region: "cn" }),
    );
    expect(foreign.status).toBe("warning");
    expect(foreign.auth.status).toBe("unknown");
    expect(foreign.message).not.toContain("Sign in");
    expect(foreign.models).toEqual([]);
  });

  it("preserves health, auth, and failure detail when a probe fails without models", () => {
    const settings = decode({ region: "global" });
    const timedOut = applyMiniMaxSnapshotGuards(
      snapshot({
        status: "warning",
        checkIssue: "transient",
        message: "Status check timed out. Try Refresh.",
        models: [{ ...model("default"), isDefault: true }],
      }),
      settings,
    );
    expect(timedOut.status).toBe("warning");
    expect(timedOut.checkIssue).toBe("transient");
    expect(timedOut.message).toBe("Status check timed out. Try Refresh.");
    expect(timedOut.auth.status).toBe("unknown");
    expect(timedOut.models).toEqual([]);

    const permission = applyMiniMaxSnapshotGuards(
      snapshot({
        status: "error",
        checkIssue: "invalid",
        message: "MiniMax Code could not run. Check its permissions.",
        models: [],
      }),
      settings,
    );
    expect(permission.status).toBe("error");
    expect(permission.checkIssue).toBe("invalid");
    expect(permission.message).toContain("permissions");
    expect(permission.auth.status).toBe("unknown");

    const authenticatedNoModels = applyMiniMaxSnapshotGuards(
      snapshot({
        auth: { status: "authenticated", canLogout: true },
        models: [model("custom_provider:test/example")],
      }),
      settings,
    );
    expect(authenticatedNoModels.status).toBe("warning");
    expect(authenticatedNoModels.auth.status).toBe("authenticated");
    expect(authenticatedNoModels.message).not.toContain("Sign in");
  });

  it("keeps an exact ready listing and leaves disabled or missing installs alone", () => {
    const ready = applyMiniMaxSnapshotGuards(
      snapshot({ models: [model("minimax/M3"), model("other/x")] }),
      decode({}),
    );
    expect(ready.status).toBe("ready");
    expect(ready.models.map((entry) => entry.slug)).toEqual(["minimax/M3"]);
    expect(ready.message).toBeUndefined();

    const disabled = applyMiniMaxSnapshotGuards(
      snapshot({ enabled: false, status: "disabled", models: [model("default")] }),
      decode({}),
    );
    expect(disabled.status).toBe("disabled");
    expect(disabled.auth.status).toBe("unknown");

    const missing = applyMiniMaxSnapshotGuards(
      snapshot({ installed: false, status: "error" }),
      decode({}),
    );
    expect(missing.status).toBe("error");
  });
});
