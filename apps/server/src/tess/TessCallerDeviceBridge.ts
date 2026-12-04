import {
  EnvironmentId,
  TESS_ENTITY_PEER_DEVICE_EXECUTE_PATH,
  TessEntityPeerDeviceExecuteResult,
  type IdentityEnrolledDevice,
  type TessCallerDeviceExecutionRequest,
  type TessCallerDeviceExecutionResult,
  type TessCallerDeviceOperation,
  type TessCallingDeviceCapabilities,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import { callerDeviceHasOperation } from "@t3tools/shared/tessCallerDevice";
import * as IdentityVerification from "../identity/IdentityVerificationService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";

export interface EnrolledDeviceCandidate {
  readonly device: IdentityEnrolledDevice;
  readonly environmentId: string;
  readonly label: string;
}

const decodeExecutionResult = Schema.decodeEffect(
  Schema.fromJsonString(TessEntityPeerDeviceExecuteResult),
);
const decodeEnvironmentId = Schema.decodeOption(EnvironmentId);

/** The Tess device operations this bridge can carry to another machine. */
const BRIDGED_OPERATIONS: ReadonlySet<TessCallerDeviceOperation> = new Set([
  "face_verify",
  "biometric_verify",
]);

/**
 * Routes a device-bound operation (face or Touch ID proof today) to another machine the
 * owner enrolled at pairing. The call travels over the authenticated peer link, the peer
 * runs its own identity helper locally — no raw media or biometric material crosses the
 * wire — and the answer is a signed attestation checked against the enrolled device key.
 */
export class TessCallerDeviceBridge extends Context.Service<
  TessCallerDeviceBridge,
  {
    /**
     * Enrolled devices, other than the calling one, that said they can run `operation`.
     * Reachability is only known when the peer link resolves at execute time.
     */
    readonly candidatesFor: (
      operation: TessCallerDeviceOperation,
      callingDevice?: TessCallingDeviceCapabilities | undefined,
    ) => Effect.Effect<ReadonlyArray<EnrolledDeviceCandidate>>;
    /** Runs an execution request on the enrolled device's host over its peer link. */
    readonly executeOnDevice: (input: {
      readonly environmentId: string;
      readonly request: TessCallerDeviceExecutionRequest;
    }) => Effect.Effect<TessCallerDeviceExecutionResult | null>;
  }
>()("t3/tess/TessCallerDeviceBridge") {}

export const layer = Layer.effect(
  TessCallerDeviceBridge,
  Effect.gen(function* () {
    const identity = yield* IdentityVerification.IdentityVerificationService;
    const links = yield* PeerLinks.PeerLinks;
    const client = yield* HttpClient.HttpClient;
    const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

    const candidatesFor = Effect.fn("TessCallerDeviceBridge.candidatesFor")(function* (
      operation: TessCallerDeviceOperation,
      callingDevice?: TessCallingDeviceCapabilities | undefined,
    ) {
      if (!BRIDGED_OPERATIONS.has(operation)) return [] as ReadonlyArray<EnrolledDeviceCandidate>;
      const enrolled = yield* identity.enrolledDevices;
      const candidates: EnrolledDeviceCandidate[] = [];
      for (const device of enrolled) {
        if (device.environmentId === undefined) continue;
        if (
          callingDevice?.environmentId !== undefined &&
          device.environmentId === callingDevice.environmentId
        ) {
          continue;
        }
        const capabilities = {
          microphone: false,
          camera: false,
          touchId: false,
          platformPasskey: false,
          hardwarePasskey: false,
          face: device.operations.includes("face_verify"),
          platformBiometric: device.operations.includes("biometric_verify"),
        } satisfies TessCallingDeviceCapabilities;
        if (!callerDeviceHasOperation(capabilities, operation)) continue;
        candidates.push({ device, environmentId: device.environmentId, label: device.label });
      }
      return candidates;
    });

    const executeOnDevice = Effect.fn("TessCallerDeviceBridge.executeOnDevice")(function* (input: {
      readonly environmentId: string;
      readonly request: TessCallerDeviceExecutionRequest;
    }) {
      if (!BRIDGED_OPERATIONS.has(input.request.operation)) return null;
      const environmentId = decodeEnvironmentId(input.environmentId);
      if (Option.isNone(environmentId)) return null;
      const resolved = yield* links.resolve(environmentId.value).pipe(Effect.option);
      if (Option.isNone(resolved)) return null;
      const baseUrl = resolved.value.url.replace(/\/$/, "");
      const encodedBody = yield* encodeJson(input.request).pipe(Effect.orElseSucceed(() => null));
      if (encodedBody === null) return null;
      const response = yield* client
        .execute(
          HttpClientRequest.post(`${baseUrl}${TESS_ENTITY_PEER_DEVICE_EXECUTE_PATH}`).pipe(
            HttpClientRequest.setHeaders({
              accept: "application/json",
              authorization: `Bearer ${resolved.value.token}`,
            }),
            HttpClientRequest.setBody(HttpBody.text(encodedBody, "application/json")),
          ),
        )
        .pipe(Effect.timeout(130_000), Effect.option);
      if (Option.isNone(response) || response.value.status !== 200) return null;
      const text = yield* response.value.text.pipe(Effect.orElseSucceed(() => null));
      if (text === null) return null;
      return yield* decodeExecutionResult(text).pipe(Effect.orElseSucceed(() => null));
    });

    return TessCallerDeviceBridge.of({ candidatesFor, executeOnDevice });
  }),
);
