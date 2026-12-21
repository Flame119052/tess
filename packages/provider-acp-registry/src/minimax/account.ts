import type {
  ProviderAuthMethod,
  ResolvedProviderInstanceEnvironment,
  ServerProvider,
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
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

const AMBIENT_KEY_PATTERN = /^(?:MCODE_PROVIDER_API_KEY|MINIMAX_API_KEY|MINIMAX_TOKEN_PLAN_KEY)$/i;
const AMBIENT_KEYS = [
  "MCODE_PROVIDER_API_KEY",
  "MINIMAX_API_KEY",
  "MINIMAX_TOKEN_PLAN_KEY",
] as const;

/**
 * The instance variables the status probe must run with so it sees the same
 * account as login and a turn: no ambient billing key, and the chosen region.
 * Empty values override a host key during the merge; a missing entry would
 * let the host value stand.
 */
export function accountInstanceEnvironment(
  environment: ResolvedProviderInstanceEnvironment,
  settings: MiniMaxCodeSettings,
): ResolvedProviderInstanceEnvironment {
  const explicitRegion = settings.region !== "existing";
  const kept = environment.filter((variable) => {
    if (AMBIENT_KEY_PATTERN.test(variable.name)) return false;
    if (explicitRegion && variable.name.toUpperCase() === "MAVIS_REGION") return false;
    return true;
  });
  return [
    ...kept,
    ...AMBIENT_KEYS.map((name) => ({ name, value: "", sensitive: false })),
    ...(explicitRegion
      ? [
          {
            name: "MAVIS_REGION",
            value: settings.region === "global" ? "en" : "cn",
            sensitive: false,
          },
        ]
      : []),
  ];
}

export const isBuiltInMiniMaxModel = (slug: string) =>
  slug.startsWith("minimax/") && slug.length > "minimax/".length;

function signInGuidance(settings: MiniMaxCodeSettings): string {
  if (settings.billing === "api") {
    return "MiniMax Code has no usable model yet. Configure API billing in mcode, then refresh.";
  }
  const region =
    settings.region === "global"
      ? "International"
      : settings.region === "cn"
        ? "China"
        : "International or China";
  return `Sign in to MiniMax Code (${region}) in provider settings, then refresh.`;
}

// Only positive login-required evidence may call a snapshot signed out.
export function applyMiniMaxSnapshotGuards(
  snapshot: ServerProvider,
  settings: MiniMaxCodeSettings,
): ServerProvider {
  // Never present the CLI's synthetic "default" placeholder as a model.
  const models = snapshot.models.filter(
    (model) => !model.isCustom && isBuiltInMiniMaxModel(model.slug),
  );
  if (!snapshot.enabled || !snapshot.installed) {
    return { ...snapshot, models };
  }
  if (snapshot.auth.status === "unauthenticated") {
    return {
      ...snapshot,
      models,
      status: "warning",
      message: signInGuidance(settings),
    };
  }
  if (models.length > 0 || snapshot.status !== "ready") {
    return { ...snapshot, models };
  }
  return {
    ...snapshot,
    models,
    status: "warning",
    message:
      snapshot.message ?? "MiniMax Code reported no usable model yet. Refresh to check again.",
  };
}

export function accountEnvironment(environment: NodeJS.ProcessEnv, settings: MiniMaxCodeSettings) {
  const env = { ...environment };
  for (const key of Object.keys(env)) {
    if (AMBIENT_KEY_PATTERN.test(key)) delete env[key];
  }
  if (settings.region !== "existing") env.MAVIS_REGION = settings.region === "global" ? "en" : "cn";
  return env;
}

// Both billing routes can advertise exactly the same minimax/<model> id. The
// OAuth row in `provider list --json` is active even when signed out.
// mcode 0.8.9 shows these fields in its interactive /usage screen but omits
// them from provider list. Only consume a reported quota from the selected account.
const quotaWindow = Schema.Struct({
  remainingPercent: Schema.optional(Schema.Number),
  resetAtMs: Schema.optional(Schema.Number),
  unlimited: Schema.optional(Schema.Boolean),
});
const quotaCountWindow = Schema.Struct({
  remainingCount: Schema.optional(Schema.Number),
  totalCount: Schema.optional(Schema.Number),
  resetAtMs: Schema.optional(Schema.Number),
  unlimited: Schema.optional(Schema.Boolean),
});
const providerListSchema = Schema.Struct({
  minimaxModelSource: Schema.Literals(["token_plan", "minimax_api_key"]),
  providers: Schema.Array(
    Schema.Struct({
      providerId: Schema.String,
      active: Schema.Boolean,
      enabled: Schema.Boolean,
      hasApiKey: Schema.Boolean,
    }),
  ),
});
const readSource = Schema.decodeUnknownOption(Schema.fromJsonString(providerListSchema));
const readQuota = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      tokenPlanQuotaState: Schema.optional(
        Schema.Literals(["available", "not-subscribed", "unavailable"]),
      ),
      tokenPlanQuota: Schema.optional(
        Schema.Struct({
          fiveHour: Schema.optional(quotaWindow),
          weekly: Schema.optional(quotaWindow),
          video: Schema.optional(quotaCountWindow),
        }),
      ),
    }),
  ),
);

const resetField = (ms: number | undefined) =>
  ms !== undefined && ms > 0 && ms <= 8.64e15
    ? {
        resetsAt: DateTime.formatIso(DateTime.makeUnsafe(ms)) as NonNullable<
          ServerProviderUsageWindow["resetsAt"]
        >,
      }
    : {};

const percentWindow = (
  id: string,
  kind: ServerProviderUsageWindow["kind"],
  label: string,
  quota: typeof quotaWindow.Type | undefined,
): ServerProviderUsageWindow | undefined => {
  const remaining = quota?.remainingPercent;
  if (!quota || quota.unlimited || remaining === undefined || !(remaining >= 0 && remaining <= 100))
    return undefined;
  return { id, kind, label, usedPercent: 100 - remaining, ...resetField(quota.resetAtMs) };
};

const videoWindow = (
  quota: typeof quotaCountWindow.Type | undefined,
): ServerProviderUsageWindow | undefined => {
  if (!quota || quota.unlimited) return undefined;
  const { remainingCount: remaining, totalCount: total } = quota;
  if (
    remaining === undefined ||
    total === undefined ||
    !Number.isSafeInteger(remaining) ||
    !Number.isSafeInteger(total) ||
    remaining < 0 ||
    total <= 0 ||
    total < remaining
  )
    return undefined;
  const used = total - remaining;
  return {
    id: "minimax-video",
    kind: "other",
    label: "Video limit",
    usedPercent: (used * 100) / total,
    credits: { total, remaining, used },
    ...resetField(quota.resetAtMs),
  };
};

export function miniMaxUsageLimits(
  output: string,
  checkedAt: string,
): ServerProviderUsageLimits | undefined {
  if (billingProblem(output, "subscription")) return undefined;
  const snapshot = Option.getOrUndefined(readQuota(output));
  if (!snapshot || snapshot.tokenPlanQuotaState === "unavailable") return undefined;
  if (snapshot.tokenPlanQuotaState === undefined && snapshot.tokenPlanQuota === undefined) {
    return {
      checkedAt: checkedAt as ServerProviderUsageLimits["checkedAt"],
      windows: [],
      unavailable: {
        reason: "unsupported",
        message:
          "For plan limits, open mcode on this machine with the same account and enter /usage.",
      },
    };
  }
  if (snapshot.tokenPlanQuotaState === "not-subscribed") {
    return {
      checkedAt: checkedAt as ServerProviderUsageLimits["checkedAt"],
      windows: [],
      unavailable: {
        reason: "unsupported",
        message: "No MiniMax Token Plan subscription on this account.",
      },
    };
  }
  const quota = snapshot.tokenPlanQuota;
  const windows = [
    percentWindow("minimax-five-hour", "session", "5 hour limit", quota?.fiveHour),
    percentWindow("minimax-weekly", "weekly", "Weekly limit", quota?.weekly),
    videoWindow(quota?.video),
  ].filter((window): window is ServerProviderUsageWindow => window !== undefined);
  return windows.length > 0
    ? { checkedAt: checkedAt as ServerProviderUsageLimits["checkedAt"], windows }
    : undefined;
}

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
