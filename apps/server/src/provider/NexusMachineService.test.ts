import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import type { NexusMachineSignInFlow } from "@t3tools/contracts";
import * as PlatformError from "effect/PlatformError";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { describe, expect, it } from "@effect/vitest";

import * as NexusMachineService from "./NexusMachineService.ts";

const encoder = new TextEncoder();

function processHandle(
  stdout: string,
  code: number,
  options?: { readonly hang?: boolean; readonly onKill?: (() => void) | undefined },
) {
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(900_000_201),
    exitCode: options?.hang ? Effect.never : Effect.succeed(ChildProcessSpawner.ExitCode(code)),
    exitStatus: options?.hang
      ? Effect.never
      : Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(code) }),
    isRunning: Effect.succeed(true),
    kill: () => Effect.sync(() => options?.onKill?.()),
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout:
      stdout.length === 0
        ? Stream.empty
        : options?.hang
          ? Stream.concat(Stream.succeed(encoder.encode(stdout)), Stream.never)
          : Stream.succeed(encoder.encode(stdout)),
    stderr: Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    ...(code === 0 ? {} : {}),
  });
}

/**
 * `nexus status --json` trimmed to the documented fields Tess reads, plus
 * account and harness detail Tess must drop. Synthetic values only.
 */
const statusJson = (auth: Record<string, unknown>, fields: Record<string, unknown> = {}) =>
  JSON.stringify({
    auth: { email: "owner@example.com", accountId: "acct_secret", ...auth },
    activeKeySource: "stored",
    keyExpiresAt: "2026-12-28T00:00:00.000Z",
    environment: {
      schemaVersion: 1,
      cliVersion: "0.12.10",
      kind: "macos",
      os: { platform: "darwin", arch: "arm64" },
      node: { version: "22.11.0" },
      shell: "/bin/zsh",
    },
    backendLabel: "macOS Keychain",
    configRef: "{keychain:fireworks-api-key}",
    perHarness: [{ id: "claude", enabled: true, readsFrom: "settings", storage: "keychain" }],
    ...fields,
  });

const currentOpencodeHarness = {
  id: "opencode",
  enabled: true,
  keyCurrent: true,
  residencyCurrent: true,
};

const loginLines = (...events: ReadonlyArray<Record<string, unknown>>) =>
  `${events.map((event) => JSON.stringify(event)).join("\n")}\n`;

const AUTHORIZE_URL = "https://nexus.fireworks.ai/sign-in?state=synthetic";

interface FakeNexus {
  readonly statusStdout: () => string;
  readonly statusCode?: number;
  /** Held until resolved; every status probe waits on the same gate. */
  readonly statusGate?: Promise<void>;
  readonly onStatus?: () => void;
  readonly loginStdout?: string;
  readonly loginHang?: boolean;
  /** Held until resolved, for the first login spawn only. */
  readonly loginGate?: Promise<void>;
  readonly onLogin?: () => void;
  readonly onKill?: () => void;
  readonly loginMissing?: boolean;
  readonly missing?: boolean;
}

function gatedHandle(
  gate: Promise<void> | undefined,
  make: () => ReturnType<typeof processHandle>,
) {
  return gate ? Effect.promise(() => gate).pipe(Effect.as(make())) : Effect.succeed(make());
}

function fakeSpawner(input: FakeNexus, invoked: Array<string>) {
  let loginGateUsed = false;
  return ChildProcessSpawner.make((command) => {
    const args = ChildProcess.isStandardCommand(command) ? command.args.join(" ") : "";
    invoked.push(args);
    if (input.missing) {
      return Effect.fail(
        PlatformError.systemError({
          _tag: "NotFound",
          module: "ChildProcessSpawner",
          method: "spawn",
          pathOrDescriptor: "nexus",
        }),
      );
    }
    if (args === "status --json") {
      input.onStatus?.();
      return gatedHandle(input.statusGate, () =>
        processHandle(input.statusStdout(), input.statusCode ?? 0, { onKill: input.onKill }),
      );
    }
    if (args === "login --browser --json" && input.loginMissing) {
      return Effect.fail(
        PlatformError.systemError({
          _tag: "NotFound",
          module: "ChildProcessSpawner",
          method: "spawn",
          pathOrDescriptor: "nexus",
        }),
      );
    }
    if (args === "login --browser --json") {
      input.onLogin?.();
      const gate = input.loginGate && !loginGateUsed ? input.loginGate : undefined;
      loginGateUsed = true;
      return gatedHandle(gate, () =>
        processHandle(input.loginStdout ?? "", 0, {
          ...(input.loginHang ? { hang: true } : {}),
          onKill: input.onKill,
        }),
      );
    }
    return Effect.succeed(processHandle("", 2));
  });
}

const deferredGate = () => {
  let release!: () => void;
  let enter!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  return { promise, entered, release: () => release(), enter: () => enter() };
};

type Nexus = NexusMachineService.NexusMachineShape;

const runWithNexus = <A, R>(
  input: FakeNexus,
  invoked: Array<string>,
  use: (nexus: Nexus) => Effect.Effect<A, never, R>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const nexus = yield* NexusMachineService.make();
      return yield* use(nexus);
    }),
  ).pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fakeSpawner(input, invoked)),
  );

const waitForPhase = (nexus: Nexus, phase: NexusMachineSignInFlow["phase"]) =>
  Effect.gen(function* () {
    for (let i = 0; i < 100; i++) {
      const current = yield* nexus.status;
      if (current.signIn?.phase === phase) return current;
      yield* TestClock.adjust("10 millis");
    }
    return yield* nexus.status;
  });

describe("NexusMachineService status", () => {
  it.effect("reports signed-in from the minimal fields and drops account detail", () =>
    Effect.gen(function* () {
      const invoked: Array<string> = [];
      const status = yield* runWithNexus(
        {
          statusStdout: () => statusJson({ signedIn: true, reason: "" }),
        },
        invoked,
        (nexus) => nexus.status,
      );
      expect(status).toMatchObject({
        state: "signed-in",
        cliVersion: "0.12.10",
        keyExpiresAt: "2026-12-28T00:00:00.000Z",
        backendLabel: "macOS Keychain",
      });
      const serialized = JSON.stringify(status);
      expect(serialized).not.toContain("owner@example.com");
      expect(serialized).not.toContain("acct_secret");
      expect(serialized).not.toContain("keychain:fireworks-api-key");
      expect(serialized).not.toContain("perHarness");
      expect(invoked).toEqual(["status --json"]);
    }),
  );

  it.effect("reports current OpenCode routing and drops every other harness field", () =>
    Effect.gen(function* () {
      const status = yield* runWithNexus(
        {
          statusStdout: () =>
            statusJson(
              { signedIn: true, reason: "" },
              {
                perHarness: [
                  {
                    id: "claude",
                    enabled: true,
                    apiKey: "fw_secret_claude",
                    model: "claude-secret-model",
                  },
                  {
                    ...currentOpencodeHarness,
                    apiKey: "fw_secret_opencode",
                    baseUrl: "https://secret.example.invalid",
                    model: "opencode-secret-model",
                  },
                ],
              },
            ),
        },
        [],
        (nexus) => nexus.status,
      );
      expect(status.opencodeRouting).toBe("current");
      const serialized = JSON.stringify(status);
      expect(serialized).not.toContain("fw_secret_claude");
      expect(serialized).not.toContain("fw_secret_opencode");
      expect(serialized).not.toContain("secret.example.invalid");
      expect(serialized).not.toContain("secret-model");
      expect(serialized).not.toContain("claude");
    }),
  );

  it.effect("reports missing or disabled OpenCode routing", () =>
    Effect.gen(function* () {
      for (const perHarness of [
        [{ id: "claude", enabled: true }],
        [{ ...currentOpencodeHarness, enabled: false }],
      ]) {
        const status = yield* runWithNexus(
          {
            statusStdout: () => statusJson({ signedIn: true, reason: "" }, { perHarness }),
          },
          [],
          (nexus) => nexus.status,
        );
        expect(status.opencodeRouting).toBe("missing-or-disabled");
      }
    }),
  );

  it.effect("reports a stale OpenCode key and unsupported residency", () =>
    Effect.gen(function* () {
      const stale = yield* runWithNexus(
        {
          statusStdout: () =>
            statusJson(
              { signedIn: true, reason: "" },
              { perHarness: [{ ...currentOpencodeHarness, keyCurrent: false }] },
            ),
        },
        [],
        (nexus) => nexus.status,
      );
      expect(stale.opencodeRouting).toBe("stale-key");
      const residency = yield* runWithNexus(
        {
          statusStdout: () =>
            statusJson(
              { signedIn: true, reason: "" },
              {
                perHarness: [{ ...currentOpencodeHarness, residencyCurrent: false }],
              },
            ),
        },
        [],
        (nexus) => nexus.status,
      );
      expect(residency.opencodeRouting).toBe("unsupported-residency");
    }),
  );

  it.effect("reports exhausted only for a known credit standing", () =>
    Effect.gen(function* () {
      const exhausted = yield* runWithNexus(
        {
          statusStdout: () =>
            statusJson(
              { signedIn: true, reason: "" },
              {
                perHarness: [currentOpencodeHarness],
                creditStanding: { status: "depleted", limit: "monthly" },
              },
            ),
        },
        [],
        (nexus) => nexus.status,
      );
      expect(exhausted.opencodeRouting).toBe("exhausted");
      const malformed = yield* runWithNexus(
        {
          statusStdout: () =>
            statusJson(
              { signedIn: true, reason: "" },
              {
                perHarness: [currentOpencodeHarness],
                creditStanding: { status: "unknown" },
              },
            ),
        },
        [],
        (nexus) => nexus.status,
      );
      expect(malformed.opencodeRouting).toBe("unknown");
    }),
  );

  it.effect("reports unknown routing when the CLI omits harness status", () =>
    Effect.gen(function* () {
      const raw = JSON.parse(statusJson({ signedIn: true, reason: "" })) as Record<string, unknown>;
      delete raw.perHarness;
      const status = yield* runWithNexus(
        { statusStdout: () => JSON.stringify(raw) },
        [],
        (nexus) => nexus.status,
      );
      expect(status.opencodeRouting).toBe("unknown");
      expect(status.state).toBe("signed-in");
    }),
  );

  it.effect(
    "keeps sign-in when routing is unreadable or the active key is not the stored one",
    () =>
      Effect.gen(function* () {
        for (const fields of [
          { perHarness: null },
          { perHarness: {} },
          { activeKeySource: {} },
          {
            activeKeySource: "platform",
            perHarness: [currentOpencodeHarness],
            creditStanding: { status: "available", limit: "monthly" },
          },
        ]) {
          const status = yield* runWithNexus(
            { statusStdout: () => statusJson({ signedIn: true, reason: "" }, fields) },
            [],
            (nexus) => nexus.status,
          );
          expect(status.state).toBe("signed-in");
          expect(status.opencodeRouting).toBe("unknown");
        }
      }),
  );

  it.effect("does not claim current routing while signed out", () =>
    Effect.gen(function* () {
      const status = yield* runWithNexus(
        {
          statusStdout: () =>
            statusJson(
              { signedIn: false, reason: "no-key" },
              { perHarness: [currentOpencodeHarness] },
            ),
          statusCode: 1,
        },
        [],
        (nexus) => nexus.status,
      );
      expect(status.opencodeRouting).toBe("unknown");
    }),
  );

  it.effect("reports signed-out with local sign-in guidance when the CLI exits 1", () =>
    Effect.gen(function* () {
      const status = yield* runWithNexus(
        {
          statusStdout: () => statusJson({ signedIn: false, reason: "no-key" }),
          statusCode: 1,
        },
        [],
        (nexus) => nexus.status,
      );
      expect(status).toMatchObject({
        state: "signed-out",
        reason: "no-key",
        signInCommand: "nexus login",
        pasteCodeCommand: "nexus login --paste-code",
      });
    }),
  );

  it.effect("reports unverified when a key exists but the API was unreachable", () =>
    Effect.gen(function* () {
      const status = yield* runWithNexus(
        {
          statusStdout: () => statusJson({ signedIn: null, reason: "unreachable" }),
          statusCode: 0,
        },
        [],
        (nexus) => nexus.status,
      );
      expect(status).toMatchObject({
        state: "unverified",
        reason: "unreachable",
        signInCommand: "nexus login",
      });
      expect(JSON.stringify(status)).not.toContain("pasteCodeCommand");
    }),
  );

  it.effect("reports not-installed with the official installer when nexus is missing", () =>
    Effect.gen(function* () {
      const status = yield* runWithNexus(
        { statusStdout: () => "", missing: true },
        [],
        (nexus) => nexus.status,
      );
      expect(status).toMatchObject({
        state: "not-installed",
        installCommand: "curl -fsSL https://nexus.fireworks.ai/install.sh | bash",
      });
    }),
  );

  it.effect("reports an already-expired key as signed out, truthfully", () =>
    Effect.gen(function* () {
      const status = yield* runWithNexus(
        {
          statusStdout: () =>
            statusJson(
              { signedIn: true, reason: "" },
              { keyExpiresAt: "2026-01-01T00:00:00.000Z" },
            ),
        },
        [],
        (nexus) =>
          Effect.gen(function* () {
            yield* TestClock.setTime(Date.parse("2026-12-21T00:00:00.000Z"));
            return yield* nexus.status;
          }),
      );
      expect(status).toMatchObject({
        state: "signed-out",
        reason: "rejected",
        keyExpiresAt: "2026-01-01T00:00:00.000Z",
      });
      expect(status.message).toContain("expired");
    }),
  );

  it.effect("layer provides status without caller services", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const nexus = yield* NexusMachineService.NexusMachine;
        const status = yield* nexus.status;
        expect(status.state).toBe("signed-out");
      }),
    ).pipe(
      Effect.provide(NexusMachineService.layer),
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        fakeSpawner(
          {
            statusStdout: () => statusJson({ signedIn: false, reason: "no-key" }),
            statusCode: 1,
          },
          [],
        ),
      ),
    ),
  );

  it("strips the authorization URL for read-only callers", () => {
    const stripped = NexusMachineService.stripNexusAuthorizationUrl({
      state: "signed-out",
      checkedAt: "2026-12-21T00:00:00.000Z",
      signIn: { phase: "waiting", authorizationUrl: AUTHORIZE_URL, message: "keep me" },
    });
    expect(stripped.signIn).toEqual({ phase: "waiting", message: "keep me" });
    expect(JSON.stringify(stripped)).not.toContain(AUTHORIZE_URL);
  });

  it.effect("reports error on output it cannot read, without echoing it", () =>
    Effect.gen(function* () {
      const status = yield* runWithNexus(
        { statusStdout: () => "not json fw_secret_value" },
        [],
        (nexus) => nexus.status,
      );
      expect(status).toMatchObject({ state: "error" });
      expect(JSON.stringify(status)).not.toContain("fw_secret_value");
    }),
  );
});

describe("NexusMachineService sign-in", () => {
  it.effect("does not start a login when already signed in", () =>
    Effect.gen(function* () {
      const invoked: Array<string> = [];
      const result = yield* runWithNexus(
        { statusStdout: () => statusJson({ signedIn: true, reason: "" }) },
        invoked,
        (nexus) => nexus.startSignIn,
      );
      expect(result).toMatchObject({ outcome: "signed-in" });
      expect(invoked).toEqual(["status --json"]);
    }),
  );

  it.effect("returns guidance without spawning a login when nexus is missing", () =>
    Effect.gen(function* () {
      const invoked: Array<string> = [];
      const result = yield* runWithNexus(
        { statusStdout: () => "", missing: true },
        invoked,
        (nexus) => nexus.startSignIn,
      );
      expect(result).toMatchObject({
        outcome: "guidance",
        status: { state: "not-installed" },
      });
      expect(invoked).toEqual(["status --json"]);
    }),
  );

  it.effect("waits on the browser page, then cancel clears it", () =>
    Effect.gen(function* () {
      const result = yield* runWithNexus(
        {
          statusStdout: () => statusJson({ signedIn: false, reason: "no-key" }),
          statusCode: 1,
          loginStdout: loginLines({ type: "authorize_url", url: AUTHORIZE_URL }),
          loginHang: true,
        },
        [],
        (nexus) =>
          Effect.gen(function* () {
            const started = yield* nexus.startSignIn;
            const cancelled = yield* nexus.cancelSignIn;
            return { started, cancelled };
          }),
      );
      expect(result.started).toMatchObject({
        outcome: "waiting",
        status: { signIn: { phase: "waiting", authorizationUrl: AUTHORIZE_URL } },
      });
      expect(result.cancelled).toMatchObject({ state: "signed-out" });
      expect(JSON.stringify(result.cancelled)).not.toContain(AUTHORIZE_URL);
    }),
  );

  it.effect("turns a no-browser failure into paste-code guidance on this machine", () =>
    Effect.gen(function* () {
      const result = yield* runWithNexus(
        {
          statusStdout: () => statusJson({ signedIn: false, reason: "no-key" }),
          statusCode: 1,
          loginStdout: loginLines(
            { type: "waiting" },
            {
              type: "result",
              ok: false,
              error: { code: "no_browser", message: `open ${AUTHORIZE_URL} failed` },
            },
          ),
        },
        [],
        (nexus) => nexus.startSignIn,
      );
      expect(result).toMatchObject({
        outcome: "guidance",
        status: {
          pasteCodeCommand: "nexus login --paste-code",
          signIn: { phase: "failed" },
        },
      });
      const message = (result.status.signIn?.message ?? "") as string;
      expect(message).toContain("nexus login --paste-code");
      expect(JSON.stringify(result)).not.toContain(AUTHORIZE_URL);
    }),
  );

  it.effect("sees the new sign-in on the next status after a completed login", () =>
    Effect.gen(function* () {
      let signedIn = false;
      const result = yield* runWithNexus(
        {
          statusStdout: () =>
            signedIn
              ? statusJson({ signedIn: true, reason: "" })
              : statusJson({ signedIn: false, reason: "no-key" }),
          statusCode: 1,
          loginStdout: loginLines(
            { type: "authorize_url", url: AUTHORIZE_URL },
            { type: "exchanging" },
            { type: "result", ok: true, email: "owner@example.com" },
          ),
        },
        [],
        (nexus) =>
          Effect.gen(function* () {
            const started = yield* nexus.startSignIn;
            signedIn = true;
            const status = yield* waitForPhase(nexus, "succeeded");
            return { started, status };
          }),
      );
      expect(result.started).toMatchObject({ outcome: "waiting" });
      expect(result.status).toMatchObject({
        state: "signed-in",
        signIn: { phase: "succeeded" },
      });
      expect(JSON.stringify(result.status)).not.toContain("owner@example.com");
      expect(JSON.stringify(result.status)).not.toContain(AUTHORIZE_URL);
    }),
  );

  it.effect("refuses a sign-in page outside the official Nexus origin", () =>
    Effect.gen(function* () {
      const evil = "https://evil.example/sign-in?state=synthetic";
      const result = yield* runWithNexus(
        {
          statusStdout: () => statusJson({ signedIn: false, reason: "no-key" }),
          statusCode: 1,
          loginStdout: loginLines({ type: "authorize_url", url: evil }),
          loginHang: true,
        },
        [],
        (nexus) => nexus.startSignIn,
      );
      expect(result).toMatchObject({
        outcome: "guidance",
        status: { signIn: { phase: "failed" } },
      });
      expect(JSON.stringify(result)).not.toContain(evil);
      expect(JSON.stringify(result)).not.toContain("authorizationUrl");
    }),
  );

  it.effect("turns a login spawn failure into guidance instead of stranding waiting", () =>
    Effect.gen(function* () {
      const result = yield* runWithNexus(
        {
          statusStdout: () => statusJson({ signedIn: false, reason: "no-key" }),
          statusCode: 1,
          loginMissing: true,
        },
        [],
        (nexus) => nexus.startSignIn,
      );
      expect(result).toMatchObject({
        outcome: "guidance",
        status: { signIn: { phase: "failed" } },
      });
    }),
  );

  it.effect("spawns one login for overlapping starts during the probe", () =>
    Effect.gen(function* () {
      const gate = deferredGate();
      const invoked: Array<string> = [];
      const result = yield* runWithNexus(
        {
          statusGate: gate.promise,
          onStatus: gate.enter,
          statusStdout: () => statusJson({ signedIn: false, reason: "no-key" }),
          statusCode: 1,
          loginStdout: loginLines({ type: "authorize_url", url: AUTHORIZE_URL }),
          loginHang: true,
        },
        invoked,
        (nexus) =>
          Effect.gen(function* () {
            const first = yield* Effect.forkChild(nexus.startSignIn);
            yield* Effect.promise(() => gate.entered);
            const second = yield* Effect.forkChild(nexus.startSignIn);
            gate.release();
            const firstResult = yield* Fiber.join(first);
            const secondResult = yield* Fiber.join(second);
            const cancelled = yield* nexus.cancelSignIn;
            return { firstResult, secondResult, cancelled };
          }),
      );
      expect(invoked.filter((arg) => arg === "login --browser --json")).toHaveLength(1);
      expect(result.firstResult.outcome).toBe("waiting");
      expect(result.secondResult.outcome).toBe("waiting");
      expect(result.cancelled.signIn).toBeUndefined();
    }),
  );

  it.effect("does not spawn or resurrect when cancelled during the probe", () =>
    Effect.gen(function* () {
      const gate = deferredGate();
      const invoked: Array<string> = [];
      let statusCalls = 0;
      let reachedCancelProbe!: () => void;
      const cancelProbe = new Promise<void>((resolve) => {
        reachedCancelProbe = resolve;
      });
      const result = yield* runWithNexus(
        {
          statusGate: gate.promise,
          onStatus: () => {
            gate.enter();
            statusCalls++;
            if (statusCalls === 2) reachedCancelProbe();
          },
          statusStdout: () => statusJson({ signedIn: false, reason: "no-key" }),
          statusCode: 1,
          loginStdout: loginLines({ type: "authorize_url", url: AUTHORIZE_URL }),
          loginHang: true,
        },
        invoked,
        (nexus) =>
          Effect.gen(function* () {
            const starter = yield* Effect.forkChild(nexus.startSignIn);
            yield* Effect.promise(() => gate.entered);
            const canceller = yield* Effect.forkChild(nexus.cancelSignIn);
            // The cancel probe is its second status spawn; by then the cancel
            // has already invalidated the starter generation synchronously.
            yield* Effect.promise(() => cancelProbe);
            gate.release();
            const started = yield* Fiber.join(starter);
            const cancelled = yield* Fiber.join(canceller);
            const status = yield* nexus.status;
            return { started, cancelled, status };
          }),
      );
      expect(invoked.filter((arg) => arg === "login --browser --json")).toHaveLength(0);
      expect(result.started.outcome).toBe("guidance");
      expect(result.started.status.signIn).toBeUndefined();
      expect(result.cancelled.signIn).toBeUndefined();
      expect(result.status.signIn).toBeUndefined();
      expect(JSON.stringify(result)).not.toContain(AUTHORIZE_URL);
    }),
  );

  it.effect("kills a login that spawns after cancel and never resurrects its flow", () =>
    Effect.gen(function* () {
      const gate = deferredGate();
      let kills = 0;
      const result = yield* runWithNexus(
        {
          statusStdout: () => statusJson({ signedIn: false, reason: "no-key" }),
          statusCode: 1,
          loginGate: gate.promise,
          onLogin: gate.enter,
          onKill: () => {
            kills++;
          },
          loginStdout: loginLines({ type: "authorize_url", url: AUTHORIZE_URL }),
          loginHang: true,
        },
        [],
        (nexus) =>
          Effect.gen(function* () {
            const starter = yield* Effect.forkChild(nexus.startSignIn);
            yield* Effect.promise(() => gate.entered);
            const cancelled = yield* nexus.cancelSignIn;
            gate.release();
            const started = yield* Fiber.join(starter);
            for (let i = 0; i < 100 && kills === 0; i++) {
              yield* TestClock.adjust("10 millis");
            }
            const status = yield* nexus.status;
            return { started, cancelled, status };
          }),
      );
      expect(result.started.outcome).toBe("guidance");
      expect(result.cancelled.signIn).toBeUndefined();
      expect(result.status.signIn).toBeUndefined();
      expect(kills).toBeGreaterThanOrEqual(1);
      expect(JSON.stringify(result)).not.toContain(AUTHORIZE_URL);
    }),
  );

  it.effect("keeps a restarted login when the cancelled login spawns late", () =>
    Effect.gen(function* () {
      const gate = deferredGate();
      let signedIn = false;
      let kills = 0;
      const invoked: Array<string> = [];
      const result = yield* runWithNexus(
        {
          statusStdout: () =>
            signedIn
              ? statusJson({ signedIn: true, reason: "" })
              : statusJson({ signedIn: false, reason: "no-key" }),
          statusCode: 1,
          loginGate: gate.promise,
          onLogin: gate.enter,
          onKill: () => {
            kills++;
          },
          loginStdout: loginLines(
            { type: "authorize_url", url: AUTHORIZE_URL },
            { type: "result", ok: true },
          ),
        },
        invoked,
        (nexus) =>
          Effect.gen(function* () {
            const starter = yield* Effect.forkChild(nexus.startSignIn);
            yield* Effect.promise(() => gate.entered);
            yield* nexus.cancelSignIn;
            yield* Fiber.join(starter);
            const restarted = yield* nexus.startSignIn;
            signedIn = true;
            yield* waitForPhase(nexus, "succeeded");
            gate.release();
            for (let i = 0; i < 100 && kills === 0; i++) {
              yield* TestClock.adjust("10 millis");
            }
            const status = yield* nexus.status;
            return { restarted, status };
          }),
      );
      expect(invoked.filter((arg) => arg === "login --browser --json")).toHaveLength(2);
      expect(result.restarted.outcome).toBe("waiting");
      expect(result.status).toMatchObject({
        state: "signed-in",
        signIn: { phase: "succeeded" },
      });
      expect(kills).toBeGreaterThanOrEqual(1);
    }),
  );

  it.effect("clears a succeeded flow when an external sign-out contradicts it", () =>
    Effect.gen(function* () {
      let signedIn = false;
      const result = yield* runWithNexus(
        {
          statusStdout: () =>
            signedIn
              ? statusJson({ signedIn: true, reason: "" })
              : statusJson({ signedIn: false, reason: "no-key" }),
          statusCode: 1,
          loginStdout: loginLines(
            { type: "authorize_url", url: AUTHORIZE_URL },
            { type: "result", ok: true },
          ),
        },
        [],
        (nexus) =>
          Effect.gen(function* () {
            yield* nexus.startSignIn;
            signedIn = true;
            const signedInStatus = yield* waitForPhase(nexus, "succeeded");
            signedIn = false;
            const signedOutStatus = yield* nexus.status;
            return { signedInStatus, signedOutStatus };
          }),
      );
      expect(result.signedInStatus).toMatchObject({
        state: "signed-in",
        signIn: { phase: "succeeded" },
      });
      expect(result.signedOutStatus.state).toBe("signed-out");
      expect(result.signedOutStatus.signIn).toBeUndefined();
    }),
  );

  it.effect("clears a failed flow when an external sign-in contradicts it", () =>
    Effect.gen(function* () {
      let signedIn = false;
      const result = yield* runWithNexus(
        {
          statusStdout: () =>
            signedIn
              ? statusJson({ signedIn: true, reason: "" })
              : statusJson({ signedIn: false, reason: "no-key" }),
          statusCode: 1,
          loginStdout: loginLines({
            type: "result",
            ok: false,
            error: { code: "no_browser", message: "no browser" },
          }),
        },
        [],
        (nexus) =>
          Effect.gen(function* () {
            yield* nexus.startSignIn;
            const failedStatus = yield* waitForPhase(nexus, "failed");
            signedIn = true;
            const signedInStatus = yield* nexus.status;
            return { failedStatus, signedInStatus };
          }),
      );
      expect(result.failedStatus).toMatchObject({ signIn: { phase: "failed" } });
      expect(result.signedInStatus.state).toBe("signed-in");
      expect(result.signedInStatus.signIn).toBeUndefined();
    }),
  );
});
