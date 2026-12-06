import { assert, describe, it } from "vite-plus/test";

import type { TessCallingDeviceCapabilities } from "@t3tools/contracts";

import {
  callerDeviceHasOperation,
  callerOwnerProofOrder,
  chooseTessCallerDeviceRoute,
  chooseTessToolDevice,
  resolveCallerDeviceTrust,
  withCallingMachine,
} from "./tessCallerDevice.ts";

const imacCaller: TessCallingDeviceCapabilities = {
  microphone: true,
  camera: true,
  touchId: true,
  platformPasskey: true,
  hardwarePasskey: true,
  speakers: true,
  face: true,
  platformBiometric: true,
  screen: false,
  computerUse: false,
  pairedBrowser: false,
};

const capabilitylessCaller: TessCallingDeviceCapabilities = {
  microphone: false,
  camera: false,
  touchId: false,
  platformPasskey: false,
  hardwarePasskey: false,
  speakers: false,
  face: false,
  platformBiometric: false,
  screen: false,
  computerUse: false,
  pairedBrowser: false,
};

describe("tess caller-device routing", () => {
  it("does not match a different enrolled device by the caller's environment id", () => {
    const enrolled = [{ environmentId: "env-caller", deviceId: "device-caller", publicKey: "key" }];
    assert.isUndefined(
      resolveCallerDeviceTrust({
        enrolled,
        attestationDeviceId: "substituted-device",
        callingDeviceEnvironmentId: "env-caller",
      }),
    );
    assert.deepEqual(
      resolveCallerDeviceTrust({
        enrolled,
        attestationDeviceId: "device-caller",
        callingDeviceEnvironmentId: "env-caller",
      }),
      { trustedKey: "key", source: "enrolled" },
    );
  });
  it("keeps microphone, TTS, Glance, and Touch ID operations on the calling computer", () => {
    for (const operation of [
      "voice_input",
      "tts_output",
      "face_verify",
      "biometric_verify",
    ] as const) {
      assert.isTrue(callerDeviceHasOperation(imacCaller, operation));
      assert.equal(chooseTessCallerDeviceRoute({ operation, callingDevice: imacCaller }), "caller");
    }
  });

  it("uses another enrolled device before fallback authentication", () => {
    assert.equal(
      chooseTessCallerDeviceRoute({
        operation: "face_verify",
        callingDevice: capabilitylessCaller,
        otherEnrolledDevices: [imacCaller],
        fallbackAuthAvailable: true,
      }),
      "other_enrolled_device",
    );
  });

  it("uses fallback authentication before reporting a missing capability", () => {
    assert.equal(
      chooseTessCallerDeviceRoute({
        operation: "biometric_verify",
        callingDevice: capabilitylessCaller,
        fallbackAuthAvailable: true,
      }),
      "fallback_auth",
    );
    assert.equal(
      chooseTessCallerDeviceRoute({
        operation: "biometric_verify",
        callingDevice: capabilitylessCaller,
        fallbackAuthAvailable: false,
      }),
      "unavailable",
    );
  });
});

const sensorlessVps: TessCallingDeviceCapabilities = {
  ...capabilitylessCaller,
  environmentId: "env-vps",
  platform: "linux",
};

const imacHost: TessCallingDeviceCapabilities = {
  ...imacCaller,
  screen: true,
  computerUse: true,
  pairedBrowser: true,
  environmentId: "env-imac",
};

const imacWithScreen: TessCallingDeviceCapabilities = {
  ...imacHost,
  environmentId: "env-imac",
};

const phoneCaller: TessCallingDeviceCapabilities = {
  ...capabilitylessCaller,
  microphone: true,
  speakers: true,
  camera: true,
  face: true,
  platform: "ios",
  environmentId: "env-phone",
  ownerAuthenticationMethods: ["face", "device_passcode"],
};

describe("tess tool device choice", () => {
  it("runs the owner's screen and browser tools on the caller when a sensorless host is called", () => {
    for (const operation of ["screen_observe", "computer_use", "browser_use"] as const) {
      assert.deepEqual(
        chooseTessToolDevice({
          operation,
          userSurface: true,
          hostEnvironmentId: "env-vps",
          hostDevice: sensorlessVps,
          callingDevice: imacWithScreen,
        }),
        { operation, target: "caller", reason: "user_surface", callerEnvironmentId: "env-imac" },
      );
    }
  });

  it("keeps mic, speakers, face and Touch ID with the owner even when the host has them", () => {
    for (const operation of [
      "voice_input",
      "tts_output",
      "face_verify",
      "biometric_verify",
    ] as const) {
      assert.equal(
        chooseTessToolDevice({
          operation,
          hostEnvironmentId: "env-imac",
          hostDevice: imacHost,
          callingDevice: { ...imacCaller, environmentId: "env-macbook" },
        }).target,
        "caller",
      );
    }
  });

  it("borrows the caller only for a device the host lacks when the tool is not the owner's surface", () => {
    assert.deepEqual(
      chooseTessToolDevice({
        operation: "computer_use",
        hostEnvironmentId: "env-vps",
        hostDevice: sensorlessVps,
        callingDevice: imacWithScreen,
      }),
      {
        operation: "computer_use",
        target: "caller",
        reason: "host_lacks_device",
        callerEnvironmentId: "env-imac",
      },
    );
    assert.deepEqual(
      chooseTessToolDevice({
        operation: "computer_use",
        hostEnvironmentId: "env-imac",
        hostDevice: imacHost,
        callingDevice: phoneCaller,
      }),
      { operation: "computer_use", target: "host", reason: "host_has_device" },
    );
  });

  it("runs locally when the caller is the host, and never routes to a caller without an environment", () => {
    assert.equal(
      chooseTessToolDevice({
        operation: "screen_observe",
        userSurface: true,
        hostEnvironmentId: "env-imac",
        hostDevice: imacHost,
        callingDevice: imacWithScreen,
      }).reason,
      "caller_is_host",
    );
    const { environmentId: _dropped, ...browserOnly } = imacWithScreen;
    assert.deepEqual(
      chooseTessToolDevice({
        operation: "screen_observe",
        userSurface: true,
        hostEnvironmentId: "env-vps",
        hostDevice: sensorlessVps,
        callingDevice: browserOnly,
      }),
      { operation: "screen_observe", target: "unavailable", reason: "no_device" },
    );
  });
});

describe("caller owner proof order", () => {
  it("uses Face ID on a phone and keeps the passcode for phones with no biometric", () => {
    assert.deepEqual(callerOwnerProofOrder(phoneCaller), ["face"]);
    assert.deepEqual(
      callerOwnerProofOrder({
        ...capabilitylessCaller,
        platform: "android",
        ownerAuthenticationMethods: ["device_passcode"],
      }),
      ["device_passcode"],
    );
    assert.deepEqual(callerOwnerProofOrder(imacCaller), ["face", "touchid", "platform_biometric"]);
  });
});

describe("calling machine merge", () => {
  it("names the client's machine and lends its desktop devices, not its biometrics", () => {
    const client: TessCallingDeviceCapabilities = {
      microphone: true,
      speakers: true,
      camera: false,
      face: false,
      touchId: false,
      platformBiometric: false,
      platformPasskey: true,
      hardwarePasskey: false,
    };
    const machine: TessCallingDeviceCapabilities = {
      microphone: false,
      camera: true,
      face: true,
      touchId: true,
      platformBiometric: true,
      platformPasskey: true,
      hardwarePasskey: false,
      screen: true,
      computerUse: true,
      pairedBrowser: true,
      environmentId: "env-imac",
    };
    const merged = withCallingMachine(client, machine);
    assert.strictEqual(merged.environmentId, "env-imac");
    assert.isTrue(merged.screen && merged.computerUse && merged.pairedBrowser);
    assert.isTrue(merged.microphone);
    assert.isFalse(merged.face || merged.camera || merged.touchId || merged.platformBiometric);
    assert.strictEqual(
      chooseTessToolDevice({
        operation: "screen_observe",
        userSurface: true,
        hostEnvironmentId: "env-vps",
        hostDevice: { ...client, microphone: false },
        callingDevice: merged,
      }).target,
      "caller",
    );
  });
});
