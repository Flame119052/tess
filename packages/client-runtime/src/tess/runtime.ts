import {
  TESS_MIND_APPRAISE_PATH,
  TESS_MIND_CONTEXT_PREVIEW_PATH,
  TESS_MIND_DREAM_PATH,
  TESS_MIND_EVENTS_PATH,
  TESS_MIND_EXPRESSIVENESS_PATH,
  TESS_MIND_GRAPH_PATH,
  TESS_MIND_PERSONA_PATH,
  TESS_MIND_REVIEW_DECISION_PATH,
  TESS_MIND_REVIEWS_PATH,
  TESS_MIND_ROLES_PATH,
  TESS_MIND_LOCAL_MODELS_PATH,
  TESS_MIND_SCENE_DECISIONS_PATH,
  TESS_MIND_SCENE_THRESHOLDS_PATH,
  TESS_MIND_SCENE_TOLERANCE_PATH,
  TESS_MIND_SEARCH_PATH,
  TESS_MIND_SETTINGS_PATH,
  TESS_MIND_SKILL_RETIRE_PATH,
  TESS_MIND_SKILLS_PATH,
  TESS_MIND_TRAIT_DECISION_PATH,
  TESS_MIND_TRAITS_PATH,
  TESS_MIND_VOICE_AFFECT_PATH,
  TESS_MIND_WEEKLY_PATH,
  TESS_HOME_RESTORE_PATH,
  TESS_HOME_STATUS_PATH,
  TESS_HOME_TIDY_PATH,
  TESS_RSI_APPROVAL_DECISION_PATH,
  TESS_RSI_APPROVAL_PAGE_PATH,
  TESS_RSI_CYCLE_PATH,
  TESS_RSI_KILL_SWITCH_PATH,
  TESS_RSI_ROLLBACK_PATH,
  type TessRsiApprovalDecisionRequest,
  type TessRsiApprovalDecisionResponse,
  type TessRsiApprovalPage,
  type TessRsiKillSwitchRequest,
  type TessRsiKillSwitchResponse,
  type TessRsiRollbackRequest,
  type TessRsiRollbackResponse,
  type TessRsiStartCycleRequest,
  type TessRsiStartCycleResponse,
  TessMindEvent,
  type TessMindAppraiseRequest,
  type TessMindContextPreview,
  type TessMindContextPreviewRequest,
  type TessMindDreamRequest,
  type TessMindDreamResult,
  type TessMindExpressivenessRequest,
  type TessMindGraphRequest,
  type TessMindGraphResponse,
  type TessMindMoodReading,
  type TessMindPersona,
  type TessMindReviewDecisionRequest,
  type TessMindReviewEntry,
  type TessMindReviewStatus,
  type TessMindRoles,
  type TessMindRolesUpdateRequest,
  type TessMindSearchRequest,
  type TessMindSearchResponse,
  type TessMindSettings,
  type TessMindSettingsUpdateRequest,
  type TessMindLocalModelsResponse,
  type TessSceneDecisionRecordRequest,
  type TessSceneDecisionRecordResponse,
  type TessSceneThresholds,
  type TessSceneToleranceResponse,
  type TessSceneState,
  type TessMindSkill,
  type TessMindSkillRetireRequest,
  type TessMindTrait,
  type TessMindTraitDecisionRequest,
  type TessMindVoiceAffectRequest,
  type TessMindWeeklyPage,
  type TessHomeStatus,
  type TessTidyRestoreRequest,
  DEFAULT_TESS_SESSION_ID,
  TESS_ENTITY_AUTH_CHALLENGE_PATH,
  TESS_ENTITY_EVENTS_PATH,
  TESS_ENTITY_HOSTS_PATH,
  TESS_ENTITY_LOG_PATH,
  TESS_ENTITY_MOVE_PATH,
  TESS_ENTITY_PIN_PATH,
  TESS_CALLER_DEVICES_EVENTS_PATH,
  TESS_CALLER_DEVICES_GRANT_PATH,
  TESS_CALLER_DEVICES_PATH,
  TESS_CALLER_DEVICES_REVOKE_PATH,
  TESS_CALLER_DEVICES_STOP_PATH,
  TESS_ENTITY_STATUS_PATH,
  TESS_RUNTIME_ABORT_PATH,
  TESS_RUNTIME_ACTIVITY_PATH,
  TESS_RUNTIME_ACTIVITY_LIST_PATH,
  TESS_RUNTIME_ACTIVITY_PAUSE_PATH,
  TESS_RUNTIME_ACTIVITY_ENABLED_PATH,
  TESS_RUNTIME_ACTIVITY_RESUME_PATH,
  TESS_RUNTIME_ACTIVITY_EXCLUDE_PATH,
  TESS_RUNTIME_ACTIVITY_INCLUDE_PATH,
  TESS_RUNTIME_ACTIVITY_RETENTION_PATH,
  TESS_RUNTIME_ACTIVITY_DELETE_PATH,
  TESS_RUNTIME_ACTIVITY_DEEP_LOOK_PATH,
  TESS_RUNTIME_ACTIVITY_ROLLUP_PATH,
  TESS_RUNTIME_ACTIVITY_EVENTS_PATH,
  TESS_RUNTIME_CONFIRM_PATH,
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
  TESS_RUNTIME_POLICY_PATH,
  TESS_RUNTIME_PROFILE_EVENTS_PATH,
  TESS_RUNTIME_PROFILE_PATH,
  TESS_RUNTIME_PROFILE_RESET_PATH,
  TESS_RUNTIME_PROACTIVE_DISMISS_PATH,
  TESS_RUNTIME_PROACTIVE_EVALUATE_PATH,
  TESS_RUNTIME_PROACTIVE_EVENTS_PATH,
  TESS_RUNTIME_PROACTIVE_RESTORE_PATH,
  TESS_RUNTIME_PROACTIVE_SUGGESTIONS_PATH,
  TESS_RUNTIME_BRAIN_PATH,
  TESS_RUNTIME_CONNECTOR_REMOVE_PATH,
  TESS_RUNTIME_CONNECTOR_ENABLED_PATH,
  TESS_RUNTIME_CONNECTOR_SCOPE_PATH,
  TESS_RUNTIME_CONNECTOR_AUTHORIZE_PATH,
  TESS_RUNTIME_CONNECTORS_EVENTS_PATH,
  TESS_RUNTIME_CONNECTORS_PATH,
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
  TESS_RUNTIME_STATUS_PATH,
  TESS_RUNTIME_RESET_PATH,
  TESS_RUNTIME_ROLE_MODELS_PATH,
  TESS_RUNTIME_TRACES_PATH,
  TESS_RUNTIME_TURN_PATH,
  TessActivityEvent,
  TessCallerDeviceEvent,
  type TessCallerDeviceGrantRequest,
  type TessCallerDeviceRevokeRequest,
  TessCallerDeviceState,
  TessEntityEvent,
  type TessEntityAuthChallenge,
  type TessEntityAuthChallengeRequest,
  TessEntityHostsResponse,
  TessEntityLogResponse,
  TessEntityMoveResponse,
  TessEntityPinResponse,
  TessEntityStatus,
  type TessEntityClientFollow,
  type TessEntityMoveRequest,
  type TessEntityPinRequest,
  TessLiveActivityEvent,
  TessMemoryEvent,
  TessPersonalMemoryEvent,
  TessDreamEvent,
  TessProactiveEvent,
  TessProfileEvent,
  TessConnectorEvent,
  TessRuntimeSessionEvent,
  TessSessionArchiveEvent,
  TessRuntimeStreamEvent,
  TessNotificationEvent,
  TessTurnQueueEvent,
  TessOverheardEvent,
  TessErasureEvent,
  type TessActivityAppRuleRequest,
  type TessActivityDeepLookRequest,
  type TessActivityDeepLookResponse,
  type TessActivityDeleteRequest,
  type TessActivityDeleteResponse,
  type TessActivityEnabledRequest,
  type TessActivityListRequest,
  type TessActivityListResponse,
  type TessActivityPauseRequest,
  type TessActivityRetentionRequest,
  type TessActivityRollupResponse,
  type TessActivityStatusResponse,
  type TessIntentDecisionRequest,
  type TessIntentDecisionResponse,
  type TessMemoryEditRequest,
  type TessMemoryCorrectRequest,
  type TessMemoryForgetRequest,
  type TessMemoryForgetResponse,
  type TessMemoryListResponse,
  type TessMemoryMutationResponse,
  type TessMemoryPinRequest,
  type TessMemorySaveRequest,
  type TessPersonalMemoryAction,
  type TessPersonalMemoryState,
  type TessDreamAction,
  type TessDreamSummary,
  type TessDreamJournal,
  type TessDreamSettings,
  type TessDreamControlState,
  type TessContextPreviewRequest,
  type TessContextPreviewResponse,
  type TessLiveActivityActionResponse,
  type TessLiveActivityStateResponse,
  type TessMemorySaveResponse,
  type TessMemoryExportResponse,
  type TessRuntimeCapabilitiesResponse,
  type TessDreamActionResponse,
  type TessProfileResponse,
  type TessProfileUpdateRequest,
  type TessProactiveEvaluateRequest,
  type TessProactiveEvaluateResponse,
  type TessProactiveSuggestionActionResponse,
  type TessProactiveSuggestionsResponse,
  type TessRuntimeAbortResponse,
  type TessConnectorScopeRequest,
  type TessConnectorRemoveRequest,
  type TessConnectorMutationResponse,
  type TessConnectorListResponse,
  type TessConnectorEnabledRequest,
  type TessConnectorAuthorizeRequest,
  type TessConnectorAddRequest,
  type TessRuntimeBrainCatalog,
  type TessRuntimeBrainSelection,
  type TessRuntimeConfirmRequest,
  type TessRuntimeConfirmResponse,
  type TessRuntimeRiskPolicyResponse,
  type TessRuntimeResetRequest,
  type TessRuntimeResetResponse,
  type TessRuntimeTracesResponse,
  type TessRuntimeSessionMaintainRequest,
  type TessRuntimeSessionMaintainResponse,
  type TessRuntimeSessionRespondRequest,
  type TessRuntimeSessionRespondResponse,
  type TessRuntimeRoleModelOverrideRole,
  type TessRuntimeSetRoleModelRequest,
  type TessRuntimeStatus,
  TessRuntimeTurnHttpRequest,
  type TessSessionArchiveDeleteRequest,
  type TessSessionArchiveDeleteResponse,
  type TessSessionArchiveListResponse,
  type TessSessionArchiveReadResponse,
  type TessSessionArchivePinRequest,
  type TessSessionArchivePinResponse,
  type TessSessionArchiveCompactResponse,
  type TessNotificationQueueResponse,
  type TessVoiceParkRequest,
  type TessVoiceParkResponse,
  type TessTurnQueueStateResponse,
  type TessTurnQueueActionRequest,
  type TessOverheardListResponse,
  type TessOverheardActionRequest,
  type TessOverheardQuarantineRequest,
  type TessOverheardItem,
  type TessEraseRequest,
  type TessEraseResponse,
  type TessErasureTombstonesResponse,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { PreparedConnection } from "../connection/model.ts";
import { createTessSseParser } from "./sse.ts";

/**
 * A fast-runtime call that did not produce a turn. Callers treat every one of these as a reason to
 * fall back to the thread path, so they stay quiet rather than reaching the user.
 */
export class TessRuntimeClientError extends Schema.TaggedError<
  TessRuntimeClientError,
  { readonly brand: unique symbol }
>()("TessRuntimeClientError", {
  code: Schema.Literals([
    "unsupported_authorization",
    "unreachable",
    "rejected",
    "stream_unavailable",
    "invalid_response",
  ]),
  detail: Schema.String,
  status: Schema.optional(Schema.Int),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.detail;
  }
}

export type TessRuntimeClientErrorCode = TessRuntimeClientError["code"];

const isTessRuntimeClientError = Schema.is(TessRuntimeClientError);
const encodeTurnRequest = Schema.encodeSync(Schema.fromJsonString(TessRuntimeTurnHttpRequest));
const decodeEvent = Schema.decodeUnknownOption(Schema.fromJsonString(TessRuntimeStreamEvent));
const decodeSessionEvent = Schema.decodeUnknownOption(
  Schema.fromJsonString(TessRuntimeSessionEvent),
);
const decodeProactiveEvent = Schema.decodeUnknownOption(Schema.fromJsonString(TessProactiveEvent));
const decodeMemoryEvent = Schema.decodeUnknownOption(Schema.fromJsonString(TessMemoryEvent));
const decodeProfileEvent = Schema.decodeUnknownOption(Schema.fromJsonString(TessProfileEvent));
const decodePersonalMemoryEvent = Schema.decodeUnknownOption(
  Schema.fromJsonString(TessPersonalMemoryEvent),
);
const decodeDreamEvent = Schema.decodeUnknownOption(Schema.fromJsonString(TessDreamEvent));
const decodeLiveEvent = Schema.decodeUnknownOption(Schema.fromJsonString(TessLiveActivityEvent));
const decodeActivityEvent = Schema.decodeUnknownOption(Schema.fromJsonString(TessActivityEvent));
const decodeArchiveEvent = Schema.decodeUnknownOption(
  Schema.fromJsonString(TessSessionArchiveEvent),
);
const decodeNotificationEvent = Schema.decodeUnknownOption(
  Schema.fromJsonString(TessNotificationEvent),
);
const decodeTurnQueueEvent = Schema.decodeUnknownOption(Schema.fromJsonString(TessTurnQueueEvent));
const decodeOverheardEvent = Schema.decodeUnknownOption(Schema.fromJsonString(TessOverheardEvent));
const decodeErasureEvent = Schema.decodeUnknownOption(Schema.fromJsonString(TessErasureEvent));
const decodeEntityEvent = Schema.decodeUnknownOption(Schema.fromJsonString(TessEntityEvent));

const decodeEntityPayload =
  <A>(decode: (input: unknown) => A) =>
  (value: unknown): A => {
    try {
      return decode(value);
    } catch (cause) {
      throw new TessRuntimeClientError({
        code: "invalid_response",
        detail: "The Tess entity route sent a response that did not match its contract.",
        cause,
      });
    }
  };

const decodeEntityStatusResponse = decodeEntityPayload(Schema.decodeUnknownSync(TessEntityStatus));
const decodeEntityHostsResponse = decodeEntityPayload(
  Schema.decodeUnknownSync(TessEntityHostsResponse),
);
const decodeEntityMoveResponse = decodeEntityPayload(
  Schema.decodeUnknownSync(TessEntityMoveResponse),
);
const decodeEntityPinResponse = decodeEntityPayload(
  Schema.decodeUnknownSync(TessEntityPinResponse),
);
const decodeEntityLogResponse = decodeEntityPayload(
  Schema.decodeUnknownSync(TessEntityLogResponse),
);
const decodeCallerDeviceState = decodeEntityPayload(
  Schema.decodeUnknownSync(TessCallerDeviceState),
);
const decodeCallerDeviceStop = decodeEntityPayload(
  Schema.decodeUnknownSync(Schema.Struct({ stopped: Schema.Boolean })),
);
const decodeCallerDeviceEvent = Schema.decodeUnknownOption(
  Schema.fromJsonString(TessCallerDeviceEvent),
);
const decodeConnectorEvent = Schema.decodeUnknownOption(Schema.fromJsonString(TessConnectorEvent));

type Fetch = typeof globalThis.fetch;

const urlFor = (prepared: PreparedConnection, path: string): string =>
  new URL(path, prepared.httpBaseUrl).toString();

/**
 * The runtime route authenticates the way the rest of `/api` does. A DPoP session would need a
 * signed URL, so it declines here and the caller keeps using its thread.
 */
const requestInitFor = (prepared: PreparedConnection): RequestInit => {
  const authorization = prepared.httpAuthorization;
  if (authorization === null) {
    // The desktop and local web clients sign in with a cookie on the same site.
    return { credentials: "include" };
  }
  if (authorization._tag === "Bearer") {
    return {
      credentials: "same-origin",
      headers: { authorization: `Bearer ${authorization.token}` },
    };
  }
  throw new TessRuntimeClientError({
    code: "unsupported_authorization",
    detail: "The Tess fast runtime needs a bearer session.",
  });
};

const call = async (
  prepared: PreparedConnection,
  path: string,
  init: RequestInit,
  fetchFn: Fetch,
): Promise<unknown> => {
  const requestInit = { ...requestInitFor(prepared), ...init };
  let response: Response;
  try {
    response = await fetchFn(urlFor(prepared, path), requestInit);
  } catch (cause) {
    throw new TessRuntimeClientError({
      code: "unreachable",
      detail: "Could not reach the Tess fast runtime.",
      cause,
    });
  }
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    let detail = `The Tess fast runtime answered ${response.status}.`;
    try {
      const body = JSON.parse(text) as { readonly detail?: unknown; readonly error?: unknown };
      if (typeof body.detail === "string" && body.detail.length > 0) detail = body.detail;
      else if (typeof body.error === "string" && body.error.length > 0) detail = body.error;
    } catch {
      // A proxy or server failure page is still just the rejected response above.
    }
    throw new TessRuntimeClientError({
      code: "rejected",
      detail,
      status: response.status,
    });
  }
  const text = await response.text();
  if (text.trim().length === 0) return {};
  try {
    return JSON.parse(text) as unknown;
  } catch (cause) {
    throw new TessRuntimeClientError({
      code: "invalid_response",
      detail: "The Tess fast runtime sent invalid JSON.",
      status: response.status,
      cause,
    });
  }
};

const postJson = (
  prepared: PreparedConnection,
  path: string,
  body: unknown,
  fetchFn: Fetch,
): Promise<unknown> =>
  call(
    prepared,
    path,
    {
      method: "POST",
      // Merged, not replaced: a POST still carries the session's authorization.
      headers: { ...requestInitFor(prepared).headers, "content-type": "application/json" },
      body: JSON.stringify(body),
    },
    fetchFn,
  );

export const getTessRuntimeStatus = (
  prepared: PreparedConnection,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessRuntimeStatus> =>
  call(
    prepared,
    TESS_RUNTIME_STATUS_PATH,
    { method: "GET" },
    fetchFn,
  ) as Promise<TessRuntimeStatus>;

export const getTessRuntimeRiskPolicy = (
  prepared: PreparedConnection,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessRuntimeRiskPolicyResponse> =>
  call(
    prepared,
    TESS_RUNTIME_POLICY_PATH,
    { method: "GET" },
    fetchFn,
  ) as Promise<TessRuntimeRiskPolicyResponse>;
/** Reads Tess's effective brain and every connected provider/model the brain picker may offer. */
export const getTessRuntimeBrain = (
  prepared: PreparedConnection,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessRuntimeBrainCatalog> =>
  call(
    prepared,
    TESS_RUNTIME_BRAIN_PATH,
    { method: "GET" },
    fetchFn,
  ) as Promise<TessRuntimeBrainCatalog>;

/** Saves Tess's brain. Choosing an API-key mode again is the way back out of subscription mode. */
export const setTessRuntimeBrain = (
  prepared: PreparedConnection,
  selection: TessRuntimeBrainSelection,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessRuntimeBrainCatalog> =>
  postJson(
    prepared,
    TESS_RUNTIME_BRAIN_PATH,
    selection,
    fetchFn,
  ) as Promise<TessRuntimeBrainCatalog>;

/** Saves one non-brain role override, or clears it when `selection` is null. */
export const setTessRuntimeRoleModel = (
  prepared: PreparedConnection,
  request: TessRuntimeSetRoleModelRequest,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessRuntimeBrainCatalog> =>
  postJson(
    prepared,
    TESS_RUNTIME_ROLE_MODELS_PATH,
    request,
    fetchFn,
  ) as Promise<TessRuntimeBrainCatalog>;

/** Reverse action for a role override: the role follows Tess's brain again. */
export const clearTessRuntimeRoleModel = (
  prepared: PreparedConnection,
  role: TessRuntimeRoleModelOverrideRole,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessRuntimeBrainCatalog> =>
  setTessRuntimeRoleModel(prepared, { role, selection: null }, fetchFn);

export const confirmTessRuntimeAction = (
  prepared: PreparedConnection,
  request: TessRuntimeConfirmRequest,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessRuntimeConfirmResponse> =>
  postJson(
    prepared,
    TESS_RUNTIME_CONFIRM_PATH,
    request,
    fetchFn,
  ) as Promise<TessRuntimeConfirmResponse>;

export const requestTessEntityAuthChallenge = (
  prepared: PreparedConnection,
  request: TessEntityAuthChallengeRequest,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessEntityAuthChallenge> =>
  postJson(
    prepared,
    TESS_ENTITY_AUTH_CHALLENGE_PATH,
    request,
    fetchFn,
  ) as Promise<TessEntityAuthChallenge>;

export const abortTessRuntimeTurn = (
  prepared: PreparedConnection,
  sessionId: string = DEFAULT_TESS_SESSION_ID,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessRuntimeAbortResponse> =>
  postJson(
    prepared,
    TESS_RUNTIME_ABORT_PATH,
    { sessionId },
    fetchFn,
  ) as Promise<TessRuntimeAbortResponse>;

/** Reverse action for accumulated conversation context: clears one Tess session's history. */
export const resetTessRuntimeConversation = (
  prepared: PreparedConnection,
  request: TessRuntimeResetRequest = {},
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessRuntimeResetResponse> =>
  postJson(
    prepared,
    TESS_RUNTIME_RESET_PATH,
    request,
    fetchFn,
  ) as Promise<TessRuntimeResetResponse>;

/** Reads recent turn traces for audit/debug UI. `limit` follows the server's 1–500 bound. */
export const listTessRuntimeTraces = (
  prepared: PreparedConnection,
  limit?: number,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessRuntimeTracesResponse> =>
  call(
    prepared,
    limit === undefined
      ? TESS_RUNTIME_TRACES_PATH
      : `${TESS_RUNTIME_TRACES_PATH}?limit=${encodeURIComponent(String(limit))}`,
    { method: "GET" },
    fetchFn,
  ) as Promise<TessRuntimeTracesResponse>;

export interface TessRuntimeTurnStream {
  readonly events: AsyncIterable<TessRuntimeStreamEvent>;
  /** Barge-in: stops reading and asks the server to end the turn. */
  readonly abort: () => void;
}

async function* readEvents<Event>(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  decode: (payload: string) => Option.Option<Event>,
): AsyncGenerator<Event> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const parser = createTessSseParser();
  // An abort must release the pending read, or the turn's generator would wait on a dead socket.
  const onAbort = () => void reader.cancel().catch(() => undefined);
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    for (;;) {
      if (signal.aborted) return;
      const { done, value } = await reader.read();
      if (done) break;
      const payloads =
        value === undefined ? [] : parser.push(decoder.decode(value, { stream: true }));
      for (const payload of payloads) {
        const event = decode(payload);
        if (Option.isSome(event)) yield event.value;
      }
    }
    for (const payload of parser.flush()) {
      const event = decode(payload);
      if (Option.isSome(event)) yield event.value;
    }
  } catch (cause) {
    if (signal.aborted) return;
    throw new TessRuntimeClientError({
      code: "stream_unavailable",
      detail: "The Tess turn stream ended early.",
      cause,
    });
  } finally {
    signal.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
}

/**
 * Starts one fast-runtime turn and hands back its events as they arrive: sentences for speech,
 * tool calls for the HUD, and the confirmation pause a destructive action needs.
 */
export const streamTessRuntimeTurn = async (input: {
  readonly prepared: PreparedConnection;
  readonly request: TessRuntimeTurnHttpRequest;
  readonly signal?: AbortSignal;
  readonly fetch?: Fetch;
}): Promise<TessRuntimeTurnStream> => {
  const body = encodeTurnRequest(input.request);
  const fetchFn = input.fetch ?? globalThis.fetch;
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (input.signal?.aborted) controller.abort();
  input.signal?.addEventListener("abort", onAbort, { once: true });

  const requestInit = requestInitFor(input.prepared);
  let response: Response;
  try {
    response = await fetchFn(urlFor(input.prepared, TESS_RUNTIME_TURN_PATH), {
      ...requestInit,
      method: "POST",
      headers: { ...requestInit.headers, "content-type": "application/json" },
      body,
      signal: controller.signal,
    });
  } catch (cause) {
    input.signal?.removeEventListener("abort", onAbort);
    if (controller.signal.aborted) return { events: emptyEvents(), abort: () => {} };
    throw new TessRuntimeClientError({
      code: "unreachable",
      detail: "Could not reach the Tess fast runtime.",
      cause,
    });
  }

  if (!response.ok || response.body === null) {
    input.signal?.removeEventListener("abort", onAbort);
    throw new TessRuntimeClientError({
      code: "rejected",
      detail: `The Tess fast runtime answered ${response.status}.`,
      status: response.status,
    });
  }

  return {
    events: (async function* () {
      try {
        yield* readEvents(response.body!, controller.signal, decodeEvent);
      } finally {
        input.signal?.removeEventListener("abort", onAbort);
      }
    })(),
    abort: () => controller.abort(),
  };
};

async function* emptyEvents(): AsyncGenerator<TessRuntimeStreamEvent> {}

/**
 * "keep this session open" and "you can wrap up when idle": the owner pinning a session, or
 * releasing it back to the fifteen-minute idle window.
 */
export const maintainTessRuntimeSession = (
  prepared: PreparedConnection,
  request: TessRuntimeSessionMaintainRequest,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessRuntimeSessionMaintainResponse> =>
  postJson(
    prepared,
    TESS_RUNTIME_SESSION_MAINTAIN_PATH,
    request,
    fetchFn,
  ) as Promise<TessRuntimeSessionMaintainResponse>;

/**
 * Answers the end-of-session prompt. The voice client may post the decision outright or the words
 * it heard; the server reads a spoken answer with the same interpreter this package exports.
 */
export const respondToTessRuntimeSession = (
  prepared: PreparedConnection,
  request: TessRuntimeSessionRespondRequest,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessRuntimeSessionRespondResponse> =>
  postJson(
    prepared,
    TESS_RUNTIME_SESSION_RESPOND_PATH,
    request,
    fetchFn,
  ) as Promise<TessRuntimeSessionRespondResponse>;

/** Lists Tess-owned MCP connectors and the small catalog of supported first-time setup recipes. */
export const listTessRuntimeConnectors = (
  prepared: PreparedConnection,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessConnectorListResponse> =>
  call(
    prepared,
    TESS_RUNTIME_CONNECTORS_PATH,
    { method: "GET" },
    fetchFn,
  ) as Promise<TessConnectorListResponse>;

/** Adds a connector from the catalog or a custom stdio/HTTP MCP server definition. */
export const addTessRuntimeConnector = (
  prepared: PreparedConnection,
  request: TessConnectorAddRequest,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessConnectorMutationResponse> =>
  postJson(
    prepared,
    TESS_RUNTIME_CONNECTORS_PATH,
    request,
    fetchFn,
  ) as Promise<TessConnectorMutationResponse>;

/** Stores connector credentials as T3 secret values; secret material is never put in prompts. */
export const authorizeTessRuntimeConnector = (
  prepared: PreparedConnection,
  request: TessConnectorAuthorizeRequest,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessConnectorMutationResponse> =>
  postJson(
    prepared,
    TESS_RUNTIME_CONNECTOR_AUTHORIZE_PATH,
    request,
    fetchFn,
  ) as Promise<TessConnectorMutationResponse>;

/** Narrows or widens what a connector may expose; filesystem roots are part of that scope. */
export const updateTessRuntimeConnectorScope = (
  prepared: PreparedConnection,
  request: TessConnectorScopeRequest,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessConnectorMutationResponse> =>
  postJson(
    prepared,
    TESS_RUNTIME_CONNECTOR_SCOPE_PATH,
    request,
    fetchFn,
  ) as Promise<TessConnectorMutationResponse>;

/** Temporarily detaches a connector without deleting its credentials or scope. */
export const setTessRuntimeConnectorEnabled = (
  prepared: PreparedConnection,
  request: TessConnectorEnabledRequest,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessConnectorMutationResponse> =>
  postJson(
    prepared,
    TESS_RUNTIME_CONNECTOR_ENABLED_PATH,
    request,
    fetchFn,
  ) as Promise<TessConnectorMutationResponse>;

/** Reverse action for adding a connector: removes its configuration and stored credential reference. */
export const removeTessRuntimeConnector = (
  prepared: PreparedConnection,
  request: TessConnectorRemoveRequest,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessConnectorMutationResponse> =>
  postJson(
    prepared,
    TESS_RUNTIME_CONNECTOR_REMOVE_PATH,
    request,
    fetchFn,
  ) as Promise<TessConnectorMutationResponse>;

export interface TessRuntimeConnectorEventStream {
  readonly events: AsyncIterable<TessConnectorEvent>;
  readonly abort: () => void;
}

/** Connector lifecycle events for a management UI: added, updated, and removed. */
export const streamTessRuntimeConnectorEvents = async (input: {
  readonly prepared: PreparedConnection;
  readonly signal?: AbortSignal;
  readonly fetch?: Fetch;
}): Promise<TessRuntimeConnectorEventStream> => {
  const fetchFn = input.fetch ?? globalThis.fetch;
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (input.signal?.aborted) controller.abort();
  input.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const response = await fetchFn(urlFor(input.prepared, TESS_RUNTIME_CONNECTORS_EVENTS_PATH), {
      ...requestInitFor(input.prepared),
      method: "GET",
      signal: controller.signal,
    });
    if (!response.ok || response.body === null) {
      throw new TessRuntimeClientError({
        code: "rejected",
        detail: `The Tess fast runtime answered ${response.status}.`,
        status: response.status,
      });
    }
    return {
      events: (async function* () {
        yield* readEvents(response.body!, controller.signal, decodeConnectorEvent);
      })(),
      abort: () => controller.abort(),
    };
  } catch (cause) {
    input.signal?.removeEventListener("abort", onAbort);
    if (isTessRuntimeClientError(cause)) throw cause;
    if (controller.signal.aborted) return { events: emptyConnectorEvents(), abort: () => {} };
    throw new TessRuntimeClientError({
      code: "unreachable",
      detail: "Could not reach the Tess fast runtime.",
      cause,
    });
  }
};

async function* emptyConnectorEvents(): AsyncGenerator<TessConnectorEvent> {}

export interface TessRuntimeSessionEventStream {
  readonly events: AsyncIterable<TessRuntimeSessionEvent>;
  readonly abort: () => void;
}

/**
 * Holds the session lifecycle open between turns: the end-of-session prompt arrives here while the
 * owner is idle, and the close follows if the grace window passes with no answer.
 */
export const streamTessRuntimeSessionEvents = async (input: {
  readonly prepared: PreparedConnection;
  readonly signal?: AbortSignal;
  readonly fetch?: Fetch;
}): Promise<TessRuntimeSessionEventStream> => {
  const fetchFn = input.fetch ?? globalThis.fetch;
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (input.signal?.aborted) controller.abort();
  input.signal?.addEventListener("abort", onAbort, { once: true });

  const requestInit = requestInitFor(input.prepared);
  let response: Response;
  try {
    response = await fetchFn(urlFor(input.prepared, TESS_RUNTIME_SESSION_EVENTS_PATH), {
      ...requestInit,
      method: "GET",
      signal: controller.signal,
    });
  } catch (cause) {
    input.signal?.removeEventListener("abort", onAbort);
    if (controller.signal.aborted) return { events: emptySessionEvents(), abort: () => {} };
    throw new TessRuntimeClientError({
      code: "unreachable",
      detail: "Could not reach the Tess fast runtime.",
      cause,
    });
  }

  if (!response.ok || response.body === null) {
    input.signal?.removeEventListener("abort", onAbort);
    throw new TessRuntimeClientError({
      code: "rejected",
      detail: `The Tess fast runtime answered ${response.status}.`,
      status: response.status,
    });
  }

  return {
    events: (async function* () {
      try {
        yield* readEvents(response.body!, controller.signal, decodeSessionEvent);
      } finally {
        input.signal?.removeEventListener("abort", onAbort);
      }
    })(),
    abort: () => controller.abort(),
  };
};

async function* emptySessionEvents(): AsyncGenerator<TessRuntimeSessionEvent> {}

export const listTessRuntimeMemories = (
  prepared: PreparedConnection,
  input?: {
    readonly query?: string;
    readonly scope?: string;
    readonly limit?: number;
    readonly subject?: string;
    readonly includeSuperseded?: boolean;
    readonly includeArchived?: boolean;
  },
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessMemoryListResponse> => {
  const params = new URLSearchParams();
  if (input?.query) params.set("query", input.query);
  if (input?.scope) params.set("scope", input.scope);
  if (input?.limit !== undefined) params.set("limit", String(input.limit));
  if (input?.subject) params.set("subject", input.subject);
  if (input?.includeSuperseded) params.set("includeSuperseded", "true");
  if (input?.includeArchived) params.set("includeArchived", "true");
  const suffix = params.size > 0 ? `?${params.toString()}` : "";
  return call(
    prepared,
    `${TESS_RUNTIME_MEMORY_PATH}${suffix}`,
    { method: "GET" },
    fetchFn,
  ) as Promise<TessMemoryListResponse>;
};

export const exportTessRuntimeMemory = (
  prepared: PreparedConnection,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessMemoryExportResponse> =>
  call(
    prepared,
    TESS_RUNTIME_MEMORY_EXPORT_PATH,
    { method: "GET" },
    fetchFn,
  ) as Promise<TessMemoryExportResponse>;

export const getTessRuntimeCapabilities = (
  prepared: PreparedConnection,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessRuntimeCapabilitiesResponse> =>
  call(
    prepared,
    TESS_RUNTIME_CAPABILITIES_PATH,
    { method: "GET" },
    fetchFn,
  ) as Promise<TessRuntimeCapabilitiesResponse>;

export const saveTessRuntimeMemory = (
  prepared: PreparedConnection,
  request: TessMemorySaveRequest,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessMemorySaveResponse> =>
  postJson(prepared, TESS_RUNTIME_MEMORY_PATH, request, fetchFn) as Promise<TessMemorySaveResponse>;

export const editTessRuntimeMemory = (
  prepared: PreparedConnection,
  request: TessMemoryEditRequest,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessMemoryMutationResponse> =>
  postJson(
    prepared,
    TESS_RUNTIME_MEMORY_EDIT_PATH,
    request,
    fetchFn,
  ) as Promise<TessMemoryMutationResponse>;

export const pinTessRuntimeMemory = (
  prepared: PreparedConnection,
  request: TessMemoryPinRequest,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessMemoryMutationResponse> =>
  postJson(
    prepared,
    TESS_RUNTIME_MEMORY_PIN_PATH,
    request,
    fetchFn,
  ) as Promise<TessMemoryMutationResponse>;

export const correctTessRuntimeMemory = (
  prepared: PreparedConnection,
  request: TessMemoryCorrectRequest,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessMemorySaveResponse> =>
  postJson(
    prepared,
    TESS_RUNTIME_MEMORY_CORRECT_PATH,
    request,
    fetchFn,
  ) as Promise<TessMemorySaveResponse>;

/** Two-phase memory deletion. `selector: {type:"all"}` is the forget-everything path. */
export const forgetTessRuntimeMemory = (
  prepared: PreparedConnection,
  request: TessMemoryForgetRequest,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessMemoryForgetResponse> =>
  postJson(
    prepared,
    TESS_RUNTIME_MEMORY_FORGET_PATH,
    request,
    fetchFn,
  ) as Promise<TessMemoryForgetResponse>;

export const decideTessRuntimeIntent = (
  prepared: PreparedConnection,
  request: TessIntentDecisionRequest,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessIntentDecisionResponse> =>
  postJson(
    prepared,
    TESS_RUNTIME_INTENT_PATH,
    request,
    fetchFn,
  ) as Promise<TessIntentDecisionResponse>;

export const getTessPersonalMemory = (
  prepared: PreparedConnection,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessPersonalMemoryState> =>
  call(
    prepared,
    TESS_RUNTIME_PERSONAL_MEMORY_PATH,
    { method: "GET" },
    fetchFn,
  ) as Promise<TessPersonalMemoryState>;

export const getTessDreamSettings = (
  prepared: PreparedConnection,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessDreamControlState> =>
  call(
    prepared,
    TESS_RUNTIME_DREAM_SETTINGS_PATH,
    { method: "GET" },
    fetchFn,
  ) as Promise<TessDreamControlState>;
export const setTessDreamSettings = (
  prepared: PreparedConnection,
  settings: TessDreamSettings,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessDreamControlState> =>
  postJson(
    prepared,
    TESS_RUNTIME_DREAM_SETTINGS_PATH,
    settings,
    fetchFn,
  ) as Promise<TessDreamControlState>;

export const listTessDreams = (
  prepared: PreparedConnection,
  fetchFn: Fetch = globalThis.fetch,
): Promise<{ readonly dreams: ReadonlyArray<TessDreamSummary> }> =>
  call(prepared, TESS_RUNTIME_DREAMS_PATH, { method: "GET" }, fetchFn) as Promise<{
    readonly dreams: ReadonlyArray<TessDreamSummary>;
  }>;
export const getTessDream = (
  prepared: PreparedConnection,
  id: string,
  fetchFn: Fetch = globalThis.fetch,
): Promise<{ readonly dream: TessDreamJournal }> =>
  call(
    prepared,
    `${TESS_RUNTIME_DREAMS_PATH}?${new URLSearchParams({ id })}`,
    { method: "GET" },
    fetchFn,
  ) as Promise<{ readonly dream: TessDreamJournal }>;
export const actOnTessDream = (
  prepared: PreparedConnection,
  action: TessDreamAction,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessDreamActionResponse> =>
  postJson(prepared, TESS_RUNTIME_DREAMS_PATH, action, fetchFn) as Promise<TessDreamActionResponse>;

export const updateTessPersonalMemory = (
  prepared: PreparedConnection,
  action: TessPersonalMemoryAction,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessMemoryMutationResponse> =>
  postJson(
    prepared,
    TESS_RUNTIME_PERSONAL_MEMORY_PATH,
    action,
    fetchFn,
  ) as Promise<TessMemoryMutationResponse>;

export const evaluateTessRuntimeProactive = (
  prepared: PreparedConnection,
  request: TessProactiveEvaluateRequest,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessProactiveEvaluateResponse> =>
  postJson(
    prepared,
    TESS_RUNTIME_PROACTIVE_EVALUATE_PATH,
    request,
    fetchFn,
  ) as Promise<TessProactiveEvaluateResponse>;

export const listTessRuntimeProactiveSuggestions = (
  prepared: PreparedConnection,
  input?: { readonly includeDismissed?: boolean },
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessProactiveSuggestionsResponse> => {
  const suffix = input?.includeDismissed ? "?includeDismissed=true" : "";
  return call(
    prepared,
    `${TESS_RUNTIME_PROACTIVE_SUGGESTIONS_PATH}${suffix}`,
    { method: "GET" },
    fetchFn,
  ) as Promise<TessProactiveSuggestionsResponse>;
};

export const dismissTessRuntimeProactiveSuggestion = (
  prepared: PreparedConnection,
  suggestionId: string,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessProactiveSuggestionActionResponse> =>
  postJson(
    prepared,
    TESS_RUNTIME_PROACTIVE_DISMISS_PATH,
    { suggestionId },
    fetchFn,
  ) as Promise<TessProactiveSuggestionActionResponse>;

export const restoreTessRuntimeProactiveSuggestion = (
  prepared: PreparedConnection,
  suggestionId: string,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessProactiveSuggestionActionResponse> =>
  postJson(
    prepared,
    TESS_RUNTIME_PROACTIVE_RESTORE_PATH,
    { suggestionId },
    fetchFn,
  ) as Promise<TessProactiveSuggestionActionResponse>;

export interface TessRuntimeMemoryEventStream {
  readonly events: AsyncIterable<TessMemoryEvent>;
  readonly abort: () => void;
}

async function* emptyMemoryEvents(): AsyncGenerator<TessMemoryEvent> {}

export const streamTessRuntimeMemoryEvents = async (input: {
  readonly prepared: PreparedConnection;
  readonly signal?: AbortSignal;
  readonly fetch?: Fetch;
}): Promise<TessRuntimeMemoryEventStream> => {
  const fetchFn = input.fetch ?? globalThis.fetch;
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (input.signal?.aborted) controller.abort();
  input.signal?.addEventListener("abort", onAbort, { once: true });
  const requestInit = requestInitFor(input.prepared);
  let response: Response;
  try {
    response = await fetchFn(urlFor(input.prepared, TESS_RUNTIME_MEMORY_EVENTS_PATH), {
      ...requestInit,
      method: "GET",
      signal: controller.signal,
    });
  } catch (cause) {
    input.signal?.removeEventListener("abort", onAbort);
    if (controller.signal.aborted) return { events: emptyMemoryEvents(), abort: () => {} };
    throw new TessRuntimeClientError({
      code: "unreachable",
      detail: "Could not reach the Tess fast runtime.",
      cause,
    });
  }
  if (!response.ok || response.body === null) {
    input.signal?.removeEventListener("abort", onAbort);
    throw new TessRuntimeClientError({
      code: "rejected",
      detail: `The Tess fast runtime answered ${response.status}.`,
      status: response.status,
    });
  }
  return {
    events: (async function* () {
      try {
        yield* readEvents(response.body!, controller.signal, decodeMemoryEvent);
      } finally {
        input.signal?.removeEventListener("abort", onAbort);
      }
    })(),
    abort: () => controller.abort(),
  };
};

export interface TessRuntimeProactiveEventStream {
  readonly events: AsyncIterable<TessProactiveEvent>;
  readonly abort: () => void;
}

async function* emptyProactiveEvents(): AsyncGenerator<TessProactiveEvent> {}

export const streamTessRuntimeProactiveEvents = async (input: {
  readonly prepared: PreparedConnection;
  readonly signal?: AbortSignal;
  readonly fetch?: Fetch;
}): Promise<TessRuntimeProactiveEventStream> => {
  const fetchFn = input.fetch ?? globalThis.fetch;
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (input.signal?.aborted) controller.abort();
  input.signal?.addEventListener("abort", onAbort, { once: true });
  const requestInit = requestInitFor(input.prepared);
  let response: Response;
  try {
    response = await fetchFn(urlFor(input.prepared, TESS_RUNTIME_PROACTIVE_EVENTS_PATH), {
      ...requestInit,
      method: "GET",
      signal: controller.signal,
    });
  } catch (cause) {
    input.signal?.removeEventListener("abort", onAbort);
    if (controller.signal.aborted) return { events: emptyProactiveEvents(), abort: () => {} };
    throw new TessRuntimeClientError({
      code: "unreachable",
      detail: "Could not reach the Tess fast runtime.",
      cause,
    });
  }
  if (!response.ok || response.body === null) {
    input.signal?.removeEventListener("abort", onAbort);
    throw new TessRuntimeClientError({
      code: "rejected",
      detail: `The Tess fast runtime answered ${response.status}.`,
      status: response.status,
    });
  }
  return {
    events: (async function* () {
      try {
        yield* readEvents(response.body!, controller.signal, decodeProactiveEvent);
      } finally {
        input.signal?.removeEventListener("abort", onAbort);
      }
    })(),
    abort: () => controller.abort(),
  };
};

export const getTessRuntimeProfile = (
  prepared: PreparedConnection,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessProfileResponse> =>
  call(
    prepared,
    TESS_RUNTIME_PROFILE_PATH,
    { method: "GET" },
    fetchFn,
  ) as Promise<TessProfileResponse>;

export const updateTessRuntimeProfile = (
  prepared: PreparedConnection,
  request: TessProfileUpdateRequest,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessProfileResponse> =>
  postJson(prepared, TESS_RUNTIME_PROFILE_PATH, request, fetchFn) as Promise<TessProfileResponse>;

/** The reverse of profile edits and learning: clears the local owner profile back to empty. */
export const resetTessRuntimeProfile = (
  prepared: PreparedConnection,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessProfileResponse> =>
  postJson(prepared, TESS_RUNTIME_PROFILE_RESET_PATH, {}, fetchFn) as Promise<TessProfileResponse>;

export const getTessRuntimeLiveActivity = (
  prepared: PreparedConnection,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessLiveActivityStateResponse> =>
  call(
    prepared,
    TESS_RUNTIME_LIVE_PATH,
    { method: "GET" },
    fetchFn,
  ) as Promise<TessLiveActivityStateResponse>;

/** Live awareness is local and reversible; disabling it removes it from context, not from history. */
export const setTessRuntimeLiveActivityEnabled = (
  prepared: PreparedConnection,
  enabled: boolean,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessLiveActivityStateResponse> =>
  postJson(
    prepared,
    TESS_RUNTIME_LIVE_ENABLED_PATH,
    { enabled },
    fetchFn,
  ) as Promise<TessLiveActivityStateResponse>;

export const dismissTessRuntimeLiveActivity = (
  prepared: PreparedConnection,
  activityId: string,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessLiveActivityActionResponse> =>
  postJson(
    prepared,
    TESS_RUNTIME_LIVE_DISMISS_PATH,
    { activityId },
    fetchFn,
  ) as Promise<TessLiveActivityActionResponse>;

export const restoreTessRuntimeLiveActivity = (
  prepared: PreparedConnection,
  activityId: string,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessLiveActivityActionResponse> =>
  postJson(
    prepared,
    TESS_RUNTIME_LIVE_RESTORE_PATH,
    { activityId },
    fetchFn,
  ) as Promise<TessLiveActivityActionResponse>;

/** Shows exactly which memory, profile, thread, project and live context a turn would receive. */
export const previewTessRuntimeContext = (
  prepared: PreparedConnection,
  request: TessContextPreviewRequest,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessContextPreviewResponse> =>
  postJson(
    prepared,
    TESS_RUNTIME_CONTEXT_PREVIEW_PATH,
    request,
    fetchFn,
  ) as Promise<TessContextPreviewResponse>;

/** Lists Tess's own archived sessions. Lifecycle compaction preserves these on local disk. */
export const listTessRuntimeSessions = (
  prepared: PreparedConnection,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessSessionArchiveListResponse> =>
  call(
    prepared,
    TESS_RUNTIME_SESSIONS_PATH,
    { method: "GET" },
    fetchFn,
  ) as Promise<TessSessionArchiveListResponse>;

/** Reads one archived Tess session, including the complete transcript and turn traces. */
export const readTessRuntimeSession = (
  prepared: PreparedConnection,
  request: TessSessionArchiveDeleteRequest,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessSessionArchiveReadResponse> =>
  postJson(
    prepared,
    TESS_RUNTIME_SESSION_READ_PATH,
    request,
    fetchFn,
  ) as Promise<TessSessionArchiveReadResponse>;

/** The only deletion path for archived history: explicit, owner-triggered, and separate from lifecycle close. */
export const deleteTessRuntimeSession = (
  prepared: PreparedConnection,
  request: TessSessionArchiveDeleteRequest,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessSessionArchiveDeleteResponse> =>
  postJson(
    prepared,
    TESS_RUNTIME_SESSION_DELETE_PATH,
    request,
    fetchFn,
  ) as Promise<TessSessionArchiveDeleteResponse>;

/** Tess's local activity timeline and permission/degradation state. */
export const getTessRuntimeActivity = (
  prepared: PreparedConnection,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessActivityStatusResponse> =>
  call(
    prepared,
    TESS_RUNTIME_ACTIVITY_PATH,
    { method: "GET" },
    fetchFn,
  ) as Promise<TessActivityStatusResponse>;

export const listTessRuntimeActivity = (
  prepared: PreparedConnection,
  request: TessActivityListRequest = {},
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessActivityListResponse> =>
  postJson(
    prepared,
    TESS_RUNTIME_ACTIVITY_LIST_PATH,
    request,
    fetchFn,
  ) as Promise<TessActivityListResponse>;

/** Pause is a reverse action: it stops new samples without deleting the existing timeline. */
export const pauseTessRuntimeActivity = (
  prepared: PreparedConnection,
  request: TessActivityPauseRequest = {},
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessActivityStatusResponse> =>
  postJson(
    prepared,
    TESS_RUNTIME_ACTIVITY_PAUSE_PATH,
    request,
    fetchFn,
  ) as Promise<TessActivityStatusResponse>;

export const setTessRuntimeActivityEnabled = (
  prepared: PreparedConnection,
  request: TessActivityEnabledRequest,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessActivityStatusResponse> =>
  postJson(
    prepared,
    TESS_RUNTIME_ACTIVITY_ENABLED_PATH,
    request,
    fetchFn,
  ) as Promise<TessActivityStatusResponse>;

/** Shortening retention forgets older entries on the server right away. */
export const setTessRuntimeActivityRetentionDays = (
  prepared: PreparedConnection,
  request: TessActivityRetentionRequest,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessActivityStatusResponse> =>
  postJson(
    prepared,
    TESS_RUNTIME_ACTIVITY_RETENTION_PATH,
    request,
    fetchFn,
  ) as Promise<TessActivityStatusResponse>;

export const resumeTessRuntimeActivity = (
  prepared: PreparedConnection,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessActivityStatusResponse> =>
  postJson(
    prepared,
    TESS_RUNTIME_ACTIVITY_RESUME_PATH,
    {},
    fetchFn,
  ) as Promise<TessActivityStatusResponse>;

export const excludeTessRuntimeActivityApp = (
  prepared: PreparedConnection,
  request: TessActivityAppRuleRequest,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessActivityStatusResponse> =>
  postJson(
    prepared,
    TESS_RUNTIME_ACTIVITY_EXCLUDE_PATH,
    request,
    fetchFn,
  ) as Promise<TessActivityStatusResponse>;

/** Include reverses an app exclusion; it never restores entries already deleted. */
export const includeTessRuntimeActivityApp = (
  prepared: PreparedConnection,
  request: TessActivityAppRuleRequest,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessActivityStatusResponse> =>
  postJson(
    prepared,
    TESS_RUNTIME_ACTIVITY_INCLUDE_PATH,
    request,
    fetchFn,
  ) as Promise<TessActivityStatusResponse>;

/** Explicit owner deletion for a range, or for everything only when `all` is true. */
export const deleteTessRuntimeActivity = (
  prepared: PreparedConnection,
  request: TessActivityDeleteRequest,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessActivityDeleteResponse> =>
  postJson(
    prepared,
    TESS_RUNTIME_ACTIVITY_DELETE_PATH,
    request,
    fetchFn,
  ) as Promise<TessActivityDeleteResponse>;

/** On-demand deep capture. Nothing is kept unless `keep` is true. */
export const deepLookTessRuntimeActivity = (
  prepared: PreparedConnection,
  request: TessActivityDeepLookRequest,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessActivityDeepLookResponse> =>
  postJson(
    prepared,
    TESS_RUNTIME_ACTIVITY_DEEP_LOOK_PATH,
    request,
    fetchFn,
  ) as Promise<TessActivityDeepLookResponse>;

export const rollupTessRuntimeActivity = (
  prepared: PreparedConnection,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessActivityRollupResponse> =>
  postJson(
    prepared,
    TESS_RUNTIME_ACTIVITY_ROLLUP_PATH,
    {},
    fetchFn,
  ) as Promise<TessActivityRollupResponse>;

export const pinTessRuntimeSessionArchive = (
  prepared: PreparedConnection,
  request: TessSessionArchivePinRequest,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessSessionArchivePinResponse> =>
  postJson(
    prepared,
    TESS_RUNTIME_SESSION_PIN_PATH,
    request,
    fetchFn,
  ) as Promise<TessSessionArchivePinResponse>;

export const compactTessRuntimeSessionArchives = (
  prepared: PreparedConnection,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessSessionArchiveCompactResponse> =>
  postJson(
    prepared,
    TESS_RUNTIME_SESSION_COMPACT_PATH,
    {},
    fetchFn,
  ) as Promise<TessSessionArchiveCompactResponse>;

export const getTessRuntimeNotifications = (
  prepared: PreparedConnection,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessNotificationQueueResponse> =>
  call(
    prepared,
    TESS_RUNTIME_NOTIFICATIONS_PATH,
    { method: "GET" },
    fetchFn,
  ) as Promise<TessNotificationQueueResponse>;

export const markTessRuntimeNotificationsRead = (
  prepared: PreparedConnection,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessNotificationQueueResponse> =>
  postJson(
    prepared,
    TESS_RUNTIME_NOTIFICATIONS_PATH,
    {},
    fetchFn,
  ) as Promise<TessNotificationQueueResponse>;

export const parkTessVoiceNotification = (
  prepared: PreparedConnection,
  request: Req<typeof TessVoiceParkRequest>,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessVoiceParkResponse> =>
  postJson(
    prepared,
    TESS_RUNTIME_NOTIFICATIONS_PARK_PATH,
    request,
    fetchFn,
  ) as Promise<TessVoiceParkResponse>;

export const clearTessRuntimeNotifications = (
  prepared: PreparedConnection,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessNotificationQueueResponse> =>
  postJson(
    prepared,
    TESS_RUNTIME_NOTIFICATIONS_CLEAR_PATH,
    {},
    fetchFn,
  ) as Promise<TessNotificationQueueResponse>;

export const setTessRuntimeNotificationsMuted = (
  prepared: PreparedConnection,
  muted: boolean,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessNotificationQueueResponse> =>
  postJson(
    prepared,
    TESS_RUNTIME_NOTIFICATIONS_MUTE_PATH,
    { muted },
    fetchFn,
  ) as Promise<TessNotificationQueueResponse>;

export const getTessRuntimeTurnQueue = (
  prepared: PreparedConnection,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessTurnQueueStateResponse> =>
  call(
    prepared,
    TESS_RUNTIME_TURN_QUEUE_PATH,
    { method: "GET" },
    fetchFn,
  ) as Promise<TessTurnQueueStateResponse>;

export const actOnTessRuntimeTurnQueue = (
  prepared: PreparedConnection,
  request: TessTurnQueueActionRequest,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessTurnQueueStateResponse> =>
  postJson(
    prepared,
    TESS_RUNTIME_TURN_QUEUE_ACTION_PATH,
    request,
    fetchFn,
  ) as Promise<TessTurnQueueStateResponse>;

export const listTessRuntimeOverheard = (
  prepared: PreparedConnection,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessOverheardListResponse> =>
  call(
    prepared,
    TESS_RUNTIME_QUARANTINE_PATH,
    { method: "GET" },
    fetchFn,
  ) as Promise<TessOverheardListResponse>;

export const quarantineTessRuntimeOverheard = (
  prepared: PreparedConnection,
  request: TessOverheardQuarantineRequest,
  fetchFn: Fetch = globalThis.fetch,
): Promise<{ item: TessOverheardItem }> =>
  postJson(prepared, TESS_RUNTIME_QUARANTINE_PATH, request, fetchFn) as Promise<{
    item: TessOverheardItem;
  }>;

export const actOnTessRuntimeOverheard = (
  prepared: PreparedConnection,
  request: TessOverheardActionRequest,
  fetchFn: Fetch = globalThis.fetch,
): Promise<{ item: TessOverheardItem }> =>
  postJson(prepared, TESS_RUNTIME_QUARANTINE_ACTION_PATH, request, fetchFn) as Promise<{
    item: TessOverheardItem;
  }>;

export const eraseTessRuntimeIncident = (
  prepared: PreparedConnection,
  request: TessEraseRequest,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessEraseResponse> =>
  postJson(prepared, TESS_RUNTIME_ERASE_PATH, request, fetchFn) as Promise<TessEraseResponse>;

export const listTessRuntimeErasureTombstones = (
  prepared: PreparedConnection,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessErasureTombstonesResponse> =>
  call(
    prepared,
    TESS_RUNTIME_ERASE_TOMBSTONES_PATH,
    { method: "GET" },
    fetchFn,
  ) as Promise<TessErasureTombstonesResponse>;

interface TessRuntimeEventStream<Event> {
  readonly events: AsyncIterable<Event>;
  readonly abort: () => void;
}

async function* emptyTypedEvents<Event>(): AsyncGenerator<Event> {}

const openTessEventStream = async <Event>(input: {
  readonly prepared: PreparedConnection;
  readonly path: string;
  readonly decode: (payload: string) => Option.Option<Event>;
  readonly empty: () => AsyncGenerator<Event>;
  readonly signal?: AbortSignal;
  readonly fetch?: Fetch;
}): Promise<TessRuntimeEventStream<Event>> => {
  const fetchFn = input.fetch ?? globalThis.fetch;
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (input.signal?.aborted) controller.abort();
  input.signal?.addEventListener("abort", onAbort, { once: true });
  const requestInit = requestInitFor(input.prepared);
  let response: Response;
  try {
    response = await fetchFn(urlFor(input.prepared, input.path), {
      ...requestInit,
      method: "GET",
      signal: controller.signal,
    });
  } catch (cause) {
    input.signal?.removeEventListener("abort", onAbort);
    if (controller.signal.aborted) return { events: input.empty(), abort: () => {} };
    throw new TessRuntimeClientError({
      code: "unreachable",
      detail: "Could not reach the Tess fast runtime.",
      cause,
    });
  }
  if (!response.ok || response.body === null) {
    input.signal?.removeEventListener("abort", onAbort);
    throw new TessRuntimeClientError({
      code: "rejected",
      detail: `The Tess fast runtime answered ${response.status}.`,
      status: response.status,
    });
  }
  return {
    events: (async function* () {
      try {
        yield* readEvents(response.body!, controller.signal, input.decode);
      } finally {
        input.signal?.removeEventListener("abort", onAbort);
      }
    })(),
    abort: () => controller.abort(),
  };
};

export type TessRuntimeNotificationEventStream = TessRuntimeEventStream<TessNotificationEvent>;
export type TessRuntimeTurnQueueEventStream = TessRuntimeEventStream<TessTurnQueueEvent>;
export type TessRuntimeOverheardEventStream = TessRuntimeEventStream<TessOverheardEvent>;
export type TessRuntimeErasureEventStream = TessRuntimeEventStream<TessErasureEvent>;
export type TessRuntimeProfileEventStream = TessRuntimeEventStream<TessProfileEvent>;
export type TessPersonalMemoryEventStream = TessRuntimeEventStream<TessPersonalMemoryEvent>;
export type TessDreamEventStream = TessRuntimeEventStream<TessDreamEvent>;
export type TessRuntimeLiveActivityEventStream = TessRuntimeEventStream<TessLiveActivityEvent>;
export type TessRuntimeSessionArchiveEventStream = TessRuntimeEventStream<TessSessionArchiveEvent>;
export type TessRuntimeActivityEventStream = TessRuntimeEventStream<TessActivityEvent>;

export const streamTessRuntimeProfileEvents = (input: {
  readonly prepared: PreparedConnection;
  readonly signal?: AbortSignal;
  readonly fetch?: Fetch;
}): Promise<TessRuntimeProfileEventStream> =>
  openTessEventStream({
    ...input,
    path: TESS_RUNTIME_PROFILE_EVENTS_PATH,
    decode: decodeProfileEvent,
    empty: emptyTypedEvents<TessProfileEvent>,
  });

export const streamTessPersonalMemoryEvents = (input: {
  readonly prepared: PreparedConnection;
  readonly signal?: AbortSignal;
  readonly fetch?: Fetch;
}): Promise<TessPersonalMemoryEventStream> =>
  openTessEventStream({
    ...input,
    path: TESS_RUNTIME_PERSONAL_MEMORY_EVENTS_PATH,
    decode: decodePersonalMemoryEvent,
    empty: emptyTypedEvents<TessPersonalMemoryEvent>,
  });

export const streamTessDreamEvents = (input: {
  readonly prepared: PreparedConnection;
  readonly signal?: AbortSignal;
  readonly fetch?: Fetch;
}): Promise<TessDreamEventStream> =>
  openTessEventStream({
    ...input,
    path: TESS_RUNTIME_DREAMS_EVENTS_PATH,
    decode: decodeDreamEvent,
    empty: emptyTypedEvents<TessDreamEvent>,
  });

export const streamTessRuntimeLiveActivityEvents = (input: {
  readonly prepared: PreparedConnection;
  readonly signal?: AbortSignal;
  readonly fetch?: Fetch;
}): Promise<TessRuntimeLiveActivityEventStream> =>
  openTessEventStream({
    ...input,
    path: TESS_RUNTIME_LIVE_EVENTS_PATH,
    decode: decodeLiveEvent,
    empty: emptyTypedEvents<TessLiveActivityEvent>,
  });

export const streamTessRuntimeSessionArchiveEvents = (input: {
  readonly prepared: PreparedConnection;
  readonly signal?: AbortSignal;
  readonly fetch?: Fetch;
}): Promise<TessRuntimeSessionArchiveEventStream> =>
  openTessEventStream({
    ...input,
    path: TESS_RUNTIME_SESSION_ARCHIVE_EVENTS_PATH,
    decode: decodeArchiveEvent,
    empty: emptyTypedEvents<TessSessionArchiveEvent>,
  });

const decodeMindEvent = Schema.decodeUnknownOption(Schema.fromJsonString(TessMindEvent));

const mindGet =
  <A>(path: string) =>
  (prepared: PreparedConnection, fetchFn: Fetch = globalThis.fetch): Promise<A> =>
    call(prepared, path, { method: "GET" }, fetchFn) as Promise<A>;
const mindPost =
  <Request, A>(path: string) =>
  (prepared: PreparedConnection, request: Request, fetchFn: Fetch = globalThis.fetch): Promise<A> =>
    postJson(prepared, path, request, fetchFn) as Promise<A>;
type Req<S extends { readonly Type: unknown }> = S["Type"];

export const getTessMindRoles = mindGet<TessMindRoles>(TESS_MIND_ROLES_PATH);
export const setTessMindRoles = mindPost<Req<typeof TessMindRolesUpdateRequest>, TessMindRoles>(
  TESS_MIND_ROLES_PATH,
);
export const listTessMindReviews = (
  prepared: PreparedConnection,
  status?: Req<typeof TessMindReviewStatus>,
  fetchFn: Fetch = globalThis.fetch,
): Promise<{ readonly entries: ReadonlyArray<Req<typeof TessMindReviewEntry>> }> =>
  mindGet<{ readonly entries: ReadonlyArray<Req<typeof TessMindReviewEntry>> }>(
    status
      ? `${TESS_MIND_REVIEWS_PATH}?${new URLSearchParams({ status })}`
      : TESS_MIND_REVIEWS_PATH,
  )(prepared, fetchFn);
/** Accept, reject, or roll back one journal entry. Rollback is the reverse of every applied change. */
export const decideTessMindReview = mindPost<
  Req<typeof TessMindReviewDecisionRequest>,
  Req<typeof TessMindReviewEntry>
>(TESS_MIND_REVIEW_DECISION_PATH);
export const listTessMindTraits = (
  prepared: PreparedConnection,
  options: { readonly subject?: string; readonly includeRetired?: boolean } = {},
  fetchFn: Fetch = globalThis.fetch,
): Promise<{ readonly traits: ReadonlyArray<TessMindTrait> }> =>
  mindGet<{ readonly traits: ReadonlyArray<TessMindTrait> }>(
    `${TESS_MIND_TRAITS_PATH}?${new URLSearchParams({
      subject: options.subject ?? "owner",
      ...(options.includeRetired ? { all: "1" } : {}),
    })}`,
  )(prepared, fetchFn);
export const decideTessMindTrait = mindPost<
  Req<typeof TessMindTraitDecisionRequest>,
  TessMindTrait
>(TESS_MIND_TRAIT_DECISION_PATH);
export const getTessMindGraph = mindPost<
  Req<typeof TessMindGraphRequest>,
  Req<typeof TessMindGraphResponse>
>(TESS_MIND_GRAPH_PATH);
export const listTessMindSkills = mindGet<{
  readonly skills: ReadonlyArray<Req<typeof TessMindSkill>>;
}>(TESS_MIND_SKILLS_PATH);
export const retireTessMindSkill = mindPost<
  Req<typeof TessMindSkillRetireRequest>,
  { readonly retired: string }
>(TESS_MIND_SKILL_RETIRE_PATH);
export const getTessMindPersona = mindGet<TessMindPersona>(TESS_MIND_PERSONA_PATH);
export const appraiseTessMindPersona = mindPost<
  Req<typeof TessMindAppraiseRequest>,
  TessMindPersona
>(TESS_MIND_APPRAISE_PATH);
export const setTessMindExpressiveness = mindPost<
  Req<typeof TessMindExpressivenessRequest>,
  TessMindPersona
>(TESS_MIND_EXPRESSIVENESS_PATH);
export const reportTessMindVoiceAffect = mindPost<
  Req<typeof TessMindVoiceAffectRequest>,
  TessMindMoodReading | null
>(TESS_MIND_VOICE_AFFECT_PATH);
export const searchTessMind = mindPost<
  Req<typeof TessMindSearchRequest>,
  Req<typeof TessMindSearchResponse>
>(TESS_MIND_SEARCH_PATH);
export const previewTessMindContext = mindPost<
  Req<typeof TessMindContextPreviewRequest>,
  TessMindContextPreview
>(TESS_MIND_CONTEXT_PREVIEW_PATH);
export const recordTessMindSceneDecision = mindPost<
  Req<typeof TessSceneDecisionRecordRequest>,
  TessSceneDecisionRecordResponse
>(TESS_MIND_SCENE_DECISIONS_PATH);
export const getTessMindSceneThresholds = mindGet<TessSceneThresholds>(
  TESS_MIND_SCENE_THRESHOLDS_PATH,
);
export const getTessMindSceneTolerance = (
  prepared: PreparedConnection,
  sceneState: TessSceneState,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessSceneToleranceResponse> =>
  mindGet<TessSceneToleranceResponse>(
    `${TESS_MIND_SCENE_TOLERANCE_PATH}?${new URLSearchParams({ scene_state: sceneState })}`,
  )(prepared, fetchFn);
export const getTessMindLocalModels = mindGet<TessMindLocalModelsResponse>(
  TESS_MIND_LOCAL_MODELS_PATH,
);
export const getTessMindSettings = mindGet<TessMindSettings>(TESS_MIND_SETTINGS_PATH);
export const updateTessMindSettings = mindPost<
  Req<typeof TessMindSettingsUpdateRequest>,
  TessMindSettings
>(TESS_MIND_SETTINGS_PATH);
export const runTessMindDream = mindPost<Req<typeof TessMindDreamRequest>, TessMindDreamResult>(
  TESS_MIND_DREAM_PATH,
);
export const getTessMindWeekly = mindGet<TessMindWeeklyPage>(TESS_MIND_WEEKLY_PATH);

export const getTessHome = mindGet<TessHomeStatus>(TESS_HOME_STATUS_PATH);
export const tidyTessHome = (prepared: PreparedConnection, fetchFn: Fetch = globalThis.fetch) =>
  postJson(prepared, TESS_HOME_TIDY_PATH, {}, fetchFn) as Promise<TessHomeStatus>;
export const restoreTessTidy = mindPost<TessTidyRestoreRequest, TessHomeStatus>(
  TESS_HOME_RESTORE_PATH,
);

export const getTessRsiApprovalPage = mindGet<TessRsiApprovalPage>(TESS_RSI_APPROVAL_PAGE_PATH);
export const decideTessRsiProposal = mindPost<
  TessRsiApprovalDecisionRequest,
  TessRsiApprovalDecisionResponse
>(TESS_RSI_APPROVAL_DECISION_PATH);
export const setTessRsiKillSwitch = mindPost<TessRsiKillSwitchRequest, TessRsiKillSwitchResponse>(
  TESS_RSI_KILL_SWITCH_PATH,
);
/** Runs one improvement cycle now; `layer: "tess-memory"` tunes the mind's context knobs. */
export const startTessRsiCycle = mindPost<TessRsiStartCycleRequest, TessRsiStartCycleResponse>(
  TESS_RSI_CYCLE_PATH,
);
/** The reverse of an applied proposal: restores the artifact it replaced. */
export const rollbackTessRsiProposal = mindPost<TessRsiRollbackRequest, TessRsiRollbackResponse>(
  TESS_RSI_ROLLBACK_PATH,
);

export type TessMindEventStream = TessRuntimeEventStream<TessMindEvent>;
export const streamTessMindEvents = (input: {
  readonly prepared: PreparedConnection;
  readonly signal?: AbortSignal;
  readonly fetch?: Fetch;
}): Promise<TessMindEventStream> =>
  openTessEventStream({
    ...input,
    path: TESS_MIND_EVENTS_PATH,
    decode: decodeMindEvent,
    empty: emptyTypedEvents<TessMindEvent>,
  });

export const streamTessRuntimeActivityEvents = (input: {
  readonly prepared: PreparedConnection;
  readonly signal?: AbortSignal;
  readonly fetch?: Fetch;
}): Promise<TessRuntimeActivityEventStream> =>
  openTessEventStream({
    ...input,
    path: TESS_RUNTIME_ACTIVITY_EVENTS_PATH,
    decode: decodeActivityEvent,
    empty: emptyTypedEvents<TessActivityEvent>,
  });

export const streamTessRuntimeNotificationEvents = (input: {
  readonly prepared: PreparedConnection;
  readonly signal?: AbortSignal;
  readonly fetch?: Fetch;
}): Promise<TessRuntimeNotificationEventStream> =>
  openTessEventStream({
    ...input,
    path: TESS_RUNTIME_NOTIFICATIONS_EVENTS_PATH,
    decode: decodeNotificationEvent,
    empty: emptyTypedEvents<TessNotificationEvent>,
  });

export const streamTessRuntimeTurnQueueEvents = (input: {
  readonly prepared: PreparedConnection;
  readonly signal?: AbortSignal;
  readonly fetch?: Fetch;
}): Promise<TessRuntimeTurnQueueEventStream> =>
  openTessEventStream({
    ...input,
    path: TESS_RUNTIME_TURN_QUEUE_EVENTS_PATH,
    decode: decodeTurnQueueEvent,
    empty: emptyTypedEvents<TessTurnQueueEvent>,
  });

export const streamTessRuntimeOverheardEvents = (input: {
  readonly prepared: PreparedConnection;
  readonly signal?: AbortSignal;
  readonly fetch?: Fetch;
}): Promise<TessRuntimeOverheardEventStream> =>
  openTessEventStream({
    ...input,
    path: TESS_RUNTIME_QUARANTINE_EVENTS_PATH,
    decode: decodeOverheardEvent,
    empty: emptyTypedEvents<TessOverheardEvent>,
  });

export const streamTessRuntimeErasureEvents = (input: {
  readonly prepared: PreparedConnection;
  readonly signal?: AbortSignal;
  readonly fetch?: Fetch;
}): Promise<TessRuntimeErasureEventStream> =>
  openTessEventStream({
    ...input,
    path: TESS_RUNTIME_ERASE_EVENTS_PATH,
    decode: decodeErasureEvent,
    empty: emptyTypedEvents<TessErasureEvent>,
  });

const entityStatusReads = new Map<
  string,
  { readonly at: number; readonly promise: Promise<TessEntityStatus> }
>();
const ENTITY_STATUS_READ_SHARE_MS = 1_500;

export const getTessEntityStatus = (
  prepared: PreparedConnection,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessEntityStatus> => {
  const key = `${prepared.environmentId}:${prepared.httpBaseUrl}`;
  // @effect-diagnostics-next-line globalDate:off - Promise cache expiry is wall-clock based and this module is not Effectful.
  const now = Date.now();
  const existing = entityStatusReads.get(key);
  if (existing && now - existing.at < ENTITY_STATUS_READ_SHARE_MS) return existing.promise;
  const promise = call(prepared, TESS_ENTITY_STATUS_PATH, { method: "GET" }, fetchFn).then(
    decodeEntityStatusResponse,
  );
  entityStatusReads.set(key, { at: now, promise });
  return promise;
};

export const listTessEntityHosts = (
  prepared: PreparedConnection,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessEntityHostsResponse> =>
  call(prepared, TESS_ENTITY_HOSTS_PATH, { method: "GET" }, fetchFn).then(
    decodeEntityHostsResponse,
  );

export const moveTessEntityNow = (
  prepared: PreparedConnection,
  request: TessEntityMoveRequest,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessEntityMoveResponse> =>
  postJson(prepared, TESS_ENTITY_MOVE_PATH, request, fetchFn).then(decodeEntityMoveResponse);

export const setTessEntityPin = (
  prepared: PreparedConnection,
  request: TessEntityPinRequest,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessEntityPinResponse> =>
  postJson(prepared, TESS_ENTITY_PIN_PATH, request, fetchFn).then(decodeEntityPinResponse);

export const getTessEntityLog = (
  prepared: PreparedConnection,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessEntityLogResponse> =>
  call(prepared, TESS_ENTITY_LOG_PATH, { method: "GET" }, fetchFn).then(decodeEntityLogResponse);

export type TessEntityEventStream = TessRuntimeEventStream<TessEntityEvent>;

export const streamTessEntityEvents = (input: {
  readonly prepared: PreparedConnection;
  readonly signal?: AbortSignal;
  readonly fetch?: Fetch;
}): Promise<TessEntityEventStream> =>
  openTessEventStream({
    ...input,
    path: TESS_ENTITY_EVENTS_PATH,
    decode: decodeEntityEvent,
    empty: emptyTypedEvents<TessEntityEvent>,
  });

const originOf = (url: string): string | null => {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
};

/**
 * Chooses the server origin a client should use next. If the client is already on one of the
 * active host's addresses it stays put; otherwise the first advertised active-host URL wins.
 */
export const resolveTessEntityFollowUrl = (
  follow: TessEntityClientFollow,
  currentHttpBaseUrl?: string,
): string | null => {
  if (follow.activeHostId === null) return null;
  const urls = follow.urls.map(originOf).filter((url): url is string => url !== null);
  if (urls.length === 0) return null;
  if (currentHttpBaseUrl !== undefined) {
    const current = originOf(currentHttpBaseUrl);
    if (current !== null && urls.includes(current)) return current;
  }
  return urls[0] ?? null;
};

/** This machine's lendable devices, the hosts its owner allowed, and what Tess is using now. */
export const getTessCallerDevices = (
  prepared: PreparedConnection,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessCallerDeviceState> =>
  call(prepared, TESS_CALLER_DEVICES_PATH, { method: "GET" }, fetchFn).then(
    decodeCallerDeviceState,
  );

export const grantTessCallerDevices = (
  prepared: PreparedConnection,
  request: TessCallerDeviceGrantRequest,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessCallerDeviceState> =>
  postJson(prepared, TESS_CALLER_DEVICES_GRANT_PATH, request, fetchFn).then(
    decodeCallerDeviceState,
  );

/** The reverse of a grant; omitting `operations` revokes the host entirely. */
export const revokeTessCallerDevices = (
  prepared: PreparedConnection,
  request: TessCallerDeviceRevokeRequest,
  fetchFn: Fetch = globalThis.fetch,
): Promise<TessCallerDeviceState> =>
  postJson(prepared, TESS_CALLER_DEVICES_REVOKE_PATH, request, fetchFn).then(
    decodeCallerDeviceState,
  );

export const stopTessCallerDeviceUse = (
  prepared: PreparedConnection,
  useId: string,
  fetchFn: Fetch = globalThis.fetch,
): Promise<boolean> =>
  postJson(prepared, TESS_CALLER_DEVICES_STOP_PATH, { useId }, fetchFn)
    .then(decodeCallerDeviceStop)
    .then((response) => response.stopped);

export type TessCallerDeviceEventStream = TessRuntimeEventStream<TessCallerDeviceEvent>;

export const streamTessCallerDeviceEvents = (input: {
  readonly prepared: PreparedConnection;
  readonly signal?: AbortSignal;
  readonly fetch?: Fetch;
}): Promise<TessCallerDeviceEventStream> =>
  openTessEventStream({
    ...input,
    path: TESS_CALLER_DEVICES_EVENTS_PATH,
    decode: decodeCallerDeviceEvent,
    empty: emptyTypedEvents<TessCallerDeviceEvent>,
  });
