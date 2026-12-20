import {
  secretHandoffPreparePayload,
  signEntityPeerRequest,
  verifyEntityPeerRequest,
} from "./entity/peerProof.ts";
import {
  AuthAccessWriteScope,
  AuthTessVoiceScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  type AuthEnvironmentScope,
  ExecutionEnvironmentDescriptor,
  TESS_RUNTIME_ABORT_PATH,
  TESS_RUNTIME_BRAIN_PATH,
  TESS_RUNTIME_CONFIRM_PATH,
  TESS_RUNTIME_CALLING_DEVICE_PATH,
  TESS_RUNTIME_CONTEXT_PREVIEW_PATH,
  TESS_RUNTIME_INTENT_PATH,
  TESS_RUNTIME_LIVE_DISMISS_PATH,
  TESS_RUNTIME_LIVE_ENABLED_PATH,
  TESS_RUNTIME_LIVE_EVENTS_PATH,
  TESS_RUNTIME_LIVE_PATH,
  TESS_RUNTIME_LIVE_RESTORE_PATH,
  TESS_RUNTIME_MEMORY_EDIT_PATH,
  TESS_RUNTIME_MEMORY_CORRECT_PATH,
  TESS_RUNTIME_MEMORY_EVENTS_PATH,
  TESS_RUNTIME_MEMORY_EXPORT_PATH,
  TESS_RUNTIME_CAPABILITIES_PATH,
  TESS_RUNTIME_MEMORY_FORGET_PATH,
  TESS_RUNTIME_MEMORY_PATH,
  TESS_RUNTIME_MEMORY_PIN_PATH,
  TESS_RUNTIME_PERSONAL_MEMORY_PATH,
  TESS_RUNTIME_PERSONAL_MEMORY_EVENTS_PATH,
  TESS_RUNTIME_DREAMS_PATH,
  TESS_RUNTIME_DREAMS_EVENTS_PATH,
  TESS_RUNTIME_DREAM_SETTINGS_PATH,
  TESS_RUNTIME_CAPABILITIES,
  TESS_RUNTIME_POLICY_PATH,
  TESS_RUNTIME_PROFILE_EVENTS_PATH,
  TESS_RUNTIME_PROFILE_PATH,
  TESS_RUNTIME_PROFILE_RESET_PATH,
  TESS_RUNTIME_PROACTIVE_DISMISS_PATH,
  TESS_RUNTIME_PROACTIVE_EVALUATE_PATH,
  TESS_RUNTIME_PROACTIVE_EVENTS_PATH,
  TESS_RUNTIME_PROACTIVE_RESTORE_PATH,
  TESS_RUNTIME_PROACTIVE_SUGGESTIONS_PATH,
  TESS_RUNTIME_CONNECTOR_REMOVE_PATH,
  TESS_RUNTIME_CONNECTOR_ENABLED_PATH,
  TESS_RUNTIME_CONNECTOR_SCOPE_PATH,
  TESS_RUNTIME_CONNECTOR_AUTHORIZE_PATH,
  TESS_RUNTIME_CONNECTORS_EVENTS_PATH,
  TESS_RUNTIME_CONNECTORS_PATH,
  TESS_RUNTIME_RESET_PATH,
  TESS_RUNTIME_ROLE_MODELS_PATH,
  TESS_RUNTIME_SESSION_EVENTS_PATH,
  TESS_RUNTIME_SESSION_MAINTAIN_PATH,
  TESS_RUNTIME_SESSION_RESPOND_PATH,
  TESS_RUNTIME_SESSIONS_PATH,
  TESS_RUNTIME_SESSION_READ_PATH,
  TESS_RUNTIME_SESSION_DELETE_PATH,
  TESS_RUNTIME_SESSION_ARCHIVE_EVENTS_PATH,
  TESS_RUNTIME_SESSION_PIN_PATH,
  TESS_RUNTIME_SESSION_COMPACT_PATH,
  TESS_RUNTIME_NOTIFICATIONS_PATH,
  TESS_RUNTIME_NOTIFICATIONS_CLEAR_PATH,
  TESS_RUNTIME_NOTIFICATIONS_MUTE_PATH,
  TESS_RUNTIME_NOTIFICATIONS_PARK_PATH,
  TESS_RUNTIME_NOTIFICATIONS_EVENTS_PATH,
  TESS_RUNTIME_TURN_QUEUE_PATH,
  TESS_RUNTIME_TURN_QUEUE_ACTION_PATH,
  TESS_RUNTIME_TURN_QUEUE_EVENTS_PATH,
  TESS_RUNTIME_QUARANTINE_PATH,
  TESS_RUNTIME_QUARANTINE_ACTION_PATH,
  TESS_RUNTIME_QUARANTINE_EVENTS_PATH,
  TESS_RUNTIME_ERASE_PATH,
  TESS_RUNTIME_ERASE_TOMBSTONES_PATH,
  TESS_RUNTIME_ERASE_EVENTS_PATH,
  TESS_RUNTIME_ACTIVITY_PATH,
  TESS_RUNTIME_ACTIVITY_LIST_PATH,
  TESS_RUNTIME_ACTIVITY_PAUSE_PATH,
  TESS_RUNTIME_ACTIVITY_RESUME_PATH,
  TESS_RUNTIME_ACTIVITY_EXCLUDE_PATH,
  TESS_RUNTIME_ACTIVITY_INCLUDE_PATH,
  TESS_RUNTIME_ACTIVITY_DELETE_PATH,
  TESS_RUNTIME_ACTIVITY_DEEP_LOOK_PATH,
  TESS_RUNTIME_ACTIVITY_ROLLUP_PATH,
  TESS_RUNTIME_ACTIVITY_EVENTS_PATH,
  TESS_RUNTIME_STATUS_PATH,
  TESS_RUNTIME_TRACES_PATH,
  TESS_RUNTIME_TURN_PATH,
  TESS_RSI_APPROVAL_DECISION_PATH,
  TESS_RSI_APPROVAL_PAGE_PATH,
  TESS_RSI_CAPABILITIES_PATH,
  TESS_RSI_CYCLE_PATH,
  TESS_RSI_EVENTS_PATH,
  TESS_RSI_KILL_SWITCH_PATH,
  TESS_RSI_ROLLBACK_PATH,
  TESS_RSI_STATUS_PATH,
  TESS_ENTITY_STATUS_PATH,
  TESS_ENTITY_HOSTS_PATH,
  TESS_ENTITY_MOVE_PATH,
  TESS_ENTITY_PIN_PATH,
  TESS_ENTITY_OFFLINE_MERGE_CONFLICT_EXPORT_PATH,
  TESS_ENTITY_POLICY_PATH,
  TESS_ENTITY_HOST_APPROVE_PATH,
  TESS_ENTITY_HOST_UNAPPROVE_PATH,
  TESS_ENTITY_MEMBERSHIP_PATH,
  TESS_ENTITY_TAILSCALE_PATH,
  TESS_ENTITY_TAILSCALE_CONNECT_PATH,
  TESS_ENTITY_TAILSCALE_PAIR_PATH,
  TESS_ENTITY_AUTH_STATUS_PATH,
  TESS_ENTITY_AUTH_REGISTER_PATH,
  TESS_ENTITY_AUTH_CHALLENGE_PATH,
  TESS_ENTITY_AUTH_VERIFY_PATH,
  TESS_ENTITY_LOG_PATH,
  TESS_ENTITY_EVENTS_PATH,
  TESS_ENTITY_PEER_HEARTBEAT_PATH,
  TESS_ENTITY_PEER_SNAPSHOT_PATH,
  TESS_ENTITY_PEER_CHANGES_PATH,
  TESS_ENTITY_PEER_CHANGES_SINCE_PATH,
  TESS_ENTITY_PEER_LEASE_PATH,
  TESS_ENTITY_PEER_PIN_PATH,
  TESS_ENTITY_PEER_MEMBERSHIP_PATH,
  TESS_ENTITY_PEER_MERGE_OFFLINE_PATH,
  TESS_ENTITY_PEER_MACHINE_SETUP_PATH,
  TESS_ENTITY_PEER_MODEL_STREAM_PATH,
  TESS_ENTITY_PEER_TTS_SYNTHESIZE_PATH,
  TESS_ENTITY_PEER_COMPLETE_PAIRING_PATH,
  TESS_ENTITY_AUDIT_PATH,
  TESS_ENTITY_PEER_DEVICE_IDENTITY_PATH,
  TESS_ENTITY_PEER_ENROLL_DEVICE_PATH,
  TESS_ENTITY_PEER_ACTIVATE_PATH,
  TESS_ENTITY_PEER_DEACTIVATE_PATH,
  TESS_ENTITY_PEER_SECRET_HANDOFF_PATH,
  TESS_ENTITY_PEER_SECRET_HANDOFF_PREPARE_PATH,
  PROVIDER_SYNC_PEER_APPLY_PATH,
  PROVIDER_SYNC_PEER_PREPARE_PATH,
  PROVIDER_SYNC_PEER_REQUEST_PATH,
  PROVIDER_SYNC_PEER_REQUEST_INSTANCE_PATH,
  PROVIDER_SYNC_PEER_GATHER_PATH,
  ProviderSyncInstancePullRequest,
  ProviderSyncEnvelope,
  ProviderSyncPrepareRequest,
  ProviderDriverKind,
  TessRuntimeAbortRequest,
  TessIntentDecisionRequest,
  TessMemoryEditRequest,
  TessMemoryCorrectRequest,
  TessMemoryEvent,
  TessMemoryForgetRequest,
  TessMemoryPinRequest,
  TessMemorySaveRequest,
  TessPersonalMemoryAction,
  TessPersonalMemoryEvent,
  TessDreamAction,
  TessDreamEvent,
  TessDreamSettings,
  TessProactiveEvaluateRequest,
  TessProactiveEvent,
  TessProactiveSuggestionActionRequest,
  TessContextPreviewRequest,
  TessLiveActivityActionRequest,
  TessLiveActivityEvent,
  TessLiveActivitySetEnabledRequest,
  TessProfileEvent,
  TessProfileUpdateRequest,
  TessConnectorScopeRequest,
  TessConnectorRemoveRequest,
  TessConnectorEvent,
  TessConnectorEnabledRequest,
  TessConnectorAuthorizeRequest,
  TessConnectorAddRequest,
  TessRuntimeBrainSelection,
  TessRuntimeConfirmRequest,
  TessRuntimeResetRequest,
  TessRuntimeSetRoleModelRequest,
  TessRuntimeSessionEvent,
  TessRuntimeSessionMaintainRequest,
  TessRuntimeSessionRespondRequest,
  TessSessionArchiveDeleteRequest,
  TessSessionArchiveEvent,
  TessActivityAppRuleRequest,
  TessActivityDeepLookRequest,
  TessActivityDeleteRequest,
  TessActivityEvent,
  TessActivityListRequest,
  TessActivityPauseRequest,
  TessRuntimeStreamEvent,
  TessRuntimeTurnRequest,
  TessRsiApprovalDecisionRequest,
  TessRsiEvent,
  TessRsiKillSwitchRequest,
  TessRsiRollbackRequest,
  TessRsiStartCycleRequest,
  TessSessionArchivePinRequest,
  TessNotificationMuteRequest,
  TessVoiceParkRequest,
  TessNotificationEvent,
  TessTurnQueueActionRequest,
  TessTurnQueueEvent,
  TessOverheardActionRequest,
  TessOverheardQuarantineRequest,
  TessOverheardEvent,
  TessEraseRequest,
  TessErasureEvent,
  TessEntityAppendChangesRequest,
  TessEntityChangesSinceRequest,
  TessEntityMergeOfflineRequest,
  TessEntityHeartbeat,
  TessEntityInstallSnapshotRequest,
  TessEntityMoveRequest,
  TessEntityPinRequest,
  TessEntityPolicyRequest,
  TessEntityMembershipRequest,
  TessEntityHostApprovalRequest,
  TessEntityPeerMachineSetupRequest,
  type TessEntityMachineSetup,
  TessEntityTailscalePairRequest,
  TessEntityAuthRegisterRequest,
  TessEntityAuthChallengeRequest,
  TessEntityAuthVerifyRequest,
  TessEntityAuditEntry,
  TessEntityPeerEnrollDeviceRequest,
  TessEntityPeerDeviceIdentityResponse,
  TessCallingDeviceCapabilities,
  TessEntityEvent,
  TessEntityWriteLeaseRequest,
  TessEntityWritePinRequest,
  TessEntityWriteMembershipRequest,
  TessEntityPeerCompletePairingRequest,
  TessEntityPeerCompletePairingResponse,
  TessEntityActivateRequest,
  TessEntityDeactivateRequest,
  TessEntitySecretHandoffRequest,
  TessPeerModelStreamEvent,
  TessPeerModelStreamRequest,
  TessPeerTtsSynthesizeRequest,
} from "@t3tools/contracts";
import * as ByteSize from "effect/ByteSize";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import type * as Types from "effect/Types";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import {
  HttpBody,
  HttpClient,
  HttpClientRequest,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import { ChildProcessSpawner } from "effect/process";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as ProviderCredentialSyncService from "../provider/ProviderCredentialSyncService.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as DirectEndpoints from "../environment/DirectEndpoints.ts";
import * as IdentityVerification from "../identity/IdentityVerificationService.ts";
import { eventStreamResponse } from "../eventStreamResponse.ts";
import * as TessActivityAwarenessService from "./TessActivityAwarenessService.ts";
import * as TessContextService from "./TessContextService.ts";
import * as TessIntentDecisionService from "./TessIntentDecisionService.ts";
import * as TessLiveAwarenessService from "./TessLiveAwarenessService.ts";
import * as TessMemoryService from "./TessMemoryService.ts";
import * as TessPersonalMemoryService from "./TessPersonalMemoryService.ts";
import * as TessDreamService from "./TessDreamService.ts";
import * as TessProactiveService from "./TessProactiveService.ts";
import * as TessProfileService from "./TessProfileService.ts";
import * as TessBrainService from "./TessBrainService.ts";
import * as TessConnectorService from "./TessConnectorService.ts";
import * as TessRuntimeService from "./TessRuntimeService.ts";
import * as TessRsiService from "./rsi/TessRsiService.ts";
import * as TessSessionArchiveService from "./TessSessionArchiveService.ts";
import * as TessNotificationService from "./TessNotificationService.ts";
import * as TessPrivacyService from "./TessPrivacyService.ts";
import * as TessEntityAuthServiceModule from "./entity/TessEntityAuthService.ts";
import * as TessEntityServiceModule from "./entity/TessEntityService.ts";
import * as TessEntityTransportModule from "./entity/TessEntityTransport.ts";
import * as GitHubAppBroker from "../github/GitHubAppBroker.ts";
import * as TessMachineSetupServiceModule from "./TessMachineSetupService.ts";
import * as TessModelClient from "./TessModelClient.ts";
import * as TtsService from "../speech/TtsService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import { resolveTessEnvironmentSettings } from "@t3tools/shared/serverSettings";
import packageJson from "../../package.json" with { type: "json" };
import {
  readTailscalePeers,
  readTailscaleStatus,
  type TailscalePeerNode,
} from "@t3tools/tailscale";
import { isTailnetHost } from "@t3tools/shared/hostClassification";

// One voice turn's text plus its emotion cue; nothing here needs a large body.
const MAX_RUNTIME_BODY_BYTES = 64 * 1024;
// Entity snapshots carry traces and session archives as artifacts; they are host-to-owner-machine traffic, not chat input.
const MAX_ENTITY_BODY_BYTES = 64 * 1024 * 1024;
const NO_STORE = { "cache-control": "no-store" } as const;

const passkeyOrigin = (request: HttpServerRequest.HttpServerRequest) =>
  request.headers.origin ??
  (request.headers.host === undefined ? undefined : `http://${request.headers.host}`);

const passkeyOptions = (request: HttpServerRequest.HttpServerRequest) => {
  const expectedOrigin = passkeyOrigin(request);
  return expectedOrigin === undefined ? {} : { expectedOrigin };
};

const decodeTurn = Schema.decodeUnknownEffect(TessRuntimeTurnRequest);
const encodePeerModelStreamEvent = Schema.encodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(TessPeerModelStreamEvent)),
);
const decodeConfirm = Schema.decodeUnknownEffect(TessRuntimeConfirmRequest);
const decodeAbort = Schema.decodeUnknownEffect(TessRuntimeAbortRequest);
const decodeBrainSelection = Schema.decodeUnknownEffect(TessRuntimeBrainSelection);
const decodeSetRoleModel = Schema.decodeUnknownEffect(TessRuntimeSetRoleModelRequest);
const decodeConnectorAdd = Schema.decodeUnknownEffect(TessConnectorAddRequest);
const decodeConnectorAuthorize = Schema.decodeUnknownEffect(TessConnectorAuthorizeRequest);
const decodeConnectorScope = Schema.decodeUnknownEffect(TessConnectorScopeRequest);
const decodeConnectorEnabled = Schema.decodeUnknownEffect(TessConnectorEnabledRequest);
const decodeConnectorRemove = Schema.decodeUnknownEffect(TessConnectorRemoveRequest);
const decodeReset = Schema.decodeUnknownEffect(TessRuntimeResetRequest);
const decodeMaintain = Schema.decodeUnknownEffect(TessRuntimeSessionMaintainRequest);
const decodeRespond = Schema.decodeUnknownEffect(TessRuntimeSessionRespondRequest);
const decodeMemorySave = Schema.decodeUnknownEffect(TessMemorySaveRequest);
const decodeMemoryEdit = Schema.decodeUnknownEffect(TessMemoryEditRequest);
const decodeMemoryCorrect = Schema.decodeUnknownEffect(TessMemoryCorrectRequest);
const decodeMemoryPin = Schema.decodeUnknownEffect(TessMemoryPinRequest);
const decodeMemoryForget = Schema.decodeUnknownEffect(TessMemoryForgetRequest);
const decodePersonalMemoryAction = Schema.decodeUnknownEffect(TessPersonalMemoryAction);
const decodeDreamAction = Schema.decodeUnknownEffect(TessDreamAction);
const decodeDreamSettings = Schema.decodeUnknownEffect(TessDreamSettings);
const decodeIntent = Schema.decodeUnknownEffect(TessIntentDecisionRequest);
const decodeProactiveEvaluate = Schema.decodeUnknownEffect(TessProactiveEvaluateRequest);
const decodeProactiveAction = Schema.decodeUnknownEffect(TessProactiveSuggestionActionRequest);
const decodeProfileUpdate = Schema.decodeUnknownEffect(TessProfileUpdateRequest);
const decodeLiveEnabled = Schema.decodeUnknownEffect(TessLiveActivitySetEnabledRequest);
const decodeLiveAction = Schema.decodeUnknownEffect(TessLiveActivityActionRequest);
const decodeContextPreview = Schema.decodeUnknownEffect(TessContextPreviewRequest);
const decodeRsiStartCycle = Schema.decodeUnknownEffect(TessRsiStartCycleRequest);
const decodeRsiApprovalDecision = Schema.decodeUnknownEffect(TessRsiApprovalDecisionRequest);
const decodeRsiKillSwitch = Schema.decodeUnknownEffect(TessRsiKillSwitchRequest);
const decodeRsiRollback = Schema.decodeUnknownEffect(TessRsiRollbackRequest);
const decodeArchiveSessionAction = Schema.decodeUnknownEffect(TessSessionArchiveDeleteRequest);
const decodeActivityList = Schema.decodeUnknownEffect(TessActivityListRequest);
const decodeActivityPause = Schema.decodeUnknownEffect(TessActivityPauseRequest);
const decodeActivityAppRule = Schema.decodeUnknownEffect(TessActivityAppRuleRequest);
const decodeActivityDelete = Schema.decodeUnknownEffect(TessActivityDeleteRequest);
const decodeActivityDeepLook = Schema.decodeUnknownEffect(TessActivityDeepLookRequest);
const decodeArchivePin = Schema.decodeUnknownEffect(TessSessionArchivePinRequest);
const decodeNotificationMute = Schema.decodeUnknownEffect(TessNotificationMuteRequest);
const decodeVoicePark = Schema.decodeUnknownEffect(TessVoiceParkRequest);
const decodeTurnQueueAction = Schema.decodeUnknownEffect(TessTurnQueueActionRequest);
const decodeOverheardQuarantine = Schema.decodeUnknownEffect(TessOverheardQuarantineRequest);
const decodeOverheardAction = Schema.decodeUnknownEffect(TessOverheardActionRequest);
const decodeErase = Schema.decodeUnknownEffect(TessEraseRequest);

const encodeStreamEvent = Schema.encodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(TessRuntimeStreamEvent)),
);
const encodeSessionEvent = Schema.encodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(TessRuntimeSessionEvent)),
);
const encodeProactiveEvent = Schema.encodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(TessProactiveEvent)),
);
const encodeMemoryEvent = Schema.encodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(TessMemoryEvent)),
);
const encodePersonalMemoryEvent = Schema.encodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(TessPersonalMemoryEvent)),
);
const encodeDreamEvent = Schema.encodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(TessDreamEvent)),
);
const encodeProfileEvent = Schema.encodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(TessProfileEvent)),
);
const encodeLiveEvent = Schema.encodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(TessLiveActivityEvent)),
);
const encodeRsiEvent = Schema.encodeEffect(Schema.fromJsonString(Schema.toCodecJson(TessRsiEvent)));
const encodeArchiveEvent = Schema.encodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(TessSessionArchiveEvent)),
);
const encodeActivityEvent = Schema.encodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(TessActivityEvent)),
);
const encodeNotificationEvent = Schema.encodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(TessNotificationEvent)),
);
const encodeTurnQueueEvent = Schema.encodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(TessTurnQueueEvent)),
);
const encodeOverheardEvent = Schema.encodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(TessOverheardEvent)),
);
const encodeErasureEvent = Schema.encodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(TessErasureEvent)),
);

const encodeConnectorEvent = Schema.encodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(TessConnectorEvent)),
);
const decodeLimit = Schema.decodeUnknownOption(
  Schema.NumberFromString.check(Schema.isBetween({ minimum: 1, maximum: 500 })),
);

const decodeEntityMove = Schema.decodeUnknownEffect(TessEntityMoveRequest);
const decodeEntityPin = Schema.decodeUnknownEffect(TessEntityPinRequest);
const decodeEntityPolicy = Schema.decodeUnknownEffect(TessEntityPolicyRequest);
const decodeEntityMembership = Schema.decodeUnknownEffect(TessEntityMembershipRequest);
const decodeEntityHostApproval = Schema.decodeUnknownEffect(TessEntityHostApprovalRequest);
const decodeEntityTailscalePair = Schema.decodeUnknownEffect(TessEntityTailscalePairRequest);
const decodeEntityAuthRegister = Schema.decodeUnknownEffect(TessEntityAuthRegisterRequest);
const decodeEntityAuthChallenge = Schema.decodeUnknownEffect(TessEntityAuthChallengeRequest);
const decodeEntityAuthVerify = Schema.decodeUnknownEffect(TessEntityAuthVerifyRequest);
const decodeEntityPeerEnrollDevice = Schema.decodeUnknownEffect(TessEntityPeerEnrollDeviceRequest);

const decodeCallingDevice = Schema.decodeUnknownEffect(TessCallingDeviceCapabilities);
const decodeEntityPeerCompletePairing = Schema.decodeUnknownEffect(
  TessEntityPeerCompletePairingRequest,
);
const decodeEntityPeerCompletePairingResponse = Schema.decodeUnknownOption(
  TessEntityPeerCompletePairingResponse,
);
const encodeEntityEvent = Schema.encodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(TessEntityEvent)),
);

const refusal = (status: number, error: string, detail?: string) =>
  HttpServerResponse.jsonUnsafe(detail === undefined ? { error } : { error, detail }, {
    status,
    headers: NO_STORE,
  });

const invalidBody = (error: string) => refusal(400, error);

/**
 * Operate access still implies read access for compatibility with existing owner sessions.
 */
const sessionWithScope = Effect.fn("sessionWithScope")(function* (
  requiredScope: AuthEnvironmentScope,
  additionalScope?: AuthEnvironmentScope,
  allowVoice = false,
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const session = yield* auth.authenticateHttpRequest(request).pipe(Effect.option);
  if (Option.isNone(session)) return refusal(401, "unauthorized");
  const scopes = session.value.scopes;
  if (allowVoice && scopes.includes(AuthTessVoiceScope)) return session.value;
  const admitted =
    requiredScope === AuthOrchestrationReadScope
      ? scopes.includes(AuthOrchestrationReadScope) ||
        scopes.includes(AuthOrchestrationOperateScope)
      : scopes.includes(requiredScope);
  if (!admitted || (additionalScope !== undefined && !scopes.includes(additionalScope)))
    return refusal(403, "scope_required");
  return session.value;
});
const admitWithScope = (...args: Parameters<typeof sessionWithScope>) =>
  sessionWithScope(...args).pipe(Effect.map((result) => ("sessionId" in result ? null : result)));
const admitRead = admitWithScope(AuthOrchestrationReadScope);
const admitOperate = admitWithScope(AuthOrchestrationOperateScope);
const admitVoiceRead = admitWithScope(AuthOrchestrationReadScope, undefined, true);
const admitVoiceTurn = admitWithScope(AuthOrchestrationOperateScope, undefined, true);
const admitSettingsChange = admitWithScope(AuthOrchestrationOperateScope, AuthSettingsWriteScope);

const admitEntityOperation = Effect.fn("TessHttp.admitEntityOperation")(function* (
  entity: TessEntityServiceModule.TessEntityService["Service"],
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const session = yield* auth.authenticateHttpRequest(request).pipe(Effect.option);
  if (Option.isSome(session)) {
    return session.value.scopes.includes(AuthOrchestrationOperateScope)
      ? null
      : refusal(403, "scope_required");
  }
  const refused = yield* admitPeerFullAccess;
  if (refused) return refused;
  const raw = yield* request.text.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(MAX_RUNTIME_BODY_BYTES)),
    Effect.option,
  );
  if (Option.isNone(raw)) return refusal(403, "peer_signature_required");
  const sender = yield* verifyEntityPeerRequest(request.url.split("?", 1)[0] ?? "", raw.value);
  if (Option.isNone(sender)) return refusal(403, "peer_signature_required");
  const status = yield* entity.getStatus;
  const host = status.hosts.find((entry) => entry.environmentId === sender.value);
  return host && status.membership?.voters.includes(host.hostId)
    ? null
    : refusal(403, "peer_member_required");
});

const fullAccessPeerSession = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const session = yield* auth.authenticateMcpClient(request).pipe(Effect.option);
  if (Option.isNone(session)) return refusal(401, "unauthorized");
  if (!session.value.peerLink) return refusal(403, "peer_link_required");
  if (session.value.access !== "full-access") return refusal(403, "full_access_required");
  return session.value;
});
const admitPeerFullAccess = fullAccessPeerSession.pipe(
  Effect.map((result) => ("sessionId" in result ? null : result)),
);

// A declared length over the cap is refused before reading; chunked bodies hit the reader cap.
const readJsonWithLimit = Effect.fn("TessHttp.readJsonWithLimit")(function* (
  maxBytes: number,
): Effect.fn.Return<unknown, never, HttpServerRequest.HttpServerRequest> {
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (Number(request.headers["content-length"] ?? "0") > maxBytes) return undefined;
  return yield* request.json.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(maxBytes)),
    Effect.option,
    Effect.map(Option.getOrUndefined),
  );
});
const readJson = readJsonWithLimit(MAX_RUNTIME_BODY_BYTES);

const readBody = <A>(
  decode: (input: unknown) => Effect.Effect<A, Schema.SchemaError>,
): Effect.Effect<A | undefined, never, HttpServerRequest.HttpServerRequest> =>
  readJson.pipe(Effect.flatMap(decode), Effect.option, Effect.map(Option.getOrUndefined));

const readEntityBody = <A>(
  decode: (input: unknown) => Effect.Effect<A, Schema.SchemaError>,
): Effect.Effect<A | undefined, never, HttpServerRequest.HttpServerRequest> =>
  readJsonWithLimit(MAX_ENTITY_BODY_BYTES).pipe(
    Effect.flatMap(decode),
    Effect.option,
    Effect.map(Option.getOrUndefined),
  );

const brainRefusal = (status: number, error: TessBrainService.TessBrainError) =>
  HttpServerResponse.jsonUnsafe(
    { error: error.code, detail: error.detail },
    { status, headers: NO_STORE },
  );

// Which connected provider/model is Tess's brain, and the supported choices a picker can offer.
const brainRoutes = Layer.mergeAll(
  HttpRouter.add(
    "GET",
    TESS_RUNTIME_BRAIN_PATH,
    Effect.gen(function* () {
      const refused = yield* admitRead;
      if (refused) return refused;
      const brain = yield* TessBrainService.TessBrainService;
      return yield* brain.catalog.pipe(
        Effect.map((catalog) => HttpServerResponse.jsonUnsafe(catalog, { headers: NO_STORE })),
        Effect.catch((error) => Effect.succeed(brainRefusal(500, error))),
      );
    }),
  ),
  HttpRouter.add(
    "POST",
    TESS_RUNTIME_BRAIN_PATH,
    Effect.gen(function* () {
      const refused = yield* admitSettingsChange;
      if (refused) return refused;
      const body = yield* readBody(decodeBrainSelection);
      if (body === undefined) return invalidBody("invalid_request");
      const brain = yield* TessBrainService.TessBrainService;
      return yield* brain.setBrain(body).pipe(
        Effect.map((catalog) => HttpServerResponse.jsonUnsafe(catalog, { headers: NO_STORE })),
        Effect.catch((error) =>
          Effect.succeed(
            brainRefusal(
              error.code === "settings_failed" || error.code === "catalog_failed" ? 500 : 409,
              error,
            ),
          ),
        ),
      );
    }),
  ),
  HttpRouter.add(
    "POST",
    TESS_RUNTIME_ROLE_MODELS_PATH,
    Effect.gen(function* () {
      const refused = yield* admitSettingsChange;
      if (refused) return refused;
      const body = yield* readBody(decodeSetRoleModel);
      if (body === undefined) return invalidBody("invalid_request");
      const brain = yield* TessBrainService.TessBrainService;
      return yield* brain.setRoleModel(body).pipe(
        Effect.map((catalog) => HttpServerResponse.jsonUnsafe(catalog, { headers: NO_STORE })),
        Effect.catch((error) =>
          Effect.succeed(
            brainRefusal(
              error.code === "settings_failed" || error.code === "catalog_failed" ? 500 : 409,
              error,
            ),
          ),
        ),
      );
    }),
  ),
);

const statusRoute = HttpRouter.add(
  "GET",
  TESS_RUNTIME_STATUS_PATH,
  Effect.gen(function* () {
    const refused = yield* admitVoiceRead;
    if (refused) return refused;
    const runtime = yield* TessRuntimeService.TessRuntimeService;
    return yield* runtime.status.pipe(
      Effect.map((status) => HttpServerResponse.jsonUnsafe(status, { headers: NO_STORE })),
      Effect.catchTags({
        TessRuntimeError: (error) => Effect.succeed(refusal(500, error.code)),
      }),
    );
  }),
);

const policyRoute = HttpRouter.add(
  "GET",
  TESS_RUNTIME_POLICY_PATH,
  Effect.gen(function* () {
    const refused = yield* admitOperate;
    if (refused) return refused;
    const runtime = yield* TessRuntimeService.TessRuntimeService;
    const policy = yield* runtime.riskPolicy;
    return HttpServerResponse.jsonUnsafe(policy, { headers: NO_STORE });
  }),
);

// A turn that cannot run at all says so before the stream opens, so a client can fall back
// to its thread path without parsing an event stream.
const turnRoute = HttpRouter.add(
  "POST",
  TESS_RUNTIME_TURN_PATH,
  Effect.gen(function* () {
    const session = yield* sessionWithScope(AuthOrchestrationOperateScope, undefined, true);
    if (!("sessionId" in session)) return session;
    const body = yield* readBody(decodeTurn);
    if (body === undefined) return invalidBody("invalid_request");
    if (body.speaker !== undefined) return invalidBody("untrusted_speaker_signal");
    const { speakerSubject, ...request } = body;
    const trustedVoice = session.scopes.includes(AuthTessVoiceScope) && request.channel !== "typed";
    const turn =
      trustedVoice && speakerSubject !== undefined
        ? {
            ...request,
            speakerSubject,
            speaker: {
              type: "voice",
              isOwner: speakerSubject === "owner",
              source: "host_mic",
            } as const,
          }
        : request;
    const runtime = yield* TessRuntimeService.TessRuntimeService;
    const status = yield* runtime.status.pipe(Effect.option);
    if (Option.isNone(status)) return refusal(500, "status_unavailable");
    if (body.quarantined !== true && !status.value.enabled) return refusal(409, "disabled");
    if (body.quarantined !== true && !status.value.configured)
      return refusal(409, "not_configured");
    return eventStreamResponse(
      runtime.runTurn(turn).pipe(
        // The response is already open; a mid-turn failure is one event, then the end.
        Stream.catchTag("TessRuntimeError", (error) =>
          Stream.make({
            type: "error" as const,
            turnId: "",
            code: error.code,
            message: error.message,
          }),
        ),
      ),
      encodeStreamEvent,
    );
  }),
);

const callingDeviceRoute = HttpRouter.add(
  "POST",
  TESS_RUNTIME_CALLING_DEVICE_PATH,
  Effect.gen(function* () {
    const refused = yield* admitOperate;
    if (refused) return refused;
    const body = yield* readBody(decodeCallingDevice);
    if (body === undefined) return invalidBody("invalid_request");
    const runtime = yield* TessRuntimeService.TessRuntimeService;
    yield* runtime.noteCallingDevice(body);
    return HttpServerResponse.jsonUnsafe({ ok: true }, { headers: NO_STORE });
  }),
);

const confirmRoute = HttpRouter.add(
  "POST",
  TESS_RUNTIME_CONFIRM_PATH,
  Effect.gen(function* () {
    const refused = yield* admitOperate;
    if (refused) return refused;
    const body = yield* readBody(decodeConfirm);
    if (body === undefined) return invalidBody("invalid_request");
    const runtime = yield* TessRuntimeService.TessRuntimeService;
    const resolved = yield* runtime.confirmAction(body);
    return HttpServerResponse.jsonUnsafe(resolved, { headers: NO_STORE });
  }),
);

const abortRoute = HttpRouter.add(
  "POST",
  TESS_RUNTIME_ABORT_PATH,
  Effect.gen(function* () {
    const refused = yield* admitVoiceTurn;
    if (refused) return refused;
    const body = yield* readBody(decodeAbort);
    const runtime = yield* TessRuntimeService.TessRuntimeService;
    const aborted = yield* runtime.abortTurn(body);
    return HttpServerResponse.jsonUnsafe(aborted, { headers: NO_STORE });
  }),
);

const resetRoute = HttpRouter.add(
  "POST",
  TESS_RUNTIME_RESET_PATH,
  Effect.gen(function* () {
    const refused = yield* admitOperate;
    if (refused) return refused;
    const body = yield* readBody(decodeReset);
    const runtime = yield* TessRuntimeService.TessRuntimeService;
    const cleared = yield* runtime.resetConversation(body);
    return HttpServerResponse.jsonUnsafe(cleared, { headers: NO_STORE });
  }),
);

const tracesRoute = HttpRouter.add(
  "GET",
  TESS_RUNTIME_TRACES_PATH,
  Effect.gen(function* () {
    const refused = yield* admitRead;
    if (refused) return refused;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const rawLimit = new URLSearchParams(request.url.split("?", 2)[1] ?? "").get("limit");
    const limit = rawLimit === null ? undefined : Option.getOrUndefined(decodeLimit(rawLimit));
    if (rawLimit !== null && limit === undefined) return invalidBody("invalid_limit");
    const runtime = yield* TessRuntimeService.TessRuntimeService;
    return yield* runtime.listTraces(limit).pipe(
      Effect.map((traces) => HttpServerResponse.jsonUnsafe({ traces }, { headers: NO_STORE })),
      Effect.catchTags({
        TessRuntimeError: (error) => Effect.succeed(refusal(500, error.code)),
      }),
    );
  }),
);

// "keep this session open" / "you can wrap up when idle" arrive here, as does the end prompt answer.
const maintainRoute = HttpRouter.add(
  "POST",
  TESS_RUNTIME_SESSION_MAINTAIN_PATH,
  Effect.gen(function* () {
    const refused = yield* admitVoiceTurn;
    if (refused) return refused;
    const body = yield* readBody(decodeMaintain);
    if (body === undefined) return invalidBody("invalid_request");
    const runtime = yield* TessRuntimeService.TessRuntimeService;
    const maintained = yield* runtime.maintainSession(body);
    return HttpServerResponse.jsonUnsafe(maintained, { headers: NO_STORE });
  }),
);

const respondRoute = HttpRouter.add(
  "POST",
  TESS_RUNTIME_SESSION_RESPOND_PATH,
  Effect.gen(function* () {
    const refused = yield* admitVoiceTurn;
    if (refused) return refused;
    const body = yield* readBody(decodeRespond);
    if (body === undefined) return invalidBody("invalid_request");
    // Neither a decision nor something said: there is no answer to act on.
    if (body.action === undefined && body.utterance === undefined) {
      return invalidBody("invalid_request");
    }
    const runtime = yield* TessRuntimeService.TessRuntimeService;
    const answered = yield* runtime.respondToSession(body);
    return HttpServerResponse.jsonUnsafe(answered, { headers: NO_STORE });
  }),
);

/**
 * Session lifecycle events as server-sent events: the end-of-session prompt while the owner is
 * idle, and the close that follows. A voice client holds this open between turns.
 */
const sessionEventsRoute = HttpRouter.add(
  "GET",
  TESS_RUNTIME_SESSION_EVENTS_PATH,
  Effect.gen(function* () {
    const refused = yield* admitVoiceRead;
    if (refused) return refused;
    const runtime = yield* TessRuntimeService.TessRuntimeService;
    return eventStreamResponse(runtime.sessionEvents, encodeSessionEvent);
  }),
);

const queryParams = (url: string) => new URLSearchParams(url.split("?", 2)[1] ?? "");

const memoryRefusal = (error: TessMemoryService.TessMemoryError) =>
  refusal(
    error.code === "secret_detected"
      ? 422
      : error.code === "memory_not_found"
        ? 404
        : error.code === "invalid_forget_confirmation"
          ? 409
          : error.code === "invalid_subject"
            ? 422
            : 503,
    error.code,
  );

const memoryListRoute = HttpRouter.add(
  "GET",
  TESS_RUNTIME_MEMORY_PATH,
  Effect.gen(function* () {
    const refused = yield* admitRead;
    if (refused) return refused;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const params = queryParams(request.url);
    const rawLimit = params.get("limit");
    const limit = rawLimit === null ? undefined : Number(rawLimit);
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 100)) {
      return invalidBody("invalid_limit");
    }
    const memory = yield* TessMemoryService.TessMemoryService;
    const query = params.get("query") ?? undefined;
    const scope = params.get("scope") ?? undefined;
    const subject = params.get("subject") ?? undefined;
    return yield* memory
      .list({
        ...(query !== undefined ? { query } : {}),
        ...(scope !== undefined ? { scope } : {}),
        ...(subject !== undefined ? { subject } : {}),
        ...(limit !== undefined ? { limit } : {}),
        includeSuperseded: params.get("includeSuperseded") === "true",
        includeArchived: params.get("includeArchived") === "true",
      })
      .pipe(
        Effect.map((memories) =>
          HttpServerResponse.jsonUnsafe({ memories }, { headers: NO_STORE }),
        ),
        Effect.catchTags({ TessMemoryError: (error) => Effect.succeed(memoryRefusal(error)) }),
      );
  }),
);

const memorySaveRoute = HttpRouter.add(
  "POST",
  TESS_RUNTIME_MEMORY_PATH,
  Effect.gen(function* () {
    const refused = yield* admitOperate;
    if (refused) return refused;
    const body = yield* readBody(decodeMemorySave);
    if (body === undefined) return invalidBody("invalid_request");
    const memory = yield* TessMemoryService.TessMemoryService;
    return yield* memory.save(body).pipe(
      Effect.map((saved) => HttpServerResponse.jsonUnsafe(saved, { headers: NO_STORE })),
      Effect.catchTags({ TessMemoryError: (error) => Effect.succeed(memoryRefusal(error)) }),
    );
  }),
);

const memoryEditRoute = HttpRouter.add(
  "POST",
  TESS_RUNTIME_MEMORY_EDIT_PATH,
  Effect.gen(function* () {
    const refused = yield* admitOperate;
    if (refused) return refused;
    const body = yield* readBody(decodeMemoryEdit);
    if (body === undefined) return invalidBody("invalid_request");
    const memory = yield* TessMemoryService.TessMemoryService;
    return yield* memory.edit(body).pipe(
      Effect.map((updated) => HttpServerResponse.jsonUnsafe(updated, { headers: NO_STORE })),
      Effect.catchTags({ TessMemoryError: (error) => Effect.succeed(memoryRefusal(error)) }),
    );
  }),
);

const memoryCorrectRoute = HttpRouter.add(
  "POST",
  TESS_RUNTIME_MEMORY_CORRECT_PATH,
  Effect.gen(function* () {
    const refused = yield* admitOperate;
    if (refused) return refused;
    const body = yield* readBody(decodeMemoryCorrect);
    if (body === undefined) return invalidBody("invalid_request");
    const memory = yield* TessMemoryService.TessMemoryService;
    return yield* memory.correct(body).pipe(
      Effect.map((result) => HttpServerResponse.jsonUnsafe(result, { headers: NO_STORE })),
      Effect.catchTags({ TessMemoryError: (error) => Effect.succeed(memoryRefusal(error)) }),
    );
  }),
);

const memoryPinRoute = HttpRouter.add(
  "POST",
  TESS_RUNTIME_MEMORY_PIN_PATH,
  Effect.gen(function* () {
    const refused = yield* admitOperate;
    if (refused) return refused;
    const body = yield* readBody(decodeMemoryPin);
    if (body === undefined) return invalidBody("invalid_request");
    const memory = yield* TessMemoryService.TessMemoryService;
    return yield* memory.pin(body).pipe(
      Effect.map((updated) => HttpServerResponse.jsonUnsafe(updated, { headers: NO_STORE })),
      Effect.catchTags({ TessMemoryError: (error) => Effect.succeed(memoryRefusal(error)) }),
    );
  }),
);

const memoryForgetRoute = HttpRouter.add(
  "POST",
  TESS_RUNTIME_MEMORY_FORGET_PATH,
  Effect.gen(function* () {
    const refused = yield* admitOperate;
    if (refused) return refused;
    const body = yield* readBody(decodeMemoryForget);
    if (body === undefined) return invalidBody("invalid_request");
    const memory = yield* TessMemoryService.TessMemoryService;
    return yield* memory.forget(body).pipe(
      Effect.map((result) => HttpServerResponse.jsonUnsafe(result, { headers: NO_STORE })),
      Effect.catchTags({ TessMemoryError: (error) => Effect.succeed(memoryRefusal(error)) }),
    );
  }),
);

const memoryExportRoute = HttpRouter.add(
  "GET",
  TESS_RUNTIME_MEMORY_EXPORT_PATH,
  Effect.gen(function* () {
    const refused = yield* admitRead;
    if (refused) return refused;
    const memory = yield* TessMemoryService.TessMemoryService;
    const personal = yield* TessPersonalMemoryService.TessPersonalMemoryService;
    return yield* Effect.gen(function* () {
      const memories = yield* memory.exportMemories();
      const personalMemory = yield* personal.state;
      const generatedAt = yield* Clock.currentTimeMillis;
      return HttpServerResponse.jsonUnsafe(
        { generatedAt, memories, personalMemory },
        { headers: NO_STORE },
      );
    }).pipe(
      Effect.catchTags({
        TessMemoryError: (error) => Effect.succeed(memoryRefusal(error)),
        TessPersonalMemoryError: () => Effect.succeed(refusal(503, "personal_memory_unavailable")),
      }),
    );
  }),
);

const capabilitiesRoute = HttpRouter.add(
  "GET",
  TESS_RUNTIME_CAPABILITIES_PATH,
  Effect.gen(function* () {
    const refused = yield* admitRead;
    if (refused) return refused;
    return HttpServerResponse.jsonUnsafe(
      { capabilities: TESS_RUNTIME_CAPABILITIES },
      { headers: NO_STORE },
    );
  }),
);

const memoryEventsRoute = HttpRouter.add(
  "GET",
  TESS_RUNTIME_MEMORY_EVENTS_PATH,
  Effect.gen(function* () {
    const refused = yield* admitRead;
    if (refused) return refused;
    const memory = yield* TessMemoryService.TessMemoryService;
    return eventStreamResponse(memory.events, encodeMemoryEvent);
  }),
);

const personalMemoryGetRoute = HttpRouter.add(
  "GET",
  TESS_RUNTIME_PERSONAL_MEMORY_PATH,
  Effect.gen(function* () {
    const refused = yield* admitRead;
    if (refused) return refused;
    const service = yield* TessPersonalMemoryService.TessPersonalMemoryService;
    return yield* service.state.pipe(
      Effect.map((state) => HttpServerResponse.jsonUnsafe(state, { headers: NO_STORE })),
      Effect.catchTags({
        TessPersonalMemoryError: (error) => Effect.succeed(refusal(500, error.code)),
      }),
    );
  }),
);

const personalMemoryActionRoute = HttpRouter.add(
  "POST",
  TESS_RUNTIME_PERSONAL_MEMORY_PATH,
  Effect.gen(function* () {
    const refused = yield* admitOperate;
    if (refused) return refused;
    const body = yield* readBody(decodePersonalMemoryAction);
    if (body === undefined) return invalidBody("invalid_request");
    const service = yield* TessPersonalMemoryService.TessPersonalMemoryService;
    return yield* service.act(body).pipe(
      Effect.map(() => HttpServerResponse.jsonUnsafe({ updated: true }, { headers: NO_STORE })),
      Effect.catchTags({
        TessPersonalMemoryError: (error) => Effect.succeed(refusal(409, error.code)),
      }),
    );
  }),
);

const personalMemoryEventsRoute = HttpRouter.add(
  "GET",
  TESS_RUNTIME_PERSONAL_MEMORY_EVENTS_PATH,
  Effect.gen(function* () {
    const refused = yield* admitRead;
    if (refused) return refused;
    const service = yield* TessPersonalMemoryService.TessPersonalMemoryService;
    return eventStreamResponse(service.events, encodePersonalMemoryEvent);
  }),
);

const dreamSettingsGetRoute = HttpRouter.add(
  "GET",
  TESS_RUNTIME_DREAM_SETTINGS_PATH,
  Effect.gen(function* () {
    const refused = yield* admitRead;
    if (refused) return refused;
    const service = yield* TessDreamService.TessDreamService;
    return yield* service.control.pipe(
      Effect.map((state) => HttpServerResponse.jsonUnsafe(state, { headers: NO_STORE })),
      Effect.catchTags({ TessDreamError: (error) => Effect.succeed(refusal(503, error.code)) }),
    );
  }),
);
const dreamSettingsPostRoute = HttpRouter.add(
  "POST",
  TESS_RUNTIME_DREAM_SETTINGS_PATH,
  Effect.gen(function* () {
    const refused = yield* admitOperate;
    if (refused) return refused;
    const body = yield* readBody(decodeDreamSettings);
    if (body === undefined) return invalidBody("invalid_request");
    const service = yield* TessDreamService.TessDreamService;
    return yield* service.setSettings(body).pipe(
      Effect.map((state) => HttpServerResponse.jsonUnsafe(state, { headers: NO_STORE })),
      Effect.catchTags({ TessDreamError: (error) => Effect.succeed(refusal(503, error.code)) }),
    );
  }),
);

const dreamsGetRoute = HttpRouter.add(
  "GET",
  TESS_RUNTIME_DREAMS_PATH,
  Effect.gen(function* () {
    const refused = yield* admitRead;
    if (refused) return refused;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const dreamId = queryParams(request.url).get("id");
    const service = yield* TessDreamService.TessDreamService;
    const respond = (value: unknown) => HttpServerResponse.jsonUnsafe(value, { headers: NO_STORE });
    if (dreamId === null) {
      return yield* service.list.pipe(
        Effect.map((dreams) => respond({ dreams })),
        Effect.catchTags({
          TessDreamError: (error) =>
            Effect.succeed(refusal(error.code === "unavailable" ? 503 : 409, error.code)),
        }),
      );
    }
    return yield* service.get(dreamId).pipe(
      Effect.map((dream) => respond({ dream })),
      Effect.catchTags({
        TessDreamError: (error) =>
          Effect.succeed(refusal(error.code === "unavailable" ? 503 : 409, error.code)),
      }),
    );
  }),
);

const dreamsActionRoute = HttpRouter.add(
  "POST",
  TESS_RUNTIME_DREAMS_PATH,
  Effect.gen(function* () {
    const refused = yield* admitOperate;
    if (refused) return refused;
    const body = yield* readBody(decodeDreamAction);
    if (body === undefined) return invalidBody("invalid_request");
    const service = yield* TessDreamService.TessDreamService;
    if (body.type === "run") {
      return yield* service.run({ force: body.force }).pipe(
        Effect.map((result) => HttpServerResponse.jsonUnsafe(result, { headers: NO_STORE })),
        Effect.catchTags({
          TessDreamError: (error) =>
            Effect.succeed(refusal(error.code === "unavailable" ? 503 : 409, error.code)),
        }),
      );
    }
    if (body.type === "cancel") {
      return yield* service.cancel().pipe(
        Effect.map((result) => HttpServerResponse.jsonUnsafe(result, { headers: NO_STORE })),
        Effect.catchTags({
          TessDreamError: (error) =>
            Effect.succeed(refusal(error.code === "unavailable" ? 503 : 409, error.code)),
        }),
      );
    }
    return yield* service.act(body).pipe(
      Effect.map(() => HttpServerResponse.jsonUnsafe({ updated: true }, { headers: NO_STORE })),
      Effect.catchTags({
        TessDreamError: (error) =>
          Effect.succeed(refusal(error.code === "unavailable" ? 503 : 409, error.code)),
      }),
    );
  }),
);

const dreamsEventsRoute = HttpRouter.add(
  "GET",
  TESS_RUNTIME_DREAMS_EVENTS_PATH,
  Effect.gen(function* () {
    const refused = yield* admitRead;
    if (refused) return refused;
    const service = yield* TessDreamService.TessDreamService;
    return eventStreamResponse(service.events, encodeDreamEvent);
  }),
);

const intentRoute = HttpRouter.add(
  "POST",
  TESS_RUNTIME_INTENT_PATH,
  Effect.gen(function* () {
    const refused = yield* admitVoiceRead;
    if (refused) return refused;
    const body = yield* readBody(decodeIntent);
    if (body === undefined) return invalidBody("invalid_request");
    const decisions = yield* TessIntentDecisionService.TessIntentDecisionService;
    return yield* decisions.decide(body).pipe(
      Effect.map((decision) => HttpServerResponse.jsonUnsafe(decision, { headers: NO_STORE })),
      Effect.catchTags({
        TessIntentDecisionError: (error) =>
          Effect.succeed(
            refusal(
              error.code === "model_failed" ? 502 : error.code === "settings_failed" ? 500 : 409,
              error.code,
            ),
          ),
      }),
    );
  }),
);

const proactiveError = (error: TessProactiveService.TessProactiveError) =>
  refusal(error.code === "suggestion_not_found" ? 404 : 500, error.code);

const proactiveListRoute = HttpRouter.add(
  "GET",
  TESS_RUNTIME_PROACTIVE_SUGGESTIONS_PATH,
  Effect.gen(function* () {
    const refused = yield* admitRead;
    if (refused) return refused;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const proactive = yield* TessProactiveService.TessProactiveService;
    return yield* proactive
      .list({ includeDismissed: queryParams(request.url).get("includeDismissed") === "true" })
      .pipe(
        Effect.map((state) => HttpServerResponse.jsonUnsafe(state, { headers: NO_STORE })),
        Effect.catchTags({ TessProactiveError: (error) => Effect.succeed(proactiveError(error)) }),
      );
  }),
);

const proactiveEvaluateRoute = HttpRouter.add(
  "POST",
  TESS_RUNTIME_PROACTIVE_EVALUATE_PATH,
  Effect.gen(function* () {
    const refused = yield* admitOperate;
    if (refused) return refused;
    const body = yield* readBody(decodeProactiveEvaluate);
    if (body === undefined) return invalidBody("invalid_request");
    const proactive = yield* TessProactiveService.TessProactiveService;
    return yield* proactive.evaluate(body).pipe(
      Effect.map((result) => HttpServerResponse.jsonUnsafe(result, { headers: NO_STORE })),
      Effect.catchTags({ TessProactiveError: (error) => Effect.succeed(proactiveError(error)) }),
    );
  }),
);

const proactiveActionRoute = (method: "dismiss" | "restore", path: `/${string}`) =>
  HttpRouter.add(
    "POST",
    path,
    Effect.gen(function* () {
      const refused = yield* admitOperate;
      if (refused) return refused;
      const body = yield* readBody(decodeProactiveAction);
      if (body === undefined) return invalidBody("invalid_request");
      const proactive = yield* TessProactiveService.TessProactiveService;
      return yield* (
        method === "dismiss"
          ? proactive.dismiss(body.suggestionId)
          : proactive.restore(body.suggestionId)
      ).pipe(
        Effect.map((suggestion) =>
          HttpServerResponse.jsonUnsafe({ updated: true, suggestion }, { headers: NO_STORE }),
        ),
        Effect.catchTags({ TessProactiveError: (error) => Effect.succeed(proactiveError(error)) }),
      );
    }),
  );

const proactiveEventsRoute = HttpRouter.add(
  "GET",
  TESS_RUNTIME_PROACTIVE_EVENTS_PATH,
  Effect.gen(function* () {
    const refused = yield* admitRead;
    if (refused) return refused;
    const proactive = yield* TessProactiveService.TessProactiveService;
    return eventStreamResponse(proactive.events, encodeProactiveEvent);
  }),
);

const profileError = (error: TessProfileService.TessProfileError) =>
  refusal(error.code === "secret_detected" ? 422 : 503, error.code);

const profileGetRoute = HttpRouter.add(
  "GET",
  TESS_RUNTIME_PROFILE_PATH,
  Effect.gen(function* () {
    const refused = yield* admitRead;
    if (refused) return refused;
    const profiles = yield* TessProfileService.TessProfileService;
    return yield* profiles.get.pipe(
      Effect.map((profile) => HttpServerResponse.jsonUnsafe({ profile }, { headers: NO_STORE })),
      Effect.catchTags({ TessProfileError: (error) => Effect.succeed(profileError(error)) }),
    );
  }),
);

const profileUpdateRoute = HttpRouter.add(
  "POST",
  TESS_RUNTIME_PROFILE_PATH,
  Effect.gen(function* () {
    const refused = yield* admitOperate;
    if (refused) return refused;
    const body = yield* readBody(decodeProfileUpdate);
    if (body === undefined) return invalidBody("invalid_request");
    const profiles = yield* TessProfileService.TessProfileService;
    return yield* profiles.update(body).pipe(
      Effect.map((profile) => HttpServerResponse.jsonUnsafe({ profile }, { headers: NO_STORE })),
      Effect.catchTags({ TessProfileError: (error) => Effect.succeed(profileError(error)) }),
    );
  }),
);

const profileResetRoute = HttpRouter.add(
  "POST",
  TESS_RUNTIME_PROFILE_RESET_PATH,
  Effect.gen(function* () {
    const refused = yield* admitOperate;
    if (refused) return refused;
    const profiles = yield* TessProfileService.TessProfileService;
    return yield* profiles.reset.pipe(
      Effect.map((profile) => HttpServerResponse.jsonUnsafe({ profile }, { headers: NO_STORE })),
      Effect.catchTags({ TessProfileError: (error) => Effect.succeed(profileError(error)) }),
    );
  }),
);

const profileEventsRoute = HttpRouter.add(
  "GET",
  TESS_RUNTIME_PROFILE_EVENTS_PATH,
  Effect.gen(function* () {
    const refused = yield* admitRead;
    if (refused) return refused;
    const profiles = yield* TessProfileService.TessProfileService;
    return eventStreamResponse(profiles.events, encodeProfileEvent);
  }),
);

const liveError = (error: TessLiveAwarenessService.TessLiveAwarenessError) =>
  refusal(error.code === "activity_not_found" ? 404 : 500, error.code);

const liveStateRoute = HttpRouter.add(
  "GET",
  TESS_RUNTIME_LIVE_PATH,
  Effect.gen(function* () {
    const refused = yield* admitRead;
    if (refused) return refused;
    const live = yield* TessLiveAwarenessService.TessLiveAwarenessService;
    return yield* live.state.pipe(
      Effect.map((state) => HttpServerResponse.jsonUnsafe({ state }, { headers: NO_STORE })),
    );
  }),
);

const liveEnabledRoute = HttpRouter.add(
  "POST",
  TESS_RUNTIME_LIVE_ENABLED_PATH,
  Effect.gen(function* () {
    const refused = yield* admitOperate;
    if (refused) return refused;
    const body = yield* readBody(decodeLiveEnabled);
    if (body === undefined) return invalidBody("invalid_request");
    const live = yield* TessLiveAwarenessService.TessLiveAwarenessService;
    return yield* live
      .setEnabled(body.enabled)
      .pipe(Effect.map((state) => HttpServerResponse.jsonUnsafe({ state }, { headers: NO_STORE })));
  }),
);

const liveActionRoute = (method: "dismiss" | "restore", path: `/${string}`) =>
  HttpRouter.add(
    "POST",
    path,
    Effect.gen(function* () {
      const refused = yield* admitOperate;
      if (refused) return refused;
      const body = yield* readBody(decodeLiveAction);
      if (body === undefined) return invalidBody("invalid_request");
      const live = yield* TessLiveAwarenessService.TessLiveAwarenessService;
      return yield* (
        method === "dismiss" ? live.dismiss(body.activityId) : live.restore(body.activityId)
      ).pipe(
        Effect.map((result) => HttpServerResponse.jsonUnsafe(result, { headers: NO_STORE })),
        Effect.catchTags({
          TessLiveAwarenessError: (error) => Effect.succeed(liveError(error)),
        }),
      );
    }),
  );

const liveEventsRoute = HttpRouter.add(
  "GET",
  TESS_RUNTIME_LIVE_EVENTS_PATH,
  Effect.gen(function* () {
    const refused = yield* admitRead;
    if (refused) return refused;
    const live = yield* TessLiveAwarenessService.TessLiveAwarenessService;
    return eventStreamResponse(live.events, encodeLiveEvent);
  }),
);

const archiveRefusal = (error: TessSessionArchiveService.TessSessionArchiveError) =>
  refusal(error.code === "not_found" ? 404 : 503, error.code);

const sessionArchiveListRoute = HttpRouter.add(
  "GET",
  TESS_RUNTIME_SESSIONS_PATH,
  Effect.gen(function* () {
    const refused = yield* admitRead;
    if (refused) return refused;
    const archives = yield* TessSessionArchiveService.TessSessionArchiveService;
    return yield* archives.list.pipe(
      Effect.map((sessions) => HttpServerResponse.jsonUnsafe({ sessions }, { headers: NO_STORE })),
      Effect.catchTags({
        TessSessionArchiveError: (error) => Effect.succeed(archiveRefusal(error)),
      }),
    );
  }),
);

const sessionArchiveReadRoute = HttpRouter.add(
  "POST",
  TESS_RUNTIME_SESSION_READ_PATH,
  Effect.gen(function* () {
    const refused = yield* admitRead;
    if (refused) return refused;
    const body = yield* readBody(decodeArchiveSessionAction);
    if (body === undefined) return invalidBody("invalid_request");
    const archives = yield* TessSessionArchiveService.TessSessionArchiveService;
    return yield* archives.read(body.sessionId).pipe(
      Effect.map((session) => HttpServerResponse.jsonUnsafe({ session }, { headers: NO_STORE })),
      Effect.catchTags({
        TessSessionArchiveError: (error) => Effect.succeed(archiveRefusal(error)),
      }),
    );
  }),
);

// The owner alone can delete archived history; lifecycle compaction never calls this route.
const sessionArchiveDeleteRoute = HttpRouter.add(
  "POST",
  TESS_RUNTIME_SESSION_DELETE_PATH,
  Effect.gen(function* () {
    const refused = yield* admitOperate;
    if (refused) return refused;
    const body = yield* readBody(decodeArchiveSessionAction);
    if (body === undefined) return invalidBody("invalid_request");
    const archives = yield* TessSessionArchiveService.TessSessionArchiveService;
    return yield* archives.delete(body.sessionId).pipe(
      Effect.map((deleted) => HttpServerResponse.jsonUnsafe(deleted, { headers: NO_STORE })),
      Effect.catchTags({
        TessSessionArchiveError: (error) => Effect.succeed(archiveRefusal(error)),
      }),
    );
  }),
);

const sessionArchiveEventsRoute = HttpRouter.add(
  "GET",
  TESS_RUNTIME_SESSION_ARCHIVE_EVENTS_PATH,
  Effect.gen(function* () {
    const refused = yield* admitRead;
    if (refused) return refused;
    const archives = yield* TessSessionArchiveService.TessSessionArchiveService;
    return eventStreamResponse(archives.events, encodeArchiveEvent);
  }),
);

const sessionArchivePinRoute = HttpRouter.add(
  "POST",
  TESS_RUNTIME_SESSION_PIN_PATH,
  Effect.gen(function* () {
    const refused = yield* admitOperate;
    if (refused) return refused;
    const body = yield* readBody(decodeArchivePin);
    if (body === undefined) return invalidBody("invalid_request");
    const archives = yield* TessSessionArchiveService.TessSessionArchiveService;
    return yield* archives.setPinned(body).pipe(
      Effect.map((session) =>
        HttpServerResponse.jsonUnsafe({ updated: true, session }, { headers: NO_STORE }),
      ),
      Effect.catchTags({
        TessSessionArchiveError: (error) => Effect.succeed(archiveRefusal(error)),
      }),
    );
  }),
);

const sessionArchiveCompactRoute = HttpRouter.add(
  "POST",
  TESS_RUNTIME_SESSION_COMPACT_PATH,
  Effect.gen(function* () {
    const refused = yield* admitOperate;
    if (refused) return refused;
    const archives = yield* TessSessionArchiveService.TessSessionArchiveService;
    return yield* archives.compactExpired().pipe(
      Effect.map((result) => HttpServerResponse.jsonUnsafe(result, { headers: NO_STORE })),
      Effect.catchTags({
        TessSessionArchiveError: (error) => Effect.succeed(archiveRefusal(error)),
      }),
    );
  }),
);

const notificationError = (error: TessNotificationService.TessNotificationError) =>
  refusal(503, error.code);
const notificationsStateRoute = HttpRouter.add(
  "GET",
  TESS_RUNTIME_NOTIFICATIONS_PATH,
  Effect.gen(function* () {
    const refused = yield* admitRead;
    if (refused) return refused;
    const notifications = yield* TessNotificationService.TessNotificationService;
    return yield* notifications.state.pipe(
      Effect.map((state) => HttpServerResponse.jsonUnsafe({ state }, { headers: NO_STORE })),
      Effect.catchTags({
        TessNotificationError: (error) => Effect.succeed(notificationError(error)),
      }),
    );
  }),
);
const notificationsReadRoute = HttpRouter.add(
  "POST",
  TESS_RUNTIME_NOTIFICATIONS_PATH,
  Effect.gen(function* () {
    const refused = yield* admitOperate;
    if (refused) return refused;
    const notifications = yield* TessNotificationService.TessNotificationService;
    return yield* notifications.markRead.pipe(
      Effect.map((state) => HttpServerResponse.jsonUnsafe({ state }, { headers: NO_STORE })),
      Effect.catchTags({
        TessNotificationError: (error) => Effect.succeed(notificationError(error)),
      }),
    );
  }),
);
const notificationsClearRoute = HttpRouter.add(
  "POST",
  TESS_RUNTIME_NOTIFICATIONS_CLEAR_PATH,
  Effect.gen(function* () {
    const refused = yield* admitOperate;
    if (refused) return refused;
    const notifications = yield* TessNotificationService.TessNotificationService;
    return yield* notifications.clear.pipe(
      Effect.map((state) => HttpServerResponse.jsonUnsafe({ state }, { headers: NO_STORE })),
      Effect.catchTags({
        TessNotificationError: (error) => Effect.succeed(notificationError(error)),
      }),
    );
  }),
);
const notificationsMuteRoute = HttpRouter.add(
  "POST",
  TESS_RUNTIME_NOTIFICATIONS_MUTE_PATH,
  Effect.gen(function* () {
    const refused = yield* admitOperate;
    if (refused) return refused;
    const body = yield* readBody(decodeNotificationMute);
    if (body === undefined) return invalidBody("invalid_request");
    const notifications = yield* TessNotificationService.TessNotificationService;
    return yield* notifications.setMuted(body.muted).pipe(
      Effect.map((state) => HttpServerResponse.jsonUnsafe({ state }, { headers: NO_STORE })),
      Effect.catchTags({
        TessNotificationError: (error) => Effect.succeed(notificationError(error)),
      }),
    );
  }),
);
const notificationsParkRoute = HttpRouter.add(
  "POST",
  TESS_RUNTIME_NOTIFICATIONS_PARK_PATH,
  Effect.gen(function* () {
    const refused = yield* admitVoiceTurn;
    if (refused) return refused;
    const body = yield* readBody(decodeVoicePark);
    if (body === undefined) return invalidBody("invalid_request");
    const notifications = yield* TessNotificationService.TessNotificationService;
    return yield* notifications
      .enqueue({
        kind: "parked",
        summary: body.text,
        momentId: body.moment_id ?? null,
        reason: "Parked from the voice scene; delivered at a natural break.",
        dedupeKey: `parked:${body.moment_id ?? body.text}`,
      })
      .pipe(
        Effect.map((state) =>
          HttpServerResponse.jsonUnsafe({ parked: true, state }, { headers: NO_STORE }),
        ),
        Effect.catchTags({
          TessNotificationError: (error) => Effect.succeed(notificationError(error)),
        }),
      );
  }),
);
const notificationsEventsRoute = HttpRouter.add(
  "GET",
  TESS_RUNTIME_NOTIFICATIONS_EVENTS_PATH,
  Effect.gen(function* () {
    const refused = yield* admitRead;
    if (refused) return refused;
    const notifications = yield* TessNotificationService.TessNotificationService;
    return eventStreamResponse(notifications.events, encodeNotificationEvent);
  }),
);

const turnQueueStateRoute = HttpRouter.add(
  "GET",
  TESS_RUNTIME_TURN_QUEUE_PATH,
  Effect.gen(function* () {
    const refused = yield* admitRead;
    if (refused) return refused;
    const runtime = yield* TessRuntimeService.TessRuntimeService;
    const state = yield* runtime.turnQueueState;
    return HttpServerResponse.jsonUnsafe({ state }, { headers: NO_STORE });
  }),
);
const turnQueueActionRoute = HttpRouter.add(
  "POST",
  TESS_RUNTIME_TURN_QUEUE_ACTION_PATH,
  Effect.gen(function* () {
    const refused = yield* admitOperate;
    if (refused) return refused;
    const body = yield* readBody(decodeTurnQueueAction);
    if (body === undefined) return invalidBody("invalid_request");
    const runtime = yield* TessRuntimeService.TessRuntimeService;
    return yield* runtime.actOnTurnQueue(body).pipe(
      Effect.map((state) => HttpServerResponse.jsonUnsafe({ state }, { headers: NO_STORE })),
      Effect.catchTags({ TessRuntimeError: (error) => Effect.succeed(refusal(422, error.code)) }),
    );
  }),
);
const turnQueueEventsRoute = HttpRouter.add(
  "GET",
  TESS_RUNTIME_TURN_QUEUE_EVENTS_PATH,
  Effect.gen(function* () {
    const refused = yield* admitRead;
    if (refused) return refused;
    const runtime = yield* TessRuntimeService.TessRuntimeService;
    return eventStreamResponse(runtime.turnQueueEvents, encodeTurnQueueEvent);
  }),
);

const privacyError = (error: TessPrivacyService.TessPrivacyError) =>
  refusal(
    error.code === "not_found" ? 404 : error.code === "invalid_confirmation" ? 409 : 503,
    error.code,
  );
const quarantineCreateRoute = HttpRouter.add(
  "POST",
  TESS_RUNTIME_QUARANTINE_PATH,
  Effect.gen(function* () {
    const refused = yield* admitOperate;
    if (refused) return refused;
    const body = yield* readBody(decodeOverheardQuarantine);
    if (body === undefined) return invalidBody("invalid_request");
    const privacy = yield* TessPrivacyService.TessPrivacyService;
    return yield* privacy.quarantineOverheard(body).pipe(
      Effect.map((item) => HttpServerResponse.jsonUnsafe({ item }, { headers: NO_STORE })),
      Effect.catchTags({ TessPrivacyError: (error) => Effect.succeed(refusal(503, error.code)) }),
    );
  }),
);

const quarantineListRoute = HttpRouter.add(
  "GET",
  TESS_RUNTIME_QUARANTINE_PATH,
  Effect.gen(function* () {
    const refused = yield* admitRead;
    if (refused) return refused;
    const privacy = yield* TessPrivacyService.TessPrivacyService;
    return yield* privacy.listOverheard.pipe(
      Effect.map((items) => HttpServerResponse.jsonUnsafe({ items }, { headers: NO_STORE })),
      Effect.catchTags({ TessPrivacyError: (error) => Effect.succeed(privacyError(error)) }),
    );
  }),
);
const quarantineActionRoute = HttpRouter.add(
  "POST",
  TESS_RUNTIME_QUARANTINE_ACTION_PATH,
  Effect.gen(function* () {
    const refused = yield* admitOperate;
    if (refused) return refused;
    const body = yield* readBody(decodeOverheardAction);
    if (body === undefined) return invalidBody("invalid_request");
    const privacy = yield* TessPrivacyService.TessPrivacyService;
    return yield* privacy.actOnOverheard(body).pipe(
      Effect.map((item) => HttpServerResponse.jsonUnsafe({ item }, { headers: NO_STORE })),
      Effect.catchTags({ TessPrivacyError: (error) => Effect.succeed(privacyError(error)) }),
    );
  }),
);
const quarantineEventsRoute = HttpRouter.add(
  "GET",
  TESS_RUNTIME_QUARANTINE_EVENTS_PATH,
  Effect.gen(function* () {
    const refused = yield* admitRead;
    if (refused) return refused;
    const privacy = yield* TessPrivacyService.TessPrivacyService;
    return eventStreamResponse(privacy.overheardEvents, encodeOverheardEvent);
  }),
);
const eraseRoute = HttpRouter.add(
  "POST",
  TESS_RUNTIME_ERASE_PATH,
  Effect.gen(function* () {
    const refused = yield* admitOperate;
    if (refused) return refused;
    const body = yield* readBody(decodeErase);
    if (body === undefined) return invalidBody("invalid_request");
    const privacy = yield* TessPrivacyService.TessPrivacyService;
    return yield* privacy.erase(body).pipe(
      Effect.map((result) => HttpServerResponse.jsonUnsafe(result, { headers: NO_STORE })),
      Effect.catchTags({ TessPrivacyError: (error) => Effect.succeed(privacyError(error)) }),
    );
  }),
);
const tombstonesRoute = HttpRouter.add(
  "GET",
  TESS_RUNTIME_ERASE_TOMBSTONES_PATH,
  Effect.gen(function* () {
    const refused = yield* admitRead;
    if (refused) return refused;
    const privacy = yield* TessPrivacyService.TessPrivacyService;
    const tombstones = yield* privacy.listTombstones;
    return HttpServerResponse.jsonUnsafe({ tombstones }, { headers: NO_STORE });
  }),
);
const erasureEventsRoute = HttpRouter.add(
  "GET",
  TESS_RUNTIME_ERASE_EVENTS_PATH,
  Effect.gen(function* () {
    const refused = yield* admitRead;
    if (refused) return refused;
    const privacy = yield* TessPrivacyService.TessPrivacyService;
    return eventStreamResponse(privacy.erasureEvents, encodeErasureEvent);
  }),
);

const activityRefusal = (error: TessActivityAwarenessService.TessActivityAwarenessError) =>
  refusal(
    error.code === "invalid_request"
      ? 400
      : error.code === "secure_input"
        ? 422
        : error.code === "permission_missing" || error.code === "unsupported"
          ? 503
          : 500,
    error.code,
  );

const activityResponse = <A>(
  effect: Effect.Effect<A, TessActivityAwarenessService.TessActivityAwarenessError>,
  encode: (value: A) => unknown,
) =>
  effect.pipe(
    Effect.map((value) => HttpServerResponse.jsonUnsafe(encode(value), { headers: NO_STORE })),
    Effect.catchTags({
      TessActivityAwarenessError: (error) => Effect.succeed(activityRefusal(error)),
    }),
  );

const activityStatusRoute = HttpRouter.add(
  "GET",
  TESS_RUNTIME_ACTIVITY_PATH,
  Effect.gen(function* () {
    const refused = yield* admitRead;
    if (refused) return refused;
    const awareness = yield* TessActivityAwarenessService.TessActivityAwarenessService;
    return yield* activityResponse(awareness.status, (status) => ({ status }));
  }),
);

const activityListRoute = HttpRouter.add(
  "POST",
  TESS_RUNTIME_ACTIVITY_LIST_PATH,
  Effect.gen(function* () {
    const refused = yield* admitRead;
    if (refused) return refused;
    const body = yield* readBody(decodeActivityList);
    if (body === undefined) return invalidBody("invalid_request");
    const awareness = yield* TessActivityAwarenessService.TessActivityAwarenessService;
    return yield* activityResponse(awareness.list(body), (entries) => entries);
  }),
);

const activityPauseRoute = HttpRouter.add(
  "POST",
  TESS_RUNTIME_ACTIVITY_PAUSE_PATH,
  Effect.gen(function* () {
    const refused = yield* admitOperate;
    if (refused) return refused;
    const body = yield* readBody(decodeActivityPause);
    if (body === undefined) return invalidBody("invalid_request");
    const awareness = yield* TessActivityAwarenessService.TessActivityAwarenessService;
    return yield* activityResponse(awareness.pause(body.durationMs), (status) => ({ status }));
  }),
);

const activityResumeRoute = HttpRouter.add(
  "POST",
  TESS_RUNTIME_ACTIVITY_RESUME_PATH,
  Effect.gen(function* () {
    const refused = yield* admitOperate;
    if (refused) return refused;
    const awareness = yield* TessActivityAwarenessService.TessActivityAwarenessService;
    return yield* activityResponse(awareness.resume(), (status) => ({ status }));
  }),
);

const activityExcludeRoute = HttpRouter.add(
  "POST",
  TESS_RUNTIME_ACTIVITY_EXCLUDE_PATH,
  Effect.gen(function* () {
    const refused = yield* admitOperate;
    if (refused) return refused;
    const body = yield* readBody(decodeActivityAppRule);
    if (body === undefined) return invalidBody("invalid_request");
    const awareness = yield* TessActivityAwarenessService.TessActivityAwarenessService;
    return yield* activityResponse(awareness.exclude(body.app), (status) => ({ status }));
  }),
);

const activityIncludeRoute = HttpRouter.add(
  "POST",
  TESS_RUNTIME_ACTIVITY_INCLUDE_PATH,
  Effect.gen(function* () {
    const refused = yield* admitOperate;
    if (refused) return refused;
    const body = yield* readBody(decodeActivityAppRule);
    if (body === undefined) return invalidBody("invalid_request");
    const awareness = yield* TessActivityAwarenessService.TessActivityAwarenessService;
    return yield* activityResponse(awareness.include(body.app), (status) => ({ status }));
  }),
);

// Deleting activity is the privacy reverse action; lifecycle retention never depends on it.
const activityDeleteRoute = HttpRouter.add(
  "POST",
  TESS_RUNTIME_ACTIVITY_DELETE_PATH,
  Effect.gen(function* () {
    const refused = yield* admitOperate;
    if (refused) return refused;
    const body = yield* readBody(decodeActivityDelete);
    if (body === undefined) return invalidBody("invalid_request");
    const awareness = yield* TessActivityAwarenessService.TessActivityAwarenessService;
    return yield* activityResponse(awareness.deleteRange(body), (deleted) => deleted);
  }),
);

const activityDeepLookRoute = HttpRouter.add(
  "POST",
  TESS_RUNTIME_ACTIVITY_DEEP_LOOK_PATH,
  Effect.gen(function* () {
    const refused = yield* admitOperate;
    if (refused) return refused;
    const body = yield* readBody(decodeActivityDeepLook);
    if (body === undefined) return invalidBody("invalid_request");
    const awareness = yield* TessActivityAwarenessService.TessActivityAwarenessService;
    return yield* activityResponse(
      awareness.deepLook({ keep: body.keep ?? false, maxChars: body.maxChars ?? 4_000 }),
      (result) => result,
    );
  }),
);

const activityRollupRoute = HttpRouter.add(
  "POST",
  TESS_RUNTIME_ACTIVITY_ROLLUP_PATH,
  Effect.gen(function* () {
    const refused = yield* admitOperate;
    if (refused) return refused;
    const awareness = yield* TessActivityAwarenessService.TessActivityAwarenessService;
    return yield* activityResponse(awareness.rollupNow(), (result) => result);
  }),
);

const activityEventsRoute = HttpRouter.add(
  "GET",
  TESS_RUNTIME_ACTIVITY_EVENTS_PATH,
  Effect.gen(function* () {
    const refused = yield* admitRead;
    if (refused) return refused;
    const awareness = yield* TessActivityAwarenessService.TessActivityAwarenessService;
    return eventStreamResponse(awareness.events, encodeActivityEvent);
  }),
);

const contextPreviewRoute = HttpRouter.add(
  "POST",
  TESS_RUNTIME_CONTEXT_PREVIEW_PATH,
  Effect.gen(function* () {
    const refused = yield* admitRead;
    if (refused) return refused;
    const body = yield* readBody(decodeContextPreview);
    if (body === undefined) return invalidBody("invalid_request");
    const contexts = yield* TessContextService.TessContextService;
    const runtime = yield* TessRuntimeService.TessRuntimeService;
    const snapshot = yield* runtime.getConversation(body.sessionId);
    const status = yield* runtime.status.pipe(Effect.orElseSucceed(() => null));
    const providerInstanceId =
      status?.providerMode === "subscription-cli"
        ? status.subscription.providerInstanceId
        : (status?.providerMode ?? "preview");
    const assembled = yield* contexts.assemble({
      input: body.input,
      messages: snapshot.messages,
      providerInstanceId,
      model: status?.model || status?.subscription.model || "preview",
      ...(body.mode !== undefined ? { mode: body.mode } : {}),
    });
    return HttpServerResponse.jsonUnsafe(
      {
        text: assembled.text,
        retentionOk: assembled.retentionOk,
        memoryIds: assembled.memoryIds,
        projectIds: assembled.projectIds,
        threadIds: assembled.threadIds,
        assemblyMs: assembled.assemblyMs,
        sourceBytes: assembled.sourceBytes,
      },
      { headers: NO_STORE },
    );
  }),
);

const rsiErrorStatus = (error: TessRsiService.TessRsiServiceError) => {
  if (error.code === "proposal_not_found") return 404;
  if (
    error.code === "kill_switch_engaged" ||
    error.code === "already_running" ||
    error.code === "stale_proposal" ||
    error.code === "proposal_not_applied"
  )
    return 409;
  if (error.code === "mind_unavailable") return 503;
  return 500;
};

const rsiJson = <A>(effect: Effect.Effect<A, TessRsiService.TessRsiServiceError>) =>
  effect.pipe(
    Effect.map((value) => HttpServerResponse.jsonUnsafe(value, { headers: NO_STORE })),
    Effect.catchTags({
      TessRsiServiceError: (error) => Effect.succeed(refusal(rsiErrorStatus(error), error.code)),
    }),
  );

const rsiStatusRoute = HttpRouter.add(
  "GET",
  TESS_RSI_STATUS_PATH,
  Effect.gen(function* () {
    const refused = yield* admitOperate;
    if (refused) return refused;
    const service = yield* TessRsiService.TessRsiService;
    return yield* rsiJson(service.status());
  }),
);

const rsiCycleRoute = HttpRouter.add(
  "POST",
  TESS_RSI_CYCLE_PATH,
  Effect.gen(function* () {
    const refused = yield* admitOperate;
    if (refused) return refused;
    const body = yield* readBody(decodeRsiStartCycle);
    if (body === undefined) return invalidBody("invalid_request");
    const service = yield* TessRsiService.TessRsiService;
    return yield* rsiJson(service.startCycle(body));
  }),
);

const rsiApprovalPageRoute = HttpRouter.add(
  "GET",
  TESS_RSI_APPROVAL_PAGE_PATH,
  Effect.gen(function* () {
    const refused = yield* admitOperate;
    if (refused) return refused;
    const service = yield* TessRsiService.TessRsiService;
    return yield* rsiJson(service.approvalPage());
  }),
);

const rsiApprovalDecisionRoute = HttpRouter.add(
  "POST",
  TESS_RSI_APPROVAL_DECISION_PATH,
  Effect.gen(function* () {
    const refused = yield* admitOperate;
    if (refused) return refused;
    const body = yield* readBody(decodeRsiApprovalDecision);
    if (body === undefined) return invalidBody("invalid_request");
    const service = yield* TessRsiService.TessRsiService;
    return yield* rsiJson(service.decideApproval(body));
  }),
);

const rsiKillSwitchRoute = HttpRouter.add(
  "POST",
  TESS_RSI_KILL_SWITCH_PATH,
  Effect.gen(function* () {
    const refused = yield* admitOperate;
    if (refused) return refused;
    const body = yield* readBody(decodeRsiKillSwitch);
    if (body === undefined) return invalidBody("invalid_request");
    const service = yield* TessRsiService.TessRsiService;
    return yield* rsiJson(service.setKillSwitch(body));
  }),
);

const rsiRollbackRoute = HttpRouter.add(
  "POST",
  TESS_RSI_ROLLBACK_PATH,
  Effect.gen(function* () {
    const refused = yield* admitOperate;
    if (refused) return refused;
    const body = yield* readBody(decodeRsiRollback);
    if (body === undefined) return invalidBody("invalid_request");
    const service = yield* TessRsiService.TessRsiService;
    return yield* rsiJson(service.rollback(body));
  }),
);

const rsiCapabilitiesRoute = HttpRouter.add(
  "GET",
  TESS_RSI_CAPABILITIES_PATH,
  Effect.gen(function* () {
    const refused = yield* admitOperate;
    if (refused) return refused;
    const service = yield* TessRsiService.TessRsiService;
    const capabilities = yield* service.capabilities();
    return HttpServerResponse.jsonUnsafe({ capabilities }, { headers: NO_STORE });
  }),
);

const rsiEventsRoute = HttpRouter.add(
  "GET",
  TESS_RSI_EVENTS_PATH,
  Effect.gen(function* () {
    const refused = yield* admitOperate;
    if (refused) return refused;
    const service = yield* TessRsiService.TessRsiService;
    return eventStreamResponse(service.events, encodeRsiEvent);
  }),
);
const encodePeerJsonBody = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

/** JSON POST over a resolved peer link, with its status and decoded JSON body when it answers. */
const postPeerJsonDetailed = Effect.fn("TessHttp.postPeerJsonDetailed")(function* (
  client: HttpClient.HttpClient,
  resolved: { readonly url: string; readonly token: string },
  path: string,
  body: unknown,
  options?: { readonly timeoutMs?: number; readonly origin?: string; readonly receiver?: string },
) {
  const encodedBody = yield* encodePeerJsonBody(body).pipe(Effect.orElseSucceed(() => null));
  if (encodedBody === null) return null;
  const proof =
    options?.receiver === undefined
      ? Option.some({})
      : yield* signEntityPeerRequest(path, options.receiver, encodedBody).pipe(Effect.option);
  if (Option.isNone(proof)) return null;
  const response = yield* client
    .execute(
      HttpClientRequest.post(`${resolved.url.replace(/\/$/, "")}${path}`).pipe(
        HttpClientRequest.setHeaders({
          ...proof.value,
          accept: "application/json",
          authorization: `Bearer ${resolved.token}`,
          ...(options?.origin === undefined ? {} : { origin: options.origin }),
        }),
        HttpClientRequest.setBody(HttpBody.text(encodedBody, "application/json")),
      ),
    )
    .pipe(Effect.timeout(options?.timeoutMs ?? 15_000), Effect.option);
  if (Option.isNone(response)) return null;
  const json = yield* response.value.json.pipe(Effect.orElseSucceed(() => null));
  return { status: response.value.status, body: json } as const;
});

/**
 * Tess mutations are ownership-cluster operations, not machine-local settings. When this host is
 * a standby, forward exactly this operation to the active host over the peer link; the caller's
 * main app connection is not involved.
 */
const forwardEntityMutationIfInactive = Effect.fn("TessHttp.forwardEntityMutationIfInactive")(
  function* (
    entity: TessEntityServiceModule.TessEntityService["Service"],
    path: string,
    body: unknown,
    options?: { readonly origin?: string },
  ) {
    const status = yield* entity.getStatus;
    if (status.activeHostId === null || status.activeHostId === status.localHostId) return null;
    const active = status.hosts.find((host) => host.hostId === status.activeHostId);
    if (active?.environmentId == null) {
      return HttpServerResponse.jsonUnsafe(
        {
          code: "host_unreachable",
          message: "Tess is active on a host that has no linked-environment address.",
        },
        { status: 503, headers: NO_STORE },
      );
    }
    const links = yield* PeerLinks.PeerLinks;
    const resolved = yield* links.resolve(active.environmentId).pipe(Effect.option);
    if (Option.isNone(resolved)) {
      return HttpServerResponse.jsonUnsafe(
        {
          code: "host_unreachable",
          message: `Tess is active on ${active.label}, but this machine cannot reach that linked host.`,
        },
        { status: 503, headers: NO_STORE },
      );
    }
    const client = yield* HttpClient.HttpClient;
    const forwarded = yield* postPeerJsonDetailed(client, resolved.value, path, body, {
      timeoutMs: 120_000,
      receiver: active.environmentId,
      ...(options?.origin === undefined ? {} : { origin: options.origin }),
    });
    if (forwarded === null) {
      return HttpServerResponse.jsonUnsafe(
        {
          code: "host_unreachable",
          message: `Tess is active on ${active.label}, but the forwarded action did not answer.`,
        },
        { status: 503, headers: NO_STORE },
      );
    }
    return HttpServerResponse.jsonUnsafe(forwarded.body ?? {}, {
      status: forwarded.status,
      headers: NO_STORE,
    });
  },
);

const entityErrorResponse = (error: TessEntityServiceModule.TessEntityError) => {
  const status =
    error.code === "host_unknown"
      ? 404
      : error.code === "host_unreachable" || error.code === "transport_failed"
        ? 503
        : error.code === "invalid_state"
          ? 500
          : 409;
  return HttpServerResponse.jsonUnsafe(
    { code: error.code, message: error.message },
    { status, headers: NO_STORE },
  );
};
const entityProviderErrorResponse = (error: TessEntityServiceModule.TessEntityStateProviderError) =>
  HttpServerResponse.jsonUnsafe(
    { code: "invalid_state", message: error.message },
    { status: 500, headers: NO_STORE },
  );

const entityStatusRoute = (entity: TessEntityServiceModule.TessEntityService["Service"]) =>
  HttpRouter.add(
    "GET",
    TESS_ENTITY_STATUS_PATH,
    Effect.gen(function* () {
      const refused = yield* admitOperate;
      if (refused) return refused;
      return yield* entity.getStatus.pipe(
        Effect.map((status) => HttpServerResponse.jsonUnsafe(status, { headers: NO_STORE })),
        Effect.catchTags({
          TessEntityError: (error) => Effect.succeed(entityErrorResponse(error)),
        }),
      );
    }),
  );

const entityHostsRoute = (entity: TessEntityServiceModule.TessEntityService["Service"]) =>
  HttpRouter.add(
    "GET",
    TESS_ENTITY_HOSTS_PATH,
    Effect.gen(function* () {
      const refused = yield* admitOperate;
      if (refused) return refused;
      return yield* entity.listHosts.pipe(
        Effect.map((hosts) => HttpServerResponse.jsonUnsafe({ hosts }, { headers: NO_STORE })),
        Effect.catchTags({
          TessEntityError: (error) => Effect.succeed(entityErrorResponse(error)),
        }),
      );
    }),
  );

const entityMoveRoute = (
  entity: TessEntityServiceModule.TessEntityService["Service"],
  hostServices: EntityRouteHostServices,
) =>
  HttpRouter.add(
    "POST",
    TESS_ENTITY_MOVE_PATH,
    Effect.gen(function* () {
      const refused = yield* admitEntityOperation(entity);
      if (refused) return refused;
      const body = yield* readEntityBody(decodeEntityMove);
      if (body === undefined) return invalidBody("invalid_request");
      const forwarded = yield* forwardEntityMutationIfInactive(entity, TESS_ENTITY_MOVE_PATH, body);
      if (forwarded !== null) return forwarded;
      return yield* entity.moveNow(body).pipe(
        Effect.map((moved) => HttpServerResponse.jsonUnsafe(moved, { headers: NO_STORE })),
        Effect.catchTags({
          TessEntityError: (error) => Effect.succeed(entityErrorResponse(error)),
        }),
      );
    }).pipe(Effect.provide(hostServices)),
  );

const entityPinRoute = (
  entity: TessEntityServiceModule.TessEntityService["Service"],
  hostServices: EntityRouteHostServices,
) =>
  HttpRouter.add(
    "POST",
    TESS_ENTITY_PIN_PATH,
    Effect.gen(function* () {
      const refused = yield* admitEntityOperation(entity);
      if (refused) return refused;
      const body = yield* readEntityBody(decodeEntityPin);
      if (body === undefined) return invalidBody("invalid_request");
      const forwarded = yield* forwardEntityMutationIfInactive(entity, TESS_ENTITY_PIN_PATH, body);
      if (forwarded !== null) return forwarded;
      return yield* entity.setPin(body).pipe(
        Effect.map((pin) => HttpServerResponse.jsonUnsafe(pin, { headers: NO_STORE })),
        Effect.catchTags({
          TessEntityError: (error) => Effect.succeed(entityErrorResponse(error)),
        }),
      );
    }).pipe(Effect.provide(hostServices)),
  );

const entityOfflineMergeConflictExportRoute = (
  entity: TessEntityServiceModule.TessEntityService["Service"],
  hostServices: EntityRouteHostServices,
) =>
  HttpRouter.add(
    "GET",
    TESS_ENTITY_OFFLINE_MERGE_CONFLICT_EXPORT_PATH,
    Effect.gen(function* () {
      const refused = yield* admitOperate;
      if (refused) return refused;
      const request = yield* HttpServerRequest.HttpServerRequest;
      const id = queryParams(request.url).get("id");
      if (id === null || id.length === 0) return invalidBody("invalid_request");
      return yield* entity.exportOfflineMergeConflict(id).pipe(
        Effect.map((exported) =>
          exported === null
            ? HttpServerResponse.jsonUnsafe(
                { error: "not_found", message: "No offline merge conflict with that id." },
                { status: 404, headers: NO_STORE },
              )
            : HttpServerResponse.jsonUnsafe(exported, { headers: NO_STORE }),
        ),
        Effect.catchTags({
          TessEntityError: (error) => Effect.succeed(entityErrorResponse(error)),
        }),
      );
    }).pipe(Effect.provide(hostServices)),
  );

const entityPolicyRoute = (
  entity: TessEntityServiceModule.TessEntityService["Service"],
  hostServices: EntityRouteHostServices,
) =>
  HttpRouter.add(
    "POST",
    TESS_ENTITY_POLICY_PATH,
    Effect.gen(function* () {
      const refused = yield* admitEntityOperation(entity);
      if (refused) return refused;
      const body = yield* readBody(decodeEntityPolicy);
      if (body === undefined) return invalidBody("invalid_request");
      const forwarded = yield* forwardEntityMutationIfInactive(
        entity,
        TESS_ENTITY_POLICY_PATH,
        body,
      );
      if (forwarded !== null) return forwarded;
      return yield* entity.setPolicy(body).pipe(
        Effect.map((response) => HttpServerResponse.jsonUnsafe(response, { headers: NO_STORE })),
        Effect.catchTags({
          TessEntityError: (error) => Effect.succeed(entityErrorResponse(error)),
        }),
      );
    }).pipe(Effect.provide(hostServices)),
  );

const entityMembershipRoute = (
  entity: TessEntityServiceModule.TessEntityService["Service"],
  hostServices: EntityRouteHostServices,
) =>
  HttpRouter.add(
    "POST",
    TESS_ENTITY_MEMBERSHIP_PATH,
    Effect.gen(function* () {
      const refused = yield* admitEntityOperation(entity);
      if (refused) return refused;
      const body = yield* readBody(decodeEntityMembership);
      if (body === undefined) return invalidBody("invalid_request");
      const forwarded = yield* forwardEntityMutationIfInactive(
        entity,
        TESS_ENTITY_MEMBERSHIP_PATH,
        body,
      );
      if (forwarded !== null) return forwarded;
      return yield* entity.setMembership(body).pipe(
        Effect.map((response) => HttpServerResponse.jsonUnsafe(response, { headers: NO_STORE })),
        Effect.catchTags({
          TessEntityError: (error) => Effect.succeed(entityErrorResponse(error)),
        }),
      );
    }).pipe(Effect.provide(hostServices)),
  );

const isTessEntityError = Schema.is(TessEntityServiceModule.TessEntityError);
const isTessEntityTransportError = Schema.is(TessEntityTransportModule.TessEntityTransportError);

const entityHostApprovalRoute = (
  entity: TessEntityServiceModule.TessEntityService["Service"],
  hostServices: EntityRouteHostServices,
  approved: boolean,
  path: typeof TESS_ENTITY_HOST_APPROVE_PATH | typeof TESS_ENTITY_HOST_UNAPPROVE_PATH,
) =>
  HttpRouter.add(
    "POST",
    path,
    Effect.gen(function* () {
      const refused = yield* admitSettingsChange;
      if (refused) return refused;
      const body = yield* readEntityBody(decodeEntityHostApproval);
      if (body === undefined) return invalidBody("invalid_request");
      const machineSetup = yield* TessMachineSetupServiceModule.TessMachineSetupService;
      const transport = yield* TessEntityTransportModule.TessEntityTransport;
      const githubApp = yield* GitHubAppBroker.GitHubAppBroker;
      const status = yield* entity.getStatus;
      const target = status.hosts.find((host) => host.hostId === body.hostId);
      if (target === undefined) {
        return refusal(404, `Unknown Tess host: ${body.hostId}`);
      }
      const setupEffect: Effect.Effect<
        TessEntityMachineSetup,
        | TessEntityServiceModule.TessEntityError
        | TessEntityTransportModule.TessEntityTransportError
        | TessMachineSetupServiceModule.TessMachineSetupError
      > =
        target.hostId === status.localHostId
          ? approved
            ? machineSetup.run({ targetVersion: packageJson.version, approved: true })
            : machineSetup.unapprove
          : transport
              .machineSetup(target, { targetVersion: packageJson.version, approved })
              .pipe(Effect.map((response) => response.setup));
      return yield* setupEffect.pipe(
        Effect.flatMap((setup) => {
          const host = { ...target, machineSetup: setup };
          const environmentId = host.environmentId;
          return entity.registerHost(host).pipe(
            Effect.tap(() =>
              environmentId === null
                ? Effect.void
                : (approved
                    ? githubApp.allow(environmentId)
                    : githubApp.revoke(environmentId)
                  ).pipe(
                    Effect.catch(() =>
                      Effect.logWarning("The GitHub App grant for this machine was not updated."),
                    ),
                  ),
            ),
            Effect.as({ host }),
          );
        }),
        Effect.map((response) => HttpServerResponse.jsonUnsafe(response, { headers: NO_STORE })),
        Effect.catch((error) => {
          if (isTessEntityError(error)) {
            return Effect.succeed(entityErrorResponse(error));
          }
          const transportError = isTessEntityTransportError(error);
          return Effect.succeed(
            HttpServerResponse.jsonUnsafe(
              {
                code: transportError ? "transport_failed" : "host_not_ready",
                message: error instanceof Error ? error.message : String(error),
              },
              { status: transportError ? 503 : 409, headers: NO_STORE },
            ),
          );
        }),
      );
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logError(`Tess machine approval route defect: ${Cause.pretty(cause)}`).pipe(
          Effect.as(
            HttpServerResponse.jsonUnsafe(
              { error: "machine_setup_failed" },
              { status: 500, headers: NO_STORE },
            ),
          ),
        ),
      ),
      Effect.provide(hostServices),
    ),
  );

interface TailscaleTessProbe {
  readonly descriptor: ExecutionEnvironmentDescriptor;
  readonly baseUrl: string;
}

const decodeEnvironmentDescriptor = Schema.decodeUnknownEffect(ExecutionEnvironmentDescriptor);

export const tailscaleTessProbeBaseUrls = (
  node: {
    readonly tailscaleName: string;
  },
  probePortsRaw: string | undefined = process.env.TESS_ENTITY_TAILSCALE_PROBE_PORTS ??
    process.env.T3_TESS_TAILSCALE_PROBE_PORTS,
): ReadonlyArray<string> => {
  const name = node.tailscaleName.trim().replace(/\.$/u, "").toLowerCase();
  if (!name.includes(".")) return [];
  const configured = probePortsRaw?.trim();
  if (configured) {
    const urls: string[] = [];
    const seen = new Set<number>();
    for (const part of configured.split(",")) {
      const port = Number(part.trim());
      if (!Number.isInteger(port) || port < 1 || port > 65535 || seen.has(port)) continue;
      seen.add(port);
      urls.push(port === 443 ? `https://${name}` : `http://${name}:${port}`);
    }
    if (urls.length > 0) return urls;
  }
  // Tailscale Serve terminates TLS at the node name. The plain-http candidates never leave
  // WireGuard, and using the MagicDNS hostname (rather than a raw 100.x address) is also what
  // PeerLinks accepts as an encrypted tailnet route.
  return [`https://${name}`, `http://${name}:3773`, `http://${name}:13773`];
};

const probeTailscaleTess = Effect.fn("TessHttp.probeTailscaleTess")(function* (
  node: TailscalePeerNode,
  options?: { readonly expectedEnvironmentId?: string | null },
) {
  const client = yield* HttpClient.HttpClient;
  for (const baseUrl of tailscaleTessProbeBaseUrls(node)) {
    const response = yield* client
      .execute(HttpClientRequest.get(`${baseUrl}/.well-known/t3/environment`))
      .pipe(
        Effect.timeout(1_500),
        Effect.orElseSucceed(() => null),
      );
    if (response === null || response.status !== 200) continue;
    const body = yield* response.json.pipe(Effect.orElseSucceed(() => null));
    if (body === null) continue;
    const descriptor = yield* decodeEnvironmentDescriptor(body).pipe(
      Effect.orElseSucceed(() => null),
    );
    if (descriptor === null) continue;
    if (
      options?.expectedEnvironmentId !== undefined &&
      options.expectedEnvironmentId !== null &&
      descriptor.environmentId !== options.expectedEnvironmentId
    ) {
      continue;
    }
    return { descriptor, baseUrl };
  }
  return null;
});

const tailnetHost = (input: {
  readonly node: TailscalePeerNode;
  readonly probe: TailscaleTessProbe;
}) => {
  const { node, probe } = input;
  return {
    hostId: probe.descriptor.environmentId,
    environmentId: probe.descriptor.environmentId,
    kind:
      node.platform === "macos"
        ? ("mac" as const)
        : node.platform === "unknown" || node.platform === "phone_or_tablet"
          ? ("other" as const)
          : node.platform,
    label: probe.descriptor.label,
    urls: [probe.baseUrl],
    capabilities: {
      microphone: node.platform === "macos" || node.platform === "windows",
      camera: node.platform === "macos" || node.platform === "windows",
      screen: node.platform !== "server" && node.platform !== "box",
      touchId: node.platform === "macos",
      localModels: false,
      foregroundComputerControl: node.platform !== "server" && node.platform !== "box",
      backgroundWorkspace: true,
      visibleBrowser: node.platform !== "server" && node.platform !== "box",
      headlessBrowser: true,
      workers: true,
    },
    tailscaleNodeId: node.nodeId,
    platform: node.platform,
    installState: "paired" as const,
    voter: true,
    reachable: node.online,
    stateVersion: 0,
    lastSeenAt: null,
  };
};

const enrollTailscaleNode = Effect.fn("TessHttp.enrollTailscaleNode")(function* (
  entity: TessEntityServiceModule.TessEntityService["Service"],
  node: TailscalePeerNode,
  existingProbe?: TailscaleTessProbe,
) {
  const probe = existingProbe ?? (yield* probeTailscaleTess(node));
  if (probe === null) return { host: null, membership: null, probe: null } as const;
  const host = tailnetHost({ node, probe });
  yield* entity.registerHost(host);
  const hosts = yield* entity.listHosts;
  const voters = [
    ...new Set(
      hosts
        .filter(
          (entry) =>
            entry.voter !== false &&
            entry.installState !== "not_installed" &&
            entry.installState !== "install_offered" &&
            entry.installState !== "excluded",
        )
        .map((entry) => entry.hostId),
    ),
  ];
  const membership = yield* entity.setMembership({
    voters,
    reason: `Paired ${host.label} into the Tess ownership group.`,
  });
  yield* entity.heartbeatNow.pipe(Effect.ignore);
  return { host, membership, probe } as const;
});

/** Services entity route handlers resolve once at layer build, not per request. */
type EntityRouteHostServices = Context.Context<
  | ServerConfig.ServerConfig
  | FileSystem.FileSystem
  | Path.Path
  | HttpClient.HttpClient
  | ChildProcessSpawner.ChildProcessSpawner
  | IdentityVerification.IdentityVerificationService
  | ServerEnvironment.ServerEnvironment
  | PeerLinks.PeerLinks
  | TessEntityAuthServiceModule.TessEntityAuthService
  | TessEntityTransportModule.TessEntityTransport
  | TessMachineSetupServiceModule.TessMachineSetupService
>;

const entityTailscaleStatusRoute = (
  entity: TessEntityServiceModule.TessEntityService["Service"],
  hostServices: EntityRouteHostServices,
) =>
  HttpRouter.add(
    "GET",
    TESS_ENTITY_TAILSCALE_PATH,
    Effect.gen(function* () {
      const refused = yield* admitOperate;
      if (refused) return refused;
      const hosts = yield* entity.listHosts.pipe(Effect.orElseSucceed(() => []));
      return yield* readTailscalePeers.pipe(
        Effect.map((nodes) =>
          HttpServerResponse.jsonUnsafe(
            { available: true, error: null, nodes, hosts },
            { headers: NO_STORE },
          ),
        ),
        Effect.orElseSucceed(() =>
          HttpServerResponse.jsonUnsafe(
            { available: false, nodes: [], hosts, error: "tailscale_status_unavailable" },
            { headers: NO_STORE },
          ),
        ),
      );
    }).pipe(Effect.provide(hostServices)),
  );

const entityTailscaleConnectRoute = (
  entity: TessEntityServiceModule.TessEntityService["Service"],
  hostServices: EntityRouteHostServices,
) =>
  HttpRouter.add(
    "POST",
    TESS_ENTITY_TAILSCALE_CONNECT_PATH,
    Effect.gen(function* () {
      const refused = yield* admitOperate;
      if (refused) return refused;
      const nodes = yield* readTailscalePeers.pipe(Effect.orElseSucceed(() => null));
      if (nodes === null) {
        const hosts = yield* entity.listHosts.pipe(Effect.orElseSucceed(() => []));
        return HttpServerResponse.jsonUnsafe(
          { available: false, nodes: [], hosts, error: "tailscale_status_unavailable" },
          { headers: NO_STORE },
        );
      }
      // Clicking Connect is the explicit owner consent. Machines already running Tess join;
      // machines without a answering Tess endpoint are only listed, never silently installed.
      yield* Effect.forEach(
        nodes.filter((node) => node.online),
        (node) => enrollTailscaleNode(entity, node).pipe(Effect.ignore),
        { concurrency: 2, discard: true },
      );
      const hosts = yield* entity.listHosts.pipe(Effect.orElseSucceed(() => []));
      return HttpServerResponse.jsonUnsafe(
        { available: true, error: null, nodes, hosts },
        { headers: NO_STORE },
      );
    }).pipe(Effect.provide(hostServices)),
  );

/**
 * Durable pairing/enrollment audit trail: one JSON object per line, appended on both
 * machines so either side can show who paired, when, and which device keys were exchanged.
 */
const encodeAuditEntry = Schema.encodeEffect(Schema.fromJsonString(TessEntityAuditEntry));

const appendEntityAudit = Effect.fn("TessHttp.appendEntityAudit")(function* (entry: {
  readonly event: string;
  readonly hostId?: string | null;
  readonly environmentId?: string | null;
  readonly detail: string;
}) {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const auditPath = path.join(config.stateDir, "tess", "entity", "audit.jsonl");
  const record: TessEntityAuditEntry = {
    at: DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis)),
    event: entry.event.slice(0, 80),
    hostId: entry.hostId ?? null,
    environmentId: entry.environmentId ?? null,
    detail: entry.detail.slice(0, 500),
  };
  const line = yield* encodeAuditEntry(record);
  yield* fs.makeDirectory(path.dirname(auditPath), { recursive: true });
  yield* fs.writeFileString(auditPath, `${line}\n`, {
    flag: "a",
    mode: 0o600,
  });
});

const decodeAuditEntry = Schema.decodeUnknownOption(Schema.fromJsonString(TessEntityAuditEntry));

const readEntityAudit = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const auditPath = path.join(config.stateDir, "tess", "entity", "audit.jsonl");
  const text = yield* fs.readFileString(auditPath).pipe(Effect.orElseSucceed(() => ""));
  const entries: Array<TessEntityAuditEntry> = [];
  for (const line of text.split("\n")) {
    const entry = decodeAuditEntry(line);
    if (Option.isSome(entry)) entries.push(entry.value);
  }
  return entries.slice(-500);
});

/** Where to send a tailnet machine that has no Tess answering. */
const installHint = (node: { readonly hostName: string; readonly platform: string }) => ({
  message: `Tess is not answering on ${node.hostName}. Install and start Tess there, then pair again.`,
  downloadUrl: "https://github.com/Flame119052/tess/releases",
  platform: node.platform,
});

/** JSON POST over a resolved peer link; null on any transport or status failure. */
const postPeerJson = Effect.fn("TessHttp.postPeerJson")(function* (
  client: HttpClient.HttpClient,
  resolved: { readonly url: string; readonly token: string },
  path: string,
  body: unknown,
) {
  const response = yield* postPeerJsonDetailed(client, resolved, path, body);
  return response !== null && response.status === 200 ? response.body : null;
});

/** Addresses the peer can use to link back here, safest first. */
const localReversePairingUrls = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const endpoints = yield* (yield* DirectEndpoints.DirectEndpoints)
    .resolveAvailable()
    .pipe(Effect.orElseSucceed((): ReadonlyArray<{ readonly httpBaseUrl: string }> => []));
  const tailscale = yield* readTailscaleStatus.pipe(Effect.orElseSucceed(() => null));
  const direct = endpoints.flatMap((endpoint) => {
    try {
      const url = new URL(endpoint.httpBaseUrl);
      return url.protocol === "https:" || isTailnetHost(url.hostname) ? [url.origin] : [];
    } catch {
      return [];
    }
  });
  const magicDns = tailscale?.magicDnsName ?? null;
  return [
    ...new Set([
      ...direct,
      ...(magicDns === null ? [] : [`http://${magicDns}:${config.port}`]),
      // Loopback is last: useful for two isolated servers on one machine, and safely ignored
      // by a remote peer because it answers as the wrong environment there.
      `http://127.0.0.1:${config.port}`,
    ]),
  ];
});

const decodePeerDeviceIdentity = Schema.decodeUnknownOption(TessEntityPeerDeviceIdentityResponse);
const enrollDeviceFromPairedLink = Effect.fn("TessHttp.enrollDeviceFromPairedLink")(function* (
  client: HttpClient.HttpClient,
  peer: PeerLinks.ResolvedPeerLink,
  allowKeyReplacement = false,
) {
  const raw = yield* postPeerJson(client, peer, TESS_ENTITY_PEER_DEVICE_IDENTITY_PATH, {});
  const identity = decodePeerDeviceIdentity(raw);
  if (Option.isNone(identity) || identity.value.environmentId !== peer.link.environmentId)
    return false;
  const { device, environmentId, label, operations } = identity.value;
  const verification = yield* IdentityVerification.IdentityVerificationService;
  const enrolled = yield* verification
    .enrollDevice(
      {
        deviceId: device.deviceId,
        publicKey: device.publicKey,
        keyStorage: device.keyStorage,
        environmentId,
        label,
        source: "pairing",
        operations,
      },
      { allowKeyReplacement },
    )
    .pipe(Effect.option);
  if (Option.isNone(enrolled)) return false;
  yield* appendEntityAudit({
    event: "device_key_enrolled",
    hostId: environmentId,
    environmentId,
    detail: `Enrolled ${label}'s device key (${device.keyStorage}).`,
  }).pipe(Effect.ignore);
  return true;
});

const entityTailscalePairRoute = (
  entity: TessEntityServiceModule.TessEntityService["Service"],
  hostServices: EntityRouteHostServices,
) =>
  HttpRouter.add(
    "POST",
    TESS_ENTITY_TAILSCALE_PAIR_PATH,
    Effect.gen(function* () {
      const refused = yield* admitOperate;
      if (refused) return refused;
      const body = yield* readBody(decodeEntityTailscalePair);
      if (body === undefined || !body.consent) return invalidBody("explicit_consent_required");
      const nodes = yield* readTailscalePeers.pipe(Effect.orElseSucceed(() => []));
      const node = nodes.find((entry) => entry.nodeId === body.nodeId);
      if (node === undefined) return refusal(404, "tailscale_node_not_found");
      return yield* Effect.gen(function* () {
        const probe = yield* probeTailscaleTess(node);
        if (probe === null) {
          return HttpServerResponse.jsonUnsafe(
            { error: "tess_not_running", install: installHint(node) },
            { status: 409, headers: NO_STORE },
          );
        }

        yield* appendEntityAudit({
          event: "pairing_requested",
          hostId: probe.descriptor.environmentId,
          environmentId: probe.descriptor.environmentId,
          detail: `Owner asked to pair with ${node.hostName} (${probe.descriptor.label}).`,
        }).pipe(Effect.ignore);

        // Explicit confirmation on both machines: the owner mints a pairing code on the
        // target and types it here, so link creation itself is the two-sided approval.
        const links = yield* PeerLinks.PeerLinks;
        if (!(yield* links.enabled.pipe(Effect.orElseSucceed(() => false)))) {
          const message = PeerLinks.LINKED_ENVIRONMENTS_OFF;
          yield* appendEntityAudit({
            event: "pairing_rejected",
            hostId: probe.descriptor.environmentId,
            environmentId: probe.descriptor.environmentId,
            detail: message,
          }).pipe(Effect.ignore);
          return HttpServerResponse.jsonUnsafe(
            { error: "linked_environments_disabled", reason: "disabled", message },
            { status: 409, headers: NO_STORE },
          );
        }
        const stored = yield* links
          .get(probe.descriptor.environmentId)
          .pipe(Effect.option, Effect.map(Option.flatten));
        let link = Option.isSome(stored) ? stored.value : null;
        let createdForwardLink = false;
        const localPairing = body.pairingCode !== undefined;
        if (link === null || link.access !== "full-access" || localPairing) {
          if (body.pairingCode === undefined) {
            return HttpServerResponse.jsonUnsafe(
              {
                error: "pairing_code_required",
                message: `Show a full-access pairing code on ${node.hostName}, copy it, and enter it here. Pairing once links both machines.`,
              },
              { status: 409, headers: NO_STORE },
            );
          }
          const linked = yield* Effect.result(
            links.link({
              url: probe.baseUrl,
              pairingCode: body.pairingCode,
              access: "full-access",
              expectedEnvironmentId: probe.descriptor.environmentId,
            }),
          );
          if (Result.isFailure(linked)) {
            const cause = linked.failure;
            yield* appendEntityAudit({
              event: "pairing_rejected",
              hostId: probe.descriptor.environmentId,
              environmentId: probe.descriptor.environmentId,
              detail: `${cause.reason}: ${cause.message}`,
            }).pipe(Effect.ignore);
            return HttpServerResponse.jsonUnsafe(
              { error: "pairing_rejected", reason: cause.reason, message: cause.message },
              { status: cause.reason === "disabled" ? 409 : 502, headers: NO_STORE },
            );
          }
          createdForwardLink = link === null;
          link = linked.success;
          yield* appendEntityAudit({
            event: "peer_link_created",
            hostId: link.environmentId,
            environmentId: link.environmentId,
            detail: `Linked ${link.label} (${link.urls[0] ?? probe.baseUrl}) as ${link.access}.`,
          }).pipe(Effect.ignore);
        }

        const resolved = yield* links.resolve(probe.descriptor.environmentId).pipe(Effect.option);
        if (Option.isNone(resolved)) {
          if (createdForwardLink) {
            yield* links
              .unlink(probe.descriptor.environmentId, { recordRemoval: false })
              .pipe(Effect.ignore);
          }
          return HttpServerResponse.jsonUnsafe(
            {
              error: "pairing_reverse_failed",
              reason: "unreachable",
              message: `Linked to ${node.hostName}, but could not use that link to pair it back here.`,
            },
            { status: 502, headers: NO_STORE },
          );
        }
        const client = yield* HttpClient.HttpClient;
        const rollbackForwardLink = createdForwardLink
          ? links
              .unlink(probe.descriptor.environmentId, { recordRemoval: false })
              .pipe(Effect.ignore)
          : Effect.void;
        const reverseUrls = yield* localReversePairingUrls.pipe(Effect.orElseSucceed(() => []));
        const auth = yield* EnvironmentAuth.EnvironmentAuth;
        const reverseCredential = yield* auth
          .issuePairingCredential({
            access: "full-access",
            purpose: "peer-link",
            label: `Tess machine pairing · ${node.hostName}`,
          })
          .pipe(Effect.option);
        const localStatus = yield* entity.getStatus;
        const localHost = localStatus.hosts.find((host) => host.hostId === localStatus.localHostId);
        if (
          reverseUrls.length === 0 ||
          Option.isNone(reverseCredential) ||
          localHost === undefined
        ) {
          yield* rollbackForwardLink;
          return HttpServerResponse.jsonUnsafe(
            {
              error: "pairing_reverse_failed",
              reason: "no_reverse_route",
              message:
                "This machine could not offer a reachable address and one-time pairing code for the reverse link.",
            },
            { status: 502, headers: NO_STORE },
          );
        }
        const reverseResponse = yield* postPeerJsonDetailed(
          client,
          resolved.value,
          TESS_ENTITY_PEER_COMPLETE_PAIRING_PATH,
          {
            url: reverseUrls[0]!,
            alternateUrls: reverseUrls.slice(1),
            pairingCode: reverseCredential.value.credential,
            access: "full-access",
            expectedEnvironmentId: localHost.environmentId ?? localStatus.localHostId,
            expectedLabel: localHost.label,
            host: localHost,
          },
        );
        const reverseDecoded = decodeEntityPeerCompletePairingResponse(
          reverseResponse?.status === 200 ? reverseResponse.body : null,
        );
        if (Option.isNone(reverseDecoded)) {
          const failureBody =
            reverseResponse?.body !== null && typeof reverseResponse?.body === "object"
              ? (reverseResponse.body as { message?: unknown; reason?: unknown })
              : null;
          const message =
            typeof failureBody?.message === "string"
              ? failureBody.message
              : `The peer did not create its reverse link (status ${reverseResponse?.status ?? "unreachable"}).`;
          yield* appendEntityAudit({
            event: "reverse_pairing_rejected",
            hostId: probe.descriptor.environmentId,
            environmentId: probe.descriptor.environmentId,
            detail: message,
          }).pipe(Effect.ignore);
          yield* rollbackForwardLink;
          return HttpServerResponse.jsonUnsafe(
            {
              error: "pairing_reverse_failed",
              ...(typeof failureBody?.reason === "string" ? { reason: failureBody.reason } : {}),
              message,
            },
            { status: 502, headers: NO_STORE },
          );
        }
        const reverseLink = reverseDecoded.value.link;
        yield* appendEntityAudit({
          event: "reverse_peer_link_created",
          hostId: probe.descriptor.environmentId,
          environmentId: probe.descriptor.environmentId,
          detail: `${link.label} linked back to ${localHost.label} as ${reverseLink.access}.`,
        }).pipe(Effect.ignore);

        const deviceKeysExchanged = yield* enrollDeviceFromPairedLink(
          client,
          resolved.value,
          localPairing,
        );
        const peerEnrolled = reverseDecoded.value.deviceKeyEnrolled === true;

        const enrolled = yield* enrollTailscaleNode(entity, node, probe);
        if (enrolled.host === null) {
          return HttpServerResponse.jsonUnsafe(
            { error: "tess_not_running", install: installHint(node) },
            { status: 409, headers: NO_STORE },
          );
        }
        yield* appendEntityAudit({
          event: "pairing_completed",
          hostId: enrolled.host.hostId,
          environmentId: probe.descriptor.environmentId,
          detail: `${enrolled.host.label} joined the ownership group; device keys exchanged: ${deviceKeysExchanged}, peer enrolled us: ${peerEnrolled}.`,
        }).pipe(Effect.ignore);
        return HttpServerResponse.jsonUnsafe(
          {
            host: enrolled.host,
            membership: enrolled.membership,
            link,
            reverseLink,
            deviceKeysExchanged,
            peerEnrolled,
          },
          { headers: NO_STORE },
        );
      }).pipe(
        Effect.catchTags({
          TessEntityError: (error) => Effect.succeed(entityErrorResponse(error)),
        }),
      );
    }).pipe(Effect.provide(hostServices)),
  );

/** Offload endpoints enforce the target machine owner's approval locally, not just the caller's copy of it. */
const admitApprovedOffloadTarget = Effect.gen(function* () {
  const machineSetup = yield* TessMachineSetupServiceModule.TessMachineSetupService;
  const setup = yield* machineSetup.status.pipe(Effect.option);
  if (Option.isNone(setup) || setup.value.approved !== true) {
    return refusal(403, "machine_not_approved_for_offload");
  }
  return null;
});

/**
 * Inference-only execution for Tess's mind. The peer receives the prompt and tool schema, never
 * Tess's database or tool execution authority; tool results still come back to her active host.
 */
const entityPeerModelStreamRoute = (
  entity: TessEntityServiceModule.TessEntityService["Service"],
  hostServices: EntityRouteHostServices,
) =>
  HttpRouter.add(
    "POST",
    TESS_ENTITY_PEER_MODEL_STREAM_PATH,
    Effect.gen(function* () {
      const refused = yield* admitPeerFullAccess;
      if (refused) return refused;
      const notApproved = yield* admitApprovedOffloadTarget;
      if (notApproved) return notApproved;
      const signed = yield* readSignedEntityBody(
        entity,
        hostServices,
        TESS_ENTITY_PEER_MODEL_STREAM_PATH,
        Schema.decodeEffect(Schema.fromJsonString(TessPeerModelStreamRequest)),
      );
      if (!signed || !signed.status.membership?.voters.includes(signed.sender))
        return refusal(403, "peer_member_required");
      const { body } = signed;
      const settingsServiceOption = yield* Effect.serviceOption(
        ServerSettings.ServerSettingsService,
      );
      if (Option.isNone(settingsServiceOption)) {
        return refusal(409, "model_offload_unavailable");
      }
      const settings = yield* settingsServiceOption.value.getSettings.pipe(Effect.option);
      if (Option.isNone(settings)) return refusal(500, "settings_unavailable");
      const config = resolveTessEnvironmentSettings(settings.value).tessRuntime;
      if (config.providerMode === "subscription-cli") {
        return refusal(
          409,
          "subscription_runtime_not_offloadable",
          "Subscription CLI chat runs on Tess's active machine. Configure an API model on this machine to receive offloaded chat.",
        );
      }
      if (!config.baseUrl.trim()) return refusal(409, "model_runtime_not_configured");
      if (
        ![config.model.trim(), config.fastModel.trim()].some(
          (model) => model && model === body.model,
        )
      ) {
        return refusal(403, "model_not_configured_on_target");
      }
      const resolverOption = yield* Effect.serviceOption(SecretResolver.SecretResolver);
      if (config.apiKey && Option.isNone(resolverOption)) {
        return refusal(409, "model_runtime_secret_unavailable");
      }
      const apiKey =
        config.apiKey && Option.isSome(resolverOption)
          ? yield* requireSettingsSecret(resolverOption.value, config.apiKey)
          : "";
      const modelsOption = yield* Effect.serviceOption(TessModelClient.TessModelClient);
      if (Option.isNone(modelsOption)) return refusal(409, "model_offload_unavailable");
      const models = modelsOption.value;
      return eventStreamResponse(
        models
          .streamChat({
            providerMode: config.providerMode,
            baseUrl: config.baseUrl,
            apiKey,
            model: body.model,
            systemPrompt: body.systemPrompt,
            messages: body.messages,
            tools: body.tools,
            ...(body.maxTokens !== undefined ? { maxTokens: body.maxTokens } : {}),
            disableOffload: true,
          })
          .pipe(
            Stream.map((chunk) => chunk as TessPeerModelStreamEvent),
            Stream.catchTag("TessModelClientError", (error) =>
              Stream.make({
                type: "error" as const,
                detail: error.detail,
              }),
            ),
          ),
        encodePeerModelStreamEvent,
      );
    }).pipe(
      Effect.catch((error) =>
        Effect.succeed(
          refusal(
            500,
            "model_execution_failed",
            error instanceof Error ? error.message : String(error),
          ),
        ),
      ),
      Effect.provide(hostServices),
    ),
  );

/** Speech-tier execution on an approved peer. The endpoint is forced local so offload cannot loop. */
const entityPeerTtsSynthesizeRoute = (
  entity: TessEntityServiceModule.TessEntityService["Service"],
  hostServices: EntityRouteHostServices,
) =>
  HttpRouter.add(
    "POST",
    TESS_ENTITY_PEER_TTS_SYNTHESIZE_PATH,
    Effect.gen(function* () {
      const refused = yield* admitPeerFullAccess;
      if (refused) return refused;
      const notApproved = yield* admitApprovedOffloadTarget;
      if (notApproved) return notApproved;
      const signed = yield* readSignedEntityBody(
        entity,
        hostServices,
        TESS_ENTITY_PEER_TTS_SYNTHESIZE_PATH,
        Schema.decodeEffect(Schema.fromJsonString(TessPeerTtsSynthesizeRequest)),
      );
      if (!signed || !signed.status.membership?.voters.includes(signed.sender))
        return refusal(403, "peer_member_required");
      const { body } = signed;
      const ttsOption = yield* Effect.serviceOption(TtsService.TtsService);
      if (Option.isNone(ttsOption)) return refusal(409, "speech_offload_unavailable");
      const audio = yield* ttsOption.value.synthesize(body.request, { disableOffload: true });
      return HttpServerResponse.jsonUnsafe(
        { audioBase64: Buffer.from(audio).toString("base64") },
        { headers: NO_STORE },
      );
    }).pipe(
      Effect.catchTags({
        TtsBusyError: () =>
          Effect.succeed(refusal(409, "speech_busy", "Tess voice is busy on this machine.")),
        TtsModelNotFoundError: () => Effect.succeed(refusal(409, "speech_model_unavailable")),
        TtsOperationError: (error) =>
          Effect.succeed(refusal(500, "speech_execution_failed", error.message)),
      }),
      Effect.catch((error) =>
        Effect.succeed(
          refusal(
            500,
            "speech_execution_failed",
            error instanceof Error ? error.message : String(error),
          ),
        ),
      ),
      Effect.provide(hostServices),
    ),
  );

const entityPeerMachineSetupRoute = (
  entity: TessEntityServiceModule.TessEntityService["Service"],
  hostServices: EntityRouteHostServices,
) =>
  HttpRouter.add(
    "POST",
    TESS_ENTITY_PEER_MACHINE_SETUP_PATH,
    Effect.gen(function* () {
      const refused = yield* admitPeerFullAccess;
      if (refused) return refused;
      const signed = yield* readSignedEntityBody(
        entity,
        hostServices,
        TESS_ENTITY_PEER_MACHINE_SETUP_PATH,
        Schema.decodeEffect(Schema.fromJsonString(TessEntityPeerMachineSetupRequest)),
      );
      if (!signed || !signed.status.membership?.voters.includes(signed.sender))
        return refusal(403, "peer_member_required");
      const { body } = signed;
      const machineSetup = yield* TessMachineSetupServiceModule.TessMachineSetupService;
      const local = yield* machineSetup.status.pipe(Effect.option);
      if (!body.approved || Option.isNone(local) || !local.value.approved) {
        return refusal(403, "local_machine_approval_required");
      }
      return yield* machineSetup.run(body).pipe(
        Effect.tap((setup) =>
          entity.getStatus.pipe(
            Effect.flatMap((status) => {
              const self = status.hosts.find((host) => host.hostId === status.localHostId);
              return self === undefined
                ? Effect.void
                : entity.registerHost({ ...self, machineSetup: setup });
            }),
          ),
        ),
        Effect.map((setup) => HttpServerResponse.jsonUnsafe({ setup }, { headers: NO_STORE })),
        Effect.catch((error) =>
          Effect.succeed(
            isTessEntityError(error)
              ? entityErrorResponse(error)
              : HttpServerResponse.jsonUnsafe(
                  {
                    code: "host_not_ready",
                    message: error instanceof Error ? error.message : String(error),
                  },
                  { status: 409, headers: NO_STORE },
                ),
          ),
        ),
      );
    }).pipe(Effect.provide(hostServices)),
  );

const entityAuthStatusRoute = (hostServices: EntityRouteHostServices) =>
  HttpRouter.add(
    "GET",
    TESS_ENTITY_AUTH_STATUS_PATH,
    Effect.gen(function* () {
      const refused = yield* admitOperate;
      if (refused) return refused;
      const auth = yield* TessEntityAuthServiceModule.TessEntityAuthService;
      return yield* auth.status.pipe(
        Effect.map((status) => HttpServerResponse.jsonUnsafe(status, { headers: NO_STORE })),
      );
    }).pipe(Effect.provide(hostServices)),
  );

const admitCredentialRegistration = admitWithScope(
  AuthOrchestrationOperateScope,
  AuthAccessWriteScope,
);

const entityAuthRegisterRoute = (hostServices: EntityRouteHostServices) =>
  HttpRouter.add(
    "POST",
    TESS_ENTITY_AUTH_REGISTER_PATH,
    Effect.gen(function* () {
      const refused = yield* admitCredentialRegistration;
      if (refused) return refused;
      const body = yield* readBody(decodeEntityAuthRegister);
      if (body === undefined) return invalidBody("invalid_request");
      const request = yield* HttpServerRequest.HttpServerRequest;
      const identity = yield* IdentityVerification.IdentityVerificationService;
      const action = `tess-entity-auth-register:${body.challengeId ?? ""}`;
      const presence = yield* identity
        .verify({
          action,
          reason: "Approve changing this machine's Tess fallback credentials.",
          allowTouchIdFallback: true,
          requireFreshMs: 30_000,
        })
        .pipe(Effect.option);
      const verifyCredentialRegistrationPresence =
        Option.isSome(presence) &&
        presence.value.verified &&
        (yield* identity.consumeAttestation(presence.value, { action, requireFreshMs: 30_000 }));
      if (!verifyCredentialRegistrationPresence) return refusal(403, "owner_presence_required");
      const auth = yield* TessEntityAuthServiceModule.TessEntityAuthService;
      return yield* auth.register(body, passkeyOptions(request)).pipe(
        Effect.map((status) => HttpServerResponse.jsonUnsafe(status, { headers: NO_STORE })),
        Effect.catch((error) => Effect.succeed(refusal(403, error.message))),
      );
    }).pipe(Effect.provide(hostServices)),
  );

const entityAuthChallengeRoute = (hostServices: EntityRouteHostServices) =>
  HttpRouter.add(
    "POST",
    TESS_ENTITY_AUTH_CHALLENGE_PATH,
    Effect.gen(function* () {
      const refused = yield* admitOperate;
      if (refused) return refused;
      const body = yield* readBody(decodeEntityAuthChallenge);
      if (body === undefined) return invalidBody("invalid_request");
      const request = yield* HttpServerRequest.HttpServerRequest;
      const auth = yield* TessEntityAuthServiceModule.TessEntityAuthService;
      return yield* auth.challenge(body, passkeyOptions(request)).pipe(
        Effect.map((response) => HttpServerResponse.jsonUnsafe(response, { headers: NO_STORE })),
        Effect.catch((error) => Effect.succeed(refusal(403, error.message))),
      );
    }).pipe(Effect.provide(hostServices)),
  );

const entityAuthVerifyRoute = (hostServices: EntityRouteHostServices) =>
  HttpRouter.add(
    "POST",
    TESS_ENTITY_AUTH_VERIFY_PATH,
    Effect.gen(function* () {
      const refused = yield* admitOperate;
      if (refused) return refused;
      const body = yield* readBody(decodeEntityAuthVerify);
      if (body === undefined) return invalidBody("invalid_request");
      const request = yield* HttpServerRequest.HttpServerRequest;
      const auth = yield* TessEntityAuthServiceModule.TessEntityAuthService;
      return yield* auth.verify(body, passkeyOptions(request)).pipe(
        Effect.map((response) => HttpServerResponse.jsonUnsafe(response, { headers: NO_STORE })),
        Effect.catch((error) => Effect.succeed(refusal(403, error.message))),
      );
    }).pipe(Effect.provide(hostServices)),
  );

const entityLogRoute = (entity: TessEntityServiceModule.TessEntityService["Service"]) =>
  HttpRouter.add(
    "GET",
    TESS_ENTITY_LOG_PATH,
    Effect.gen(function* () {
      const refused = yield* admitOperate;
      if (refused) return refused;
      return yield* entity.getLog.pipe(
        Effect.map((log) => HttpServerResponse.jsonUnsafe(log, { headers: NO_STORE })),
        Effect.catchTags({
          TessEntityError: (error) => Effect.succeed(entityErrorResponse(error)),
        }),
      );
    }),
  );

const entityEventsRoute = (entity: TessEntityServiceModule.TessEntityService["Service"]) =>
  HttpRouter.add(
    "GET",
    TESS_ENTITY_EVENTS_PATH,
    Effect.gen(function* () {
      const refused = yield* admitOperate;
      if (refused) return refused;
      return eventStreamResponse(entity.events, encodeEntityEvent);
    }),
  );

const readSignedEntityBody = Effect.fn("TessHttp.readSignedEntityBody")(function* <A>(
  entity: TessEntityServiceModule.TessEntityService["Service"],
  hostServices: EntityRouteHostServices,
  route: string,
  decode: (input: string) => Effect.Effect<A, Schema.SchemaError>,
) {
  const httpRequest = yield* HttpServerRequest.HttpServerRequest;
  if (Number(httpRequest.headers["content-length"] ?? "0") > MAX_ENTITY_BODY_BYTES) return null;
  const raw = yield* httpRequest.text.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(MAX_ENTITY_BODY_BYTES)),
    Effect.option,
  );
  if (Option.isNone(raw)) return null;
  const signedBy = yield* verifyEntityPeerRequest(route, raw.value).pipe(
    Effect.provide(hostServices),
  );
  if (Option.isNone(signedBy)) return null;
  const status = yield* entity.getStatus;
  const sender = status.hosts.find((host) => host.environmentId === signedBy.value)?.hostId;
  if (sender === undefined || sender === status.localHostId) return null;
  const body = yield* decode(raw.value).pipe(Effect.option);
  if (Option.isNone(body)) return null;
  return { sender, senderEnvironmentId: signedBy.value, body: body.value, status };
});

const entityPeerHeartbeatRoute = (
  entity: TessEntityServiceModule.TessEntityService["Service"],
  hostServices: EntityRouteHostServices,
) =>
  HttpRouter.add(
    "POST",
    TESS_ENTITY_PEER_HEARTBEAT_PATH,
    Effect.gen(function* () {
      const refused = yield* admitPeerFullAccess;
      if (refused) return refused;
      const signed = yield* readSignedEntityBody(
        entity,
        hostServices,
        TESS_ENTITY_PEER_HEARTBEAT_PATH,
        Schema.decodeEffect(Schema.fromJsonString(TessEntityHeartbeat)),
      );
      if (signed === null) return refusal(403, "peer_signature_required");
      const { sender, body, status } = signed;
      if (body.host.hostId !== sender) return refusal(403, "peer_sender_mismatch");
      if (!status.membership?.voters.includes(sender)) return refusal(403, "peer_member_required");
      return yield* entity.peerHeartbeat(body, sender).pipe(
        Effect.map((receipt) => HttpServerResponse.jsonUnsafe(receipt, { headers: NO_STORE })),
        Effect.catchTags({
          TessEntityError: (error) => Effect.succeed(entityErrorResponse(error)),
        }),
      );
    }),
  );

const entityPeerLeaseRoute = (
  entity: TessEntityServiceModule.TessEntityService["Service"],
  hostServices: EntityRouteHostServices,
) =>
  HttpRouter.add(
    "POST",
    TESS_ENTITY_PEER_LEASE_PATH,
    Effect.gen(function* () {
      const refused = yield* admitPeerFullAccess;
      if (refused) return refused;
      const signed = yield* readSignedEntityBody(
        entity,
        hostServices,
        TESS_ENTITY_PEER_LEASE_PATH,
        Schema.decodeEffect(Schema.fromJsonString(TessEntityWriteLeaseRequest)),
      );
      if (signed === null) return refusal(403, "peer_signature_required");
      const { sender, body, status } = signed;
      if (body.lease.hostId !== sender && status.activeHostId !== sender)
        return refusal(403, "peer_sender_mismatch");
      return yield* entity.peerWriteLease(body.lease, sender).pipe(
        Effect.map((response) => HttpServerResponse.jsonUnsafe(response, { headers: NO_STORE })),
        Effect.catchTags({
          TessEntityError: (error) => Effect.succeed(entityErrorResponse(error)),
        }),
      );
    }),
  );

const entityPeerPinRoute = (
  entity: TessEntityServiceModule.TessEntityService["Service"],
  hostServices: EntityRouteHostServices,
) =>
  HttpRouter.add(
    "POST",
    TESS_ENTITY_PEER_PIN_PATH,
    Effect.gen(function* () {
      const refused = yield* admitPeerFullAccess;
      if (refused) return refused;
      const signed = yield* readSignedEntityBody(
        entity,
        hostServices,
        TESS_ENTITY_PEER_PIN_PATH,
        Schema.decodeEffect(Schema.fromJsonString(TessEntityWritePinRequest)),
      );
      if (signed === null) return refusal(403, "peer_signature_required");
      const { sender, body, status } = signed;
      if (status.activeHostId !== sender) return refusal(403, "peer_sender_mismatch");
      return yield* entity.peerWritePin(body.pin).pipe(
        Effect.map((response) => HttpServerResponse.jsonUnsafe(response, { headers: NO_STORE })),
        Effect.catchTags({
          TessEntityError: (error) => Effect.succeed(entityErrorResponse(error)),
        }),
      );
    }),
  );

const entityPeerMembershipRoute = (
  entity: TessEntityServiceModule.TessEntityService["Service"],
  hostServices: EntityRouteHostServices,
) =>
  HttpRouter.add(
    "POST",
    TESS_ENTITY_PEER_MEMBERSHIP_PATH,
    Effect.gen(function* () {
      const refused = yield* admitPeerFullAccess;
      if (refused) return refused;
      const signed = yield* readSignedEntityBody(
        entity,
        hostServices,
        TESS_ENTITY_PEER_MEMBERSHIP_PATH,
        Schema.decodeEffect(Schema.fromJsonString(TessEntityWriteMembershipRequest)),
      );
      if (signed === null) return refusal(403, "peer_signature_required");
      const { sender, body, status } = signed;
      if (status.activeHostId !== sender && status.activeHostId !== status.localHostId)
        return refusal(403, "peer_sender_mismatch");
      return yield* entity.peerWriteMembership(body.membership).pipe(
        Effect.map((response) => HttpServerResponse.jsonUnsafe(response, { headers: NO_STORE })),
        Effect.catchTags({
          TessEntityError: (error) => Effect.succeed(entityErrorResponse(error)),
        }),
      );
    }),
  );

const entityPeerSnapshotRoute = (
  entity: TessEntityServiceModule.TessEntityService["Service"],
  hostServices: EntityRouteHostServices,
) =>
  HttpRouter.add(
    "POST",
    TESS_ENTITY_PEER_SNAPSHOT_PATH,
    Effect.gen(function* () {
      const refused = yield* admitPeerFullAccess;
      if (refused) return refused;
      const signed = yield* readSignedEntityBody(
        entity,
        hostServices,
        TESS_ENTITY_PEER_SNAPSHOT_PATH,
        Schema.decodeEffect(Schema.fromJsonString(TessEntityInstallSnapshotRequest)),
      );
      if (signed === null) return refusal(403, "peer_signature_required");
      const { sender, body, status } = signed;
      if (body.snapshot.sourceHostId !== sender || status.activeHostId !== sender)
        return refusal(403, "peer_sender_mismatch");
      return yield* entity.peerInstallSnapshot(body.snapshot).pipe(
        Effect.map(() => HttpServerResponse.jsonUnsafe({ ok: true }, { headers: NO_STORE })),
        Effect.catchTags({
          TessEntityError: (error) => Effect.succeed(entityErrorResponse(error)),
          TessEntityStateProviderError: (error) =>
            Effect.succeed(entityProviderErrorResponse(error)),
        }),
      );
    }),
  );

const entityPeerChangesRoute = (
  entity: TessEntityServiceModule.TessEntityService["Service"],
  hostServices: EntityRouteHostServices,
) =>
  HttpRouter.add(
    "POST",
    TESS_ENTITY_PEER_CHANGES_PATH,
    Effect.gen(function* () {
      const refused = yield* admitPeerFullAccess;
      if (refused) return refused;
      const signed = yield* readSignedEntityBody(
        entity,
        hostServices,
        TESS_ENTITY_PEER_CHANGES_PATH,
        Schema.decodeEffect(Schema.fromJsonString(TessEntityAppendChangesRequest)),
      );
      if (signed === null) return refusal(403, "peer_signature_required");
      const { sender, body, status } = signed;
      if (status.activeHostId !== sender) return refusal(403, "peer_sender_mismatch");
      return yield* entity.peerAppendChanges(body.changes, sender).pipe(
        Effect.map(() => HttpServerResponse.jsonUnsafe({ ok: true }, { headers: NO_STORE })),
        Effect.catchTags({
          TessEntityError: (error) => Effect.succeed(entityErrorResponse(error)),
          TessEntityStateProviderError: (error) =>
            Effect.succeed(entityProviderErrorResponse(error)),
        }),
      );
    }),
  );

const entityPeerMergeOfflineRoute = (
  entity: TessEntityServiceModule.TessEntityService["Service"],
  hostServices: EntityRouteHostServices,
) =>
  HttpRouter.add(
    "POST",
    TESS_ENTITY_PEER_MERGE_OFFLINE_PATH,
    Effect.gen(function* () {
      const refused = yield* admitPeerFullAccess;
      if (refused) return refused;
      const signed = yield* readSignedEntityBody(
        entity,
        hostServices,
        TESS_ENTITY_PEER_MERGE_OFFLINE_PATH,
        Schema.decodeEffect(Schema.fromJsonString(TessEntityMergeOfflineRequest)),
      );
      if (signed === null) return refusal(403, "peer_signature_required");
      const { sender, body } = signed;
      if (body.batch.sourceHostId !== sender) return refusal(403, "peer_sender_mismatch");
      return yield* entity.peerMergeOfflineChanges(body.batch).pipe(
        Effect.map((response) => HttpServerResponse.jsonUnsafe(response, { headers: NO_STORE })),
        Effect.catchTags({
          TessEntityError: (error) => Effect.succeed(entityErrorResponse(error)),
          TessEntityStateProviderError: (error) =>
            Effect.succeed(entityProviderErrorResponse(error)),
        }),
      );
    }),
  );

const entityPeerChangesSinceRoute = (
  entity: TessEntityServiceModule.TessEntityService["Service"],
  hostServices: EntityRouteHostServices,
) =>
  HttpRouter.add(
    "POST",
    TESS_ENTITY_PEER_CHANGES_SINCE_PATH,
    Effect.gen(function* () {
      const refused = yield* admitPeerFullAccess;
      if (refused) return refused;
      const signed = yield* readSignedEntityBody(
        entity,
        hostServices,
        TESS_ENTITY_PEER_CHANGES_SINCE_PATH,
        Schema.decodeEffect(Schema.fromJsonString(TessEntityChangesSinceRequest)),
      );
      if (signed === null) return refusal(403, "peer_signature_required");
      const { sender, body, status } = signed;
      if (!status.membership?.voters.includes(sender)) return refusal(403, "peer_member_required");
      return yield* entity.peerChangesSince(body.sequence).pipe(
        Effect.map((response) => HttpServerResponse.jsonUnsafe(response, { headers: NO_STORE })),
        Effect.catchTags({
          TessEntityError: (error) => Effect.succeed(entityErrorResponse(error)),
        }),
      );
    }),
  );

const entityPeerActivateRoute = (
  entity: TessEntityServiceModule.TessEntityService["Service"],
  hostServices: EntityRouteHostServices,
) =>
  HttpRouter.add(
    "POST",
    TESS_ENTITY_PEER_ACTIVATE_PATH,
    Effect.gen(function* () {
      const refused = yield* admitPeerFullAccess;
      if (refused) return refused;
      const signed = yield* readSignedEntityBody(
        entity,
        hostServices,
        TESS_ENTITY_PEER_ACTIVATE_PATH,
        Schema.decodeEffect(Schema.fromJsonString(TessEntityActivateRequest)),
      );
      if (signed === null) return refusal(403, "peer_signature_required");
      const { sender, body, status } = signed;
      if (status.lease?.hostId !== body.lease.hostId || !status.membership?.voters.includes(sender))
        return refusal(403, "peer_sender_mismatch");
      return yield* entity.peerActivate(body, sender).pipe(
        Effect.map(() => HttpServerResponse.jsonUnsafe({ ok: true }, { headers: NO_STORE })),
        Effect.catchTags({
          TessEntityError: (error) => Effect.succeed(entityErrorResponse(error)),
          TessEntityStateProviderError: (error) =>
            Effect.succeed(entityProviderErrorResponse(error)),
        }),
      );
    }),
  );

const entityPeerDeactivateRoute = (
  entity: TessEntityServiceModule.TessEntityService["Service"],
  hostServices: EntityRouteHostServices,
) =>
  HttpRouter.add(
    "POST",
    TESS_ENTITY_PEER_DEACTIVATE_PATH,
    Effect.gen(function* () {
      const refused = yield* admitPeerFullAccess;
      if (refused) return refused;
      const signed = yield* readSignedEntityBody(
        entity,
        hostServices,
        TESS_ENTITY_PEER_DEACTIVATE_PATH,
        Schema.decodeEffect(Schema.fromJsonString(TessEntityDeactivateRequest)),
      );
      if (signed === null) return refusal(403, "peer_signature_required");
      const { sender, body, status } = signed;
      if (status.activeHostId !== sender) return refusal(403, "peer_sender_mismatch");
      return yield* entity.peerDeactivate(body).pipe(
        Effect.map(() => HttpServerResponse.jsonUnsafe({ ok: true }, { headers: NO_STORE })),
        Effect.catchTags({
          TessEntityError: (error) => Effect.succeed(entityErrorResponse(error)),
          TessEntityStateProviderError: (error) =>
            Effect.succeed(entityProviderErrorResponse(error)),
        }),
      );
    }),
  );

const entityPeerSecretHandoffPrepareRoute = (
  entity: TessEntityServiceModule.TessEntityService["Service"],
  hostServices: EntityRouteHostServices,
) =>
  HttpRouter.add(
    "POST",
    TESS_ENTITY_PEER_SECRET_HANDOFF_PREPARE_PATH,
    Effect.gen(function* () {
      const refused = yield* admitPeerFullAccess;
      if (refused) return refused;
      const signed = yield* readSignedEntityBody(
        entity,
        hostServices,
        TESS_ENTITY_PEER_SECRET_HANDOFF_PREPARE_PATH,
        Schema.decodeEffect(Schema.fromJsonString(Schema.Struct({}))),
      );
      if (signed === null) return refusal(403, "peer_signature_required");
      const { sender, status } = signed;
      if (status.activeHostId !== sender || !status.membership?.voters.includes(sender))
        return refusal(403, "peer_member_required");
      return yield* entity.peerPrepareSecretHandoff(sender).pipe(
        Effect.flatMap(
          Effect.fnUntraced(function* (response) {
            const environment = yield* ServerEnvironment.ServerEnvironment;
            const identity = yield* IdentityVerification.IdentityVerificationService;
            const receiver = yield* environment.getEnvironmentId;
            const proof = yield* identity
              .signDevicePayload(
                secretHandoffPreparePayload(response, signed.senderEnvironmentId, receiver),
              )
              .pipe(Effect.option);
            if (Option.isNone(proof)) return refusal(500, "handoff_signing_failed");
            return HttpServerResponse.jsonUnsafe(
              { ...response, signature: proof.value.signature },
              { headers: NO_STORE },
            );
          }),
        ),
        Effect.catchTags({
          TessEntityError: (error) => Effect.succeed(entityErrorResponse(error)),
        }),
        Effect.provide(hostServices),
      );
    }),
  );

const entityPeerSecretHandoffRoute = (
  entity: TessEntityServiceModule.TessEntityService["Service"],
  hostServices: EntityRouteHostServices,
) =>
  HttpRouter.add(
    "POST",
    TESS_ENTITY_PEER_SECRET_HANDOFF_PATH,
    Effect.gen(function* () {
      const refused = yield* admitPeerFullAccess;
      if (refused) return refused;
      const signed = yield* readSignedEntityBody(
        entity,
        hostServices,
        TESS_ENTITY_PEER_SECRET_HANDOFF_PATH,
        Schema.decodeEffect(Schema.fromJsonString(TessEntitySecretHandoffRequest)),
      );
      if (signed === null) return refusal(403, "peer_signature_required");
      const { sender, body, status } = signed;
      if (status.activeHostId !== sender || !status.membership?.voters.includes(sender))
        return refusal(403, "peer_member_required");
      return yield* entity.peerReceiveSecretHandoff(body, sender).pipe(
        Effect.map(() => HttpServerResponse.jsonUnsafe({ ok: true }, { headers: NO_STORE })),
        Effect.catchTags({
          TessEntityError: (error) => Effect.succeed(entityErrorResponse(error)),
          TessEntityStateProviderError: (error) =>
            Effect.succeed(entityProviderErrorResponse(error)),
        }),
      );
    }),
  );

/** The device key this machine signs attestations with, plus what it can verify locally. */
const entityPeerDeviceIdentityRoute = (hostServices: EntityRouteHostServices) =>
  HttpRouter.add(
    "POST",
    TESS_ENTITY_PEER_DEVICE_IDENTITY_PATH,
    Effect.gen(function* () {
      const refused = yield* admitPeerFullAccess;
      if (refused) return refused;
      const identity = yield* IdentityVerification.IdentityVerificationService;
      const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
      const [device, descriptor, status] = yield* Effect.all([
        identity.deviceIdentity,
        serverEnvironment.getDescriptor,
        identity.status.pipe(Effect.option),
      ]);
      const helperAvailable = Option.isSome(status) && status.value.helperAvailable;
      const response: TessEntityPeerDeviceIdentityResponse = {
        environmentId: descriptor.environmentId,
        label: descriptor.label,
        device,
        operations: [
          ...(helperAvailable && status.value.cameraAvailable ? (["face_verify"] as const) : []),
          ...(helperAvailable && status.value.touchIdAvailable
            ? (["biometric_verify"] as const)
            : []),
        ],
      };
      return HttpServerResponse.jsonUnsafe(response, { headers: NO_STORE });
    }).pipe(Effect.provide(hostServices)),
  );

/** A linked machine registering its device signing key here, during pairing. */
const entityPeerEnrollDeviceRoute = (
  entity: TessEntityServiceModule.TessEntityService["Service"],
  hostServices: EntityRouteHostServices,
) =>
  HttpRouter.add(
    "POST",
    TESS_ENTITY_PEER_ENROLL_DEVICE_PATH,
    Effect.gen(function* () {
      const session = yield* fullAccessPeerSession;
      if (!("sessionId" in session)) return session;
      const body = yield* readEntityBody(decodeEntityPeerEnrollDevice);
      if (body === undefined) return invalidBody("invalid_request");
      // A link token minted before sessions named their machine cannot prove which
      // machine is asking; only a new pairing gives it a name.
      if (session.peerEnvironmentId === undefined) return refusal(403, "relink_required");
      if (session.peerEnvironmentId !== body.environmentId) {
        return refusal(403, "peer_environment_mismatch");
      }
      const status = yield* entity.getStatus;
      // A peer may refresh its own key after it is already linked. It may not
      // enroll a key for this machine, or for some other host.
      if (
        body.environmentId === status.localHostId ||
        status.hosts.some(
          (host) =>
            (host.environmentId === body.environmentId || host.hostId === body.environmentId) &&
            host.environmentId !== session.peerEnvironmentId &&
            host.hostId !== session.peerEnvironmentId,
        )
      ) {
        return refusal(403, "local_pairing_required");
      }
      const identity = yield* IdentityVerification.IdentityVerificationService;
      const enrolled = yield* identity
        .enrollDevice({
          deviceId: body.device.deviceId,
          environmentId: body.environmentId,
          label: body.label,
          publicKey: body.device.publicKey,
          keyStorage: body.device.keyStorage,
          source: "pairing",
          operations: body.operations,
        })
        .pipe(Effect.option);
      if (Option.isNone(enrolled)) return refusal(400, "invalid_device_key");
      yield* appendEntityAudit({
        event: "device_key_enrolled",
        hostId: body.environmentId,
        environmentId: body.environmentId,
        detail: `Enrolled ${body.label}'s device key (${body.device.keyStorage}) over the peer link.`,
      }).pipe(Effect.ignore);
      return HttpServerResponse.jsonUnsafe({ enrolled: true }, { headers: NO_STORE });
    }).pipe(Effect.provide(hostServices)),
  );

const decodeProviderSyncPrepareRequest = Schema.decodeUnknownOption(ProviderSyncPrepareRequest);

/** A linked full-access machine prepares an encrypted provider-credential handoff here. */
const providerSyncPeerPrepareRoute = (
  sync: ProviderCredentialSyncService.ProviderCredentialSync["Service"],
) =>
  HttpRouter.add(
    "POST",
    PROVIDER_SYNC_PEER_PREPARE_PATH,
    Effect.gen(function* () {
      const session = yield* fullAccessPeerSession;
      if (!("sessionId" in session)) return session;
      if (session.peerEnvironmentId === undefined) return refusal(403, "peer_link_required");
      const body = yield* readJsonWithLimit(16_384);
      if (body === undefined) return refusal(400, "invalid_request");
      // An older sender sends `{}`; a body this build cannot read must not widen what it takes.
      const prepare = decodeProviderSyncPrepareRequest(body);
      if (Option.isNone(prepare)) return refusal(400, "invalid_request");
      return yield* sync.peerPrepare(session.peerEnvironmentId, prepare.value).pipe(
        Effect.map((prepared) => HttpServerResponse.jsonUnsafe(prepared, { headers: NO_STORE })),
        Effect.catchTags({
          ProviderCredentialSyncError: (error) =>
            Effect.succeed(refusal(400, "provider_sync_refused", error.message)),
        }),
      );
    }),
  );

/** Applies or removes provider credentials from a linked full-access machine. */
const providerSyncPeerApplyRoute = (
  sync: ProviderCredentialSyncService.ProviderCredentialSync["Service"],
) =>
  HttpRouter.add(
    "POST",
    PROVIDER_SYNC_PEER_APPLY_PATH,
    Effect.gen(function* () {
      const session = yield* fullAccessPeerSession;
      if (!("sessionId" in session)) return session;
      const body = yield* readJsonWithLimit(5_000_000).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(ProviderSyncEnvelope)),
        Effect.option,
      );
      if (Option.isNone(body)) return refusal(400, "invalid_request");
      if (session.peerEnvironmentId === undefined) return refusal(403, "peer_link_required");
      return yield* sync
        .peerReceive(body.value, {
          environmentId: session.peerEnvironmentId,
          sessionId: session.sessionId,
        })
        .pipe(
          Effect.map((result) => HttpServerResponse.jsonUnsafe(result, { headers: NO_STORE })),
          Effect.catchTags({
            ProviderCredentialSyncError: (error) =>
              Effect.succeed(refusal(400, "provider_sync_refused", error.message)),
          }),
        );
    }),
  );

const decodeProviderSyncRequest = Schema.decodeUnknownEffect(
  Schema.Struct({
    drivers: Schema.optionalKey(Schema.Array(ProviderDriverKind)),
  }),
);
const decodeProviderSyncInstanceRequest = Schema.decodeUnknownEffect(
  ProviderSyncInstancePullRequest,
);

// Legacy clients cannot identify which account to send.
const providerSyncPeerRequestRoute = HttpRouter.add(
  "POST",
  PROVIDER_SYNC_PEER_REQUEST_PATH,
  Effect.gen(function* () {
    const session = yield* fullAccessPeerSession;
    if (!("sessionId" in session)) return session;
    if (session.peerEnvironmentId === undefined) return refusal(403, "peer_link_required");
    const body = yield* readJsonWithLimit(16_384).pipe(
      Effect.flatMap(decodeProviderSyncRequest),
      Effect.option,
    );
    if (Option.isNone(body)) return invalidBody("invalid_request");
    return refusal(400, "instance_required");
  }),
);

/** A linked full-access machine asks this machine to push one named provider instance to it. */
const providerSyncPeerRequestInstanceRoute = (
  sync: ProviderCredentialSyncService.ProviderCredentialSync["Service"],
) =>
  HttpRouter.add(
    "POST",
    PROVIDER_SYNC_PEER_REQUEST_INSTANCE_PATH,
    Effect.gen(function* () {
      const session = yield* fullAccessPeerSession;
      if (!("sessionId" in session)) return session;
      if (session.peerEnvironmentId === undefined) return refusal(403, "peer_link_required");
      const body = yield* readJsonWithLimit(16_384).pipe(
        Effect.flatMap(decodeProviderSyncInstanceRequest),
        Effect.option,
      );
      if (Option.isNone(body)) return invalidBody("invalid_request");
      const result = yield* sync.handlePeerSyncRequest(session.peerEnvironmentId, body.value);
      return HttpServerResponse.jsonUnsafe(result, { headers: NO_STORE });
    }),
  );

/** The main home asks a linked machine which sign-ins it holds; digests and timestamps only. */
const providerSyncPeerGatherRoute = (
  sync: ProviderCredentialSyncService.ProviderCredentialSync["Service"],
) =>
  HttpRouter.add(
    "POST",
    PROVIDER_SYNC_PEER_GATHER_PATH,
    Effect.gen(function* () {
      const session = yield* fullAccessPeerSession;
      if (!("sessionId" in session)) return session;
      if (session.peerEnvironmentId === undefined) return refusal(403, "peer_link_required");
      const inventory = yield* sync.handlePeerGatherRequest(session.peerEnvironmentId);
      return HttpServerResponse.jsonUnsafe(inventory, { headers: NO_STORE });
    }),
  );

const entityPeerCompletePairingRoute = (
  entity: TessEntityServiceModule.TessEntityService["Service"],
  hostServices: EntityRouteHostServices,
) =>
  HttpRouter.add(
    "POST",
    TESS_ENTITY_PEER_COMPLETE_PAIRING_PATH,
    Effect.gen(function* () {
      const session = yield* fullAccessPeerSession;
      if (!("sessionId" in session)) return session;
      const body = yield* readBody(decodeEntityPeerCompletePairing);
      if (body === undefined) return invalidBody("invalid_request");
      if (session.peerEnvironmentId === undefined) return refusal(403, "relink_required");
      if (session.peerEnvironmentId !== body.expectedEnvironmentId) {
        return refusal(403, "peer_environment_mismatch");
      }
      if (
        body.host !== undefined &&
        body.host.environmentId !== null &&
        body.host.environmentId !== body.expectedEnvironmentId
      ) {
        return invalidBody("host_environment_mismatch");
      }
      const links = yield* PeerLinks.PeerLinks;
      const linked = yield* links
        .link({
          url: body.url,
          ...(body.alternateUrls === undefined ? {} : { alternateUrls: body.alternateUrls }),
          pairingCode: body.pairingCode,
          access: body.access,
          ...(body.expectedEnvironmentId === undefined
            ? {}
            : { expectedEnvironmentId: body.expectedEnvironmentId }),
          ...(body.expectedLabel === undefined ? {} : { expectedLabel: body.expectedLabel }),
        })
        .pipe(Effect.result);
      if (Result.isFailure(linked)) {
        const cause = linked.failure;
        yield* appendEntityAudit({
          event: "reverse_pairing_rejected",
          hostId: body.expectedEnvironmentId ?? null,
          environmentId: body.expectedEnvironmentId ?? null,
          detail: `${cause.reason}: ${cause.message}`,
        }).pipe(Effect.ignore);
        return HttpServerResponse.jsonUnsafe(
          { error: "pairing_rejected", reason: cause.reason, message: cause.message },
          { status: cause.reason === "disabled" ? 409 : 502, headers: NO_STORE },
        );
      }
      const peer = yield* links.resolve(linked.success.environmentId).pipe(Effect.option);
      const deviceKeyEnrolled =
        Option.isSome(peer) &&
        (yield* enrollDeviceFromPairedLink(yield* HttpClient.HttpClient, peer.value));
      if (body.host !== undefined && deviceKeyEnrolled) {
        yield* entity.registerHost(body.host).pipe(Effect.option);
      }
      yield* appendEntityAudit({
        event: "reverse_peer_link_created",
        hostId: body.expectedEnvironmentId ?? null,
        environmentId: body.expectedEnvironmentId ?? null,
        detail: `Linked back to ${linked.success.label} as ${linked.success.access}.`,
      }).pipe(Effect.ignore);
      return HttpServerResponse.jsonUnsafe(
        { link: linked.success, deviceKeyEnrolled },
        { headers: NO_STORE },
      );
    }).pipe(Effect.provide(hostServices)),
  );

const entityAuditRoute = (hostServices: EntityRouteHostServices) =>
  HttpRouter.add(
    "GET",
    TESS_ENTITY_AUDIT_PATH,
    Effect.gen(function* () {
      const refused = yield* admitOperate;
      if (refused) return refused;
      const entries = yield* readEntityAudit.pipe(Effect.orElseSucceed(() => []));
      return HttpServerResponse.jsonUnsafe({ entries }, { headers: NO_STORE });
    }).pipe(Effect.provide(hostServices)),
  );

// Entity routes capture the ownership service while the router layer is built. That keeps the
// long-lived service in the server scope without leaking it into every request's environment type.
const entityRoutes = Layer.unwrap(
  Effect.gen(function* () {
    const entity = yield* TessEntityServiceModule.TessEntityService;
    const baseHostServices = yield* Effect.context<
      | ServerConfig.ServerConfig
      | FileSystem.FileSystem
      | Path.Path
      | HttpClient.HttpClient
      | ChildProcessSpawner.ChildProcessSpawner
      | IdentityVerification.IdentityVerificationService
      | ServerEnvironment.ServerEnvironment
      | DirectEndpoints.DirectEndpoints
      | PeerLinks.PeerLinks
      | TessEntityAuthServiceModule.TessEntityAuthService
      | TessEntityTransportModule.TessEntityTransport
      | TessMachineSetupServiceModule.TessMachineSetupService
    >();
    // Offload execution is optional in smaller test and CLI graphs. Capture a heavy service when
    // the full server graph has one, without making every lightweight consumer of entity routes
    // construct speech and model runtimes it does not use.
    const modelClient = yield* Effect.serviceOption(TessModelClient.TessModelClient);
    const ttsService = yield* Effect.serviceOption(TtsService.TtsService);
    const settingsService = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
    const secretResolver = yield* Effect.serviceOption(SecretResolver.SecretResolver);
    const providerSync = yield* Effect.serviceOption(
      ProviderCredentialSyncService.ProviderCredentialSync,
    );
    const withModelClient = Option.isSome(modelClient)
      ? Context.add(baseHostServices, TessModelClient.TessModelClient, modelClient.value)
      : baseHostServices;
    const withTtsService = Option.isSome(ttsService)
      ? Context.add(withModelClient, TtsService.TtsService, ttsService.value)
      : withModelClient;
    const withSettingsService = Option.isSome(settingsService)
      ? Context.add(withTtsService, ServerSettings.ServerSettingsService, settingsService.value)
      : withTtsService;
    const hostServices = Option.isSome(secretResolver)
      ? Context.add(withSettingsService, SecretResolver.SecretResolver, secretResolver.value)
      : withSettingsService;
    return Layer.mergeAll(
      entityStatusRoute(entity),
      entityHostsRoute(entity),
      entityMoveRoute(entity, hostServices),
      entityPinRoute(entity, hostServices),
      entityPolicyRoute(entity, hostServices),
      entityOfflineMergeConflictExportRoute(entity, hostServices),
      entityMembershipRoute(entity, hostServices),
      entityHostApprovalRoute(entity, hostServices, true, TESS_ENTITY_HOST_APPROVE_PATH),
      entityHostApprovalRoute(entity, hostServices, false, TESS_ENTITY_HOST_UNAPPROVE_PATH),
      entityTailscaleStatusRoute(entity, hostServices),
      entityTailscaleConnectRoute(entity, hostServices),
      entityTailscalePairRoute(entity, hostServices),
      entityAuthStatusRoute(hostServices),
      entityAuthRegisterRoute(hostServices),
      entityAuthChallengeRoute(hostServices),
      entityAuthVerifyRoute(hostServices),
      entityLogRoute(entity),
      entityEventsRoute(entity),
      entityPeerHeartbeatRoute(entity, hostServices),
      entityPeerLeaseRoute(entity, hostServices),
      entityPeerPinRoute(entity, hostServices),
      entityPeerMembershipRoute(entity, hostServices),
      entityPeerMachineSetupRoute(entity, hostServices),
      entityPeerModelStreamRoute(entity, hostServices),
      entityPeerTtsSynthesizeRoute(entity, hostServices),
      entityPeerSnapshotRoute(entity, hostServices),
      entityPeerChangesRoute(entity, hostServices),
      entityPeerMergeOfflineRoute(entity, hostServices),
      entityPeerChangesSinceRoute(entity, hostServices),
      entityPeerActivateRoute(entity, hostServices),
      entityPeerDeactivateRoute(entity, hostServices),
      entityPeerSecretHandoffPrepareRoute(entity, hostServices),
      entityPeerSecretHandoffRoute(entity, hostServices),
      entityPeerDeviceIdentityRoute(hostServices),
      entityPeerEnrollDeviceRoute(entity, hostServices),
      entityPeerCompletePairingRoute(entity, hostServices),
      entityAuditRoute(hostServices),
      ...(Option.isSome(providerSync)
        ? [
            providerSyncPeerPrepareRoute(providerSync.value),
            providerSyncPeerApplyRoute(providerSync.value),
            providerSyncPeerRequestRoute,
            providerSyncPeerRequestInstanceRoute(providerSync.value),
            providerSyncPeerGatherRoute(providerSync.value),
          ]
        : []),
    );
  }),
);

type TessRuntimeRouteServices =
  | TessRuntimeService.TessRuntimeService
  | TessMemoryService.TessMemoryService
  | TessProactiveService.TessProactiveService
  | TessProfileService.TessProfileService
  | TessLiveAwarenessService.TessLiveAwarenessService
  | TessSessionArchiveService.TessSessionArchiveService
  | TessContextService.TessContextService
  | TessIntentDecisionService.TessIntentDecisionService;

// Runtime routes use services inside request handlers. This middleware captures the long-lived
// service implementations while the router is built and then supplies them to each request, so the
// server does not rebuild Tess per request or require request-time services from its caller.
const tessRuntimeMiddleware = HttpRouter.middleware<{
  provides: TessRuntimeRouteServices;
}>()(
  Effect.gen(function* () {
    const context = yield* Effect.context<TessRuntimeRouteServices>();
    const entity = yield* Effect.serviceOption(TessEntityServiceModule.TessEntityService);
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    return (
      effect: Effect.Effect<
        HttpServerResponse.HttpServerResponse,
        Types.unhandled,
        TessRuntimeRouteServices
      >,
    ): Effect.Effect<
      HttpServerResponse.HttpServerResponse,
      Types.unhandled,
      HttpServerRequest.HttpServerRequest
    > =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const path = request.url.split("?", 1)[0];
        if (
          Option.isSome(entity) &&
          request.method !== "GET" &&
          request.method !== "HEAD" &&
          path !== TESS_RUNTIME_CONTEXT_PREVIEW_PATH &&
          path !== TESS_RUNTIME_INTENT_PATH
        ) {
          const status = yield* entity.value.getStatus.pipe(Effect.option);
          if (Option.isNone(status) || status.value.localRole !== "active") {
            const session = yield* auth.authenticateHttpRequest(request).pipe(Effect.option);
            if (Option.isSome(session)) {
              return refusal(
                409,
                "not_active",
                "This Tess replica is read-only until it holds the write lease.",
              );
            }
          }
        }
        return yield* Effect.provideContext(effect, context);
      });
  }),
).layer;

const connectorRefusal = (error: TessConnectorService.TessConnectorError) =>
  HttpServerResponse.jsonUnsafe(
    { error: error.code, detail: error.detail },
    {
      status:
        error.code === "connector_unknown"
          ? 404
          : error.code === "invalid_request" || error.code === "invalid_transport"
            ? 400
            : error.code === "settings_failed" || error.code === "credentials_unresolved"
              ? 500
              : 409,
      headers: NO_STORE,
    },
  );

const connectorMutationResponse = Effect.fn("http.tess.connectorMutationResponse")(function* (
  mutate: Effect.Effect<
    import("@t3tools/contracts").TessConnectorSummary,
    TessConnectorService.TessConnectorError
  >,
) {
  const connectors = yield* TessConnectorService.TessConnectorService;
  return yield* mutate.pipe(
    Effect.zipWith(connectors.list, (connector, all) =>
      HttpServerResponse.jsonUnsafe({ connector, connectors: all }, { headers: NO_STORE }),
    ),
    Effect.catch((error) => Effect.succeed(connectorRefusal(error))),
  );
});

const connectorRoutes = Layer.mergeAll(
  HttpRouter.add(
    "GET",
    TESS_RUNTIME_CONNECTORS_PATH,
    Effect.gen(function* () {
      const refused = yield* admitRead;
      if (refused) return refused;
      const connectors = yield* TessConnectorService.TessConnectorService;
      return yield* Effect.all({ connectors: connectors.list, catalog: connectors.catalog }).pipe(
        Effect.map((body) => HttpServerResponse.jsonUnsafe(body, { headers: NO_STORE })),
        Effect.catch((error) => Effect.succeed(connectorRefusal(error))),
      );
    }),
  ),
  HttpRouter.add(
    "POST",
    TESS_RUNTIME_CONNECTORS_PATH,
    Effect.gen(function* () {
      const refused = yield* admitSettingsChange;
      if (refused) return refused;
      const body = yield* readBody(decodeConnectorAdd);
      if (body === undefined) return invalidBody("invalid_request");
      const connectors = yield* TessConnectorService.TessConnectorService;
      return yield* connectorMutationResponse(connectors.add(body));
    }),
  ),
  HttpRouter.add(
    "POST",
    TESS_RUNTIME_CONNECTOR_AUTHORIZE_PATH,
    Effect.gen(function* () {
      const refused = yield* admitSettingsChange;
      if (refused) return refused;
      const body = yield* readBody(decodeConnectorAuthorize);
      if (body === undefined) return invalidBody("invalid_request");
      const connectors = yield* TessConnectorService.TessConnectorService;
      return yield* connectorMutationResponse(connectors.authorize(body.id, body.secrets));
    }),
  ),
  HttpRouter.add(
    "POST",
    TESS_RUNTIME_CONNECTOR_SCOPE_PATH,
    Effect.gen(function* () {
      const refused = yield* admitSettingsChange;
      if (refused) return refused;
      const body = yield* readBody(decodeConnectorScope);
      if (body === undefined) return invalidBody("invalid_request");
      const connectors = yield* TessConnectorService.TessConnectorService;
      return yield* connectorMutationResponse(connectors.updateScope(body));
    }),
  ),
  HttpRouter.add(
    "POST",
    TESS_RUNTIME_CONNECTOR_ENABLED_PATH,
    Effect.gen(function* () {
      const refused = yield* admitSettingsChange;
      if (refused) return refused;
      const body = yield* readBody(decodeConnectorEnabled);
      if (body === undefined) return invalidBody("invalid_request");
      const connectors = yield* TessConnectorService.TessConnectorService;
      return yield* connectorMutationResponse(connectors.setEnabled(body.id, body.enabled));
    }),
  ),
  HttpRouter.add(
    "POST",
    TESS_RUNTIME_CONNECTOR_REMOVE_PATH,
    Effect.gen(function* () {
      const refused = yield* admitSettingsChange;
      if (refused) return refused;
      const body = yield* readBody(decodeConnectorRemove);
      if (body === undefined) return invalidBody("invalid_request");
      const connectors = yield* TessConnectorService.TessConnectorService;
      return yield* connectorMutationResponse(connectors.remove(body.id));
    }),
  ),
  HttpRouter.add(
    "GET",
    TESS_RUNTIME_CONNECTORS_EVENTS_PATH,
    Effect.gen(function* () {
      const refused = yield* admitRead;
      if (refused) return refused;
      const connectors = yield* TessConnectorService.TessConnectorService;
      return eventStreamResponse(connectors.events, encodeConnectorEvent);
    }),
  ),
);

const runtimeRoutes = Layer.mergeAll(
  statusRoute,
  turnRoute,
  policyRoute,
  callingDeviceRoute,
  confirmRoute,
  abortRoute,
  resetRoute,
  tracesRoute,
  maintainRoute,
  respondRoute,
  sessionEventsRoute,
  memoryListRoute,
  memorySaveRoute,
  memoryEditRoute,
  memoryCorrectRoute,
  memoryPinRoute,
  memoryForgetRoute,
  memoryExportRoute,
  capabilitiesRoute,
  memoryEventsRoute,
  personalMemoryGetRoute,
  personalMemoryActionRoute,
  personalMemoryEventsRoute,
  dreamsGetRoute,
  dreamsActionRoute,
  dreamsEventsRoute,
  dreamSettingsGetRoute,
  dreamSettingsPostRoute,
  intentRoute,
  proactiveListRoute,
  proactiveEvaluateRoute,
  proactiveActionRoute("dismiss", TESS_RUNTIME_PROACTIVE_DISMISS_PATH),
  proactiveActionRoute("restore", TESS_RUNTIME_PROACTIVE_RESTORE_PATH),
  proactiveEventsRoute,
  profileGetRoute,
  profileUpdateRoute,
  profileResetRoute,
  profileEventsRoute,
  liveStateRoute,
  liveEnabledRoute,
  liveActionRoute("dismiss", TESS_RUNTIME_LIVE_DISMISS_PATH),
  liveActionRoute("restore", TESS_RUNTIME_LIVE_RESTORE_PATH),
  liveEventsRoute,
  sessionArchiveListRoute,
  sessionArchiveReadRoute,
  sessionArchiveDeleteRoute,
  sessionArchiveEventsRoute,
  sessionArchivePinRoute,
  sessionArchiveCompactRoute,
  notificationsStateRoute,
  notificationsReadRoute,
  notificationsClearRoute,
  notificationsMuteRoute,
  notificationsParkRoute,
  notificationsEventsRoute,
  turnQueueStateRoute,
  turnQueueActionRoute,
  turnQueueEventsRoute,
  quarantineCreateRoute,
  quarantineListRoute,
  quarantineActionRoute,
  quarantineEventsRoute,
  eraseRoute,
  tombstonesRoute,
  erasureEventsRoute,
  activityStatusRoute,
  activityListRoute,
  activityPauseRoute,
  activityResumeRoute,
  activityExcludeRoute,
  activityIncludeRoute,
  activityDeleteRoute,
  activityDeepLookRoute,
  activityRollupRoute,
  activityEventsRoute,
  contextPreviewRoute,
  rsiStatusRoute,
  rsiCycleRoute,
  rsiApprovalPageRoute,
  rsiApprovalDecisionRoute,
  rsiKillSwitchRoute,
  rsiRollbackRoute,
  rsiCapabilitiesRoute,
  rsiEventsRoute,
  brainRoutes,
  connectorRoutes,
).pipe(Layer.provide(tessRuntimeMiddleware));

/** Tess's fast server-side agent runtime: status, turns as server-sent events, confirmations. */
export const layer = Layer.mergeAll(runtimeRoutes, entityRoutes);
