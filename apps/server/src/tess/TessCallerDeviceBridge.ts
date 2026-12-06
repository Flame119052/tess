import {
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

import { callerDeviceHasOperation } from "@t3tools/shared/tessCallerDevice";
import * as IdentityVerification from "../identity/IdentityVerificationService.ts";
import * as TessCallerDeviceRemote from "./callerDevices/TessCallerDeviceRemote.ts";

export interface EnrolledDeviceCandidate {
  readonly device: IdentityEnrolledDevice;
  readonly environmentId: string;
  readonly label: string;
}

/** The Tess device operations this bridge can carry to another machine. */
const BRIDGED_OPERATIONS: ReadonlySet<TessCallerDeviceOperation> = new Set([
  "face_verify",
  "biometric_verify",
]);

/**
 * Sends a face or Touch ID proof to another machine the owner paired, through the signed and
 * granted caller-device route. Only the signed attestation crosses the wire, never media.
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
    const remote = yield* TessCallerDeviceRemote.TessCallerDeviceRemote;

    const candidatesFor = Effect.fn("TessCallerDeviceBridge.candidatesFor")(function* (
      operation: TessCallerDeviceOperation,
      callingDevice?: TessCallingDeviceCapabilities | undefined,
    ) {
      if (!BRIDGED_OPERATIONS.has(operation)) return [] as ReadonlyArray<EnrolledDeviceCandidate>;
      const enrolled = yield* identity.enrolledDevices;
      const candidates: EnrolledDeviceCandidate[] = [];
      for (const device of enrolled) {
        if (device.environmentId === undefined) continue;
        // The calling client relays its own proof when it can; a plain browser on that machine
        // cannot, so its machine's server is still a candidate.
        if (
          callingDevice?.environmentId !== undefined &&
          device.environmentId === callingDevice.environmentId &&
          callerDeviceHasOperation(callingDevice, operation)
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
      const result = yield* remote
        .run({
          callerEnvironmentId: input.environmentId,
          sessionId: input.request.sessionId,
          operation: input.request.operation,
          action: input.request.action,
          inputJson: input.request.inputJson,
          executionId: input.request.executionId,
          timeoutMs: input.request.timeoutMs,
        })
        .pipe(Effect.option);
      return Option.getOrNull(result);
    });

    return TessCallerDeviceBridge.of({ candidatesFor, executeOnDevice });
  }),
);
