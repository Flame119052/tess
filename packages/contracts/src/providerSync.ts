import * as Schema from "effect/Schema";

import { EnvironmentId, NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderDriverKind, ProviderInstanceId, ProviderUsageAccess } from "./providerInstance.ts";
import { TessEntitySecretHandoffPublicKey } from "./tessEntity.ts";

/**
 * A linked full-access machine receives a provider's login credentials over
 * these routes, encrypted to an ephemeral key it prepared. The plaintext is
 * never replicated as entity state, returned by an RPC, or written to a log.
 */
export const PROVIDER_SYNC_PEER_PREPARE_PATH = "/api/links/provider-sync/prepare";
export const PROVIDER_SYNC_PEER_APPLY_PATH = "/api/links/provider-sync/apply";
export const PROVIDER_SYNC_PEER_REQUEST_PATH = "/api/links/provider-sync/request";
/** Exact-instance pull: a peer without this route never receives the request, so it cannot answer a driver-wide pull by ignoring an identity field. */
export const PROVIDER_SYNC_PEER_REQUEST_INSTANCE_PATH = "/api/links/provider-sync/request-instance";
/** What a machine offers when its main home gathers: which sign-ins it holds, never the sign-ins. */
export const PROVIDER_SYNC_PEER_GATHER_PATH = "/api/links/provider-sync/gather";

export const ProviderSyncPrepareResponse = Schema.Struct({
  handoffId: TrimmedNonEmptyString.check(Schema.isMaxLength(160)),
  publicKey: TessEntitySecretHandoffPublicKey,
  /** Gated on the receiver's current policy for the authenticated sending machine. */
  acceptsSignIns: Schema.optionalKey(Schema.Boolean),
  declineReason: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
  /** Present only on receivers that match, write and remove credentials by exact provider instance. */
  exactInstanceIdentity: Schema.optionalKey(Schema.Boolean),
  /** The receiver's own home list names the sender; absent on receivers that cannot say. */
  listsSender: Schema.optionalKey(Schema.Boolean),
  /** The worker explicitly chose this sender alone, even if it is a backup for other workers. */
  pinnedSender: Schema.optionalKey(Schema.Boolean),
  /**
   * The sender is one of the receiver's backup homes: the homes ranked above it, which must all be
   * out of reach from the sender before it offers a sign-in. Absent for a main home or any other.
   */
  failoverAbove: Schema.optionalKey(Schema.Array(EnvironmentId).check(Schema.isMaxLength(8))),
  /** A backup's copy stands in for the sender's here: send every sign-in again on the next pass. */
  reclaim: Schema.optionalKey(Schema.Boolean),
});
export type ProviderSyncPrepareResponse = typeof ProviderSyncPrepareResponse.Type;

/** What the sender is about to push, so a receiver that expects a gather can answer per instance. */
export const ProviderSyncPrepareRequest = Schema.Struct({
  instances: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        instanceId: ProviderInstanceId,
        driver: ProviderDriverKind,
      }),
    ),
  ),
});
export type ProviderSyncPrepareRequest = typeof ProviderSyncPrepareRequest.Type;

export const ProviderSyncEnvelope = Schema.Struct({
  handoffId: TrimmedNonEmptyString.check(Schema.isMaxLength(160)),
  ephemeralPublicKey: TessEntitySecretHandoffPublicKey,
  nonceBase64: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  ciphertextBase64: TrimmedNonEmptyString.check(Schema.isMaxLength(4_000_000)),
  tagBase64: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
});
export type ProviderSyncEnvelope = typeof ProviderSyncEnvelope.Type;

export const ProviderSyncCredentialFile = Schema.Struct({
  /** Credential file relative to the OS user's home directory, posix separators. */
  relativePath: TrimmedNonEmptyString.check(Schema.isMaxLength(512)),
  bytesBase64: Schema.String.check(Schema.isMaxLength(1_000_000)),
  /** Source file modification time; the newest credential wins across machines. */
  updatedAtMs: NonNegativeInt,
});
export type ProviderSyncCredentialFile = typeof ProviderSyncCredentialFile.Type;

export const ProviderSyncKeychainEntry = Schema.Struct({
  service: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
  account: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
  valueBase64: Schema.String.check(Schema.isMaxLength(1_000_000)),
  updatedAtMs: NonNegativeInt,
});
export type ProviderSyncKeychainEntry = typeof ProviderSyncKeychainEntry.Type;

/** The instance as it should appear on the receiving machine when it has none yet. */
export const ProviderSyncInstance = Schema.Struct({
  instanceId: ProviderInstanceId,
  driver: ProviderDriverKind,
  displayName: Schema.optionalKey(TrimmedNonEmptyString),
  accentColor: Schema.optionalKey(TrimmedNonEmptyString),
  enabled: Schema.optionalKey(Schema.Boolean),
  syncToLinkedMachines: Schema.optionalKey(Schema.Boolean),
  usageAccess: Schema.optionalKey(ProviderUsageAccess),
  /** A new MiniMax profile uses subscription billing. API billing requires a local choice. */
  miniMaxRegion: Schema.optionalKey(Schema.Literals(["existing", "global", "cn"])),
  /** Registry agent identity for ACP registry instances; absent for first-party drivers. */
  agentId: Schema.optionalKey(TrimmedNonEmptyString),
  /**
   * The instance's secret config fields, each holding only the stored-secret
   * marker, so the receiver's settings point at the API keys it stores.
   */
  secretConfig: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  /**
   * Sensitive environment variables whose stored value travels as a settings secret, so the
   * receiver's instance reads the token it stores. Older receivers drop this and refuse the slot.
   */
  secretEnvironment: Schema.optionalKey(
    Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(128))).check(
      Schema.isMaxLength(16),
    ),
  ),
});
export type ProviderSyncInstance = typeof ProviderSyncInstance.Type;

export const ProviderSyncDriverCredentials = Schema.Struct({
  driver: ProviderDriverKind,
  instance: Schema.optionalKey(ProviderSyncInstance),
  files: Schema.Array(ProviderSyncCredentialFile),
  keychain: Schema.Array(ProviderSyncKeychainEntry),
  /** A one-way digest of the signed-in account, never the account itself; absent when unknown. */
  accountKey: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u))),
});
export type ProviderSyncDriverCredentials = typeof ProviderSyncDriverCredentials.Type;

export const ProviderSyncPayload = Schema.Struct({
  action: Schema.Literals(["sync", "remove"]),
  /** Present only when the sender applied exact-instance ownership safety to credential material. */
  exactInstanceIdentity: Schema.optionalKey(Schema.Boolean),
  sourceEnvironmentId: EnvironmentId,
  sourceLabel: Schema.String.check(Schema.isMaxLength(256)),
  providers: Schema.Array(ProviderSyncDriverCredentials),
  /** A backup home's own check, just before sending, that every home ranked above it is unreachable. */
  failover: Schema.optionalKey(
    Schema.Struct({
      unreachable: Schema.Array(EnvironmentId).check(Schema.isMaxLength(8)),
      checkedAtMs: NonNegativeInt,
    }),
  ),
});
export type ProviderSyncPayload = typeof ProviderSyncPayload.Type;

export const ProviderSyncDriverResult = Schema.Struct({
  driver: ProviderDriverKind,
  /** The instance this result answers for; absent from receivers before exact-instance results. */
  instanceId: Schema.optionalKey(ProviderInstanceId),
  status: Schema.Literals([
    "synced",
    "sign-in-here",
    "opted-out",
    "install-failed",
    "removed",
    "error",
  ]),
  /** True when the CLI was missing on this machine and an install was attempted. */
  installAttempted: Schema.Boolean,
  installed: Schema.Boolean,
  appliedFiles: Schema.Array(Schema.String),
  skippedNewerLocalFiles: Schema.Array(Schema.String),
  /** Includes scoped sign-ins which have no file name to report. */
  keptNewerLocal: Schema.optionalKey(Schema.Boolean),
  removedFiles: Schema.Array(Schema.String),
  /** Why a result is not "synced"; a `ProviderSyncReason`, but any string decodes so newer reasons never fail an older sender. */
  reason: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
});
export type ProviderSyncDriverResult = typeof ProviderSyncDriverResult.Type;

/** Why one provider's sign-in did not land on one machine. Never carries account or secret detail. */
const PROVIDER_SYNC_REASONS = [
  // The receiving machine's own choices.
  "not-a-home",
  "sign-ins-off",
  "other-home",
  "removed-here",
  "turned-off-here",
  "sync-off-here",
  "kept-newer-local",
  // The sign-in cannot be tied to one account or location there.
  "shared-sign-in",
  "custom-sign-in",
  "vault-reference",
  "instance-mismatch",
  // Setup on the receiving machine.
  "sign-in-here",
  "installing",
  "install-failed",
  "setup-failed",
  "changed-during-setup",
  "write-failed",
  "keychain-failed",
  // A different account held the sign-in here and the source's account replaced it.
  "account-replaced",
  // The main home took this sign-in from a linked machine on an explicit sync.
  "gathered-from",
  // The sender's side.
  "needs-update",
  "declined-earlier",
  "outside-fleet",
  "unreachable",
  "source-signed-out",
  // Primary and backup homes.
  "primary-active",
  "backup-changed",
  "primary-unknown",
  "other-account",
] as const;
export type ProviderSyncReason = (typeof PROVIDER_SYNC_REASONS)[number];
export const isProviderSyncReason = (value: unknown): value is ProviderSyncReason =>
  typeof value === "string" && (PROVIDER_SYNC_REASONS as ReadonlyArray<string>).includes(value);

/** One provider's outcome from a sync to one machine, for the receipt Settings shows. */
export const ProviderSyncDeliveryItem = Schema.Struct({
  instanceId: ProviderInstanceId,
  driver: ProviderDriverKind,
  outcome: Schema.Literals(["synced", "declined", "pending"]),
  reason: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
});
export type ProviderSyncDeliveryItem = typeof ProviderSyncDeliveryItem.Type;

/**
 * The last outcome of one provider on one linked machine, kept by the source so
 * Settings can show every machine at once after a sync or a restart. Never
 * carries account or secret detail.
 */
export const ProviderSyncMachineResult = Schema.Struct({
  environmentId: EnvironmentId,
  label: TrimmedNonEmptyString,
  instanceId: ProviderInstanceId,
  driver: ProviderDriverKind,
  /** `skipped` means the machine's own choice kept the sign-in away, not a failure. */
  outcome: Schema.Literals(["synced", "installing", "failed", "skipped"]),
  /** A `ProviderSyncReason`; any string decodes so newer reasons never fail an older reader. */
  reason: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
  updatedAt: TrimmedNonEmptyString,
});
export type ProviderSyncMachineResult = typeof ProviderSyncMachineResult.Type;

export const ProviderSyncMachineResults = Schema.Array(ProviderSyncMachineResult);
export type ProviderSyncMachineResults = typeof ProviderSyncMachineResults.Type;

/**
 * The last outcome of one provider removal on one linked machine. `pending` means the
 * machine was not reached; the source keeps the removal and sends it again next sync.
 */
export const ProviderRemovalMachineResult = Schema.Struct({
  environmentId: EnvironmentId,
  label: TrimmedNonEmptyString,
  instanceId: ProviderInstanceId,
  driver: ProviderDriverKind,
  outcome: Schema.Literals(["removed", "pending"]),
  reason: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
  updatedAt: TrimmedNonEmptyString,
});
export type ProviderRemovalMachineResult = typeof ProviderRemovalMachineResult.Type;

export const ProviderRemovalMachineResults = Schema.Array(ProviderRemovalMachineResult);
export type ProviderRemovalMachineResults = typeof ProviderRemovalMachineResults.Type;

/** One provider's copied sign-in, taken back from every linked machine. */
export const ProviderRemovalRequest = Schema.Struct({ instanceId: ProviderInstanceId });
export type ProviderRemovalRequest = typeof ProviderRemovalRequest.Type;

export const ProviderSyncApplyResponse = Schema.Struct({
  results: Schema.Array(ProviderSyncDriverResult),
});
export type ProviderSyncApplyResponse = typeof ProviderSyncApplyResponse.Type;

/** One account's pull: the instance and the driver it must belong to, checked together on the answering machine. */
export const ProviderSyncInstancePullRequest = Schema.Struct({
  instanceId: ProviderInstanceId,
  driver: ProviderDriverKind,
});
export type ProviderSyncInstancePullRequest = typeof ProviderSyncInstancePullRequest.Type;

/**
 * One signed-in provider a linked machine offers to the main home that asked. It names the
 * account only by its digest; the sign-in itself travels on the ordinary encrypted push.
 */
export const ProviderSyncGatherEntry = Schema.Struct({
  instanceId: ProviderInstanceId,
  driver: ProviderDriverKind,
  /** A one-way digest of the signed-in account; absent when the machine cannot say. */
  accountKey: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u))),
  /** Newest credential timestamp here, so a tie among sources favours the newest sign-in. */
  signedInAtMs: NonNegativeInt,
});
export type ProviderSyncGatherEntry = typeof ProviderSyncGatherEntry.Type;

/** What one machine offers a gathering main home; empty when it holds nothing it may share. */
export const ProviderSyncGatherInventory = Schema.Struct({
  instances: Schema.Array(ProviderSyncGatherEntry),
});
export type ProviderSyncGatherInventory = typeof ProviderSyncGatherInventory.Type;

/** One machine's part in a gather: what arrived from it, what was kept here, what conflicted. */
export const ProviderSyncGatherResult = Schema.Struct({
  environmentId: EnvironmentId,
  label: TrimmedNonEmptyString,
  instanceId: Schema.optionalKey(ProviderInstanceId),
  driver: Schema.optionalKey(ProviderDriverKind),
  outcome: Schema.Literals(["gathered", "kept-local", "conflict", "unreachable", "skipped"]),
  reason: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
});
export type ProviderSyncGatherResult = typeof ProviderSyncGatherResult.Type;

/** One exact sign-in this machine may send to one linked machine, and nowhere else. */
export const ProviderSyncInstancePushRequest = Schema.Struct({
  targetEnvironmentId: EnvironmentId,
  instanceId: ProviderInstanceId,
  driver: ProviderDriverKind,
});
export type ProviderSyncInstancePushRequest = typeof ProviderSyncInstancePushRequest.Type;

export const ProviderSyncInstancePushOutcome = Schema.Literals([
  "completed",
  "denied",
  "unavailable",
]);
export type ProviderSyncInstancePushOutcome = typeof ProviderSyncInstancePushOutcome.Type;

/**
 * `denied` means local identity, roster, access, expiry, or consent checks stopped the push;
 * `unavailable` means this machine had no deliverable sign-in or delivery could not be verified.
 */
export const ProviderSyncInstancePushResult = Schema.Struct({
  outcome: ProviderSyncInstancePushOutcome,
  noSignIn: Schema.optional(Schema.Boolean),
  delivery: Schema.optionalKey(ProviderSyncDeliveryItem),
});
export type ProviderSyncInstancePushResult = typeof ProviderSyncInstancePushResult.Type;

export const ProviderSyncRequestResponse = Schema.Struct({
  accepted: Schema.Boolean,
  /** False means the accepted push did not finish or applied no sign-in; peers before this field omit it. */
  completed: Schema.optionalKey(Schema.Boolean),
});
export type ProviderSyncRequestResponse = typeof ProviderSyncRequestResponse.Type;

/** What Settings shows per provider instance about linked-machine sync. Never carries secret values. */
export const ProviderCredentialSyncStatusItem = Schema.Struct({
  instanceId: ProviderInstanceId,
  driver: ProviderDriverKind,
  syncEnabled: Schema.Boolean,
  support: Schema.Literals(["synced", "sign-in-here"]),
  /** Why this provider cannot be copied, when support is sign-in-here. */
  signInReason: Schema.optionalKey(Schema.String),
  /** Label of the linked machine these credentials last arrived from, when they did. */
  sourceLabel: Schema.optionalKey(Schema.String),
  /** ISO timestamp of the last credential arrival from another machine. */
  syncedAt: Schema.optionalKey(Schema.String),
  /** How many linked machines hold full access and would receive this provider. */
  fullAccessMachines: NonNegativeInt,
});
export type ProviderCredentialSyncStatusItem = typeof ProviderCredentialSyncStatusItem.Type;

export const ProviderCredentialSyncStatus = Schema.Array(ProviderCredentialSyncStatusItem);
export type ProviderCredentialSyncStatus = typeof ProviderCredentialSyncStatus.Type;
