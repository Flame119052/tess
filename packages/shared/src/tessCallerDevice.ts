import type {
  TessCallerDeviceOperation,
  TessCallerDeviceRoute,
  TessCallerOwnerAuthenticationMethod,
  TessCallingDeviceCapabilities,
  TessDeviceRouteDecision,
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

/** Operations bound to the owner's body: mic, speakers, face, fingerprint. They run where the owner is. */
const OWNER_BOUND_OPERATIONS: ReadonlySet<TessCallerDeviceOperation> = new Set([
  "voice_input",
  "tts_output",
  "face_verify",
  "biometric_verify",
]);

/**
 * Picks the machine for one device-bound tool call. Advertised capabilities only route; the
 * caller's own server still decides whether the use is allowed. When the caller is chosen and
 * then refuses or is unreachable, the call fails — it never quietly borrows the host's device.
 */
export function chooseTessToolDevice(input: {
  readonly operation: TessCallerDeviceOperation;
  /** The tool acts on the owner's own screen or browser. Owner-bound operations always do. */
  readonly userSurface?: boolean;
  readonly hostEnvironmentId: string;
  readonly hostDevice: TessCallingDeviceCapabilities;
  readonly callingDevice?: TessCallingDeviceCapabilities | undefined;
}): TessDeviceRouteDecision {
  const { operation, callingDevice } = input;
  const callerEnvironmentId = callingDevice?.environmentId;
  if (callerEnvironmentId !== undefined && callerEnvironmentId === input.hostEnvironmentId) {
    return { operation, target: "host", reason: "caller_is_host" };
  }
  const callerCan =
    callerEnvironmentId !== undefined &&
    callingDevice !== undefined &&
    capabilityForOperation(callingDevice, operation);
  const hostCan = capabilityForOperation(input.hostDevice, operation);
  const userSurface = input.userSurface === true || OWNER_BOUND_OPERATIONS.has(operation);
  if (callerCan && userSurface) {
    return { operation, target: "caller", reason: "user_surface", callerEnvironmentId };
  }
  if (hostCan) return { operation, target: "host", reason: "host_has_device" };
  if (callerCan) {
    return { operation, target: "caller", reason: "host_lacks_device", callerEnvironmentId };
  }
  return { operation, target: "unavailable", reason: "no_device" };
}

/**
 * The owner-proof order on a caller. Phones prove with Face ID and fall back to the device
 * passcode only when no biometric is enrolled; a passcode never stands in for a failed face.
 */
export function callerOwnerProofOrder(
  device: TessCallingDeviceCapabilities,
): ReadonlyArray<TessCallerOwnerAuthenticationMethod> {
  const declared = new Set(device.ownerAuthenticationMethods ?? []);
  if (device.face === true) declared.add("face");
  if (device.touchId) declared.add("touchid");
  if (device.platformBiometric === true) declared.add("platform_biometric");
  const biometric = (["face", "touchid", "platform_biometric"] as const).filter((method) =>
    declared.has(method),
  );
  if (biometric.length > 0) return biometric;
  return declared.has("device_passcode") ? ["device_passcode"] : [];
}

/**
 * A desktop client runs beside its own machine's server, so it can name that machine and lend its
 * desktop devices. Biometric flags stay the client's own: marking face here would make the host
 * wait for the client to relay a proof instead of asking the machine over the signed bridge.
 */
export const withCallingMachine = (
  client: TessCallingDeviceCapabilities,
  machine: TessCallingDeviceCapabilities,
): TessCallingDeviceCapabilities => ({
  ...client,
  ...(machine.environmentId !== undefined ? { environmentId: machine.environmentId } : {}),
  screen: client.screen === true || machine.screen === true,
  computerUse: client.computerUse === true || machine.computerUse === true,
  pairedBrowser: client.pairedBrowser === true || machine.pairedBrowser === true,
});
