import { describe, expect, it } from "@effect/vitest";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- the host key must be a real P-256 key.
import * as NodeCrypto from "node:crypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  type IdentityEnrolledDevice,
  type TessCallerDeviceRemoteRequest,
  type TessCallingDeviceCapabilities,
  tessCallerDeviceSigningPayload,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../../config.ts";
import * as IdentityVerification from "../../identity/IdentityVerificationService.ts";
import * as TessCallerDeviceGrants from "./TessCallerDeviceGrants.ts";
import * as TessLocalDevices from "./TessLocalDevices.ts";

/** A real P-256 host key, so these tests verify the signatures production verifies. */
const makeHostKey = (environmentId: string) => {
  const pair = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = pair.publicKey.export({ format: "jwk" }) as { x: string; y: string };
  const publicKey = Buffer.concat([
    Buffer.from([4]),
    Buffer.from(jwk.x, "base64url"),
    Buffer.from(jwk.y, "base64url"),
  ]).toString("base64url");
  const deviceId = NodeCrypto.createHash("sha256")
    .update(Buffer.from(publicKey, "base64url"))
    .digest("base64url");
  const enrolled: IdentityEnrolledDevice = {
    deviceId,
    environmentId,
    label: "Tess VPS",
    algorithm: "ES256",
    publicKey,
    keyStorage: "software_file",
    enrolledAt: "2026-12-03T00:00:00.000Z",
    source: "pairing",
    operations: [],
  };
  const sign = (payload: string) =>
    NodeCrypto.sign("sha256", Buffer.from(payload), pair.privateKey).toString("base64url");
  return { deviceId, publicKey, enrolled, sign };
};

type HostKey = ReturnType<typeof makeHostKey>;

const imac: TessCallingDeviceCapabilities = {
  microphone: true,
  speakers: true,
  camera: true,
  face: true,
  touchId: false,
  platformBiometric: false,
  platformPasskey: false,
  hardwarePasskey: false,
  screen: true,
  computerUse: true,
  pairedBrowser: false,
  platform: "macos",
  environmentId: "env-imac",
};

const signedRequest = (
  host: HostKey,
  overrides: Partial<Omit<TessCallerDeviceRemoteRequest, "hostSignature">> = {},
): TessCallerDeviceRemoteRequest => {
  const unsigned = {
    executionId: `exec-${NodeCrypto.randomUUID()}`,
    sessionId: "session-1",
    operation: "screen_observe" as const,
    action: "screen_capture",
    inputJson: "{}",
    timeoutMs: 60_000,
    createdAt: "1970-01-01T00:00:00.000Z",
    hostEnvironmentId: host.enrolled.environmentId ?? "",
    hostLabel: "Tess VPS",
    targetEnvironmentId: "env-imac",
    ...overrides,
  };
  return {
    ...unsigned,
    hostSignature: {
      deviceId: host.deviceId,
      publicKey: host.publicKey,
      signature: host.sign(tessCallerDeviceSigningPayload(unsigned)),
    },
  };
};

const withGrants = <A, E, R>(
  options: {
    readonly hosts: ReadonlyArray<HostKey>;
    readonly device?: TessCallingDeviceCapabilities;
    readonly failGrantSave?: () => boolean;
  },
  body: (fixture: {
    readonly grants: TessCallerDeviceGrants.TessCallerDeviceGrants["Service"];
    readonly stateDir: string;
  }) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const context = yield* Layer.build(
      TessCallerDeviceGrants.layer.pipe(
        Layer.provide(TessLocalDevices.layerFixed(options.device ?? imac)),
        Layer.provide(
          Layer.mock(IdentityVerification.IdentityVerificationService)({
            enrolledDevices: Effect.succeed(options.hosts.map((host) => host.enrolled)),
          }),
        ),
        Layer.provideMerge(
          ServerConfig.layerTest(process.cwd(), { prefix: "tess-caller-grants-" }),
        ),
        Layer.provide(
          Layer.succeed(FileSystem.FileSystem, {
            ...fs,
            rename: (source, target) =>
              target.endsWith("/grants.json") && options.failGrantSave?.() === true
                ? Effect.fail(
                    PlatformError.systemError({
                      _tag: "PermissionDenied",
                      module: "FileSystem",
                      method: "rename",
                      pathOrDescriptor: target,
                    }),
                  )
                : fs.rename(source, target),
          }),
        ),
      ),
    );
    const grants = Context.get(context, TessCallerDeviceGrants.TessCallerDeviceGrants);
    const { stateDir } = Context.get(context, ServerConfig.ServerConfig);
    return yield* body({ grants, stateDir });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const ranScreen = (runs: Ref.Ref<number>) => () =>
  Ref.update(runs, (count) => count + 1).pipe(
    Effect.as({ ok: true, outputJson: '{"captured":true}' }),
  );

describe("TessCallerDeviceGrants", () => {
  it.effect("runs nothing until the owner allows this host this device, and audits both", () =>
    Effect.gen(function* () {
      const host = makeHostKey("env-vps");
      yield* withGrants({ hosts: [host] }, ({ grants, stateDir }) =>
        Effect.gen(function* () {
          const runs = yield* Ref.make(0);
          const refused = yield* grants.execute(signedRequest(host), ranScreen(runs));
          expect(refused).toMatchObject({ ok: false, refusal: "not_granted" });
          expect(yield* Ref.get(runs)).toBe(0);

          yield* grants.grant({ hostEnvironmentId: "env-vps", operations: ["screen_observe"] });
          const allowed = yield* grants.execute(signedRequest(host), ranScreen(runs));
          expect(allowed).toMatchObject({ ok: true, outputJson: '{"captured":true}' });
          expect(yield* Ref.get(runs)).toBe(1);

          // A grant covers only the devices named; the face camera stays closed.
          const face = yield* grants.execute(
            signedRequest(host, { operation: "face_verify", action: "delete_thread" }),
            ranScreen(runs),
          );
          expect(face).toMatchObject({ ok: false, refusal: "not_granted" });

          const state = yield* grants.state;
          expect(state.recentAudit.map((entry) => [entry.outcome, entry.refusal])).toEqual([
            ["refused", "not_granted"],
            ["completed", undefined],
            ["refused", "not_granted"],
          ]);
          const fs = yield* FileSystem.FileSystem;
          const auditLines = (yield* fs.readFileString(
            `${stateDir}/tess/caller-devices/audit.jsonl`,
          ))
            .trim()
            .split("\n");
          expect(auditLines).toHaveLength(3);
          // Metadata only: the tool output never reaches the audit log.
          expect(auditLines.join("\n")).not.toContain("captured");
        }),
      );
    }),
  );

  it.effect("never executes an authorization check or quarantined signed request", () =>
    Effect.gen(function* () {
      const host = makeHostKey("env-vps");
      yield* withGrants({ hosts: [host] }, ({ grants }) =>
        Effect.gen(function* () {
          const runs = yield* Ref.make(0);
          yield* grants.grant({ hostEnvironmentId: "env-vps", operations: ["screen_observe"] });
          expect(
            yield* grants.execute(
              signedRequest(host, { authorizationOnly: true }),
              ranScreen(runs),
            ),
          ).toMatchObject({ ok: true });
          expect(
            yield* grants.execute(signedRequest(host, { quarantined: true }), ranScreen(runs)),
          ).toMatchObject({ ok: false, refusal: "quarantined" });
          expect(yield* Ref.get(runs)).toBe(0);
        }),
      );
    }),
  );

  it.effect("refuses a forged signature, an unpinned host, a replay, and a stale request", () =>
    Effect.gen(function* () {
      const host = makeHostKey("env-vps");
      const stranger = makeHostKey("env-stranger");
      yield* withGrants({ hosts: [host] }, ({ grants }) =>
        Effect.gen(function* () {
          const runs = yield* Ref.make(0);
          yield* grants.grant({ hostEnvironmentId: "env-vps", operations: ["screen_observe"] });

          const forged = { ...signedRequest(host), action: "computer_click" };
          expect(yield* grants.execute(forged, ranScreen(runs))).toMatchObject({
            refusal: "signature_invalid",
          });

          const unpinned = signedRequest(stranger, { hostEnvironmentId: "env-vps" });
          expect(yield* grants.execute(unpinned, ranScreen(runs))).toMatchObject({
            refusal: "not_linked",
          });

          const once = signedRequest(host);
          expect(yield* grants.execute(once, ranScreen(runs))).toMatchObject({ ok: true });
          expect(yield* grants.execute(once, ranScreen(runs))).toMatchObject({
            refusal: "stale_request",
          });

          const old = signedRequest(host);
          yield* TestClock.adjust("5 minutes");
          expect(yield* grants.execute(old, ranScreen(runs))).toMatchObject({
            refusal: "stale_request",
          });
          expect(yield* Ref.get(runs)).toBe(1);
        }),
      );
    }),
  );

  it.effect("allows only a paired host, and refuses a device this machine does not have", () =>
    Effect.gen(function* () {
      const host = makeHostKey("env-vps");
      yield* withGrants({ hosts: [host], device: { ...imac, screen: false } }, ({ grants }) =>
        Effect.gen(function* () {
          const unpaired = yield* grants
            .grant({ hostEnvironmentId: "env-unknown", operations: ["screen_observe"] })
            .pipe(Effect.flip);
          expect(unpaired.refusal).toBe("not_linked");

          yield* grants.grant({ hostEnvironmentId: "env-vps", operations: ["screen_observe"] });
          const runs = yield* Ref.make(0);
          expect(yield* grants.execute(signedRequest(host), ranScreen(runs))).toMatchObject({
            refusal: "capability_missing",
          });
          expect(yield* Ref.get(runs)).toBe(0);
        }),
      );
    }),
  );

  it.effect("revokes a live use and its in-memory grant even when saving fails", () =>
    Effect.gen(function* () {
      const host = makeHostKey("env-vps");
      let failGrantSave = false;
      yield* withGrants({ hosts: [host], failGrantSave: () => failGrantSave }, ({ grants }) =>
        Effect.gen(function* () {
          yield* grants.grant({ hostEnvironmentId: "env-vps", operations: ["screen_observe"] });
          const started = yield* Deferred.make<void>();
          const active = yield* grants
            .execute(signedRequest(host), () =>
              Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
            )
            .pipe(Effect.forkChild);
          yield* Deferred.await(started);
          failGrantSave = true;

          const error = yield* grants.revoke({ hostEnvironmentId: "env-vps" }).pipe(Effect.flip);
          expect(error).toMatchObject({ refusal: "execution_failed" });
          expect((yield* grants.state).grants).toEqual([]);
          expect(yield* Fiber.join(active)).toMatchObject({ ok: false, refusal: "stopped" });
        }),
      );
    }),
  );

  it.effect("lets the owner stop a live use, and revoking stops the rest", () =>
    Effect.gen(function* () {
      const host = makeHostKey("env-vps");
      yield* withGrants({ hosts: [host] }, ({ grants }) =>
        Effect.gen(function* () {
          yield* grants.grant({
            hostEnvironmentId: "env-vps",
            operations: ["screen_observe", "computer_use"],
          });
          const neverFinishes = () => Effect.never;
          const started = (count: number) =>
            grants.events.pipe(
              Stream.filter((event) => event.reason === "use_started"),
              Stream.take(count),
              Stream.runCollect,
            );

          const watching = yield* started(1).pipe(Effect.forkChild);
          yield* Effect.yieldNow;
          const looking = yield* grants
            .execute(signedRequest(host), neverFinishes)
            .pipe(Effect.forkChild);
          const [event] = yield* Fiber.join(watching);
          expect(event?.state.activeUses).toHaveLength(1);
          const useId = event?.useId ?? "";
          expect(yield* grants.stop(useId)).toBe(true);
          expect(yield* Fiber.join(looking)).toMatchObject({ ok: false, refusal: "stopped" });

          const watchingClick = yield* started(1).pipe(Effect.forkChild);
          yield* Effect.yieldNow;
          const clicking = yield* grants
            .execute(
              signedRequest(host, { operation: "computer_use", action: "computer_click" }),
              neverFinishes,
            )
            .pipe(Effect.forkChild);
          yield* Fiber.join(watchingClick);
          const after = yield* grants.revoke({ hostEnvironmentId: "env-vps" });
          expect(after.grants).toEqual([]);
          expect(yield* Fiber.join(clicking)).toMatchObject({ ok: false, refusal: "stopped" });

          const state = yield* grants.state;
          expect(state.activeUses).toEqual([]);
          expect(state.recentAudit.map((entry) => entry.outcome)).toEqual(["stopped", "stopped"]);
        }),
      );
    }),
  );
});
