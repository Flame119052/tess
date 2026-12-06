import * as Schema from "effect/Schema";
import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import { IdentityVerificationAttestation } from "./identity.ts";
import {
  TessCallerDeviceExecutionRequest,
  TessCallerDeviceExecutionResult,
  TessCallerDeviceOperation,
  TessCallingDeviceCapabilities,
} from "./tessRuntime.ts";

/**
 * Caller-device bridge: a Tess host without sensors (a VPS, a headless box) borrows the devices
 * of the computer calling it. The caller's own T3 server decides every use; the host only routes.
 */
export const TESS_CALLER_DEVICES_PATH = "/api/tess/caller-devices";
export const TESS_CALLER_DEVICES_GRANT_PATH = "/api/tess/caller-devices/grant";
export const TESS_CALLER_DEVICES_REVOKE_PATH = "/api/tess/caller-devices/revoke";
export const TESS_CALLER_DEVICES_STOP_PATH = "/api/tess/caller-devices/stop";
export const TESS_CALLER_DEVICES_EVENTS_PATH = "/api/tess/caller-devices/events";
/** Host → caller over the authenticated peer link. */
export const TESS_CALLER_DEVICES_PEER_EXECUTE_PATH = "/api/tess/caller-devices/peer/execute";

/** Phones (ios, android) and browsers only ever call Tess; they never host her. */
export const TessCallerPlatform = Schema.Literals([
  "macos",
  "windows",
  "linux",
  "ios",
  "android",
  "web",
]);
export type TessCallerPlatform = typeof TessCallerPlatform.Type;

export const TessCallerDeviceRefusal = Schema.Literals([
  /** The host is not a linked, paired machine whose device key this caller pinned. */
  "not_linked",
  /** The host's signature over the request did not verify against its pinned key. */
  "signature_invalid",
  /** The request is older than the freshness window, or its id was already used. */
  "stale_request",
  /** The owner has not allowed this host to use this device, or revoked it. */
  "not_granted",
  "confirmation_required",
  "quarantined",
  /** This machine does not have the device. */
  "capability_missing",
  /** The tool is not one a host may run on the caller for this device. */
  "tool_not_allowed",
  "unsupported_operation",
  /** The owner pressed stop while the device was in use. */
  "stopped",
  "timeout",
  "execution_failed",
  "invalid_request",
  /** Host side: no caller environment was advertised for this turn. */
  "caller_missing",
  /** Host side: the caller's server could not be reached over its peer link. */
  "caller_unreachable",
]);
export type TessCallerDeviceRefusal = typeof TessCallerDeviceRefusal.Type;

export class TessCallerDeviceError extends Schema.TaggedError<
  TessCallerDeviceError,
  { readonly brand: unique symbol }
>()("TessCallerDeviceError", {
  refusal: TessCallerDeviceRefusal,
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

export const TessCallerDeviceGrant = Schema.Struct({
  hostEnvironmentId: TrimmedNonEmptyString.check(Schema.isMaxLength(160)),
  hostLabel: Schema.String.check(Schema.isMaxLength(160)),
  operations: Schema.Array(TessCallerDeviceOperation),
  grantedAt: Schema.String,
  updatedAt: Schema.String,
});
export type TessCallerDeviceGrant = typeof TessCallerDeviceGrant.Type;

export const TessCallerDeviceGrantRequest = Schema.Struct({
  hostEnvironmentId: TrimmedNonEmptyString.check(Schema.isMaxLength(160)),
  operations: Schema.Array(TessCallerDeviceOperation).check(Schema.isMinLength(1)),
});
export type TessCallerDeviceGrantRequest = typeof TessCallerDeviceGrantRequest.Type;

/** The reverse of a grant. Without `operations` every device is revoked for that host. */
export const TessCallerDeviceRevokeRequest = Schema.Struct({
  hostEnvironmentId: TrimmedNonEmptyString.check(Schema.isMaxLength(160)),
  operations: Schema.optionalKey(Schema.Array(TessCallerDeviceOperation)),
});
export type TessCallerDeviceRevokeRequest = typeof TessCallerDeviceRevokeRequest.Type;

export const TessCallerDeviceStopRequest = Schema.Struct({
  useId: TrimmedNonEmptyString.check(Schema.isMaxLength(160)),
});
export type TessCallerDeviceStopRequest = typeof TessCallerDeviceStopRequest.Type;

/** A device a host is using right now. The UI shows each as "Tess is using this Mac's …". */
export const TessCallerDeviceUse = Schema.Struct({
  useId: TrimmedNonEmptyString,
  hostEnvironmentId: Schema.String,
  hostLabel: Schema.String,
  operation: TessCallerDeviceOperation,
  /** What ran: a tool name or a fixed verb. Never content the device saw or said. */
  summary: Schema.String.check(Schema.isMaxLength(200)),
  startedAt: Schema.String,
});
export type TessCallerDeviceUse = typeof TessCallerDeviceUse.Type;

export const TessCallerDeviceOutcome = Schema.Literals([
  "completed",
  "failed",
  "refused",
  "stopped",
]);
export type TessCallerDeviceOutcome = typeof TessCallerDeviceOutcome.Type;

/** Metadata only, so the session erase protocol never has caller-side content to chase. */
export const TessCallerDeviceAuditEntry = Schema.Struct({
  useId: TrimmedNonEmptyString,
  hostEnvironmentId: Schema.String,
  hostLabel: Schema.String,
  sessionId: Schema.String,
  operation: TessCallerDeviceOperation,
  summary: Schema.String.check(Schema.isMaxLength(200)),
  outcome: TessCallerDeviceOutcome,
  refusal: Schema.optionalKey(TessCallerDeviceRefusal),
  startedAt: Schema.String,
  finishedAt: Schema.String,
});
export type TessCallerDeviceAuditEntry = typeof TessCallerDeviceAuditEntry.Type;

export const TessCallerDeviceState = Schema.Struct({
  /** What this machine can lend, as a caller advertises it with each Tess turn. */
  localDevice: TessCallingDeviceCapabilities,
  grants: Schema.Array(TessCallerDeviceGrant),
  activeUses: Schema.Array(TessCallerDeviceUse),
  recentAudit: Schema.Array(TessCallerDeviceAuditEntry),
});
export type TessCallerDeviceState = typeof TessCallerDeviceState.Type;

export const TessCallerDeviceEvent = Schema.Struct({
  type: Schema.Literal("state"),
  reason: Schema.Literals([
    "snapshot",
    "granted",
    "revoked",
    "use_started",
    "use_finished",
    "use_stopped",
  ]),
  useId: Schema.optionalKey(Schema.String),
  state: TessCallerDeviceState,
});
export type TessCallerDeviceEvent = typeof TessCallerDeviceEvent.Type;

/** The host's ES256 signature over a request, by the device key the caller pinned at pairing. */
export const TessCallerDeviceHostSignature = Schema.Struct({
  deviceId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  publicKey: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
  signature: TrimmedNonEmptyString.check(Schema.isMaxLength(512)),
});
export type TessCallerDeviceHostSignature = typeof TessCallerDeviceHostSignature.Type;

export const TessCallerDeviceRemoteRequest = Schema.Struct({
  ...TessCallerDeviceExecutionRequest.fields,
  hostEnvironmentId: TrimmedNonEmptyString.check(Schema.isMaxLength(160)),
  hostLabel: Schema.String.check(Schema.isMaxLength(160)),
  targetEnvironmentId: TrimmedNonEmptyString.check(Schema.isMaxLength(160)),
  hostSignature: TessCallerDeviceHostSignature,
  authorizationOnly: Schema.optionalKey(Schema.Boolean),
  confirmedAction: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
  quarantined: Schema.optionalKey(Schema.Boolean),
  ownerProof: Schema.optionalKey(IdentityVerificationAttestation),
});
export type TessCallerDeviceRemoteRequest = typeof TessCallerDeviceRemoteRequest.Type;

export const TessCallerDeviceRemoteResult = Schema.Struct({
  ...TessCallerDeviceExecutionResult.fields,
  refusal: Schema.optionalKey(TessCallerDeviceRefusal),
  useId: Schema.optionalKey(Schema.String),
  /** The tool ran on the caller and reported its own error, as `isError` on the host would. */
  toolError: Schema.optionalKey(Schema.Boolean),
});
export type TessCallerDeviceRemoteResult = typeof TessCallerDeviceRemoteResult.Type;

/** Canonical bytes the host signs and the caller verifies; field order is part of the contract. */
export const tessCallerDeviceSigningPayload = (
  request: Omit<TessCallerDeviceRemoteRequest, "hostSignature">,
): string =>
  JSON.stringify([
    "tess-caller-device",
    "v2",
    request.hostEnvironmentId,
    request.targetEnvironmentId,
    request.hostLabel,
    request.executionId,
    request.sessionId,
    request.operation,
    request.action,
    request.inputJson,
    request.timeoutMs,
    request.createdAt,
    ...(request.authorizationOnly === undefined &&
    request.confirmedAction === undefined &&
    request.quarantined === undefined &&
    request.ownerProof === undefined
      ? []
      : [
          request.authorizationOnly ?? false,
          request.confirmedAction ?? null,
          request.quarantined ?? false,
          request.ownerProof === undefined
            ? null
            : [request.ownerProof.attestationId, request.ownerProof.signature],
        ]),
  ]);
