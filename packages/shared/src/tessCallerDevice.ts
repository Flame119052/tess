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
  /** The key the attestation must have been signed with, when one is pinned. */
  readonly trustedKey: string | undefined;
  /** "enrolled" when the key came from pairing, "session" for first-use pinning. */
  readonly source: "enrolled" | "session";
}

/**
 * Which public key a caller attestation is checked against. An enrolled device — one whose
 * key arrived over an authenticated peer link at pairing — is strict: the attestation's
 * claimed device id must match the enrolled record's key exactly. Otherwise the session's
 * advertised or previously-pinned key applies (trust on first use).
 */
export function resolveCallerDeviceTrust(input: {
  readonly attestationDeviceId?: string;
  readonly callingDeviceEnvironmentId?: string;
  readonly advertisedKey?: string;
  readonly sessionKey?: string;
  readonly enrolled: ReadonlyArray<{
    readonly deviceId: string;
    readonly environmentId?: string;
    readonly publicKey: string;
  }>;
}): CallerDeviceTrust {
  const enrolledDevice = input.enrolled.find(
    (device) =>
      device.deviceId === input.attestationDeviceId ||
      (input.callingDeviceEnvironmentId !== undefined &&
        device.environmentId === input.callingDeviceEnvironmentId),
  );
  if (enrolledDevice !== undefined) {
    return { trustedKey: enrolledDevice.publicKey, source: "enrolled" };
  }
  return { trustedKey: input.advertisedKey ?? input.sessionKey, source: "session" };
}
