import {
  AuthOrchestrationOperateScope,
  TESS_BROWSER_CLOSE_PATH,
  TESS_BROWSER_COMMAND_PATH,
  TESS_BROWSER_EVENTS_PATH,
  TESS_BROWSER_STATE_PATH,
  TESS_EXCALIDRAW_CLOSE_PATH,
  TESS_EXCALIDRAW_COMMAND_PATH,
  TESS_EXCALIDRAW_STATE_PATH,
  TessBrowserCommandRequest,
  TessBrowserEvent,
  TessExcalidrawCommandRequest,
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
import { TessBrowserService } from "./TessBrowserService.ts";

const MAX_BODY_BYTES = 64 * 1024;
const NO_STORE = { "cache-control": "no-store" } as const;
const decodeBrowserCommand = Schema.decodeUnknownEffect(TessBrowserCommandRequest);
const decodeExcalidrawCommand = Schema.decodeUnknownEffect(TessExcalidrawCommandRequest);
const encodeEvent = Schema.encodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(TessBrowserEvent)),
);

const refusal = (status: number, error: string) =>
  HttpServerResponse.jsonUnsafe({ error }, { status, headers: NO_STORE });
const invalidBody = (error: string) => refusal(400, error);

const admit = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const session = yield* auth.authenticateHttpRequest(request).pipe(Effect.option);
  if (Option.isNone(session)) return refusal(401, "unauthorized");
  if (!session.value.scopes.includes(AuthOrchestrationOperateScope))
    return refusal(403, "scope_required");
  return null;
});

const readJson = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (Number(request.headers["content-length"] ?? "0") > MAX_BODY_BYTES)
    return yield* refusal(413, "payload_too_large");
  return yield* request.json.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(MAX_BODY_BYTES)),
  );
});

const readBody = <A>(decode: (input: unknown) => Effect.Effect<A, Schema.SchemaError>) =>
  readJson.pipe(Effect.flatMap(decode), Effect.option, Effect.map(Option.getOrUndefined));

const browserStateRoute = HttpRouter.add(
  "GET",
  TESS_BROWSER_STATE_PATH,
  Effect.gen(function* () {
    const refused = yield* admit;
    if (refused) return refused;
    const service = yield* TessBrowserService;
    return yield* service.browserState.pipe(
      Effect.map((state) => HttpServerResponse.jsonUnsafe(state, { headers: NO_STORE })),
      Effect.catchTags({ TessBrowserError: (error) => Effect.succeed(refusal(500, error.detail)) }),
    );
  }),
);

const excalidrawStateRoute = HttpRouter.add(
  "GET",
  TESS_EXCALIDRAW_STATE_PATH,
  Effect.gen(function* () {
    const refused = yield* admit;
    if (refused) return refused;
    const service = yield* TessBrowserService;
    return yield* service.excalidrawState.pipe(
      Effect.map((state) => HttpServerResponse.jsonUnsafe(state, { headers: NO_STORE })),
      Effect.catchTags({ TessBrowserError: (error) => Effect.succeed(refusal(500, error.detail)) }),
    );
  }),
);

const browserCommandRoute = HttpRouter.add(
  "POST",
  TESS_BROWSER_COMMAND_PATH,
  Effect.gen(function* () {
    const refused = yield* admit;
    if (refused) return refused;
    const body = yield* readBody(decodeBrowserCommand);
    if (body === undefined) return invalidBody("invalid_request");
    const service = yield* TessBrowserService;
    return yield* service.executeBrowser(body).pipe(
      Effect.map((data) =>
        HttpServerResponse.jsonUnsafe(
          { ok: true, action: body.action, data },
          { headers: NO_STORE },
        ),
      ),
      Effect.catchTags({
        TessBrowserError: (error) =>
          Effect.succeed(
            HttpServerResponse.jsonUnsafe(
              { ok: false, action: body.action, error: error.detail },
              { status: 500, headers: NO_STORE },
            ),
          ),
      }),
    );
  }),
);

const excalidrawCommandRoute = HttpRouter.add(
  "POST",
  TESS_EXCALIDRAW_COMMAND_PATH,
  Effect.gen(function* () {
    const refused = yield* admit;
    if (refused) return refused;
    const body = yield* readBody(decodeExcalidrawCommand);
    if (body === undefined) return invalidBody("invalid_request");
    const service = yield* TessBrowserService;
    return yield* service.executeExcalidraw(body).pipe(
      Effect.map((data) =>
        HttpServerResponse.jsonUnsafe(
          { ok: true, action: body.action, data },
          { headers: NO_STORE },
        ),
      ),
      Effect.catchTags({
        TessBrowserError: (error) =>
          Effect.succeed(
            HttpServerResponse.jsonUnsafe(
              { ok: false, action: body.action, error: error.detail },
              { status: 500, headers: NO_STORE },
            ),
          ),
      }),
    );
  }),
);

const closeBrowserRoute = HttpRouter.add(
  "POST",
  TESS_BROWSER_CLOSE_PATH,
  Effect.gen(function* () {
    const refused = yield* admit;
    if (refused) return refused;
    const service = yield* TessBrowserService;
    return yield* service.closeBrowser.pipe(
      Effect.map((result) => HttpServerResponse.jsonUnsafe(result, { headers: NO_STORE })),
      Effect.catchTags({ TessBrowserError: (error) => Effect.succeed(refusal(500, error.detail)) }),
    );
  }),
);

const closeExcalidrawRoute = HttpRouter.add(
  "POST",
  TESS_EXCALIDRAW_CLOSE_PATH,
  Effect.gen(function* () {
    const refused = yield* admit;
    if (refused) return refused;
    const service = yield* TessBrowserService;
    return yield* service.closeExcalidraw.pipe(
      Effect.map((result) => HttpServerResponse.jsonUnsafe(result, { headers: NO_STORE })),
      Effect.catchTags({ TessBrowserError: (error) => Effect.succeed(refusal(500, error.detail)) }),
    );
  }),
);

const eventsRoute = HttpRouter.add(
  "GET",
  TESS_BROWSER_EVENTS_PATH,
  Effect.gen(function* () {
    const refused = yield* admit;
    if (refused) return refused;
    const service = yield* TessBrowserService;
    return eventStreamResponse(service.events, encodeEvent);
  }),
);

export const layer = Layer.mergeAll(
  browserStateRoute,
  excalidrawStateRoute,
  browserCommandRoute,
  excalidrawCommandRoute,
  closeBrowserRoute,
  closeExcalidrawRoute,
  eventsRoute,
);
