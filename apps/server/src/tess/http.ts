import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type AuthEnvironmentScope,
  TESS_RUNTIME_ABORT_PATH,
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
  TESS_RUNTIME_CAPABILITIES,
  TESS_RUNTIME_PROFILE_EVENTS_PATH,
  TESS_RUNTIME_PROFILE_PATH,
  TESS_RUNTIME_PROFILE_RESET_PATH,
  TESS_RUNTIME_PROACTIVE_DISMISS_PATH,
  TESS_RUNTIME_PROACTIVE_EVALUATE_PATH,
  TESS_RUNTIME_PROACTIVE_EVENTS_PATH,
  TESS_RUNTIME_PROACTIVE_RESTORE_PATH,
  TESS_RUNTIME_PROACTIVE_SUGGESTIONS_PATH,
  TESS_RUNTIME_RESET_PATH,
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
  TessRuntimeConfirmRequest,
  TessRuntimeResetRequest,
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
} from "@t3tools/contracts";
import * as ByteSize from "effect/ByteSize";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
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
import * as TessRuntimeService from "./TessRuntimeService.ts";
import * as TessRsiService from "./rsi/TessRsiService.ts";
import * as TessSessionArchiveService from "./TessSessionArchiveService.ts";
import * as TessNotificationService from "./TessNotificationService.ts";
import * as TessPrivacyService from "./TessPrivacyService.ts";

// One voice turn's text plus its emotion cue; nothing here needs a large body.
const MAX_RUNTIME_BODY_BYTES = 64 * 1024;
const NO_STORE = { "cache-control": "no-store" } as const;

const decodeTurn = Schema.decodeUnknownEffect(TessRuntimeTurnRequest);
const decodeConfirm = Schema.decodeUnknownEffect(TessRuntimeConfirmRequest);
const decodeAbort = Schema.decodeUnknownEffect(TessRuntimeAbortRequest);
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

const decodeLimit = Schema.decodeUnknownOption(
  Schema.NumberFromString.check(Schema.isBetween({ minimum: 1, maximum: 500 })),
);

const refusal = (status: number, error: string) =>
  HttpServerResponse.jsonUnsafe({ error }, { status, headers: NO_STORE });

const invalidBody = (error: string) => refusal(400, error);

/**
 * Operate access still implies read access for compatibility with existing owner sessions.
 */
const admitWithScope = Effect.fn("admitWithScope")(function* (requiredScope: AuthEnvironmentScope) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const session = yield* auth.authenticateHttpRequest(request).pipe(Effect.option);
  if (Option.isNone(session)) return refusal(401, "unauthorized");
  const scopes = session.value.scopes;
  const admitted =
    requiredScope === AuthOrchestrationReadScope
      ? scopes.includes(AuthOrchestrationReadScope) ||
        scopes.includes(AuthOrchestrationOperateScope)
      : scopes.includes(requiredScope);
  if (!admitted) return refusal(403, "scope_required");
  return null;
});
const admitRead = admitWithScope(AuthOrchestrationReadScope);
const admitOperate = admitWithScope(AuthOrchestrationOperateScope);

// A declared length over the cap is refused before reading; chunked bodies hit the reader cap.
const readJson: Effect.Effect<unknown, never, HttpServerRequest.HttpServerRequest> = Effect.gen(
  function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    if (Number(request.headers["content-length"] ?? "0") > MAX_RUNTIME_BODY_BYTES) return undefined;
    return yield* request.json.pipe(
      Effect.provideService(
        HttpIncomingMessage.MaxBodySize,
        ByteSize.bytes(MAX_RUNTIME_BODY_BYTES),
      ),
      Effect.option,
      Effect.map(Option.getOrUndefined),
    );
  },
);

const readBody = <A>(
  decode: (input: unknown) => Effect.Effect<A, Schema.SchemaError>,
): Effect.Effect<A | undefined, never, HttpServerRequest.HttpServerRequest> =>
  readJson.pipe(Effect.flatMap(decode), Effect.option, Effect.map(Option.getOrUndefined));

const statusRoute = HttpRouter.add(
  "GET",
  TESS_RUNTIME_STATUS_PATH,
  Effect.gen(function* () {
    const refused = yield* admitRead;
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

// A turn that cannot run at all says so before the stream opens, so a client can fall back
// to its thread path without parsing an event stream.
const turnRoute = HttpRouter.add(
  "POST",
  TESS_RUNTIME_TURN_PATH,
  Effect.gen(function* () {
    const refused = yield* admitOperate;
    if (refused) return refused;
    const body = yield* readBody(decodeTurn);
    if (body === undefined) return invalidBody("invalid_request");
    if (body.speaker !== undefined) return invalidBody("untrusted_speaker_signal");
    const runtime = yield* TessRuntimeService.TessRuntimeService;
    const status = yield* runtime.status.pipe(Effect.option);
    if (Option.isNone(status)) return refusal(500, "status_unavailable");
    if (!status.value.enabled) return refusal(409, "disabled");
    if (!status.value.configured) return refusal(409, "not_configured");
    return eventStreamResponse(
      runtime.runTurn(body).pipe(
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
    const refused = yield* admitOperate;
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
    const refused = yield* admitOperate;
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
    const refused = yield* admitOperate;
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
    const refused = yield* admitRead;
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
    const refused = yield* admitRead;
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
    const refused = yield* admitOperate;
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

/** Tess's fast server-side agent runtime: status, turns as server-sent events, confirmations. */
export const layer = Layer.mergeAll(
  statusRoute,
  turnRoute,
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
);
