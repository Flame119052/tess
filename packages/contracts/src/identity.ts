import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { IsoDateTime, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const IdentityVerificationMethod = Schema.Literals(["face", "touchid"]);
export type IdentityVerificationMethod = typeof IdentityVerificationMethod.Type;

export const IdentityVerificationChallenge = Schema.Literals(["none", "blink", "turn_head"]);
export type IdentityVerificationChallenge = typeof IdentityVerificationChallenge.Type;

export const IdentityVerificationFailureReason = Schema.Literals([
  "no_face",
  "mismatch",
  "liveness_failed",
  "camera_denied",
  "not_enrolled",
  "model_missing",
  "cancelled",
  "unsupported_platform",
  "timeout",
  "helper_unavailable",
  "multiple_faces",
  "poor_quality",
  "challenge_failed",
  "replay_detected",
  "rate_limited",
]);
export type IdentityVerificationFailureReason = typeof IdentityVerificationFailureReason.Type;

export const IdentityCameraPermission = Schema.Literals([
  "unknown",
  "not_determined",
  "authorized",
  "denied",
  "restricted",
]);
export type IdentityCameraPermission = typeof IdentityCameraPermission.Type;

export const IdentityVerificationSettings = Schema.Struct({
  similarityThreshold: Schema.Number.check(Schema.isBetween({ minimum: 0.5, maximum: 0.95 })).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(0.68)),
  ),
  touchIdFallbackEnabled: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
});
export type IdentityVerificationSettings = typeof IdentityVerificationSettings.Type;

export const IdentityVerificationStatus = Schema.Struct({
  supported: Schema.Boolean,
  platform: Schema.String,
  helperAvailable: Schema.Boolean,
  enrolled: Schema.Boolean,
  cameraPermission: IdentityCameraPermission,
  cameraAvailable: Schema.Boolean,
  touchIdAvailable: Schema.Boolean,
  modelAvailable: Schema.Boolean,
  settings: IdentityVerificationSettings,
  lockedUntil: Schema.NullOr(IsoDateTime),
});
export type IdentityVerificationStatus = typeof IdentityVerificationStatus.Type;

export const IdentityDeviceKeyStorage = Schema.Literals([
  "secure_enclave",
  "keychain",
  "software_file",
]);
export type IdentityDeviceKeyStorage = typeof IdentityDeviceKeyStorage.Type;

export const IdentityDeviceIdentity = Schema.Struct({
  deviceId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  algorithm: Schema.Literal("ES256"),
  /** ANSI X9.63 uncompressed P-256 public key, base64url encoded. */
  publicKey: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
  keyStorage: IdentityDeviceKeyStorage,
});
export type IdentityDeviceIdentity = typeof IdentityDeviceIdentity.Type;

/** Device-bound operations an enrolled machine said it can perform locally. */
export const IdentityDeviceOperation = Schema.Literals(["face_verify", "biometric_verify"]);
export type IdentityDeviceOperation = typeof IdentityDeviceOperation.Type;

/**
 * A machine whose P-256 device key this environment trusts. Enrollment is how a caller
 * attestation stops being trust-on-first-use: the key arrives over an authenticated peer
 * link during pairing rather than being claimed inside the attestation itself.
 */
export const IdentityEnrolledDevice = Schema.Struct({
  deviceId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  environmentId: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(160))),
  label: Schema.String.check(Schema.isMaxLength(160)),
  algorithm: Schema.Literal("ES256"),
  publicKey: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
  keyStorage: IdentityDeviceKeyStorage,
  enrolledAt: Schema.String,
  source: Schema.Literals(["pairing", "self"]),
  operations: Schema.Array(IdentityDeviceOperation),
});
export type IdentityEnrolledDevice = typeof IdentityEnrolledDevice.Type;

export const IdentityVerificationAttestation = Schema.Struct({
  verified: Schema.Literal(true),
  requestId: TrimmedNonEmptyString,
  attestationId: TrimmedNonEmptyString,
  method: IdentityVerificationMethod,
  action: TrimmedNonEmptyString.check(Schema.isMaxLength(1024)),
  nonce: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  confidence: Schema.Number,
  verifiedAt: IsoDateTime,
  expiresAt: IsoDateTime,
  /** Device identity enrolled during pairing. Optional only for attestations issued before device keys existed. */
  deviceId: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(128))),
  devicePublicKey: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(256))),
  deviceKeyStorage: Schema.optionalKey(IdentityDeviceKeyStorage),
  signature: TrimmedNonEmptyString,
});
export type IdentityVerificationAttestation = typeof IdentityVerificationAttestation.Type;

export const IdentityVerificationFailure = Schema.Struct({
  verified: Schema.Literal(false),
  requestId: TrimmedNonEmptyString,
  reason: IdentityVerificationFailureReason,
});
export type IdentityVerificationFailure = typeof IdentityVerificationFailure.Type;

export const IdentityVerificationResult = Schema.Union([
  IdentityVerificationAttestation,
  IdentityVerificationFailure,
]);
export type IdentityVerificationResult = typeof IdentityVerificationResult.Type;

const IdentityVerificationEventBase = {
  requestId: TrimmedNonEmptyString,
  action: TrimmedNonEmptyString.check(Schema.isMaxLength(1024)),
  displayAction: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(1000))),
  at: IsoDateTime,
};

export const IdentityVerificationEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("looking_for_face"),
    ...IdentityVerificationEventBase,
  }),
  Schema.Struct({
    type: Schema.Literal("blink_now"),
    ...IdentityVerificationEventBase,
  }),
  Schema.Struct({
    type: Schema.Literal("turn_head_now"),
    ...IdentityVerificationEventBase,
  }),
  Schema.Struct({
    type: Schema.Literal("success"),
    method: IdentityVerificationMethod,
    ...IdentityVerificationEventBase,
  }),
  Schema.Struct({
    type: Schema.Literal("failed"),
    reason: IdentityVerificationFailureReason,
    ...IdentityVerificationEventBase,
  }),
  Schema.Struct({
    type: Schema.Literal("locked"),
    lockedUntil: IsoDateTime,
    ...IdentityVerificationEventBase,
  }),
]);
export type IdentityVerificationEvent = typeof IdentityVerificationEvent.Type;

export const IdentityVerificationPendingRequest = Schema.Struct({
  requestId: TrimmedNonEmptyString,
  action: TrimmedNonEmptyString.check(Schema.isMaxLength(1024)),
  reason: TrimmedNonEmptyString.check(Schema.isMaxLength(1_000)),
  challenge: IdentityVerificationChallenge,
  displayAction: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(1000))),
  createdAt: IsoDateTime,
});
export type IdentityVerificationPendingRequest = typeof IdentityVerificationPendingRequest.Type;

export const IdentityVerificationRequestsSnapshot = Schema.Struct({
  type: Schema.Literal("snapshot"),
  requests: Schema.Array(IdentityVerificationPendingRequest),
});
export type IdentityVerificationRequestsSnapshot = typeof IdentityVerificationRequestsSnapshot.Type;

export const IdentityStatusInput = Schema.Struct({});
export type IdentityStatusInput = typeof IdentityStatusInput.Type;

export const IdentityEnrollInput = Schema.Struct({
  replace: Schema.optional(Schema.Boolean),
});
export type IdentityEnrollInput = typeof IdentityEnrollInput.Type;

export const IdentityEnrollResult = Schema.Struct({
  status: IdentityVerificationStatus,
  enrolled: Schema.Boolean,
});
export type IdentityEnrollResult = typeof IdentityEnrollResult.Type;

export const IdentityVerifyInput = Schema.Struct({
  requestId: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(160))),
  action: TrimmedNonEmptyString.check(Schema.isMaxLength(1024)),
  reason: TrimmedNonEmptyString.check(Schema.isMaxLength(1_000)),
  displayAction: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(1000))),
  requireFreshMs: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 1_000, maximum: 300_000 })),
  ),
  preferTouchId: Schema.optional(Schema.Boolean),
  allowTouchIdFallback: Schema.optional(Schema.Boolean),
  challenge: Schema.optional(IdentityVerificationChallenge),
});
export type IdentityVerifyInput = typeof IdentityVerifyInput.Type;

export const IdentityResetInput = Schema.Struct({});
export type IdentityResetInput = typeof IdentityResetInput.Type;

export const IdentityResetResult = Schema.Struct({
  status: IdentityVerificationStatus,
  reset: Schema.Boolean,
});
export type IdentityResetResult = typeof IdentityResetResult.Type;

export const IdentityCancelInput = Schema.Struct({
  requestId: TrimmedNonEmptyString,
});
export type IdentityCancelInput = typeof IdentityCancelInput.Type;

export const IdentityCancelResult = Schema.Struct({
  requestId: TrimmedNonEmptyString,
  cancelled: Schema.Boolean,
});
export type IdentityCancelResult = typeof IdentityCancelResult.Type;

export class IdentityVerificationError extends Schema.TaggedError<IdentityVerificationError>()(
  "IdentityVerificationError",
  {
    operation: Schema.Literals([
      "status",
      "enroll",
      "verify",
      "reset",
      "cancel",
      "subscribe",
      "events",
    ]),
    reason: Schema.Literals([
      "unsupported_platform",
      "helper_unavailable",
      "helper_failed",
      "timeout",
      "attestation_expired",
      "not_found",
      "storage_failed",
      "invalid_input",
    ]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Identity verification ${this.operation} failed: ${this.reason}.`;
  }
}
