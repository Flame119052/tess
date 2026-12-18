import * as Option from "effect/Option";
import {
  EnvironmentId,
  ORCHESTRATION_PROTOCOL_VERSION,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  type ExecutionEnvironmentDescriptor,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { readTessEnv } from "@t3tools/shared/tessEnvironment";
import { MAX_SOCKET_ACK_WINDOW } from "@t3tools/shared/socketFrameParts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import packageJson from "../../package.json" with { type: "json" };
import { resolveServerInstallation } from "../cli/invocation.ts";
import { resolveServerSelfUpdateCapability, SELF_UPDATE_COMMAND_ENV } from "../cloud/selfUpdate.ts";
import { resolveServiceLauncherMode } from "../cloud/serviceLauncherClient.ts";
import * as ServerConfig from "../config.ts";
import { databaseMigrationHead } from "../persistence/databaseMigrationHead.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import { isSpeechPlatformSupported } from "../speech/platform.ts";
import { resolveServerEnvironmentLabel } from "./ServerEnvironmentLabel.ts";
import { ServerEnvironmentIdentity, layerIdentity } from "./ServerEnvironmentIdentity.ts";
export {
  ServerEnvironmentIdentity,
  ServerEnvironmentIdPersistenceError,
  layerIdentity,
} from "./ServerEnvironmentIdentity.ts";
import { detectServerEnvironmentMachineKind } from "./ServerEnvironmentMachine.ts";

export class ServerEnvironment extends Context.Service<
  ServerEnvironment,
  {
    readonly getEnvironmentId: Effect.Effect<EnvironmentId>;
    readonly getDescriptor: Effect.Effect<ExecutionEnvironmentDescriptor>;
  }
>()("t3/environment/ServerEnvironment") {}

function platformOs(platform: NodeJS.Platform): ExecutionEnvironmentDescriptor["platform"]["os"] {
  switch (platform) {
    case "darwin":
      return "darwin";
    case "linux":
      return "linux";
    case "win32":
      return "windows";
    default:
      return "unknown";
  }
}

function platformArch(
  architecture: NodeJS.Architecture,
): ExecutionEnvironmentDescriptor["platform"]["arch"] {
  switch (architecture) {
    case "arm64":
      return "arm64";
    case "x64":
      return "x64";
    default:
      return "other";
  }
}

/** @public */
export const make = Effect.gen(function* () {
  const path = yield* Path.Path;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const identity = yield* ServerEnvironmentIdentity;
  const hostPlatform = yield* HostProcess.Platform;
  const hostArchitecture = yield* HostProcess.Architecture;
  const hostLibc = hostPlatform === "linux" ? yield* HostProcess.LinuxLibc : undefined;
  const environmentId = yield* identity.getEnvironmentId;
  const cwdBaseName = path.basename(serverConfig.cwd).trim();
  // Host label and machine probes spawn OS commands; run them concurrently with startup and join on descriptor reads.
  const hostMetadataFiber = yield* Effect.all(
    {
      label: resolveServerEnvironmentLabel({ cwdBaseName }),
      machine: detectServerEnvironmentMachineKind(),
    },
    { concurrency: "unbounded" },
  ).pipe(Effect.forkScoped);
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const launcher = yield* resolveServiceLauncherMode();
  const serverSelfUpdate = resolveServerSelfUpdateCapability({
    desktopManaged: serverConfig.mode === "desktop",
    launcherManaged: launcher.managed,
    // The machine's own updater, named in its service definition.
    selfUpdateCommand: readTessEnv(yield* HostProcess.Environment, SELF_UPDATE_COMMAND_ENV),
  });
  const serverInstallation = serverSelfUpdate === null ? yield* resolveServerInstallation : null;
  // The desktop reports whether it can install updates; requests travel over its control fd.
  const desktopAppUpdate =
    serverSelfUpdate === "desktop-managed" &&
    serverConfig.desktopAppUpdate === true &&
    serverConfig.desktopTelemetryControlFd !== undefined;

  const databaseMigration = databaseMigrationHead(serverConfig.dbPath);
  const baseDescriptor: Omit<ExecutionEnvironmentDescriptor, "label" | "platform"> = {
    environmentId,
    serverVersion: packageJson.version,
    orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
    ...(databaseMigration === undefined ? {} : { databaseMigration }),
    capabilities: {
      sharedSettingsReplay: true,
      repositoryIdentity: true,
      connectionProbe: true,
      attachmentUploads: true,
      accessTokenRenewal: true,
      sessionKeyPairing: true,
      questionAttachments: true,
      fileAttachments: { maxUploadBytes: PROVIDER_SEND_TURN_MAX_FILE_BYTES },
      pullRequests: true,
      pullRequestChecks: true,
      issues: true,
      linkedThreadRefreshes: true,
      issueLinkedThreads: true,
      gitLabIssueSummaries: true,
      issueTrackerAccounts: true,
      sideChats: true,
      vcsBranchStatus: true,
      inlineMessageContext: true,
      requiredWorktreeBootstrap: true,
      threadSettlement: true,
      threadAutoSettlement: true,
      storageCleanup: true,
      storageCleanupRun: true,
      databaseStorage: true,
      otlpEndpointCheck: true,
      textGeneratorUpdates: true,
      agentMcpServerUpdates: true,
      secretSourceCheck: true,
      projectWorktreeCleanup: true,
      settledWorktreeCleanup: true,
      worktreesDirectory: true,
      ...(hostPlatform === "darwin" ? { fastWorktreeCheckout: true } : {}),
      threadAutoSettlementScope: true,
      threadRestartContinuation: true,
      projectSettingsOverrides: true,
      projectProviderInstanceOverrides: true,
      threadSnooze: true,
      threadForceStop: true,
      hostPressure: true,
      loadGuard: true,
      environmentThemes: true,
      usageLimitSources: true,
      hubAccountManagement: true,
      providerWorkspaceSnapshotsOnDemand: true,
      providerRoutingCheck: true,
      modelCatalogRefresh: true,
      usagePriceOverrides: true,
      usageModelAliases: true,
      threadPinning: true,
      threadPinReorder: true,
      threadActiveReorder: true,
      threadAutoSettleOptOut: true,
      threadProjectFromScratch: true,
      threadTitleRegeneration: true,
      commandOutputStreaming: true,
      threadVisitedTracking: true,
      threadPullRequests: true,
      threadPullRequestWatch: true,
      pullRequestStackActions: true,
      threadPullRequestLinking: true,
      serverResolvedCommandContext: true,
      threadStop: true,
      threadWorkspaceMoves: true,
      ...(hostPlatform === "win32" ? {} : { localServerStop: true }),
      previewTunnelSetting: true,
      environmentIcon: true,
      environmentName: true,
      projectCloneTracking: true,
      projectOrganization: true,
      ignoredFileListing: true,
      ignoredFileSearch: true,
      oneTimeSchedules: true,
      freshContext: true,
      scheduledTaskThreadModes: true,
      cliReleaseMetadata: true,
      scheduledTaskGateScripts: true,
      voiceTranscription: isSpeechPlatformSupported(hostPlatform, hostArchitecture, hostLibc),
      cloudVoiceTranscription: true,
      voicePcm16: true,
      ...(serverSelfUpdate === null ? {} : { serverSelfUpdate }),
      ...(serverInstallation === null ? {} : { serverInstallation }),
      ...(serverSelfUpdate === "boot-service" || desktopAppUpdate
        ? { serverSelfUpdateProgress: true }
        : {}),
      ...(serverSelfUpdate === "boot-service" ? { serverUpdateStaging: true } : {}),
      ...(desktopAppUpdate ? { desktopAppUpdate: true, desktopAppChannelSwitch: true } : {}),
      serverBrowser: true,
      peerLinks: true,
      threadGroups: true,
      mcpModeLimitHeader: true,
      linkFence: true,
      linkThreadStream: true,
      linkClientPairing: true,
      linkPairingForLink: true,
      peerAutoLink: true,
      peerLinkChecks: true,
      providerSignInSource: true,
      providerSignInsToWorkers: true,
      providerSignInBackups: true,
      threadImport: true,
      runScopedThreadWait: true,
      mcpApprovalCodes: true,
      peerLinkPairingCodes: true,
      shellThreadFamilies: true,
      shellOlderSettled: true,
      htmlPreviewTheme: true,
      wsAckWindow: MAX_SOCKET_ACK_WINDOW,
    },
  };

  // A settings `environmentName` renames this environment live; empty uses the machine's name.
  // Settings are cached in memory, but a reload can wait on disk, so a stall keeps the last name.
  let lastEnvironmentName = "";
  const environmentName = serverSettings.getSettings.pipe(
    Effect.map((settings) => {
      lastEnvironmentName = settings.environmentName.trim();
      return lastEnvironmentName;
    }),
    Effect.timeoutOption("1 second"),
    Effect.map(Option.getOrElse(() => lastEnvironmentName)),
    Effect.orElseSucceed(() => lastEnvironmentName),
  );

  return ServerEnvironment.of({
    getEnvironmentId: Effect.succeed(environmentId),
    getDescriptor: Effect.gen(function* () {
      const [{ label: machineLabel, machine }, name] = yield* Effect.all(
        [Fiber.join(hostMetadataFiber), environmentName],
        {
          concurrency: "unbounded",
        },
      );
      return {
        ...baseDescriptor,
        label: name || machineLabel,
        platform: {
          os: platformOs(hostPlatform),
          arch: platformArch(hostArchitecture),
          ...(machine === null ? {} : { machine }),
        },
      };
    }),
  });
});

export const layer = Layer.effect(ServerEnvironment, make).pipe(
  Layer.provideMerge(layerIdentity),
  Layer.provide(ProcessRunner.layer),
);
