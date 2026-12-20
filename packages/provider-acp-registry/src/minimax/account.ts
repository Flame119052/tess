import type { ProviderAuthMethod } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { MiniMaxCodeSettings } from "./settings.ts";

// mcode's login flag uses "global", while its runtime environment uses "en".
// https://github.com/MiniMax-AI/minimax-code/blob/main/packages/tui/src/cli/program.ts
const routes = [
  { id: "minimax-code-login-global", region: "global", name: "International" },
  { id: "minimax-code-login", region: "cn", name: "China" },
] as const;

export function loginMethods(settings: MiniMaxCodeSettings): ReadonlyArray<ProviderAuthMethod> {
  if (settings.billing === "api") return [];
  return routes
    .filter((route) => settings.region === "existing" || route.region === settings.region)
    .map(({ id, name }) => ({ id, name, type: "agent", description: null }));
}

export function loginArgs(settings: MiniMaxCodeSettings, methodId?: string) {
  const route = routes.find(
    ({ id, region }) =>
      (methodId === undefined ? region === settings.region : id === methodId) &&
      (settings.region === "existing" || region === settings.region),
  );
  return route && settings.billing === "subscription"
    ? ["login", "--region", route.region, "--no-browser"]
    : undefined;
}

export function accountEnvironment(environment: NodeJS.ProcessEnv, settings: MiniMaxCodeSettings) {
  const env = { ...environment };
  for (const key of Object.keys(env)) {
    if (/^(?:MCODE_PROVIDER_API_KEY|MINIMAX_API_KEY|MINIMAX_TOKEN_PLAN_KEY)$/i.test(key))
      delete env[key];
  }
  if (settings.region !== "existing") env.MAVIS_REGION = settings.region === "global" ? "en" : "cn";
  return env;
}

// Both billing routes can advertise exactly the same minimax/<model> id. The
// OAuth row in `provider list --json` is active even when signed out.
const readSource = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      minimaxModelSource: Schema.Literals(["token_plan", "minimax_api_key"]),
      providers: Schema.Array(
        Schema.Struct({
          providerId: Schema.String,
          active: Schema.Boolean,
          enabled: Schema.Boolean,
          hasApiKey: Schema.Boolean,
        }),
      ),
    }),
  ),
);

export function billingProblem(output: string, billing: MiniMaxCodeSettings["billing"]) {
  const snapshot = Option.getOrUndefined(readSource(output));
  if (!snapshot)
    return "Could not verify the MiniMax Code billing source. Check mcode provider list.";
  const subscription = billing === "subscription";
  if (snapshot.minimaxModelSource !== (subscription ? "token_plan" : "minimax_api_key")) {
    return subscription
      ? "MiniMax Code is set to API billing. Select the subscription in mcode with `mcode provider use token-plan` before continuing."
      : "MiniMax Code is set to subscription billing. Check the billing choice in Tess and mcode.";
  }
  const target = subscription ? "minimax_oauth" : "minimax_api";
  const active = snapshot.providers.filter((provider) => provider.active);
  if (active.length !== 1 || active[0]?.providerId !== target || !active[0].enabled) {
    return "Select a built-in MiniMax model in mcode before continuing.";
  }
  return !subscription && !active[0].hasApiKey
    ? "Configure the MiniMax API key in mcode before continuing."
    : undefined;
}
