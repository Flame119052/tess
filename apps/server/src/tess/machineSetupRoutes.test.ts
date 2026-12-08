import { describe, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSessionId,
  type AuthEnvironmentScope,
  type TessEntityMachineSetup,
  type TessMachineSetupEvent,
  type TessMachineSetupPreflight,
  type TessMachineSetupStepControlRequest,
  TESS_MACHINE_SETUP_EVENTS_PATH,
  TESS_MACHINE_SETUP_PREFLIGHT_PATH,
  TESS_MACHINE_SETUP_STATUS_PATH,
  TESS_MACHINE_SETUP_STEP_CONTROL_PATH,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as HttpRouter from "effect/http/HttpRouter";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { machineSetupRoutesLayer } from "./machineSetupRoutes.ts";
import * as TessMachineSetupServiceModule from "./TessMachineSetupService.ts";

const preflightFixture: TessMachineSetupPreflight = {
  arch: "arm64",
  appleSilicon: true,
  totalRamBytes: 16 * 1024 * 1024 * 1024,
  freeRamBytes: 8 * 1024 * 1024 * 1024,
  freeDiskBytes: 200 * 1024 * 1024 * 1024,
  networkReachable: true,
  requiredBytes: 1024,
  freeBytes: 200 * 1024 * 1024 * 1024,
  marginBytes: 512,
  fits: true,
};

const setupFixture: TessEntityMachineSetup = {
  state: "setting_up",
  approved: true,
  installed: true,
  versionCompatible: true,
  homeCreated: true,
  models: [],
  ttsTiers: [],
  steps: [
    { id: "install", label: "Install or update Tess", state: "completed", detail: null },
    { id: "home", label: "Create Tess home", state: "running", detail: null },
  ],
  installPlan: [],
  detail: null,
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const eventFixture: TessMachineSetupEvent = {
  type: "job-started",
  step: null,
  detail: null,
  at: "2026-01-01T00:00:00.000Z",
};

const layerAuth = (scopes: ReadonlyArray<AuthEnvironmentScope>) =>
  Layer.mock(EnvironmentAuth.EnvironmentAuth)({
    authenticateHttpRequest: () =>
      Effect.succeed({
        sessionId: AuthSessionId.make("session-1"),
        subject: "test-client",
        method: "bearer-access-token" as const,
        scopes,
      }),
  });

const layerUnauthenticated = Layer.mock(EnvironmentAuth.EnvironmentAuth)({
  authenticateHttpRequest: () =>
    Effect.fail(new EnvironmentAuth.ServerAuthMissingCredentialError()),
});

const layerService = (
  overrides: {
    controlStep?: (
      input: TessMachineSetupStepControlRequest,
    ) => Effect.Effect<TessEntityMachineSetup>;
  } = {},
) =>
  Layer.succeed(
    TessMachineSetupServiceModule.TessMachineSetupService,
    TessMachineSetupServiceModule.TessMachineSetupService.of({
      status: Effect.succeed(setupFixture),
      run: () => Effect.succeed(setupFixture),
      unapprove: Effect.succeed(setupFixture),
      homeRoot: Effect.succeed("/tmp/tess-home"),
      preflight: Effect.succeed(preflightFixture),
      controlStep: overrides.controlStep ?? (() => Effect.succeed(setupFixture)),
      events: Stream.make(eventFixture),
    }),
  );

const withServer = <A, E, R>(
  auth: Layer.Layer<EnvironmentAuth.EnvironmentAuth>,
  service: Layer.Layer<TessMachineSetupServiceModule.TessMachineSetupService>,
  body: (served: {
    call: (path: string, init?: RequestInit) => Promise<Response>;
  }) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const routes = machineSetupRoutesLayer.pipe(
      Layer.provideMerge(auth),
      Layer.provideMerge(service),
    );
    const served = yield* Effect.acquireRelease(
      Effect.sync(() => HttpRouter.toWebHandler(routes, { disableLogger: true })),
      (current) => Effect.promise(() => current.dispose()),
    );
    const context = yield* Layer.build(NodeServices.layer);
    return yield* body({
      call: (path, init) => served.handler(new Request(`http://localhost${path}`, init), context),
    });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const postJson = (path: string, body: unknown, call: (path: string, init?: RequestInit) => Promise<Response>) =>
  call(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

const routes = [
  { method: "GET", path: TESS_MACHINE_SETUP_PREFLIGHT_PATH },
  { method: "GET", path: TESS_MACHINE_SETUP_STATUS_PATH },
  { method: "GET", path: TESS_MACHINE_SETUP_EVENTS_PATH },
  {
    method: "POST",
    path: TESS_MACHINE_SETUP_STEP_CONTROL_PATH,
    body: { stepId: "install", action: "retry" },
  },
] as const;

describe("Tess machine-setup routes", () => {
  it.effect("serves the preflight to a session with the operate scope", () =>
    withServer(layerAuth([AuthOrchestrationOperateScope]), layerService(), ({ call }) =>
      Effect.gen(function* () {
        const response = yield* Effect.promise(() => call(TESS_MACHINE_SETUP_PREFLIGHT_PATH));
        expect(response.status).toBe(200);
        expect(response.headers.get("cache-control")).toBe("no-store");
        const body = yield* Effect.promise(() => response.json());
        expect(body).toEqual(preflightFixture);
      }),
    ),
  );

  it.effect("serves the persisted setup status to a session with the operate scope", () =>
    withServer(layerAuth([AuthOrchestrationOperateScope]), layerService(), ({ call }) =>
      Effect.gen(function* () {
        const response = yield* Effect.promise(() => call(TESS_MACHINE_SETUP_STATUS_PATH));
        expect(response.status).toBe(200);
        const body = yield* Effect.promise(() => response.json());
        expect(body).toEqual({ setup: setupFixture });
      }),
    ),
  );

  it.effect("passes step control to the service for a session with the operate scope", () =>
    Effect.gen(function* () {
      const seen: Array<{ stepId: string; action: string }> = [];
      yield* withServer(
        layerAuth([AuthOrchestrationOperateScope]),
        layerService({
          controlStep: (input) =>
            Effect.sync(() => {
              seen.push(input);
              return setupFixture;
            }),
        }),
        ({ call }) =>
          Effect.gen(function* () {
            const response = yield* Effect.promise(() =>
              postJson(TESS_MACHINE_SETUP_STEP_CONTROL_PATH, { stepId: "home", action: "retry" }, call),
            );
            expect(response.status).toBe(200);
            const body = yield* Effect.promise(() => response.json());
            expect(body).toEqual({ setup: setupFixture });
          }),
      );
      expect(seen).toEqual([{ stepId: "home", action: "retry" }]);
    }),
  );

  it.effect("streams machine-setup events as server-sent events", () =>
    withServer(layerAuth([AuthOrchestrationOperateScope]), layerService(), ({ call }) =>
      Effect.gen(function* () {
        const response = yield* Effect.promise(() => call(TESS_MACHINE_SETUP_EVENTS_PATH));
        expect(response.status).toBe(200);
        expect(response.headers.get("content-type")).toContain("text/event-stream");
        const text = yield* Effect.promise(() => response.text());
        expect(text).toContain(`data: ${JSON.stringify(eventFixture)}`);
      }),
    ),
  );

  it.effect("rejects a malformed step-control body with 400", () =>
    withServer(layerAuth([AuthOrchestrationOperateScope]), layerService(), ({ call }) =>
      Effect.gen(function* () {
        const response = yield* Effect.promise(() =>
          postJson(TESS_MACHINE_SETUP_STEP_CONTROL_PATH, { stepId: "", action: "retry" }, call),
        );
        expect(response.status).toBe(400);
      }),
    ),
  );

  it.effect("refuses every route with 401 when the request is unauthenticated", () =>
    withServer(layerUnauthenticated, layerService(), ({ call }) =>
      Effect.forEach(routes, (route) =>
        Effect.gen(function* () {
          const response = yield* Effect.promise(() =>
            route.method === "POST"
              ? postJson(route.path, route.body, call)
              : call(route.path),
          );
          expect(response.status, `${route.method} ${route.path}`).toBe(401);
        }),
      ).pipe(Effect.asVoid),
    ),
  );

  it.effect("refuses every route with 403 when the session lacks the operate scope", () =>
    withServer(layerAuth([AuthOrchestrationReadScope]), layerService(), ({ call }) =>
      Effect.forEach(routes, (route) =>
        Effect.gen(function* () {
          const response = yield* Effect.promise(() =>
            route.method === "POST"
              ? postJson(route.path, route.body, call)
              : call(route.path),
          );
          expect(response.status, `${route.method} ${route.path}`).toBe(403);
        }),
      ).pipe(Effect.asVoid),
    ),
  );
});
