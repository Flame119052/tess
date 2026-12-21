import * as Schema from "effect/Schema";
import { GitPreparePullRequestThreadInput, GitRunStackedActionInput } from "./git.ts";
import {
  AuthAccessReadScope,
  AuthAccessWriteScope,
  AuthEnvironmentMaintainScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthPreviewOperateScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  AuthSourceControlWriteScope,
  AuthTerminalOperateScope,
  type AuthEnvironmentScope,
  mcpClientScopes,
} from "./auth.ts";
import { PeerLinkLinkPairingInput } from "./peerLink.ts";
import { ORCHESTRATION_V2_WS_METHODS } from "./orchestrationV2.ts";
import { WS_METHODS } from "./rpc.ts";

/** Incremental client enforcement; the server still authorizes every request. */
export const CLIENT_GUARDED_RPC_SCOPES = {
  [WS_METHODS.providerAuthRemoveMethod]: AuthProvidersManageScope,
  // Adding or removing a hub account changes which logins every hub client spends.
  [WS_METHODS.usageLimitSourceSignInStart]: AuthProvidersManageScope,
  [WS_METHODS.usageLimitSourceSignInCheck]: AuthProvidersManageScope,
  [WS_METHODS.usageLimitSourceRemoveAccount]: AuthProvidersManageScope,
  // An MCP sign-in stores a credential for the agent, as an account sign-in does.
  [WS_METHODS.providerMcpSignInStart]: AuthProvidersManageScope,
  [WS_METHODS.nexusMachineStatus]: AuthOrchestrationReadScope,
  // Starting Nexus browser sign-in runs the local CLI and returns its page URL; the server strips that URL for read-only callers.
  [WS_METHODS.nexusMachineStartSignIn]: AuthProvidersManageScope,
  [WS_METHODS.nexusMachineCancelSignIn]: AuthProvidersManageScope,
  [WS_METHODS.mcpGatewaySignInStart]: AuthProvidersManageScope,
  [WS_METHODS.mcpGatewaySignInComplete]: AuthProvidersManageScope,
  [WS_METHODS.mcpGatewaySignOut]: AuthProvidersManageScope,
  [WS_METHODS.providerMcpSignInComplete]: AuthProvidersManageScope,
  [WS_METHODS.previewClose]: AuthPreviewOperateScope,
  [WS_METHODS.backgroundWorkspaceStart]: AuthOrchestrationOperateScope,
  [WS_METHODS.backgroundWorkspaceAct]: AuthOrchestrationOperateScope,
  [WS_METHODS.backgroundWorkspaceStop]: AuthOrchestrationOperateScope,
  [WS_METHODS.screenControlStart]: AuthOrchestrationOperateScope,
  [WS_METHODS.screenControlAct]: AuthOrchestrationOperateScope,
  [WS_METHODS.screenControlStop]: AuthOrchestrationOperateScope,
  [WS_METHODS.screenControlStatus]: AuthOrchestrationReadScope,
  [WS_METHODS.subscribeScreenControlEvents]: AuthOrchestrationReadScope,
  [WS_METHODS.backgroundWorkspaceStatus]: AuthOrchestrationReadScope,
  [WS_METHODS.backgroundWorkspaceSnapshot]: AuthOrchestrationReadScope,
  [WS_METHODS.subscribeBackgroundWorkspaceEvents]: AuthOrchestrationReadScope,
  [WS_METHODS.browserExtensionPairStart]: AuthOrchestrationOperateScope,
  [WS_METHODS.browserExtensionUnpair]: AuthOrchestrationOperateScope,
  [WS_METHODS.browserExtensionOpen]: AuthOrchestrationOperateScope,
  [WS_METHODS.browserExtensionAct]: AuthOrchestrationOperateScope,
  [WS_METHODS.browserExtensionStop]: AuthOrchestrationOperateScope,
  [WS_METHODS.browserExtensionStatus]: AuthOrchestrationReadScope,
  [WS_METHODS.subscribeBrowserExtensionEvents]: AuthOrchestrationReadScope,
  [WS_METHODS.computerUseRoute]: AuthOrchestrationOperateScope,
  [WS_METHODS.computerUseAnswerDelegation]: AuthOrchestrationOperateScope,
  [WS_METHODS.computerUseStopAll]: AuthOrchestrationOperateScope,
  [WS_METHODS.computerUseStatus]: AuthOrchestrationReadScope,
  [WS_METHODS.subscribeComputerUseEvents]: AuthOrchestrationReadScope,
  // Stopping a server signals its processes, as closing a terminal does.
  [WS_METHODS.previewStopLocalServer]: AuthTerminalOperateScope,
  [WS_METHODS.serverRunStorageCleanup]: AuthSettingsWriteScope,
  // Restarts the server, as an update does.
  [WS_METHODS.serverReclaimDatabaseSpace]: AuthEnvironmentMaintainScope,
  [WS_METHODS.serverCheckOtlpEndpoint]: AuthSettingsWriteScope,
  [WS_METHODS.serverCheckSecretSource]: AuthSettingsWriteScope,
  // The owner face profile gates sensitive actions, so changing it is access authority.
  [WS_METHODS.identityEnroll]: AuthAccessWriteScope,
  [WS_METHODS.identityReset]: AuthAccessWriteScope,
  [WS_METHODS.identityVerify]: AuthOrchestrationOperateScope,
  [WS_METHODS.identityCancel]: AuthOrchestrationOperateScope,
  // Listing models spends the stored API key, so only those who can choose a model may.
  [WS_METHODS.serverListTextGeneratorModels]: AuthSettingsWriteScope,
  [WS_METHODS.serverRefreshProviders]: AuthOrchestrationReadScope,
  [WS_METHODS.serverLoadGuardStartNow]: AuthOrchestrationOperateScope,
  [WS_METHODS.pullRequestsRunAction]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsUpdate]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsComment]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsUpdateComment]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSubmitReview]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsReplyToThread]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSetThreadResolution]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSetReaction]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSetFilesViewed]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsRequestReviewers]: AuthSourceControlWriteScope,
  [WS_METHODS.pullRequestsSetLabels]: AuthSourceControlWriteScope,
  [WS_METHODS.issuesCreate]: AuthSourceControlWriteScope,
  [WS_METHODS.issuesComment]: AuthSourceControlWriteScope,
  [WS_METHODS.issuesUpdate]: AuthSourceControlWriteScope,
  [WS_METHODS.issuesSetState]: AuthSourceControlWriteScope,
  [WS_METHODS.issuesReact]: AuthSourceControlWriteScope,
  // A tracker credential and a project's binding are settings, saved under the same grant.
  [WS_METHODS.issueTrackersConnect]: AuthSettingsWriteScope,
  [WS_METHODS.issueTrackersBindProject]: AuthSettingsWriteScope,
  // Writing a guide runs a model on this environment's providers, which reading one does not.
  [WS_METHODS.pullRequestsGenerateReviewGuide]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectsCreateFromThread]: AuthOrchestrationOperateScope,
  [WS_METHODS.threadsMoveWorkspace]: AuthOrchestrationOperateScope,
  [WS_METHODS.sourceControlCloneRepository]: AuthSourceControlWriteScope,
  [WS_METHODS.sourceControlPublishRepository]: AuthSourceControlWriteScope,
  [WS_METHODS.sourceControlStar]: AuthSourceControlWriteScope,
  // Signing in replaces the server's GitHub credential, as saving a token in Settings does.
  [WS_METHODS.sourceControlSignInStart]: AuthSettingsWriteScope,
  [WS_METHODS.sourceControlSignInWait]: AuthSettingsWriteScope,
  [WS_METHODS.sourceControlSignInCancel]: AuthSettingsWriteScope,
  [WS_METHODS.projectCloneStart]: AuthSourceControlWriteScope,
  [WS_METHODS.projectCloneCancel]: AuthSourceControlWriteScope,
  [WS_METHODS.projectCloneRetry]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsPull]: AuthSourceControlWriteScope,
  [WS_METHODS.gitRunStackedAction]: AuthSourceControlWriteScope,
  [WS_METHODS.gitPreparePullRequestThread]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsCreateWorktree]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsRemoveWorktree]: AuthSourceControlWriteScope,
  [WS_METHODS.workspaceAddTaskFolderRepository]: AuthSourceControlWriteScope,
  // The server runs an approved layout command: approving one is running code there, as a terminal does.
  [WS_METHODS.workspaceApproveLayoutCommands]: AuthTerminalOperateScope,
  [WS_METHODS.vcsCreateRef]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsSwitchRef]: AuthSourceControlWriteScope,
  [WS_METHODS.vcsInit]: AuthSourceControlWriteScope,

  // Starts an agent session on this environment that can read its logs and database.
  [WS_METHODS.scheduledTasksUpsert]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksSetEnabled]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksDelete]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksRunNow]: AuthOrchestrationOperateScope,
  [WS_METHODS.scheduledTasksRotateWebhookToken]: AuthOrchestrationOperateScope,
  [ORCHESTRATION_V2_WS_METHODS.cancelTask]: AuthOrchestrationOperateScope,
  [ORCHESTRATION_V2_WS_METHODS.delegateTask]: AuthOrchestrationOperateScope,
  [ORCHESTRATION_V2_WS_METHODS.stopWorkflow]: AuthOrchestrationOperateScope,
  // An answer, a resume and a cancel each decide what a run's agents do next.
  [WS_METHODS.workflowsAnswer]: AuthOrchestrationOperateScope,
  [WS_METHODS.workflowsResume]: AuthOrchestrationOperateScope,
  [WS_METHODS.workflowsCancel]: AuthOrchestrationOperateScope,
  // The server runs this file: saving it is running code there, as a terminal does.
  [WS_METHODS.workflowsSaveDefinition]: AuthTerminalOperateScope,
  [WS_METHODS.workflowsDeleteDefinition]: AuthTerminalOperateScope,
  // Force stop kills agent processes, as Stop on a terminal does.
  [ORCHESTRATION_V2_WS_METHODS.forceStopThread]: AuthOrchestrationOperateScope,
  // A guest link hands thread access to someone outside, like a pairing link.
  [WS_METHODS.guestShareCreate]: AuthAccessWriteScope,
  [WS_METHODS.peerLinksLink]: AuthAccessWriteScope,
  [WS_METHODS.peerLinksUnlink]: AuthAccessWriteScope,
  [WS_METHODS.peerLinksSetProviderLoginSync]: AuthAccessWriteScope,
  // Inventory names the host's CLI account boxes. Provision/remove are guarded
  // only by clientRpcRequiredScopes below, so no single-scope map entry here
  // can shadow their two-scope check on either client or server.
  [WS_METHODS.sandboxesList]: AuthAccessReadScope,
  // A link lets every agent here reach the other environment: Settings' bar.
  [WS_METHODS.peerLinksAnswerRequest]: AuthAccessWriteScope,
  [WS_METHODS.peerLinksPairClient]: AuthAccessWriteScope,
  [WS_METHODS.peerLinksPairLink]: AuthAccessWriteScope,
  // Syncing provider credentials copies a login to linked machines; removing them takes it off.
  [WS_METHODS.providerCredentialSyncNow]: AuthProvidersManageScope,
  [WS_METHODS.providerLifecycleDescribe]: AuthProvidersManageScope,
  [WS_METHODS.providerLifecycleRemove]: AuthProvidersManageScope,
  [WS_METHODS.providerCredentialSyncToMachine]: AuthProvidersManageScope,
  [WS_METHODS.providerCredentialSyncRemove]: AuthProvidersManageScope,
  [WS_METHODS.providerCredentialSyncFromLinkedMachines]: AuthProvidersManageScope,
  [WS_METHODS.providerCredentialSyncPushToLinkedMachine]: AuthProvidersManageScope,
  // Moving a thread ends its work here and starts it on the linked environment.
  [WS_METHODS.threadHandoffStart]: AuthOrchestrationOperateScope,
  [WS_METHODS.threadHandoffCancel]: AuthOrchestrationOperateScope,
  [WS_METHODS.threadHandoffAdopt]: AuthOrchestrationOperateScope,
} as const;
export type ClientGuardedRpcTag = keyof typeof CLIENT_GUARDED_RPC_SCOPES;

const decodePrepareThread = Schema.decodeUnknownSync(GitPreparePullRequestThreadInput);
const decodeStackedAction = Schema.decodeUnknownSync(GitRunStackedActionInput);
const decodeLinkPairing = Schema.decodeUnknownSync(PeerLinkLinkPairingInput);

export function clientRpcRequiredScopes(
  method: string,
  input: unknown,
): readonly AuthEnvironmentScope[] {
  if (method === WS_METHODS.gitPreparePullRequestThread && input !== undefined) {
    const payload = decodePrepareThread(input);
    if (payload.mode === "worktree" && payload.threadId !== undefined)
      return [AuthSourceControlWriteScope, AuthOrchestrationOperateScope];
  }
  if (method === WS_METHODS.gitRunStackedAction && input !== undefined) {
    const payload = decodeStackedAction(input);
    if (
      payload.threadId !== undefined &&
      (payload.action === "create_pr" || payload.action === "commit_push_pr")
    )
      return [AuthSourceControlWriteScope, AuthOrchestrationReadScope];
  }
  // Handing out access takes holding it: the caller gets back a credential it can spend itself.
  if (method === WS_METHODS.peerLinksPairLink && input !== undefined) {
    const held = mcpClientScopes(decodeLinkPairing(input).access);
    return [AuthAccessWriteScope, ...held];
  }
  if (method === WS_METHODS.peerLinksSetProviderLoginSync) {
    return [AuthAccessWriteScope, AuthProvidersManageScope];
  }
  // Provisioning and removal run the host's instabox CLI, as a terminal does,
  // and can create billable boxes: partial peer/guest grants never hold both.
  // Adopting or retiring a managed connection changes this environment's own
  // sandbox records with the same reach, so it takes the same two scopes.
  if (
    method === WS_METHODS.sandboxesProvision ||
    method === WS_METHODS.sandboxesRemove ||
    method === WS_METHODS.sandboxesAdopt ||
    method === WS_METHODS.sandboxesForgetManaged
  ) {
    return [AuthAccessWriteScope, AuthTerminalOperateScope];
  }
  if (method === WS_METHODS.guestShareCreate) {
    return [AuthAccessWriteScope, AuthOrchestrationReadScope];
  }
  // Checking a secret source resolves a caller-named reference and applies it to providers.
  if (method === WS_METHODS.serverCheckSecretSource) {
    return [AuthSettingsWriteScope, AuthProvidersManageScope];
  }
  return Object.hasOwn(CLIENT_GUARDED_RPC_SCOPES, method)
    ? [CLIENT_GUARDED_RPC_SCOPES[method as ClientGuardedRpcTag]]
    : [];
}
