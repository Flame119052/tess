import {
  type ModelCapabilities,
  ProviderDriverKind,
  type ServerProviderAuth,
  type ServerProviderModel,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { createModelCapabilities } from "@t3tools/shared/model";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import { ChildProcess, type ChildProcessSpawner } from "effect/process";

import {
  buildServerProvider,
  COMPACT_SLASH_COMMAND,
  isCommandMissingCause,
  parseCliVersionResult,
  type ProviderProbeResult,
  providerModelsFromSettings,
  providerProbeEnvironment,
  resolveProviderProbeTimeoutMs,
  type ServerProviderDraft,
  spawnAndCollect,
} from "@t3tools/provider-core/server/snapshotProbe";

import type { DevinSettings } from "../settings.ts";
import {
  DEVIN_API_KEY_ENV,
  devinAccountsDirectory,
  devinDataDirectory,
  devinHome,
  listDevinPoolAccountFiles,
  readDevinPoolAccounts,
  readDevinSavedLogin,
} from "./credentials.ts";
import { isDevinPoolExecutable, resolveDevinExecutable } from "./executable.ts";

const DEVIN_DRIVER_KIND = ProviderDriverKind.make("devin");
const DEVIN_PRESENTATION = { displayName: "Devin" } as const;
const EMPTY_CAPABILITIES: ModelCapabilities = createModelCapabilities({ optionDescriptors: [] });
const DEVIN_BUILT_IN_MODELS: ReadonlyArray<ServerProviderModel> = [
  { slug: "default", name: "Devin default", isCustom: false, capabilities: EMPTY_CAPABILITIES },
];
const VERSION_PROBE_TIMEOUT_MS = 10_000;

const snapshot = (settings: DevinSettings, checkedAt: string, probe: ProviderProbeResult) =>
  buildServerProvider({
    driver: DEVIN_DRIVER_KIND,
    presentation: DEVIN_PRESENTATION,
    enabled: settings.enabled,
    checkedAt,
    models: providerModelsFromSettings(
      DEVIN_BUILT_IN_MODELS,
      settings.customModels,
      EMPTY_CAPABILITIES,
    ),
    // Sent as a prompt only to sessions that advertise `compact`; see compactViaAdvertisedCommand.
    slashCommands: [COMPACT_SLASH_COMMAND],
    probe,
  });

export const buildInitialDevinProviderSnapshot = Effect.fn(
  "DevinProvider.buildInitialDevinProviderSnapshot",
)(function* (settings: DevinSettings): Effect.fn.Return<ServerProviderDraft> {
  return snapshot(settings, DateTime.formatIso(yield* DateTime.now), {
    installed: settings.enabled,
    version: null,
    status: "warning",
    auth: { status: "unknown" },
    message: settings.enabled
      ? "Checking Devin CLI availability..."
      : "Devin is disabled in Tess settings.",
  });
});

/**
 * Devin's sign-in from what is on disk and in the environment. It reads files only: no
 * `devin auth status`, no ACP session, and nothing that could start a login.
 */
const detectDevinAuth = Effect.fn("DevinProvider.detectDevinAuth")(function* (
  settings: Pick<DevinSettings, "accountsDirectory">,
  environment: NodeJS.ProcessEnv,
  command: string,
): Effect.fn.Return<ServerProviderAuth, never, FileSystem.FileSystem | Path.Path> {
  if (environment[DEVIN_API_KEY_ENV]?.trim()) {
    return { status: "authenticated", type: "api_key", label: "Devin API key" };
  }
  const path = yield* Path.Path;
  const home = devinHome(environment, yield* HostProcess.HomeDirectory);
  const pool =
    settings.accountsDirectory || isDevinPoolExecutable(command)
      ? yield* readDevinPoolAccounts(
          yield* listDevinPoolAccountFiles(
            devinAccountsDirectory(settings.accountsDirectory, home, path),
          ),
        )
      : [];
  if (pool.length > 0) {
    return {
      status: "authenticated",
      label: pool.length === 1 ? "Devin account pool" : `Devin account pool (${pool.length})`,
    };
  }
  const saved = yield* readDevinSavedLogin(devinDataDirectory(environment, home, path));
  if (saved._tag === "read" && saved.key !== undefined) {
    return { status: "authenticated", label: "Devin account" };
  }
  return saved._tag === "unreadable" ? { status: "unknown" } : { status: "unauthenticated" };
});

export const checkDevinProviderStatus = Effect.fn("checkDevinProviderStatus")(function* (
  settings: DevinSettings,
  environment: NodeJS.ProcessEnv,
): Effect.fn.Return<
  ServerProviderDraft,
  never,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  if (!settings.enabled) {
    return snapshot(settings, checkedAt, {
      installed: false,
      version: null,
      status: "warning",
      auth: { status: "unknown" },
      message: "Devin is disabled in Tess settings.",
    });
  }

  const probeEnvironment = providerProbeEnvironment(environment);
  const executable = yield* resolveDevinExecutable(
    settings,
    devinHome(environment, yield* HostProcess.HomeDirectory),
    yield* HostProcess.Platform,
  );
  const versionResult = yield* resolveSpawnCommand(executable.versionCommand, ["--version"], {
    env: probeEnvironment,
  }).pipe(
    Effect.flatMap((spawnCommand) =>
      spawnAndCollect(
        executable.versionCommand,
        ChildProcess.make(spawnCommand.command, spawnCommand.args, {
          env: probeEnvironment,
          shell: spawnCommand.shell,
        }),
      ),
    ),
    Effect.timeoutOption(
      resolveProviderProbeTimeoutMs("devin", VERSION_PROBE_TIMEOUT_MS, environment),
    ),
    Effect.result,
  );
  if (Result.isFailure(versionResult) || Option.isNone(versionResult.success)) {
    const missing = Result.isFailure(versionResult) && isCommandMissingCause(versionResult.failure);
    return snapshot(settings, checkedAt, {
      installed: !missing,
      version: null,
      status: "error",
      auth: { status: "unknown" },
      message: missing
        ? "Devin CLI (`devin`) is not installed or not on PATH."
        : "Failed to run `devin --version`.",
    });
  }
  const versionOutput = versionResult.success.value;
  const version = parseCliVersionResult(versionOutput);
  if (versionOutput.code !== 0) {
    return snapshot(settings, checkedAt, {
      installed: true,
      version,
      status: "error",
      auth: { status: "unknown" },
      message: "Devin CLI is installed but failed to run.",
    });
  }

  const auth = yield* detectDevinAuth(settings, environment, executable.command);
  return snapshot(settings, checkedAt, {
    installed: true,
    version,
    status:
      auth.status === "authenticated" ? "ready" : auth.status === "unknown" ? "warning" : "error",
    auth,
    ...(auth.status === "unauthenticated"
      ? { message: "Devin CLI is installed but not signed in. Run `devin auth login`." }
      : auth.status === "unknown"
        ? { message: "Could not confirm the Devin sign-in. Run `devin auth status` to check." }
        : {}),
  });
});
