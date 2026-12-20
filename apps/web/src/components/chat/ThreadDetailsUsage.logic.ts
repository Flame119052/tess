import {
  EnvironmentId,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUsageLimits,
  type UsageLimitSourceSnapshots,
  type UsageLimitWindowVisibilityByDriver,
} from "@t3tools/contracts";
import {
  collectLimitAccounts,
  collectLimitPools,
  collectProviderUsageLimits,
  displayLimitWindows,
  hubRoutes,
  instanceHubs,
  newestNativeUsageLimitReading,
  sortUsageWindows,
  visibleLimitWindows,
  type LimitPoolWindow,
  type LimitPresentations,
} from "@t3tools/shared/usageLimits";
import { limitsNotice } from "@t3tools/shared/usageLimitsCopy";

export type ThreadDetailsLimits =
  | { readonly kind: "instance"; readonly limits: ServerProviderUsageLimits }
  | { readonly kind: "pool"; readonly windows: readonly LimitPoolWindow[] };

// collectLimitAccounts keys its input by environment; the card reads one, so any id serves.
const CARD_ENVIRONMENT = EnvironmentId.make("thread-details");

export function resolveThreadDetailsLimits(
  providerInstanceId: ProviderInstanceId | null,
  model: string | null,
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
  now: number,
  presentations?: LimitPresentations,
  environmentId?: EnvironmentId,
  visibility?: UsageLimitWindowVisibilityByDriver,
): ThreadDetailsLimits | null {
  const activeProviders =
    presentations !== undefined && environmentId !== undefined
      ? (presentations.get(environmentId)?.serverConfig?.providers ?? providers)
      : providers;
  const provider = activeProviders.find((entry) => entry.instanceId === providerInstanceId);
  if (!provider) return null;
  const report = collectProviderUsageLimits(
    provider.instanceId,
    activeProviders,
    sources,
    now,
    model,
  );
  const newestAccountReading =
    presentations === undefined || provider.driver === "codex"
      ? undefined
      : newestNativeUsageLimitReading(provider, presentations);
  const fallbackOwn = provider.usageLimits;
  const fallbackWindows = fallbackOwn
    ? sortUsageWindows(provider.driver, fallbackOwn.windows)
    : undefined;
  const own =
    newestAccountReading ??
    report?.accounts.find((entry) => entry.instanceId === provider.instanceId)?.limits ??
    (fallbackOwn && fallbackWindows !== fallbackOwn.windows
      ? { ...fallbackOwn, windows: fallbackWindows! }
      : fallbackOwn);
  const driver = provider.usageLimits?.usageDriver ?? provider.driver;
  const showInstance = (limits: ServerProviderUsageLimits): ThreadDetailsLimits | null => {
    const windows = visibleLimitWindows(driver, limits.windows, visibility);
    if (
      limits.windows.length &&
      windows.length === 0 &&
      !limits.needsUsageAccess &&
      !limitsNotice(limits)
    )
      return null;
    return {
      kind: "instance",
      limits: windows === limits.windows ? limits : { ...limits, windows },
    };
  };
  const hubs = instanceHubs(provider, sources);
  if (own && (limitsNotice(own) === null || hubs.length === 0)) {
    return showInstance(own);
  }
  // An instance sent to a hub reads no limits of its own; its hub pools the accounts it spends.
  const pooled = hubs.length > 0 ? hubPool(driver, model, activeProviders, hubs, now) : null;
  if (!pooled) return own ? showInstance(own) : null;
  const windows = visibleLimitWindows(driver, pooled.windows, visibility);
  return windows.length ? { ...pooled, windows } : null;
}

export function resolveThreadHttpQuotas(
  providerInstanceId: ProviderInstanceId | null,
  sources: UsageLimitSourceSnapshots,
) {
  if (providerInstanceId === null) return [];
  return sources.flatMap((source) =>
    source.kind === "http"
      ? (source.quotaAccounts ?? []).flatMap((account) =>
          account.providerInstanceId === providerInstanceId
            ? account.windows.map((window) => ({
                key: JSON.stringify([source.id, account.id, window.id]),
                accountLabel: account.label,
                window,
              }))
            : [],
        )
      : [],
  );
}

export function nextPoolReset(window: LimitPoolWindow, now: number) {
  const pooled = window.members.length > 1;
  return (
    window.resets.find((reset) => reset.at > now && (!pooled || reset.restoresPercent > 0)) ?? null
  );
}

function hubPool(
  driver: ServerProvider["driver"],
  model: string | null,
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
  now: number,
): Extract<ThreadDetailsLimits, { kind: "pool" }> | null {
  const routes = hubRoutes(sources, driver, model);
  const routed = sources.map((source) => ({
    ...source,
    accounts: source.accounts.filter(routes),
  }));
  const readable = routed
    .flatMap((source) => source.accounts)
    .filter((account) => limitsNotice(account.usageLimits) === null);
  if (readable.length === 0) return null;
  // A signed-in login joins the pool only as a fresher reading of an account the hub routes to.
  const signedIn = providers.filter((provider) =>
    readable.some(
      (account) =>
        account.driver === provider.driver &&
        account.workspaceId === provider.auth.workspaceId &&
        account.email !== undefined &&
        account.email.toLowerCase() === provider.auth.email?.toLowerCase(),
    ),
  );
  const presentations = new Map([
    [
      CARD_ENVIRONMENT,
      {
        entry: { target: { label: "" } },
        serverConfig: { providers: signedIn, usageLimitSources: routed },
      },
    ],
  ]);
  const pools = collectLimitPools(collectLimitAccounts(presentations), now);
  return pools.length > 0 ? { kind: "pool", windows: pools.flatMap(displayLimitWindows) } : null;
}

export function poolSources(window: LimitPoolWindow) {
  const hubs = window.members.flatMap(({ account }) =>
    account.environments.length === 0 && account.sourceLabel ? [account.sourceLabel] : [],
  );
  const signedIn = window.members.some(({ account }) => account.environments.length > 0);
  return { hubs: [...new Set(hubs)], signedIn };
}
