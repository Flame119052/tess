/**
 * DesktopShipHandoff - this Mac build downloads and installs updates through `scripts/fork/tess-ship`,
 * because Electron cannot install an ad-hoc-signed app. Checking stays with electron-updater, so the
 * feed still names the version and carries the notes.
 *
 * @module DesktopShipHandoff
 */
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopObservability from "../app/DesktopObservability.ts";

/** A release zip from GitHub; generous enough for a slow link, short enough to fail visibly. */
const STAGE_TIMEOUT = Duration.minutes(10);
const STAGE_POLL_INTERVAL = Duration.seconds(2);

export class DesktopShipHandoffError extends Schema.TaggedError<DesktopShipHandoffError>()(
  "DesktopShipHandoffError",
  {
    step: Schema.Literals(["download", "install"]),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.step === "download"
      ? `tess-ship could not download the update: ${this.detail}`
      : `tess-ship could not prepare the install: ${this.detail}`;
  }
}

export class DesktopShipHandoff extends Context.Service<
  DesktopShipHandoff,
  {
    /** Darwin, with the tess-ship tool installed where the fork's setup puts it. */
    readonly available: boolean;
    /** The version the tool has already downloaded and verified, if it has one. */
    readonly stagedVersion: Effect.Effect<Option.Option<string>>;
    /** Runs the tool's check and settles once it has staged `version`. */
    readonly stage: (version: string) => Effect.Effect<void, DesktopShipHandoffError>;
    /** Makes sure a waiter is alive to install the staged build when this app quits. */
    readonly ensureInstallWaiter: Effect.Effect<void, DesktopShipHandoffError>;
  }
>()("@t3tools/desktop/updates/DesktopShipHandoff") {}

const { logInfo, logWarning } = DesktopObservability.makeComponentLogger("desktop-ship-handoff");

/** tess-ship writes `staged/info` as `key=value` lines. */
function parseStagedVersion(raw: string): Option.Option<string> {
  const version = /^version=(.+)$/m.exec(raw)?.[1]?.trim();
  return Option.fromNullishOr(version || null);
}

function parsePid(raw: string): Option.Option<number> {
  const pid = Number.parseInt(raw.trim(), 10);
  return Number.isSafeInteger(pid) && pid > 0 ? Option.some(pid) : Option.none();
}

/** `kill -0` by hand: a signal 0 reports whether the process exists without touching it. */
function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** tess-ship's `failed-attempts` record, written as `key=value` lines. */
interface FailedAttempt {
  readonly version: string;
  readonly attempts: number;
  readonly last: string;
}

function parseFailedAttempt(raw: string): Option.Option<FailedAttempt> {
  const version = /^version=(.+)$/m.exec(raw)?.[1]?.trim();
  const attempts = Number.parseInt(/^attempts=(\d+)$/m.exec(raw)?.[1] ?? "", 10);
  if (!version || !Number.isSafeInteger(attempts) || attempts < 1) return Option.none();
  return Option.some({ version, attempts, last: /^last=(.+)$/m.exec(raw)?.[1]?.trim() ?? "" });
}

/** tess-ship stops re-staging a version after this many failed launch checks (FAILED_ATTEMPT_LIMIT there). */
const FAILED_ATTEMPT_LIMIT = 2;

const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const fileSystem = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const preferredTool = environment.path.join(
    environment.homeDirectory,
    ".local",
    "bin",
    "tess-ship",
  );
  const legacyTool = environment.path.join(environment.homeDirectory, ".local", "bin", "t3-ship");
  const isExecutable = (path: string) =>
    fileSystem.stat(path).pipe(
      Effect.map((info) => (info.mode & 0o111) !== 0),
      Effect.orElseSucceed(() => false),
    );
  const preferredToolExecutable = yield* isExecutable(preferredTool);
  const legacyToolExecutable = yield* isExecutable(legacyTool);
  const tool = preferredToolExecutable ? preferredTool : legacyTool;

  const preferredStateDir = environment.path.join(environment.homeDirectory, ".tess-ship");
  const legacyStateDir = environment.path.join(environment.homeDirectory, ".t3-ship");
  const stateDirExists = (path: string) =>
    fileSystem.exists(path).pipe(Effect.orElseSucceed(() => false));
  const shipStateDir = Effect.gen(function* () {
    if (yield* stateDirExists(preferredStateDir)) return preferredStateDir;
    if (yield* stateDirExists(legacyStateDir)) return legacyStateDir;
    return preferredStateDir;
  });
  const shipStatePath = (name: string) =>
    Effect.map(shipStateDir, (dir) => environment.path.join(dir, name));
  const readShipStateFile = (name: string) =>
    Effect.flatMap(shipStatePath(name), (path) => fileSystem.readFileString(path));
  const shipLockExists = Effect.flatMap(shipStatePath("lock"), (path) =>
    fileSystem.exists(path).pipe(Effect.orElseSucceed(() => false)),
  );

  const available =
    environment.platform === "darwin" && (preferredToolExecutable || legacyToolExecutable);

  const stagedVersion = readShipStateFile(environment.path.join("staged", "info")).pipe(
    Effect.map(parseStagedVersion),
    Effect.orElseSucceed(() => Option.none<string>()),
  );

  const failedAttempt = readShipStateFile("failed-attempts").pipe(
    Effect.map(parseFailedAttempt),
    Effect.orElseSucceed(() => Option.none<FailedAttempt>()),
  );

  // A refused version has failed its launch check twice already, so offering it again would only
  // fail on the next quit; tess-ship waits for 'resume' or a newer release.
  const refusalDetail = (attempt: FailedAttempt, version: string) =>
    `the last ${attempt.attempts} installs of ${version} did not pass their launch check` +
    (attempt.last ? ` (most recently ${attempt.last})` : "") +
    `. Run 'tess-ship resume' in Terminal to try again.`;

  const isRefused = (attempt: Option.Option<FailedAttempt>, version: string) =>
    Option.isSome(attempt) &&
    attempt.value.version === version &&
    attempt.value.attempts >= FAILED_ATTEMPT_LIMIT;

  const waiterPid = readShipStateFile("waiter.pid").pipe(
    Effect.map(parsePid),
    Effect.orElseSucceed(() => Option.none<number>()),
  );

  // Detached, so a quit or an interrupted download does not kill a download in flight.
  const startTool = Effect.fn("DesktopShipHandoff.startTool")(function* (
    command: "check" | "install",
  ) {
    const handle = yield* spawner
      .spawn(ChildProcess.make(tool, [command], { stdout: "ignore", stderr: "ignore" }))
      .pipe(
        Effect.mapError(
          () =>
            new DesktopShipHandoffError({
              step: command === "check" ? "download" : "install",
              detail: `could not start ${tool} ${command}.`,
            }),
        ),
      );
    return handle;
  });

  const waitForStaged = Effect.fn("DesktopShipHandoff.waitForStaged")(function* (
    handle: ChildProcessSpawner.ChildProcessHandle,
    version: string,
  ) {
    const settled = yield* Effect.gen(function* () {
      while (true) {
        if (Option.contains(yield* stagedVersion, version)) return true;
        // A check that found the lock held (the 5-minute launchd one is downloading) exits at
        // once, so keep waiting while any tess-ship run holds the lock.
        if (
          !(yield* handle.isRunning.pipe(Effect.orElseSucceed(() => true))) &&
          !(yield* shipLockExists)
        ) {
          // It may have staged between the two reads; one grace read settles that.
          yield* Effect.sleep(Duration.millis(500));
          return Option.contains(yield* stagedVersion, version);
        }
        yield* Effect.sleep(STAGE_POLL_INTERVAL);
      }
    }).pipe(Effect.timeoutOption(STAGE_TIMEOUT));
    return Option.getOrElse(settled, () => false);
  });

  const stage = Effect.fn("DesktopShipHandoff.stage")(function* (version: string) {
    // Fail fast when tess-ship has given up on this version: staging it would hang for the
    // ten-minute timeout only to end in the same refused state.
    const failed = yield* failedAttempt;
    if (Option.isSome(failed) && isRefused(failed, version)) {
      yield* logWarning("tess-ship refuses to stage the offered version again", {
        version,
        attempts: failed.value.attempts,
      });
      return yield* new DesktopShipHandoffError({
        step: "download",
        detail: refusalDetail(failed.value, version),
      });
    }

    // An earlier check - the 5-minute launchd one, or a retried download - may have it already.
    if (Option.contains(yield* stagedVersion, version)) {
      yield* logInfo("update already staged", { version });
      return;
    }

    const staged = yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* startTool("check");
        return yield* waitForStaged(handle, version);
      }),
    );

    if (staged) {
      yield* logInfo("update staged", { version });
      return;
    }

    const stillStaged = yield* stagedVersion;
    yield* logWarning("tess-ship did not stage the offered update", {
      version,
      stagedVersion: Option.getOrNull(stillStaged),
    });
    return yield* new DesktopShipHandoffError({
      step: "download",
      detail: `tess-ship did not stage ${version} within ${Duration.toMinutes(STAGE_TIMEOUT)} minutes. Run 'tess-ship status' in Terminal for details.`,
    });
  });

  const ensureInstallWaiter = Effect.gen(function* () {
    // A staged copy from before the failures must not install on the next quit either.
    const staged = yield* stagedVersion;
    const failed = yield* failedAttempt;
    if (Option.isSome(staged) && Option.isSome(failed) && isRefused(failed, staged.value)) {
      yield* logWarning("tess-ship refuses to install the staged version again", {
        version: staged.value,
        attempts: failed.value.attempts,
      });
      return yield* new DesktopShipHandoffError({
        step: "install",
        detail: refusalDetail(failed.value, staged.value),
      });
    }

    const existing = yield* waiterPid;
    if (Option.isSome(existing) && isProcessAlive(existing.value)) {
      yield* logInfo("install waiter already running", { pid: existing.value });
      return;
    }

    yield* logInfo("starting the install waiter");
    const exitCode = yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* startTool("install");
        return yield* handle.exitCode.pipe(
          Effect.mapError(
            () =>
              new DesktopShipHandoffError({
                step: "install",
                detail: "could not read the tess-ship install exit status.",
              }),
          ),
        );
      }),
    );
    if (Number(exitCode) !== 0) {
      return yield* new DesktopShipHandoffError({
        step: "install",
        detail: `tess-ship install exited ${exitCode}. Run 'tess-ship status' in Terminal for details.`,
      });
    }

    const started = yield* waiterPid;
    if (Option.isNone(started) || !isProcessAlive(started.value)) {
      return yield* new DesktopShipHandoffError({
        step: "install",
        detail: "tess-ship left no waiter running, so nothing would install after quitting.",
      });
    }
    yield* logInfo("install waiter running", { pid: started.value });
  }).pipe(Effect.withSpan("desktop.shipHandoff.ensureInstallWaiter"));

  return DesktopShipHandoff.of({ available, stagedVersion, stage, ensureInstallWaiter });
});

export const layer = Layer.effect(DesktopShipHandoff, make);
