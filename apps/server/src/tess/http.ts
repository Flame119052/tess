import {
  AuthOrchestrationOperateScope,
  TESS_RUNTIME_ABORT_PATH,
  TESS_RUNTIME_CONFIRM_PATH,
  TESS_RUNTIME_RESET_PATH,
  TESS_RUNTIME_STATUS_PATH,
  TESS_RUNTIME_TRACES_PATH,
  TESS_RUNTIME_TURN_PATH,
  TessRuntimeAbortRequest,
  TessRuntimeConfirmRequest,
  TessRuntimeResetRequest,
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
import * as TessRuntimeService from "./TessRuntimeService.ts";

// One voice turn's text plus its emotion cue; nothing here needs a large body.
const MAX_RUNTIME_BODY_BYTES = 64 * 1024;
const NO_STORE = { "cache-control": "no-store" } as const;

const decodeTurn = Schema.decodeUnknownEffect(TessRuntimeTurnRequest);
const decodeConfirm = Schema.decodeUnknownEffect(TessRuntimeConfirmRequest);
const decodeAbort = Schema.decodeUnknownEffect(TessRuntimeAbortRequest);
const decodeReset = Schema.decodeUnknownEffect(TessRuntimeResetRequest);
const encodeStreamEvent = Schema.encodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(TessRuntimeStreamEvent)),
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
    return yield* refusal(413, "payload_too_large");
  return yield* request.json.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(MAX_RUNTIME_BODY_BYTES)),
  );
});

const readBody = <A>(decode: (input: unknown) => Effect.Effect<A, Schema.SchemaError>) =>
  readJson.pipe(Effect.flatMap(decode), Effect.option, Effect.map(Option.getOrUndefined));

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

/** Tess's fast server-side agent runtime: status, turns as server-sent events, confirmations. */
export const layer = Layer.mergeAll(
  statusRoute,
  turnRoute,
  confirmRoute,
  abortRoute,
  resetRoute,
  tracesRoute,
);
