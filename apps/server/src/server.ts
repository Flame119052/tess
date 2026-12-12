import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as DatabaseMigrationProgress from "./persistence/DatabaseMigrationProgress.ts";
import * as AssetSigner from "./assets/AssetSigner.ts";
import * as WorkspacePreviewRevisions from "./assets/WorkspacePreviewRevisions.ts";
import * as DatabaseStorage from "./persistence/DatabaseStorage.ts";
import * as StorageCleanup from "./storageCleanup.ts";
import * as PullRequestSyncReactor from "./orchestration-v2/PullRequestSyncReactor.ts";
import * as PullRequestWatchReactor from "./orchestration-v2/PullRequestWatchReactor.ts";
import * as DelegatedTaskQuestionReactor from "./orchestration-v2/DelegatedTaskQuestionReactor.ts";
import * as MilestoneHub from "./milestones/MilestoneHub.ts";
import * as OrchestrationMilestones from "./milestones/OrchestrationMilestones.ts";
// Effect wraps this raw Node HTTP server after its startup and write-error guards attach.
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeHttp from "node:http";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentHttpApi, type RepositoryIdentity } from "@t3tools/contracts";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpRouter, HttpServer } from "effect/http";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as BackgroundPolicy from "./background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "./background/HostPowerMonitor.ts";
import * as KeepAwake from "./background/KeepAwake.ts";
import * as ServerConfig from "./config.ts";
import { removeConnectState, stopOrphanedRelayClients } from "./connectCleanup.ts";
import { withRootRequestSpans, withUntracedRequests } from "./http.ts";
import * as ServerHttp from "./http.ts";
import {
  guardHttpResponseWriteErrors,
  keepIdleConnections,
  rejectRequestsUntilServing,
} from "./httpResponseErrorGuard.ts";
import { resolveLauncherPath } from "./cloud/pinnedRuntime.ts";
import { fixPath } from "./os-jank.ts";
import * as Ws from "./ws.ts";
import * as AgentScopeLive from "./process/agentScope.ts";
import * as ExternalLauncher from "./process/externalLauncher.ts";
import * as AsarSafeFileSystem from "./AsarSafeFileSystem.ts";
import * as ProcessLauncher from "./process/ProcessLauncher.ts";
import * as SpawnWorker from "./process/SpawnWorker.ts";
import * as NodePtyAdapter from "./terminal/NodePtyAdapter.ts";
import * as PullRequestHttp from "./pullRequest/http.ts";
import * as SpeechModelStore from "./speech/SpeechModelStore.ts";
import * as SpeechService from "./speech/SpeechService.ts";
import * as TtsModelStore from "./speech/TtsModelStore.ts";
import * as TessVoiceSidecar from "./speech/TessVoiceSidecar.ts";
import * as TtsService from "./speech/TtsService.ts";
import * as VoiceMemoryCoordinator from "./speech/VoiceMemoryCoordinator.ts";
import * as VoiceModulesService from "./speech/VoiceModulesService.ts";
import * as WakeWordService from "./speech/WakeWordService.ts";
import * as VoiceProfileService from "./speech/VoiceProfileService.ts";
import * as CloudSpeech from "./speech/CloudSpeech.ts";
import { speechHttpApiLayer } from "./speech/http.ts";
import { speechStreamRouteLayer } from "./speech/stream.ts";
import { wakeWordStreamRouteLayer } from "./speech/wakeStream.ts";
import { ttsEventsRouteLayer } from "./speech/ttsEvents.ts";
import { voiceProfileEventsRouteLayer } from "./speech/voiceProfileEvents.ts";
// tess: Tess's fast server-side agent runtime
import * as TessBrainService from "./tess/TessBrainService.ts";
import * as TessConnectorService from "./tess/TessConnectorService.ts";
import * as TessHttp from "./tess/http.ts";
import * as TessActiveHostHttp from "./tess/activeHostHttp.ts";
import * as TessActiveHostProxy from "./tess/activeHostProxy.ts";
import * as TessSettingsOutbox from "./tess/TessSettingsOutbox.ts";
import * as TessCallerDeviceBridge from "./tess/TessCallerDeviceBridge.ts";
import * as TessCallerDeviceGrants from "./tess/callerDevices/TessCallerDeviceGrants.ts";
import * as TessCallerDeviceRemote from "./tess/callerDevices/TessCallerDeviceRemote.ts";
import * as TessCallerDevicesHttp from "./tess/callerDevices/http.ts";
import * as TessDeviceToolRouter from "./tess/callerDevices/TessDeviceToolRouter.ts";
import * as TessLocalDevices from "./tess/callerDevices/TessLocalDevices.ts";
import * as TessBrowserHttp from "./tess/browserHttp.ts";
import { layerTessBrowserToolRegistration } from "./tess/TessBrowserTools.ts";
import { layerTessScreenToolRegistration } from "./tess/TessScreenTools.ts";
import { layerTessExtensionToolRegistration } from "./tess/TessExtensionTools.ts";
import { layerTessComputerUseToolRegistration } from "./tess/TessComputerUseTools.ts";
import * as ComputerUseService from "./computerUse/ComputerUseService.ts";
import * as BrowserExtensionService from "./browserExtension/BrowserExtensionService.ts";
import * as TessBrowserService from "./tess/TessBrowserService.ts";
import { layerTessWorkerToolRegistration } from "./tess/TessWorkerTools.ts";
import * as TessWorkerService from "./tess/TessWorkerService.ts";
import * as TessWorkersHttp from "./tess/workersHttp.ts";
import * as TessModelClient from "./tess/TessModelClient.ts";
import * as TessContextService from "./tess/TessContextService.ts";
import * as TessIntentDecisionService from "./tess/TessIntentDecisionService.ts";
import * as TessLiveAwarenessService from "./tess/TessLiveAwarenessService.ts";
import * as TessMemoryService from "./tess/TessMemoryService.ts";
import * as TessPersonalMemoryService from "./tess/TessPersonalMemoryService.ts";
import * as TessDreamService from "./tess/TessDreamService.ts";
import * as TessProactiveService from "./tess/TessProactiveService.ts";
import * as TessProfileService from "./tess/TessProfileService.ts";
import * as TessActivityAwarenessService from "./tess/TessActivityAwarenessService.ts";
import * as TessActivityCapture from "./tess/TessActivityCapture.ts";
import * as TessRuntimeService from "./tess/TessRuntimeService.ts";
import * as TessSessionArchiveService from "./tess/TessSessionArchiveService.ts";
import * as TessSpeakerIdentityPolicy from "./tess/TessSpeakerIdentityPolicy.ts";
import * as TessSessionLifecycle from "./tess/TessSessionLifecycle.ts";
import * as TessSubscriptionAdapter from "./tess/TessSubscriptionAdapter.ts";
import * as TessToolRegistry from "./tess/TessToolRegistry.ts";
import * as TessTraceRecorder from "./tess/TessTraceRecorder.ts";
import * as TessRsiService from "./tess/rsi/TessRsiService.ts";
import * as TessMindIdleScheduler from "./tess/mind/TessMindIdleScheduler.ts";
import * as TessMindPrivacyEraser from "./tess/mind/TessMindPrivacyEraser.ts";
import * as TessMindHttp from "./tess/mind/http.ts";
import * as TessHomeService from "./tess/home/TessHomeService.ts";
import * as GitHubAppBroker from "./github/GitHubAppBroker.ts";
import * as GitHubAppHttp from "./github/http.ts";
import * as TessHomeHttp from "./tess/home/http.ts";
import * as TessMindService from "./tess/mind/TessMindService.ts";
import * as TessNotificationService from "./tess/TessNotificationService.ts";
import * as TessPrivacyService from "./tess/TessPrivacyService.ts";
import * as TessMachineSetupService from "./tess/TessMachineSetupService.ts";
import * as TessEntityAuthService from "./tess/entity/TessEntityAuthService.ts";
import * as TessEntityRuntime from "./tess/entity/TessEntityRuntime.ts";
import * as TessEntityStateProvider from "./tess/entity/TessEntityStateProvider.ts";
import * as TessEntityTransport from "./tess/entity/TessEntityTransport.ts";
import * as PullRequestProviderRegistry from "./pullRequest/PullRequestProviderRegistry.ts";
import * as PullRequestService from "./pullRequest/PullRequestService.ts";
import * as IssueService from "./issue/IssueService.ts";
import * as IssueTrackerConnections from "./issue/IssueTrackerConnections.ts";
import * as IssueTrackerBindings from "./persistence/IssueTrackerBindings.ts";
import * as IssueTrackerRegistry from "./issue/IssueTrackerRegistry.ts";
import * as SqlitePersistence from "./persistence/Sqlite.ts";
import * as PullRequestFilesViewed from "./persistence/PullRequestFilesViewed.ts";
import * as PullRequestReviewGuides from "./persistence/PullRequestReviewGuides.ts";
import * as PullRequestReviewGuideService from "./pullRequest/PullRequestReviewGuideService.ts";
import * as ServerLifecycleEvents from "./serverLifecycleEvents.ts";
import * as ModelManifest from "./provider/ModelManifest.ts";
import * as ResetCreditCoordinator from "./provider/resetCreditCoordinator.ts";
import * as EventNdjsonLogger from "./provider/EventNdjsonLogger.ts";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as OpenCodeRuntime from "@t3tools/provider-opencode/server/OpenCodeRuntime";
import * as OpenCodeServerLedger from "@t3tools/provider-opencode/server/OpenCodeServerLedger";
import * as ProviderHostLive from "./provider/ProviderHostLive.ts";
import * as ProviderAutoUpdater from "./provider/ProviderAutoUpdater.ts";
import * as ProviderMaintenanceRunner from "./provider/providerMaintenanceRunner.ts";
import * as DocumentText from "./provider/DocumentText.ts";
import * as AcpRegistrySupport from "@t3tools/provider-acp-registry/server/AcpRegistrySupport";
import * as CheckpointDiffQuery from "./checkpointing/CheckpointDiffQuery.ts";
import * as NativeChildWorkQuery from "./orchestration-v2/NativeChildWorkQuery.ts";
import * as CheckpointStore from "./checkpointing/CheckpointStore.ts";
import * as SourceControlBuiltInDrivers from "./sourceControl/builtInDrivers.ts";
import * as SourceControlSignIn from "./sourceControl/SourceControlSignIn.ts";
import { BUILT_IN_SOURCE_CONTROL_DRIVER_LIST } from "./sourceControl/sourceControlDefinitions.ts";
import * as TextGeneration from "./textGeneration/TextGeneration.ts";
import * as SecretCheck from "./secrets/SecretCheck.ts";
import * as SecretResolver from "./secrets/SecretResolver.ts";
import * as ProviderInstanceRegistryHydration from "./provider/ProviderInstanceRegistryHydration.ts";
import * as ProviderHostPathWatcher from "./provider/ProviderHostPathWatcher.ts";
import * as ProjectSettingsOverrideSweep from "./provider/ProjectSettingsOverrideSweep.ts";
import * as TerminalManager from "./terminal/Manager.ts";
import * as McpHttpServer from "./mcp/McpHttpServer.ts";
import * as TessKernel from "./tess/TessKernelService.ts";
import * as OrchestratorMcpService from "./mcp/OrchestratorMcpService.ts";
import * as PeerForwarding from "./peer/PeerForwarding.ts";
import * as RemoteDelegation from "./peer/RemoteDelegation.ts";
import * as ComputeService from "./peer/ComputeService.ts";
import * as CloudBuildService from "./peer/CloudBuildService.ts";
import * as PeerClientPairing from "./peer/PeerClientPairing.ts";
import * as PeerClientPairingHttp from "./peer/http.ts";
import * as PeerLinkRequests from "./peer/PeerLinkRequests.ts";
import * as HandoffGit from "./peer/handoff/HandoffGit.ts";
import * as HandoffImport from "./peer/handoff/HandoffImport.ts";
import * as ThreadHandoff from "./peer/handoff/ThreadHandoff.ts";
import * as PeerLinks from "./peer/PeerLinks.ts";
import * as PeerMcpClient from "./peer/PeerMcpClient.ts";
import * as PeerThreadRelay from "./peer/PeerThreadRelay.ts";
import * as McpSessionRegistry from "./mcp/McpSessionRegistry.ts";
import * as McpClientOAuth from "./mcp/McpClientOAuth.ts";
import * as McpGateway from "./mcp/McpGateway.ts";
import * as AgentMcpServers from "./mcp/AgentMcpServers.ts";
import * as McpServerIcons from "./mcp/McpServerIcons.ts";
import * as McpSignInNotices from "./mcp/McpSignInNotices.ts";
import * as McpGatewayHttp from "./mcp/McpGatewayHttp.ts";
import * as PreviewAutomationBroker from "./mcp/PreviewAutomationBroker.ts";
import * as DeviceService from "./device/DeviceService.ts";
import * as DeviceHubProxy from "./device/DeviceHubProxy.ts";
import * as PreviewManager from "./preview/Manager.ts";
import * as PortScanner from "./preview/PortScanner.ts";
import * as PreviewTunnel from "./preview/PreviewTunnel.ts";
import * as ServerBrowser from "./preview/ServerBrowser.ts";
import * as PreviewAgentActivity from "./preview/PreviewAgentActivity.ts";
import * as DesktopBrowserChannel from "./preview/DesktopBrowserChannel.ts";
import * as ServerBrowserStream from "./preview/ServerBrowserStream.ts";
import * as PreviewBrowser from "./preview/PreviewBrowser.ts";
import * as ProcessRunner from "./processRunner.ts";
import * as GitManager from "./git/GitManager.ts";
import * as EnvironmentTheme from "./environmentTheme.ts";
import * as Keybindings from "./keybindings.ts";
import * as IdentityVerification from "./identity/IdentityVerificationService.ts";
import * as ServerRuntimeStartup from "./serverRuntimeStartup.ts";
import * as ServerOwnership from "./serverOwnership.ts";
import * as ServerSettings from "./serverSettings.ts";
import * as ManagedLimits from "./policy/managedLimits.ts";
import * as ManagedPolicy from "./policy/ManagedPolicy.ts";
import * as ProjectEnrichmentService from "./project/ProjectEnrichmentService.ts";
import * as NativeAppIconResolver from "./assets/NativeAppIconResolver.ts";
import * as AntigravityInstallation from "./provider/AntigravityInstallation.ts";
import * as ProviderInstallation from "./provider/providerInstallation.ts";
import * as ProviderCredentialSyncService from "./provider/ProviderCredentialSyncService.ts";
import * as CodexInstallation from "./provider/CodexInstallation.ts";
import * as ProviderInstallationGate from "./provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "./provider/ProviderInstanceRegistry.ts";
import * as ProviderAdapterRegistry from "./orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderBlocks from "./provider/ProviderBlocks.ts";
import * as RunningHelpers from "./loadGuard/RunningHelpers.ts";
import * as ProviderStartCheck from "./provider/ProviderStartCheck.ts";
import * as ProviderRegistry from "./provider/ProviderRegistry.ts";
import * as ProviderUsageLimitsIngestion from "./provider/ProviderUsageLimitsIngestion.ts";
import * as UsageLimitSources from "./usage/UsageLimitSources.ts";
import * as ProjectFaviconResolver from "./project/ProjectFaviconResolver.ts";
import * as T3ProjectFileLoader from "./project/T3ProjectFileLoader.ts";
import * as RepositoryIdentityResolver from "./project/RepositoryIdentityResolver.ts";
import * as WorkspaceEntries from "./workspace/WorkspaceEntries.ts";
import * as WorkspaceFolders from "./workspace/WorkspaceFolders.ts";
import * as BackgroundWorkspaceService from "./workspace/background/BackgroundWorkspaceService.ts";
import * as ScreenControlService from "./screen/ScreenControlService.ts";
import * as TessWorkspaceNative from "./workspace/background/TessWorkspaceNative.ts";
import * as LayoutCommandApprovals from "./workspace/LayoutCommandApprovals.ts";
import * as LayoutCommandApprovalWrites from "./workspace/LayoutCommandApprovalWrites.ts";
import * as TaskFolders from "./workspace/TaskFolders.ts";
import * as TaskFolderStore from "./workspace/TaskFolderStore.ts";
import * as KnownWorkspaces from "./workspace/KnownWorkspaces.ts";
import * as WorkspaceFileSystem from "./workspace/WorkspaceFileSystem.ts";
import * as WorkspacePaths from "./workspace/WorkspacePaths.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import * as VcsAutomaticFetchInterval from "./vcs/VcsAutomaticFetchInterval.ts";
import * as VcsDriverRegistry from "./vcs/VcsDriverRegistry.ts";
import * as VcsProjectConfig from "./vcs/VcsProjectConfig.ts";
import * as VcsProcess from "./vcs/VcsProcess.ts";
import * as VcsProvisioningService from "./vcs/VcsProvisioningService.ts";
import * as VcsStatusBroadcaster from "./vcs/VcsStatusBroadcaster.ts";
import * as ProjectCloneTracker from "./project/ProjectCloneTracker.ts";
import * as GitWorkflowService from "./git/GitWorkflowService.ts";
import * as ReviewService from "./review/ReviewService.ts";
import * as SourceControlProviderRegistry from "./sourceControl/SourceControlProviderRegistry.ts";
import * as PullRequestReadCache from "./pullRequest/PullRequestReadCache.ts";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as SourceControlRepositoryService from "./sourceControl/SourceControlRepositoryService.ts";
import * as WorktreeSetupTracker from "./project/WorktreeSetupTracker.ts";
import * as Observability from "./observability/Observability.ts";
import * as HeapSnapshot from "./observability/HeapSnapshot.ts";
import * as EventLoopMonitor from "./observability/EventLoopMonitor.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import * as DirectEndpoints from "./environment/DirectEndpoints.ts";
import * as RemoteOpenTargets from "./environment/RemoteOpenTargets.ts";
import * as AuthHttp from "./auth/http.ts";
import * as ReplayMarkers from "./auth/replayMarkers.ts";
import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import * as CodexManagedTokenBroker from "./provider/CodexManagedTokenBroker.ts";
import * as WebhookRoute from "./scheduledTasks/webhookRoute.ts";
import * as McpOAuth from "./auth/McpOAuth.ts";
import * as McpOAuthHttp from "./auth/mcpOAuthHttp.ts";
import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import * as EnvironmentAuthPolicy from "./auth/EnvironmentAuthPolicy.ts";
import * as LinkThreadHttp from "./peer/linkThreadHttp.ts";
import * as ServerSelfUpdate from "./cloud/selfUpdate.ts";
import * as DesktopAppUpdate from "./desktopUpdate/DesktopAppUpdate.ts";
import * as ServiceLauncherClient from "./cloud/serviceLauncherClient.ts";
import * as ProcessDiagnostics from "./diagnostics/ProcessDiagnostics.ts";
import * as LoadGuard from "./loadGuard/LoadGuard.ts";
import * as HostResources from "./resourceTelemetry/HostResources.ts";
import * as ProcessResourceMonitor from "./diagnostics/ProcessResourceMonitor.ts";
import * as TraceDiagnostics from "./diagnostics/TraceDiagnostics.ts";
import * as DesktopTelemetryReceiver from "./resourceTelemetry/DesktopTelemetryReceiver.ts";
import * as NativeTelemetryClient from "./resourceTelemetry/NativeTelemetryClient.ts";
import * as ResourceAttribution from "./resourceTelemetry/ResourceAttribution.ts";
import * as ResourceMonitorBinary from "./resourceTelemetry/ResourceMonitorBinary.ts";
import * as ProcessGroupMetrics from "./resourceTelemetry/ProcessGroupMetrics.ts";
import * as ResourceTelemetry from "./resourceTelemetry/ResourceTelemetry.ts";
import * as AntigravityUsage from "./provider/Drivers/AntigravityUsage.ts";
import { MuseUsageHome } from "@t3tools/provider-muse/server";
import * as CursorAccountReader from "@t3tools/provider-cursor/server/CursorAccountReader";
import * as CursorUsageAccounts from "@t3tools/provider-cursor/server/CursorUsageAccounts";
import * as UsageService from "./usage/UsageService.ts";
import * as CodexUsageHistory from "./usage/CodexUsageHistory.ts";
import * as RuntimeLayer from "./orchestration-v2/runtimeLayer.ts";
import * as ThreadViewers from "./orchestration-v2/ThreadViewers.ts";
import * as WorkflowForge from "./workflows/WorkflowForge.ts";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import * as ThreadSearch from "./orchestration-v2/ThreadSearch.ts";
import * as PendingSettleScripts from "./orchestration-v2/PendingSettleScripts.ts";
import * as ThreadSettlementService from "./orchestration-v2/ThreadSettlementService.ts";
import * as IdleCompactionService from "./orchestration-v2/IdleCompactionService.ts";
import * as ThreadPullRequestService from "./orchestration-v2/ThreadPullRequestService.ts";
import * as ThreadIssueService from "./orchestration-v2/ThreadIssueService.ts";
import * as RunFinalizationService from "./orchestration-v2/RunFinalizationService.ts";
import * as ProjectionMaintenance from "./orchestration-v2/ProjectionMaintenance.ts";
import * as ProjectionStoreV2 from "./orchestration-v2/ProjectionStore.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { makePersistedServerRuntimeState } from "./serverRuntimeState.ts";
import { closeNonPrivateNetworkConnections, loopbackUrlHostForAddress } from "./startupAccess.ts";
import * as OrchestrationHttp from "./orchestration-v2/http.ts";
import * as ProjectHttp from "./project/http.ts";
import * as NetService from "@t3tools/shared/Net";
import {
  disableTailscaleServe,
  ensureTailscaleServe,
  readTailscaleServeRootHolder,
  readTailscaleServeRoutesTo,
  readTailscaleStatus,
} from "@t3tools/tailscale";
import * as ServerActivation from "./serverActivation.ts";

// Escaped MCP handoff provenance can exceed find-my-way's 100-character segment default.
const HTTP_ROUTER_CONFIG = {
  maxParamLength: 512,
} as const;

// Skip Effect's default 20 s grace; WebSocket scope finalizers already close connections gracefully.
const HTTP_PREEMPTIVE_SHUTDOWN_GRACE_MS = 0;
const layerResourceAttribution = ResourceAttribution.layer;
const layerApplicationObservability = EventLoopMonitor.layer.pipe(
  Layer.provideMerge(Observability.layer),
  Layer.provideMerge(layerResourceAttribution),
);

// Share rotation state so driver loggers cannot race.
const layerProviderEventLoggers = Layer.effect(
  ProviderEventLoggers.ProviderEventLoggers,
  Effect.gen(function* () {
    const { providerEventLogPath } = yield* ServerConfig.ServerConfig;
    const attribution = yield* ResourceAttribution.ResourceAttribution;
    const store = yield* EventNdjsonLogger.makeEventNdjsonLogStore(providerEventLogPath, {
      attribution,
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning(error.message, { error }).pipe(
          Effect.annotateLogs({ scope: "provider-observability" }),
          Effect.as(undefined),
        ),
      ),
    );
    if (!store) return ProviderEventLoggers.NoOpProviderEventLoggers;
    yield* Effect.addFinalizer(() => store.close());
    return { native: store.logger("native"), canonical: store.logger("canonical") };
  }),
);

const layerPtyAdapter = NodePtyAdapter.layer;

const layerServerSettings = ServerSettings.layer.pipe(
  Layer.provide(ServerSecretStore.layer),
  Layer.provideMerge(ManagedPolicy.layer),
  Layer.provideMerge(SqlitePersistence.layerConfig),
);

const layerNativeTelemetry = NativeTelemetryClient.layer.pipe(
  Layer.provide(ResourceMonitorBinary.layer),
);
const layerDesktopTelemetryReceiver = DesktopTelemetryReceiver.layer.pipe(
  Layer.provideMerge(layerServerSettings),
);

const layerResourceTelemetry = ResourceTelemetry.layer.pipe(
  Layer.provideMerge(layerNativeTelemetry),
  Layer.provideMerge(layerDesktopTelemetryReceiver),
);

const layerHostPowerMonitor = HostPowerMonitor.layer.pipe(
  Layer.provide(layerDesktopTelemetryReceiver),
);

// A fresh receiver layer would open a second reader on the desktop telemetry fd.
const layerDesktopAppUpdate = DesktopAppUpdate.layer.pipe(
  Layer.provide(layerDesktopTelemetryReceiver),
);

const layerBackground = BackgroundPolicy.layer.pipe(
  Layer.provide(layerHostPowerMonitor),
  Layer.provideMerge(layerServerSettings),
);

const layerUsage = UsageService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      AntigravityUsage.layer,
      MuseUsageHome.layer,
      CodexUsageHistory.layer,
      CursorUsageAccounts.layer.pipe(Layer.provide(CursorAccountReader.layer)),
    ).pipe(Layer.provide(ProviderHostLive.layer.pipe(Layer.provide(ServerSecretStore.layer)))),
  ),
  Layer.provide(layerServerSettings),
);

const layerHostResources = HostResources.layer.pipe(Layer.provide(layerNativeTelemetry));

// One instance: the turn starter, the worktree preparer and the config stream must see the same queue.
const layerLoadGuard = LoadGuard.layer.pipe(
  Layer.provide(RunningHelpers.layer.pipe(Layer.provide(ProjectionStoreV2.layer))),
  Layer.provide(layerHostResources),
  Layer.provide(layerServerSettings),
);

const layerResourceDiagnostics = Layer.mergeAll(
  layerHostResources,
  layerResourceTelemetry,
  ProcessDiagnostics.layer.pipe(Layer.provide(layerResourceTelemetry)),
  ProcessResourceMonitor.layer.pipe(Layer.provide(layerResourceTelemetry)),
  ProcessGroupMetrics.layer.pipe(Layer.provide(layerResourceTelemetry)),
);

const layerSpawner = SpawnWorker.layerServer.pipe(Layer.provide(NodeServices.layer));
const layerFileSystem = AsarSafeFileSystem.layer.pipe(Layer.provide(NodeServices.layer));

const layerHttpServer = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const migrationProgress = yield* DatabaseMigrationProgress.DatabaseMigrationProgress;
    // Before binding: a host the policy does not allow must never listen, not even briefly.
    const policy = yield* ManagedPolicy.ManagedPolicy;
    const bindHost = yield* ManagedLimits.checkServerReachability(policy, {
      authPolicy: EnvironmentAuthPolicy.resolveServerAuthPolicy(config),
      host: config.host,
      tailscaleServeEnabled: config.tailscaleServeEnabled,
      privateNetworkOnly: config.privateNetworkOnly,
    });
    yield* ManagedLimits.closeTailscaleServeTo(policy, { host: bindHost, port: config.port });
    const runSync = Effect.runSyncWith(yield* Effect.context<never>());
    return NodeHttpServer.layer(
      () => {
        const server = rejectRequestsUntilServing(
          keepIdleConnections(guardHttpResponseWriteErrors(NodeHttp.createServer())),
          () => Ref.getUnsafe(migrationProgress.current),
        );
        if (config.privateNetworkOnly) {
          runSync(closeNonPrivateNetworkConnections(server));
        }
        return server;
      },
      {
        host: bindHost,
        port: config.port,
        gracefulShutdownTimeout: HTTP_PREEMPTIVE_SHUTDOWN_GRACE_MS,
        // Context takeover stays enabled (ws default) so the compression
        // window is shared across frames — that also makes small frames cheap
        // to compress, so no size threshold is set (ws only honors
        // `threshold` when context takeover is disabled).
        websocket: { perMessageDeflate: true },
      },
    ).pipe(Layer.merge(layerSpawner), Layer.merge(layerFileSystem));
  }),
).pipe(
  Layer.provide(ManagedPolicy.layer),
  // NodeHttpServer.layer also outputs NodeServices, whose spawner would shadow the wrapped one.
  (layer) => ProcessLauncher.layerServer.pipe(Layer.provideMerge(layer)),
);

const layerPlatformServices = DocumentText.layer.pipe(
  Layer.provideMerge(ProcessLauncher.layerServer),
  Layer.provideMerge(
    Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, layerSpawner, layerFileSystem),
  ),
);

const layerPersistence = Layer.empty.pipe(Layer.provideMerge(SqlitePersistence.layerConfig));

const layerVcsDriverRegistry = VcsDriverRegistry.layer.pipe(Layer.provide(VcsProjectConfig.layer));

const layerSourceControlProviderRegistry = SourceControlProviderRegistry.layer.pipe(
  Layer.provideMerge(SourceControlBuiltInDrivers.layer),
  Layer.provideMerge(GitVcsDriver.layer),
  Layer.provideMerge(layerVcsDriverRegistry),
);

const layerRepositoryIdentityResolver = Layer.effect(
  RepositoryIdentityResolver.RepositoryIdentityResolver,
  Effect.gen(function* () {
    const registry = yield* SourceControlProviderRegistry.SourceControlProviderRegistry;
    return yield* RepositoryIdentityResolver.make({
      refine: Effect.fn(function* (identity: RepositoryIdentity) {
        for (const { kind } of BUILT_IN_SOURCE_CONTROL_DRIVER_LIST) {
          const provider = yield* registry.get(kind);
          if (provider.refineRepositoryIdentity === undefined) continue;
          const refined = yield* provider.refineRepositoryIdentity({
            identity,
            resolveContext: (input) =>
              registry.resolveHandle(input).pipe(Effect.map((handle) => handle.context)),
          });
          if (refined !== identity) return refined;
        }
        return identity;
      }),
    });
  }),
).pipe(Layer.provide(layerSourceControlProviderRegistry), Layer.provide(ProcessRunner.layer));

const layerPullRequestService = PullRequestService.layer.pipe(
  Layer.provide(PullRequestProviderRegistry.layer),
  Layer.provide(PullRequestFilesViewed.layer),
  Layer.provide(PullRequestReadCache.layer),
  Layer.provide(layerSourceControlProviderRegistry),
  Layer.provide(SourceControlRateLimit.layer),
);

// Both read the one registry, so a standalone tracker connected in Settings is the same
// instance the listing reads through.
const layerIssueService = Layer.merge(IssueService.layer, IssueTrackerConnections.layer).pipe(
  Layer.provide(Layer.merge(IssueTrackerRegistry.layer, IssueTrackerBindings.layer)),
);

// One instance serves MCP link calls and refreshes snapshots on thread events.
const layerThreadIssueService = ThreadIssueService.layer;

const layerGitManager = GitManager.layer.pipe(
  Layer.provide(Layer.merge(ProjectionStoreV2.layer, ProjectStore.layer)),
  Layer.provide(layerPullRequestService.pipe(Layer.provide(RuntimeLayer.layerProjectService))),
  Layer.provideMerge(RuntimeLayer.layerProjectSetupScriptRunner),
  Layer.provideMerge(WorktreeSetupTracker.layer),
  Layer.provideMerge(GitVcsDriver.layer),
  Layer.provideMerge(layerSourceControlProviderRegistry),
  Layer.provideMerge(TextGeneration.layer.pipe(Layer.provide(layerSourceControlProviderRegistry))),
);

const layerGit = Layer.empty.pipe(
  Layer.provideMerge(layerGitManager),
  Layer.provideMerge(GitVcsDriver.layer),
);

const layerGitWorkflow = GitWorkflowService.layer.pipe(
  Layer.provideMerge(layerVcsDriverRegistry),
  Layer.provideMerge(layerGit),
);

const layerSourceControlRepositoryService = SourceControlRepositoryService.layer.pipe(
  Layer.provideMerge(GitVcsDriver.layer),
  Layer.provideMerge(layerSourceControlProviderRegistry),
);

const layerProjectCloneTracker = ProjectCloneTracker.layer.pipe(
  Layer.provide(layerSourceControlRepositoryService),
);

const layerKnownWorkspaces = KnownWorkspaces.layer.pipe(
  Layer.provide(ProjectStore.layer),
  Layer.provide(GitVcsDriver.layer),
);

const layerReview = ReviewService.layer.pipe(
  Layer.provideMerge(layerKnownWorkspaces),
  Layer.provideMerge(GitVcsDriver.layer),
  Layer.provideMerge(layerVcsDriverRegistry),
);

const layerVcs = Layer.empty.pipe(
  Layer.provideMerge(VcsProjectConfig.layer),
  Layer.provideMerge(layerVcsDriverRegistry),
  Layer.provideMerge(VcsProvisioningService.layer.pipe(Layer.provide(layerVcsDriverRegistry))),
  Layer.provideMerge(layerGitWorkflow),
  Layer.provideMerge(layerReview),
  Layer.provideMerge(layerSourceControlRepositoryService),
  Layer.provideMerge(
    SourceControlSignIn.layer.pipe(Layer.provide(layerSourceControlProviderRegistry)),
  ),
  Layer.provideMerge(layerProjectCloneTracker),
  Layer.provideMerge(
    VcsStatusBroadcaster.layer.pipe(
      Layer.provide(layerGitWorkflow),
      // The orchestration runtime also consumes the broadcaster (run
      // finalization), so the policy cannot read the store from the runtime's
      // output.
      Layer.provide(
        VcsStatusBroadcaster.layerAutoPullPolicy.pipe(Layer.provide(ProjectStore.layer)),
      ),
    ),
  ),
);

const layerCheckpointStore = CheckpointStore.layer.pipe(Layer.provide(layerVcsDriverRegistry));

const layerPortScanner = PortScanner.layer.pipe(
  Layer.provide(ProcessRunner.layer),
  Layer.provide(layerBackground),
);

const layerTerminal = TerminalManager.layer(
  ProviderInstanceRegistryHydration.deriveProviderInstanceConfigMap,
).pipe(
  Layer.provide(layerPtyAdapter),
  Layer.provide(layerPortScanner),
  Layer.provide(layerNativeTelemetry),
);

const layerPreview = Layer.empty.pipe(
  Layer.provideMerge(PreviewTunnel.layer),
  Layer.provideMerge(PreviewManager.layer),
  Layer.provideMerge(layerPortScanner),
);

const layerDevice = DeviceService.layer.pipe(
  Layer.provide(layerServerSettings),
  Layer.provide(ProcessRunner.layer),
  Layer.provide(NetService.layer),
);

const layerWorkspaceEntries = WorkspaceEntries.layer.pipe(Layer.provide(WorkspacePaths.layer));

const layerWorkspaceFileSystem = WorkspaceFileSystem.layer.pipe(
  Layer.provide(WorkspacePaths.layer),
  Layer.provide(layerWorkspaceEntries),
  Layer.provide(layerKnownWorkspaces),
);

const layerWorkspace = Layer.mergeAll(
  WorkspacePaths.layer,
  layerWorkspaceEntries,
  layerWorkspaceFileSystem,
  WorkspaceFolders.layer.pipe(
    Layer.provide(Layer.mergeAll(ProjectStore.layer, TaskFolderStore.layer, GitVcsDriver.layer)),
  ),
  BackgroundWorkspaceService.layer.pipe(
    Layer.provide(Layer.merge(TessWorkspaceNative.layer, PreviewAutomationBroker.layer)),
  ),
  ScreenControlService.layer.pipe(Layer.provide(TessWorkspaceNative.layer)),
);

const layerProjectFaviconResolver = ProjectFaviconResolver.layer.pipe(
  Layer.provide(WorkspacePaths.layer),
  Layer.provide(T3ProjectFileLoader.layer),
);

const layerServerEnvironment = ServerEnvironment.layer.pipe(Layer.provide(ServerSecretStore.layer));

const layerAuth = EnvironmentAuth.layer.pipe(
  Layer.provideMerge(layerPersistence),
  Layer.provide(layerServerEnvironment),
  Layer.provide(ServerSecretStore.layer),
);

const layerTaskFolders = TaskFolders.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      TaskFolderStore.layer,
      LayoutCommandApprovals.layer,
      ManagedPolicy.layer,
      ProjectStore.layer,
      ProjectionStoreV2.layer,
      VcsProcess.layer,
    ),
  ),
  Layer.provide(layerGitWorkflow),
);

const layerOrchestrationV2Runtime = RuntimeLayer.layerProduction.pipe(
  Layer.provide(layerLoadGuard),
  Layer.provide(ProviderStartCheck.layer.pipe(Layer.provide(ProviderBlocks.layer))),
  Layer.provide(
    WorkflowForge.layer.pipe(
      Layer.provide(layerIssueService),
      Layer.provide(layerPullRequestService),
      Layer.provide(RuntimeLayer.layerProjectService),
    ),
  ),
  Layer.provide(UsageLimitSources.layerResetFallback),
  Layer.provide(layerTaskFolders),
  Layer.provide(layerCheckpointStore),
  Layer.provide(layerGitWorkflow),
  Layer.provide(
    RunFinalizationService.layerObserver.pipe(
      Layer.provide(ProjectionStoreV2.layer),
      Layer.provide(layerPullRequestService),
      Layer.provide(RuntimeLayer.layerProjectService),
    ),
  ),
);

const layerOrchestrationApplication = Layer.merge(
  CheckpointDiffQuery.layer,
  NativeChildWorkQuery.layer,
).pipe(Layer.provideMerge(layerCheckpointStore), Layer.provideMerge(layerOrchestrationV2Runtime));

const layerThreadSettlementWorker = Layer.effectDiscard(
  ThreadSettlementService.make.pipe(Effect.flatMap((service) => service.start())),
).pipe(Layer.provide(layerPullRequestService), Layer.provide(ProjectionStoreV2.layer));

const layerIdleCompactionWorker = Layer.effectDiscard(
  IdleCompactionService.make.pipe(Effect.flatMap((service) => service.start())),
).pipe(Layer.provide(ProjectionStoreV2.layer));

const layerThreadPullRequestWorker = Layer.effectDiscard(
  ThreadPullRequestService.make.pipe(Effect.flatMap((service) => service.start())),
).pipe(Layer.provide(layerPullRequestService));

const layerProviderInstallationRefresh = Layer.effectDiscard(
  Effect.gen(function* () {
    const antigravity = yield* AntigravityInstallation.AntigravityInstallation;
    const codex = yield* CodexInstallation.CodexInstallation;
    const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
    const providers = yield* ProviderRegistry.ProviderRegistry;
    yield* Stream.merge(
      antigravity.changes.pipe(
        Stream.changesWith((a, b) => a.installedVersion === b.installedVersion),
        Stream.drop(1),
      ),
      codex.changes.pipe(
        Stream.changesWith((a, b) => a.installedVersion === b.installedVersion),
        Stream.drop(1),
      ),
    ).pipe(
      Stream.runForEach((state) =>
        instances.listInstances.pipe(
          Effect.flatMap((entries) =>
            Effect.forEach(
              entries.filter((instance) => instance.driverKind === state.driver),
              (instance) => providers.refreshInstance(instance.instanceId),
              { discard: true },
            ),
          ),
        ),
      ),
      Effect.forkScoped,
    );
  }),
);

// tess: the fast runtime with its model client, tools, trace log, idle-session lifecycle, and the
// subscription adapter that runs turns through an already-connected provider CLI.
const layerTessConnectors = TessConnectorService.layer;
const layerTessSubscription = TessSubscriptionAdapter.layerFromProviderInstanceRegistry.pipe(
  Layer.provideMerge(layerTessConnectors),
);
const layerTessBrain = TessBrainService.layer.pipe(Layer.provideMerge(layerTessSubscription));

// The desktop app and the background service start the server again after it exits.
const layerServerRestart = Layer.effect(
  DatabaseStorage.ServerRestart,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const launcher = yield* ServiceLauncherClient.ServiceLauncherClient;
    // As in runServerCommand, only the desktop app passes a bootstrap token; `serve --mode desktop` by hand has no supervisor.
    const desktopLaunched = config.mode === "desktop" && config.desktopBootstrapToken !== undefined;
    if (!desktopLaunched && !launcher.managed) return null;
    // Stop as a SIGTERM would: runMain's listener interrupts the server, so its shutdown path runs.
    return Effect.sync(() => void process.emit("SIGTERM"));
  }),
);

const layerRuntimeCoreDependenciesBase = Layer.mergeAll(
  ProviderHostPathWatcher.layer.pipe(Layer.provide(layerDesktopTelemetryReceiver)),
  layerThreadSettlementWorker,
  layerIdleCompactionWorker,
  StorageCleanup.layer.pipe(Layer.provide(ProjectionStoreV2.layer)),
  DatabaseStorage.layer.pipe(
    Layer.provide(ProjectionMaintenance.layer),
    Layer.provide(layerServerRestart),
  ),
  layerThreadPullRequestWorker,
  KeepAwake.layer,
  IdentityVerification.layer,
  Layer.effectDiscard(
    Effect.gen(function* () {
      const service = yield* PullRequestSyncReactor.PullRequestSyncReactor;
      yield* service.start();
    }),
  ).pipe(
    Layer.provideMerge(PullRequestSyncReactor.layer),
    Layer.provide(layerPullRequestService),
    Layer.provide(ProjectionStoreV2.layer),
  ),
  Layer.effectDiscard(
    Effect.gen(function* () {
      const service = yield* PullRequestWatchReactor.PullRequestWatchReactor;
      yield* service.start();
    }),
  ).pipe(
    Layer.provide(PullRequestWatchReactor.layer),
    Layer.provide(layerPullRequestService),
    Layer.provide(ProjectionStoreV2.layer),
  ),
  Layer.effectDiscard(
    Effect.gen(function* () {
      const service = yield* DelegatedTaskQuestionReactor.DelegatedTaskQuestionReactor;
      yield* service.start();
    }),
  ).pipe(Layer.provide(DelegatedTaskQuestionReactor.layer), Layer.provide(ProjectionStoreV2.layer)),
  Layer.effectDiscard(
    Effect.gen(function* () {
      yield* (yield* OrchestrationMilestones.OrchestrationMilestones).start();
    }),
  ).pipe(Layer.provide(OrchestrationMilestones.layer), Layer.provide(ProjectionStoreV2.layer)),
  ProviderUsageLimitsIngestion.layer,
  // One ledger: the helper start checks read what the failed-turn watcher learned.
  ProviderBlocks.layerLearning.pipe(Layer.provideMerge(ProviderBlocks.layer)),
  layerProviderInstallationRefresh,
  ProviderInstallation.layer,
  ReplayMarkers.layer,
  Layer.effectDiscard(ProjectSettingsOverrideSweep.sweep),
).pipe(
  Layer.provideMerge(layerOrchestrationApplication),
  // One hub, which the feeders above and the workflow store inside the runtime publish to.
  Layer.provideMerge(MilestoneHub.layer),
  Layer.provideMerge(Layer.merge(layerTaskFolders, LayoutCommandApprovalWrites.layer)),
  Layer.provideMerge(RuntimeLayer.layerEventInfrastructure),
  // Settlement registers queued settle scripts in PendingSettleScripts; storage cleanup reads them.
  Layer.provideMerge(
    Layer.mergeAll(ProjectStore.layer, ThreadSearch.layer, PendingSettleScripts.layer),
  ),
  Layer.provideMerge(SecretCheck.layer),
  Layer.provideMerge(SecretResolver.layer),
  // Above the settings it writes when a theme is applied.
  Layer.provideMerge(EnvironmentTheme.layer),
  Layer.provideMerge(layerServerSettings),
  Layer.provideMerge(layerSourceControlProviderRegistry),
  Layer.provideMerge(layerGit),
  Layer.provideMerge(layerVcs),
  Layer.provideMerge(Layer.mergeAll(layerTerminal, layerPreview, layerDevice)),
  Layer.provideMerge(layerPersistence),
  Layer.provideMerge(Layer.mergeAll(Keybindings.layer, UsageLimitSources.layer)),
  Layer.provideMerge(ProviderRegistry.layer),
  Layer.provideMerge(
    ProviderInstanceRegistryHydration.layer.pipe(
      Layer.provide(SqlitePersistence.layerConfig),
      Layer.provide(layerNativeTelemetry),
    ),
  ),
  // One gate for the server, below hydration so the Claude adapter sees it: layers memoize by
  // reference, so the runtime layer shares it.
  Layer.provideMerge(ProviderInstallationGate.layer),
  // Provider hydration builds the Claude runner, which reports agents to the same scanner the
  // terminal and preview layers share.
  Layer.provideMerge(layerPortScanner),
  Layer.provideMerge(
    Layer.mergeAll(
      AntigravityInstallation.AntigravityInstallation.layer.pipe(
        Layer.provide(layerServerSettings),
      ),
      CodexInstallation.CodexInstallation.layer,
    ),
  ),
);

const layerRuntimeCoreDependencies = layerRuntimeCoreDependenciesBase.pipe(
  Layer.provideMerge(layerPtyAdapter),
  Layer.provideMerge(AcpRegistrySupport.layerFromHost.pipe(Layer.provide(ProviderHostLive.layer))),
  Layer.provideMerge(
    Layer.mergeAll(
      layerProviderEventLoggers,
      ModelManifest.layerModelCatalog.pipe(Layer.provideMerge(ModelManifest.layer)),
      ResetCreditCoordinator.layer,
      ProviderLatestVersions.layer,
      McpProviderSessions.layer,
    ),
  ),
  Layer.provideMerge(
    OpenCodeRuntime.layer.pipe(
      Layer.provide(
        Layer.unwrap(
          Effect.gen(function* () {
            const config = yield* ServerConfig.ServerConfig;
            return OpenCodeServerLedger.layer({ stateDir: config.stateDir });
          }),
        ),
      ),
    ),
  ),
  Layer.provideMerge(PreviewAutomationBroker.layer),
  Layer.provideMerge(layerWorkspace),
  Layer.provideMerge(ProjectEnrichmentService.layer),
  Layer.provideMerge(Layer.mergeAll(NativeAppIconResolver.layer, layerProjectFaviconResolver)),
  Layer.provideMerge(layerRepositoryIdentityResolver),
  Layer.provideMerge(CodexManagedTokenBroker.layer),
  Layer.provideMerge(layerServerEnvironment),
  Layer.provideMerge(layerAuth),
  Layer.provideMerge(Layer.mergeAll(AssetSigner.layer, WorkspacePreviewRevisions.layer)),
  Layer.provideMerge(ServerSecretStore.layer),
);

const layerRuntimeDependencies = layerRuntimeCoreDependencies.pipe(
  Layer.provideMerge(layerUsage),
  Layer.provideMerge(layerBackground),
  // The same layer the event sink uses; memoized, subscriptions and batch ranking share it.
  Layer.provideMerge(ThreadViewers.layer),
  Layer.provideMerge(layerResourceDiagnostics),
  Layer.provideMerge(layerLoadGuard),
  Layer.provideMerge(TraceDiagnostics.layer),
  Layer.provideMerge(ExternalLauncher.layer),
  Layer.provideMerge(RemoteOpenTargets.layer),
  Layer.provideMerge(DirectEndpoints.layer.pipe(Layer.provide(layerServerEnvironment))),
  Layer.provideMerge(ServerLifecycleEvents.layer),
  // GitVcsDriver.layer is memoized and some of its build sites live outside this file, so the
  // fetch interval goes in context here, before the first build captures it.
  Layer.provideMerge(VcsAutomaticFetchInterval.layer.pipe(Layer.provide(layerServerSettings))),
  Layer.provide(NetService.layer),
);

const layerCommandReadiness = HttpRouter.middleware(
  (httpEffect) =>
    Effect.flatMap(ServerRuntimeStartup.ServerRuntimeStartup, (startup) =>
      startup.awaitCommandReady.pipe(Effect.orDie, Effect.andThen(httpEffect)),
    ),
  { global: true },
);

const layerTessPeerServices = Layer.mergeAll(
  PeerForwarding.layer,
  PeerThreadRelay.layer,
  PeerClientPairing.layer,
).pipe(
  Layer.provideMerge(PeerMcpClient.layer),
  Layer.provideMerge(PeerLinks.layer),
  Layer.provide(layerRuntimeCoreDependencies),
);

const layerTessOrchestrator = OrchestratorMcpService.layer.pipe(
  Layer.provide(layerRuntimeCoreDependencies),
  Layer.provide(
    ProviderAdapterRegistry.layerFromProviderInstanceRegistry.pipe(
      Layer.provide(layerRuntimeCoreDependencies),
    ),
  ),
  Layer.provide(
    RemoteDelegation.layer.pipe(
      Layer.provide(ProjectionStoreV2.layer),
      Layer.provide(layerTessPeerServices),
      Layer.provideMerge(ComputeService.layer),
      Layer.provideMerge(CloudBuildService.layer),
      Layer.provideMerge(HandoffGit.layer),
    ),
  ),
);

const layerTessWorker = TessWorkerService.layer.pipe(
  Layer.provide(layerTessOrchestrator),
  Layer.provide(layerTessPeerServices),
  Layer.provide(layerRuntimeCoreDependencies),
);

const layerTessComputerUse = ComputerUseService.layer.pipe(
  Layer.provide(TessBrowserService.layer),
  Layer.provideMerge(BrowserExtensionService.layer),
  Layer.provideMerge(layerWorkspace),
  Layer.provideMerge(layerTessWorker),
);

const layerTessMemory = TessMemoryService.layer.pipe(Layer.provide(TessKernel.layer));
const layerTessPersonalMemory = TessPersonalMemoryService.layer.pipe(
  Layer.provide(TessKernel.layer),
  Layer.provide(layerTessMemory),
);
const layerTessSessionArchives = TessSessionArchiveService.layer.pipe(
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(layerServerSettings),
);
const layerTessLive = TessLiveAwarenessService.layer;
const layerTessModelClient = TessModelClient.layer.pipe(Layer.provide(PeerLinks.layer));
const layerTessMind = TessMindService.layer.pipe(
  Layer.provide(TessKernel.layer),
  Layer.provide(layerTessLive),
  Layer.provide(layerTessModelClient),
  Layer.provide(layerTessBrain),
);
const layerTessDream = TessDreamService.layer.pipe(
  Layer.provide(TessKernel.layer),
  Layer.provide(layerTessMind),
  Layer.provide(layerTessMemory),
  Layer.provide(layerTessModelClient),
  Layer.provide(layerTessBrain),
  Layer.provide(TessSessionLifecycle.layer),
  Layer.provide(layerTessSessionArchives),
  Layer.provide(layerHostPowerMonitor),
  Layer.provide(layerBackground),
  Layer.provide(layerServerSettings),
  Layer.provide(SecretResolver.layer),
);
const layerTessProfile = TessProfileService.layer.pipe(Layer.provide(TessKernel.layer));
const layerTessActivityAwareness = TessActivityAwarenessService.layer.pipe(
  Layer.provide(TessActivityCapture.layer),
  Layer.provide(layerTessMemory),
);
const layerTessProactive = TessProactiveService.layer.pipe(Layer.provide(layerTessLive));
const layerTessNotifications = TessNotificationService.layer.pipe(Layer.provide(layerTessLive));
const layerTessPrivacy = TessPrivacyService.layer.pipe(
  Layer.provide(TessKernel.layer),
  Layer.provide(TessTraceRecorder.layer),
  Layer.provide(layerTessSessionArchives),
  Layer.provide(layerTessActivityAwareness),
  Layer.provide(ServerSecretStore.layer),
);
const layerTessMindPrivacy = TessMindPrivacyEraser.layer.pipe(
  Layer.provide(layerTessPrivacy),
  Layer.provide(layerTessMind),
  Layer.provide(TessKernel.layer),
);
const layerTessContext = TessContextService.layer.pipe(
  Layer.provide(TessKernel.layer),
  Layer.provide(layerTessProfile),
  Layer.provide(layerTessLive),
  Layer.provide(layerTessSessionArchives),
  Layer.provide(layerTessActivityAwareness),
  Layer.provide(layerTessMind),
);
const layerTessToolRegistry = TessToolRegistry.layer.pipe(
  Layer.provide(layerPullRequestService.pipe(Layer.provide(RuntimeLayer.layerProjectService))),
  Layer.provide(layerRuntimeCoreDependencies),
  Layer.provide(TessKernel.layer),
  Layer.provide(layerTessActivityAwareness),
  Layer.provide(layerTessMind),
);

// tess: the caller-device bridge. A host borrows the calling computer's devices over its peer
// link; the caller's own grant service decides every use.
const layerTessLocalDevices = TessLocalDevices.layer.pipe(
  Layer.provide(BrowserExtensionService.layer),
);
const layerTessCallerDeviceRemote = TessCallerDeviceRemote.layer.pipe(
  Layer.provide(PeerLinks.layer),
);
const layerTessDeviceToolRouter = TessDeviceToolRouter.layer.pipe(
  Layer.provide(layerTessLocalDevices),
  Layer.provide(layerTessCallerDeviceRemote),
);
const layerTessCallerDeviceGrants = TessCallerDeviceGrants.layer.pipe(
  Layer.provide(layerTessLocalDevices),
);
const layerTessCallerDeviceBridge = TessCallerDeviceBridge.layer.pipe(
  Layer.provide(layerTessCallerDeviceRemote),
);

// tess: speaker evidence for spoken confirmations, shared by the runtime and the speech routes.
const layerTessSpeakerIdentity = TessSpeakerIdentityPolicy.layerFromVoiceProfiles.pipe(
  Layer.provideMerge(VoiceProfileService.layer.pipe(Layer.provide(layerServerSettings))),
);

// tess: the fast runtime with its model client, tools, trace log, idle-session lifecycle, and the
// subscription adapter that runs turns through an already-connected provider CLI.
const layerTessRuntimeCore = Layer.mergeAll(
  TessRuntimeService.layer,
  layerTessWorkerToolRegistration,
  layerTessBrowserToolRegistration,
  layerTessScreenToolRegistration,
  layerTessExtensionToolRegistration,
  layerTessComputerUseToolRegistration,
).pipe(
  Layer.provideMerge(layerTessModelClient),
  Layer.provideMerge(layerTessWorker),
  Layer.provideMerge(TessBrowserService.layer),
  Layer.provideMerge(BrowserExtensionService.layer),
  Layer.provide(layerTessToolRegistry),
  Layer.provide(TessTraceRecorder.layer),
  Layer.provide(TessSessionLifecycle.layer),
  Layer.provide(layerTessBrain),
  Layer.provide(layerTessContext),
  Layer.provide(layerTessMemory),
  Layer.provide(layerTessProfile),
  Layer.provide(layerTessProactive),
  Layer.provide(layerTessSessionArchives),
  Layer.provide(layerTessMind),
  Layer.provide(layerTessPrivacy),
  Layer.provide(layerTessSpeakerIdentity),
  Layer.provide(layerTessDeviceToolRouter),
  Layer.provide(layerTessCallerDeviceBridge),
  Layer.provide(TessEntityAuthService.layer),
  Layer.provideMerge(layerTessComputerUse),
);
const layerTessIntentModel = TessIntentDecisionService.layerTessIntentModel.pipe(
  Layer.provide(layerTessModelClient),
  Layer.provide(layerTessBrain),
);
const layerTessIntent = TessIntentDecisionService.layer.pipe(
  Layer.provide(layerTessIntentModel),
  Layer.provide(layerTessContext),
  Layer.provide(TessTraceRecorder.layer),
);
const layerTessHome = TessHomeService.layer.pipe(
  Layer.provide(TessKernel.layer),
  Layer.provide(layerTessMind),
);
const layerTessHomePrivacy = TessHomeService.layerPrivacyEraser.pipe(
  Layer.provide(layerTessPrivacy),
  Layer.provide(layerTessHome),
);
const layerTessRsi = Layer.unwrap(
  Effect.map(ServerConfig.ServerConfig, (config) => TessRsiService.layer(config.stateDir)),
).pipe(Layer.provide(layerTessMind), Layer.provide(layerTessHome));
const layerTessMindIdle = TessMindIdleScheduler.layer.pipe(
  Layer.provide(layerTessMind),
  Layer.provide(layerTessRsi),
  Layer.provide(layerTessHome),
  Layer.provide(TessSessionLifecycle.layer),
  Layer.provide(layerHostPowerMonitor),
  Layer.provide(layerBackground),
);
const layerTessRuntime = Layer.mergeAll(
  TessKernel.layer,
  layerTessRuntimeCore,
  layerTessBrain,
  layerTessConnectors,
  layerTessMind,
  layerTessCallerDeviceBridge,
  layerTessCallerDeviceGrants,
  layerTessToolRegistry,
  layerTessMemory,
  layerTessPersonalMemory,
  layerTessDream,
  layerTessProfile,
  layerTessLive,
  layerTessProactive,
  layerTessSessionArchives,
  layerTessActivityAwareness,
  layerTessContext,
  layerTessIntent,
  layerTessRsi,
  layerTessMindIdle,
  layerTessNotifications,
  layerTessPrivacy,
  layerTessMindPrivacy,
  layerTessHome,
  layerTessHomePrivacy,
).pipe(
  // Tess's tools and live awareness borrow the server's thread/project/provider services. Feed
  // those dependencies into the Tess graph itself; sibling route providers are not visible to it.
  Layer.provide(layerRuntimeDependencies),
);

// Machine approval setup owns local Tess installation artifacts. It uses the low-level model
// stores directly so approval cannot start or depend on Tess's runtime ownership layer.
const layerTessMachineSetup = TessMachineSetupService.layer.pipe(
  Layer.provide(TtsModelStore.layer),
  Layer.provide(ProcessRunner.layer),
);

// The entity layer is the ownership spine around the runtime. Its state provider borrows the
// same memoized runtime services supplied to the routes below; it does not create a second Tess.
const layerTessEntity = TessEntityRuntime.layerProduction.pipe(
  Layer.provide(TessEntityStateProvider.layerRuntimeStateProvider),
  Layer.provideMerge(TessEntityTransport.layerHttp),
  Layer.provide(layerTessRuntime),
  Layer.provide(PeerLinks.layer),
  Layer.provide(layerRuntimeDependencies),
);

const layerSpeechServices = Layer.mergeAll(
  SpeechService.layer.pipe(
    Layer.provide(layerServerSettings),
    Layer.provide(SpeechModelStore.layer),
  ),
  TtsService.layer.pipe(
    Layer.provide(layerServerSettings),
    Layer.provide(TtsModelStore.layer),
    Layer.provide(PeerLinks.layer),
  ),
  VoiceModulesService.layer,
  TessVoiceSidecar.layer,
  layerTessSpeakerIdentity,
  WakeWordService.layer.pipe(Layer.provide(layerServerSettings)),
).pipe(
  Layer.provideMerge(VoiceMemoryCoordinator.layer.pipe(Layer.provide(layerServerSettings))),
  Layer.provide(layerServerSettings),
);

const layerMakeRoutes = Layer.mergeAll(
  Layer.mergeAll(
    HttpApiBuilder.layer(EnvironmentHttpApi).pipe(
      Layer.provide(AuthHttp.layer),
      Layer.provide(McpOAuthHttp.layer.pipe(Layer.provide(McpOAuth.layer))),
      Layer.provide(PeerClientPairingHttp.layer.pipe(Layer.provide(PeerClientPairing.layerIssuer))),
      Layer.provide(OrchestrationHttp.layer),
      Layer.provide(PullRequestHttp.layer),
      Layer.provide(ProjectHttp.layer),
      Layer.provide(speechHttpApiLayer),
      Layer.provide(ServerHttp.layerServerEnvironmentHttpApi),
      Layer.provide(WebhookRoute.layer),
      Layer.provide(AuthHttp.layerAuthenticatedAuth),
      Layer.provide(ServerHttp.layerApiBodyLimit),
    ),
    ServerHttp.layerOtlpTracesProxyRoute,
    ServerHttp.layerDesktopReadinessProofRoute,
    ServerHttp.layerAssetRoute,
    ServerHttp.layerAttachmentUploadRoute,
    LinkThreadHttp.layer,
    DeviceHubProxy.layer,
    ServerBrowserStream.routeLayer,
    PreviewTunnel.routeLayer,
    ServerHttp.layerStaticAndDevRoute,
    Ws.layer,
    speechStreamRouteLayer,
    wakeWordStreamRouteLayer,
    voiceProfileEventsRouteLayer,
    ttsEventsRouteLayer,
    // tess: Tess's fast agent runtime routes
    TessHttp.layer,
    GitHubAppHttp.layer,
    TessMindHttp.layer,
    TessHomeHttp.layer,
    TessWorkersHttp.layer,
    TessBrowserHttp.layer,
    TessCallerDevicesHttp.layer,
    TessActiveHostHttp.layer,
  ),
  McpGatewayHttp.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        ProjectionStoreV2.layer,
        McpSignInNotices.layer.pipe(
          Layer.provide(
            Layer.mergeAll(ProjectionStoreV2.layer, RuntimeLayer.layerEventSink, IdAllocator.layer),
          ),
        ),
      ),
    ),
  ),
  McpHttpServer.layer.pipe(
    Layer.provide(TessKernel.layer), // tess: database lifetime belongs to this server.
    Layer.provide(ProviderAdapterRegistry.layerFromProviderInstanceRegistry),
    Layer.provide(McpOAuth.layerMcpClientAuthenticator),
    Layer.provide(ProjectionStoreV2.layer),
  ),
  // Follows delegated tasks running in linked environments, including after a restart.
  Layer.effectDiscard(
    RemoteDelegation.RemoteDelegation.pipe(Effect.flatMap((remote) => remote.start())),
  ),
  ProviderAutoUpdater.layer,
  // Runs moves that waited for a turn to end, and settles any a restart cut short.
  Layer.effectDiscard(
    ThreadHandoff.ThreadHandoff.pipe(Effect.flatMap((handoff) => handoff.start_())),
  ),
  // Offers a newly linked machine to the rest of the mesh again when a member was asleep.
  Layer.effectDiscard(
    Effect.gen(function* () {
      const links = yield* PeerLinks.PeerLinks;
      yield* links.retryAutoLinkOffers.pipe(Effect.ignore);
      yield* Effect.sleep(Duration.minutes(1)).pipe(
        Effect.andThen(links.retryAutoLinkOffers.pipe(Effect.ignore)),
        Effect.forever,
        Effect.forkScoped,
      );
    }),
  ),
  // Prepares and delivers compute results from this machine's outbox.
  Layer.effectDiscard(
    ComputeService.ComputeService.pipe(Effect.flatMap((compute) => compute.start_())),
  ),
)
  .pipe(
    Layer.provide(
      PullRequestReviewGuideService.layer.pipe(Layer.provide(PullRequestReviewGuides.layer)),
    ),
    // delegate_task to a linked environment, from /mcp and the follower above.
    Layer.provide(
      RemoteDelegation.layer.pipe(
        Layer.provide(ProjectionStoreV2.layer),
        Layer.provideMerge(ComputeService.layer),
        Layer.provideMerge(CloudBuildService.layer),
        Layer.provideMerge(HandoffGit.layer),
      ),
    ),
    // Links agents ask for: shown in a thread from /mcp, answered over WebSocket.
    Layer.provide(PeerLinkRequests.layer),
    Layer.provide(
      Layer.mergeAll(
        ThreadHandoff.layer.pipe(Layer.provide(ProjectionStoreV2.layer)),
        HandoffImport.layer,
        ComputeService.layer,
      ).pipe(Layer.provideMerge(HandoffGit.layer)),
    ),
    // Share the service so HTTP/WS clients single-flight reads and invalidate each other's cached patches.
    Layer.provide(layerPullRequestService),
    Layer.provide(layerThreadIssueService),
    Layer.provide(layerIssueService),
    // The same activity instance RunExecutionService reports to, by layer memoization.
    Layer.provide(
      ServerBrowser.layer.pipe(
        Layer.provide(Layer.merge(DesktopBrowserChannel.layer, PreviewAgentActivity.layer)),
      ),
    ),
    Layer.provide(PreviewBrowser.layer),
    // Tess ownership access used by settings and voice handlers; its peer/entity inputs are fed below.
    Layer.provide(TessSettingsOutbox.layer),
    Layer.provide(TessActiveHostProxy.layer),
    // Links to other environments, shared by clients (WebSocket) and agents (/mcp).
    // Provider sign-in sync pushes over these links, so it is built where they are.
    Layer.provide(
      Layer.mergeAll(
        PeerForwarding.layer,
        PeerThreadRelay.layer,
        PeerClientPairing.layer,
        ProviderCredentialSyncService.layer,
      ).pipe(Layer.provideMerge(PeerMcpClient.layer), Layer.provideMerge(PeerLinks.layer)),
    ),
    Layer.provideMerge(layerSpeechServices),
    Layer.provide(CloudSpeech.layer.pipe(Layer.provide(SecretResolver.layer))),
    // Tess services are part of the router context: request handlers and optional MCP tools read
    // them while HttpRouter.serve builds the application. The same memoized layers are also exposed
    // to sibling server services below.
    Layer.provideMerge(layerTessRuntime),
    Layer.provideMerge(layerTessEntity),
    Layer.provideMerge(layerTessMachineSetup),
    Layer.provideMerge(TessEntityAuthService.layer),
  )
  .pipe(
    Layer.provide(layerServerSettings),
    Layer.provide(PreviewAutomationBroker.layer),
    Layer.provide(ServerSelfUpdate.layer.pipe(Layer.provide(layerDesktopAppUpdate))),
    Layer.provide(ProviderMaintenanceRunner.layer),
    Layer.provide(layerCommandReadiness),
    Layer.provide(ServerHttp.layerBrowserApiCors),
    Layer.provide(ServerHttp.layerHttpCompression),
  );

const layerMakeServer = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    // Before anything opens the database: one server per T3 home.
    const ownership = yield* ServerOwnership.acquireServerOwnership(config.serverRuntimeStatePath);
    const activation = yield* Deferred.make<void>();
    const awaitActivation = Deferred.await(activation);
    const layerActivation = Layer.succeed(ServerActivation.ServerActivation, awaitActivation);
    const runtimeStateParked = yield* Deferred.make<void>();
    const tailscaleParked = yield* Deferred.make<void>();
    const routesReady = yield* Deferred.make<void>();
    const layerLauncher = ServiceLauncherClient.layer;

    // fixPath rewrites PATH, so pin the launcher the shell chose before it does.
    const invokedAs = (yield* resolveLauncherPath) ?? (yield* HostProcess.InvokedAs);
    yield* fixPath({ shellEnvironmentPrepared: config.shellEnvironmentPrepared });
    // This fork has no T3 Connect, so the account cache its desktop sign-in left is removed.
    yield* removeConnectState(config.stateDir);
    yield* stopOrphanedRelayClients(config.stateDir);

    const layerHttpListening = Layer.effectDiscard(
      Effect.gen(function* () {
        yield* HttpServer.HttpServer;
        const startup = yield* ServerRuntimeStartup.ServerRuntimeStartup;
        yield* startup.markHttpListening;
      }),
    );
    const layerDesktopReadySignal = Layer.effectDiscard(
      Effect.gen(function* () {
        const startup = yield* ServerRuntimeStartup.ServerRuntimeStartup;
        const receiver = yield* DesktopTelemetryReceiver.DesktopTelemetryReceiver;
        yield* startup.awaitCommandReady.pipe(
          Effect.andThen(receiver.announceServerReady),
          Effect.ignore,
          Effect.forkScoped,
        );
      }),
    );
    const layerRuntimeState = Layer.effectDiscard(
      Effect.gen(function* () {
        yield* Deferred.succeed(runtimeStateParked, undefined).pipe(Effect.orDie);
        yield* awaitActivation;
        const server = yield* HttpServer.HttpServer;
        const address = server.address;
        if (typeof address === "string" || !("port" in address)) {
          return;
        }

        const launcher = yield* ServiceLauncherClient.ServiceLauncherClient;
        const state = yield* makePersistedServerRuntimeState({
          config,
          port: address.port,
          serviceManaged: launcher.managed,
          managedPolicy: yield* ManagedPolicy.loadedPolicy(yield* ManagedPolicy.ManagedPolicy),
        });
        yield* ownership
          .publish(state)
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Failed to persist server runtime state", { cause }),
            ),
          );
      }),
    );
    const tailscaleServeRootHolder = (target: { readonly host: string; readonly port: number }) =>
      readTailscaleServeRootHolder(config.tailscaleServePort, target);
    const layerTailscaleServe = config.tailscaleServeEnabled
      ? Layer.effectDiscard(
          Effect.acquireRelease(
            Effect.gen(function* () {
              yield* Deferred.succeed(tailscaleParked, undefined).pipe(Effect.orDie);
              yield* awaitActivation;
              const server = yield* HttpServer.HttpServer;
              const address = server.address;
              if (typeof address === "string" || !("port" in address)) {
                return null;
              }

              const localPort = address.port;
              const localHost = loopbackUrlHostForAddress(address);
              const route = {
                localPort,
                urlHost: localHost,
                localHost: localHost.replace(/^\[|\]$/gu, ""),
                servePort: config.tailscaleServePort,
              };
              const holder = yield* tailscaleServeRootHolder({
                host: route.localHost,
                port: localPort,
              }).pipe(Effect.orElseSucceed(() => "unreadable" as const));
              if (holder === "other" || holder === "unreadable") {
                yield* Effect.logWarning(
                  holder === "other"
                    ? "Tailscale Serve left off; its port already serves another server or app"
                    : "Tailscale Serve left off; its current routes could not be read",
                  { localPort, servePort: config.tailscaleServePort },
                );
                return route;
              }
              return yield* ensureTailscaleServe({
                localPort,
                servePort: config.tailscaleServePort,
                localHost,
              }).pipe(
                Effect.as(route),
                Effect.tap(() =>
                  Effect.logInfo("Tailscale Serve configured", {
                    localPort,
                    servePort: config.tailscaleServePort,
                  }),
                ),
                Effect.catch((cause) =>
                  Effect.logWarning(
                    cause._tag === "TailscaleCommandExitError" &&
                      cause.stderrDiagnostic === "unsupported-target"
                      ? `Tailscale Serve left off; this Tailscale install can only proxy to localhost, not ${localHost}. Bind --host 127.0.0.1 or 0.0.0.0 instead`
                      : "Failed to configure Tailscale Serve",
                    { cause, localPort, servePort: config.tailscaleServePort },
                  ).pipe(Effect.as(null)),
                ),
              );
            }),
            (configured) =>
              configured
                ? Effect.all(
                    [
                      readTailscaleServeRoutesTo({
                        host: configured.localHost,
                        port: configured.localPort,
                      }),
                      readTailscaleStatus,
                    ],
                    { concurrency: 2 },
                  ).pipe(
                    // Another service may hold the root route by now, or it may sit under a
                    // former name, where `off` would act on the current one; only ours goes.
                    Effect.map(([routes, status]) =>
                      routes.some(
                        (route) =>
                          route.servePort === configured.servePort &&
                          route.mount === "/" &&
                          route.owner === undefined &&
                          route.ambiguous === undefined &&
                          route.host?.toLowerCase() === status.magicDnsName?.toLowerCase(),
                      ),
                    ),
                    Effect.orElseSucceed(() => false),
                    Effect.flatMap((ours) =>
                      ours
                        ? disableTailscaleServe({ servePort: configured.servePort }).pipe(
                            Effect.tap(() =>
                              Effect.logInfo("Tailscale Serve disabled", {
                                servePort: configured.servePort,
                              }),
                            ),
                          )
                        : Effect.logInfo(
                            "Tailscale Serve left on; its root route is not known to be ours",
                            {
                              servePort: configured.servePort,
                            },
                          ),
                    ),
                    Effect.catch((cause) =>
                      Effect.logWarning("Failed to disable Tailscale Serve", {
                        cause,
                        servePort: configured.servePort,
                      }),
                    ),
                  )
                : Effect.void,
          ).pipe(
            // Startup is not the only time the route can go stale, so whoever finds it on a dead
            // port takes it back.
            Effect.tap((configured) =>
              configured === null
                ? Effect.void
                : Effect.sleep("30 seconds").pipe(
                    Effect.andThen(
                      tailscaleServeRootHolder({
                        host: configured.localHost,
                        port: configured.localPort,
                      }),
                    ),
                    Effect.flatMap((holder) =>
                      holder === "dead"
                        ? ensureTailscaleServe({
                            localPort: configured.localPort,
                            servePort: configured.servePort,
                            localHost: configured.urlHost,
                          }).pipe(
                            Effect.andThen(
                              Effect.logInfo("Tailscale Serve repaired", {
                                localPort: configured.localPort,
                                servePort: configured.servePort,
                              }),
                            ),
                          )
                        : Effect.void,
                    ),
                    Effect.ignore,
                    Effect.forever,
                    Effect.forkScoped,
                  ),
            ),
          ),
        ).pipe(Layer.provide(NetService.layer))
      : Layer.empty;
    const layerRuntimeServices = ServerRuntimeStartup.layerWithOptions({
      activate: Deferred.succeed(activation, undefined).pipe(Effect.asVoid),
      abort: (error) => Deferred.die(activation, error).pipe(Effect.asVoid),
      awaitAuxiliaryParked: Effect.all(
        [
          Deferred.await(runtimeStateParked),
          Deferred.await(routesReady),
          ...(config.tailscaleServeEnabled ? [Deferred.await(tailscaleParked)] : []),
        ],
        { concurrency: "unbounded" },
      ).pipe(Effect.asVoid),
    }).pipe(Layer.provideMerge(layerRuntimeDependencies), Layer.provide(layerLauncher));

    const layerRoutes = HttpRouter.serve(layerMakeRoutes.pipe(Layer.provide(layerLauncher)), {
      disableLogger: !config.logWebSocketEvents,
      routerConfig: HTTP_ROUTER_CONFIG,
    }).pipe(
      withUntracedRequests,
      withRootRequestSpans,
      Layer.tap(() => Deferred.succeed(routesReady, undefined).pipe(Effect.orDie)),
    );
    const layerServerApplication = Layer.mergeAll(
      layerRoutes,
      layerHttpListening,
      layerDesktopReadySignal,
      layerRuntimeState.pipe(Layer.provide(layerLauncher)),
      layerTailscaleServe,
      HeapSnapshot.layer,
    );

    return layerServerApplication.pipe(
      // Tess is an application capability rather than a private route dependency: HTTP routes and
      // MCP tools share these service instances, while the ordinary runtime services below satisfy
      // the Tess layer's project, thread, provider, and orchestration inputs.
      Layer.provideMerge(layerTessRuntime),
      Layer.provideMerge(layerSpeechServices),
      Layer.provideMerge(layerRuntimeServices),
      // One gateway for the sessions that route through it and the /mcp/up route that serves them.
      Layer.provideMerge(
        McpGateway.layer.pipe(
          Layer.provideMerge(McpClientOAuth.layer.pipe(Layer.provide(ServerSecretStore.layer))),
        ),
      ),
      Layer.provideMerge(AgentMcpServers.layer),
      Layer.provideMerge(McpServerIcons.layer),
      Layer.provideMerge(
        McpSessionRegistry.layer.pipe(
          Layer.provide(ServerEnvironment.layer.pipe(Layer.provide(ServerSecretStore.layer))),
        ),
      ),
      Layer.provide(GitHubAppBroker.layer.pipe(Layer.provide(ServerSecretStore.layer))),
      Layer.provide(layerLauncher),
      Layer.provide(layerActivation),
      Layer.provideMerge(layerHttpServer),
      Layer.provide(DatabaseMigrationProgress.layer),
      Layer.provide(layerApplicationObservability),
      Layer.provideMerge(FetchHttpClient.layer),
      Layer.provide(VcsProcess.layer),
      Layer.provideMerge(AgentScopeLive.layer),
      Layer.provideMerge(layerPlatformServices),
      Layer.provideMerge(FeatureFlags.layer),
      Layer.provide(Layer.succeed(HostProcess.InvokedAs, invokedAs)),
    );
  }),
).pipe(Layer.provide(ProcessRunner.layer));

export const runServer = Layer.launch(
  // For the layers above whose spawner requirement is not met by one of them.
  layerMakeServer.pipe(
    Layer.provide(ProcessLauncher.layerServer.pipe(Layer.provide(layerSpawner))),
  ),
);
