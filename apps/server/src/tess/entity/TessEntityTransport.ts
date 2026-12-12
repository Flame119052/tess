// oxlint-disable effecttsgo/effect-fn-opportunity -- the transport methods share one small schema-checked post helper.
import {
  TESS_ENTITY_PEER_ACTIVATE_PATH,
  TESS_ENTITY_PEER_CHANGES_PATH,
  TESS_ENTITY_PEER_CHANGES_SINCE_PATH,
  TESS_ENTITY_PEER_DEACTIVATE_PATH,
  TESS_ENTITY_PEER_HEARTBEAT_PATH,
  TESS_ENTITY_PEER_LEASE_PATH,
  TESS_ENTITY_PEER_MEMBERSHIP_PATH,
  TESS_ENTITY_PEER_MERGE_OFFLINE_PATH,
  TESS_ENTITY_PEER_MACHINE_SETUP_PATH,
  TESS_ENTITY_PEER_PIN_PATH,
  TESS_ENTITY_PEER_SECRET_HANDOFF_PATH,
  TESS_ENTITY_PEER_SECRET_HANDOFF_PREPARE_PATH,
  TESS_ENTITY_PEER_SNAPSHOT_PATH,
  TessEntityAck,
  type TessEntityActivateRequest,
  type TessEntityAppendChangesRequest,
  type TessEntityChange,
  type TessEntityChangesSinceResponse,
  TessEntityChangesSinceResponse as TessEntityChangesSinceResponseSchema,
  type TessEntityDeactivateRequest,
  type TessEntityHeartbeat,
  type TessEntityHost,
  type TessEntityInstallSnapshotRequest,
  type TessEntityLease,
  type TessEntityPin,
  type TessEntitySecretHandoffPrepareResponse,
  TessEntitySignedSecretHandoffPrepareResponse,
  type TessEntitySecretHandoffRequest,
  type TessEntityMembership,
  type TessEntityOfflineMergeBatch,
  type TessEntityMergeOfflineResponse,
  TessEntityMergeOfflineResponse as TessEntityMergeOfflineResponseSchema,
  type TessEntityPeerMachineSetupRequest,
  type TessEntityPeerMachineSetupResponse,
  TessEntityPeerMachineSetupResponse as TessEntityPeerMachineSetupResponseSchema,
  type TessEntitySnapshot,
  type TessEntityWriteLeaseResponse,
  type TessEntityWriteMembershipResponse,
  TessEntityWriteMembershipResponse as TessEntityWriteMembershipResponseSchema,
  TessEntityWriteLeaseResponse as TessEntityWriteLeaseResponseSchema,
  type TessEntityWritePinResponse,
  TessEntityWritePinResponse as TessEntityWritePinResponseSchema,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import * as PeerLinks from "../../peer/PeerLinks.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as IdentityVerification from "../../identity/IdentityVerificationService.ts";
import { secretHandoffPreparePayload, signEntityPeerRequest } from "./peerProof.ts";

const decodePeerRefusal = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      error: Schema.optionalKey(Schema.Unknown),
      message: Schema.optionalKey(Schema.Unknown),
    }),
  ),
);

export class TessEntityTransportError extends Schema.TaggedError<
  TessEntityTransportError,
  { readonly brand: unique symbol }
>()("TessEntityTransportError", {
  hostId: Schema.String,
  operation: Schema.String,
  detail: Schema.String,
  /**
   * The peer sent an HTTP response. A refusal still proves the URL answered;
   * the entity service counts it reachable only for a bounded repair window.
   */
  answered: Schema.optionalKey(Schema.Boolean),
}) {
  override get message(): string {
    return `Tess entity ${this.operation} to ${this.hostId} failed: ${this.detail}`;
  }
}

export interface TessEntityTransportShape {
  readonly heartbeat: (
    target: TessEntityHost,
    heartbeat: TessEntityHeartbeat,
  ) => Effect.Effect<
    { readonly receivedAtMs: number; readonly processingMs: number },
    TessEntityTransportError
  >;
  readonly writeLease: (
    target: TessEntityHost,
    lease: TessEntityLease,
  ) => Effect.Effect<TessEntityWriteLeaseResponse, TessEntityTransportError>;
  readonly writePin: (
    target: TessEntityHost,
    pin: TessEntityPin,
  ) => Effect.Effect<TessEntityWritePinResponse, TessEntityTransportError>;
  readonly writeMembership: (
    target: TessEntityHost,
    membership: TessEntityMembership,
  ) => Effect.Effect<TessEntityWriteMembershipResponse, TessEntityTransportError>;
  readonly installSnapshot: (
    target: TessEntityHost,
    snapshot: TessEntitySnapshot,
  ) => Effect.Effect<void, TessEntityTransportError>;
  readonly appendChanges: (
    target: TessEntityHost,
    changes: ReadonlyArray<TessEntityChange>,
  ) => Effect.Effect<void, TessEntityTransportError>;
  readonly changesSince: (
    target: TessEntityHost,
    sequence: number,
  ) => Effect.Effect<TessEntityChangesSinceResponse, TessEntityTransportError>;
  readonly mergeOfflineChanges: (
    target: TessEntityHost,
    batch: TessEntityOfflineMergeBatch,
  ) => Effect.Effect<TessEntityMergeOfflineResponse, TessEntityTransportError>;
  readonly activate: (
    target: TessEntityHost,
    request: TessEntityActivateRequest,
  ) => Effect.Effect<void, TessEntityTransportError>;
  readonly deactivate: (
    target: TessEntityHost,
    request: TessEntityDeactivateRequest,
  ) => Effect.Effect<void, TessEntityTransportError>;
  readonly prepareSecretHandoff: (
    target: TessEntityHost,
  ) => Effect.Effect<TessEntitySecretHandoffPrepareResponse, TessEntityTransportError>;
  readonly receiveSecretHandoff: (
    target: TessEntityHost,
    request: TessEntitySecretHandoffRequest,
  ) => Effect.Effect<void, TessEntityTransportError>;
  readonly machineSetup: (
    target: TessEntityHost,
    request: TessEntityPeerMachineSetupRequest,
  ) => Effect.Effect<TessEntityPeerMachineSetupResponse, TessEntityTransportError>;
}

export class TessEntityTransport extends Context.Service<
  TessEntityTransport,
  TessEntityTransportShape
>()("t3/tess/entity/TessEntityTransport") {}

const unavailable = (host: TessEntityHost, operation: string, detail: string, answered = false) =>
  new TessEntityTransportError({
    hostId: host.hostId,
    operation,
    detail,
    ...(answered ? { answered: true } : {}),
  });

export const layerHttp = Layer.effect(
  TessEntityTransport,
  Effect.gen(function* () {
    const links = yield* PeerLinks.PeerLinks;
    const client = yield* HttpClient.HttpClient;
    const environment = yield* ServerEnvironment.ServerEnvironment;
    const identity = yield* IdentityVerification.IdentityVerificationService;
    const proofContext = yield* Effect.context<
      ServerEnvironment.ServerEnvironment | IdentityVerification.IdentityVerificationService
    >();

    const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

    const post = Effect.fn("TessEntityTransport.post")(
      <A>(
        operation: string,
        target: TessEntityHost,
        path: string,
        body: unknown,
        decode: Schema.Decoder<A>,
      ): Effect.Effect<A, TessEntityTransportError> =>
        Effect.gen(function* () {
          if (target.environmentId === null) {
            return yield* unavailable(target, operation, "The host has no linked environment id.");
          }
          const resolved = yield* links
            .resolve(target.environmentId)
            .pipe(Effect.mapError((error) => unavailable(target, operation, error.message)));
          const baseUrl = resolved.url.replace(/\/$/, "");
          const encodedBody = yield* encodeJson(body).pipe(
            Effect.mapError(() =>
              unavailable(target, operation, "The request could not be encoded as JSON."),
            ),
          );
          const peerProof = yield* signEntityPeerRequest(
            path,
            target.environmentId,
            encodedBody,
          ).pipe(
            Effect.provide(proofContext),
            Effect.mapError(() =>
              unavailable(target, operation, "This machine could not sign the peer request."),
            ),
          );
          const response = yield* client
            .execute(
              HttpClientRequest.post(`${baseUrl}${path}`).pipe(
                HttpClientRequest.setHeaders({
                  ...peerProof,
                  accept: "application/json",
                  authorization: `Bearer ${resolved.token}`,
                }),
                HttpClientRequest.setBody(HttpBody.text(encodedBody, "application/json")),
              ),
            )
            .pipe(Effect.mapError((error) => unavailable(target, operation, error.message)));
          const text = yield* response.text.pipe(
            Effect.mapError((error) => unavailable(target, operation, error.message, true)),
          );
          if (response.status === 401 || response.status === 403) {
            const refusal = yield* decodePeerRefusal(text).pipe(Effect.option);
            const fields = Option.getOrUndefined(refusal);
            const detail =
              [fields?.message, fields?.error]
                .find(
                  (value): value is string => typeof value === "string" && value.trim().length > 0,
                )
                ?.trim() ?? "The peer rejected the linked-environment credential.";
            return yield* unavailable(target, operation, detail.slice(0, 240), true);
          }
          if (response.status < 200 || response.status >= 300) {
            return yield* unavailable(
              target,
              operation,
              `HTTP ${response.status}: ${text.slice(0, 240)}`,
              true,
            );
          }
          return yield* Schema.decodeEffect(Schema.fromJsonString(decode))(text).pipe(
            Effect.mapError(() =>
              unavailable(target, operation, "The peer answered in an unexpected shape.", true),
            ),
          );
        }).pipe(Effect.withSpan(`TessEntityTransport.${operation}`)),
    );

    const ack = (operation: string, target: TessEntityHost, path: string, body: unknown) =>
      post(operation, target, path, body, TessEntityAck).pipe(Effect.asVoid);

    return TessEntityTransport.of({
      heartbeat: (target, heartbeat) =>
        post(
          "heartbeat",
          target,
          TESS_ENTITY_PEER_HEARTBEAT_PATH,
          heartbeat,
          // Older peers omit processingMs; treat it as zero so mixed versions keep heartbeating.
          Schema.Struct({
            receivedAtMs: Schema.Int,
            processingMs: Schema.optionalKey(Schema.Int),
          }),
        ).pipe(Effect.map((receipt) => ({ ...receipt, processingMs: receipt.processingMs ?? 0 }))),
      writeLease: (target, lease) =>
        post(
          "writeLease",
          target,
          TESS_ENTITY_PEER_LEASE_PATH,
          { lease },
          TessEntityWriteLeaseResponseSchema,
        ),
      writePin: (target, pin) =>
        post(
          "writePin",
          target,
          TESS_ENTITY_PEER_PIN_PATH,
          { pin },
          TessEntityWritePinResponseSchema,
        ),
      writeMembership: (target, membership) =>
        post(
          "writeMembership",
          target,
          TESS_ENTITY_PEER_MEMBERSHIP_PATH,
          { membership },
          TessEntityWriteMembershipResponseSchema,
        ),
      installSnapshot: (target, snapshot) =>
        ack("installSnapshot", target, TESS_ENTITY_PEER_SNAPSHOT_PATH, {
          snapshot,
        } satisfies TessEntityInstallSnapshotRequest),
      appendChanges: (target, changes) =>
        ack("appendChanges", target, TESS_ENTITY_PEER_CHANGES_PATH, {
          changes,
        } satisfies TessEntityAppendChangesRequest),
      changesSince: (target, sequence) =>
        post(
          "changesSince",
          target,
          TESS_ENTITY_PEER_CHANGES_SINCE_PATH,
          { sequence },
          TessEntityChangesSinceResponseSchema,
        ),
      mergeOfflineChanges: (target, batch) =>
        post(
          "mergeOfflineChanges",
          target,
          TESS_ENTITY_PEER_MERGE_OFFLINE_PATH,
          { batch },
          TessEntityMergeOfflineResponseSchema,
        ),
      activate: (target, request) =>
        ack("activate", target, TESS_ENTITY_PEER_ACTIVATE_PATH, request),
      deactivate: (target, request) =>
        ack("deactivate", target, TESS_ENTITY_PEER_DEACTIVATE_PATH, request),
      prepareSecretHandoff: Effect.fn("TessEntityTransport.prepareSecretHandoff")(
        function* (target) {
          const response = yield* post(
            "prepareSecretHandoff",
            target,
            TESS_ENTITY_PEER_SECRET_HANDOFF_PREPARE_PATH,
            {},
            TessEntitySignedSecretHandoffPrepareResponse,
          );
          const receiver = target.environmentId;
          const enrolled = yield* identity.enrolledDevices;
          const pinned = enrolled.find((device) => device.environmentId === receiver);
          const sender = yield* environment.getEnvironmentId;
          if (
            receiver === null ||
            pinned === undefined ||
            !IdentityVerification.verifyDevicePayloadSignature({
              payload: secretHandoffPreparePayload(response, sender, receiver),
              signature: response.signature,
              deviceId: pinned.deviceId,
              publicKey: pinned.publicKey,
            })
          ) {
            return yield* unavailable(
              target,
              "prepareSecretHandoff",
              "The peer did not sign the handoff with its enrolled device key.",
            );
          }
          return { handoffId: response.handoffId, publicKey: response.publicKey };
        },
      ),
      receiveSecretHandoff: (target, request) =>
        ack("receiveSecretHandoff", target, TESS_ENTITY_PEER_SECRET_HANDOFF_PATH, request),
      machineSetup: (target, request) =>
        post(
          "machineSetup",
          target,
          TESS_ENTITY_PEER_MACHINE_SETUP_PATH,
          request,
          TessEntityPeerMachineSetupResponseSchema,
        ),
    });
  }),
);
