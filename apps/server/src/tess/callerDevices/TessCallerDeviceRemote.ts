import {
  EnvironmentId,
  TESS_CALLER_DEVICES_PEER_EXECUTE_PATH,
  TessCallerDeviceError,
  TessCallerDeviceRemoteResult,
  tessCallerDeviceSigningPayload,
  type IdentityVerificationAttestation,
  type TessCallerDeviceOperation,
  type TessCallerDeviceRemoteRequest,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as IdentityVerification from "../../identity/IdentityVerificationService.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";

const DEFAULT_TIMEOUT_MS = 60_000;
/** The caller's own timeout runs first, so its typed answer wins over a dropped connection. */
const TRANSPORT_GRACE_MS = 10_000;

const decodeResult = Schema.decodeEffect(Schema.fromJsonString(TessCallerDeviceRemoteResult));
const encodeRequest = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeEnvironmentId = Schema.decodeOption(EnvironmentId);

export interface TessCallerDeviceRemoteInput {
  readonly callerEnvironmentId: string;
  readonly sessionId: string;
  readonly operation: TessCallerDeviceOperation;
  readonly action: string;
  readonly inputJson: string;
  readonly executionId?: string;
  readonly timeoutMs?: number;
  readonly authorizationOnly?: boolean;
  readonly confirmedAction?: string;
  readonly ownerProof?: IdentityVerificationAttestation;
}

/**
 * Host → caller over the existing peer link. Each request is signed with this host's device
 * key, the one the caller pinned at pairing, so the caller knows which host is asking before it
 * checks the owner's grant. No new transport: one authenticated POST, one typed answer.
 */
export class TessCallerDeviceRemote extends Context.Service<
  TessCallerDeviceRemote,
  {
    readonly run: (
      input: TessCallerDeviceRemoteInput,
    ) => Effect.Effect<TessCallerDeviceRemoteResult, TessCallerDeviceError>;
  }
>()("t3/tess/callerDevices/TessCallerDeviceRemote") {}

const unreachable = (detail: string) =>
  new TessCallerDeviceError({ refusal: "caller_unreachable", detail });

export const layer = Layer.effect(
  TessCallerDeviceRemote,
  Effect.gen(function* () {
    const identity = yield* IdentityVerification.IdentityVerificationService;
    const links = yield* PeerLinks.PeerLinks;
    const client = yield* HttpClient.HttpClient;
    const environment = yield* ServerEnvironment.ServerEnvironment;

    const run = Effect.fn("TessCallerDeviceRemote.run")(function* (
      input: TessCallerDeviceRemoteInput,
    ) {
      const callerId = decodeEnvironmentId(input.callerEnvironmentId);
      if (Option.isNone(callerId)) {
        return yield* new TessCallerDeviceError({
          refusal: "caller_missing",
          detail: "The calling computer did not name a linked environment.",
        });
      }
      const resolved = yield* links
        .resolve(callerId.value)
        .pipe(
          Effect.mapError(() =>
            unreachable("The calling computer is not reachable over its peer link."),
          ),
        );
      const descriptor = yield* environment.getDescriptor;
      const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      const unsigned: Omit<TessCallerDeviceRemoteRequest, "hostSignature"> = {
        executionId: input.executionId ?? `exec_${SecureRandom.uuidV4Unsafe()}`,
        sessionId: input.sessionId,
        operation: input.operation,
        action: input.action,
        inputJson: input.inputJson,
        timeoutMs,
        createdAt: DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis)),
        hostEnvironmentId: descriptor.environmentId,
        targetEnvironmentId: callerId.value,
        hostLabel: descriptor.label.slice(0, 160),
        ...(input.authorizationOnly !== undefined
          ? { authorizationOnly: input.authorizationOnly }
          : {}),
        ...(input.confirmedAction !== undefined ? { confirmedAction: input.confirmedAction } : {}),
        ...(input.ownerProof !== undefined ? { ownerProof: input.ownerProof } : {}),
      };
      const hostSignature = yield* identity
        .signDevicePayload(tessCallerDeviceSigningPayload(unsigned))
        .pipe(
          Effect.mapError(
            () =>
              // oxlint-disable-next-line t3code/require-error-cause -- Device transport errors can include signed requests and owner proofs.
              new TessCallerDeviceError({
                refusal: "execution_failed",
                detail: "This host could not sign the device request with its device key.",
              }),
          ),
        );
      const body = yield* encodeRequest({ ...unsigned, hostSignature }).pipe(
        Effect.mapError(
          () =>
            // oxlint-disable-next-line t3code/require-error-cause -- Device transport errors can include signed requests and owner proofs.
            new TessCallerDeviceError({
              refusal: "invalid_request",
              detail: "The device request could not be encoded.",
            }),
        ),
      );
      const response = yield* client
        .execute(
          HttpClientRequest.post(
            `${resolved.url.replace(/\/$/, "")}${TESS_CALLER_DEVICES_PEER_EXECUTE_PATH}`,
          ).pipe(
            HttpClientRequest.setHeaders({
              accept: "application/json",
              authorization: `Bearer ${resolved.token}`,
            }),
            HttpClientRequest.setBody(HttpBody.text(body, "application/json")),
          ),
        )
        .pipe(
          Effect.timeout(Duration.millis(timeoutMs + TRANSPORT_GRACE_MS)),
          Effect.mapError(() => unreachable("The calling computer did not answer.")),
        );
      if (response.status === 401 || response.status === 403) {
        return yield* new TessCallerDeviceError({
          refusal: "not_linked",
          detail: "The calling computer no longer accepts this host's peer link.",
        });
      }
      if (response.status !== 200) {
        return yield* unreachable(`The calling computer answered ${response.status}.`);
      }
      const text = yield* response.text.pipe(
        Effect.mapError(() => unreachable("The calling computer's answer was cut off.")),
      );
      return yield* decodeResult(text).pipe(
        Effect.mapError(
          () =>
            // oxlint-disable-next-line t3code/require-error-cause -- Decode errors can include the private device response.
            new TessCallerDeviceError({
              refusal: "execution_failed",
              detail: "The calling computer's answer could not be read.",
            }),
        ),
      );
    });

    return TessCallerDeviceRemote.of({ run });
  }),
);
