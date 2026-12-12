import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import type * as PlatformError from "effect/PlatformError";
import * as Option from "effect/Option";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Stream from "effect/Stream";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- substitution tests need an attacker-controlled P-256 key.
import * as NodeCrypto from "node:crypto";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as IdentityVerification from "./IdentityVerificationService.ts";
import { verifyIdentityAttestationSignature } from "./IdentityVerificationService.ts";

const processOutput = (stdout: string): ProcessRunner.ProcessRunOutput => ({
  stdout,
  stderr: "",
  code: ChildProcessSpawner.ExitCode(0),
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});

const helperLine = (value: Record<string, unknown>) =>
  processOutput(`${JSON.stringify({ ok: true, ...value })}\n`);
const verifySuccess = helperLine({ verified: true, method: "face", confidence: 0.91 });
const mismatch = helperLine({ verified: false, reason: "mismatch", confidence: 0.2 });

/** A `serve` daemon that never opens a camera: it answers status and verify, and holds a blink verify until cancelled. */
const fakeServeHelper = (spawnLog: string) => `#!${process.execPath}
const fs = require("node:fs");
if (process.argv[2] !== "serve") process.exit(3);
fs.appendFileSync(${JSON.stringify(spawnLog)}, "spawn\\n");
const write = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
let held;
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  if (request.command === "status") {
    write({ id: request.id, ok: true, status: { enrolled: true, cameraPermission: "authorized", cameraAvailable: true, touchIdAvailable: true, modelAvailable: true } });
  } else if (request.command === "verify" && request.challenge === "blink") {
    held = request.id;
  } else if (request.command === "verify") {
    write({ id: request.id, ok: true, verified: true, method: "face", confidence: 0.93 });
  } else if (request.command === "cancel") {
    if (held) write({ id: held, ok: true, verified: false, reason: "cancelled" });
    write({ id: request.id, ok: true, cancelled: held !== undefined });
    fs.appendFileSync(${JSON.stringify(spawnLog)}, held ? "cancel\\n" : "cancel-idle\\n");
    held = undefined;
  }
});
`;

function withService<A, E, R>(
  runner: ProcessRunner.ProcessRunner["Service"],
  use: (
    service: IdentityVerification.IdentityVerificationService["Service"],
    helper: {
      readonly spawnLog: Effect.Effect<string, PlatformError.PlatformError>;
      readonly deviceKeyPath: string;
      readonly readDeviceKey: Effect.Effect<string, PlatformError.PlatformError>;
    },
  ) => Effect.Effect<A, E, R>,
  options: {
    readonly platform?: NodeJS.Platform;
    readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
    readonly warmHelper?: boolean;
    readonly homeSegment?: string;
    readonly deviceKeyContents?: string;
  } = {},
) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-identity-service-" });
    const helperPath = `${baseDir}/t3-identity`;
    const spawnLog = `${baseDir}/spawns.log`;
    yield* fs.writeFileString(spawnLog, "");
    yield* fs.writeFileString(
      helperPath,
      options.warmHelper === true ? fakeServeHelper(spawnLog) : "#!/bin/sh\nexit 1\n",
    );
    yield* fs.chmod(helperPath, 0o755);
    const stateBaseDir =
      options.homeSegment === undefined ? baseDir : `${baseDir}/${options.homeSegment}`;
    const deviceKeyPath = `${stateBaseDir}/userdata/tess/identity/device-key.json`;
    if (options.deviceKeyContents !== undefined) {
      yield* fs.makeDirectory(`${stateBaseDir}/userdata/tess/identity`, { recursive: true });
      yield* fs.writeFileString(deviceKeyPath, options.deviceKeyContents);
    }
    const service = yield* IdentityVerification.make().pipe(
      Effect.provide(
        Layer.mergeAll(
          ServerConfig.layerTest(process.cwd(), stateBaseDir),
          ServerSettings.layerTest(options.settings ?? {}),
        ),
      ),
      Effect.provideService(ProcessRunner.ProcessRunner, runner),
      Effect.provideService(HostProcess.Platform, options.platform ?? "darwin"),
      Effect.provideService(HostProcess.Architecture, "arm64"),
      Effect.provideService(HostProcess.Environment, { T3CODE_IDENTITY_HELPER_PATH: helperPath }),
    );
    return yield* use(service, {
      spawnLog: fs.readFileString(spawnLog),
      deviceKeyPath,
      readDeviceKey: fs.readFileString(deviceKeyPath),
    });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
}

const recordingRunner = (
  respond: (input: ProcessRunner.ProcessRunInput) => ProcessRunner.ProcessRunOutput,
) => {
  const invocations: ProcessRunner.ProcessRunInput[] = [];
  const verifyInputs = () =>
    invocations
      .filter((input) => input.args[0] === "verify")
      .map((input) => JSON.parse(input.stdin ?? "{}") as Record<string, unknown>);
  return {
    verifyInputs,
    runner: ProcessRunner.ProcessRunner.of({
      run: (input) => {
        invocations.push(input);
        return Effect.succeed(respond(input));
      },
    }),
  };
};

const verifyInput = {
  action: "Delete a production branch",
  reason: "Destructive action",
} as const;

describe("IdentityVerificationService", () => {
  it.effect("binds attestations to one action and consumes them on first presentation", () =>
    withService(
      ProcessRunner.ProcessRunner.of({ run: () => Effect.succeed(verifySuccess) }),
      (service) =>
        Effect.gen(function* () {
          const issue = Effect.gen(function* () {
            const result = yield* service.verify(verifyInput);
            assert.isTrue(result.verified);
            if (!result.verified) throw new Error("expected an attestation");
            assert.equal(result.action, verifyInput.action);
            return result;
          });
          const expected = { action: verifyInput.action };

          const wrongAction = yield* issue;
          assert.isFalse(
            yield* service.consumeAttestation(wrongAction, { action: "Push to production" }),
          );
          assert.isFalse(yield* service.consumeAttestation(wrongAction, expected));

          const rebound = yield* issue;
          assert.isFalse(
            yield* service.consumeAttestation(
              { ...rebound, action: "Push to production" },
              { action: "Push to production" },
            ),
          );

          const forgedNonce = yield* issue;
          assert.isFalse(
            yield* service.consumeAttestation(
              { ...forgedNonce, nonce: "replayed-nonce" },
              expected,
            ),
          );

          const valid = yield* issue;
          assert.notEqual(valid.nonce, forgedNonce.nonce);
          assert.isTrue(yield* service.consumeAttestation(valid, expected));
          assert.isFalse(yield* service.consumeAttestation(valid, expected));
        }),
    ),
  );

  it.effect("rejects substituted caller-device keys and signatures", () =>
    withService(
      ProcessRunner.ProcessRunner.of({ run: () => Effect.succeed(verifySuccess) }),
      (service) =>
        Effect.gen(function* () {
          const device = yield* service.deviceIdentity;
          const result = yield* service.verify(verifyInput);
          assert.isTrue(result.verified);
          if (!result.verified) throw new Error("expected an attestation");
          assert.equal(result.deviceId, device.deviceId);
          assert.equal(result.devicePublicKey, device.publicKey);
          assert.isTrue(verifyIdentityAttestationSignature(result, device.publicKey));

          const attacker = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
          const attackerJwk = attacker.publicKey.export({ format: "jwk" }) as {
            readonly x: string;
            readonly y: string;
          };
          const attackerPublicKey = Buffer.concat([
            Buffer.from([4]),
            Buffer.from(attackerJwk.x, "base64url"),
            Buffer.from(attackerJwk.y, "base64url"),
          ]).toString("base64url");
          const substituted = {
            ...result,
            devicePublicKey: attackerPublicKey,
            deviceId: NodeCrypto.createHash("sha256")
              .update(Buffer.from(attackerPublicKey, "base64url"))
              .digest("base64url"),
          };
          assert.isFalse(verifyIdentityAttestationSignature(substituted, device.publicKey));
          assert.isFalse(verifyIdentityAttestationSignature(substituted, attackerPublicKey));
          assert.isFalse(
            verifyIdentityAttestationSignature(
              { ...result, action: "Push to production" },
              device.publicKey,
            ),
          );
          assert.isFalse(yield* service.consumeAttestation(substituted, { action: result.action }));
        }),
    ),
  );

  it.effect("publishes looking, challenge, and success states for one verification", () =>
    withService(
      ProcessRunner.ProcessRunner.of({ run: () => Effect.succeed(verifySuccess) }),
      (service) =>
        Effect.gen(function* () {
          const events = yield* service.subscribeEvents;
          const collected = yield* Stream.runCollect(Stream.take(events, 3)).pipe(Effect.forkChild);
          const result = yield* service.verify({ ...verifyInput, challenge: "blink" });
          assert.isTrue(result.verified);
          const seen = yield* Fiber.join(collected);
          assert.deepEqual(
            [...seen].map((event) => event.type),
            ["looking_for_face", "blink_now", "success"],
          );
          assert.equal([...seen][0]?.requestId, result.requestId);
        }),
    ),
  );

  it.effect("passes the active challenge to the native helper", () => {
    const recorded = recordingRunner(() => verifySuccess);
    return withService(recorded.runner, (service) =>
      Effect.gen(function* () {
        yield* service.verify({ ...verifyInput, challenge: "turn_head" });
        assert.equal(recorded.verifyInputs()[0]?.challenge, "turn_head");
      }),
    );
  });

  it.effect(
    "locks camera verification behind Touch ID after five face failures until the owner passes",
    () => {
      const recorded = recordingRunner((input) =>
        JSON.parse(input.stdin ?? "{}").preferTouchId === true
          ? helperLine({ verified: true, method: "touchid", confidence: 1 })
          : mismatch,
      );
      return withService(recorded.runner, (service) =>
        Effect.gen(function* () {
          for (let attempt = 0; attempt < 5; attempt++) {
            assert.isFalse((yield* service.verify(verifyInput)).verified);
          }
          const unlocked = yield* service.verify(verifyInput);
          assert.isTrue(unlocked.verified);
          yield* service.verify(verifyInput);
          assert.deepEqual(
            recorded.verifyInputs().map((input) => input.preferTouchId),
            [false, false, false, false, false, true, false],
          );
        }),
      );
    },
  );

  it.effect("counts face failures that escalated to Touch ID but not neutral cancellations", () => {
    let escalated = true;
    const recorded = recordingRunner(() =>
      helperLine({
        verified: false,
        reason: "cancelled",
        ...(escalated ? { faceReason: "liveness_failed" } : {}),
      }),
    );
    return withService(recorded.runner, (service) =>
      Effect.gen(function* () {
        for (let attempt = 0; attempt < 5; attempt++) yield* service.verify(verifyInput);
        yield* service.verify(verifyInput);
        assert.equal(recorded.verifyInputs().at(-1)?.preferTouchId, true);
        yield* service.reset;
        escalated = false;
        for (let attempt = 0; attempt < 6; attempt++) yield* service.verify(verifyInput);
        assert.equal(recorded.verifyInputs().at(-1)?.preferTouchId, false);
      }),
    );
  });

  it.effect("returns rate_limited when Touch ID fallback is disabled during a lockout", () =>
    withService(
      ProcessRunner.ProcessRunner.of({ run: () => Effect.succeed(mismatch) }),
      (service) =>
        Effect.gen(function* () {
          for (let attempt = 0; attempt < 5; attempt++) {
            const result = yield* service.verify(verifyInput);
            if (!result.verified) assert.equal(result.reason, "mismatch");
          }
          const result = yield* service.verify(verifyInput);
          assert.isFalse(result.verified);
          if (!result.verified) assert.equal(result.reason, "rate_limited");
          assert.isNotNull((yield* service.status).lockedUntil);
        }),
      { settings: { identityTouchIdFallbackEnabled: false } },
    ),
  );

  it.effect("cleanly reports unsupported platforms", () =>
    withService(
      ProcessRunner.ProcessRunner.of({ run: () => Effect.succeed(verifySuccess) }),
      (service) =>
        Effect.gen(function* () {
          const status = yield* service.status;
          assert.isFalse(status.supported);
          const result = yield* service.verify({
            action: "Format disk",
            reason: "Destructive action",
          });
          assert.isFalse(result.verified);
          if (!result.verified) assert.equal(result.reason, "unsupported_platform");
        }),
      { platform: "linux" },
    ),
  );

  it.live("keeps one warm helper across checks and cancels without killing it", () =>
    withService(
      ProcessRunner.ProcessRunner.of({
        run: () => Effect.die(new Error("the warm helper should serve every request")),
      }),
      (service, helper) =>
        Effect.gen(function* () {
          const status = yield* service.status;
          assert.isTrue(status.enrolled && status.modelAvailable);
          assert.isTrue((yield* service.verify(verifyInput)).verified);

          const updates = yield* service.subscribe;
          const held = yield* service
            .verify({ ...verifyInput, challenge: "blink" })
            .pipe(Effect.forkChild({ startImmediately: true }));
          const pending = yield* updates.pipe(
            Stream.filter((snapshot) => snapshot.requests.length > 0),
            Stream.runHead,
          );
          const requestId = Option.getOrThrow(pending).requests[0]!.requestId;
          assert.isTrue((yield* service.cancel({ requestId })).cancelled);
          const cancelled = yield* Fiber.join(held);
          assert.isFalse(cancelled.verified);
          if (!cancelled.verified) assert.equal(cancelled.reason, "cancelled");

          assert.isTrue((yield* service.verify(verifyInput)).verified);
          assert.deepEqual((yield* helper.spawnLog).trim().split("\n"), ["spawn", "cancel"]);
        }).pipe(Effect.scoped),
      { warmHelper: true },
    ),
  );

  const seededDeviceKey = () => {
    const pair = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
    const jwk = pair.privateKey.export({ format: "jwk" }) as {
      readonly x: string;
      readonly y: string;
      readonly d: string;
    };
    const publicKey = Buffer.concat([
      Buffer.from([4]),
      Buffer.from(jwk.x, "base64url"),
      Buffer.from(jwk.y, "base64url"),
    ]).toString("base64url");
    const deviceId = NodeCrypto.createHash("sha256")
      .update(Buffer.from(publicKey, "base64url"))
      .digest("base64url");
    const contents = `${JSON.stringify({ x: jwk.x, y: jwk.y, keyStorage: "keychain" }, null, 2)}\n`;
    return { ...jwk, publicKey, deviceId, contents };
  };
  const securityMiss = { ...processOutput(""), code: ChildProcessSpawner.ExitCode(44) };

  it.effect("never rotates a device key whose keychain copy is unreadable", () => {
    const seeded = seededDeviceKey();
    return withService(
      ProcessRunner.ProcessRunner.of({
        run: (input) =>
          Effect.succeed(
            input.args[0] === "find-generic-password" ? securityMiss : processOutput(""),
          ),
      }),
      (service, helper) =>
        Effect.gen(function* () {
          const exit = yield* service.deviceIdentity.pipe(Effect.exit);
          assert.isTrue(Exit.isFailure(exit));
          assert.equal(yield* helper.readDeviceKey, seeded.contents);
        }),
      { deviceKeyContents: seeded.contents },
    );
  });

  it.effect("finds a device key under the previous home directory's keychain account", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const seeded = seededDeviceKey();
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-identity-legacy-" });
        const stateBaseDir = `${baseDir}/.tess`;
        const deviceKeyPath = `${stateBaseDir}/userdata/tess/identity/device-key.json`;
        yield* fs.makeDirectory(`${stateBaseDir}/userdata/tess/identity`, { recursive: true });
        yield* fs.writeFileString(deviceKeyPath, seeded.contents);
        const legacyAccount = NodeCrypto.createHash("sha256")
          .update(deviceKeyPath.replace("/.tess/", "/.t3/"))
          .digest("base64url")
          .slice(0, 24);
        const service = yield* IdentityVerification.make().pipe(
          Effect.provide(
            Layer.mergeAll(
              ServerConfig.layerTest(process.cwd(), stateBaseDir),
              ServerSettings.layerTest({}),
            ),
          ),
          Effect.provideService(
            ProcessRunner.ProcessRunner,
            ProcessRunner.ProcessRunner.of({
              run: (input) =>
                Effect.succeed(
                  input.args[0] === "find-generic-password"
                    ? input.args[4] === legacyAccount
                      ? processOutput(seeded.d)
                      : securityMiss
                    : processOutput(""),
                ),
            }),
          ),
          Effect.provideService(HostProcess.Platform, "darwin"),
          Effect.provideService(HostProcess.Architecture, "arm64"),
          Effect.provideService(HostProcess.Environment, {}),
        );
        const device = yield* service.deviceIdentity;
        assert.equal(device.deviceId, seeded.deviceId);
        assert.equal(device.publicKey, seeded.publicKey);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "asks a locked keychain again on the next signing instead of failing until restart",
    () => {
      const seeded = seededDeviceKey();
      let reads = 0;
      return withService(
        ProcessRunner.ProcessRunner.of({
          run: (input) => {
            if (input.args[0] !== "find-generic-password") return Effect.succeed(processOutput(""));
            reads += 1;
            return Effect.succeed(reads === 1 ? securityMiss : processOutput(seeded.d));
          },
        }),
        (service) =>
          Effect.gen(function* () {
            assert.isTrue(Exit.isFailure(yield* service.deviceIdentity.pipe(Effect.exit)));
            const device = yield* service.deviceIdentity;
            assert.equal(device.deviceId, seeded.deviceId);
            yield* service.deviceIdentity;
            assert.equal(reads, 2);
          }),
        { deviceKeyContents: seeded.contents },
      );
    },
  );

  it.effect("never signs with a keychain key that does not match the device's public key", () => {
    const seeded = seededDeviceKey();
    const stranger = seededDeviceKey();
    return withService(
      ProcessRunner.ProcessRunner.of({
        run: (input) =>
          Effect.succeed(
            input.args[0] === "find-generic-password"
              ? processOutput(stranger.d)
              : processOutput(""),
          ),
      }),
      (service, helper) =>
        Effect.gen(function* () {
          assert.isTrue(Exit.isFailure(yield* service.deviceIdentity.pipe(Effect.exit)));
          assert.equal(yield* helper.readDeviceKey, seeded.contents);
        }),
      { deviceKeyContents: seeded.contents, homeSegment: ".tess" },
    );
  });
});
