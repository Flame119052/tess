import {
  defaultInstanceIdForDriver,
  isProviderSyncReason,
  PROVIDER_DISPLAY_NAMES,
  type ProviderSyncDeliveryItem,
  type ProviderSyncInstancePushResult,
  type ProviderSyncReason,
} from "@t3tools/contracts";
import type { useGT } from "gt-react";

export function deliveryProviderName(item: ProviderSyncDeliveryItem) {
  const name = PROVIDER_DISPLAY_NAMES[item.driver] ?? item.driver;
  return item.instanceId === defaultInstanceIdForDriver(item.driver)
    ? name
    : `${name} (${item.instanceId})`;
}

function deliveryReasonText(
  gt: ReturnType<typeof useGT>,
  reason: ProviderSyncReason | undefined,
  outcome: ProviderSyncDeliveryItem["outcome"],
) {
  switch (reason) {
    case "not-a-home":
      return gt`it doesn’t list this as one of your machines`;
    case "sign-ins-off":
      return gt`automatic sign-ins are off there`;
    case "other-home":
      return gt`it takes sign-ins from another of your machines`;
    case "removed-here":
      return gt`removed there`;
    case "turned-off-here":
      return gt`turned off there`;
    case "sync-off-here":
      return gt`syncing is off there`;
    case "kept-newer-local":
      return gt`kept its newer sign-in`;
    case "account-replaced":
      return gt`replaced its other account’s sign-in`;
    case "gathered-from":
      return gt`gathered from this machine`;
    case "shared-sign-in":
      return gt`another account uses this sign-in. Choose the account on that machine`;
    case "custom-sign-in":
      return gt`sign in there to keep the custom setup`;
    case "vault-reference":
      return gt`its key comes from a vault there`;
    case "instance-mismatch":
      return gt`a different provider uses this name there`;
    case "sign-in-here":
      return gt`sign in there`;
    case "installing":
      return gt`installing`;
    case "install-failed":
      return gt`installation failed. Retry or install there`;
    case "setup-failed":
    case "changed-during-setup":
      return gt`setup didn’t finish. Retry`;
    case "write-failed":
      return gt`check file permissions there and retry`;
    case "keychain-failed":
      return gt`unlock the Keychain there and retry`;
    case "needs-update":
      return gt`update Tess here`;
    case "declined-earlier":
      return gt`kept its own sign-in`;
    case "outside-fleet":
      return gt`not one of this machine’s remote servers`;
    case "primary-active":
      return gt`on standby while your main machine is available`;
    case "backup-changed":
      return gt`backup settings differ. Check the order of your machines and save again`;
    case "primary-unknown":
      return gt`can’t confirm your main machine is down. Check this machine’s link to it`;
    case "other-account":
      return gt`a different account, or one it can’t confirm there`;
    case "unreachable":
      return gt`not answering right now. Retry`;
    case "source-signed-out":
      return gt`not signed in here, so there is nothing to send`;
    case undefined:
      return outcome === "declined" ? gt`declined there` : gt`no confirmation. Retry`;
  }
}

// Choices the receiving machine made on purpose: shown, never counted as a problem.
const CHOSEN_REASONS: ReadonlySet<ProviderSyncReason> = new Set([
  "sign-ins-off",
  "other-home",
  "removed-here",
  "turned-off-here",
  "sync-off-here",
  "kept-newer-local",
  // Only a kept newer local sign-in is remembered as a refusal.
  "declined-earlier",
  "outside-fleet",
  // A backup home waiting while the main home is up.
  "primary-active",
]);

function deliveryReason(item: ProviderSyncDeliveryItem) {
  return isProviderSyncReason(item.reason) ? item.reason : undefined;
}

export function deliveryNeedsAction(item: ProviderSyncDeliveryItem) {
  const reason = deliveryReason(item);
  if (reason === "install-failed") return true;
  if (item.outcome === "synced" || reason === "installing") return false;
  return reason === undefined || !CHOSEN_REASONS.has(reason);
}

const deliveryInstalling = (item: ProviderSyncDeliveryItem) =>
  deliveryReason(item) === "installing";

export function deliveryGroups(providers: ReadonlyArray<ProviderSyncDeliveryItem>) {
  return {
    synced: providers.filter(
      (item) =>
        item.outcome === "synced" && !deliveryNeedsAction(item) && !deliveryInstalling(item),
    ),
    installing: providers.filter(deliveryInstalling),
    issues: providers.filter(deliveryNeedsAction),
    skipped: providers.filter(
      (item) =>
        item.outcome !== "synced" && !deliveryNeedsAction(item) && !deliveryInstalling(item),
    ),
  };
}

export function deliveryExplanation(gt: ReturnType<typeof useGT>, item: ProviderSyncDeliveryItem) {
  return deliveryReasonText(gt, deliveryReason(item), item.outcome);
}

export function accountSharingReceipt(
  gt: ReturnType<typeof useGT>,
  attempts: ReadonlyArray<{
    readonly machine: string;
    readonly result: ProviderSyncInstancePushResult | null | undefined;
  }>,
  home: string,
) {
  const synced: string[] = [];
  const installing: string[] = [];
  const skipped: string[] = [];
  const issues: string[] = [];
  let missing = false;
  for (const { machine, result } of attempts) {
    if (result?.noSignIn) {
      missing = true;
      continue;
    }
    const item = result?.delivery;
    if (item) {
      const message = `${machine} · ${deliveryExplanation(gt, item)}`;
      if (deliveryNeedsAction(item)) issues.push(message);
      else if (deliveryInstalling(item)) installing.push(message);
      else if (item.outcome === "declined") skipped.push(message);
      else synced.push(machine);
    } else if (result?.outcome === "completed") {
      synced.push(machine);
    } else if (result === null) {
      skipped.push(`${machine} · ${gt`Not answering right now.`}`);
    } else {
      issues.push(`${machine} · ${gt`no confirmation. Retry`}`);
    }
  }
  if (missing && !synced.length && !installing.length) {
    return {
      type: "info" as const,
      title: gt`Account sharing saved`,
      description: gt`Sign in on ${{ machine: home }} before syncing this account.`,
    };
  }
  if (issues.length > 0) {
    return {
      type: "error" as const,
      title: gt`Some machines didn’t confirm the sign-in`,
      description: issues.join(" · "),
    };
  }
  if (installing.length > 0 || !synced.length) {
    return {
      type: "info" as const,
      title: gt`Account sharing saved`,
      description: (installing.length ? installing : skipped).join(" · "),
    };
  }
  return { type: "success" as const, title: gt`Sign-in synced`, description: synced.join(", ") };
}
