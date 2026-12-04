import {
  AuthOrchestrationOperateScope,
  ExecutionEnvironmentDescriptor,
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
  TESS_RUNTIME_MEMORY_EVENTS_PATH,
  TESS_RUNTIME_MEMORY_FORGET_PATH,
  TESS_RUNTIME_MEMORY_PATH,
  TESS_RUNTIME_MEMORY_PIN_PATH,
  TESS_RUNTIME_POLICY_PATH,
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
  TESS_RUNTIME_STATUS_PATH,
  TESS_RUNTIME_TRACES_PATH,
  TESS_RUNTIME_TURN_PATH,
  TESS_ENTITY_STATUS_PATH,
  TESS_ENTITY_HOSTS_PATH,
  TESS_ENTITY_MOVE_PATH,
  TESS_ENTITY_PIN_PATH,
  TESS_ENTITY_POLICY_PATH,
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
  TESS_ENTITY_PEER_ACTIVATE_PATH,
  TESS_ENTITY_PEER_DEACTIVATE_PATH,
  TessRuntimeAbortRequest,
  TessIntentDecisionRequest,
  TessMemoryEditRequest,
  TessMemoryEvent,
  TessMemoryForgetRequest,
  TessMemoryPinRequest,
  TessMemorySaveRequest,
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
  TessRuntimeStreamEvent,
  TessRuntimeTurnRequest,
  TessEntityAppendChangesRequest,
  TessEntityChangesSinceRequest,
  TessEntityHeartbeat,
  TessEntityInstallSnapshotRequest,
  TessEntityMoveRequest,
  TessEntityPinRequest,
  TessEntityPolicyRequest,
  TessEntityMembershipRequest,
  TessEntityTailscalePairRequest,
  TessEntityAuthRegisterRequest,
  TessEntityAuthChallengeRequest,
  TessEntityAuthVerifyRequest,
  TessEntityEvent,
  TessEntityWriteLeaseRequest,
  TessEntityWritePinRequest,
  TessEntityWriteMembershipRequest,
  TessEntityActivateRequest,
  TessEntityDeactivateRequest,
} from "@t3tools/contracts";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import {
  HttpClient,
  HttpClientRequest,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { eventStreamResponse } from "../eventStreamResponse.ts";
import * as TessContextService from "./TessContextService.ts";
import * as TessIntentDecisionService from "./TessIntentDecisionService.ts";
import * as TessLiveAwarenessService from "./TessLiveAwarenessService.ts";
import * as TessMemoryService from "./TessMemoryService.ts";
import * as TessProactiveService from "./TessProactiveService.ts";
import * as TessProfileService from "./TessProfileService.ts";
import * as TessRuntimeService from "./TessRuntimeService.ts";
import * as TessSessionArchiveService from "./TessSessionArchiveService.ts";
import * as TessEntityAuthServiceModule from "./entity/TessEntityAuthService.ts";
import * as TessEntityServiceModule from "./entity/TessEntityService.ts";
import { readTailscalePeers } from "@t3tools/tailscale";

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
const decodeConfirm = Schema.decodeUnknownEffect(TessRuntimeConfirmRequest);
const decodeAbort = Schema.decodeUnknownEffect(TessRuntimeAbortRequest);
const decodeReset = Schema.decodeUnknownEffect(TessRuntimeResetRequest);
const decodeMaintain = Schema.decodeUnknownEffect(TessRuntimeSessionMaintainRequest);
const decodeRespond = Schema.decodeUnknownEffect(TessRuntimeSessionRespondRequest);
const decodeMemorySave = Schema.decodeUnknownEffect(TessMemorySaveRequest);
const decodeMemoryEdit = Schema.decodeUnknownEffect(TessMemoryEditRequest);
const decodeMemoryPin = Schema.decodeUnknownEffect(TessMemoryPinRequest);
const decodeMemoryForget = Schema.decodeUnknownEffect(TessMemoryForgetRequest);
const decodeIntent = Schema.decodeUnknownEffect(TessIntentDecisionRequest);
const decodeProactiveEvaluate = Schema.decodeUnknownEffect(TessProactiveEvaluateRequest);
const decodeProactiveAction = Schema.decodeUnknownEffect(TessProactiveSuggestionActionRequest);
const decodeProfileUpdate = Schema.decodeUnknownEffect(TessProfileUpdateRequest);
const decodeLiveEnabled = Schema.decodeUnknownEffect(TessLiveActivitySetEnabledRequest);
const decodeLiveAction = Schema.decodeUnknownEffect(TessLiveActivityActionRequest);
const decodeContextPreview = Schema.decodeUnknownEffect(TessContextPreviewRequest);
const decodeArchiveSessionAction = Schema.decodeUnknownEffect(TessSessionArchiveDeleteRequest);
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
const encodeProfileEvent = Schema.encodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(TessProfileEvent)),
);
const encodeLiveEvent = Schema.encodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(TessLiveActivityEvent)),
);
const encodeArchiveEvent = Schema.encodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(TessSessionArchiveEvent)),
);
const decodeLimit = Schema.decodeUnknownOption(
  Schema.NumberFromString.check(Schema.isBetween({ minimum: 1, maximum: 500 })),
);

const decodeEntityMove = Schema.decodeUnknownEffect(TessEntityMoveRequest);
const decodeEntityPin = Schema.decodeUnknownEffect(TessEntityPinRequest);
const decodeEntityPolicy = Schema.decodeUnknownEffect(TessEntityPolicyRequest);
const decodeEntityMembership = Schema.decodeUnknownEffect(TessEntityMembershipRequest);
const decodeEntityTailscalePair = Schema.decodeUnknownEffect(TessEntityTailscalePairRequest);
const decodeEntityAuthRegister = Schema.decodeUnknownEffect(TessEntityAuthRegisterRequest);
const decodeEntityAuthChallenge = Schema.decodeUnknownEffect(TessEntityAuthChallengeRequest);
const decodeEntityAuthVerify = Schema.decodeUnknownEffect(TessEntityAuthVerifyRequest);
const decodeEntityHeartbeat = Schema.decodeUnknownEffect(TessEntityHeartbeat);
const decodeEntityLease = Schema.decodeUnknownEffect(TessEntityWriteLeaseRequest);
const decodeEntityWritePin = Schema.decodeUnknownEffect(TessEntityWritePinRequest);
const decodeEntityWriteMembership = Schema.decodeUnknownEffect(TessEntityWriteMembershipRequest);
const decodeEntitySnapshot = Schema.decodeUnknownEffect(TessEntityInstallSnapshotRequest);
const decodeEntityChanges = Schema.decodeUnknownEffect(TessEntityAppendChangesRequest);
const decodeEntityChangesSince = Schema.decodeUnknownEffect(TessEntityChangesSinceRequest);
const decodeEntityActivate = Schema.decodeUnknownEffect(TessEntityActivateRequest);
const decodeEntityDeactivate = Schema.decodeUnknownEffect(TessEntityDeactivateRequest);
const encodeEntityEvent = Schema.encodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(TessEntityEvent)),
);

const refusal = (status: number, error: string) =>
  HttpServerResponse.jsonUnsafe({ error }, { status, headers: NO_STORE });

const invalidBody = (error: string) => refusal(400, error);

/**
 * Admits the request as speech routes do: a session with the orchestration-operate scope, which
 * every client that can start a turn already holds.
 */
const admit = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const session = yield* auth.authenticateHttpRequest(request).pipe(Effect.option);
  if (Option.isNone(session)) return refusal(401, "unauthorized");
  if (!session.value.scopes.includes(AuthOrchestrationOperateScope))
    return refusal(403, "scope_required");
  return null;
});

/**
 * Host-to-host entity routes use the linked-environment session itself. That token is deliberately
 * rejected from ordinary client API routes, so these peer routes authenticate it explicitly and
 * require a linked environment with operate-level access rather than a read-only link.
 */
const admitPeer = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const session = yield* auth.authenticateMcpClient(request).pipe(Effect.option);
  if (Option.isNone(session)) return refusal(401, "unauthorized");
  if (!session.value.peerLink) return refusal(403, "peer_link_required");
  if (session.value.access === "read-only") return refusal(403, "scope_required");
  return null;
});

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

const statusRoute = HttpRouter.add(
  "GET",
  TESS_RUNTIME_STATUS_PATH,
  Effect.gen(function* () {
    const refused = yield* admit;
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
    const refused = yield* admit;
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
    const refused = yield* admit;
    if (refused) return refused;
    const body = yield* readBody(decodeTurn);
    if (body === undefined) return invalidBody("invalid_request");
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
    const refused = yield* admit;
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
    const refused = yield* admit;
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
    const refused = yield* admit;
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
    const refused = yield* admit;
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
    const refused = yield* admit;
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
    const refused = yield* admit;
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
    const refused = yield* admit;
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
          : 503,
    error.code,
  );

const memoryListRoute = HttpRouter.add(
  "GET",
  TESS_RUNTIME_MEMORY_PATH,
  Effect.gen(function* () {
    const refused = yield* admit;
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
    return yield* memory
      .list({
        ...(query !== undefined ? { query } : {}),
        ...(scope !== undefined ? { scope } : {}),
        ...(limit !== undefined ? { limit } : {}),
        includeSuperseded: params.get("includeSuperseded") === "true",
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
    const refused = yield* admit;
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
    const refused = yield* admit;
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

const memoryPinRoute = HttpRouter.add(
  "POST",
  TESS_RUNTIME_MEMORY_PIN_PATH,
  Effect.gen(function* () {
    const refused = yield* admit;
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
    const refused = yield* admit;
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

const memoryEventsRoute = HttpRouter.add(
  "GET",
  TESS_RUNTIME_MEMORY_EVENTS_PATH,
  Effect.gen(function* () {
    const refused = yield* admit;
    if (refused) return refused;
    const memory = yield* TessMemoryService.TessMemoryService;
    return eventStreamResponse(memory.events, encodeMemoryEvent);
  }),
);

const intentRoute = HttpRouter.add(
  "POST",
  TESS_RUNTIME_INTENT_PATH,
  Effect.gen(function* () {
    const refused = yield* admit;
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
    const refused = yield* admit;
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
    const refused = yield* admit;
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
      const refused = yield* admit;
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
    const refused = yield* admit;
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
    const refused = yield* admit;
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
    const refused = yield* admit;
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
    const refused = yield* admit;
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
    const refused = yield* admit;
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
    const refused = yield* admit;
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
    const refused = yield* admit;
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
      const refused = yield* admit;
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
    const refused = yield* admit;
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
    const refused = yield* admit;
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
    const refused = yield* admit;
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
    const refused = yield* admit;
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
    const refused = yield* admit;
    if (refused) return refused;
    const archives = yield* TessSessionArchiveService.TessSessionArchiveService;
    return eventStreamResponse(archives.events, encodeArchiveEvent);
  }),
);

const contextPreviewRoute = HttpRouter.add(
  "POST",
  TESS_RUNTIME_CONTEXT_PREVIEW_PATH,
  Effect.gen(function* () {
    const refused = yield* admit;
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
      const refused = yield* admit;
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
      const refused = yield* admit;
      if (refused) return refused;
      return yield* entity.listHosts.pipe(
        Effect.map((hosts) => HttpServerResponse.jsonUnsafe({ hosts }, { headers: NO_STORE })),
        Effect.catchTags({
          TessEntityError: (error) => Effect.succeed(entityErrorResponse(error)),
        }),
      );
    }),
  );

const entityMoveRoute = (entity: TessEntityServiceModule.TessEntityService["Service"]) =>
  HttpRouter.add(
    "POST",
    TESS_ENTITY_MOVE_PATH,
    Effect.gen(function* () {
      const refused = yield* admit;
      if (refused) return refused;
      const body = yield* readEntityBody(decodeEntityMove);
      if (body === undefined) return invalidBody("invalid_request");
      return yield* entity.moveNow(body).pipe(
        Effect.map((moved) => HttpServerResponse.jsonUnsafe(moved, { headers: NO_STORE })),
        Effect.catchTags({
          TessEntityError: (error) => Effect.succeed(entityErrorResponse(error)),
        }),
      );
    }),
  );

const entityPinRoute = (entity: TessEntityServiceModule.TessEntityService["Service"]) =>
  HttpRouter.add(
    "POST",
    TESS_ENTITY_PIN_PATH,
    Effect.gen(function* () {
      const refused = yield* admit;
      if (refused) return refused;
      const body = yield* readEntityBody(decodeEntityPin);
      if (body === undefined) return invalidBody("invalid_request");
      return yield* entity.setPin(body).pipe(
        Effect.map((pin) => HttpServerResponse.jsonUnsafe(pin, { headers: NO_STORE })),
        Effect.catchTags({
          TessEntityError: (error) => Effect.succeed(entityErrorResponse(error)),
        }),
      );
    }),
  );

const entityPolicyRoute = (entity: TessEntityServiceModule.TessEntityService["Service"]) =>
  HttpRouter.add(
    "POST",
    TESS_ENTITY_POLICY_PATH,
    Effect.gen(function* () {
      const refused = yield* admit;
      if (refused) return refused;
      const body = yield* readBody(decodeEntityPolicy);
      if (body === undefined) return invalidBody("invalid_request");
      return yield* entity.setPolicy(body).pipe(
        Effect.map((response) => HttpServerResponse.jsonUnsafe(response, { headers: NO_STORE })),
        Effect.catchTags({
          TessEntityError: (error) => Effect.succeed(entityErrorResponse(error)),
        }),
      );
    }),
  );

const entityMembershipRoute = (entity: TessEntityServiceModule.TessEntityService["Service"]) =>
  HttpRouter.add(
    "POST",
    TESS_ENTITY_MEMBERSHIP_PATH,
    Effect.gen(function* () {
      const refused = yield* admit;
      if (refused) return refused;
      const body = yield* readBody(decodeEntityMembership);
      if (body === undefined) return invalidBody("invalid_request");
      return yield* entity.setMembership(body).pipe(
        Effect.map((response) => HttpServerResponse.jsonUnsafe(response, { headers: NO_STORE })),
        Effect.catchTags({
          TessEntityError: (error) => Effect.succeed(entityErrorResponse(error)),
        }),
      );
    }),
  );

interface TailscaleTessProbe {
  readonly descriptor: ExecutionEnvironmentDescriptor;
  readonly baseUrl: string;
}

const decodeEnvironmentDescriptor = Schema.decodeUnknownEffect(ExecutionEnvironmentDescriptor);

const probeTailscaleTess = (node: {
  readonly addresses: ReadonlyArray<string>;
}): Effect.Effect<TailscaleTessProbe | null, never, HttpClient.HttpClient> =>
  Effect.fn("TessHttp.probeTailscaleTess")(function* () {
    const client = yield* HttpClient.HttpClient;
    for (const address of node.addresses.slice(0, 2)) {
      const host = address.includes(":") ? `[${address}]` : address;
      const baseUrl = `http://${host}:13773`;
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
      if (descriptor !== null) return { descriptor, baseUrl };
    }
    return null;
  });

const tailnetHost = (input: {
  readonly node: {
    readonly nodeId: string;
    readonly hostName: string;
    readonly platform: "macos" | "windows" | "linux" | "server" | "box" | "unknown";
    readonly addresses: ReadonlyArray<string>;
    readonly online: boolean;
  };
  readonly probe: TailscaleTessProbe;
}) => {
  const { node, probe } = input;
  return {
    hostId: probe.descriptor.environmentId,
    environmentId: probe.descriptor.environmentId,
    kind:
      node.platform === "macos"
        ? ("mac" as const)
        : node.platform === "unknown"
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

const enrollTailscaleNode = (
  entity: TessEntityServiceModule.TessEntityService["Service"],
  node: {
    readonly nodeId: string;
    readonly hostName: string;
    readonly platform: "macos" | "windows" | "linux" | "server" | "box" | "unknown";
    readonly addresses: ReadonlyArray<string>;
    readonly online: boolean;
  },
) =>
  Effect.fn("TessHttp.enrollTailscaleNode")(function* () {
    const probe = yield* probeTailscaleTess(node);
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
    return { host, membership, probe } as const;
  });

const entityTailscaleStatusRoute = (entity: TessEntityServiceModule.TessEntityService["Service"]) =>
  HttpRouter.add(
    "GET",
    TESS_ENTITY_TAILSCALE_PATH,
    Effect.gen(function* () {
      const refused = yield* admit;
      if (refused) return refused;
      const hosts = yield* entity.listHosts.pipe(Effect.orElseSucceed(() => []));
      return yield* readTailscalePeers().pipe(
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
    }),
  );

const entityTailscaleConnectRoute = (
  entity: TessEntityServiceModule.TessEntityService["Service"],
) =>
  HttpRouter.add(
    "POST",
    TESS_ENTITY_TAILSCALE_CONNECT_PATH,
    Effect.gen(function* () {
      const refused = yield* admit;
      if (refused) return refused;
      const nodes = yield* readTailscalePeers().pipe(Effect.orElseSucceed(() => null));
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
    }),
  );

const entityTailscalePairRoute = (entity: TessEntityServiceModule.TessEntityService["Service"]) =>
  HttpRouter.add(
    "POST",
    TESS_ENTITY_TAILSCALE_PAIR_PATH,
    Effect.gen(function* () {
      const refused = yield* admit;
      if (refused) return refused;
      const body = yield* readBody(decodeEntityTailscalePair);
      if (body === undefined || !body.consent) return invalidBody("explicit_consent_required");
      const nodes = yield* readTailscalePeers().pipe(Effect.orElseSucceed(() => []));
      const node = nodes.find((entry) => entry.nodeId === body.nodeId);
      if (node === undefined) return refusal(404, "tailscale_node_not_found");
      return yield* Effect.gen(function* () {
        const enrolled = yield* enrollTailscaleNode(entity, node);
        if (enrolled.host === null) {
          return refusal(
            409,
            "tess_not_running",
            "Tess is not answering on this tailnet computer. Start T3 Code there, approve its pairing, then try again.",
          );
        }
        return HttpServerResponse.jsonUnsafe(
          { host: enrolled.host, membership: enrolled.membership },
          { headers: NO_STORE },
        );
      }).pipe(
        Effect.catchTags({
          TessEntityError: (error) => Effect.succeed(entityErrorResponse(error)),
        }),
      );
    }),
  );

const entityAuthStatusRoute = HttpRouter.add(
  "GET",
  TESS_ENTITY_AUTH_STATUS_PATH,
  Effect.gen(function* () {
    const refused = yield* admit;
    if (refused) return refused;
    const auth = yield* TessEntityAuthServiceModule.TessEntityAuthService;
    return yield* auth.status.pipe(
      Effect.map((status) => HttpServerResponse.jsonUnsafe(status, { headers: NO_STORE })),
    );
  }),
);

const entityAuthRegisterRoute = HttpRouter.add(
  "POST",
  TESS_ENTITY_AUTH_REGISTER_PATH,
  Effect.gen(function* () {
    const refused = yield* admit;
    if (refused) return refused;
    const body = yield* readBody(decodeEntityAuthRegister);
    if (body === undefined) return invalidBody("invalid_request");
    const request = yield* HttpServerRequest.HttpServerRequest;
    const auth = yield* TessEntityAuthServiceModule.TessEntityAuthService;
    return yield* auth.register(body, passkeyOptions(request)).pipe(
      Effect.map((status) => HttpServerResponse.jsonUnsafe(status, { headers: NO_STORE })),
      Effect.catch((error) => Effect.succeed(refusal(403, error.message))),
    );
  }),
);

const entityAuthChallengeRoute = HttpRouter.add(
  "POST",
  TESS_ENTITY_AUTH_CHALLENGE_PATH,
  Effect.gen(function* () {
    const refused = yield* admit;
    if (refused) return refused;
    const body = yield* readBody(decodeEntityAuthChallenge);
    if (body === undefined) return invalidBody("invalid_request");
    const auth = yield* TessEntityAuthServiceModule.TessEntityAuthService;
    return yield* auth.challenge(body).pipe(
      Effect.map((response) => HttpServerResponse.jsonUnsafe(response, { headers: NO_STORE })),
      Effect.catch((error) => Effect.succeed(refusal(403, error.message))),
    );
  }),
);

const entityAuthVerifyRoute = HttpRouter.add(
  "POST",
  TESS_ENTITY_AUTH_VERIFY_PATH,
  Effect.gen(function* () {
    const refused = yield* admit;
    if (refused) return refused;
    const body = yield* readBody(decodeEntityAuthVerify);
    if (body === undefined) return invalidBody("invalid_request");
    const request = yield* HttpServerRequest.HttpServerRequest;
    const auth = yield* TessEntityAuthServiceModule.TessEntityAuthService;
    return yield* auth.verify(body, passkeyOptions(request)).pipe(
      Effect.map((response) => HttpServerResponse.jsonUnsafe(response, { headers: NO_STORE })),
      Effect.catch((error) => Effect.succeed(refusal(403, error.message))),
    );
  }),
);

const entityLogRoute = (entity: TessEntityServiceModule.TessEntityService["Service"]) =>
  HttpRouter.add(
    "GET",
    TESS_ENTITY_LOG_PATH,
    Effect.gen(function* () {
      const refused = yield* admit;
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
      const refused = yield* admit;
      if (refused) return refused;
      return eventStreamResponse(entity.events, encodeEntityEvent);
    }),
  );

const entityPeerHeartbeatRoute = (entity: TessEntityServiceModule.TessEntityService["Service"]) =>
  HttpRouter.add(
    "POST",
    TESS_ENTITY_PEER_HEARTBEAT_PATH,
    Effect.gen(function* () {
      const refused = yield* admitPeer;
      if (refused) return refused;
      const body = yield* readEntityBody(decodeEntityHeartbeat);
      if (body === undefined) return invalidBody("invalid_request");
      return yield* entity.peerHeartbeat(body).pipe(
        Effect.map(() => HttpServerResponse.jsonUnsafe({ ok: true }, { headers: NO_STORE })),
        Effect.catchTags({
          TessEntityError: (error) => Effect.succeed(entityErrorResponse(error)),
        }),
      );
    }),
  );

const entityPeerLeaseRoute = (entity: TessEntityServiceModule.TessEntityService["Service"]) =>
  HttpRouter.add(
    "POST",
    TESS_ENTITY_PEER_LEASE_PATH,
    Effect.gen(function* () {
      const refused = yield* admitPeer;
      if (refused) return refused;
      const body = yield* readEntityBody(decodeEntityLease);
      if (body === undefined) return invalidBody("invalid_request");
      return yield* entity.peerWriteLease(body.lease).pipe(
        Effect.map((response) => HttpServerResponse.jsonUnsafe(response, { headers: NO_STORE })),
        Effect.catchTags({
          TessEntityError: (error) => Effect.succeed(entityErrorResponse(error)),
        }),
      );
    }),
  );

const entityPeerPinRoute = (entity: TessEntityServiceModule.TessEntityService["Service"]) =>
  HttpRouter.add(
    "POST",
    TESS_ENTITY_PEER_PIN_PATH,
    Effect.gen(function* () {
      const refused = yield* admitPeer;
      if (refused) return refused;
      const body = yield* readEntityBody(decodeEntityWritePin);
      if (body === undefined) return invalidBody("invalid_request");
      return yield* entity.peerWritePin(body.pin).pipe(
        Effect.map((response) => HttpServerResponse.jsonUnsafe(response, { headers: NO_STORE })),
        Effect.catchTags({
          TessEntityError: (error) => Effect.succeed(entityErrorResponse(error)),
        }),
      );
    }),
  );

const entityPeerMembershipRoute = (entity: TessEntityServiceModule.TessEntityService["Service"]) =>
  HttpRouter.add(
    "POST",
    TESS_ENTITY_PEER_MEMBERSHIP_PATH,
    Effect.gen(function* () {
      const refused = yield* admitPeer;
      if (refused) return refused;
      const body = yield* readEntityBody(decodeEntityWriteMembership);
      if (body === undefined) return invalidBody("invalid_request");
      return yield* entity.peerWriteMembership(body.membership).pipe(
        Effect.map((response) => HttpServerResponse.jsonUnsafe(response, { headers: NO_STORE })),
        Effect.catchTags({
          TessEntityError: (error) => Effect.succeed(entityErrorResponse(error)),
        }),
      );
    }),
  );

const entityPeerSnapshotRoute = (entity: TessEntityServiceModule.TessEntityService["Service"]) =>
  HttpRouter.add(
    "POST",
    TESS_ENTITY_PEER_SNAPSHOT_PATH,
    Effect.gen(function* () {
      const refused = yield* admitPeer;
      if (refused) return refused;
      const body = yield* readEntityBody(decodeEntitySnapshot);
      if (body === undefined) return invalidBody("invalid_request");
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

const entityPeerChangesRoute = (entity: TessEntityServiceModule.TessEntityService["Service"]) =>
  HttpRouter.add(
    "POST",
    TESS_ENTITY_PEER_CHANGES_PATH,
    Effect.gen(function* () {
      const refused = yield* admitPeer;
      if (refused) return refused;
      const body = yield* readEntityBody(decodeEntityChanges);
      if (body === undefined) return invalidBody("invalid_request");
      return yield* entity.peerAppendChanges(body.changes).pipe(
        Effect.map(() => HttpServerResponse.jsonUnsafe({ ok: true }, { headers: NO_STORE })),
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
) =>
  HttpRouter.add(
    "POST",
    TESS_ENTITY_PEER_CHANGES_SINCE_PATH,
    Effect.gen(function* () {
      const refused = yield* admitPeer;
      if (refused) return refused;
      const body = yield* readEntityBody(decodeEntityChangesSince);
      if (body === undefined) return invalidBody("invalid_request");
      return yield* entity.peerChangesSince(body.sequence).pipe(
        Effect.map((response) => HttpServerResponse.jsonUnsafe(response, { headers: NO_STORE })),
        Effect.catchTags({
          TessEntityError: (error) => Effect.succeed(entityErrorResponse(error)),
        }),
      );
    }),
  );

const entityPeerActivateRoute = (entity: TessEntityServiceModule.TessEntityService["Service"]) =>
  HttpRouter.add(
    "POST",
    TESS_ENTITY_PEER_ACTIVATE_PATH,
    Effect.gen(function* () {
      const refused = yield* admitPeer;
      if (refused) return refused;
      const body = yield* readEntityBody(decodeEntityActivate);
      if (body === undefined) return invalidBody("invalid_request");
      return yield* entity.peerActivate(body).pipe(
        Effect.map(() => HttpServerResponse.jsonUnsafe({ ok: true }, { headers: NO_STORE })),
        Effect.catchTags({
          TessEntityError: (error) => Effect.succeed(entityErrorResponse(error)),
          TessEntityStateProviderError: (error) =>
            Effect.succeed(entityProviderErrorResponse(error)),
        }),
      );
    }),
  );

const entityPeerDeactivateRoute = (entity: TessEntityServiceModule.TessEntityService["Service"]) =>
  HttpRouter.add(
    "POST",
    TESS_ENTITY_PEER_DEACTIVATE_PATH,
    Effect.gen(function* () {
      const refused = yield* admitPeer;
      if (refused) return refused;
      const body = yield* readEntityBody(decodeEntityDeactivate);
      if (body === undefined) return invalidBody("invalid_request");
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

// Entity routes capture the ownership service while the router layer is built. That keeps the
// long-lived service in the server scope without leaking it into every request's environment type.
const entityRoutes = Layer.unwrap(
  Effect.gen(function* () {
    const entity = yield* TessEntityServiceModule.TessEntityService;
    return Layer.mergeAll(
      entityStatusRoute(entity),
      entityHostsRoute(entity),
      entityMoveRoute(entity),
      entityPinRoute(entity),
      entityPolicyRoute(entity),
      entityMembershipRoute(entity),
      entityTailscaleStatusRoute(entity),
      entityTailscaleConnectRoute(entity),
      entityTailscalePairRoute(entity),
      entityAuthStatusRoute,
      entityAuthRegisterRoute,
      entityAuthChallengeRoute,
      entityAuthVerifyRoute,
      entityLogRoute(entity),
      entityEventsRoute(entity),
      entityPeerHeartbeatRoute(entity),
      entityPeerLeaseRoute(entity),
      entityPeerPinRoute(entity),
      entityPeerMembershipRoute(entity),
      entityPeerSnapshotRoute(entity),
      entityPeerChangesRoute(entity),
      entityPeerChangesSinceRoute(entity),
      entityPeerActivateRoute(entity),
      entityPeerDeactivateRoute(entity),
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
  Effect.map(
    Effect.context<TessRuntimeRouteServices>(),
    (context) => (effect) => Effect.provideContext(effect, context),
  ),
).layer;

const runtimeRoutes = Layer.mergeAll(
  statusRoute,
  turnRoute,
  policyRoute,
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
  memoryPinRoute,
  memoryForgetRoute,
  memoryEventsRoute,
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
  contextPreviewRoute,
).pipe(Layer.provide(tessRuntimeMiddleware));

/** Tess's fast server-side agent runtime: status, turns as server-sent events, confirmations. */
export const layer = Layer.mergeAll(runtimeRoutes, entityRoutes);
