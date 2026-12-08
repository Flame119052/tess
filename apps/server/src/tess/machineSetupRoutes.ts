import {
  AuthOrchestrationOperateScope,
  TessMachineSetupEvent,
  TessMachineSetupStepControlRequest,
  TESS_MACHINE_SETUP_EVENTS_PATH,
  TESS_MACHINE_SETUP_PREFLIGHT_PATH,
  TESS_MACHINE_SETUP_STATUS_PATH,
  TESS_MACHINE_SETUP_STEP_CONTROL_PATH,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { eventStreamResponse } from "../eventStreamResponse.ts";
import * as TessMachineSetupService from "./TessMachineSetupService.ts";

const encodeEvent = Schema.encodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(TessMachineSetupEvent)),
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

const errorResponse = (error: unknown) =>
  HttpServerResponse.jsonUnsafe(
    { error: error instanceof Error ? error.message : String(error) },
    { status: 500, headers: NO_STORE },
  );

const preflightRoute = HttpRouter.add(
  "GET",
  TESS_MACHINE_SETUP_PREFLIGHT_PATH,
  Effect.gen(function* () {
    const refused = yield* admit;
    if (refused) return refused;
    const service = yield* TessMachineSetupService.TessMachineSetupService;
    return yield* service.preflight.pipe(
      Effect.map((preflight) => HttpServerResponse.jsonUnsafe(preflight, { headers: NO_STORE })),
      Effect.catch((error) => Effect.succeed(errorResponse(error))),
    );
  }),
);

// Onboarding reloads mid-setup: the persisted steps are the resume source, since host records
// only snapshot machineSetup when approval or replication writes them.
const statusRoute = HttpRouter.add(
  "GET",
  TESS_MACHINE_SETUP_STATUS_PATH,
  Effect.gen(function* () {
    const refused = yield* admit;
    if (refused) return refused;
    const service = yield* TessMachineSetupService.TessMachineSetupService;
    return yield* service.status.pipe(
      Effect.map((setup) => HttpServerResponse.jsonUnsafe({ setup }, { headers: NO_STORE })),
      Effect.catch((error) => Effect.succeed(errorResponse(error))),
    );
  }),
);

const eventsRoute = HttpRouter.add(
  "GET",
  TESS_MACHINE_SETUP_EVENTS_PATH,
  Effect.gen(function* () {
    const refused = yield* admit;
    if (refused) return refused;
    const service = yield* TessMachineSetupService.TessMachineSetupService;
    return eventStreamResponse(service.events, encodeEvent);
  }),
);

const stepControlRoute = HttpRouter.add(
  "POST",
  TESS_MACHINE_SETUP_STEP_CONTROL_PATH,
  Effect.gen(function* () {
    const refused = yield* admit;
    if (refused) return refused;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const body = yield* request.text.pipe(
      Effect.flatMap(
        Schema.decodeEffect(Schema.fromJsonString(TessMachineSetupStepControlRequest)),
      ),
      Effect.option,
    );
    if (Option.isNone(body)) return refusal(400, "invalid_request");
    const service = yield* TessMachineSetupService.TessMachineSetupService;
    return yield* service.controlStep(body.value).pipe(
      Effect.map((setup) => HttpServerResponse.jsonUnsafe({ setup }, { headers: NO_STORE })),
      Effect.catch((error) => Effect.succeed(errorResponse(error))),
    );
  }),
);

const routes = Layer.mergeAll(preflightRoute, statusRoute, eventsRoute, stepControlRoute);

export const machineSetupRoutesLayer = routes;
