// oxlint-disable-next-line effecttsgo/node-builtin-import -- Subscribe before reading the first stage so a publication cannot fall between them.
import * as NodeFS from "node:fs";

import { parseSemver } from "@t3tools/shared/semver";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopObservability from "../app/DesktopObservability.ts";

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

class DesktopShipWatchError extends Schema.TaggedError<DesktopShipWatchError>()(
  "DesktopShipWatchError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not watch the Tess Ship state directory.";
  }
}

export interface StagedUpdate {
  readonly version: string;
  readonly releaseNotes: ReadonlyArray<{
    readonly version: string;
    readonly subjects: ReadonlyArray<string>;
  }>;
}

export class DesktopShipHandoff extends Context.Service<
  DesktopShipHandoff,
  {
    readonly available: boolean;
    readonly stagedUpdate: Effect.Effect<Option.Option<StagedUpdate>>;
    readonly stagedUpdates: Stream.Stream<Option.Option<StagedUpdate>>;
    readonly stage: (version: string) => Effect.Effect<void, DesktopShipHandoffError>;
    readonly install: (version: string) => Effect.Effect<void, DesktopShipHandoffError>;
  }
>()("@t3tools/desktop/updates/DesktopShipHandoff") {}

const { logWarning } = DesktopObservability.makeComponentLogger("desktop-ship-handoff");

function readField(raw: string, key: string): string | undefined {
  return raw
    .split("\n")
    .find((line) => line.startsWith(`${key}=`))
    ?.slice(key.length + 1);
}

function parseStagedUpdate(raw: string): Option.Option<StagedUpdate> {
  const version = readField(raw, "version");
  const commit = readField(raw, "commit");
  if (!version || !parseSemver(version) || !commit) return Option.none();

  const groups: Array<{ version: string; subjects: string[] }> = [];
  let group: (typeof groups)[number] | undefined;
  for (const line of raw.split("\n")) {
    if (line.startsWith("build=")) {
      const build = line.slice("build=".length);
      group = parseSemver(build) ? { version: build, subjects: [] } : undefined;
      if (group) groups.push(group);
    } else if (line.startsWith("note=") && group) {
      group.subjects.push(line.slice("note=".length));
    }
  }
  return Option.some({ version, releaseNotes: groups });
}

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
  // tess-ship may stage bundles outside the state dir; its stage-root pointer file is the one
  // source launchd, tess-ship and this handoff all read. The env var wins in tess-ship itself,
  // which rewrites the pointer whenever it actually stages from a configured root.
  const shipStageDir = Effect.gen(function* () {
    const dir = yield* shipStateDir;
    const pointer = yield* fileSystem
      .readFileString(environment.path.join(dir, "stage-root"))
      .pipe(Effect.orElseSucceed(() => ""));
    const trimmed = pointer.trim().split("\n")[0]?.trim() ?? "";
    return trimmed.length > 0 ? trimmed : dir;
  });
  const available =
    environment.platform === "darwin" && (preferredToolExecutable || legacyToolExecutable);

  const stagedUpdate = Effect.gen(function* () {
    const stagedInfoPath = yield* Effect.map(shipStageDir, (dir) =>
      environment.path.join(dir, "staged", "info"),
    );
    const staged = yield* fileSystem.readFileString(stagedInfoPath).pipe(
      Effect.map(parseStagedUpdate),
      Effect.orElseSucceed(() => Option.none<StagedUpdate>()),
    );
    if (Option.isNone(staged)) return staged;
    const refusal = yield* readShipStateFile("failed-attempts").pipe(Effect.option);
    if (
      Option.isSome(refusal) &&
      readField(refusal.value, "version") === staged.value.version &&
      Number(readField(refusal.value, "attempts")) >= 2
    ) {
      return Option.none<StagedUpdate>();
    }
    return staged;
  });

  const stagedUpdates = Stream.unwrap(
    shipStageDir.pipe(
      Effect.tap((directory) => fileSystem.makeDirectory(directory, { recursive: true })),
      Effect.map((directory) =>
        Stream.callback<void, DesktopShipWatchError>((queue) =>
          Effect.acquireRelease(
            Effect.try({
              try: () => {
                const watcher = NodeFS.watch(directory, { persistent: false }, () => {
                  Queue.offerUnsafe(queue, undefined);
                });
                watcher.on("error", (cause) =>
                  Queue.failCauseUnsafe(queue, Cause.fail(new DesktopShipWatchError({ cause }))),
                );
                Queue.offerUnsafe(queue, undefined);
                return watcher;
              },
              catch: (cause) => new DesktopShipWatchError({ cause }),
            }),
            (watcher) => Effect.sync(() => watcher.close()),
          ),
        ),
      ),
    ),
  ).pipe(
    Stream.debounce("100 millis"),
    Stream.mapEffect(() => stagedUpdate),
    Stream.catch((error) => Stream.fromEffect(logWarning(error.message)).pipe(Stream.drain)),
  );

  const stage = Effect.fn("DesktopShipHandoff.stage")(function* (version: string) {
    const staged = yield* stagedUpdate;
    if (Option.isSome(staged) && staged.value.version === version) return;
    return yield* new DesktopShipHandoffError({
      step: "download",
      detail: `Tess Ship no longer has ${version} staged.`,
    });
  });

  const install = Effect.fn("DesktopShipHandoff.install")(function* (version: string) {
    yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make(tool, ["install", "--from-app", version], {
            // Older apps start the helper before the quit dialog and cannot signal cancellation.
            env: { TESS_SHIP_CONFIRMED_QUIT: version },
            extendEnv: true,
            stdin: "ignore",
            stdout: "ignore",
            stderr: "pipe",
          }),
        );
        return yield* Effect.all(
          {
            exitCode: handle.exitCode,
            detail: handle.stderr.pipe(
              Stream.decodeText(),
              Stream.runFold(
                () => "",
                (text, chunk) => (text + chunk).slice(-1024),
              ),
              Effect.orElseSucceed(() => ""),
            ),
          },
          { concurrency: "unbounded" },
        );
      }),
    ).pipe(
      Effect.mapError(
        // oxlint-disable-next-line t3code/require-error-cause -- Process errors can include the full installer arguments and local paths.
        () => new DesktopShipHandoffError({ step: "install", detail: `could not run ${tool}.` }),
      ),
      Effect.flatMap(({ exitCode, detail }) =>
        Number(exitCode) === 0
          ? Effect.void
          : Effect.fail(
              new DesktopShipHandoffError({
                step: "install",
                detail:
                  detail.trim() ||
                  `tess-ship install exited ${exitCode}. Run 'tess-ship status' in Terminal for details.`,
              }),
            ),
      ),
    );
  });

  return DesktopShipHandoff.of({ available, stagedUpdate, stagedUpdates, stage, install });
});

export const layer = Layer.effect(DesktopShipHandoff, make);
