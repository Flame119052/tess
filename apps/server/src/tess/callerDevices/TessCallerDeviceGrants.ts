import {
  TessCallerDeviceAuditEntry,
  TessCallerDeviceError,
  TessCallerDeviceGrant,
  tessCallerDeviceSigningPayload,
  type TessCallerDeviceEvent,
  type TessCallerDeviceGrantRequest,
  type TessCallerDeviceOperation,
  type TessCallerDeviceRefusal,
  type TessCallerDeviceRemoteRequest,
  type TessCallerDeviceRemoteResult,
  type TessCallerDeviceRevokeRequest,
  type TessCallerDeviceState,
  type TessCallerDeviceUse,
} from "@t3tools/contracts";
import { callerDeviceHasOperation } from "@t3tools/shared/tessCallerDevice";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../config.ts";
import * as IdentityVerification from "../../identity/IdentityVerificationService.ts";
import * as TessLocalDevices from "./TessLocalDevices.ts";

/** A host's request must reach the caller within this window, and each id is used once. */
const REQUEST_FRESHNESS_MS = 120_000;
const RECENT_AUDIT_LIMIT = 50;

/** What a caller-side operation produced, before the bridge wraps it for the wire. */
export interface TessCallerDeviceRunResult {
  readonly ok: boolean;
  readonly outputJson?: string;
  readonly toolError?: boolean;
  readonly attestation?: TessCallerDeviceRemoteResult["attestation"];
  readonly failure?: string;
  readonly refusal?: TessCallerDeviceRefusal;
}

const GrantFile = Schema.Struct({ grants: Schema.Array(TessCallerDeviceGrant) });
const decodeGrantFile = Schema.decodeUnknownOption(Schema.fromJsonString(GrantFile));
const encodeGrantFile = Schema.encodeEffect(Schema.fromJsonString(GrantFile));
const decodeAuditLine = Schema.decodeUnknownOption(
  Schema.fromJsonString(TessCallerDeviceAuditEntry),
);
const encodeAuditLine = Schema.encodeEffect(Schema.fromJsonString(TessCallerDeviceAuditEntry));

const isoAt = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));

const refusalError = (refusal: TessCallerDeviceRefusal, detail: string) =>
  new TessCallerDeviceError({ refusal, detail });

interface ActiveUse {
  readonly use: TessCallerDeviceUse;
  readonly stop: Deferred.Deferred<void>;
}

/**
 * The caller's side of the bridge. Nothing here runs unless the owner allowed this exact host
 * this exact device; every attempt is audited (metadata only) and every live use can be stopped.
 */
export class TessCallerDeviceGrants extends Context.Service<
  TessCallerDeviceGrants,
  {
    readonly state: Effect.Effect<TessCallerDeviceState>;
    readonly grant: (
      request: TessCallerDeviceGrantRequest,
    ) => Effect.Effect<TessCallerDeviceState, TessCallerDeviceError>;
    /** The reverse of `grant`. Uses of the revoked devices that are still running are stopped. */
    readonly revoke: (
      request: TessCallerDeviceRevokeRequest,
    ) => Effect.Effect<TessCallerDeviceState, TessCallerDeviceError>;
    readonly stop: (useId: string) => Effect.Effect<boolean>;
    readonly events: Stream.Stream<TessCallerDeviceEvent>;
    /**
     * Authenticates the host, checks the grant and this machine's hardware, then runs `run` as a
     * stoppable, audited use. Refusals come back as results so the host gets a typed reason.
     */
    readonly execute: (
      request: TessCallerDeviceRemoteRequest,
      run: (request: TessCallerDeviceRemoteRequest) => Effect.Effect<TessCallerDeviceRunResult>,
    ) => Effect.Effect<TessCallerDeviceRemoteResult>;
  }
>()("t3/tess/callerDevices/TessCallerDeviceGrants") {}

export const layer = Layer.effect(
  TessCallerDeviceGrants,
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const config = yield* ServerConfig.ServerConfig;
    const identity = yield* IdentityVerification.IdentityVerificationService;
    const localDevices = yield* TessLocalDevices.TessLocalDevices;

    const directory = path.join(config.stateDir, "tess", "caller-devices");
    const grantsPath = path.join(directory, "grants.json");
    const auditPath = path.join(directory, "audit.jsonl");

    const storedGrants = yield* fs.readFileString(grantsPath).pipe(
      Effect.map((text) => decodeGrantFile(text)),
      Effect.orElseSucceed(() => undefined),
    );
    const grantsRef = yield* Ref.make<ReadonlyArray<TessCallerDeviceGrant>>(
      storedGrants !== undefined && storedGrants._tag === "Some" ? storedGrants.value.grants : [],
    );
    const storedAudit = yield* fs.readFileString(auditPath).pipe(Effect.orElseSucceed(() => ""));
    const auditRef = yield* Ref.make<ReadonlyArray<TessCallerDeviceAuditEntry>>(
      storedAudit
        .split("\n")
        .flatMap((line) => {
          const decoded = decodeAuditLine(line);
          return decoded._tag === "Some" ? [decoded.value] : [];
        })
        .slice(-RECENT_AUDIT_LIMIT),
    );
    const activeRef = yield* Ref.make(new Map<string, ActiveUse>());

    const changes = yield* PubSub.unbounded<TessCallerDeviceEvent>();
    const writeLock = yield* Semaphore.make(1);

    const state: Effect.Effect<TessCallerDeviceState> = Effect.gen(function* () {
      const [localDevice, grants, active, audit] = yield* Effect.all([
        localDevices.probe,
        Ref.get(grantsRef),
        Ref.get(activeRef),
        Ref.get(auditRef),
      ]);
      return {
        localDevice,
        grants,
        activeUses: [...active.values()].map((entry) => entry.use),
        recentAudit: audit,
      };
    });

    const publish = Effect.fn("TessCallerDeviceGrants.publish")(function* (
      reason: TessCallerDeviceEvent["reason"],
      useId?: string,
    ) {
      const event: TessCallerDeviceEvent = {
        type: "state",
        reason,
        ...(useId !== undefined ? { useId } : {}),
        state: yield* state,
      };
      yield* PubSub.publish(changes, event);
    });

    const saveAtomically = Effect.fn("TessCallerDeviceGrants.saveAtomically")(function* (
      file: string,
      text: string,
    ) {
      yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
      const temporary = `${file}.tmp`;
      yield* fs.writeFileString(temporary, text, { mode: 0o600 });
      yield* fs.rename(temporary, file);
    });

    const updateGrants = (
      update: (
        current: ReadonlyArray<TessCallerDeviceGrant>,
      ) => ReadonlyArray<TessCallerDeviceGrant>,
    ) =>
      writeLock.withPermits(1)(
        Effect.gen(function* () {
          const grants = update(yield* Ref.get(grantsRef));
          yield* saveAtomically(grantsPath, yield* encodeGrantFile({ grants }));
          yield* Ref.set(grantsRef, grants);
        }).pipe(
          Effect.uninterruptible,
          Effect.mapError(() =>
            refusalError("execution_failed", "Caller-device permissions could not be saved."),
          ),
        ),
      );

    const replayPath = path.join(directory, "requests.json");
    const replayCodec = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Number));
    const decodeReplay = Schema.decodeEffect(replayCodec);
    const encodeReplay = Schema.encodeEffect(replayCodec);
    const persistReplayWindow = (key: string, now: number) =>
      writeLock.withPermits(1)(
        Effect.gen(function* () {
          const recent = (yield* fs.exists(replayPath))
            ? yield* decodeReplay(yield* fs.readFileString(replayPath))
            : {};
          const active = Object.entries(recent).filter(([, expiry]) => expiry > now);
          if (active.some(([id]) => id === key) || active.length >= 4096) return false;
          yield* saveAtomically(
            replayPath,
            yield* encodeReplay(
              Object.fromEntries([...active, [key, now + 2 * REQUEST_FRESHNESS_MS]]),
            ),
          );
          return true;
        }).pipe(
          Effect.mapError(() =>
            refusalError("execution_failed", "The request replay window could not be saved."),
          ),
        ),
      );

    const appendAudit = Effect.fn("TessCallerDeviceGrants.appendAudit")(
      function* (entry: TessCallerDeviceAuditEntry) {
        yield* Ref.update(auditRef, (current) => [...current, entry].slice(-RECENT_AUDIT_LIMIT));
        yield* writeLock.withPermits(1)(
          Effect.gen(function* () {
            yield* fs.makeDirectory(directory, { recursive: true });
            const line = yield* encodeAuditLine(entry);
            yield* fs.writeFileString(auditPath, `${line}\n`, { flag: "a" });
          }),
        );
      },
      Effect.catch((cause) =>
        Effect.logWarning("Could not write the caller-device audit entry.", { cause }),
      ),
    );

    const grant = Effect.fn("TessCallerDeviceGrants.grant")(function* (
      request: TessCallerDeviceGrantRequest,
    ) {
      const enrolled = yield* identity.enrolledDevices;
      const host = enrolled.find((device) => device.environmentId === request.hostEnvironmentId);
      if (host === undefined) {
        return yield* refusalError(
          "not_linked",
          "Only a paired Tess host whose device key this machine pinned can be allowed.",
        );
      }
      const nowIso = isoAt(yield* Clock.currentTimeMillis);
      yield* updateGrants((current) => {
        const existing = current.find(
          (entry) => entry.hostEnvironmentId === request.hostEnvironmentId,
        );
        const operations = [...new Set([...(existing?.operations ?? []), ...request.operations])];
        const updated: TessCallerDeviceGrant = {
          hostEnvironmentId: request.hostEnvironmentId,
          hostLabel: host.label,
          operations,
          grantedAt: existing?.grantedAt ?? nowIso,
          updatedAt: nowIso,
        };
        const grants = [
          ...current.filter((entry) => entry.hostEnvironmentId !== request.hostEnvironmentId),
          updated,
        ];
        return grants;
      });
      yield* publish("granted");
      return yield* state;
    });

    const stopUse = Effect.fn("TessCallerDeviceGrants.stop")(function* (useId: string) {
      const active = (yield* Ref.get(activeRef)).get(useId);
      if (active === undefined) return false;
      return yield* Deferred.succeed(active.stop, undefined);
    });

    const revoke = Effect.fn("TessCallerDeviceGrants.revoke")(function* (
      request: TessCallerDeviceRevokeRequest,
    ) {
      const revoked = new Set<TessCallerDeviceOperation>(request.operations ?? []);
      const revokesAll = request.operations === undefined;
      const saved = yield* writeLock.withPermits(1)(
        Effect.gen(function* () {
          const grants = yield* Ref.modify(grantsRef, (current) => {
            for (const entry of Ref.getUnsafe(activeRef).values()) {
              if (
                entry.use.hostEnvironmentId === request.hostEnvironmentId &&
                (revokesAll || revoked.has(entry.use.operation))
              )
                Deferred.doneUnsafe(entry.stop, Effect.void);
            }
            const next = current.flatMap((entry) => {
              if (entry.hostEnvironmentId !== request.hostEnvironmentId) return [entry];
              if (revokesAll) return [];
              const operations = entry.operations.filter((operation) => !revoked.has(operation));
              return operations.length === 0 ? [] : [{ ...entry, operations }];
            });
            return [next, next];
          });
          yield* saveAtomically(grantsPath, yield* encodeGrantFile({ grants }));
        }).pipe(Effect.uninterruptible, Effect.result),
      );
      yield* publish("revoked");
      if (Result.isFailure(saved)) {
        return yield* refusalError(
          "execution_failed",
          "Caller-device permissions could not be saved.",
        );
      }
      return yield* state;
    });

    const authenticate = Effect.fn("TessCallerDeviceGrants.authenticate")(function* (
      request: TessCallerDeviceRemoteRequest,
    ) {
      const enrolled = yield* identity.enrolledDevices;
      const host = enrolled.find(
        (device) =>
          device.environmentId === request.hostEnvironmentId &&
          device.deviceId === request.hostSignature.deviceId &&
          device.publicKey === request.hostSignature.publicKey,
      );
      if (host === undefined) {
        return yield* refusalError(
          "not_linked",
          "This host is not a paired machine whose device key this computer pinned.",
        );
      }
      const { hostSignature, ...unsigned } = request;
      const signatureValid = IdentityVerification.verifyDevicePayloadSignature({
        payload: tessCallerDeviceSigningPayload(unsigned),
        signature: hostSignature.signature,
        deviceId: hostSignature.deviceId,
        publicKey: hostSignature.publicKey,
      });
      if (!signatureValid) {
        return yield* refusalError("signature_invalid", "The host's signature did not verify.");
      }
      const now = yield* Clock.currentTimeMillis;
      const createdAtMs = Date.parse(request.createdAt);
      if (!Number.isFinite(createdAtMs) || Math.abs(now - createdAtMs) > REQUEST_FRESHNESS_MS) {
        return yield* refusalError("stale_request", "The host's request is too old to run.");
      }
      const device = yield* localDevices.probe;
      if (request.targetEnvironmentId !== device.environmentId) {
        return yield* refusalError(
          "signature_invalid",
          "The signed request names a different caller.",
        );
      }
      const fresh = yield* persistReplayWindow(
        `${request.hostEnvironmentId.length}:${request.hostEnvironmentId}${request.executionId}`,
        now,
      );
      if (!fresh) {
        return yield* refusalError("stale_request", "This request id was already used.");
      }
      return host;
    });

    const hasGrant = (request: TessCallerDeviceRemoteRequest) =>
      Ref.get(grantsRef).pipe(
        Effect.map((grants) =>
          grants.some(
            (entry) =>
              entry.hostEnvironmentId === request.hostEnvironmentId &&
              entry.operations.includes(request.operation),
          ),
        ),
      );

    const authorize = Effect.fn("TessCallerDeviceGrants.authorize")(function* (
      request: TessCallerDeviceRemoteRequest,
    ) {
      const host = yield* authenticate(request);
      const allowed = yield* hasGrant(request);
      if (!allowed) {
        return yield* refusalError(
          "not_granted",
          `The owner has not allowed ${host.label} to use this machine for ${request.operation}.`,
        );
      }
      const device = yield* localDevices.probe;
      if (!callerDeviceHasOperation(device, request.operation)) {
        return yield* refusalError(
          "capability_missing",
          `This machine has no device for ${request.operation}.`,
        );
      }
      return host;
    });

    const execute = Effect.fn("TessCallerDeviceGrants.execute")(function* (
      request: TessCallerDeviceRemoteRequest,
      run: (request: TessCallerDeviceRemoteRequest) => Effect.Effect<TessCallerDeviceRunResult>,
    ) {
      const startedMs = yield* Clock.currentTimeMillis;
      const useId = `use_${SecureRandom.uuidV4Unsafe()}`;
      const auditBase = {
        useId,
        hostEnvironmentId: request.hostEnvironmentId,
        sessionId: request.sessionId,
        operation: request.operation,
        summary: request.action.slice(0, 200),
        startedAt: isoAt(startedMs),
      };
      const authorized = yield* authorize(request).pipe(Effect.result);
      if (authorized._tag === "Failure") {
        yield* appendAudit({
          ...auditBase,
          hostLabel: request.hostLabel,
          outcome: "refused",
          refusal: authorized.failure.refusal,
          finishedAt: isoAt(yield* Clock.currentTimeMillis),
        });
        return {
          executionId: request.executionId,
          ok: false,
          failure: authorized.failure.detail,
          refusal: authorized.failure.refusal,
        } satisfies TessCallerDeviceRemoteResult;
      }
      if (request.quarantined === true) {
        return {
          executionId: request.executionId,
          ok: false,
          failure: "Quarantined input cannot execute a device tool.",
          refusal: "quarantined",
        } satisfies TessCallerDeviceRemoteResult;
      }
      if (request.authorizationOnly === true) {
        return {
          executionId: request.executionId,
          ok: true,
        } satisfies TessCallerDeviceRemoteResult;
      }
      const host = authorized.success;
      const stop = yield* Deferred.make<void>();
      const use: TessCallerDeviceUse = {
        useId,
        hostEnvironmentId: request.hostEnvironmentId,
        hostLabel: host.label,
        operation: request.operation,
        summary: auditBase.summary,
        startedAt: auditBase.startedAt,
      };
      yield* Ref.update(activeRef, (current) => new Map(current).set(useId, { use, stop }));
      const stillGranted = yield* hasGrant(request);
      if (stillGranted) yield* publish("use_started", useId);

      type Outcome =
        | { readonly _tag: "ran"; readonly result: TessCallerDeviceRunResult }
        | { readonly _tag: "stopped" }
        | { readonly _tag: "timeout" };
      const outcome: Outcome = yield* (
        stillGranted
          ? Effect.raceFirst(
              run(request).pipe(
                Effect.map((result): Outcome => ({ _tag: "ran", result })),
                Effect.timeoutOrElse({
                  duration: Duration.millis(request.timeoutMs),
                  orElse: () => Effect.succeed<Outcome>({ _tag: "timeout" }),
                }),
              ),
              Deferred.await(stop).pipe(Effect.as<Outcome>({ _tag: "stopped" })),
            )
          : Effect.succeed<Outcome>({ _tag: "stopped" })
      ).pipe(
        Effect.ensuring(
          Ref.update(activeRef, (current) => {
            const next = new Map(current);
            next.delete(useId);
            return next;
          }),
        ),
      );

      const finishedAt = isoAt(yield* Clock.currentTimeMillis);
      const response: TessCallerDeviceRemoteResult =
        outcome._tag === "ran"
          ? {
              executionId: request.executionId,
              ok: outcome.result.ok,
              useId,
              ...(outcome.result.outputJson !== undefined
                ? { outputJson: outcome.result.outputJson }
                : {}),
              ...(outcome.result.toolError !== undefined
                ? { toolError: outcome.result.toolError }
                : {}),
              ...(outcome.result.attestation !== undefined
                ? { attestation: outcome.result.attestation }
                : {}),
              ...(outcome.result.failure !== undefined ? { failure: outcome.result.failure } : {}),
              ...(outcome.result.ok
                ? {}
                : { refusal: outcome.result.refusal ?? ("execution_failed" as const) }),
            }
          : {
              executionId: request.executionId,
              ok: false,
              useId,
              refusal: outcome._tag,
              failure:
                outcome._tag === "stopped"
                  ? "The owner stopped Tess from using this device."
                  : "The device did not finish in time.",
            };
      yield* appendAudit({
        ...auditBase,
        hostLabel: host.label,
        outcome:
          outcome._tag === "stopped"
            ? "stopped"
            : outcome._tag === "timeout" || !response.ok
              ? "failed"
              : "completed",
        ...(response.refusal !== undefined ? { refusal: response.refusal } : {}),
        finishedAt,
      });
      yield* publish(outcome._tag === "stopped" ? "use_stopped" : "use_finished", useId);
      return response;
    });

    const events: Stream.Stream<TessCallerDeviceEvent> = Stream.unwrap(
      Effect.gen(function* () {
        const snapshot = yield* state;
        const first: TessCallerDeviceEvent = { type: "state", reason: "snapshot", state: snapshot };
        return Stream.concat(Stream.succeed(first), Stream.fromPubSub(changes));
      }),
    );

    return TessCallerDeviceGrants.of({
      state,
      grant,
      revoke,
      stop: stopUse,
      events,
      execute,
    });
  }),
);
