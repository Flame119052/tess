import {
  AuthOrchestrationOperateScope,
  TessModelDownloadControlRequest,
  TessModelDownloadEvent,
  TessModelDownloadRequest,
  TESS_MODEL_DOWNLOADS_PATH,
  TESS_MODEL_DOWNLOAD_CONTROL_PATH,
  TESS_MODEL_DOWNLOAD_EVENTS_PATH,
  TESS_MODEL_DOWNLOAD_PREFLIGHT_PATH,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { eventStreamResponse } from "../eventStreamResponse.ts";
import * as TessModelDownloadService from "./TessModelDownloadService.ts";

const encodeEvent = Schema.encodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(TessModelDownloadEvent)),
);

const NO_STORE = { "cache-control": "no-store" } as const;

const refusal = (status: number, error: string) =>
  HttpServerResponse.jsonUnsafe({ error }, { status, headers: NO_STORE });

const admit = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const session = yield* auth.authenticateHttpRequest(request).pipe(Effect.option);
  if (Option.isNone(session)) return refusal(401, "unauthorized");
  if (!session.value.scopes.includes(AuthOrchestrationOperateScope))
    return refusal(403, "scope_required");
  return null;
});

const errorResponse = (error: unknown) => {
  const tag = error instanceof Error && "_tag" in error ? String(error._tag) : "";
  const status =
    tag === "TessModelNotFoundError"
      ? 404
      : tag === "TessModelNotDownloadableError"
        ? 400
        : tag === "TessModelDownloadInsufficientSpaceError"
          ? 507
          : 500;
  return HttpServerResponse.jsonUnsafe(
    { error: error instanceof Error ? error.message : String(error), code: tag || undefined },
    { status, headers: NO_STORE },
  );
};

const listRoute = HttpRouter.add(
  "GET",
  TESS_MODEL_DOWNLOADS_PATH,
  Effect.gen(function* () {
    const refused = yield* admit;
    if (refused) return refused;
    const service = yield* TessModelDownloadService.TessModelDownloadService;
    return yield* service.list.pipe(
      Effect.map((body) => HttpServerResponse.jsonUnsafe(body, { headers: NO_STORE })),
    );
  }),
);

const startRoute = HttpRouter.add(
  "POST",
  TESS_MODEL_DOWNLOADS_PATH,
  Effect.gen(function* () {
    const refused = yield* admit;
    if (refused) return refused;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const body = yield* request.text.pipe(
      Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(TessModelDownloadRequest))),
      Effect.option,
    );
    if (Option.isNone(body)) return refusal(400, "invalid_request");
    const service = yield* TessModelDownloadService.TessModelDownloadService;
    return yield* service.start(body.value).pipe(
      Effect.map((download) => HttpServerResponse.jsonUnsafe({ download }, { headers: NO_STORE })),
      Effect.catch((error) => Effect.succeed(errorResponse(error))),
    );
  }),
);

const preflightRoute = HttpRouter.add(
  "POST",
  TESS_MODEL_DOWNLOAD_PREFLIGHT_PATH,
  Effect.gen(function* () {
    const refused = yield* admit;
    if (refused) return refused;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const body = yield* request.text.pipe(
      Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(TessModelDownloadRequest))),
      Effect.option,
    );
    if (Option.isNone(body)) return refusal(400, "invalid_request");
    const service = yield* TessModelDownloadService.TessModelDownloadService;
    return yield* service.preflight(body.value).pipe(
      Effect.map((preflight) => HttpServerResponse.jsonUnsafe(preflight, { headers: NO_STORE })),
      Effect.catch((error) => Effect.succeed(errorResponse(error))),
    );
  }),
);

const controlRoute = HttpRouter.add(
  "POST",
  TESS_MODEL_DOWNLOAD_CONTROL_PATH,
  Effect.gen(function* () {
    const refused = yield* admit;
    if (refused) return refused;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const body = yield* request.text.pipe(
      Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(TessModelDownloadControlRequest))),
      Effect.option,
    );
    if (Option.isNone(body)) return refusal(400, "invalid_request");
    const service = yield* TessModelDownloadService.TessModelDownloadService;
    return yield* service.control(body.value).pipe(
      Effect.map((download) => HttpServerResponse.jsonUnsafe({ download }, { headers: NO_STORE })),
      Effect.catch((error) => Effect.succeed(errorResponse(error))),
    );
  }),
);

const eventsRoute = HttpRouter.add(
  "GET",
  TESS_MODEL_DOWNLOAD_EVENTS_PATH,
  Effect.gen(function* () {
    const refused = yield* admit;
    if (refused) return refused;
    const service = yield* TessModelDownloadService.TessModelDownloadService;
    return eventStreamResponse(service.events, encodeEvent);
  }),
);

export const modelDownloadRoutesLayer = Layer.mergeAll(
  listRoute,
  startRoute,
  preflightRoute,
  controlRoute,
  eventsRoute,
);
