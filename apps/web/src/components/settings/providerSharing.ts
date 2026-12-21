import type { ProviderCredentialSyncStatusItem } from "@t3tools/contracts";

export type ProviderReadinessState =
  | "ready"
  | "signedOut"
  | "notInstalled"
  | "error"
  | "warning"
  | "disabled"
  | "checking";

export type ProviderSharingState =
  | "disabled"
  | "checking"
  | "localOnly"
  | "signInHere"
  | "missingCli"
  | "needsSignIn"
  | "error"
  | "readyToShare";

export interface ProviderSharingInfo {
  readonly state: ProviderSharingState;
  /** Why this provider needs a local sign-in or cannot be copied. */
  readonly reason: string | undefined;
  /** The machine this sign-in last arrived from, when it was copied. */
  readonly syncedFrom: string | undefined;
  readonly syncedAt: string | undefined;
}

const EMPTY_SHARING: Omit<ProviderSharingInfo, "state"> = {
  reason: undefined,
  syncedFrom: undefined,
  syncedAt: undefined,
};

export type ProviderSyncCopy =
  | { readonly kind: "signInHere"; readonly reason: string | undefined }
  | { readonly kind: "localOnly" }
  | { readonly kind: "noFullAccess" }
  | { readonly kind: "syncedFrom"; readonly sourceLabel: string }
  | { readonly kind: "default" };

/**
 * What the sync switch on one provider card explains right now: why it cannot be copied, that
 * it stays local, where it came from, or the default sharing promise.
 */
export function resolveProviderSyncCopy(input: {
  readonly driver?: string;
  readonly syncToLinkedMachines: boolean | undefined;
  readonly syncStatus: ProviderCredentialSyncStatusItem | undefined;
}): ProviderSyncCopy {
  const { syncStatus, syncToLinkedMachines } = input;
  if (
    input.driver === "nexus" ||
    input.driver === "minimaxCode" ||
    syncStatus?.support === "sign-in-here"
  ) {
    return { kind: "signInHere", reason: syncStatus?.signInReason };
  }
  if (syncToLinkedMachines === false || syncStatus?.syncEnabled === false) {
    return { kind: "localOnly" };
  }
  if (syncStatus !== undefined && syncStatus.fullAccessMachines === 0) {
    return { kind: "noFullAccess" };
  }
  if (syncStatus?.sourceLabel) {
    return { kind: "syncedFrom", sourceLabel: syncStatus.sourceLabel };
  }
  return { kind: "default" };
}

/**
 * One plain-English sharing story per provider account: whether it is ready to send elsewhere,
 * why it cannot be copied, or whether the user needs to sign in or install it first.
 */
export function resolveProviderSharing(input: {
  readonly state: ProviderReadinessState;
  readonly syncToLinkedMachines: boolean | undefined;
  readonly syncStatus: ProviderCredentialSyncStatusItem | undefined;
}): ProviderSharingInfo {
  const { state, syncStatus, syncToLinkedMachines } = input;
  if (state === "disabled") return { ...EMPTY_SHARING, state: "disabled" };
  if (state === "checking") return { ...EMPTY_SHARING, state: "checking" };
  if (state === "notInstalled") return { ...EMPTY_SHARING, state: "missingCli" };
  if (state === "error") return { ...EMPTY_SHARING, state: "error" };
  if (syncStatus?.support === "sign-in-here") {
    return { ...EMPTY_SHARING, state: "signInHere", reason: syncStatus.signInReason };
  }
  if (state === "signedOut") return { ...EMPTY_SHARING, state: "needsSignIn" };
  const localOnly =
    syncStatus !== undefined ? !syncStatus.syncEnabled : syncToLinkedMachines === false;
  if (localOnly) return { ...EMPTY_SHARING, state: "localOnly" };
  return {
    state: "readyToShare",
    reason: undefined,
    syncedFrom: syncStatus?.sourceLabel,
    syncedAt: syncStatus?.syncedAt,
  };
}
