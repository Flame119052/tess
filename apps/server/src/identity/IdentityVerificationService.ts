// oxlint-disable effecttsgo/global-json-in-effect, effecttsgo/try-catch-in-effect-gen -- device keys are parsed and written as one small durable JSON object.
import {
  IdentityVerificationError,
  IdentityVerificationFailureReason,
  type IdentityCancelInput,
  type IdentityCancelResult,
  type IdentityDeviceIdentity,
  type IdentityDeviceKeyStorage,
  type IdentityDeviceOperation,
  type IdentityEnrolledDevice,
  type IdentityEnrollInput,
  type IdentityEnrollResult,
  type IdentityResetResult,
  type IdentityVerificationAttestation,
  type IdentityVerificationEvent,
  type IdentityVerificationPendingRequest,
  type IdentityVerificationRequestsSnapshot,
  type IdentityVerificationResult,
  type IdentityVerificationStatus,
  type IdentityVerifyInput,
  type ServerSettings as ServerSettingsShape,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import type * as Scope from "effect/Scope";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- attestations need synchronous ECDSA signing, timing-safe compare, and nonces.
import * as NodeCrypto from "node:crypto";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import { WarmIdentityHelperProcess } from "./WarmIdentityHelperProcess.ts";

const HELPER_NAME = "t3-identity";
const DEFAULT_ATTESTATION_TTL_MS = 60_000;
const MAX_ATTESTATION_TTL_MS = 300_000;
const HELPER_TIMEOUT_MS = 30_000;
const FACE_FAILURE_LIMIT = 5;
const FACE_FAILURE_WINDOW_MS = 2 * 60_000;
const FACE_LOCKOUT_MS = 2 * 60_000;
/** Outcomes that say nothing about who is at the camera, so they never count toward the lockout. */
const NEUTRAL_FAILURES: ReadonlySet<IdentityVerificationFailureReason> =
  new Set<IdentityVerificationFailureReason>([
    "cancelled",
    "not_enrolled",
    "camera_denied",
    "model_missing",
    "unsupported_platform",
    "helper_unavailable",
    "rate_limited",
  ]);

type HelperOperation = "status" | "enroll" | "verify" | "reset";

const HelperStatus = Schema.Struct({
  enrolled: Schema.Boolean,
  cameraPermission: Schema.Literals([
    "unknown",
    "not_determined",
    "authorized",
    "denied",
    "restricted",
  ]),
  cameraAvailable: Schema.Boolean,
  touchIdAvailable: Schema.Boolean,
  modelAvailable: Schema.Boolean,
});

const HelperEnvelope = Schema.Struct({
  ok: Schema.Boolean,
  code: Schema.optional(Schema.String),
  enrolled: Schema.optional(Schema.Boolean),
  reset: Schema.optional(Schema.Boolean),
  verified: Schema.optional(Schema.Boolean),
  reason: Schema.optional(IdentityVerificationFailureReason),
  /** Set when a face failure escalated to Touch ID, so the lockout still sees the face attempt. */
  faceReason: Schema.optional(Schema.String),
  method: Schema.optional(Schema.Literals(["face", "touchid"])),
  confidence: Schema.optional(Schema.Number),
  status: Schema.optional(HelperStatus),
});
const decodeHelperObject = Schema.decodeUnknownEffect(HelperEnvelope);
const decodeHelperLine = Schema.decodeUnknownEffect(Schema.fromJsonString(HelperEnvelope));
const encodeHelperInput = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const isoAt = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));

interface PendingVerification {
  readonly snapshot: IdentityVerificationPendingRequest;
  readonly cancel: Deferred.Deferred<void>;
}

interface FaceAttemptLimiter {
  readonly failures: ReadonlyArray<number>;
  readonly lockedUntil: number;
}

const unsupportedStatus = (platform: string, lockedUntil: string | null) =>
  ({
    supported: platform === "darwin",
    platform,
    helperAvailable: false,
    enrolled: false,
    cameraPermission: "unknown",
    cameraAvailable: false,
    touchIdAvailable: false,
    modelAvailable: false,
    lockedUntil,
  }) satisfies Omit<IdentityVerificationStatus, "settings">;

const helperFailure = (
  operation: "status" | "enroll" | "verify" | "reset" | "cancel" | "subscribe",
  reason:
    | "unsupported_platform"
    | "helper_unavailable"
    | "helper_failed"
    | "timeout"
    | "attestation_expired"
    | "not_found"
    | "storage_failed",
  cause?: unknown,
) => new IdentityVerificationError({ operation, reason, cause });

const boundedErrorCause = (cause: unknown) =>
  cause instanceof Error ? cause.message.slice(0, 240) : undefined;

type UnsignedAttestation = Omit<IdentityVerificationAttestation, "signature">;

interface DevicePrivateKeyFile {
  readonly x: string;
  readonly y: string;
  readonly d: string;
  readonly keyStorage: "software_file" | "keychain";
}

const p256PublicKeyX963 = (x: string, y: string) =>
  Buffer.concat([
    Buffer.from([4]),
    Buffer.from(x, "base64url"),
    Buffer.from(y, "base64url"),
  ]).toString("base64url");

const deviceIdForPublicKey = (publicKey: string) =>
  NodeCrypto.createHash("sha256").update(Buffer.from(publicKey, "base64url")).digest("base64url");

const decodeP256PublicKey = (publicKey: string) => {
  const bytes = Buffer.from(publicKey, "base64url");
  if (bytes.length !== 65 || bytes[0] !== 4) return undefined;
  return {
    kty: "EC",
    crv: "P-256",
    x: bytes.subarray(1, 33).toString("base64url"),
    y: bytes.subarray(33, 65).toString("base64url"),
  } as const;
};

const attestationPayload = (attestation: UnsignedAttestation) =>
  JSON.stringify([
    attestation.verified,
    attestation.attestationId,
    attestation.requestId,
    attestation.action,
    attestation.nonce,
    attestation.method,
    attestation.confidence,
    attestation.verifiedAt,
    attestation.expiresAt,
    attestation.deviceId ?? null,
    attestation.devicePublicKey ?? null,
    attestation.deviceKeyStorage ?? null,
  ]);

const signAttestation = (keyFile: DevicePrivateKeyFile, attestation: UnsignedAttestation) => {
  const key = NodeCrypto.createPrivateKey({
    key: {
      kty: "EC",
      crv: "P-256",
      x: keyFile.x,
      y: keyFile.y,
      d: keyFile.d,
    },
    format: "jwk",
  });
  return NodeCrypto.sign("sha256", Buffer.from(attestationPayload(attestation)), key);
};

export const verifyIdentityAttestationSignature = (
  attestation: IdentityVerificationAttestation,
  trustedPublicKey?: string,
) => {
  if (attestation.devicePublicKey === undefined || attestation.deviceId === undefined) return false;
  if (trustedPublicKey !== undefined && attestation.devicePublicKey !== trustedPublicKey)
    return false;
  if (deviceIdForPublicKey(attestation.devicePublicKey) !== attestation.deviceId) return false;
  const jwk = decodeP256PublicKey(attestation.devicePublicKey);
  if (jwk === undefined) return false;
  const { signature, ...unsigned } = attestation;
  try {
    return NodeCrypto.verify(
      "sha256",
      Buffer.from(attestationPayload(unsigned)),
      NodeCrypto.createPublicKey({ key: jwk, format: "jwk" }),
      Buffer.from(signature, "base64url"),
    );
  } catch {
    return false;
  }
};

/** Checks an ES256 device signature over arbitrary bytes, such as a host's caller-device request. */
export const verifyDevicePayloadSignature = (input: {
  readonly payload: string;
  readonly signature: string;
  readonly deviceId: string;
  readonly publicKey: string;
}) => {
  if (deviceIdForPublicKey(input.publicKey) !== input.deviceId) return false;
  const jwk = decodeP256PublicKey(input.publicKey);
  if (jwk === undefined) return false;
  try {
    return NodeCrypto.verify(
      "sha256",
      Buffer.from(input.payload),
      NodeCrypto.createPublicKey({ key: jwk, format: "jwk" }),
      Buffer.from(input.signature, "base64url"),
    );
  } catch {
    return false;
  }
};

const signaturesEqual = (expected: Buffer, provided: string) => {
  const providedBuffer = Buffer.from(provided, "base64url");
  return (
    providedBuffer.length === expected.length &&
    NodeCrypto.timingSafeEqual(providedBuffer, expected)
  );
};

export interface AttestationExpectation {
  /** The exact action the caller is about to perform. An attestation for any other action is rejected. */
  readonly action: string;
  readonly requireFreshMs?: number;
}

export class IdentityVerificationService extends Context.Service<
  IdentityVerificationService,
  {
    readonly status: Effect.Effect<IdentityVerificationStatus, IdentityVerificationError>;
    readonly enroll: (
      input: IdentityEnrollInput,
    ) => Effect.Effect<IdentityEnrollResult, IdentityVerificationError>;
    readonly verify: (
      input: IdentityVerifyInput,
    ) => Effect.Effect<IdentityVerificationResult, IdentityVerificationError>;
    readonly reset: Effect.Effect<IdentityResetResult, IdentityVerificationError>;
    readonly cancel: (
      input: IdentityCancelInput,
    ) => Effect.Effect<IdentityCancelResult, IdentityVerificationError>;
    readonly subscribe: Effect.Effect<
      Stream.Stream<IdentityVerificationRequestsSnapshot>,
      never,
      Scope.Scope
    >;
    readonly subscribeEvents: Effect.Effect<
      Stream.Stream<IdentityVerificationEvent>,
      never,
      Scope.Scope
    >;
    /**
     * Single use: the first presentation consumes the attestation whatever the outcome, so it can
     * never be replayed for a second action or a second time.
     */
    readonly deviceIdentity: Effect.Effect<IdentityDeviceIdentity>;
    readonly consumeAttestation: (
      attestation: IdentityVerificationAttestation,
      expected: AttestationExpectation,
    ) => Effect.Effect<boolean>;
    /** Machines whose device signing keys this environment trusts. */
    readonly enrolledDevices: Effect.Effect<ReadonlyArray<IdentityEnrolledDevice>>;
    /**
     * Registers a device key learned over an authenticated peer link at pairing (or this
     * machine's own). The device id must be the sha256 of the public key it claims.
     */
    readonly enrollDevice: (
      input: IdentityEnrollDeviceInput,
      options?: { readonly allowKeyReplacement: boolean },
    ) => Effect.Effect<IdentityEnrolledDevice, IdentityVerificationError>;
    readonly removeEnrolledDevice: (deviceId: string) => Effect.Effect<boolean>;
    /** Signs `payload` with this machine's device key, so a paired peer can tell who asked. */
    readonly signDevicePayload: (
      payload: string,
    ) => Effect.Effect<IdentityDevicePayloadSignature, IdentityVerificationError>;
  }
>()("t3/identity/IdentityVerificationService") {}

export interface IdentityDevicePayloadSignature {
  readonly deviceId: string;
  readonly publicKey: string;
  readonly signature: string;
}

export interface IdentityEnrollDeviceInput {
  readonly deviceId: string;
  readonly environmentId?: string | undefined;
  readonly label: string;
  readonly publicKey: string;
  readonly keyStorage: IdentityDeviceKeyStorage;
  readonly source: "pairing" | "self";
  readonly operations: ReadonlyArray<IdentityDeviceOperation>;
}

export const make = Effect.fn("IdentityVerificationService.make")(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;
  const environment = yield* HostProcess.Environment;

  const pendingRef = yield* Ref.make(new Map<string, PendingVerification>());
  const attestationsRef = yield* Ref.make(
    new Map<string, { readonly signature: Buffer; readonly expiresAtMs: number }>(),
  );
  const deviceKeyPath = path.join(config.stateDir, "tess", "identity", "device-key.json");
  const enrolledDevicesPath = path.join(
    config.stateDir,
    "tess",
    "identity",
    "enrolled-devices.json",
  );
  const keychainAccountFor = (keyPath: string) =>
    NodeCrypto.createHash("sha256").update(keyPath).digest("base64url").slice(0, 24);
  const keychainAccount = keychainAccountFor(deviceKeyPath);
  // The state directory moved from ~/.t3 to ~/.tess, which changes the account above. The
  // old account keeps the same key reachable after the move instead of rotating it.
  const legacyDeviceKeyPaths = [
    deviceKeyPath.replace("/.tess/", "/.t3/"),
    deviceKeyPath.replace("/.t3/", "/.tess/"),
  ].filter(
    (candidate, index, all) => candidate !== deviceKeyPath && all.indexOf(candidate) === index,
  );
  /**
   * On macOS the private half of the device key lives in the login Keychain, created and read
   * by `/usr/bin/security` so reads never prompt. Honest limits: this is not Secure Enclave —
   * a process running as the user can ask the keychain for the key — and if the keychain is
   * locked or unavailable signing fails instead of rotating the key.
   */
  const keychainReadSecret = Effect.fn("IdentityVerification.keychainRead")(function* (
    account: string,
  ) {
    if (platform !== "darwin") return undefined;
    const result = yield* processRunner
      .run({
        command: "/usr/bin/security",
        args: ["find-generic-password", "-s", "t3-tess-device-key", "-a", account, "-w"],
        timeout: "3 seconds",
      })
      .pipe(
        Effect.option,
        // A failing `security` means "no keychain", not "the service is dead".
        Effect.catchDefect(() => Effect.succeedNone),
      );
    if (Option.isNone(result) || result.value.code !== 0) return undefined;
    const secret = result.value.stdout.trim();
    return secret.length > 0 ? secret : undefined;
  });
  // Another home's account may hold a different machine's key: only the private half that
  // matches this file's public half is this device's.
  const privateHalfMatches = (d: string, x: string, y: string) => {
    try {
      const ecdh = NodeCrypto.createECDH("prime256v1");
      ecdh.setPrivateKey(Buffer.from(d, "base64url"));
      return ecdh
        .getPublicKey()
        .equals(
          Buffer.concat([
            Buffer.from([4]),
            Buffer.from(x, "base64url"),
            Buffer.from(y, "base64url"),
          ]),
        );
    } catch {
      return false;
    }
  };
  const keychainReadMatchingSecret = Effect.fn("IdentityVerification.keychainReadMatching")(
    function* (x: string, y: string) {
      for (const account of [keychainAccount, ...legacyDeviceKeyPaths.map(keychainAccountFor)]) {
        const secret = yield* keychainReadSecret(account);
        if (secret !== undefined && privateHalfMatches(secret, x, y)) return secret;
      }
      return undefined;
    },
  );
  const keychainWriteSecret = (secret: string) =>
    platform !== "darwin"
      ? Effect.succeed(false)
      : processRunner
          .run({
            command: "/usr/bin/security",
            args: [
              "add-generic-password",
              "-s",
              "t3-tess-device-key",
              "-a",
              keychainAccount,
              "-w",
              secret,
              "-T",
              "/usr/bin/security",
              "-U",
            ],
            timeout: "3 seconds",
          })
          .pipe(
            Effect.map((out) => out.code === 0),
            Effect.orElseSucceed(() => false),
            Effect.catchDefect(() => Effect.succeed(false)),
          );
  const loadDeviceKeyFile = Effect.gen(function* () {
    const existing = yield* fs
      .readFileString(deviceKeyPath)
      .pipe(Effect.orElseSucceed(() => undefined));
    let parsed: Partial<DevicePrivateKeyFile> | undefined;
    if (existing !== undefined) {
      try {
        parsed = JSON.parse(existing) as Partial<DevicePrivateKeyFile>;
      } catch {}
    }
    if (parsed !== undefined && typeof parsed.x === "string" && typeof parsed.y === "string") {
      if (typeof parsed.d === "string" && parsed.d.length > 0) {
        // Migrate a plaintext private half into the login Keychain when macOS accepts it.
        if (yield* keychainWriteSecret(parsed.d)) {
          const stripped = { x: parsed.x, y: parsed.y, keyStorage: "keychain" as const };
          yield* fs.writeFileString(deviceKeyPath, `${JSON.stringify(stripped, null, 2)}\n`, {
            mode: 0o600,
          });
          return { ...stripped, d: parsed.d };
        }
        return { x: parsed.x, y: parsed.y, d: parsed.d, keyStorage: "software_file" as const };
      }
      const keychainD = yield* keychainReadMatchingSecret(parsed.x, parsed.y);
      if (keychainD !== undefined) {
        return { x: parsed.x, y: parsed.y, d: keychainD, keyStorage: "keychain" as const };
      }
      // The file's public half is an identity other machines already trust. Refuse to sign
      // until its private half reads again rather than minting a new identity over it.
      return yield* new IdentityVerificationError({
        operation: "status",
        reason: "storage_failed",
        cause: "The device key exists but its private half could not be read from the keychain.",
      });
    }
    const pair = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
    const jwk = pair.privateKey.export({ format: "jwk" }) as {
      readonly x: string;
      readonly y: string;
      readonly d: string;
    };
    const inKeychain = yield* keychainWriteSecret(jwk.d);
    const stored = inKeychain
      ? { x: jwk.x, y: jwk.y, keyStorage: "keychain" as const }
      : { x: jwk.x, y: jwk.y, d: jwk.d, keyStorage: "software_file" as const };
    yield* fs.makeDirectory(path.dirname(deviceKeyPath), { recursive: true });
    yield* fs.writeFileString(deviceKeyPath, `${JSON.stringify(stored, null, 2)}\n`, {
      mode: 0o600,
    });
    yield* fs.chmod(deviceKeyPath, 0o600).pipe(Effect.ignore);
    return { ...stored, d: jwk.d } satisfies DevicePrivateKeyFile;
  }).pipe(
    Effect.mapError(
      (cause) =>
        new IdentityVerificationError({ operation: "status", reason: "storage_failed", cause }),
    ),
  );
  // Lazily materialized on first signing: building the service never spawns `security`. Only a
  // key that loaded is kept; a locked keychain is asked again on the next signing.
  const loadedDeviceKey = yield* Ref.make<Option.Option<DevicePrivateKeyFile>>(Option.none());
  const deviceKeyLock = yield* Semaphore.make(1);
  const deviceKeyFile = deviceKeyLock.withPermits(1)(
    Effect.gen(function* () {
      const loaded = yield* Ref.get(loadedDeviceKey);
      if (Option.isSome(loaded)) return loaded.value;
      const keyFile = yield* loadDeviceKeyFile;
      yield* Ref.set(loadedDeviceKey, Option.some(keyFile));
      return keyFile;
    }),
  );
  const deviceIdentity = Effect.map(deviceKeyFile, (keyFile): IdentityDeviceIdentity => ({
    deviceId: deviceIdForPublicKey(p256PublicKeyX963(keyFile.x, keyFile.y)),
    algorithm: "ES256",
    publicKey: p256PublicKeyX963(keyFile.x, keyFile.y),
    keyStorage: keyFile.keyStorage,
  }));

  const enrolledDevicesRef = yield* Ref.make<ReadonlyArray<IdentityEnrolledDevice>>([]);
  {
    const existing = yield* fs
      .readFileString(enrolledDevicesPath)
      .pipe(Effect.orElseSucceed(() => undefined));
    if (existing !== undefined) {
      try {
        const parsed = JSON.parse(existing) as {
          readonly devices?: ReadonlyArray<IdentityEnrolledDevice>;
        };
        if (Array.isArray(parsed.devices)) {
          yield* Ref.set(enrolledDevicesRef, parsed.devices);
        }
      } catch {}
    }
  }

  const persistEnrolledDevices = Effect.fn("IdentityVerification.persistEnrolledDevices")(
    function* (devices: ReadonlyArray<IdentityEnrolledDevice>) {
      yield* fs.makeDirectory(path.dirname(enrolledDevicesPath), { recursive: true });
      yield* fs.writeFileString(enrolledDevicesPath, `${JSON.stringify({ devices }, null, 2)}\n`, {
        mode: 0o600,
      });
    },
  );

  const enrollmentLock = yield* Semaphore.make(1);

  const enrollDevice: IdentityVerificationService["Service"]["enrollDevice"] = Effect.fn(
    "IdentityVerification.enrollDevice",
  )(function* (input, options) {
    if (deviceIdForPublicKey(input.publicKey) !== input.deviceId) {
      return yield* new IdentityVerificationError({
        operation: "status",
        reason: "invalid_input",
        cause: "Device id does not match the presented public key.",
      });
    }
    const enrolled: IdentityEnrolledDevice = {
      deviceId: input.deviceId,
      ...(input.environmentId !== undefined ? { environmentId: input.environmentId } : {}),
      label: input.label.slice(0, 160),
      algorithm: "ES256",
      publicKey: input.publicKey,
      keyStorage: input.keyStorage,
      enrolledAt: isoAt(yield* Clock.currentTimeMillis),
      source: input.source,
      operations: [...input.operations],
    };
    yield* enrollmentLock.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* Ref.get(enrolledDevicesRef);
        const conflicts = current.some(
          (device) =>
            (device.deviceId === enrolled.deviceId &&
              device.environmentId !== enrolled.environmentId) ||
            (enrolled.environmentId !== undefined &&
              device.environmentId === enrolled.environmentId &&
              device.deviceId !== enrolled.deviceId),
        );
        if (conflicts && options?.allowKeyReplacement !== true) {
          return yield* new IdentityVerificationError({
            operation: "status",
            reason: "invalid_input",
            cause: "Device key replacement requires fresh pairing.",
          });
        }
        const next = [
          ...current.filter(
            (device) =>
              device.deviceId !== enrolled.deviceId &&
              (enrolled.environmentId === undefined ||
                device.environmentId !== enrolled.environmentId),
          ),
          enrolled,
        ];
        yield* persistEnrolledDevices(next).pipe(
          Effect.mapError(
            (cause) =>
              new IdentityVerificationError({
                operation: "status",
                reason: "storage_failed",
                cause,
              }),
          ),
        );
        yield* Ref.set(enrolledDevicesRef, next);
      }).pipe(Effect.uninterruptible),
    );
    return enrolled;
  });

  const removeEnrolledDevice = Effect.fn("IdentityVerification.removeEnrolledDevice")(function* (
    deviceId: string,
  ) {
    return yield* enrollmentLock.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* Ref.get(enrolledDevicesRef);
        const next = current.filter((device) => device.deviceId !== deviceId);
        if (current.length === next.length) return false;
        const saved = yield* persistEnrolledDevices(next).pipe(Effect.result);
        if (saved._tag === "Failure") return false;
        yield* Ref.set(enrolledDevicesRef, next);
        return true;
      }).pipe(Effect.uninterruptible),
    );
  });
  const requestsPubSub = yield* PubSub.unbounded<IdentityVerificationRequestsSnapshot>();
  const eventsPubSub = yield* PubSub.unbounded<IdentityVerificationEvent>();
  const limiterRef = yield* Ref.make<FaceAttemptLimiter>({ failures: [], lockedUntil: 0 });
  const warmHelperRef = yield* Ref.make<WarmIdentityHelperProcess | undefined>(undefined);
  const cameraMutex = yield* Semaphore.make(1);
  const spawnMutex = yield* Semaphore.make(1);
  yield* Effect.addFinalizer(() =>
    Ref.get(warmHelperRef).pipe(Effect.map((helper) => helper?.stop())),
  );

  const helperCandidates = [
    environment.T3CODE_IDENTITY_HELPER_PATH,
    path.resolve(import.meta.dirname, "tess-identity", `${platform}-${architecture}`, HELPER_NAME),
    path.resolve(import.meta.dirname, "tess-identity", HELPER_NAME),
    path.resolve(import.meta.dirname, "../tess-identity", HELPER_NAME),
    path.resolve(
      import.meta.dirname,
      `../../../../native/tess-identity/build/${architecture}/${HELPER_NAME}`,
    ),
    path.resolve(
      import.meta.dirname,
      `../../../native/tess-identity/build/${architecture}/${HELPER_NAME}`,
    ),
  ].filter((candidate): candidate is string => candidate !== undefined);

  const resolveHelper = Effect.gen(function* () {
    for (const candidate of helperCandidates) {
      if (yield* fs.exists(candidate).pipe(Effect.orElseSucceed(() => false))) return candidate;
    }
    return undefined;
  });

  const helperPayload = (input: Record<string, unknown>) => ({
    modelPath: environment.T3CODE_IDENTITY_MODEL_PATH,
    ...input,
    stateDir: config.stateDir,
  });

  const publishSnapshot = Effect.gen(function* () {
    const pending = yield* Ref.get(pendingRef);
    yield* PubSub.publish(requestsPubSub, {
      type: "snapshot",
      requests: [...pending.values()].map((entry) => entry.snapshot),
    });
  });

  const publishVerificationEvent = (event: IdentityVerificationEvent) =>
    PubSub.publish(eventsPubSub, event).pipe(Effect.asVoid);

  const lockedUntilStatus = (lockedUntilMs: number, nowMs: number) =>
    lockedUntilMs > nowMs ? isoAt(lockedUntilMs) : null;

  const currentSettings = (operation: "status" | "verify") =>
    settingsService.getSettings.pipe(
      Effect.mapError((cause) =>
        helperFailure(operation, "storage_failed", boundedErrorCause(cause)),
      ),
    );

  const mergeSettings = (
    status: Omit<IdentityVerificationStatus, "settings">,
    settings: ServerSettingsShape,
  ): IdentityVerificationStatus => ({
    ...status,
    settings: {
      similarityThreshold: settings.identityFaceSimilarityThreshold,
      touchIdFallbackEnabled: settings.identityTouchIdFallbackEnabled,
    },
  });

  const validateEnvelope = (operation: HelperOperation, envelope: typeof HelperEnvelope.Type) =>
    envelope.ok
      ? Effect.succeed(envelope)
      : Effect.fail(
          helperFailure(
            operation,
            envelope.code === "unsupported_platform" ? "unsupported_platform" : "helper_failed",
            envelope.code,
          ),
        );

  const runOneShotHelper = Effect.fn("IdentityVerificationService.runOneShotHelper")(function* (
    operation: HelperOperation,
    input: Record<string, unknown>,
    timeoutMs: number,
  ) {
    const helperPath = yield* resolveHelper;
    if (helperPath === undefined) return yield* helperFailure(operation, "helper_unavailable");
    const stdin = yield* encodeHelperInput(helperPayload(input)).pipe(
      Effect.mapError((cause) =>
        helperFailure(operation, "helper_failed", boundedErrorCause(cause)),
      ),
    );
    const output = yield* processRunner
      .run({
        command: helperPath,
        args: [operation],
        stdin: `${stdin}\n`,
        timeout: `${Math.ceil(timeoutMs / 1000)} seconds`,
        maxOutputBytes: 1024 * 1024,
        timeoutBehavior: "error",
      })
      .pipe(
        Effect.mapError((cause) => {
          if (cause._tag === "ProcessTimeoutError") return helperFailure(operation, "timeout");
          if (cause._tag === "ProcessSpawnError")
            return helperFailure(operation, "helper_unavailable");
          return helperFailure(operation, "helper_failed", boundedErrorCause(cause));
        }),
      );
    if (output.timedOut) return yield* helperFailure(operation, "timeout");
    const firstLine = output.stdout.split("\n").find((line) => line.trim().length > 0) ?? "";
    const envelope = yield* decodeHelperLine(firstLine).pipe(
      Effect.mapError((cause) =>
        helperFailure(operation, "helper_failed", boundedErrorCause(cause)),
      ),
    );
    return yield* validateEnvelope(operation, envelope);
  });

  /** Reuses the running `serve` daemon or starts one; undefined means fall back to one-shot runs. */
  const warmHelper = spawnMutex.withPermits(1)(
    Effect.gen(function* () {
      const existing = yield* Ref.get(warmHelperRef);
      if (existing !== undefined && !existing.exited) return existing;
      const helperPath = yield* resolveHelper;
      if (helperPath === undefined) return undefined;
      const spawned = yield* Effect.promise(async () => {
        const helper = new WarmIdentityHelperProcess(helperPath);
        try {
          await helper.request("status", helperPayload({}), 5_000);
          return helper;
        } catch {
          helper.stop();
          return undefined;
        }
      });
      yield* Ref.set(warmHelperRef, spawned);
      return spawned;
    }),
  );

  const runHelper = (
    operation: HelperOperation,
    input: Record<string, unknown>,
    timeoutMs = HELPER_TIMEOUT_MS,
  ) => {
    const usesCamera = operation === "enroll" || operation === "verify";
    const run = Effect.gen(function* () {
      if (platform !== "darwin") return yield* helperFailure(operation, "unsupported_platform");
      const warm = yield* warmHelper;
      if (warm === undefined) return yield* runOneShotHelper(operation, input, timeoutMs);
      const response = yield* Effect.tryPromise({
        try: () => warm.request(operation, helperPayload(input), timeoutMs),
        catch: (cause) => helperFailure(operation, "helper_failed", boundedErrorCause(cause)),
      }).pipe(
        // Cancelling a camera request closes the camera but keeps the model warm.
        Effect.onInterrupt(() =>
          usesCamera ? Effect.promise(() => warm.cancelActive()) : Effect.void,
        ),
      );
      const envelope = yield* decodeHelperObject(response).pipe(
        Effect.mapError((cause) =>
          helperFailure(operation, "helper_failed", boundedErrorCause(cause)),
        ),
      );
      return yield* validateEnvelope(operation, envelope);
    });
    return usesCamera ? cameraMutex.withPermits(1)(run) : run;
  };

  const status = Effect.fn("IdentityVerificationService.status")(function* () {
    const settings = yield* currentSettings("status");
    const now = yield* Clock.currentTimeMillis;
    const limiter = yield* Ref.get(limiterRef);
    const lockedUntil = lockedUntilStatus(limiter.lockedUntil, now);
    if (platform !== "darwin" || (yield* resolveHelper) === undefined) {
      return mergeSettings(unsupportedStatus(platform, lockedUntil), settings);
    }
    const helperStatus = yield* runHelper("status", {}, 5_000).pipe(
      Effect.map((envelope) => envelope.status),
      Effect.orElseSucceed(() => undefined),
    );
    return mergeSettings(
      {
        supported: true,
        platform,
        helperAvailable: true,
        enrolled: helperStatus?.enrolled ?? false,
        cameraPermission: helperStatus?.cameraPermission ?? "unknown",
        cameraAvailable: helperStatus?.cameraAvailable ?? false,
        touchIdAvailable: helperStatus?.touchIdAvailable ?? false,
        modelAvailable: helperStatus?.modelAvailable ?? false,
        lockedUntil,
      },
      settings,
    );
  });

  const enroll = Effect.fn("IdentityVerificationService.enroll")(function* (
    input: IdentityEnrollInput,
  ) {
    const envelope = yield* runHelper(
      "enroll",
      { replace: input.replace ?? false, timeoutMs: 25_000 },
      30_000,
    );
    yield* Effect.logInfo("identity enrollment completed", {
      enrolled: envelope.enrolled === true,
    });
    return { status: yield* status(), enrolled: envelope.enrolled === true };
  });

  const reset = Effect.fn("IdentityVerificationService.reset")(function* () {
    const envelope = yield* runHelper("reset", {}, 5_000);
    yield* Ref.set(limiterRef, { failures: [], lockedUntil: 0 });
    yield* Effect.logInfo("identity enrollment reset", { reset: envelope.reset === true });
    return { status: yield* status(), reset: envelope.reset === true };
  });

  /** Five face failures inside two minutes lock camera verification for two minutes; only Touch ID works until then. */
  const recordFaceFailure = Effect.fn("IdentityVerificationService.recordFaceFailure")(
    function* () {
      const now = yield* Clock.currentTimeMillis;
      return yield* Ref.modify(limiterRef, (limiter) => {
        const failures = [
          ...limiter.failures.filter((time) => now - time < FACE_FAILURE_WINDOW_MS),
          now,
        ];
        const next =
          failures.length >= FACE_FAILURE_LIMIT
            ? { failures: [], lockedUntil: now + FACE_LOCKOUT_MS }
            : { failures, lockedUntil: limiter.lockedUntil };
        return [next, next] as const;
      });
    },
  );

  const issueAttestation = Effect.fn("IdentityVerificationService.issueAttestation")(function* (
    input: IdentityVerifyInput,
    requestId: string,
    method: "face" | "touchid",
    confidence: number | undefined,
  ) {
    const verifiedAtMs = yield* Clock.currentTimeMillis;
    const expiresAtMs =
      verifiedAtMs +
      Math.min(input.requireFreshMs ?? DEFAULT_ATTESTATION_TTL_MS, MAX_ATTESTATION_TTL_MS);
    const [identity, keyFile] = yield* Effect.all([deviceIdentity, deviceKeyFile]);
    const unsigned = {
      verified: true as const,
      requestId,
      attestationId: NodeCrypto.randomUUID(),
      method,
      action: input.action,
      nonce: NodeCrypto.randomBytes(24).toString("base64url"),
      confidence: Math.max(0, Math.min(1, confidence ?? (method === "touchid" ? 1 : 0))),
      verifiedAt: isoAt(verifiedAtMs),
      expiresAt: isoAt(expiresAtMs),
      deviceId: identity.deviceId,
      devicePublicKey: identity.publicKey,
      deviceKeyStorage: identity.keyStorage,
    };
    const signature = signAttestation(keyFile, unsigned);
    yield* Ref.update(attestationsRef, (attestations) => {
      const next = new Map(
        [...attestations].filter(([, issued]) => issued.expiresAtMs > verifiedAtMs),
      );
      next.set(unsigned.attestationId, { signature, expiresAtMs });
      return next;
    });
    return { ...unsigned, signature: signature.toString("base64url") };
  });

  const verify = Effect.fn("IdentityVerificationService.verify")(function* (
    input: IdentityVerifyInput,
  ) {
    const requestId = input.requestId ?? NodeCrypto.randomUUID();
    const verificationEventBase = (atMs: number) => ({
      requestId,
      action: input.action,
      ...(input.displayAction === undefined ? {} : { displayAction: input.displayAction }),
      at: isoAt(atMs),
    });
    if (platform !== "darwin") {
      yield* publishVerificationEvent({
        type: "failed",
        reason: "unsupported_platform",
        ...verificationEventBase(yield* Clock.currentTimeMillis),
      });
      return { verified: false as const, requestId, reason: "unsupported_platform" as const };
    }
    const settings = yield* currentSettings("verify");
    const startedAt = yield* Clock.currentTimeMillis;
    const startingLimiter = yield* Ref.get(limiterRef);
    const lockedOut = startingLimiter.lockedUntil > startedAt;
    if (lockedOut && !settings.identityTouchIdFallbackEnabled) {
      const base = verificationEventBase(yield* Clock.currentTimeMillis);
      yield* publishVerificationEvent({
        type: "locked",
        lockedUntil: isoAt(startingLimiter.lockedUntil),
        ...base,
      });
      yield* publishVerificationEvent({ type: "failed", reason: "rate_limited", ...base });
      return { verified: false as const, requestId, reason: "rate_limited" as const };
    }
    const cancel = yield* Deferred.make<void>();
    const snapshot = {
      requestId,
      action: input.action,
      reason: input.reason,
      challenge: input.challenge ?? "none",
      ...(input.displayAction === undefined ? {} : { displayAction: input.displayAction }),
      createdAt: isoAt(startedAt),
    };
    yield* Ref.update(pendingRef, (pending) =>
      new Map(pending).set(requestId, { snapshot, cancel }),
    );
    yield* publishSnapshot;
    const initialEventBase = {
      requestId,
      action: input.action,
      ...(input.displayAction === undefined ? {} : { displayAction: input.displayAction }),
      at: isoAt(yield* Clock.currentTimeMillis),
    };
    const faceFirst = !lockedOut && !(input.preferTouchId ?? false);
    if (faceFirst) {
      yield* publishVerificationEvent({ type: "looking_for_face", ...initialEventBase });
      if ((input.challenge ?? "none") === "blink") {
        yield* publishVerificationEvent({ type: "blink_now", ...initialEventBase });
      }
      if ((input.challenge ?? "none") === "turn_head") {
        yield* publishVerificationEvent({ type: "turn_head_now", ...initialEventBase });
      }
    }

    const eventBase = Effect.map(Clock.currentTimeMillis, (now) => ({
      requestId,
      action: input.action,
      ...(input.displayAction === undefined ? {} : { displayAction: input.displayAction }),
      at: isoAt(now),
    }));

    const helperRun = Effect.gen(function* () {
      const envelope = yield* runHelper(
        "verify",
        {
          threshold: settings.identityFaceSimilarityThreshold,
          allowTouchIdFallback:
            settings.identityTouchIdFallbackEnabled && (input.allowTouchIdFallback ?? true),
          preferTouchId: lockedOut || (input.preferTouchId ?? false),
          challenge: input.challenge ?? "none",
          timeoutMs: 20_000,
        },
        25_000,
      );
      if (envelope.verified === true && envelope.method !== undefined) {
        const attestation = yield* issueAttestation(
          input,
          requestId,
          envelope.method,
          envelope.confidence,
        );
        yield* Ref.set(limiterRef, { failures: [], lockedUntil: 0 });
        yield* Effect.logInfo("identity verification succeeded", {
          requestId,
          method: attestation.method,
          expiresAt: attestation.expiresAt,
          actionLength: input.action.length,
        });
        yield* publishVerificationEvent({
          type: "success",
          method: attestation.method,
          ...(yield* eventBase),
        });
        return attestation;
      }
      const reason = envelope.reason ?? "no_face";
      const limiter =
        envelope.faceReason !== undefined || !NEUTRAL_FAILURES.has(reason)
          ? yield* recordFaceFailure()
          : yield* Ref.get(limiterRef);
      yield* Effect.logInfo("identity verification failed", {
        requestId,
        reason,
        faceReason: envelope.faceReason,
        actionLength: input.action.length,
      });
      const failureEventBase = yield* eventBase;
      yield* publishVerificationEvent({ type: "failed", reason, ...failureEventBase });
      if (limiter.lockedUntil > Date.parse(failureEventBase.at)) {
        yield* publishVerificationEvent({
          type: "locked",
          lockedUntil: isoAt(limiter.lockedUntil),
          ...failureEventBase,
        });
      }
      return { verified: false as const, requestId, reason };
    });

    const cancelled = Effect.gen(function* () {
      yield* Deferred.await(cancel);
      yield* publishVerificationEvent({
        type: "failed",
        reason: "cancelled",
        ...(yield* eventBase),
      });
      return { verified: false as const, requestId, reason: "cancelled" as const };
    });
    return yield* Effect.raceFirst(helperRun, cancelled).pipe(
      Effect.ensuring(
        Ref.update(pendingRef, (pending) => {
          const next = new Map(pending);
          next.delete(requestId);
          return next;
        }).pipe(Effect.andThen(publishSnapshot)),
      ),
    );
  });

  const cancel = Effect.fn("IdentityVerificationService.cancel")(function* (
    input: IdentityCancelInput,
  ) {
    const entry = (yield* Ref.get(pendingRef)).get(input.requestId);
    if (entry === undefined) return { requestId: input.requestId, cancelled: false };
    yield* Deferred.complete(entry.cancel, Effect.void);
    return { requestId: input.requestId, cancelled: true };
  });

  // Subscribe before reading the current state, so no request can start between the snapshot and the live feed.
  const subscribe = Effect.gen(function* () {
    const subscription = yield* PubSub.subscribe(requestsPubSub);
    const current = yield* Ref.get(pendingRef);
    const snapshot: IdentityVerificationRequestsSnapshot = {
      type: "snapshot",
      requests: [...current.values()].map((entry) => entry.snapshot),
    };
    return Stream.concat(Stream.succeed(snapshot), Stream.fromSubscription(subscription));
  });

  const subscribeEvents = Effect.gen(function* () {
    const subscription = yield* PubSub.subscribe(eventsPubSub);
    return Stream.fromSubscription(subscription);
  });

  const consumeAttestation = Effect.fn("IdentityVerificationService.consumeAttestation")(function* (
    attestation: IdentityVerificationAttestation,
    expected: AttestationExpectation,
  ) {
    const issued = yield* Ref.modify(attestationsRef, (attestations) => {
      const entry = attestations.get(attestation.attestationId);
      if (entry === undefined) return [undefined, attestations] as const;
      const next = new Map(attestations);
      next.delete(attestation.attestationId);
      return [entry, next] as const;
    });
    if (issued === undefined) return false;
    const { signature } = attestation;
    if (!signaturesEqual(issued.signature, signature)) return false;
    const identity = yield* deviceIdentity.pipe(
      // A storage failure while consuming is a defect, not an "invalid attestation".
      Effect.orDie,
    );
    // ECDSA signing is randomized, so re-signing never reproduces the issued bytes. The stored
    // signature match above proves this is the attestation we minted; this proves the payload is
    // untampered under the device key.
    if (!verifyIdentityAttestationSignature(attestation, identity.publicKey)) return false;
    if (attestation.action !== expected.action) return false;
    const now = yield* Clock.currentTimeMillis;
    const freshForMs = Math.min(
      expected.requireFreshMs ?? DEFAULT_ATTESTATION_TTL_MS,
      MAX_ATTESTATION_TTL_MS,
    );
    return now <= issued.expiresAtMs && now - Date.parse(attestation.verifiedAt) <= freshForMs;
  });

  return IdentityVerificationService.of({
    deviceIdentity: Effect.orDie(deviceIdentity),
    status: status(),
    enroll,
    verify,
    reset: reset(),
    cancel,
    subscribe,
    subscribeEvents,
    consumeAttestation,
    enrolledDevices: Ref.get(enrolledDevicesRef),
    enrollDevice,
    removeEnrolledDevice,
    signDevicePayload: Effect.fn("IdentityVerificationService.signDevicePayload")(function* (
      payload: string,
    ) {
      const [identity, keyFile] = yield* Effect.all([deviceIdentity, deviceKeyFile]);
      const key = NodeCrypto.createPrivateKey({
        key: { kty: "EC", crv: "P-256", x: keyFile.x, y: keyFile.y, d: keyFile.d },
        format: "jwk",
      });
      return {
        deviceId: identity.deviceId,
        publicKey: identity.publicKey,
        signature: NodeCrypto.sign("sha256", Buffer.from(payload), key).toString("base64url"),
      };
    }),
  });
});

export const layer = Layer.effect(IdentityVerificationService, make());
