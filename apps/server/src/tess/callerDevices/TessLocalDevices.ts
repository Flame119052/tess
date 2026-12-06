import type { TessCallerPlatform, TessCallingDeviceCapabilities } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as BrowserExtensionService from "../../browserExtension/BrowserExtensionService.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as IdentityVerification from "../../identity/IdentityVerificationService.ts";

/**
 * What this machine's own hardware can lend. A Tess host reads it to decide what it lacks; a
 * caller advertises it so a sensorless host knows what it may borrow.
 */
export class TessLocalDevices extends Context.Service<
  TessLocalDevices,
  { readonly probe: Effect.Effect<TessCallingDeviceCapabilities> }
>()("t3/tess/callerDevices/TessLocalDevices") {}

const platformFor = (nodePlatform: string): TessCallerPlatform =>
  nodePlatform === "darwin" ? "macos" : nodePlatform === "win32" ? "windows" : "linux";

/** A Linux box has a screen, speakers and a mic only when a desktop session is attached. */
const desktopSessionAttached = (input: {
  readonly platform: TessCallerPlatform;
  readonly display: string | undefined;
  readonly waylandDisplay: string | undefined;
}) =>
  input.platform !== "linux" ||
  (input.display ?? "").length > 0 ||
  (input.waylandDisplay ?? "").length > 0;

export const layer = Layer.effect(
  TessLocalDevices,
  Effect.gen(function* () {
    const identity = yield* IdentityVerification.IdentityVerificationService;
    const environment = yield* ServerEnvironment.ServerEnvironment;
    const extension = yield* Effect.serviceOption(BrowserExtensionService.BrowserExtensionService);
    const platform = platformFor(yield* HostProcess.Platform);
    const env = yield* HostProcess.Environment;
    const desktop = desktopSessionAttached({
      platform,
      display: env.DISPLAY,
      waylandDisplay: env.WAYLAND_DISPLAY,
    });

    const probe = Effect.gen(function* () {
      const environmentId = yield* environment.getEnvironmentId;
      const status = yield* identity.status.pipe(Effect.option);
      const deviceIdentity = yield* identity.deviceIdentity;
      const camera = Option.isSome(status) && status.value.cameraAvailable;
      const touchId = Option.isSome(status) && status.value.touchIdAvailable;
      const pairedBrowser = Option.isSome(extension)
        ? yield* extension.value.status.pipe(
            Effect.map((result) => result.browsers.length > 0),
            Effect.orElseSucceed(() => false),
          )
        : false;
      return {
        microphone: desktop,
        speakers: desktop,
        camera,
        face: camera,
        touchId,
        platformBiometric: touchId,
        platformPasskey: touchId,
        hardwarePasskey: false,
        screen: desktop,
        computerUse: desktop,
        pairedBrowser,
        ownerAuthenticationMethods: [
          ...(camera ? (["face"] as const) : []),
          ...(touchId ? (["touchid"] as const) : []),
        ],
        platform,
        environmentId,
        deviceId: deviceIdentity.deviceId,
        devicePublicKey: deviceIdentity.publicKey,
        deviceKeyStorage: deviceIdentity.keyStorage,
      } satisfies TessCallingDeviceCapabilities;
    }).pipe(Effect.withSpan("TessLocalDevices.probe"));

    return TessLocalDevices.of({ probe });
  }),
);

export const layerFixed = (device: TessCallingDeviceCapabilities) =>
  Layer.succeed(TessLocalDevices, TessLocalDevices.of({ probe: Effect.succeed(device) }));
