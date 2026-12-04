import { assert, describe, it } from "vite-plus/test";

import type { TessCallingDeviceCapabilities } from "@t3tools/contracts";

import { callerDeviceHasOperation, chooseTessCallerDeviceRoute } from "./tessCallerDevice.ts";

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
