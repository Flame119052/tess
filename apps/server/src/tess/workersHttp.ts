import {
  AuthOrchestrationOperateScope,
  TESS_WORKERS_EVENTS_PATH,
  TESS_WORKERS_REFRESH_PATH,
  TESS_WORKERS_STATE_PATH,
  TESS_WORKERS_STOP_PATH,
  TessWorkerEvent,
  TessWorkerStopRequest,
} from "@t3tools/contracts";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { eventStreamResponse } from "../eventStreamResponse.ts";
import { TessWorkerService, toTessWorkerView } from "./TessWorkerService.ts";

const MAX_WORKER_BODY_BYTES = 16 * 1024;
const NO_STORE = { "cache-control": "no-store" } as const;

const decodeStop = Schema.decodeUnknownEffect(TessWorkerStopRequest);
const encodeWorkerEvent = Schema.encodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(TessWorkerEvent)),
);

const refusal = (status: number, error: string, detail?: string) =>
  HttpServerResponse.jsonUnsafe(detail === undefined ? { error } : { error, message: detail }, {
    status,
    headers: NO_STORE,
  });

const admit = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const session = yield* auth.authenticateHttpRequest(request).pipe(Effect.option);
  if (Option.isNone(session)) return refusal(401, "unauthorized");
  if (!session.value.scopes.includes(AuthOrchestrationOperateScope))
    return refusal(403, "scope_required");
  return null;
});

const workerFailure = (error: { readonly operation: string; readonly message: string }) =>
  refusal(
    error.operation.includes("resolve") || error.operation.includes("read") ? 404 : 500,
    "worker_operation_failed",
    error.message,
  );

const stateRoute = HttpRouter.add(
  "GET",
  TESS_WORKERS_STATE_PATH,
  Effect.gen(function* () {
    const refused = yield* admit;
    if (refused) return refused;
    const workers = yield* TessWorkerService;
    const state = yield* workers.state;
    return HttpServerResponse.jsonUnsafe(state, { headers: NO_STORE });
  }),
);

const refreshRoute = HttpRouter.add(
  "POST",
  TESS_WORKERS_REFRESH_PATH,
  Effect.gen(function* () {
    const refused = yield* admit;
    if (refused) return refused;
    const workers = yield* TessWorkerService;
    return yield* workers.refresh.pipe(
      Effect.flatMap(() => workers.state),
      Effect.map((state) => HttpServerResponse.jsonUnsafe(state, { headers: NO_STORE })),
      Effect.catchTags({ TessWorkerError: (error) => Effect.succeed(workerFailure(error)) }),
    );
  }),
);

const stopRoute = HttpRouter.add(
  "POST",
  TESS_WORKERS_STOP_PATH,
  Effect.gen(function* () {
    const refused = yield* admit;
    if (refused) return refused;
    const request = yield* HttpServerRequest.HttpServerRequest;
    if (Number(request.headers["content-length"] ?? "0") > MAX_WORKER_BODY_BYTES)
      return refusal(413, "payload_too_large");
    const json = yield* request.json.pipe(
      Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(MAX_WORKER_BODY_BYTES)),
      Effect.option,
    );
    if (Option.isNone(json)) return refusal(400, "invalid_request");
    const body = yield* decodeStop(json.value).pipe(Effect.option);
    if (Option.isNone(body)) return refusal(400, "invalid_request");
    const workers = yield* TessWorkerService;
    return yield* workers.stopWorker(body.value.worker, body.value.reason).pipe(
      Effect.map(({ worker, result }) =>
        HttpServerResponse.jsonUnsafe(
          { worker: toTessWorkerView(worker), status: result.status },
          { headers: NO_STORE },
        ),
      ),
      Effect.catchTags({ TessWorkerError: (error) => Effect.succeed(workerFailure(error)) }),
    );
  }),
);

const eventsRoute = HttpRouter.add(
  "GET",
  TESS_WORKERS_EVENTS_PATH,
  Effect.gen(function* () {
    const refused = yield* admit;
    if (refused) return refused;
    const workers = yield* TessWorkerService;
    return eventStreamResponse(workers.events, encodeWorkerEvent);
  }),
);

export const layer = Layer.mergeAll(stateRoute, refreshRoute, stopRoute, eventsRoute);
