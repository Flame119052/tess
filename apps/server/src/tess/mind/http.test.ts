import { describe, expect, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSessionId,
  TESS_MIND_PREWARM_PATH,
  TESS_MIND_VOICE_BUDGET_PATH,
  voiceStorageBudget,
  type AuthEnvironmentScope,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpRouter from "effect/http/HttpRouter";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as MindHttp from "./http.ts";
import { TessMindService } from "./TessMindService.ts";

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

/** Serves the mind routes with a recorded prewarm and no other mind surface. */
const withRoutes = <A, E>(
  input: {
    readonly scopes?: ReadonlyArray<AuthEnvironmentScope> | "unauthenticated";
    readonly onPrewarm?: (input: { readonly text: string; readonly sessionId?: string }) => void;
  },
  body: (call: (path: string, init?: RequestInit) => Promise<Response>) => Effect.Effect<A, E>,
): Effect.Effect<A, E> =>
  Effect.gen(function* () {
    const layerMind = Layer.mock(TessMindService)({
      prewarmContext: (request: { readonly text: string; readonly sessionId?: string }) =>
        Effect.sync(() => {
          input.onPrewarm?.(request);
          return { ms: 1, stored: true, brain: false };
        }),
      voiceBudget: Effect.succeed(voiceStorageBudget({ storageCapMb: 1_536, ramCapMb: 1_024 })),
    });
    const layerRoutes = MindHttp.layer.pipe(
      Layer.provideMerge(layerMind),
      Layer.provideMerge(
        input.scopes === "unauthenticated" ? layerUnauthenticated : layerAuth(input.scopes ?? []),
      ),
    );
    const served = yield* Effect.acquireRelease(
      Effect.sync(() => HttpRouter.toWebHandler(layerRoutes, { disableLogger: true })),
      (current) => Effect.promise(() => current.dispose()),
    );
    return yield* body((path, init) =>
      served.handler(new Request(`http://localhost${path}`, init), Context.empty()),
    );
  }).pipe(Effect.scoped);

const postPrewarm = (
  body: unknown,
  call: (path: string, init?: RequestInit) => Promise<Response>,
) =>
  call(TESS_MIND_PREWARM_PATH, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

describe("Tess mind prewarm route", () => {
  // What the voice lab sends: the partial transcript and nothing else.
  it.effect("accepts the partial transcript the voice side sends", () => {
    const seen: unknown[] = [];
    return withRoutes(
      { scopes: [AuthOrchestrationOperateScope], onPrewarm: (input) => seen.push(input) },
      (call) =>
        Effect.gen(function* () {
          const response = yield* Effect.promise(() =>
            postPrewarm({ text: "hey tess book the porto hotel" }, call),
          );
          expect(response.status).toBe(200);
          expect(yield* Effect.promise(() => response.json())).toEqual({
            ms: 1,
            stored: true,
            brain: false,
          });
          expect(
            (yield* Effect.promise(() =>
              postPrewarm({ text: "same call", sessionId: "voice-2" }, call),
            )).status,
          ).toBe(200);
          expect(seen).toEqual([
            { text: "hey tess book the porto hotel" },
            { text: "same call", sessionId: "voice-2" },
          ]);
        }),
    );
  });

  it.effect("refuses a body in any other shape", () =>
    withRoutes({ scopes: [AuthOrchestrationOperateScope] }, (call) =>
      Effect.gen(function* () {
        for (const body of [
          { input: "hey tess", mode: "voice" },
          { text: "" },
          { text: "x".repeat(401) },
          { text: "hey tess", sessionId: " " },
          { text: "hey tess", sessionId: "x".repeat(121) },
          {},
        ]) {
          const response = yield* Effect.promise(() => postPrewarm(body, call));
          expect(response.status).toBe(400);
        }
      }),
    ),
  );

  it.effect("answers the voice side's caps to a client that may read them", () =>
    withRoutes({ scopes: [AuthOrchestrationOperateScope] }, (call) =>
      Effect.gen(function* () {
        const response = yield* Effect.promise(() => call(TESS_MIND_VOICE_BUDGET_PATH));
        expect(response.status).toBe(200);
        const budget = (yield* Effect.promise(() => response.json())) as Record<string, unknown>;
        expect(budget["storageCapMb"]).toBe(1_536);
        expect(budget["ramCapMb"]).toBe(1_024);
        expect(Object.keys(budget["tiers"] as object)).toContain("learning_clips");
      }),
    ),
  );

  it.effect("refuses an unauthenticated client", () =>
    withRoutes({ scopes: "unauthenticated" }, (call) =>
      Effect.gen(function* () {
        const response = yield* Effect.promise(() => postPrewarm({ text: "hey tess" }, call));
        expect(response.status).toBe(401);
        expect(yield* Effect.promise(() => response.json())).toEqual({ error: "unauthorized" });
      }),
    ),
  );

  it.effect("refuses a client without the orchestrate scope", () =>
    withRoutes({ scopes: [AuthOrchestrationReadScope] }, (call) =>
      Effect.gen(function* () {
        const response = yield* Effect.promise(() => postPrewarm({ text: "hey tess" }, call));
        expect(response.status).toBe(403);
        expect(yield* Effect.promise(() => response.json())).toEqual({ error: "scope_required" });
      }),
    ),
  );
});
