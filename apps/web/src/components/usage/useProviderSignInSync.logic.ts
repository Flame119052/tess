import {
  type EnvironmentId,
  ProviderInstanceId,
  type ProviderDriverKind,
  type ProviderSyncDeliveryItem,
  type ProviderSyncInstancePushResult,
} from "@t3tools/contracts";
import type { ProviderSignInSyncPlan } from "@t3tools/client-runtime/state/peerLinks";
import { msg } from "gt-react";

import { m } from "../../i18n/messages";

/** Settings → Environments, where the parent opens the sign-in sharing editor for this hash. */
export const providerSignInSharingSettingsRoute = {
  to: "/settings/connections",
  hash: "provider-sign-ins",
} as const;

export type ProviderSignInSyncOutcome =
  | "completed"
  | "machine-unavailable"
  | "sharing-unavailable"
  | "off"
  | "source-unavailable"
  | "no-matching-instance"
  | "missing-credential"
  | "no-delivery"
  | "missing-account"
  | "sync-error";

export type ProviderSignInSyncFeedback = {
  readonly type: "success" | "error";
  readonly title: string;
  readonly description: string;
  readonly actionLabel: string | null;
};

/** Toast copy for one sync attempt. Only verified completion is reported as success. */
export function providerSignInSyncFeedback(
  outcome: ProviderSignInSyncOutcome,
): ProviderSignInSyncFeedback {
  switch (outcome) {
    case "completed":
      return {
        type: "success",
        title: m(msg("Sign-in synced")),
        description: m(msg("The receiving machine confirmed this account’s sign-in.")),
        actionLabel: null,
      };
    case "machine-unavailable":
      return {
        type: "error",
        title: m(msg("Could not sync this sign-in")),
        description: m(
          msg("This machine is offline or unavailable, or you cannot manage its providers."),
        ),
        actionLabel: m(msg("Manage sign-ins")),
      };
    case "sharing-unavailable":
      return {
        type: "error",
        title: m(msg("Could not sync this sign-in")),
        description: m(
          msg(
            "Sign-in sharing is off, or none of your machines accepted this sign-in. Turn it on, then try again.",
          ),
        ),
        actionLabel: m(msg("Manage sign-ins")),
      };
    case "off":
      return {
        type: "error",
        title: m(msg("Could not sync this sign-in")),
        description: m(
          msg(
            "Provider sign-in sync is turned off on this machine. Turn it on in Provider sign-ins, then try again.",
          ),
        ),
        actionLabel: m(msg("Manage sign-ins")),
      };
    case "source-unavailable":
      return {
        type: "error",
        title: m(msg("Could not sync this sign-in")),
        description: m(
          msg(
            "The selected sign-in source is offline, unavailable, or not set up as your machine on both machines. Check sign-in sharing, then try again.",
          ),
        ),
        actionLabel: m(msg("Manage sign-ins")),
      };
    case "no-matching-instance":
      return {
        type: "error",
        title: m(msg("Could not sync this sign-in")),
        description: m(
          msg(
            "Your machine couldn’t send a matching account. Check the link permission and turn on Share this account in Providers.",
          ),
        ),
        actionLabel: m(msg("Manage sign-ins")),
      };
    case "missing-credential":
      return {
        type: "error",
        title: m(msg("Could not sync this sign-in")),
        description: m(
          msg(
            "The selected sign-in source has no saved sign-in for this account. Sign in there, then try again.",
          ),
        ),
        actionLabel: null,
      };
    case "no-delivery":
      return {
        type: "error",
        title: m(msg("Could not sync this sign-in")),
        description: m(
          msg(
            "Tess couldn’t confirm delivery. Check the connection to your machine and this account in Settings → Providers.",
          ),
        ),
        actionLabel: m(msg("Manage sign-ins")),
      };
    case "missing-account":
      return {
        type: "error",
        title: m(msg("Could not sync this sign-in")),
        description: m(
          msg(
            "This account does not have the details needed to sync its sign-in. Check it in Settings → Providers.",
          ),
        ),
        actionLabel: null,
      };
    case "sync-error":
      return {
        type: "error",
        title: m(msg("Could not sync this sign-in")),
        description: m(
          msg(
            "The sign-in sync request failed or did not get an answer. Check your connections, then try again.",
          ),
        ),
        actionLabel: null,
      };
  }
}

export type ProviderSignInSyncTarget = {
  readonly environmentId: string;
  readonly instanceId?: string;
  readonly driver?: ProviderDriverKind;
};

export type ProviderSignInSyncPushResult =
  | ({ readonly kind: "success" } & ProviderSyncInstancePushResult)
  | { readonly kind: "error" };

export type ProviderSignInSyncPullResult =
  | { readonly kind: "success"; readonly machinesAsked: number }
  | { readonly kind: "error" };

export type ProviderSignInSyncDeps = {
  readonly readPlan: () => ProviderSignInSyncPlan;
  readonly syncFromLinked: (input: {
    readonly environmentId: EnvironmentId;
    readonly instanceId: ProviderInstanceId;
    readonly driver: ProviderDriverKind;
  }) => Promise<ProviderSignInSyncPullResult>;
  readonly pushFromHome: (input: {
    readonly homeEnvironmentId: EnvironmentId;
    readonly targetEnvironmentId: EnvironmentId;
    readonly instanceId: ProviderInstanceId;
    readonly driver: ProviderDriverKind;
  }) => Promise<ProviderSignInSyncPushResult>;
  readonly refreshDestination: (input: {
    readonly environmentId: EnvironmentId;
    readonly instanceId: ProviderInstanceId;
    readonly driver: ProviderDriverKind;
  }) => void;
};

const pendingProviderSignInSyncs = new Set<string>();
let pendingProviderSignInSyncsSnapshot: ReadonlySet<string> = new Set();
const pendingProviderSignInSyncListeners = new Set<() => void>();

function publishProviderSignInSyncPending(): void {
  pendingProviderSignInSyncsSnapshot = new Set(pendingProviderSignInSyncs);
  for (const listener of pendingProviderSignInSyncListeners) listener();
}

function beginProviderSignInSync(key: string): boolean {
  if (pendingProviderSignInSyncs.has(key)) return false;
  pendingProviderSignInSyncs.add(key);
  publishProviderSignInSyncPending();
  return true;
}

function endProviderSignInSync(key: string): void {
  if (!pendingProviderSignInSyncs.delete(key)) return;
  publishProviderSignInSyncPending();
}

/** Stable identity of one row's sync, or null when the account lacks an instance or driver. */
export function providerSignInSyncKey(entry: ProviderSignInSyncTarget): string | null {
  if (entry.instanceId === undefined || entry.driver === undefined) return null;
  return JSON.stringify([entry.environmentId, entry.instanceId, entry.driver]);
}

export function isProviderSignInSyncPending(entry: ProviderSignInSyncTarget): boolean {
  const key = providerSignInSyncKey(entry);
  return key !== null && pendingProviderSignInSyncs.has(key);
}

export function subscribeProviderSignInSyncPending(listener: () => void): () => void {
  pendingProviderSignInSyncListeners.add(listener);
  return () => {
    pendingProviderSignInSyncListeners.delete(listener);
  };
}

export function providerSignInSyncPendingSnapshot(): ReadonlySet<string> {
  return pendingProviderSignInSyncsSnapshot;
}

/**
 * Attempts one row's sign-in sync and returns its outcome, or null when an overlapping
 * click for the same row was ignored. Clears pending when the attempt settles.
 */
export async function deliverProviderSignInSync(
  entry: ProviderSignInSyncTarget,
  deps: ProviderSignInSyncDeps,
): Promise<ProviderSignInSyncOutcome | ProviderSyncDeliveryItem | null> {
  if (entry.instanceId === undefined || entry.driver === undefined) return "missing-account";
  const syncKey = providerSignInSyncKey(entry);
  if (syncKey === null || !beginProviderSignInSync(syncKey)) return null;
  try {
    const environmentId = entry.environmentId as EnvironmentId;
    const instanceId = ProviderInstanceId.make(entry.instanceId);
    const driver = entry.driver;
    const plan = deps.readPlan();
    if (plan.kind === "unavailable") return "machine-unavailable";
    if (plan.kind === "off") return "off";
    if (plan.kind === "source-unavailable") return "source-unavailable";
    if (plan.kind === "legacy-pull") {
      const result = await deps.syncFromLinked({ environmentId, instanceId, driver });
      if (result.kind !== "success") return "sync-error";
      if (result.machinesAsked === 0) return "no-delivery";
      deps.refreshDestination({ environmentId, instanceId, driver });
      return "completed";
    }
    const matchingDelivery = (result: ProviderSyncInstancePushResult) =>
      result.delivery?.instanceId === instanceId && result.delivery.driver === driver
        ? result.delivery
        : undefined;
    if (plan.pinned === true) {
      const homeEnvironmentId = plan.candidates[0];
      if (homeEnvironmentId === undefined) return "source-unavailable";
      const result = await deps.pushFromHome({
        homeEnvironmentId,
        targetEnvironmentId: environmentId,
        instanceId,
        driver,
      });
      if (result.kind !== "success") return "sync-error";
      if (result.outcome === "completed") {
        deps.refreshDestination({ environmentId, instanceId, driver });
        return matchingDelivery(result) ?? "completed";
      }
      const delivery = matchingDelivery(result);
      if (delivery) return delivery;
      return result.outcome === "denied"
        ? "no-matching-instance"
        : result.noSignIn
          ? "missing-credential"
          : "no-delivery";
    }
    let onlyDenied = true;
    let pending: ProviderSyncDeliveryItem | undefined;
    for (const homeEnvironmentId of plan.candidates) {
      const freshPlan = deps.readPlan();
      if (freshPlan.kind === "off") return "off";
      if (freshPlan.kind === "source-unavailable") return "source-unavailable";
      if (freshPlan.kind === "unavailable") return "machine-unavailable";
      if (
        freshPlan.kind !== "home-push" ||
        freshPlan.pinned === true ||
        !freshPlan.candidates.some((candidate) => candidate === homeEnvironmentId)
      ) {
        continue;
      }
      const result = await deps.pushFromHome({
        homeEnvironmentId,
        targetEnvironmentId: environmentId,
        instanceId,
        driver,
      });
      if (result.kind === "success" && result.outcome === "completed") {
        deps.refreshDestination({ environmentId, instanceId, driver });
        return matchingDelivery(result) ?? "completed";
      }
      if (result.kind === "success") pending ??= matchingDelivery(result);
      if (result.kind !== "success" || result.outcome !== "denied") onlyDenied = false;
    }
    return pending ?? (onlyDenied ? "sharing-unavailable" : "no-delivery");
  } catch {
    return "sync-error";
  } finally {
    endProviderSignInSync(syncKey);
  }
}
