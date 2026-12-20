import {
  type EnvironmentId,
  type ModelSelection,
  type ServerSettings,
  type ProjectId,
  resolveProjectProviderInstanceEnabled,
  type UsageLimitsReport,
  type ProviderInstanceId,
  type ProviderConsumeResetCreditInput,
  type ServerProviderSlashCommand,
  isProviderAvailable,
  PROVIDER_DISPLAY_NAMES,
  type ServerProvider,
  type ServerProviderUsageLimits,
  type ServerProviderUsageWindow,
  type UsageLimitSourceAccount,
  type UsageLimitSourceSnapshot,
  type UsageLimitSourceSnapshots,
  type UsageLimitWindowVisibilityByDriver,
} from "@t3tools/contracts";

import * as DateTime from "effect/DateTime";

import { isLocalLoopbackHost, isWildcardHost } from "./hostClassification.ts";
import { resolveSelectableModel } from "./model.ts";

const MINUTE = 60_000;

/** Synthetic blocker for a third-party model on a unified Grok Build plan. */
export const CURSOR_PREPAID_CREDIT_WINDOW_ID = "prepaidCredit";

const cursorPrepaidCreditWindow: ServerProviderUsageWindow = {
  id: CURSOR_PREPAID_CREDIT_WINDOW_ID,
  kind: "other",
  label: "Prepaid credit",
  usedPercent: 100,
};

// Unified plans report the first-party pool as total/auto with no apiPercentUsed window;
// a plan name saying unified/merged is the same signal when a reader exposes it.
function isUnifiedCursorPlan(
  limits: ServerProviderUsageLimits | undefined,
  windows: readonly ServerProviderUsageWindow[],
): boolean {
  if (/unified|merged/i.test(limits?.plan ?? "")) return true;
  const hasFirstPartyPool = windows.some(
    (window) => window.id === "totalPercentUsed" || window.id === "autoPercentUsed",
  );
  return hasFirstPartyPool && !windows.some((window) => window.id === "apiPercentUsed");
}

export function usageWindowExhausted(
  driver: ServerProvider["driver"] | undefined,
  window: Pick<ServerProviderUsageWindow, "usedPercent" | "resetsAt">,
  now: number,
): boolean {
  return (
    (window.usedPercent ?? 0) >= 100 &&
    // An exhausted observation without a reset clock can only be rechecked by retrying.
    ((driver !== "antigravity" && driver !== "mistral") || window.resetsAt !== undefined) &&
    (!window.resetsAt ||
      !Number.isFinite(Date.parse(window.resetsAt)) ||
      Date.parse(window.resetsAt) > now)
  );
}

export function exhaustedUsageWindow(
  provider: ServerProvider | undefined,
  now: number,
  model?: string,
) {
  const limits = provider?.usageLimits;
  const windows = limits ? distinctWindows(limits) : [];
  const driver = provider ? usageLimitDriver(provider) : undefined;
  // Selection may arrive as a display name, alias, or provider default.
  const resolvedModel =
    model === undefined || !provider
      ? model
      : (resolveSelectableModel(provider.driver, model, provider.models) ?? model);
  const exhausted = windows.filter(
    (window) =>
      usageWindowExhausted(driver, window, now) &&
      (resolvedModel === undefined ||
        window.modelIds === undefined ||
        window.modelIds.includes(resolvedModel)) &&
      (resolvedModel === undefined ||
        window.providerIds === undefined ||
        window.providerIds.includes(resolvedModel.split("/")[0] ?? "")),
  );
  if (driver === "devin" && (limits?.pooledAccounts?.length ?? 0) > 0) {
    // A pooled Devin account is only exhausted when every account in the pool is exhausted.
    const pool = providerPoolAccounts(limits!);
    const everyAccountExhausted =
      pool.length > 0 &&
      pool.every((account) =>
        account.limits.windows.some((window) => usageWindowExhausted(driver, window, now)),
      );
    if (!everyAccountExhausted) return undefined;
  }
  if (driver === "qoder" && windows.some((window) => window.id === "qoder-plan-credits")) {
    // Qoder spends supplementary pools (add-on, organization) only after plan credits,
    // so it is exhausted only when the plan pool and every supplementary pool are used up.
    const plan = exhausted.find((window) => window.id === "qoder-plan-credits");
    if (!plan) return undefined;
    const supplementaryLeft = windows.some(
      (window) => window.id !== "qoder-plan-credits" && !usageWindowExhausted(driver, window, now),
    );
    return supplementaryLeft ? undefined : plan;
  }
  if (resolvedModel === undefined) return exhausted[0];
  switch (driver) {
    case "cursor": {
      // Auto, Grok, and Composer spend autoPercentUsed; third-party models spend apiPercentUsed.
      // Unified plans report only the overall total, so a spent total blocks Grok/Composer and
      // any model whose own pool is missing, and third-party models — billed from prepaid
      // credit there — never start.
      const cursorModel = /^(composer|cursor-grok|grok)/.test(resolvedModel);
      const firstPartyModel = cursorModel || /^(auto|default)/.test(resolvedModel);
      const bucket = firstPartyModel ? "autoPercentUsed" : "apiPercentUsed";
      if (!firstPartyModel && isUnifiedCursorPlan(limits, windows)) {
        return cursorPrepaidCreditWindow;
      }
      const own = exhausted.find((window) => window.id === bucket);
      if (own) return own;
      const total = exhausted.find((window) => window.id === "totalPercentUsed");
      if (!total) return undefined;
      return cursorModel || !windows.some((window) => window.id === bucket) ? total : undefined;
    }
    case "antigravity": {
      // `agy usage` meters shared Gemini and Claude/GPT ("3p-") pools separately,
      // with Argon/Carbon sub-pools and per-model Claude/GPT buckets beneath them.
      // A saved default is an alias of the model the instance advertises as its default.
      const family = antigravityModelFamily(resolvedModel);
      return exhausted.find((window) =>
        antigravityWindowLimitsModel(window.id, resolvedModel, family),
      );
    }
    case "claudeAgent": {
      // Scoped weekly windows ("seven_day_<model>") limit only their own model. The
      // monthly spend cap is the paid extra-usage budget: alone it blocks only accounts
      // without plan windows (enterprise). An exhausted plan blocks new work even with
      // spend left, so starting a thread never opts into paid extra usage.
      const planBlocker = exhausted.find(
        (window) =>
          window.id === "five_hour" ||
          window.id === "seven_day" ||
          claudeScopedLimitsModel(window.id, resolvedModel),
      );
      if (!planBlocker) {
        const hasPlanWindows = windows.some(
          (window) => window.id === "five_hour" || window.id.startsWith("seven_day"),
        );
        return hasPlanWindows
          ? undefined
          : exhausted.find((window) => window.id === "monthly_spend");
      }
      return planBlocker;
    }
    case "codex": {
      // Seat-based plans spend credits only past their plan windows, so the credit cap blocks only plans without them.
      const hasPlanWindows = windows.some(
        (window) => window.id === "primary" || window.id === "secondary",
      );
      return exhausted.find((window) => window.id !== "individual" || !hasPlanWindows);
    }
    case "opencode":
      return exhausted.find(
        (window) => !window.id.startsWith("go_") || resolvedModel.startsWith("opencode-go/"),
      );
    default:
      return exhausted[0];
  }
}

function antigravityModelFamily(model: string): string | undefined {
  if (/^gemini-(4-)?carbon/.test(model)) return "gemini-carbon";
  if (/^gemini-(4-)?argon/.test(model)) return "gemini-argon";
  if (/^gemini-/.test(model)) return "gemini";
  if (/^(claude|gpt)-/.test(model)) return "3p";
  return undefined;
}

function antigravityWindowLimitsModel(
  windowId: string,
  model: string,
  family: string | undefined,
): boolean {
  // Per-model Claude/GPT buckets limit only their own model.
  if (windowId.startsWith("claude-") || windowId.startsWith("gpt-")) {
    return (
      model === windowId || model.startsWith(`${windowId}-`) || model.startsWith(`${windowId}.`)
    );
  }
  const pool = windowId.startsWith("gemini-carbon-")
    ? "gemini-carbon"
    : windowId.startsWith("gemini-argon-")
      ? "gemini-argon"
      : windowId.startsWith("gemini-")
        ? "gemini"
        : windowId.startsWith("3p-")
          ? "3p"
          : undefined;
  // An unknown bucket or model shape cannot prove the bucket does not limit this model.
  if (pool === undefined || family === undefined) return true;
  // The shared Gemini pool limits every Gemini family; a sub-pool only its own.
  return pool === "gemini" ? family.startsWith("gemini") : pool === family;
}

/** Mirrors Claude's model-scoped window matching: the slug token names its model. */
function claudeScopedLimitsModel(windowId: string, model: string): boolean {
  if (!windowId.startsWith("seven_day_")) return false;
  const token = windowId.slice("seven_day_".length);
  return (
    token.length > 0 &&
    model
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .includes(token)
  );
}

/**
 * Subscription plans are scoped to their exact plan and provider. An automatic
 * fallback must never turn a Plus-only request into Pro or another subscription.
 */
function subscriptionPlanScope(provider: ServerProvider): string | undefined {
  const reported = provider.usageLimits?.plan?.trim();
  const label = provider.auth.label?.trim();
  const plan = reported || (label && /subscription/i.test(label) ? label : undefined);
  if (plan && !/^ChatGPT(?: Subscription)?$/i.test(plan)) {
    return `plan\u0000${provider.driver}\u0000${plan}`;
  }
  // Managed sign-ins can report an exhausted window before identifying the tier.
  if (
    plan ||
    provider.auth.type === "chatgpt" ||
    provider.auth.subscriptionSharing ||
    label === "ChatGPT"
  ) {
    return `account\u0000${provider.instanceId}`;
  }
  return undefined;
}

function fallbackKeepsPlanScope(provider: ServerProvider, fallback: ServerProvider): boolean {
  const scope = subscriptionPlanScope(provider);
  return scope === undefined || scope === subscriptionPlanScope(fallback);
}

export function resolveNewThreadModelSelection(input: {
  readonly defaultSelection: ModelSelection | null;
  readonly explicitSelection?: ModelSelection | null;
  readonly fallbackSelection: ModelSelection | null;
  readonly providers: readonly ServerProvider[];
  readonly now: number;
  readonly settings?: ServerSettings;
  readonly projectId?: ProjectId | null;
}) {
  const selection = input.explicitSelection ?? input.defaultSelection;
  const unchanged = { selection, fallback: null };
  if (input.explicitSelection || !selection || !input.fallbackSelection) return unchanged;
  const provider = input.providers.find((entry) => entry.instanceId === selection.instanceId);
  const window = exhaustedUsageWindow(provider, input.now, selection.model);
  const fallback = input.providers.find(
    (entry) => entry.instanceId === input.fallbackSelection?.instanceId,
  );
  if (
    !provider ||
    !window ||
    !fallback?.enabled ||
    !fallback.installed ||
    fallback.auth.status === "unauthenticated" ||
    !isProviderAvailable(fallback) ||
    !fallbackKeepsPlanScope(provider, fallback) ||
    exhaustedUsageWindow(fallback, input.now, input.fallbackSelection.model) ||
    (input.settings &&
      !resolveProjectProviderInstanceEnabled(
        input.settings,
        input.projectId ?? null,
        fallback.instanceId,
      ))
  )
    return unchanged;
  return {
    selection: input.fallbackSelection,
    fallback: { provider, resetsAt: window.resetsAt ?? null },
  };
}

export const CHATGPT_USAGE_URL = "https://chatgpt.com/#settings/Usage";
export const CHATGPT_USAGE_LIMIT_CODE = "subscription_sharing_usage_limit_exceeded";
/** A ChatGPT Business admin caps plan use in other apps; only the admin can raise it. */
export const CHATGPT_WORKSPACE_USAGE_LIMIT_CODE =
  "subscription_sharing_workplace_individual_usage_limit_exceeded";
/** OpenAI's partner guidelines fix this wording; the user sends it to their admin themselves. */
export const CHATGPT_WORKSPACE_ADMIN_REQUEST =
  "I've reached the limit for using my ChatGPT plan in Tess. Could you increase our workspace's usage limits so I can continue?\n\nGo to admin.openai.com → Workspace → Usage limits. Thank you!";

export function usesChatGptSharing(provider: ServerProvider | null | undefined): boolean {
  return provider?.auth.status === "authenticated" && provider.auth.subscriptionSharing === true;
}

export const CURSOR_USAGE_WINDOWS = [
  {
    id: "totalPercentUsed",
    label: "Overall",
    description: "All usage on your plan this billing cycle.",
  },
  {
    id: "autoPercentUsed",
    label: "Grok Build Models",
    description: "Grok, Composer, and Auto use this allowance.",
  },
  {
    id: "apiPercentUsed",
    label: "Other Models",
    description: "Usage allowance for third-party models such as Claude, GPT, and Gemini.",
  },
] as const;

export function cursorUsageWindowDetails(id: string, pool: LimitPool) {
  const details = CURSOR_USAGE_WINDOWS.find((window) => window.id === id);
  return details &&
    ((pool.windows.length === 1 && id === "totalPercentUsed") || hasDuplicateCursorTotal(pool))
    ? { ...details, label: null, description: undefined }
    : details;
}

function cursorUsageWindowRank(id: string): number {
  const rank = CURSOR_USAGE_WINDOWS.findIndex((window) => window.id === id);
  return rank < 0 ? CURSOR_USAGE_WINDOWS.length : rank;
}

function providersWithLimits(providers: readonly ServerProvider[]): readonly ServerProvider[] {
  return providers.filter(
    (provider) =>
      provider.enabled &&
      provider.installed &&
      isProviderAvailable(provider) &&
      provider.usageLimits !== undefined,
  );
}

export type LimitPresentations = ReadonlyMap<
  EnvironmentId,
  {
    readonly entry: { readonly target: { readonly label: string } };
    readonly serverConfig: {
      readonly providers: readonly ServerProvider[];
      readonly settings?: Pick<ServerSettings, "providerInstances"> &
        Partial<
          Pick<
            ServerSettings,
            "providerSignInSource" | "homeEnvironmentIds" | "usageLimitWindowVisibility"
          >
        >;
      readonly usageLimitSources?: UsageLimitSourceSnapshots | undefined;
    } | null;
  }
>;

export function collectExternalUsageLinks(
  presentations: LimitPresentations,
  accountLabel = (provider: string, environment: string) => `${provider} on ${environment}`,
) {
  const links = new Map<
    string,
    {
      readonly label: string;
      readonly url: string;
      readonly driver: ServerProvider["driver"];
      readonly message: string | undefined;
      readonly accounts: readonly string[];
    }
  >();
  for (const presentation of presentations.values()) {
    for (const provider of providersWithLimits(presentation.serverConfig?.providers ?? [])) {
      const external = provider.usageLimits?.externalUsage;
      if (external && provider.auth.status === "authenticated") {
        const account = accountLabel(
          provider.displayName ?? provider.instanceId,
          presentation.entry.target.label,
        );
        const key = `${provider.driver}\0${external.url}`;
        const existing = links.get(key);
        links.set(key, {
          ...external,
          driver: provider.driver,
          message: existing?.message ?? provider.usageLimits?.unavailable?.message,
          accounts: [...new Set([...(existing?.accounts ?? []), account])],
        });
      }
    }
  }
  return [...links.values()];
}

interface AccountReport {
  readonly driver: ServerProvider["driver"];
  readonly email?: string | undefined;
  readonly workspaceId?: string | undefined;
  readonly usageLimits?: ServerProviderUsageLimits | undefined;
}

const usageLimitDriver = (provider: ServerProvider): ServerProvider["driver"] =>
  provider.usageLimits?.usageDriver ?? provider.driver;

function neutralAccountName(
  driver: ServerProvider["driver"] | undefined,
  name: string | null | undefined,
): boolean {
  const normalized = name?.trim().toLowerCase();
  if (!normalized) return true;
  const providerName = driver ? PROVIDER_DISPLAY_NAMES[driver]?.toLowerCase() : undefined;
  return normalized === providerName || (driver === "devin" && /^devin \d+$/.test(normalized));
}

const timestamp = (value: string | undefined): number => {
  if (value === undefined) return Number.NEGATIVE_INFINITY;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
};

interface NameCandidate {
  readonly name: string;
  readonly at: number;
}

function accountNameCandidate(
  name: string | null | undefined,
  at: number,
): NameCandidate | undefined {
  const trimmed = name?.trim();
  return trimmed ? { name: trimmed, at } : undefined;
}

function betterAccountName(
  driver: ServerProvider["driver"] | undefined,
  candidate: NameCandidate,
  existing: NameCandidate,
): boolean {
  const candidateNeutral = neutralAccountName(driver, candidate.name);
  const existingNeutral = neutralAccountName(driver, existing.name);
  if (candidateNeutral !== existingNeutral) return !candidateNeutral;
  if (candidate.at !== existing.at) return candidate.at > existing.at;
  return candidate.name < existing.name;
}

interface PlanCandidate {
  readonly plan: string;
  readonly at: number;
}

function planCandidate(plan: string | null | undefined, at: number): PlanCandidate | undefined {
  const trimmed = plan?.trim();
  return trimmed ? { plan: trimmed, at } : undefined;
}

function betterPlanCandidate(candidate: PlanCandidate, existing: PlanCandidate): boolean {
  if (candidate.at !== existing.at) return candidate.at > existing.at;
  return candidate.plan < existing.plan;
}

interface EmailCandidate {
  readonly email: string;
  readonly at: number;
}

function emailCandidate(email: string | null | undefined, at: number): EmailCandidate | undefined {
  const trimmed = email?.trim();
  return trimmed ? { email: trimmed, at } : undefined;
}

function betterEmailCandidate(candidate: EmailCandidate, existing: EmailCandidate): boolean {
  if (candidate.at !== existing.at) return candidate.at > existing.at;
  const candidateLower = candidate.email.toLowerCase();
  const existingLower = existing.email.toLowerCase();
  const candidateCanonical = candidate.email === candidateLower;
  const existingCanonical = existing.email === existingLower;
  if (candidateCanonical !== existingCanonical) return candidateCanonical;
  return candidate.email < existing.email;
}

function betterResetCreditsSnapshot(
  candidate: { readonly limits: ServerProviderUsageLimits },
  existing: { readonly limits: ServerProviderUsageLimits },
): boolean {
  const candidateAt = timestamp(candidate.limits.checkedAt);
  const existingAt = timestamp(existing.limits.checkedAt);
  if (candidateAt !== existingAt) return candidateAt > existingAt;
  const candidateCredits = candidate.limits.resetCredits;
  const existingCredits = existing.limits.resetCredits;
  if ((candidateCredits?.availableCount ?? -1) !== (existingCredits?.availableCount ?? -1)) {
    return (candidateCredits?.availableCount ?? -1) > (existingCredits?.availableCount ?? -1);
  }
  return JSON.stringify(candidateCredits ?? null) < JSON.stringify(existingCredits ?? null);
}

interface WindowCandidate {
  readonly window: ServerProviderUsageWindow;
  readonly at: number;
}

interface WindowMergeState {
  readonly latestAt: number;
  readonly allowed: readonly string[];
  readonly best: ReadonlyMap<string, WindowCandidate>;
}

function windowEffectiveAt(
  limits: ServerProviderUsageLimits,
  window: ServerProviderUsageWindow,
): number {
  const explicit = timestamp(window.checkedAt);
  return explicit > Number.NEGATIVE_INFINITY ? explicit : timestamp(limits.checkedAt);
}

function betterWindowCandidate(candidate: WindowCandidate, existing: WindowCandidate): boolean {
  if (candidate.at !== existing.at) return candidate.at > existing.at;
  const next = candidate.window;
  const previous = existing.window;
  if (next.usedPercent !== previous.usedPercent) {
    return next.usedPercent > previous.usedPercent;
  }
  const nextReset = next.resetsAt ?? "";
  const previousReset = previous.resetsAt ?? "";
  if (nextReset !== previousReset) return nextReset > previousReset;
  if (next.label !== previous.label) return next.label < previous.label;
  if (next.kind !== previous.kind) return next.kind < previous.kind;
  if ((next.windowDurationMins ?? -1) !== (previous.windowDurationMins ?? -1)) {
    return (next.windowDurationMins ?? -1) > (previous.windowDurationMins ?? -1);
  }
  return JSON.stringify(next) < JSON.stringify(previous);
}

function updateWindowMerge(
  state: WindowMergeState | undefined,
  limits: ServerProviderUsageLimits,
): WindowMergeState {
  const at = timestamp(limits.checkedAt);
  const best = new Map(state?.best);
  for (const window of limits.windows) {
    const candidate = { window, at: windowEffectiveAt(limits, window) };
    const existing = best.get(window.id);
    if (!existing || betterWindowCandidate(candidate, existing)) {
      best.set(window.id, candidate);
    }
  }
  if (!state || at > state.latestAt) {
    return {
      latestAt: at,
      allowed: [...new Set(limits.windows.map((window) => window.id))],
      best,
    };
  }
  if (at === state.latestAt) {
    const seen = new Set(state.allowed);
    const allowed = [...state.allowed];
    for (const window of limits.windows) {
      if (seen.has(window.id)) continue;
      seen.add(window.id);
      allowed.push(window.id);
    }
    return { latestAt: state.latestAt, allowed, best };
  }
  return { latestAt: state.latestAt, allowed: state.allowed, best };
}

function mergedWindows(state: WindowMergeState | undefined): readonly ServerProviderUsageWindow[] {
  if (!state) return [];
  return state.allowed.flatMap((id) => {
    const candidate = state.best.get(id);
    return candidate ? [candidate.window] : [];
  });
}

function distinctWindows(limits: ServerProviderUsageLimits) {
  const { windows } = limits;
  if (windows.length < 2) return windows;
  const seen = new Set<string>();
  for (const { id } of windows) {
    if (seen.has(id)) return mergedWindows(updateWindowMerge(undefined, limits));
    seen.add(id);
  }
  return windows;
}

/** @public */
export function providerPoolAccounts(limits: ServerProviderUsageLimits) {
  const accounts = new Map<
    string,
    {
      id: string;
      name: NameCandidate | undefined;
      label: string;
      checkedAt: string;
      checkedAtAt: number;
      windowIds: string[];
    }
  >();
  for (const { id, label, checkedAt, windowIds } of limits.pooledAccounts ?? []) {
    const at = timestamp(checkedAt);
    const name = accountNameCandidate(label, at);
    const existing = accounts.get(id);
    if (!existing) {
      accounts.set(id, {
        id,
        name,
        label: name?.name ?? label,
        checkedAt,
        checkedAtAt: at,
        windowIds: [...windowIds],
      });
      continue;
    }
    if (name && (!existing.name || betterAccountName(limits.usageDriver, name, existing.name))) {
      existing.name = name;
      existing.label = name.name;
    }
    if (at > existing.checkedAtAt) {
      existing.checkedAt = checkedAt;
      existing.checkedAtAt = at;
    }
    for (const windowId of windowIds) {
      if (!existing.windowIds.includes(windowId)) existing.windowIds.push(windowId);
    }
  }
  if (!accounts.size) return [];
  const single = accounts.size === 1;
  const rows = distinctWindows(limits);
  return [...accounts.values()].map(({ id, label, checkedAt, windowIds }) => {
    const wanted = new Set(windowIds);
    const windows = rows.filter((window) => wanted.has(window.id));
    return {
      id,
      label,
      limits: {
        windows,
        checkedAt,
        ...(limits.plan ? { plan: limits.plan } : {}),
        ...(limits.usageDriver ? { usageDriver: limits.usageDriver } : {}),
        ...(single && limits.resetCredits ? { resetCredits: limits.resetCredits } : {}),
        ...(windows.length === 0
          ? { unavailable: limits.unavailable ?? { reason: "probeFailed" as const } }
          : {}),
      } satisfies ServerProviderUsageLimits,
    };
  });
}

const nativeReport = (provider: ServerProvider): AccountReport => ({
  driver: usageLimitDriver(provider),
  email: provider.auth.email,
  workspaceId: provider.auth.workspaceId,
  usageLimits: provider.usageLimits,
});

const credentialKey = ({ driver, usageLimits }: AccountReport) =>
  usageLimits?.credentialFingerprint
    ? `${driver}:credential:${usageLimits.credentialFingerprint}`
    : null;

// Include every enabled login, even unreadable workspaces.
function accountKeyResolver(reports: readonly AccountReport[]) {
  // Only some machines may know the email for a credential. Never guess between owners.
  const credentialOwners = new Map<string, string | null>();
  for (const report of reports) {
    const credential = credentialKey(report);
    const email = report.email?.trim().toLowerCase();
    if (!credential || !email) continue;
    const previous = credentialOwners.get(credential);
    credentialOwners.set(credential, previous === undefined || previous === email ? email : null);
  }
  const accountKey = (report: AccountReport) => {
    const credential = credentialKey(report);
    const email =
      report.email?.trim().toLowerCase() || (credential && credentialOwners.get(credential));
    return email ? `${report.driver}:${email}` : credential;
  };
  const workspaces = new Map<string, Set<string>>();
  const codexWorkspaceEmails = new Map<string, Set<string>>();
  for (const report of reports) {
    const key = accountKey(report);
    if (key && report.workspaceId) {
      workspaces.set(key, (workspaces.get(key) ?? new Set()).add(report.workspaceId));
    }
    const email = report.email?.trim().toLowerCase();
    if (report.driver === "codex" && report.workspaceId && email) {
      codexWorkspaceEmails.set(
        report.workspaceId,
        (codexWorkspaceEmails.get(report.workspaceId) ?? new Set()).add(email),
      );
    }
  }
  return (report: AccountReport): string | null => {
    // Codex's workspace id is the ChatGPT account id from auth.json. An unauthenticated
    // machine can lack the email, so join it only to the unambiguous owner of that account id.
    if (report.driver === "codex" && report.workspaceId && !report.email?.trim()) {
      const owners = [...(codexWorkspaceEmails.get(report.workspaceId) ?? [])];
      return owners.length === 1
        ? `codex:${owners[0]}:${report.workspaceId}`
        : owners.length === 0
          ? `codex:account:${report.workspaceId}`
          : null;
    }
    const key = accountKey(report);
    if (!key) return null;
    if (report.workspaceId) return `${key}:${report.workspaceId}`;
    const known = workspaces.get(key);
    if (!known) return key;
    return known.size === 1 ? `${key}:${[...known][0]}` : null;
  };
}

const hubAccountName = (account: { readonly id: string }) => account.id.replace(/\.json$/i, "");

function limitAccountKeyResolver(presentations: LimitPresentations) {
  return accountKeyResolver(
    [...presentations.values()].flatMap((presentation) => [
      ...(presentation.serverConfig?.providers ?? [])
        .filter((provider) => provider.enabled)
        .map(nativeReport),
      ...(presentation.serverConfig?.usageLimitSources ?? []).flatMap((source) => source.accounts),
    ]),
  );
}

const nativeRowKey = (
  resolveKey: ReturnType<typeof accountKeyResolver>,
  environmentId: EnvironmentId,
  provider: ServerProvider,
) => resolveKey(nativeReport(provider)) ?? `${environmentId}:${provider.instanceId}`;

const hubRowKey = (
  resolveKey: ReturnType<typeof accountKeyResolver>,
  environmentId: EnvironmentId,
  source: UsageLimitSourceSnapshot,
  account: UsageLimitSourceAccount,
) =>
  resolveKey(account) ??
  `${hubIdentity(environmentId, source)}:${account.id}${account.workspaceId ? `:${account.workspaceId}` : ""}`;

// Source ids are environment-local, so only a remote endpoint names the same hub across environments.
function hubIdentity(environmentId: EnvironmentId, source: UsageLimitSourceSnapshot): string {
  // The server supplies canonical endpoints; native URL polyfills can misparse IPv6 hosts.
  const endpoint = source.endpoint;
  const host = endpoint?.match(/^https?:\/\/(\[[\da-f:.]+\]|[^:/?#@]+)(?::\d+)?(?:\/|$)/)?.[1];
  const local =
    !host ||
    isLocalLoopbackHost(host) ||
    isWildcardHost(host) ||
    // Each machine resolves these to itself too; shared host classification leaves them out.
    /\.localhost\.*$|^\[::ffff:(?:127\.|7f[\da-f]{2}:)/i.test(host);
  return endpoint && !local ? endpoint : `${environmentId}:${source.id}`;
}

export interface LimitAccount {
  readonly key: string;
  readonly driver: ServerProvider["driver"];
  readonly displayName: string | null;
  readonly email: string | undefined;
  readonly plan: string | undefined;
  readonly accentColor: string | undefined;
  readonly environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }>;
  readonly sourceLabel: string | null;
  readonly redeem: {
    readonly environmentId: EnvironmentId;
    readonly input: ProviderConsumeResetCreditInput;
  } | null;
  readonly limits: ServerProviderUsageLimits;
}

function qualifyRepeatedDefaultAccountNames(
  accounts: readonly LimitAccount[],
): readonly LimitAccount[] {
  const counts = new Map<ServerProvider["driver"], number>();
  const unnamedPlans = new Map<string, number>();
  for (const account of accounts) {
    counts.set(account.driver, (counts.get(account.driver) ?? 0) + 1);
    const providerName = PROVIDER_DISPLAY_NAMES[account.driver] ?? String(account.driver);
    const isUnnamed =
      !account.email &&
      (!account.displayName || account.displayName.toLowerCase() === providerName.toLowerCase());
    const plan = account.plan?.trim();
    if (isUnnamed && plan) {
      const planKey = `${account.driver}:${plan.toLowerCase()}`;
      unnamedPlans.set(planKey, (unnamedPlans.get(planKey) ?? 0) + 1);
    }
  }
  return accounts.map((account) => {
    const providerName = PROVIDER_DISPLAY_NAMES[account.driver] ?? String(account.driver);
    if (
      account.email ||
      (counts.get(account.driver) ?? 0) < 2 ||
      (account.displayName && account.displayName.toLowerCase() !== providerName.toLowerCase())
    )
      return account;
    const plan = account.plan?.trim();
    if (plan && unnamedPlans.get(`${account.driver}:${plan.toLowerCase()}`) === 1) {
      return { ...account, displayName: `${providerName} · ${plan}` };
    }
    const place =
      account.environments.length > 0
        ? account.environments.map((environment) => environment.label).join(", ")
        : account.sourceLabel;
    if (!place) return account;
    return { ...account, displayName: `${providerName} · ${place}` };
  });
}

export function newestNativeUsageLimitReading(
  provider: ServerProvider,
  presentations: LimitPresentations,
): ServerProviderUsageLimits | undefined {
  const resolveKey = limitAccountKeyResolver(presentations);
  const key = resolveKey(nativeReport(provider));
  if (key === null) return undefined;
  let newest: ServerProviderUsageLimits | undefined;
  let windows: WindowMergeState | undefined;
  for (const presentation of presentations.values()) {
    for (const candidate of providersWithLimits(presentation.serverConfig?.providers ?? [])) {
      if (!candidate.usageLimits || limitsNotice(candidate.usageLimits) !== null) continue;
      if (resolveKey(nativeReport(candidate)) !== key) continue;
      windows = updateWindowMerge(windows, candidate.usageLimits);
      if (
        newest === undefined ||
        Date.parse(candidate.usageLimits.checkedAt) > Date.parse(newest.checkedAt)
      ) {
        newest = candidate.usageLimits;
      }
    }
  }
  return newest && { ...newest, windows: mergedWindows(windows) };
}

export function collectHttpQuotaSources(presentations: Parameters<typeof collectLimitAccounts>[0]) {
  const sources = new Map<
    string,
    { source: UsageLimitSourceSnapshot; environmentLabels: Set<string> }
  >();
  for (const [environmentId, presentation] of presentations) {
    for (const source of presentation.serverConfig?.usageLimitSources ?? []) {
      if (source.kind !== "http" || !source.quotaAccounts?.length) continue;
      const key = hubIdentity(environmentId, source);
      const seen = sources.get(key);
      const environmentLabels = seen?.environmentLabels ?? new Set<string>();
      environmentLabels.add(presentation.entry.target.label);
      const freshest =
        seen && Date.parse(seen.source.checkedAt) >= Date.parse(source.checkedAt)
          ? seen.source
          : source;
      sources.set(key, { source: freshest, environmentLabels });
    }
  }
  return [...sources].map(([key, { source, environmentLabels }]) => ({
    ...source,
    key,
    label:
      presentations.size > 1 && environmentLabels.size === 1
        ? `${[...environmentLabels][0]} · ${source.label}`
        : source.label,
  }));
}

export function collectLimitAccounts(presentations: LimitPresentations): readonly LimitAccount[] {
  const accounts = new Map<string, LimitAccount>();
  const creditSources = new Map<string, LimitAccount>();
  const hubRedeems = new Map<string, LimitAccount>();
  const planSources = new Map<string, PlanCandidate>();
  const nameSources = new Map<string, NameCandidate>();
  const emailSources = new Map<string, EmailCandidate>();
  const hubEmails = new Set<string>();
  const windowMerges = new Map<string, WindowMergeState>();
  const merge = (key: string, next: LimitAccount) => {
    const nextAt = timestamp(next.limits.checkedAt);
    // Prefer hub redemption to clear its routing cooldown too; displayed balance still follows the freshest read.
    const previousHub = hubRedeems.get(key);
    if (next.redeem && "sourceId" in next.redeem.input) {
      const previousHubAt = previousHub ? timestamp(previousHub.limits.checkedAt) : 0;
      const betterHub =
        !previousHub ||
        nextAt > previousHubAt ||
        (nextAt === previousHubAt &&
          JSON.stringify(next.redeem.input) < JSON.stringify(previousHub.redeem?.input ?? null));
      if (betterHub) hubRedeems.set(key, next);
    }
    const previousCredit = creditSources.get(key);
    if (
      next.limits.resetCredits &&
      (!previousCredit || betterResetCreditsSnapshot(next, previousCredit))
    ) {
      creditSources.set(key, next);
    }
    const nextPlan = planCandidate(next.plan, nextAt);
    const previousPlan = planSources.get(key);
    if (nextPlan && (!previousPlan || betterPlanCandidate(nextPlan, previousPlan))) {
      planSources.set(key, nextPlan);
    }
    const nextName = accountNameCandidate(next.displayName, nextAt);
    const previousName = nameSources.get(key);
    if (nextName && (!previousName || betterAccountName(next.driver, nextName, previousName))) {
      nameSources.set(key, nextName);
    }
    const nextEmail = emailCandidate(next.email, nextAt);
    const previousEmail = emailSources.get(key);
    if (nextEmail && (!previousEmail || betterEmailCandidate(nextEmail, previousEmail))) {
      emailSources.set(key, nextEmail);
    }
    if (next.environments.length === 0 && nextEmail) hubEmails.add(key);
    windowMerges.set(key, updateWindowMerge(windowMerges.get(key), next.limits));
    const previous = accounts.get(key);
    if (!previous) {
      const windows = distinctWindows(next.limits);
      accounts.set(
        key,
        windows === next.limits.windows ? next : { ...next, limits: { ...next.limits, windows } },
      );
      return;
    }
    const environments = [
      ...previous.environments,
      ...next.environments.filter(
        (candidate) =>
          !previous.environments.some((seen) => seen.environmentId === candidate.environmentId),
      ),
    ];
    const winner = nextAt > timestamp(previous.limits.checkedAt) ? next : previous;
    const creditSource = creditSources.get(key);
    // A hub e-mail names the account better than the driver's default instance name.
    const chosenName = nameSources.get(key)?.name ?? null;
    const displayName =
      hubEmails.has(key) &&
      chosenName?.toLowerCase() === PROVIDER_DISPLAY_NAMES[previous.driver]?.toLowerCase()
        ? null
        : chosenName;
    accounts.set(key, {
      ...previous,
      email: emailSources.get(key)?.email || previous.email?.trim() || next.email,
      displayName,
      plan: planSources.get(key)?.plan ?? previous.plan ?? next.plan,
      accentColor: previous.accentColor ?? next.accentColor,
      environments,
      sourceLabel: environments.length > 0 ? null : (previous.sourceLabel ?? next.sourceLabel),
      redeem:
        hubRedeems.get(key)?.redeem ??
        creditSource?.redeem ??
        winner.redeem ??
        previous.redeem ??
        next.redeem,
      limits: {
        ...winner.limits,
        windows: mergedWindows(windowMerges.get(key)),
        ...(creditSource?.limits.resetCredits
          ? { resetCredits: creditSource.limits.resetCredits }
          : { resetCredits: undefined }),
      },
    });
  };
  const resolveKey = limitAccountKeyResolver(presentations);
  for (const [environmentId, presentation] of presentations) {
    const label = presentation.entry.target.label;
    for (const provider of providersWithLimits(presentation.serverConfig?.providers ?? [])) {
      if (!provider.usageLimits) continue;
      const pool = providerPoolAccounts(provider.usageLimits);
      if (pool.length > 0) {
        const readablePool = pool.filter((account) => limitsNotice(account.limits) === null);
        const singlePool = pool.length === 1;
        for (const account of readablePool) {
          const key = `${usageLimitDriver(provider)}:pool:${account.id}`;
          merge(key, {
            key,
            driver: usageLimitDriver(provider),
            displayName: account.label,
            email: singlePool ? provider.auth.email : undefined,
            plan: account.limits.plan ?? (singlePool ? provider.auth.label : undefined),
            accentColor: provider.accentColor,
            environments: [{ environmentId, label }],
            sourceLabel: null,
            redeem: singlePool
              ? { environmentId, input: { instanceId: provider.instanceId } }
              : null,
            limits: account.limits,
          });
        }
        continue;
      }
      if (limitsNotice(provider.usageLimits) !== null) continue;
      merge(nativeRowKey(resolveKey, environmentId, provider), {
        key: `${environmentId}:${provider.instanceId}`,
        driver: usageLimitDriver(provider),
        displayName: provider.displayName?.trim() || null,
        email: provider.auth.email,
        plan: provider.usageLimits.plan ?? provider.auth.label,
        accentColor: provider.accentColor,
        environments: [{ environmentId, label }],
        sourceLabel: null,
        redeem: { environmentId, input: { instanceId: provider.instanceId } },
        limits: provider.usageLimits,
      });
    }
  }
  const labelEnvironment = presentations.size > 1;
  for (const [environmentId, presentation] of presentations) {
    for (const source of presentation.serverConfig?.usageLimitSources ?? []) {
      const sourceLabel = labelEnvironment
        ? `${presentation.entry.target.label} · ${source.label}`
        : source.label;
      for (const account of source.accounts) {
        if (limitsNotice(account.usageLimits) !== null) continue;
        const resolved = resolveKey(account);
        // A resolved account already has an identity; its public key must stay distinct from others'.
        const hub = resolved ? `${environmentId}:${source.id}` : hubIdentity(environmentId, source);
        const key = `${hub}:${account.id}${account.workspaceId ? `:${account.workspaceId}` : ""}`;
        merge(hubRowKey(resolveKey, environmentId, source, account), {
          key,
          driver: account.driver,
          displayName: account.email ? null : hubAccountName(account),
          email: account.email,
          plan: account.plan,
          accentColor: undefined,
          environments: [],
          sourceLabel,
          redeem: account.usageLimits.resetCredits?.nextCreditId
            ? {
                environmentId,
                input: {
                  sourceId: source.id,
                  accountId: account.id,
                  creditId: account.usageLimits.resetCredits.nextCreditId,
                },
              }
            : null,
          limits: account.usageLimits,
        });
      }
    }
  }
  return qualifyRepeatedDefaultAccountNames([...accounts.values()]);
}

/** Hub accounts whose read failed and that no other report shows as a row, with their names. */
export function unshownFailedHubAccounts(
  presentations: LimitPresentations,
): ReadonlyMap<UsageLimitSourceAccount, string> {
  const resolveKey = limitAccountKeyResolver(presentations);
  const shownRows = new Set<string>();
  for (const [environmentId, presentation] of presentations) {
    for (const provider of providersWithLimits(presentation.serverConfig?.providers ?? [])) {
      if (provider.usageLimits && limitsNotice(provider.usageLimits) === null) {
        shownRows.add(nativeRowKey(resolveKey, environmentId, provider));
      }
    }
    for (const source of presentation.serverConfig?.usageLimitSources ?? []) {
      for (const account of source.accounts) {
        if (limitsNotice(account.usageLimits) === null) {
          shownRows.add(hubRowKey(resolveKey, environmentId, source, account));
        }
      }
    }
  }
  const failed = new Map<UsageLimitSourceAccount, string>();
  for (const [environmentId, presentation] of presentations) {
    for (const source of presentation.serverConfig?.usageLimitSources ?? []) {
      for (const account of source.accounts) {
        if (account.usageLimits.unavailable?.reason !== "probeFailed") continue;
        const row = hubRowKey(resolveKey, environmentId, source, account);
        if (shownRows.has(row)) continue;
        shownRows.add(row);
        failed.set(account, account.email ?? hubAccountName(account));
      }
    }
  }
  return failed;
}

export interface LimitPoolMember {
  readonly account: LimitAccount;
  readonly window: ServerProviderUsageWindow;
  readonly refillPercent: number;
}

export interface LimitPoolWindow {
  readonly id: string;
  readonly kind: ServerProviderUsageWindow["kind"];
  readonly label: string;
  readonly members: readonly LimitPoolMember[];
  readonly columns: ReadonlyArray<
    LimitPoolMember | { readonly account: LimitAccount; readonly window: null }
  >;
  readonly remainingPercent: number;
  readonly usedPercent: number;
  readonly pace: LimitPace | null;
  readonly paceRemainingPercent: number | null;
  readonly resets: ReadonlyArray<{
    readonly member: LimitPoolMember;
    readonly at: number;
    readonly restoresPercent: number;
  }>;
}

export interface LimitPool {
  readonly driver: ServerProvider["driver"];
  readonly accounts: readonly LimitAccount[];
  readonly windows: readonly LimitPoolWindow[];
}

function hasDuplicateCursorTotal(pool: LimitPool): boolean {
  if (pool.windows.length !== 2) return false;
  const total = pool.windows.find((window) => window.id === "totalPercentUsed");
  const auto = pool.windows.find((window) => window.id === "autoPercentUsed");
  return (
    total !== undefined &&
    auto !== undefined &&
    total.members.length === auto.members.length &&
    total.members.every(({ account, window }) =>
      account.limits.windows.some(
        (candidate) =>
          candidate.id === auto.id &&
          candidate.kind === auto.kind &&
          candidate.usedPercent === window.usedPercent &&
          candidate.resetsAt === window.resetsAt,
      ),
    )
  );
}

export function displayLimitWindows(pool: LimitPool) {
  if (pool.driver !== "cursor") return pool.windows;
  const hasAuto = pool.windows.some((window) => window.id === "autoPercentUsed");
  const hasApi = pool.windows.some((window) => window.id === "apiPercentUsed");
  const hideTotal = (hasAuto && hasApi) || hasDuplicateCursorTotal(pool);
  return pool.windows
    .filter((window) => !hideTotal || window.id !== "totalPercentUsed")
    .sort((left, right) => cursorUsageWindowRank(left.id) - cursorUsageWindowRank(right.id));
}

const WINDOW_KIND_ORDER: Record<ServerProviderUsageWindow["kind"], number> = {
  session: 0,
  weekly: 1,
  monthly: 2,
  other: 3,
};

/** Stable identity of a limit within one provider, independent of which account reports it. */
export function usageLimitWindowKey(
  window: Pick<ServerProviderUsageWindow, "id" | "kind">,
): string {
  return `${window.kind}:${window.id}`;
}

/**
 * Plan allowances stay in view and bonus "other" credits wait behind Show all. Providers
 * that only report bonus credits keep them visible because there is no plan window to show.
 */
function usageLimitWindowShownByDefault(window: Pick<ServerProviderUsageWindow, "kind">): boolean {
  return window.kind !== "other";
}

/** Window keys a provider card keeps in view, honoring the user's per-window overrides. */
export function shownUsageLimitWindowKeys(
  driver: ServerProvider["driver"],
  windows: readonly Pick<ServerProviderUsageWindow, "id" | "kind">[],
  overrides: UsageLimitWindowVisibilityByDriver | undefined,
): ReadonlySet<string> {
  const fallbackShowsAll =
    windows.length > 0 && windows.every((window) => !usageLimitWindowShownByDefault(window));
  const shown = new Set<string>();
  for (const window of windows) {
    const chosen = overrides?.[driver]?.[usageLimitWindowKey(window)];
    const isShown =
      chosen === undefined
        ? fallbackShowsAll || usageLimitWindowShownByDefault(window)
        : chosen === "shown";
    if (isShown) shown.add(usageLimitWindowKey(window));
  }
  return shown;
}

export function visibleLimitWindows<T extends Pick<ServerProviderUsageWindow, "kind" | "id">>(
  driver: ServerProvider["driver"],
  windows: readonly T[],
  visibility: UsageLimitWindowVisibilityByDriver | undefined,
): readonly T[] {
  if (!visibility?.[driver]) return windows;
  const keys = shownUsageLimitWindowKeys(driver, windows, visibility);
  return windows.filter((window) => keys.has(usageLimitWindowKey(window)));
}

/** Records an explicit show or hide for one window and provider, leaving other overrides intact. */
export function setUsageLimitWindowShown(
  overrides: UsageLimitWindowVisibilityByDriver | undefined,
  driver: ServerProvider["driver"],
  window: Pick<ServerProviderUsageWindow, "id" | "kind">,
  shown: boolean,
): UsageLimitWindowVisibilityByDriver {
  return {
    ...overrides,
    [driver]: {
      ...overrides?.[driver],
      [usageLimitWindowKey(window)]: shown ? "shown" : "hidden",
    },
  };
}

function antigravityWindowGroup(window: Pick<ServerProviderUsageWindow, "id" | "label">): {
  readonly rank: number;
  readonly key: string;
} {
  const separator = window.label.indexOf(" · ");
  const labelGroup = separator > 0 ? window.label.slice(0, separator).trim().toLowerCase() : null;
  const idPrefix = window.id.match(/^(.+)-[^-]+$/)?.[1]?.toLowerCase() ?? null;
  const key =
    (labelGroup !== "antigravity" ? labelGroup : null) ?? idPrefix ?? window.id.toLowerCase();
  if (
    idPrefix === "gemini" ||
    idPrefix?.startsWith("gemini-") ||
    labelGroup?.startsWith("gemini")
  ) {
    return { rank: 0, key };
  }
  if (
    idPrefix === "3p" ||
    idPrefix?.startsWith("3p-") ||
    labelGroup?.includes("claude") ||
    labelGroup?.includes("gpt")
  ) {
    return { rank: 1, key };
  }
  return { rank: 2, key };
}

function compareUsageWindows(
  driver: ServerProvider["driver"] | undefined,
  left: Pick<ServerProviderUsageWindow, "id" | "kind" | "label">,
  right: Pick<ServerProviderUsageWindow, "id" | "kind" | "label">,
): number {
  if (driver === "antigravity") {
    const leftGroup = antigravityWindowGroup(left);
    const rightGroup = antigravityWindowGroup(right);
    return (
      leftGroup.rank - rightGroup.rank ||
      leftGroup.key.localeCompare(rightGroup.key) ||
      WINDOW_KIND_ORDER[left.kind] - WINDOW_KIND_ORDER[right.kind] ||
      left.id.localeCompare(right.id)
    );
  }
  return WINDOW_KIND_ORDER[left.kind] - WINDOW_KIND_ORDER[right.kind];
}

export function sortUsageWindows<
  T extends Pick<ServerProviderUsageWindow, "id" | "kind" | "label">,
>(driver: ServerProvider["driver"] | undefined, windows: readonly T[]): readonly T[] {
  if (driver !== "antigravity" || windows.length < 2) return windows;
  return [...windows].sort((left, right) => compareUsageWindows(driver, left, right));
}

function withOrderedWindows(
  driver: ServerProvider["driver"],
  limits: ServerProviderUsageLimits,
): ServerProviderUsageLimits {
  const windows = sortUsageWindows(driver, limits.windows);
  return windows === limits.windows ? limits : { ...limits, windows };
}

export function collectLimitPools(
  accounts: readonly LimitAccount[],
  now: number,
): readonly LimitPool[] {
  const byDriver = new Map<ServerProvider["driver"], LimitAccount[]>();
  for (const account of accounts) {
    const list = byDriver.get(account.driver);
    if (list) list.push(account);
    else byDriver.set(account.driver, [account]);
  }
  return [...byDriver].map(([driver, members]) => {
    const orderWindow = members
      .flatMap((account) => account.limits.windows)
      .sort((left, right) => compareUsageWindows(driver, left, right))[0];
    const orderReset = (account: LimitAccount) => {
      const window = account.limits.windows.find(
        (window) => orderWindow && poolKey(driver, window) === poolKey(driver, orderWindow),
      );
      return (
        (window ? resetMillis(poolMember(account, window, now).window) : null) ??
        Number.POSITIVE_INFINITY
      );
    };
    const sorted = [...members].sort(
      (left, right) =>
        orderReset(left) - orderReset(right) ||
        accountSortName(left).localeCompare(accountSortName(right)) ||
        left.key.localeCompare(right.key),
    );
    return { driver, accounts: sorted, windows: poolWindows(sorted, now) };
  });
}

function accountSortName(account: LimitAccount): string {
  return (account.displayName ?? account.email ?? account.key).toLowerCase();
}

const CODEX_PLAN_CAPACITY: Record<string, number> = {
  "ChatGPT Plus Subscription": 1,
  "ChatGPT Pro 100 Subscription": 5,
  "ChatGPT Pro 200 Subscription": 20,
};
// Claude's published plan multipliers describe the session allowance only.
const CLAUDE_SESSION_CAPACITY: Record<string, number> = { Pro: 1, Max: 5, Ultra: 20 };

function planCapacity(account: LimitAccount, kind: ServerProviderUsageWindow["kind"]) {
  if (!account.plan) return undefined;
  if (account.driver === "codex" && (kind === "session" || kind === "weekly")) {
    return CODEX_PLAN_CAPACITY[account.plan];
  }
  if (account.driver === "claudeAgent" && kind === "session") {
    return CLAUDE_SESSION_CAPACITY[account.plan];
  }
  return undefined;
}

// Codex and Devin ids name per-account slots, so pool session/weekly by kind; other drivers' ids identify distinct allowances.
function poolKey(driver: ServerProvider["driver"], window: ServerProviderUsageWindow): string {
  return driver === "codex" ||
    (driver === "devin" && (window.kind === "session" || window.kind === "weekly"))
    ? window.kind
    : `${window.kind}:${window.id}`;
}

function poolMember(account: LimitAccount, reported: ServerProviderUsageWindow, now: number) {
  const spentWeekly =
    reported.kind === "session"
      ? account.limits.windows.find(
          (window) =>
            window.usedPercent >= 100 &&
            (account.driver === "claudeAgent"
              ? window.id === "seven_day"
              : account.driver === "codex" && window.kind === "weekly"),
        )
      : undefined;
  if (!spentWeekly) return { account, window: reported, refillPercent: reported.usedPercent };

  const weeklyReset = resetMillis(spentWeekly);
  const sessionReset = resetMillis(reported);
  const cutoff = Math.max(now, Date.parse(account.limits.checkedAt));
  let resetsAt: string | undefined;
  let refillPercent = 0;
  // A stale or missing clock cannot tell us when blocked quota becomes usable.
  if (
    weeklyReset !== null &&
    sessionReset !== null &&
    weeklyReset > cutoff &&
    sessionReset > cutoff
  ) {
    if (sessionReset <= weeklyReset) {
      resetsAt = spentWeekly.resetsAt;
      refillPercent = 100;
    } else if (reported.usedPercent >= 100) {
      resetsAt = reported.resetsAt;
      refillPercent = 100;
    } else {
      resetsAt = spentWeekly.resetsAt;
      refillPercent = 100 - Math.max(0, Math.min(100, reported.usedPercent));
    }
  }
  return {
    account,
    // Suppression is not session spending, so it has no session pace clock.
    window: { ...reported, usedPercent: 100, resetsAt, windowDurationMins: undefined },
    refillPercent,
  };
}

/** Neumaier compensated summation. */
function compensatedSum(values: readonly number[]): number {
  let sum = 0;
  let correction = 0;
  for (const value of values) {
    const next = sum + value;
    correction += Math.abs(sum) >= Math.abs(value) ? sum - next + value : value - next + sum;
    sum = next;
  }
  return sum + correction;
}

function poolWindows(accounts: readonly LimitAccount[], now: number): readonly LimitPoolWindow[] {
  const byKey = new Map<string, LimitPoolMember[]>();
  for (const account of accounts) {
    for (const reported of account.limits.windows) {
      const member = poolMember(account, reported, now);
      const { window } = member;
      const pooled = poolKey(account.driver, window);
      const key = byKey.get(pooled)?.some((member) => member.account === account)
        ? `${window.kind}:${window.id}`
        : pooled;
      const list = byKey.get(key);
      if (list) list.push(member);
      else byKey.set(key, [member]);
    }
  }
  const pools = [...byKey].map(([key, members]): LimitPoolWindow => {
    const memberByAccount = new Map(members.map((member) => [member.account.key, member]));
    const first = members[0]!.window;
    const driver = members[0]!.account.driver;
    const pooledByKind = key === first.kind;
    const id = driver === "codex" || (driver === "devin" && pooledByKind) ? key : first.id;
    const label =
      driver === "devin" && pooledByKind
        ? first.kind === "session"
          ? "Daily"
          : first.kind === "weekly"
            ? "Weekly"
            : first.label
        : first.label;
    // One unknown plan makes the pool incomparable by plan, so every member then counts once.
    const capacities = members.map((m) => planCapacity(m.account, first.kind));
    const weights = capacities.every((capacity) => capacity !== undefined)
      ? capacities
      : members.map(() => 1);
    const weightOf = new Map(members.map((m, index) => [m, weights[index]!]));
    const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);
    // Sum in value order so reset order cannot change the rounded result.
    const usedPercent =
      compensatedSum(
        members.map((m) => m.window.usedPercent * weightOf.get(m)!).sort((a, b) => a - b),
      ) / totalWeight;
    // Judge pace only for windows with reset clocks; others add spend without elapsed time.
    const timed = members.flatMap((m) => {
      const share = elapsedShare(m.window, now);
      return share === null
        ? []
        : [{ used: m.window.usedPercent, elapsed: share, weight: weightOf.get(m)! }];
    });
    const timedWeight = timed.reduce((sum, t) => sum + t.weight, 0);
    const timedUsed = timed.reduce((sum, t) => sum + t.used * t.weight, 0) / timedWeight;
    const meanElapsed =
      timed.length > 0
        ? timed.reduce((sum, t) => sum + t.elapsed * t.weight, 0) / timedWeight
        : null;
    const resets = members
      .flatMap((member) => {
        const at = resetMillis(member.window);
        return at === null
          ? []
          : [
              {
                member,
                at,
                restoresPercent: Math.round(
                  (member.refillPercent * weightOf.get(member)!) / totalWeight,
                ),
              },
            ];
      })
      .sort((left, right) => left.at - right.at);
    const clampedUsed = Math.max(0, Math.min(100, usedPercent));
    return {
      id,
      kind: first.kind,
      label,
      members,
      columns: accounts.map(
        (account) => memberByAccount.get(account.key) ?? { account, window: null },
      ),
      usedPercent: Math.round(clampedUsed),
      remainingPercent: Math.round(100 - clampedUsed),
      pace: meanElapsed === null ? null : paceOfShares(timedUsed, meanElapsed),
      paceRemainingPercent: meanElapsed === null ? null : Math.round((1 - meanElapsed) * 100),
      resets,
    };
  });
  const driver = accounts[0]?.driver;
  return pools.sort((left, right) => compareUsageWindows(driver, left, right));
}

function limitsNotice(limits: ServerProviderUsageLimits): string | null {
  if (limits.unavailable?.reason === "unsupported") {
    return limits.unavailable.message ?? "This account has no subscription limits.";
  }
  if (limits.unavailable?.reason === "probeFailed") {
    return limits.unavailable.message ?? "Could not read limits.";
  }
  return limits.windows.length === 0 ? "No limits reported." : null;
}

export function remainingPercent(window: ServerProviderUsageWindow): number {
  return Math.round(100 - Math.max(0, Math.min(100, window.usedPercent)));
}

export function usageLimitDisplayPercent(remaining: number, showUsed: boolean): number {
  return showUsed ? 100 - remaining : remaining;
}

function resetMillis(window: ServerProviderUsageWindow): number | null {
  if (window.resetsAt === undefined) return null;
  const at = Date.parse(window.resetsAt);
  return Number.isFinite(at) ? at : null;
}

export function elapsedShare(window: ServerProviderUsageWindow, now: number): number | null {
  const resetsAt = resetMillis(window);
  if (resetsAt === null || window.windowDurationMins === undefined) return null;
  const length = window.windowDurationMins * MINUTE;
  if (length <= 0) return null;
  return Math.max(0, Math.min(1, (length - (resetsAt - now)) / length));
}

// The remaining view places even pace at time remaining.
export function paceRemainingPercent(
  window: ServerProviderUsageWindow,
  now: number,
): number | null {
  const elapsed = elapsedShare(window, now);
  return elapsed === null ? null : Math.round((1 - elapsed) * 100);
}

export type LimitPace = "ahead" | "on" | "under";

export function paceOf(window: ServerProviderUsageWindow, now: number): LimitPace | null {
  const elapsed = elapsedShare(window, now);
  return elapsed === null ? null : paceOfShares(window.usedPercent, elapsed);
}

function paceOfShares(usedPercent: number, elapsed: number): LimitPace {
  const gap = usedPercent - elapsed * 100;
  if (gap > 5) return "ahead";
  if (gap < -5) return "under";
  return "on";
}

/** One redeemable reset as clients offer it; `input` already names the chosen credit. */
export interface ResetCreditChoice {
  readonly key: string;
  readonly summary: string;
  readonly actionLabel: string;
  readonly confirmDescription: string;
  readonly availableCount: number;
  readonly input: ProviderConsumeResetCreditInput;
}

export type ResetCountdown =
  | { readonly kind: "now" }
  | { readonly kind: "momentarily" }
  | { readonly kind: "in"; readonly ms: number };

export function resetCountdown(
  window: ServerProviderUsageWindow,
  now: number,
): ResetCountdown | null {
  const resetsAt = resetMillis(window);
  if (resetsAt === null) return null;
  if (resetsAt <= now) return { kind: "now" };
  if (resetsAt - now < MINUTE) return { kind: "momentarily" };
  return { kind: "in", ms: resetsAt - now };
}

export const USAGE_LIMITS_COMMAND = {
  name: "usage-limits",
  description: "Show this provider's usage limits",
} satisfies ServerProviderSlashCommand;

export function isUsageLimitsCommand(prompt: string): boolean {
  return prompt.trim().toLowerCase() === "/usage-limits";
}

// A hub that could not be read may route any driver. An HTTP quota source never lists accounts
// here, so its failure says nothing about which providers have limits.
const unreadableHub = (source: UsageLimitSourceSnapshots[number]) =>
  source.kind === "cliproxy" && source.error !== undefined && source.accounts.length === 0;

export function hasProviderUsageLimits(
  driver: ServerProvider["driver"],
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
): boolean {
  return (
    providersWithLimits(providers).some(
      (provider) => provider.driver === driver || usageLimitDriver(provider) === driver,
    ) ||
    sources.some(
      (source) =>
        source.accounts.some((account) => account.driver === driver) || unreadableHub(source),
    )
  );
}

export function sameUsageLimitCommandCoverage(
  previous: UsageLimitSourceSnapshots,
  next: UsageLimitSourceSnapshots,
): boolean {
  const coverage = (sources: UsageLimitSourceSnapshots) =>
    new Set(
      sources.flatMap((source) =>
        unreadableHub(source) ? ["*"] : source.accounts.map((account) => String(account.driver)),
      ),
    );
  const before = coverage(previous);
  const after = coverage(next);
  return before.size === after.size && [...before].every((driver) => after.has(driver));
}

/** Advertise on workspace catalogs too, which replace the global command list. */
export function withUsageLimitsCommands(
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
): ServerProvider[] {
  const supportedDrivers = new Set([
    ...providersWithLimits(providers).map(usageLimitDriver),
    ...sources.flatMap((source) => source.accounts.map((account) => account.driver)),
  ]);
  const unreadableSource = sources.some(unreadableHub);
  return providers.map((provider) => {
    if (!unreadableSource && !supportedDrivers.has(usageLimitDriver(provider))) return provider;
    const commands = (items: readonly ServerProviderSlashCommand[]) => [
      ...items.filter((command) => command.name !== USAGE_LIMITS_COMMAND.name),
      USAGE_LIMITS_COMMAND,
    ];
    return {
      ...provider,
      slashCommands: commands(provider.slashCommands),
      ...(provider.workspaceSnapshots
        ? {
            workspaceSnapshots: provider.workspaceSnapshots.map((snapshot) => ({
              ...snapshot,
              slashCommands: commands(snapshot.slashCommands),
            })),
          }
        : {}),
    };
  });
}

/** The hubs an instance sends its requests through: those whose address is its endpoint. */
export function instanceHubs(
  provider: ServerProvider,
  sources: UsageLimitSourceSnapshots,
): UsageLimitSourceSnapshots {
  const endpoint = provider.auth.endpoint;
  return endpoint === undefined ? [] : sources.filter((source) => source.origin === endpoint);
}

/** The hub accounts that serve a model: those that list it, else every account of the driver. */
export function hubRoutes(
  sources: UsageLimitSourceSnapshots,
  driver: ServerProvider["driver"],
  model: string | null,
): (account: UsageLimitSourceAccount) => boolean {
  // Claude Code's 1M-context suffix is not part of the model id a hub routes.
  const full = model?.replace(/\[1m\]$/i, "");
  // The hub routes a thinking suffix such as "gpt-5.2(high)" by its base model when one lists it.
  const base = full?.replace(/\([^)]*\)$/, "");
  const lists = (id: string | undefined) =>
    sources.some((source) => source.accounts.some((account) => account.models?.includes(id ?? "")));
  const slug = lists(base) ? base : full;
  const listed = (account: UsageLimitSourceAccount) =>
    slug !== undefined && account.models?.includes(slug) === true;
  const serving = new Set(
    sources.flatMap((source) => source.accounts.filter(listed).map((account) => account.driver)),
  );
  // Model ids such as "opus" are aliases no hub lists, so no listing falls back to the driver.
  if (serving.size === 0)
    return (account) => account.driver === driver && account.models?.length !== 0;
  // An account whose model list was unreadable may serve the model too.
  return (account) =>
    account.models ? listed(account) : serving.has(account.driver) || account.driver === driver;
}

export function collectProviderUsageLimits(
  instanceId: ProviderInstanceId,
  allProviders: readonly ServerProvider[],
  allSources: UsageLimitSourceSnapshots,
  now: number,
  model: string | null = null,
): UsageLimitsReport | null {
  const selected = allProviders.find((provider) => provider.instanceId === instanceId);
  if (!selected) return null;
  const hubs = instanceHubs(selected, allSources);
  const selectedUsageDriver = usageLimitDriver(selected);
  // Only a matched hub can spend another Codex sign-in's quota or reset credits.
  const directCodex = selectedUsageDriver === "codex" && hubs.length === 0;
  const providers = directCodex ? [selected] : allProviders;
  const sources = directCodex ? [] : allSources;
  const routes =
    hubs.length > 0
      ? hubRoutes(hubs, selectedUsageDriver, model)
      : (account: UsageLimitSourceAccount) => account.driver === selectedUsageDriver;
  const shownHubs = hubs.length > 0 ? hubs : sources;
  const drivers = new Set(
    shownHubs.flatMap((source) => source.accounts.filter(routes).map((account) => account.driver)),
  );
  if (drivers.size === 0) drivers.add(selectedUsageDriver);
  if (![...drivers].some((driver) => hasProviderUsageLimits(driver, providers, sources))) {
    return null;
  }
  const resolveKey = accountKeyResolver([
    ...providers.filter((provider) => provider.enabled).map(nativeReport),
    ...sources.flatMap((source) => source.accounts),
  ]);
  // Behind a hub, a local login counts only when it is one of the accounts the hub routes to.
  const routedKeys =
    hubs.length > 0
      ? new Set(hubs.flatMap((source) => source.accounts.filter(routes).map(resolveKey)))
      : null;
  type NativeSnapshot = {
    readonly provider: ServerProvider;
    readonly limits: ServerProviderUsageLimits;
    readonly member?: { id: string; label: string; single: boolean };
  };
  type NativeAccountState = {
    readonly usage: NativeSnapshot;
    readonly individual: ServerProvider | undefined;
    readonly credits: NativeSnapshot | null;
    readonly plan: PlanCandidate | undefined;
    readonly name: NameCandidate | undefined;
    readonly email: EmailCandidate | undefined;
    readonly windows: WindowMergeState | undefined;
  };
  const nativeByAccount = new Map<string, NativeAccountState>();
  const record = (key: string, snapshot: NativeSnapshot) => {
    const { provider, member } = snapshot;
    const single = member?.single !== false;
    const previous = nativeByAccount.get(key);
    const previousUsable = previous ? limitsNotice(previous.usage.limits) === null : false;
    const usable = limitsNotice(snapshot.limits) === null;
    const snapshotAt = timestamp(snapshot.limits.checkedAt);
    const providerWins =
      !previous ||
      (usable && !previousUsable) ||
      (usable === previousUsable && snapshotAt > timestamp(previous.usage.limits.checkedAt));
    const previousCredit = previous?.credits ?? null;
    const credits =
      snapshot.limits.resetCredits &&
      (!previousCredit || betterResetCreditsSnapshot(snapshot, previousCredit))
        ? snapshot
        : previousCredit;
    const driver = usageLimitDriver(provider);
    const name = accountNameCandidate(member?.label ?? provider.displayName, snapshotAt);
    const chosenName =
      name && (!previous?.name || betterAccountName(driver, name, previous.name))
        ? name
        : previous?.name;
    const plan = planCandidate(
      snapshot.limits.plan ?? (single ? provider.auth.label : undefined),
      snapshotAt,
    );
    const chosenPlan =
      plan && (!previous?.plan || betterPlanCandidate(plan, previous.plan)) ? plan : previous?.plan;
    const email = emailCandidate(single ? provider.auth.email : undefined, snapshotAt);
    const chosenEmail =
      email && (!previous?.email || betterEmailCandidate(email, previous.email))
        ? email
        : previous?.email;
    nativeByAccount.set(key, {
      usage: !previous || providerWins ? snapshot : previous.usage,
      individual:
        single && (!previous?.individual || providerWins) ? provider : previous?.individual,
      credits,
      plan: chosenPlan,
      name: chosenName,
      email: chosenEmail,
      windows: usable ? updateWindowMerge(previous?.windows, snapshot.limits) : previous?.windows,
    });
  };
  for (const provider of providersWithLimits(providers)) {
    const driver = usageLimitDriver(provider);
    if (!drivers.has(driver) || !provider.usageLimits) continue;
    const accountKey = resolveKey(nativeReport(provider));
    if (routedKeys && (accountKey === null || !routedKeys.has(accountKey))) continue;
    const pool = providerPoolAccounts(provider.usageLimits);
    if (pool.length === 0) {
      record(accountKey ?? `instance:${provider.instanceId}`, {
        provider,
        limits: provider.usageLimits,
      });
      continue;
    }
    // The instance fingerprint identifies the entire pool. A member can also be signed in directly.
    for (const { id, label, limits } of pool) {
      record(`${driver}:pool:${id}`, {
        provider,
        limits,
        member: { id, label, single: pool.length === 1 },
      });
    }
  }
  const native = [...nativeByAccount.values()];
  const nativeAccountKeys = new Set(
    native.flatMap(({ usage: { provider, limits } }) => {
      const key = resolveKey(nativeReport(provider));
      return key && limits.windows.length && !limits.unavailable ? [key] : [];
    }),
  );
  const accounts: Array<UsageLimitsReport["accounts"][number]> = [];
  const notices: string[] = [];
  for (const {
    usage: { provider, limits: reportedLimits, member },
    individual,
    credits,
    plan: planSource,
    name,
    email,
    windows,
  } of native) {
    const limits = { ...reportedLimits, windows: mergedWindows(windows) };
    const key = resolveKey(nativeReport(provider));
    // Only a hub this instance reaches may redeem a credit for its thread.
    const hubCredits = shownHubs
      .flatMap((source) => source.accounts.map((account) => ({ source, account })))
      .filter(
        ({ account }) =>
          key !== null &&
          resolveKey(account) === key &&
          account.usageLimits.resetCredits &&
          !limitsNotice(account.usageLimits),
      )
      .sort(
        (a, b) =>
          Date.parse(b.account.usageLimits.checkedAt) - Date.parse(a.account.usageLimits.checkedAt),
      )[0];
    const hubCreditId = hubCredits?.account.usageLimits.resetCredits?.nextCreditId;
    const showHubCredits =
      hubCredits &&
      (!credits ||
        Date.parse(hubCredits.account.usageLimits.checkedAt) >
          Date.parse(credits.limits.checkedAt));
    const shownCredits = showHubCredits
      ? hubCredits.account.usageLimits.resetCredits
      : credits?.limits.resetCredits;
    const plan = planSource?.plan;
    const displayName = name?.name;
    const emailAddress = email?.email;
    const driver = usageLimitDriver(provider);
    if (member) {
      const owner = individual ?? provider;
      const label = displayName ?? member.label;
      const group = owner.displayName?.trim() || PROVIDER_DISPLAY_NAMES[driver] || String(driver);
      accounts.push({
        id: `${owner.instanceId}:${member.id}`,
        driver,
        label: label.toLowerCase() === group.toLowerCase() ? group : `${group} · ${label}`,
        ...(plan ? { plan } : {}),
        instanceId: owner.instanceId,
        ...(emailAddress ? { email: emailAddress } : {}),
        ...(individual
          ? {
              resetCreditInput:
                hubCreditId && hubCredits
                  ? {
                      sourceId: hubCredits.source.id,
                      accountId: hubCredits.account.id,
                      creditId: hubCreditId,
                    }
                  : { instanceId: credits?.provider.instanceId ?? individual.instanceId },
            }
          : {}),
        displayName: label,
        ...(owner.accentColor ? { accentColor: owner.accentColor } : {}),
        limits: {
          ...limits,
          ...(plan ? { plan } : {}),
          ...(individual && shownCredits ? { resetCredits: shownCredits } : {}),
        },
      });
      continue;
    }
    const orderedLimits = withOrderedWindows(provider.driver, limits);
    accounts.push({
      id: provider.instanceId,
      driver,
      label: `${displayName ?? String(driver)} [${provider.instanceId}]`,
      ...(plan ? { plan } : {}),
      instanceId: provider.instanceId,
      resetCreditInput:
        hubCreditId && hubCredits
          ? {
              sourceId: hubCredits.source.id,
              accountId: hubCredits.account.id,
              creditId: hubCreditId,
            }
          : { instanceId: credits?.provider.instanceId ?? provider.instanceId },
      ...(displayName ? { displayName } : {}),
      ...(provider.accentColor ? { accentColor: provider.accentColor } : {}),
      ...(emailAddress ? { email: emailAddress } : {}),
      limits: shownCredits ? { ...orderedLimits, resetCredits: shownCredits } : orderedLimits,
    });
  }
  for (const source of shownHubs) {
    const matching = source.accounts.filter(routes);
    for (const account of matching) {
      const key = resolveKey(account);
      if (key && nativeAccountKeys.has(key)) continue;
      accounts.push({
        id: `${source.id}:${account.id}`,
        driver: account.driver,
        label: `${source.label} · ${hubAccountName(account)}`,
        sourceLabel: "CLI Proxy",
        ...(account.usageLimits.resetCredits?.nextCreditId
          ? {
              resetCreditInput: {
                sourceId: source.id,
                accountId: account.id,
                creditId: account.usageLimits.resetCredits.nextCreditId,
              },
            }
          : {}),
        ...(account.plan ? { plan: account.plan } : {}),
        ...(account.email ? { email: account.email } : {}),
        limits: withOrderedWindows(account.driver, account.usageLimits),
      });
    }
    if (source.error && (matching.length > 0 || source.accounts.length === 0)) {
      notices.push(`${source.label}: ${source.error}`);
    }
  }
  return { createdAt: DateTime.formatIso(DateTime.makeUnsafe(now)), accounts, notices };
}
