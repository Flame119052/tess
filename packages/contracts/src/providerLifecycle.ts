import * as Schema from "effect/Schema";

import { EnvironmentId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";

/** One instance whose sign-out would end the same stored login. */
export const ProviderLifecycleSharedLogin = Schema.Struct({
  instanceId: ProviderInstanceId,
  driver: ProviderDriverKind,
  displayName: TrimmedNonEmptyString,
});
export type ProviderLifecycleSharedLogin = typeof ProviderLifecycleSharedLogin.Type;

/** One instance whose uninstall would remove a CLI or binary another instance still runs. */
export const ProviderLifecycleSharedRuntime = Schema.Struct({
  instanceId: ProviderInstanceId,
  driver: ProviderDriverKind,
  displayName: TrimmedNonEmptyString,
});
export type ProviderLifecycleSharedRuntime = typeof ProviderLifecycleSharedRuntime.Type;

export const ProviderLifecycleLinkedMachine = Schema.Struct({
  environmentId: EnvironmentId,
  label: TrimmedNonEmptyString,
});
export type ProviderLifecycleLinkedMachine = typeof ProviderLifecycleLinkedMachine.Type;

export const ProviderLifecycleDescribeInput = Schema.Struct({
  instanceId: ProviderInstanceId,
});
export type ProviderLifecycleDescribeInput = typeof ProviderLifecycleDescribeInput.Type;

export const ProviderLifecycleDescribeResult = Schema.Struct({
  instanceId: ProviderInstanceId,
  driver: ProviderDriverKind,
  displayName: TrimmedNonEmptyString,
  /** True when this machine holds a sign-in or API key the driver can end. */
  signedIn: Schema.Boolean,
  /** True when Tess can remove a CLI or per-instance data it owns here. */
  canUninstall: Schema.Boolean,
  /** Other instances on this machine that share this login, so signing out signs them out too. */
  sharedLogin: Schema.Array(ProviderLifecycleSharedLogin),
  /**
   * Other instances whose CLI or managed binary this one's uninstall would remove, including
   * disabled ones that still point at it. Removing it here would break them, so uninstalling
   * stays off while this is non-empty.
   */
  sharedRuntime: Schema.Array(ProviderLifecycleSharedRuntime),
  /** "not-supported" until the credential sync helper carries removals between machines. */
  linkedRemoval: Schema.Literals(["supported", "not-supported"]),
  /** Machines that would receive the removal; empty while linked removal is not supported. */
  linkedMachines: Schema.Array(ProviderLifecycleLinkedMachine),
});
export type ProviderLifecycleDescribeResult = typeof ProviderLifecycleDescribeResult.Type;

export const ProviderLifecycleRemoveInput = Schema.Struct({
  instanceId: ProviderInstanceId,
  /** End this machine's saved sign-in as part of the removal. */
  signOut: Schema.optionalKey(Schema.Boolean),
  /** Remove the CLI and Tess-owned local data for this instance. */
  uninstall: Schema.optionalKey(Schema.Boolean),
  /** Linked machines that should apply the same removal. Unsupported for now. */
  linkedMachineEnvironmentIds: Schema.optionalKey(Schema.Array(EnvironmentId)),
});
export type ProviderLifecycleRemoveInput = typeof ProviderLifecycleRemoveInput.Type;

export const ProviderLifecycleStep = Schema.Literals([
  "sign-out",
  "uninstall-install",
  "remove-settings",
  "remove-managed-binary",
  "delete-local-data",
]);
export type ProviderLifecycleStep = typeof ProviderLifecycleStep.Type;

/** What actually happened for one step, so a partial removal is visible instead of silent. */
export const ProviderLifecycleStepResult = Schema.Struct({
  step: ProviderLifecycleStep,
  outcome: Schema.Literals(["done", "failed", "skipped"]),
  detail: Schema.optionalKey(Schema.String),
});
export type ProviderLifecycleStepResult = typeof ProviderLifecycleStepResult.Type;

export const ProviderLifecycleLocalResult = Schema.Struct({
  removedFromSettings: Schema.Boolean,
  signedOut: Schema.Boolean,
  uninstalled: Schema.Boolean,
  deletedLocalData: Schema.Boolean,
  /** Every planned step and how it ended. */
  steps: Schema.Array(ProviderLifecycleStepResult),
});
export type ProviderLifecycleLocalResult = typeof ProviderLifecycleLocalResult.Type;

export const ProviderLifecycleLinkedResult = Schema.Struct({
  environmentId: EnvironmentId,
  label: TrimmedNonEmptyString,
  outcome: Schema.Literals(["removed", "not-supported", "failed"]),
  detail: Schema.optionalKey(Schema.String),
});
export type ProviderLifecycleLinkedResult = typeof ProviderLifecycleLinkedResult.Type;

export const ProviderLifecycleRemoveResult = Schema.Struct({
  instanceId: ProviderInstanceId,
  local: ProviderLifecycleLocalResult,
  linkedMachines: Schema.Array(ProviderLifecycleLinkedResult),
});
export type ProviderLifecycleRemoveResult = typeof ProviderLifecycleRemoveResult.Type;
