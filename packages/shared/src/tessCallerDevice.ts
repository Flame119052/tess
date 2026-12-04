import type {
  TessCallerDeviceOperation,
  TessCallerDeviceRoute,
  TessCallingDeviceCapabilities,
} from "@t3tools/contracts";

const capabilityForOperation = (
  device: TessCallingDeviceCapabilities,
  operation: TessCallerDeviceOperation,
) => {
  switch (operation) {
    case "voice_input":
      return device.microphone;
    case "tts_output":
      return device.speakers === true;
    case "face_verify":
      return device.face === true || (device.face === undefined && device.camera === true);
    case "biometric_verify":
      return device.touchId === true || device.platformBiometric === true;
    case "screen_observe":
      return device.screen === true;
    case "computer_use":
      return device.computerUse === true;
    case "browser_use":
      return device.pairedBrowser === true;
  }
};

export const callerDeviceHasOperation = (
  device: TessCallingDeviceCapabilities,
  operation: TessCallerDeviceOperation,
) => capabilityForOperation(device, operation);

export function chooseTessCallerDeviceRoute(input: {
  readonly operation: TessCallerDeviceOperation;
  readonly callingDevice?: TessCallingDeviceCapabilities;
  readonly otherEnrolledDevices?: ReadonlyArray<TessCallingDeviceCapabilities>;
  readonly fallbackAuthAvailable?: boolean;
}): TessCallerDeviceRoute {
  if (
    input.callingDevice !== undefined &&
    capabilityForOperation(input.callingDevice, input.operation)
  ) {
    return "caller";
  }
  if (
    (input.otherEnrolledDevices ?? []).some((device) =>
      capabilityForOperation(device, input.operation),
    )
  ) {
    return "other_enrolled_device";
  }
  if (input.fallbackAuthAvailable === true) return "fallback_auth";
  return "unavailable";
}

export interface CallerDeviceTrust {
  readonly trustedKey: string;
  readonly source: "enrolled";
}

/**
 * Which public key a caller attestation is checked against. Only a device key enrolled
 * over an authenticated peer link at pairing may sign caller attestations; an unenrolled
 * caller has no trust path here and must use fallback authentication instead.
 */
export function resolveCallerDeviceTrust(input: {
  readonly attestationDeviceId?: string;
  readonly callingDeviceEnvironmentId?: string;
  readonly enrolled: ReadonlyArray<{
    readonly deviceId: string;
    readonly environmentId?: string;
    readonly publicKey: string;
  }>;
}): CallerDeviceTrust | undefined {
  const enrolledDevice = input.enrolled.find(
    (device) =>
      device.deviceId === input.attestationDeviceId ||
      (input.callingDeviceEnvironmentId !== undefined &&
        device.environmentId === input.callingDeviceEnvironmentId),
  );
  return enrolledDevice === undefined
    ? undefined
    : { trustedKey: enrolledDevice.publicKey, source: "enrolled" };
}
