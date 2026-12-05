import {
  DESKTOP_UPDATE_IN_PROGRESS_MARKER_FILE,
  ServerSelfUpdateError,
  type ServerSelfUpdateCapability,
  type ServerSelfUpdateInput,
  type ServerSelfUpdateProgressEvent,
  type ServerSelfUpdateProgressStage,
  type ServerSelfUpdateResult,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import {
  CLI_RELEASE_BASE_URL_ENV,
  CLI_RELEASE_REPOSITORY,
  cliReleaseChannelOf,
  cliReleaseIndexPageUrl,
  crossesReleaseTrack,
  newestCliReleaseVersion,
  type CliReleaseChannel,
} from "@t3tools/shared/cliRelease";
import { compareSemverVersions } from "@t3tools/shared/semver";

import packageJson from "../../package.json" with { type: "json" };
import * as ServerConfig from "../config.ts";
import * as DesktopAppUpdate from "../desktopUpdate/DesktopAppUpdate.ts";
import * as DesktopUpdateMarker from "../desktopUpdate/DesktopUpdateMarker.ts";
import { databaseMigrationHead } from "../persistence/databaseMigrationHead.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { managedUpdateMirror, managedUpdateRefusal } from "../policy/managedUpdates.ts";
import * as ProcessRunner from "../processRunner.ts";
import {
  ensurePinnedRuntimeInstalled,
  isUnpublishedRelease,
  pinnedRuntimeCommand,
  pinnedRuntimePaths,
  prunePinnedRuntimes,
  PinnedRuntimeInstallError,
  type PinnedRuntimePaths,
  type PinnedRuntimePreflightBlockedError,
} from "./pinnedRuntime.ts";
import { bootServiceProgramOf, bootServiceUnitPath } from "./bootService.ts";
import { runStagedServicePreflight } from "./servicePreflight.ts";
import * as ServiceLauncherClient from "./serviceLauncherClient.ts";
import { decodeServiceUnit, isExactServiceVersion } from "./serviceProtocol.ts";

/**
 * A machine's own updater, named by the machine. It installs the release this server staged and
 * restarts the service, which is what an install without T3 Code's service launcher needs.
 */
export const SELF_UPDATE_COMMAND_ENV = "T3CODE_SELF_UPDATE_COMMAND";

export function resolveServerSelfUpdateCapability(input: {
  readonly desktopManaged: boolean;
  readonly launcherManaged: boolean;
  /** `T3CODE_SELF_UPDATE_COMMAND`, when the machine sets it. */
  readonly selfUpdateCommand?: string | null | undefined;
}): ServerSelfUpdateCapability | null {
  const command = input.selfUpdateCommand?.trim() ?? "";
  if (input.desktopManaged) {
    return command.length > 0 ? ("respawn" as const) : ("desktop-managed" as const);
  }
  if (input.launcherManaged) return "boot-service" as const;
  return command.length > 0 ? ("respawn" as const) : null;
}

/** The first word is the program; a machine's updater is a short command line, not a shell script. */
function parseSelfUpdateCommand(command: string): {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
} {
  const [program = "", ...args] = command.trim().split(/\s+/u);
  return { command: program, args };
}

/** The staged runtime answers for itself before anything is pointed at it. */
const verifyStagedRuntime = Effect.fn("cloud.server_self_update.verify_staged_runtime")(
  function* (input: {
    readonly runner: ProcessRunner.ProcessRunner["Service"];
    readonly runtime: PinnedRuntimePaths;
    readonly targetVersion: string;
  }) {
    const command = pinnedRuntimeCommand(input.runtime);
    const result = yield* input.runner
      .run({ command: command.command, args: ["--version"], timeout: STAGED_VERSION_TIMEOUT })
      .pipe(
        Effect.mapError(
          (cause) => new PinnedRuntimeInstallError({ step: "running the staged runtime", cause }),
        ),
      );
    if (result.code !== 0 || !result.stdout.includes(input.targetVersion)) {
      return yield* new PinnedRuntimeInstallError({
        step: "running the staged runtime",
        exitCode: Number(result.code),
        stdoutLength: result.stdout.length,
        stderrLength: result.stderr.length,
      });
    }
  },
);

export class ServerSelfUpdate extends Context.Service<
  ServerSelfUpdate,
  {
    readonly update: (
      input: ServerSelfUpdateInput,
      reportProgress?: (
        stage: ServerSelfUpdateProgressStage,
      ) => Effect.Effect<void, ServerSelfUpdateError>,
      onHandoffAccepted?: () => Effect.Effect<void>,
    ) => Effect.Effect<ServerSelfUpdateResult, ServerSelfUpdateError>;
    readonly commitDesktopUpdate: (
      requestId: string,
      onHandoffAccepted?: () => Effect.Effect<void>,
    ) => Effect.Effect<never, ServerSelfUpdateError>;
  }
>()("t3/cloud/selfUpdate/ServerSelfUpdate") {}

/**
 * A server starting from the runtime its launcher settled on means runtimes left by earlier
 * updates can go. The boot service says so through its IPC context. The SSH launcher and the
 * install script's `t3` start this home's pinned runtime directly, without one.
 */
export const pruneRuntimesOnStart = Effect.fn("cloud.server_self_update.prune_on_start")(
  function* (input: { readonly baseDir: string; readonly managed: boolean }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const platform = yield* HostProcess.Platform;
    const executablePath = yield* HostProcess.ExecutablePath;
    const { entryPath } = pinnedRuntimePaths(path, input.baseDir, packageJson.version, platform);
    // The executable path is resolved, so it names the real path of a symlinked T3 home.
    const realEntryPath = yield* fs.realPath(entryPath).pipe(Effect.orElseSucceed(() => entryPath));
    if (!input.managed && executablePath !== entryPath && executablePath !== realEntryPath) {
      return [];
    }
    const unitPath = yield* bootServiceUnitPath();
    // A stopped service's unit still names the launcher runtime it will start.
    const unit =
      unitPath === undefined
        ? Option.none<string>()
        : yield* fs.readFile(unitPath).pipe(Effect.map(decodeServiceUnit), Effect.option);
    const program = Option.flatMapNullishOr(unit, bootServiceProgramOf);
    // The unit may name it through another spelling of a symlinked T3 home.
    const references = Option.isNone(program)
      ? []
      : [
          program.value,
          yield* fs.realPath(program.value).pipe(Effect.orElseSucceed(() => program.value)),
        ];
    const removed = yield* prunePinnedRuntimes({
      baseDir: input.baseDir,
      keep: [packageJson.version],
      references,
    });
    if (removed.length > 0) {
      yield* Effect.logInfo("Removed unused t3 runtimes.", { versions: removed });
    }
    return removed;
  },
);

/** The client checks this when planning; the host checks again because its database may have
 * moved on since (another client updated it). Stable and Nightly each build their own commits,
 * so crossing tracks needs the target release to know every migration this database holds. */
export function trackSwitchBlockReason(input: {
  readonly serverVersion: string;
  readonly targetVersion: string;
  readonly targetDatabaseMigration: number | undefined;
  /** Read only for a crossing; undefined when the database cannot be read. */
  readonly databaseMigration: () => number | undefined;
}): string | null {
  if (!crossesReleaseTrack(input.serverVersion, input.targetVersion)) return null;
  const databaseMigration = input.databaseMigration();
  if (input.targetDatabaseMigration === undefined || databaseMigration === undefined) {
    return `Cannot confirm this database works with t3@${input.targetVersion}. Switch tracks from Settings → About → Update track, which checks it first.`;
  }
  return input.targetDatabaseMigration < databaseMigration
    ? `This database has changes t3@${input.targetVersion} does not support yet; it stays on this release.`
    : null;
}

const ReleaseIndex = Schema.Array(
  Schema.Struct({
    tag_name: Schema.String,
    draft: Schema.optional(Schema.Boolean),
  }),
);
const decodeReleaseIndex = Schema.decodeUnknownEffect(Schema.fromJsonString(ReleaseIndex));

const FALLBACK_RELEASE_INDEX_TIMEOUT = Duration.seconds(15);
const STAGED_VERSION_TIMEOUT = Duration.seconds(60);
const SELF_UPDATE_COMMAND_TIMEOUT = Duration.minutes(10);
const FALLBACK_RELEASE_INDEX_MAX_PAGES = 3;

const resolveLatestPublishedChannelRelease = Effect.fn(
  "cloud.server_self_update.resolve_latest_published_channel_release",
)(function* (
  httpClient: HttpClient.HttpClient,
  channel: CliReleaseChannel,
  maximumVersion: string,
) {
  const environment = yield* Effect.serviceOption(HostProcess.Environment);
  const githubToken = Option.isSome(environment)
    ? environment.value.GH_TOKEN?.trim() || environment.value.GITHUB_TOKEN?.trim() || undefined
    : undefined;
  for (let page = 1; page <= FALLBACK_RELEASE_INDEX_MAX_PAGES; page += 1) {
    const request = HttpClientRequest.get(cliReleaseIndexPageUrl(page)).pipe(
      HttpClientRequest.setHeader("Accept", "application/vnd.github+json"),
    );
    const authenticatedRequest =
      githubToken === undefined
        ? request
        : HttpClientRequest.setHeader(request, "Authorization", `Bearer ${githubToken}`);
    const releases = yield* httpClient.execute(authenticatedRequest).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap((response) => response.text),
      Effect.flatMap((body) => decodeReleaseIndex(body)),
      Effect.timeout(FALLBACK_RELEASE_INDEX_TIMEOUT),
      Effect.option,
    );
    if (Option.isNone(releases)) return undefined;
    const version = newestCliReleaseVersion(releases.value, channel, maximumVersion);
    if (version !== undefined) return version;
    if (releases.value.length === 0) break;
  }
  return undefined;
});

export const make = Effect.fn("cloud.server_self_update.make")(function* () {
  const serverConfig = yield* ServerConfig.ServerConfig;
  const desktopAppUpdate = yield* DesktopAppUpdate.DesktopAppUpdate;
  const policy = yield* ManagedPolicy.ManagedPolicy;
  const launcher = yield* ServiceLauncherClient.ServiceLauncherClient;
  const runner = yield* ProcessRunner.ProcessRunner;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const arch = yield* HostProcess.Architecture;
  const httpClient = yield* HttpClient.HttpClient;
  const mirror = managedUpdateMirror(policy.document);
  const configuredReleaseBaseUrl = Option.getOrUndefined(
    yield* Config.String(CLI_RELEASE_BASE_URL_ENV).pipe(Config.option),
  );
  const releaseBaseUrl = mirror?.feedUrl ?? (configuredReleaseBaseUrl?.trim() || undefined);
  const defaultReleaseBaseUrl = `https://github.com/${CLI_RELEASE_REPOSITORY}/releases/download`;
  const usesDefaultReleaseRepository =
    releaseBaseUrl === undefined || releaseBaseUrl.replace(/\/+$/, "") === defaultReleaseBaseUrl;
  const inFlight = yield* Ref.make(false);

  yield* pruneRuntimesOnStart({ baseDir: serverConfig.baseDir, managed: launcher.managed }).pipe(
    Effect.forkScoped,
  );

  const selfUpdateCommand =
    Option.getOrUndefined(
      yield* Config.String(SELF_UPDATE_COMMAND_ENV).pipe(Config.option),
    )?.trim() || undefined;
  const capability: ServerSelfUpdateCapability | null = resolveServerSelfUpdateCapability({
    desktopManaged: serverConfig.mode === "desktop",
    launcherManaged: launcher.managed,
    selfUpdateCommand,
  });
  const failWith = (reason: string, cause?: unknown) =>
    cause === undefined
      ? new ServerSelfUpdateError({ reason })
      : new ServerSelfUpdateError({ reason, cause });

  const crossesTrackUnsafely = (input: ServerSelfUpdateInput) =>
    trackSwitchBlockReason({
      serverVersion: packageJson.version,
      targetVersion: input.targetVersion,
      targetDatabaseMigration: input.targetDatabaseMigration,
      databaseMigration: () => databaseMigrationHead(serverConfig.dbPath),
    });

  const update: ServerSelfUpdate["Service"]["update"] = Effect.fn(
    "cloud.server_self_update.update",
  )(function* (input, reportProgress = () => Effect.void, onHandoffAccepted = () => Effect.void) {
    const policyRefusal = managedUpdateRefusal(
      policy.document,
      capability === "boot-service" ? cliReleaseChannelOf(input.targetVersion.trim()) : undefined,
    );
    if (policyRefusal !== undefined) {
      return yield* failWith(policyRefusal);
    }
    if (capability === "desktop-managed") {
      const unsafeCrossing = input.channel === undefined ? null : crossesTrackUnsafely(input);
      if (unsafeCrossing !== null) return yield* failWith(unsafeCrossing);
      if (desktopAppUpdate.available) {
        return yield* desktopAppUpdate.run(
          reportProgress,
          input.channel === undefined
            ? undefined
            : { channel: input.channel, targetVersion: input.targetVersion },
        );
      }
      return yield* failWith(
        "This server is managed by the T3 Code desktop app on its machine; update the desktop app to update it.",
      );
    }
    if (capability === "respawn") {
      const unsafeCrossing = crossesTrackUnsafely(input);
      if (unsafeCrossing !== null) return yield* failWith(unsafeCrossing);
      const targetVersion = input.targetVersion.trim();
      if (!isExactServiceVersion(targetVersion)) {
        return yield* failWith(`'${targetVersion}' is not an exact t3 version.`);
      }
      if (selfUpdateCommand === undefined) {
        return yield* failWith("This machine has no updater configured.");
      }
      if (yield* Ref.getAndSet(inFlight, true)) {
        return yield* failWith("A server update is already in progress.");
      }
      const updater = parseSelfUpdateCommand(selfUpdateCommand);
      return yield* Effect.gen(function* () {
        yield* reportProgress("downloading");
        const paths = yield* ensurePinnedRuntimeInstalled({
          baseDir: serverConfig.baseDir,
          version: targetVersion,
          fs,
          path,
          runner,
          httpClient,
          platform,
          arch,
          releaseBaseUrl,
          requirePublishedRelease: mirror !== undefined,
          validate: (runtime) => verifyStagedRuntime({ runner, runtime, targetVersion }),
        }).pipe(
          Effect.mapError((error) =>
            failWith(
              error._tag === "PinnedRuntimePreflightBlockedError"
                ? error.reason
                : `Could not prepare t3@${targetVersion} while ${error.step}.`,
              error,
            ),
          ),
        );
        yield* reportProgress("installing");
        // An install without the launcher starts `t3` itself, so point it at the new runtime first.
        yield* ServiceLauncherClient.repointLaunchers({
          baseDir: serverConfig.baseDir,
          targetVersion,
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
        );
        const restarted = yield* runner
          .run({
            command: updater.command,
            args: [...updater.args, targetVersion],
            timeout: SELF_UPDATE_COMMAND_TIMEOUT,
          })
          .pipe(Effect.option);
        yield* onHandoffAccepted();
        if (Option.isSome(restarted) && restarted.value.code !== 0) {
          return yield* failWith(
            `${selfUpdateCommand} exited with code ${Number(restarted.value.code)}.`,
          );
        }
        yield* Effect.logInfo("Server update staged; the machine's updater takes it from here.", {
          targetVersion,
          updater: selfUpdateCommand,
          runtimePath: paths.entryPath,
        });
        return { targetVersion, method: "respawn" as const };
      }).pipe(Effect.onError(() => Ref.set(inFlight, false)));
    }
    // The target must accept the launcher that will run it, which can be older than this server.
    const launcherProtocol = launcher.protocol;
    if (capability === null || launcherProtocol === undefined) {
      return yield* failWith(
        "Remote updates require the T3 Code background service. Run `t3 service install` on the server machine.",
      );
    }

    const unsafeCrossing = crossesTrackUnsafely(input);
    if (unsafeCrossing !== null) return yield* failWith(unsafeCrossing);
    const targetVersion = input.targetVersion.trim();
    if (!isExactServiceVersion(targetVersion)) {
      return yield* failWith(`'${targetVersion}' is not an exact t3 version.`);
    }
    if (yield* Ref.getAndSet(inFlight, true)) {
      return yield* failWith("A server update is already in progress.");
    }

    return yield* Effect.gen(function* () {
      yield* reportProgress("downloading");
      const prepareRuntime = (version: string) =>
        ensurePinnedRuntimeInstalled({
          baseDir: serverConfig.baseDir,
          version,
          fs,
          path,
          runner,
          httpClient,
          platform,
          arch,
          releaseBaseUrl,
          requirePublishedRelease: mirror !== undefined,
          validate: (runtime) =>
            runStagedServicePreflight({
              runner,
              runtime,
              targetVersion: version,
              databasePath: serverConfig.dbPath,
              launcherProtocol,
            }),
        });

      const formatPrepareError = (
        version: string,
        error: PinnedRuntimeInstallError | PinnedRuntimePreflightBlockedError,
      ) => {
        if (error._tag === "PinnedRuntimePreflightBlockedError") {
          return failWith(error.reason, error);
        }
        if (mirror !== undefined && isUnpublishedRelease(error)) {
          return failWith(
            `${mirror.organization}'s update mirror has no t3@${version} for this machine.`,
            error,
          );
        }
        const downloadFailure = [
          error.httpStatus === undefined ? undefined : `HTTP ${error.httpStatus}`,
          error.downloadHost === undefined ? undefined : `from ${error.downloadHost}`,
        ]
          .filter((part) => part !== undefined)
          .join(" ");
        return failWith(
          `Could not prepare t3@${version} while ${error.step}${downloadFailure ? ` (${downloadFailure})` : ""}.`,
          error,
        );
      };

      const { paths, resolvedTargetVersion } = yield* prepareRuntime(targetVersion).pipe(
        Effect.map((installedPaths) => ({
          paths: installedPaths,
          resolvedTargetVersion: targetVersion,
        })),
        Effect.catch((error) => {
          // Local or fork desktop builds may advertise an unpublished version; fall back to the
          // newest published release on the same track from CLI_RELEASE_REPOSITORY.
          if (
            mirror === undefined &&
            usesDefaultReleaseRepository &&
            !crossesReleaseTrack(packageJson.version, targetVersion) &&
            isUnpublishedRelease(error)
          ) {
            return Effect.gen(function* () {
              const channel = cliReleaseChannelOf(targetVersion);
              const latestPublished = yield* resolveLatestPublishedChannelRelease(
                httpClient,
                channel,
                targetVersion,
              );
              if (latestPublished === undefined) {
                return yield* failWith(
                  `No ${channel} release is published on ${CLI_RELEASE_REPOSITORY} yet (requested t3@${targetVersion}).`,
                  error,
                );
              }
              if (compareSemverVersions(latestPublished, packageJson.version) <= 0) {
                return yield* failWith(
                  `t3@${targetVersion} is not published on ${CLI_RELEASE_REPOSITORY}, and this server is already on the latest ${channel} release (${packageJson.version}).`,
                  error,
                );
              }
              if (latestPublished === targetVersion) {
                return yield* failWith(formatPrepareError(targetVersion, error).reason, error);
              }
              yield* Effect.logInfo(
                "Requested server release is unpublished; falling back to latest published release.",
                {
                  requestedVersion: targetVersion,
                  fallbackVersion: latestPublished,
                  repository: CLI_RELEASE_REPOSITORY,
                },
              );
              const fallbackPaths = yield* prepareRuntime(latestPublished).pipe(
                Effect.mapError((fallbackError) =>
                  formatPrepareError(latestPublished, fallbackError),
                ),
              );
              return { paths: fallbackPaths, resolvedTargetVersion: latestPublished };
            });
          }
          return Effect.fail(formatPrepareError(targetVersion, error));
        }),
      );

      if (input.stageOnly === true) {
        yield* Ref.set(inFlight, false);
        return { targetVersion: resolvedTargetVersion, method: "boot-service" as const };
      }
      yield* reportProgress("installing");
      const updateId = yield* Effect.uninterruptible(
        launcher
          .requestUpdate({ targetVersion: resolvedTargetVersion, dbPath: serverConfig.dbPath })
          .pipe(
            Effect.mapError((error) =>
              failWith(
                error._tag === "ServiceLauncherRejectedError"
                  ? error.reason
                  : "Could not ask the service launcher to activate the prepared update.",
                error,
              ),
            ),
            // The launcher stops this server next; one from before its serving lock holds nothing
            // until the new server starts, so this marker is what an SSH launch waits on.
            Effect.tap(() =>
              DesktopUpdateMarker.publish(
                path.join(serverConfig.baseDir, "runtime", DESKTOP_UPDATE_IN_PROGRESS_MARKER_FILE),
              ).pipe(
                Effect.provideService(FileSystem.FileSystem, fs),
                Effect.ignore({ log: true }),
              ),
            ),
            Effect.tap(() => onHandoffAccepted()),
          ),
      );

      yield* Effect.logInfo("Server update prepared; handing off to the service launcher.", {
        updateId,
        targetVersion: resolvedTargetVersion,
        runtimePath: paths.entryPath,
      });
      return { targetVersion: resolvedTargetVersion, method: "boot-service" as const, updateId };
    }).pipe(Effect.onError(() => Ref.set(inFlight, false)));
  });

  return ServerSelfUpdate.of({
    update,
    commitDesktopUpdate: Effect.fn("ServerSelfUpdate.commitDesktopUpdate")(
      function (requestId, onHandoffAccepted) {
        return desktopAppUpdate.commit(requestId, onHandoffAccepted);
      },
    ),
  });
});

export const layer = Layer.effect(ServerSelfUpdate, make()).pipe(
  Layer.provide(ProcessRunner.layer),
);

// The update outlives client sockets; progress offers to a closed queue are ignored.
export const updateProgressStream = (
  selfUpdate: ServerSelfUpdate["Service"],
  input: ServerSelfUpdateInput,
) =>
  Stream.callback<ServerSelfUpdateProgressEvent, ServerSelfUpdateError>((queue) => {
    const offer = (event: ServerSelfUpdateProgressEvent) =>
      Queue.offer(queue, event).pipe(Effect.ignore);

    return selfUpdate
      .update(input, (stage) => offer({ type: "progress", stage }))
      .pipe(
        Effect.flatMap((result) => offer({ type: "complete", result })),
        Effect.catchTags({
          ServerSelfUpdateError: (error) => Queue.fail(queue, error).pipe(Effect.ignore),
        }),
        Effect.andThen(Queue.end(queue).pipe(Effect.ignore)),
        Effect.forkDetach,
      );
  });
