import {
  AuthOrchestrationOperateScope,
  TESS_HOME_RESTORE_PATH,
  TESS_HOME_STATUS_PATH,
  TESS_HOME_TIDY_PATH,
  TessTidyRestoreRequest,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import { TessHomeError, TessHomeService } from "./TessHomeService.ts";

const NO_STORE = { "cache-control": "no-store" } as const;
const refusal = (status: number, error: string, detail?: string) =>
  HttpServerResponse.jsonUnsafe(
    { error, ...(detail ? { detail } : {}) },
    { status, headers: NO_STORE },
  );

const route = (
  method: "GET" | "POST",
  path: HttpRouter.PathInput,
  handler: (
    home: TessHomeService["Service"],
    request: HttpServerRequest.HttpServerRequest,
  ) => Effect.Effect<unknown, TessHomeError>,
) =>
  HttpRouter.add(
    method,
    path,
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const session = yield* auth.authenticateHttpRequest(request).pipe(Effect.option);
      if (Option.isNone(session)) return refusal(401, "unauthorized");
      if (!session.value.scopes.includes(AuthOrchestrationOperateScope)) {
        return refusal(403, "scope_required");
      }
      const home = yield* TessHomeService;
      return yield* handler(home, request).pipe(
        Effect.map((body) => HttpServerResponse.jsonUnsafe(body, { headers: NO_STORE })),
        Effect.catchTags({
          TessHomeError: (error) =>
            Effect.succeed(refusal(error.code === "refused" ? 409 : 503, error.code, error.detail)),
        }),
      );
    }),
  );

const decodeRestore = Schema.decodeUnknownEffect(TessTidyRestoreRequest);

export const layer = Layer.mergeAll(
  route("GET", TESS_HOME_STATUS_PATH, (home) => home.status),
  route("POST", TESS_HOME_TIDY_PATH, (home) => home.tidy.pipe(Effect.andThen(home.status))),
  route("POST", TESS_HOME_RESTORE_PATH, (home, request) =>
    Effect.gen(function* () {
      const body = yield* request.json.pipe(
        Effect.flatMap(decodeRestore),
        Effect.mapError(
          // oxlint-disable-next-line t3code/require-error-cause -- A decode error can echo the untrusted request body.
          () => new TessHomeError({ code: "refused", detail: "Expected { actionId }." }),
        ),
      );
      yield* home.restore(body.actionId);
      return yield* home.status;
    }),
  ),
);
