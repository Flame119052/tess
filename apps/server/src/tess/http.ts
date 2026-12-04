import {
  AuthOrchestrationOperateScope,
  TESS_RUNTIME_ABORT_PATH,
  TESS_RUNTIME_BRAIN_PATH,
  TESS_RUNTIME_CONFIRM_PATH,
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
  TESS_RUNTIME_STATUS_PATH,
  TESS_RUNTIME_TRACES_PATH,
  TESS_RUNTIME_TURN_PATH,
  TessRuntimeAbortRequest,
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
  TessRuntimeStreamEvent,
  TessRuntimeTurnRequest,
} from "@t3tools/contracts";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { eventStreamResponse } from "../eventStreamResponse.ts";
import * as TessBrainService from "./TessBrainService.ts";
import * as TessConnectorService from "./TessConnectorService.ts";
import * as TessRuntimeService from "./TessRuntimeService.ts";

// One voice turn's text plus its emotion cue; nothing here needs a large body.
const MAX_RUNTIME_BODY_BYTES = 64 * 1024;
const NO_STORE = { "cache-control": "no-store" } as const;

const decodeTurn = Schema.decodeUnknownEffect(TessRuntimeTurnRequest);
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
const encodeStreamEvent = Schema.encodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(TessRuntimeStreamEvent)),
);
const encodeSessionEvent = Schema.encodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(TessRuntimeSessionEvent)),
);
const encodeConnectorEvent = Schema.encodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(TessConnectorEvent)),
);
const decodeLimit = Schema.decodeUnknownOption(
  Schema.NumberFromString.check(Schema.isBetween({ minimum: 1, maximum: 500 })),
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

// A declared length over the cap is refused before reading; chunked bodies hit the reader cap.
const readJson = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (Number(request.headers["content-length"] ?? "0") > MAX_RUNTIME_BODY_BYTES)
    return refusal(413, "payload_too_large");
  return yield* request.json.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(MAX_RUNTIME_BODY_BYTES)),
  );
});

const readBody = <A>(decode: (input: unknown) => Effect.Effect<A, Schema.SchemaError>) =>
  readJson.pipe(Effect.flatMap(decode), Effect.option, Effect.map(Option.getOrUndefined));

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
      const refused = yield* admit;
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
      const refused = yield* admit;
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
      const refused = yield* admit;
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
    Effect.flatMap((connector) =>
      Effect.map(connectors.list, (all) =>
        HttpServerResponse.jsonUnsafe({ connector, connectors: all }, { headers: NO_STORE }),
      ),
    ),
    Effect.catch((error) => Effect.succeed(connectorRefusal(error))),
  );
});

const connectorRoutes = Layer.mergeAll(
  HttpRouter.add(
    "GET",
    TESS_RUNTIME_CONNECTORS_PATH,
    Effect.gen(function* () {
      const refused = yield* admit;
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
      const refused = yield* admit;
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
      const refused = yield* admit;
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
      const refused = yield* admit;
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
      const refused = yield* admit;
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
      const refused = yield* admit;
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
      const refused = yield* admit;
      if (refused) return refused;
      const connectors = yield* TessConnectorService.TessConnectorService;
      return eventStreamResponse(connectors.events, encodeConnectorEvent);
    }),
  ),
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
  brainRoutes,
  connectorRoutes,
);
