import type {
  ProviderConsumeResetCreditInput,
  ProviderDriverKind,
  ProviderInstanceConfig,
  ServerProvider,
  ServerProviderResetCredits,
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts";
import {
  isProviderAvailable,
  PROVIDER_DISPLAY_NAMES,
  resolveProviderInstanceEnabled,
} from "@t3tools/contracts";
import { mFallback, msg, plural, part, type Msg } from "gt-i18n";
import type { M } from "gt-i18n";

import {
  collectExternalUsageLinks as collectExternalUsageLinksWith,
  cursorUsageWindowDetails as cursorUsageWindowDetailsBase,
  type LimitPool,
  type LimitPresentations,
  providerPoolAccounts,
  type ResetCreditChoice,
  resetCountdown,
  unshownFailedHubAccounts,
} from "./usageLimits.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const CURSOR_USAGE_WINDOW_COPY: Readonly<
  Record<string, { readonly label: string | Msg; readonly description: string }>
> = {
  totalPercentUsed: {
    label: msg({ context: "usage limit covering the whole plan" })`Overall`,
    description: msg("All usage on your plan this billing cycle."),
  },
  autoPercentUsed: {
    label: msg("Grok Build Models"),
    description: msg("Grok, Composer, and Auto use this allowance."),
  },
  apiPercentUsed: {
    label: msg("Other Models"),
    description: msg("Usage allowance for third-party models such as Claude, GPT, and Gemini."),
  },
};

/** @public */
export function cursorUsageWindowDetails(id: string, pool: LimitPool, resolve: M = mFallback) {
  const details = cursorUsageWindowDetailsBase(id, pool);
  const copy = CURSOR_USAGE_WINDOW_COPY[id];
  if (!details || !copy) return details;
  return {
    ...details,
    label: details.label === null ? null : resolve(copy.label),
    description: details.description === undefined ? undefined : resolve(copy.description),
  };
}

/** @public */
export function collectExternalUsageLinks(
  presentations: LimitPresentations,
  resolve: M = mFallback,
) {
  return collectExternalUsageLinksWith(presentations, (provider, environment) =>
    resolve(msg`${{ provider }} on ${{ environment }}`),
  );
}

/** @public */
export function limitsNotice(
  limits: ServerProviderUsageLimits,
  resolve: M = mFallback,
): string | null {
  if (limits.needsUsageAccess) {
    return resolve(msg("Allow usage access to show this agent's limits."));
  }
  if (limits.unavailable?.reason === "unsupported") {
    return limits.unavailable.message ?? resolve(msg("This account has no subscription limits."));
  }
  if (limits.unavailable?.reason === "probeFailed") {
    return limits.unavailable.message ?? resolve(msg("Could not read limits."));
  }
  return limits.windows.length === 0 ? resolve(msg("No limits reported.")) : null;
}

function missingLimitsNotice(provider: ServerProvider, resolve: M): string {
  const available = provider.installed && isProviderAvailable(provider);
  if (available && provider.auth.status === "unauthenticated") {
    return provider.message ?? resolve(msg("Sign in to this agent to see usage limits."));
  }
  if (!provider.installed) {
    return provider.message ?? resolve(msg("Install the CLI to see usage limits."));
  }
  if (!available || provider.status !== "ready") {
    return provider.message ?? resolve(msg("Agent is unavailable on this environment."));
  }
  if (provider.usageLimitsReportedDuringTurn) {
    return provider.auth.status === "authenticated"
      ? resolve(msg("Limits appear after this agent reports usage during a turn."))
      : resolve(msg("Could not verify this agent's sign-in."));
  }
  return resolve(msg("No subscription usage source is available."));
}

export type LimitNoticeKind =
  | "failedToRun"
  | "signedOut"
  | "installMissing"
  | "notSetUp"
  | "informational";

export interface LimitNoticeEntry {
  readonly environmentId: string;
  readonly environmentLabel: string;
  readonly instanceId?: string;
  readonly driver?: ProviderDriverKind;
  readonly subject: string;
  readonly message: string;
  /** The exact line the old string-only collector produced. */
  readonly text: string;
  readonly kind: LimitNoticeKind;
  readonly canInstall: boolean;
  readonly syncCovered: boolean;
  /** Set up on purpose: in the machine's settings, or a usage source someone added. Built-in defaults are not. */
  readonly configured: boolean;
  /** Another selected machine runs this provider instance. This does not establish account identity. */
  readonly readyElsewhere: boolean;
}

export const isVisibleLimitNoticeKind = (kind: LimitNoticeKind): boolean =>
  kind === "failedToRun" || kind === "signedOut";

// Mirrors the synced drivers in apps/server's provider credential map.
const LOGIN_SYNC_DRIVERS: ReadonlySet<string> = new Set([
  "codex",
  "claudeAgent",
  "cursor",
  "opencode",
  "opendesign",
  "antigravity",
  "pi",
  "devin",
  "mistral",
  "qoder",
]);

// OpenDesign needs the key to build its first snapshot. Without it the host reports the
// enabled instance as unavailable, before a provider can return an authentication status.
export function openDesignNeedsKey(instance: ProviderInstanceConfig | undefined): boolean {
  if (instance?.driver !== "opendesign" || !resolveProviderInstanceEnabled(instance)) return false;
  const config = instance.config;
  return (
    config == null ||
    (typeof config === "object" &&
      (!("apiKey" in config) || config.apiKey == null || config.apiKey === ""))
  );
}

function missingLimitsKind(provider: ServerProvider): LimitNoticeKind {
  const available = provider.installed && isProviderAvailable(provider);
  if (available && provider.auth.status === "unauthenticated") return "signedOut";
  if (!provider.installed) return "installMissing";
  if (!isProviderAvailable(provider)) return "notSetUp";
  if (provider.status !== "ready") return "failedToRun";
  return "informational";
}

function limitsNoticeKind(limits: ServerProviderUsageLimits): LimitNoticeKind {
  return limits.unavailable?.reason === "probeFailed" ? "failedToRun" : "informational";
}

/** @public */
export function collectLimitNoticeEntries(
  presentations: LimitPresentations,
  resolve: M = mFallback,
): readonly LimitNoticeEntry[] {
  const label = (environmentLabel: string, subject: string) =>
    presentations.size > 1 ? `${environmentLabel} · ${subject}` : subject;
  const entries: Array<LimitNoticeEntry> = [];
  const seen = new Set<string>();
  const add = (entry: LimitNoticeEntry) => {
    if (seen.has(entry.text)) return;
    seen.add(entry.text);
    entries.push(entry);
  };
  // A failed hub read needs no notice when another report already shows the account's row.
  const failedAccounts = unshownFailedHubAccounts(presentations);
  const readyOn = new Map<string, Set<string>>();
  // The same driver can run different agents and different account slots.
  const slot = (driver: string, id: string) => JSON.stringify([driver, id]);
  for (const [environmentId, presentation] of presentations.entries()) {
    for (const provider of presentation.serverConfig?.providers ?? []) {
      if (
        !provider.enabled ||
        !provider.installed ||
        provider.status !== "ready" ||
        !isProviderAvailable(provider) ||
        provider.auth.status !== "authenticated"
      )
        continue;
      const key = slot(provider.driver, provider.instanceId);
      const machines = readyOn.get(key) ?? new Set<string>();
      machines.add(String(environmentId));
      readyOn.set(key, machines);
    }
  }
  const readyElsewhere = (driver: string, id: string, environmentId: string) => {
    const machines = readyOn.get(slot(driver, id));
    return machines !== undefined && (machines.size > 1 || !machines.has(environmentId));
  };
  for (const [environmentId, presentation] of presentations.entries()) {
    const environmentLabel = presentation.entry.target.label;
    const providers = presentation.serverConfig?.providers ?? [];
    const settings = presentation.serverConfig?.settings;
    const configured = settings?.providerInstances ?? {};
    const homes = settings?.homeEnvironmentIds ?? [];
    const acceptsSignIns =
      settings?.providerSignInSource?.mode !== "off" &&
      (homes.length === 0 || homes.some((home) => home !== environmentId));
    const snapshotIds = new Set(
      providers
        .filter((provider) => provider.enabled || isProviderAvailable(provider))
        .map((provider) => String(provider.instanceId)),
    );
    const enabled = providers.filter((provider) => provider.enabled);
    const names = new Map<string, number>();
    for (const provider of enabled) {
      const name = provider.displayName ?? provider.instanceId;
      names.set(name, (names.get(name) ?? 0) + 1);
    }
    for (const provider of enabled) {
      const baseName = provider.displayName ?? provider.instanceId;
      const name =
        (names.get(baseName) ?? 0) > 1 ? `${baseName} · ${provider.instanceId}` : baseName;
      const subject = label(environmentLabel, name);
      const limits =
        provider.installed && isProviderAvailable(provider) ? provider.usageLimits : undefined;
      if (limits?.needsUsageAccess && configured[provider.instanceId]?.usageAccess === "denied") {
        continue;
      }
      const identity = {
        environmentId: String(environmentId),
        environmentLabel,
        instanceId: String(provider.instanceId),
        driver: provider.driver,
        subject: name,
        canInstall: provider.setup?.canInstall ?? false,
        syncCovered:
          acceptsSignIns &&
          LOGIN_SYNC_DRIVERS.has(provider.driver) &&
          configured[provider.instanceId]?.syncToLinkedMachines !== false,
        configured: Object.hasOwn(configured, provider.instanceId),
        readyElsewhere: readyElsewhere(provider.driver, provider.instanceId, String(environmentId)),
      };
      if (!limits) {
        const message = missingLimitsNotice(provider, resolve);
        add({
          ...identity,
          message,
          text: `${subject}: ${message}`,
          kind: missingLimitsKind(provider),
        });
        continue;
      }
      for (const note of limits.notes ?? []) {
        add({ ...identity, message: note, text: `${subject}: ${note}`, kind: "informational" });
      }
      const pool = providerPoolAccounts(limits);
      if (pool.length > 0) {
        for (const account of pool) {
          const notice = limitsNotice(account.limits, resolve);
          if (notice)
            add({
              ...identity,
              subject: `${name} · ${account.label}`,
              message: notice,
              text: `${label(environmentLabel, `${name} · ${account.label}`)}: ${notice}`,
              kind: limitsNoticeKind(account.limits),
            });
        }
        continue;
      }
      if (
        limits.unavailable?.reason === "unsupported" &&
        limits.externalUsage &&
        provider.auth.status === "authenticated"
      )
        continue;
      const notice = limitsNotice(limits, resolve);
      if (notice)
        add({
          ...identity,
          message: notice,
          text: `${subject}: ${notice}`,
          kind: limitsNoticeKind(limits),
        });
    }
    for (const [id, instance] of Object.entries(configured)) {
      if (snapshotIds.has(id) || !(instance.enabled ?? resolveProviderInstanceEnabled(instance))) {
        continue;
      }
      const name = instance.displayName ?? PROVIDER_DISPLAY_NAMES[instance.driver] ?? id;
      const needsKey = openDesignNeedsKey(instance);
      const message = needsKey
        ? resolve(msg("Add your OpenDesign Go API key in Settings → Providers."))
        : resolve(msg("Agent is unavailable on this environment."));
      add({
        environmentId: String(environmentId),
        environmentLabel,
        instanceId: id,
        driver: instance.driver,
        subject: name,
        message,
        text: `${label(environmentLabel, name)}: ${message}`,
        kind: needsKey ? "signedOut" : "notSetUp",
        canInstall: false,
        syncCovered:
          acceptsSignIns &&
          LOGIN_SYNC_DRIVERS.has(instance.driver) &&
          instance.syncToLinkedMachines !== false,
        configured: true,
        readyElsewhere: readyElsewhere(instance.driver, id, String(environmentId)),
      });
    }
    for (const source of presentation.serverConfig?.usageLimitSources ?? []) {
      if (source.error) {
        const subject = label(environmentLabel, source.label);
        add({
          environmentId: String(environmentId),
          environmentLabel,
          subject: source.label,
          message: source.error,
          text: `${subject}: ${source.error}`,
          kind: "failedToRun",
          canInstall: false,
          syncCovered: false,
          configured: true,
          readyElsewhere: false,
        });
      } else if (source.accounts.length === 0 && source.unreadProviders?.length) {
        const text = resolve(
          msg`${{ source: label(environmentLabel, source.label) }}: No Codex, Claude, or Grok accounts. Skipped ${{ providers: source.unreadProviders.join(", ") }}.`,
        );
        add({
          environmentId: String(environmentId),
          environmentLabel,
          subject: source.label,
          message: text,
          text,
          kind: "informational",
          canInstall: false,
          syncCovered: false,
          configured: true,
          readyElsewhere: false,
        });
      } else if (
        (source.kind === "http" ? (source.quotaAccounts?.length ?? 0) : source.accounts.length) ===
        0
      ) {
        const message = resolve(msg`No accounts reported.`);
        const subject = label(environmentLabel, source.label);
        add({
          environmentId: String(environmentId),
          environmentLabel,
          subject: source.label,
          message,
          text: `${subject}: ${message}`,
          kind: "informational",
          canInstall: false,
          syncCovered: false,
          configured: true,
          readyElsewhere: false,
        });
      }
      for (const account of source.accounts) {
        const name = failedAccounts.get(account);
        if (name === undefined) continue;
        const notice = limitsNotice(account.usageLimits, resolve);
        if (notice === null) continue;
        add({
          environmentId: String(environmentId),
          environmentLabel,
          subject: `${source.label} · ${name}`,
          message: notice,
          text: `${label(environmentLabel, source.label)} · ${name}: ${notice}`,
          kind: limitsNoticeKind(account.usageLimits),
          canInstall: false,
          syncCovered: false,
          configured: true,
          readyElsewhere: false,
          driver: account.driver,
        });
      }
    }
  }
  return entries;
}

/** @public */
export function collectLimitNotices(
  presentations: LimitPresentations,
  resolve: M = mFallback,
): readonly string[] {
  return collectLimitNoticeEntries(presentations, resolve).map((entry) => entry.text);
}

/** @public */
export function formatDuration(ms: number, resolve: M = mFallback): string {
  const remaining = Math.max(0, ms);
  const days = Math.floor(remaining / DAY);
  const hours = Math.floor((remaining % DAY) / HOUR);
  const minutes = Math.floor((remaining % HOUR) / MINUTE);
  if (days > 0) return resolve(msg`${{ days }}d ${{ hours }}h`);
  if (hours > 0) return resolve(msg`${{ hours }}h ${{ minutes }}m`);
  // Time still left under a minute counts as a minute, so a countdown never reads "0m" early.
  return resolve(msg`${{ minutes: remaining > 0 ? Math.max(1, minutes) : 0 }}m`);
}

/** @public */
export function resetCreditChoices(
  credits: ServerProviderResetCredits,
  input: ProviderConsumeResetCreditInput,
  now: number,
  compact = false,
  resolve: M = mFallback,
): ReadonlyArray<ResetCreditChoice> {
  const expiresIn = (at: string | undefined) =>
    at ? formatDuration(Date.parse(at) - now, resolve) : null;
  if (credits.options && "instanceId" in input) {
    return credits.options.map((option) => {
      const expires = expiresIn(option.expiresAt);
      const values = { label: option.label, count: option.availableCount };
      return {
        key: option.creditId,
        summary: expires
          ? resolve(
              msg`${{ label: values.label }} · ${{ count: values.count }} left · expires in ${{ expires }}`,
            )
          : resolve(msg`${{ label: values.label }} · ${{ count: values.count }} left`),
        actionLabel: resolve(msg({ context: "button that redeems a reset credit" })`Use`),
        confirmDescription: resolve(
          msg`${{ label: option.label }}: ${{ description: option.description }} This cannot be undone.`,
        ),
        availableCount: option.availableCount,
        input: { ...input, creditId: option.creditId },
      };
    });
  }
  const count = credits.availableCount;
  const expires = expiresIn(credits.nextExpiresAt);
  return [
    {
      key: "next",
      summary:
        count === 0
          ? resolve(msg("No reset credits banked"))
          : compact
            ? expires
              ? resolve(msg`${{ count }} banked · expires in ${{ expires }}`)
              : resolve(msg`${{ count }} banked`)
            : expires
              ? resolve(
                  msg`${plural(
                    { count },
                    {
                      one: part`${{ count }} reset credit banked · next expires in ${{ expires }}`,
                      other: part`${{ count }} reset credits banked · next expires in ${{ expires }}`,
                    },
                  )}`,
                )
              : resolve(
                  msg`${plural(
                    { count },
                    {
                      one: part`${{ count }} reset credit banked`,
                      other: part`${{ count }} reset credits banked`,
                    },
                  )}`,
                ),
      actionLabel: resolve(msg("Use reset")),
      confirmDescription: resolve(
        msg(
          "This redeems one credit on your account and clears the current rate-limit windows. It cannot be undone.",
        ),
      ),
      availableCount: count,
      input,
    },
  ];
}

/**
 * `full` reads "resets in 2h 5m", `in` reads "in 2h 5m", `refill` reads "↻ 2h 5m".
 * @public
 */
export function formatResetsIn(
  window: ServerProviderUsageWindow,
  now: number,
  resolve: M = mFallback,
  style: "full" | "in" | "refill" = "full",
): string | null {
  const countdown = resetCountdown(window, now);
  if (countdown === null) return null;
  if (countdown.kind === "now") return resolve(msg("resets now"));
  if (countdown.kind === "momentarily") return resolve(msg("Resets momentarily"));
  const duration = formatDuration(countdown.ms, resolve);
  if (style === "in") {
    return resolve(msg({ context: "time until a usage window resets" })`in ${{ duration }}`);
  }
  if (style === "refill") return resolve(msg`↻ ${{ duration }}`);
  return resolve(msg`resets in ${{ duration }}`);
}
