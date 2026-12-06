import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import {
  AuthOrchestrationReadScope,
  AuthOrchestrationOperateScope,
  AuthSessionId,
  type AuthEnvironmentScope,
  TESS_RUNTIME_ABORT_PATH,
  TESS_RUNTIME_CONFIRM_PATH,
  TESS_RUNTIME_CONTEXT_PREVIEW_PATH,
  TESS_RUNTIME_INTENT_PATH,
  TESS_RUNTIME_LIVE_DISMISS_PATH,
  TESS_RUNTIME_LIVE_ENABLED_PATH,
  TESS_RUNTIME_LIVE_EVENTS_PATH,
  TESS_RUNTIME_LIVE_PATH,
  TESS_RUNTIME_LIVE_RESTORE_PATH,
  TESS_RUNTIME_MEMORY_PATH,
  TESS_RUNTIME_MEMORY_EXPORT_PATH,
  TESS_RUNTIME_CAPABILITIES_PATH,
  TESS_RUNTIME_MEMORY_CORRECT_PATH,
  TESS_RUNTIME_PERSONAL_MEMORY_PATH,
  TESS_RUNTIME_DREAMS_PATH,
  TESS_RUNTIME_PROFILE_EVENTS_PATH,
  TESS_RUNTIME_PROFILE_PATH,
  TESS_RUNTIME_PROFILE_RESET_PATH,
  TESS_RUNTIME_PROACTIVE_EVALUATE_PATH,
  TESS_RUNTIME_PROACTIVE_SUGGESTIONS_PATH,
  TESS_RUNTIME_RESET_PATH,
  TESS_RUNTIME_SESSION_EVENTS_PATH,
  TESS_RUNTIME_SESSION_MAINTAIN_PATH,
  TESS_RUNTIME_SESSION_RESPOND_PATH,
  TESS_RUNTIME_SESSIONS_PATH,
  TESS_RUNTIME_SESSION_READ_PATH,
  TESS_RUNTIME_SESSION_DELETE_PATH,
  TESS_RUNTIME_SESSION_ARCHIVE_EVENTS_PATH,
  TESS_RUNTIME_ACTIVITY_PATH,
  TESS_RUNTIME_ACTIVITY_LIST_PATH,
  TESS_RUNTIME_ACTIVITY_PAUSE_PATH,
  TESS_RUNTIME_ACTIVITY_RESUME_PATH,
  TESS_RUNTIME_ACTIVITY_EXCLUDE_PATH,
  TESS_RUNTIME_ACTIVITY_INCLUDE_PATH,
  TESS_RUNTIME_ACTIVITY_DELETE_PATH,
  TESS_RUNTIME_ACTIVITY_DEEP_LOOK_PATH,
  TESS_RUNTIME_ACTIVITY_ROLLUP_PATH,
  TESS_RUNTIME_STATUS_PATH,
  TESS_RUNTIME_TRACES_PATH,
  TESS_RUNTIME_TURN_PATH,
  TESS_RSI_APPROVAL_DECISION_PATH,
  TESS_RSI_APPROVAL_PAGE_PATH,
  TESS_RSI_CAPABILITIES_PATH,
  TESS_RSI_CYCLE_PATH,
  TESS_RSI_KILL_SWITCH_PATH,
  TESS_RSI_ROLLBACK_PATH,
  TESS_RSI_STATUS_PATH,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as HttpRouter from "effect/http/HttpRouter";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TessHttp from "./http.ts";
import * as TessModelClient from "./TessModelClient.ts";
import * as TessNotificationService from "./TessNotificationService.ts";
import * as TessPrivacyService from "./TessPrivacyService.ts";
import * as TessRuntimeService from "./TessRuntimeService.ts";
import * as TessActivityAwarenessService from "./TessActivityAwarenessService.ts";
import { makeTessRuntimeTestSupport } from "./testSupport.ts";
import * as TessSessionArchiveService from "./TessSessionArchiveService.ts";
import * as TessSessionLifecycle from "./TessSessionLifecycle.ts";
import * as TessSubscriptionAdapter from "./TessSubscriptionAdapter.ts";
import * as TessToolRegistry from "./TessToolRegistry.ts";
import * as TessTraceRecorder from "./TessTraceRecorder.ts";
import * as TessRsiService from "./rsi/TessRsiService.ts";

interface Reply {
  /** One model response's SSE frames, as the provider would send them. */
  readonly frames: ReadonlyArray<unknown>;
  /** Leaves the response open, as a model that is still generating. */
  readonly holdOpen?: boolean;
}

const sseBody = (frames: ReadonlyArray<unknown>) =>
  frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("");

const delta = (content: string) => ({ choices: [{ delta: { content } }] });
const callDelta = (name: string, args: string) => ({
  choices: [
    { delta: { tool_calls: [{ index: 0, id: "call-1", function: { name, arguments: args } }] } },
  ],
});
const finished = { choices: [{ delta: {}, finish_reason: "stop" }] };

const destructiveTool: TessToolRegistry.TessToolDefinition = {
  name: "delete_thread",
  description: "Permanently deletes a thread.",
  parameters: {
    type: "object",
    properties: { threadId: { type: "string" } },
    required: ["threadId"],
    additionalProperties: false,
  },
  riskLevel: "destructive",
  describeConfirmation: (args) => `Delete thread ${String(args.threadId)}?`,
  execute: (args) =>
    Effect.succeed({ output: JSON.stringify({ deleted: true, threadId: args.threadId }) }),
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

/** A provider that speaks the OpenAI streaming shape, one scripted response per call. */
const layerProvider = (replies: ReadonlyArray<Reply>) =>
  Layer.effect(
    HttpClient.HttpClient,
    Effect.gen(function* () {
      const remaining = yield* Effect.sync(() => [...replies]);
      return HttpClient.make((request) => {
        const reply = remaining.shift();
        if (reply === undefined) {
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, new Response("no more replies", { status: 500 })),
          );
        }
        const body = new TextEncoder().encode(sseBody(reply.frames));
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(body);
            if (reply.holdOpen !== true) controller.close();
          },
        });
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(stream, {
              status: 200,
              headers: { "content-type": "text/event-stream" },
            }),
          ),
        );
      });
    }),
  );

type StreamEvent = Record<string, unknown> & { readonly type: string };

/** Reads `data:` frames from a turn response, one call at a time. */
const readSse = (response: Response) => {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const next = async (): Promise<StreamEvent | null> => {
    for (;;) {
      const boundary = buffer.indexOf("\n\n");
      if (boundary >= 0) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const data = frame
          .split("\n")
          .find((line) => line.startsWith("data: "))
          ?.slice("data: ".length);
        if (data === undefined) continue;
        return JSON.parse(data) as StreamEvent;
      }
      const chunk = await reader.read();
      if (chunk.done) return null;
      buffer += decoder.decode(chunk.value, { stream: true });
    }
  };
  return { next };
};

interface Served {
  readonly call: (path: string, init?: RequestInit) => Promise<Response>;
  readonly tracesPath: string;
}

const withServer = <A, E, R>(
  input: {
    readonly replies: ReadonlyArray<Reply>;
    readonly scopes?: ReadonlyArray<AuthEnvironmentScope>;
    readonly enabled?: boolean;
    readonly unauthenticated?: boolean;
    readonly activity?: Partial<
      TessActivityAwarenessService.TessActivityAwarenessService["Service"]
    >;
  },
  body: (served: Served) => Effect.Effect<A, E, FileSystem.FileSystem>,
): Effect.Effect<A, E | PlatformError.PlatformError> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "tess-http-" });
    const tracesPath = `${directory}/traces.jsonl`;
    const layerNotifications = Layer.succeed(TessNotificationService.TessNotificationService, {
      state: Effect.succeed({ muted: false, items: [], rateLimitedUntil: null }),
      enqueue: () => Effect.succeed({ muted: false, items: [], rateLimitedUntil: null }),
      markRead: Effect.succeed({ muted: false, items: [], rateLimitedUntil: null }),
      deliverDue: Effect.succeed([]),
      clear: Effect.succeed({ muted: false, items: [], rateLimitedUntil: null }),
      setMuted: (muted) => Effect.succeed({ muted, items: [], rateLimitedUntil: null }),
      events: Stream.empty,
    });
    const layerPrivacy = Layer.mock(TessPrivacyService.TessPrivacyService)({});
    const layerRuntime = TessRuntimeService.layer.pipe(
      Layer.provide(TessModelClient.layer),
      Layer.provide(
        TessToolRegistry.layerWithTools([
          TessToolRegistry.makeGetCurrentTimeTool(),
          destructiveTool,
        ]),
      ),
      Layer.provide(TessTraceRecorder.layerWithPath(tracesPath)),
      Layer.provideMerge(TessSessionArchiveService.layerWithDirectory(`${directory}/archives`)),
      // The idle window the session routes drive, and a driver that never opens a CLI here.
      Layer.provide(
        TessSessionLifecycle.layerWithConfig(
          Effect.succeed({ inactivityTimeoutMs: 900_000, endPromptGraceMs: 25_000 }),
        ),
      ),
      Layer.provide(
        TessSubscriptionAdapter.layerWithDriver({
          describe: () =>
            Effect.fail(
              new TessSubscriptionAdapter.TessSubscriptionError({
                code: "not_configured",
                detail: "no provider instance is connected",
              }),
            ),
          openSession: () =>
            Effect.fail(
              new TessSubscriptionAdapter.TessSubscriptionError({
                code: "not_configured",
                detail: "no provider instance is connected",
              }),
            ),
        }),
      ),
      Layer.provide(
        ServerSettings.layerTest({
          tessRuntime: {
            enabled: input.enabled ?? true,
            baseUrl: "https://api.test/v1",
            model: "test-model",
            fastModel: "test-fast-model",
          },
        }),
      ),
      Layer.provide(layerNotifications),
      Layer.provide(layerPrivacy),
      Layer.provide(Layer.mock(SecretResolver.SecretResolver)({})),
    );
    const layerRoutes = TessHttp.layer.pipe(
      Layer.provideMerge(layerRuntime),
      Layer.provideMerge(
        makeTessRuntimeTestSupport(
          input.activity === undefined ? undefined : { activity: input.activity },
        ),
      ),
      Layer.provideMerge(TessRsiService.layer(`${directory}/rsi`)),
      Layer.provideMerge(layerNotifications),
      Layer.provideMerge(layerPrivacy),
      Layer.provideMerge(
        input.unauthenticated === true
          ? layerUnauthenticated
          : layerAuth(input.scopes ?? [AuthOrchestrationOperateScope]),
      ),
      Layer.provideMerge(layerProvider(input.replies)),
      // `toWebHandler` builds its layer up front, so the handler carries its own host services.
      Layer.provideMerge(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer)),
    );
    const served = yield* Effect.acquireRelease(
      Effect.sync(() => HttpRouter.toWebHandler(layerRoutes, { disableLogger: true })),
      (current) => Effect.promise(() => current.dispose()),
    );
    return yield* body({
      call: (path, init) =>
        served.handler(new Request(`http://localhost${path}`, init), Context.empty()),
      tracesPath,
    }).pipe(Effect.provide(NodeFileSystem.layer));
  }).pipe(
    Effect.scoped,
    // The route handler only needs the host services its trace log and temp folder use.
    Effect.provide(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer)),
  );

const postJson = (path: string, body: unknown, call: Served["call"]) =>
  call(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

const readAll = async (response: Response): Promise<ReadonlyArray<StreamEvent>> => {
  const stream = readSse(response);
  const events: StreamEvent[] = [];
  for (;;) {
    const event = await stream.next();
    if (event === null) return events;
    events.push(event);
  }
};

describe("Tess runtime routes", () => {
  it.effect("reports the runtime's status to an authenticated client", () =>
    withServer({ replies: [] }, ({ call }) =>
      Effect.gen(function* () {
        const response = yield* Effect.promise(() => call(TESS_RUNTIME_STATUS_PATH));
        expect(response.status).toBe(200);
        const status = (yield* Effect.promise(() => response.json())) as Record<string, unknown>;
        expect(status).toMatchObject({
          enabled: true,
          configured: true,
          providerMode: "openai-compatible",
          model: "test-model",
          fastModel: "test-fast-model",
          activeTurnId: null,
          messageCount: 0,
          pendingConfirmations: [],
          subscription: {
            providerInstanceId: "",
            model: "test-model",
            ready: false,
            warmSessionCount: 0,
          },
          session: {
            sessionId: "default",
            state: "active",
            maintainSession: false,
            idleMs: 0,
            inactivityTimeoutMs: 900_000,
            endPromptGraceMs: 25_000,
            promptExpiresAt: null,
          },
        });
        expect(status.toolNames).toContain("get_current_time");
      }),
    ),
  );

  it.effect("serves memory, intent, and proactive capability routes", () =>
    withServer({ replies: [] }, ({ call }) =>
      Effect.gen(function* () {
        const saved = yield* Effect.promise(() =>
          postJson(TESS_RUNTIME_MEMORY_PATH, { text: "Krish likes concise answers" }, call),
        );
        expect(saved.status).toBe(200);
        expect(yield* Effect.promise(() => saved.json())).toEqual({ id: "memory-test" });
        const corrected = yield* Effect.promise(() =>
          postJson(
            TESS_RUNTIME_MEMORY_CORRECT_PATH,
            { id: "memory-test", text: "coffee", provenance: "synthetic:1", expectedRevision: 1 },
            call,
          ),
        );
        expect(yield* Effect.promise(() => corrected.json())).toEqual({ id: "memory-corrected" });
        const memories = yield* Effect.promise(() =>
          call(`${TESS_RUNTIME_MEMORY_PATH}?query=concise`),
        );
        expect(memories.status).toBe(200);
        expect(yield* Effect.promise(() => memories.json())).toEqual({ memories: [] });
        const personal = yield* Effect.promise(() => call(TESS_RUNTIME_PERSONAL_MEMORY_PATH));
        expect(yield* Effect.promise(() => personal.json())).toEqual({
          card: { text: "", bytes: 0 },
          aliases: [],
          neverSay: [],
        });
        const invalidPersonal = yield* Effect.promise(() =>
          postJson(
            TESS_RUNTIME_PERSONAL_MEMORY_PATH,
            {
              type: "alias_add",
              phrase: "that",
              entityId: "project:a",
              scope: "global",
              subject: "guest:",
              sourceId: "one",
            },
            call,
          ),
        );
        expect(invalidPersonal.status).toBe(400);
        const validPersonal = yield* Effect.promise(() =>
          postJson(TESS_RUNTIME_PERSONAL_MEMORY_PATH, { type: "alias_remove", id: "one" }, call),
        );
        expect(validPersonal.status).toBe(200);
        const exported = yield* Effect.promise(() => call(TESS_RUNTIME_MEMORY_EXPORT_PATH));
        expect(exported.status).toBe(200);
        expect(yield* Effect.promise(() => exported.json())).toMatchObject({
          memories: [],
          personalMemory: { card: { text: "", bytes: 0 }, aliases: [], neverSay: [] },
        });
        const capabilities = yield* Effect.promise(() => call(TESS_RUNTIME_CAPABILITIES_PATH));
        expect(capabilities.status).toBe(200);
        const capabilityBody = yield* Effect.promise(() => capabilities.json());
        expect(JSON.stringify(capabilityBody)).toContain("memory.export");
        expect(JSON.stringify(capabilityBody)).toContain("dreams.run_cancel");
        const dreams = yield* Effect.promise(() => call(TESS_RUNTIME_DREAMS_PATH));
        expect(yield* Effect.promise(() => dreams.json())).toEqual({ dreams: [] });
        const invalidDream = yield* Effect.promise(() =>
          postJson(TESS_RUNTIME_DREAMS_PATH, { type: "rollback" }, call),
        );
        expect(invalidDream.status).toBe(400);
        const intent = yield* Effect.promise(() =>
          postJson(
            TESS_RUNTIME_INTENT_PATH,
            { input: "Tess, check the build", transcript: [], wakeWordDetected: true },
            call,
          ),
        );
        expect(intent.status).toBe(200);
        expect(yield* Effect.promise(() => intent.json())).toMatchObject({ decision: "act" });
        const evaluated = yield* Effect.promise(() =>
          postJson(TESS_RUNTIME_PROACTIVE_EVALUATE_PATH, { input: "the build is failing" }, call),
        );
        expect(evaluated.status).toBe(200);
        expect(yield* Effect.promise(() => evaluated.json())).toMatchObject({ enabled: false });
        const suggestions = yield* Effect.promise(() =>
          call(TESS_RUNTIME_PROACTIVE_SUGGESTIONS_PATH),
        );
        expect(suggestions.status).toBe(200);
        expect(yield* Effect.promise(() => suggestions.json())).toMatchObject({
          enabled: false,
          suggestions: [],
        });
      }),
    ),
  );

  it.effect("rejects client-supplied speaker verification", () =>
    withServer({ replies: [] }, ({ call }) =>
      Effect.gen(function* () {
        const response = yield* Effect.promise(() =>
          postJson(
            TESS_RUNTIME_TURN_PATH,
            {
              input: "My editor is Vim",
              speaker: { type: "voice", isOwner: true, source: "host_mic" },
            },
            call,
          ),
        );
        expect(response.status).toBe(400);
        expect(yield* Effect.promise(() => response.json())).toEqual({
          error: "untrusted_speaker_signal",
        });
      }),
    ),
  );

  it.effect("allows reads but refuses mutations for a read-only client", () =>
    withServer({ replies: [], scopes: [AuthOrchestrationReadScope] }, ({ call }) =>
      Effect.gen(function* () {
        const response = yield* Effect.promise(() => call(TESS_RUNTIME_STATUS_PATH));
        expect(response.status).toBe(200);
        const turn = yield* Effect.promise(() =>
          postJson(TESS_RUNTIME_TURN_PATH, { input: "hello" }, call),
        );
        expect(turn.status).toBe(403);
        expect(yield* Effect.promise(() => turn.json())).toEqual({
          error: "scope_required",
        });
      }),
    ),
  );

  it.effect("refuses an unauthenticated client before reading the body", () =>
    withServer({ replies: [], unauthenticated: true }, ({ call }) =>
      Effect.gen(function* () {
        const response = yield* Effect.promise(() =>
          postJson(TESS_RUNTIME_TURN_PATH, { input: "hello" }, call),
        );
        expect(response.status).toBe(401);
        expect(yield* Effect.promise(() => response.json())).toEqual({ error: "unauthorized" });
      }),
    ),
  );

  it.effect("streams a tool-calling turn to the client as server-sent events", () =>
    withServer(
      {
        replies: [
          {
            frames: [delta("Checking. "), callDelta("get_current_time", "{}"), finished],
          },
          { frames: [delta("It is 3:15 PM."), finished] },
        ],
      },
      ({ call }) =>
        Effect.gen(function* () {
          const response = yield* Effect.promise(() =>
            postJson(TESS_RUNTIME_TURN_PATH, { input: "What time is it?" }, call),
          );
          expect(response.status).toBe(200);
          expect(response.headers.get("content-type")).toContain("text/event-stream");
          const events = yield* Effect.promise(() => readAll(response));
          const types = events.map((event) => event.type);
          expect(types).toContain("tool_call");
          expect(types).toContain("tool_result");
          expect(types.at(-1)).toBe("done");
          expect(
            events.filter((event) => event.type === "sentence").map((event) => event.text),
          ).toEqual(["Checking.", "It is 3:15 PM."]);
          expect(events.at(-1)).toMatchObject({
            type: "done",
            model: "test-fast-model",
            outcome: "completed",
            metrics: { firstSentenceMs: expect.any(Number) },
          });
        }),
    ),
  );

  it.effect("answers a paused destructive action through the confirm route", () =>
    withServer(
      {
        replies: [
          {
            frames: [callDelta("delete_thread", '{"threadId":"thread-1"}'), finished],
          },
          { frames: [delta("Deleted it."), finished] },
        ],
      },
      ({ call }) =>
        Effect.gen(function* () {
          const response = yield* Effect.promise(() =>
            postJson(TESS_RUNTIME_TURN_PATH, { input: "Delete thread one" }, call),
          );
          const stream = readSse(response);
          const events: StreamEvent[] = [];
          const paused = yield* Effect.promise(async () => {
            for (;;) {
              const event = await stream.next();
              if (event === null) return null;
              events.push(event);
              if (event.type === "confirmation_required") return event;
            }
          });
          expect(paused).toMatchObject({ toolName: "delete_thread" });

          const confirmed = yield* Effect.promise(() =>
            postJson(
              TESS_RUNTIME_CONFIRM_PATH,
              { confirmationId: paused!.confirmationId, approved: true },
              call,
            ),
          );
          expect(yield* Effect.promise(() => confirmed.json())).toEqual({ resolved: true });

          const rest = yield* Effect.promise(async () => {
            const collected: StreamEvent[] = [];
            for (;;) {
              const event = await stream.next();
              if (event === null) return collected;
              collected.push(event);
            }
          });
          const all = [...events, ...rest];
          const result = all.find((event) => event.type === "tool_result");
          expect(JSON.parse(String(result?.output))).toEqual({
            deleted: true,
            threadId: "thread-1",
          });
          expect(all.at(-1)).toMatchObject({ type: "done", outcome: "completed" });
        }),
    ),
  );

  it.effect("ends a streaming turn when the client aborts it", () =>
    // The sentence is confirmed by the text that follows it, and the model never finishes.
    withServer(
      {
        replies: [
          {
            frames: [delta("It is 3:15 PM."), delta(" Shall I check the threads?")],
            holdOpen: true,
          },
        ],
      },
      ({ call }) =>
        Effect.gen(function* () {
          const response = yield* Effect.promise(() =>
            postJson(TESS_RUNTIME_TURN_PATH, { input: "What time is it?" }, call),
          );
          const stream = readSse(response);
          const firstSentence = yield* Effect.promise(async () => {
            for (;;) {
              const event = await stream.next();
              if (event === null || event.type === "sentence") return event;
            }
          });
          expect(firstSentence).toMatchObject({ type: "sentence", text: "It is 3:15 PM." });

          const aborted = yield* Effect.promise(() =>
            postJson(TESS_RUNTIME_ABORT_PATH, { sessionId: "default" }, call),
          );
          expect(yield* Effect.promise(() => aborted.json())).toEqual({ aborted: true });

          const rest = yield* Effect.promise(async () => {
            const collected: StreamEvent[] = [];
            for (;;) {
              const event = await stream.next();
              if (event === null) return collected;
              collected.push(event);
            }
          });
          expect(rest.at(-1)).toMatchObject({ type: "done", outcome: "aborted" });
        }),
    ),
  );

  it.effect("refuses a turn with a reason instead of a stream while the runtime is off", () =>
    withServer({ replies: [], enabled: false }, ({ call }) =>
      Effect.gen(function* () {
        const response = yield* Effect.promise(() =>
          postJson(TESS_RUNTIME_TURN_PATH, { input: "hello" }, call),
        );
        expect(response.status).toBe(409);
        expect(yield* Effect.promise(() => response.json())).toEqual({ error: "disabled" });
      }),
    ),
  );

  it.effect("rejects a turn whose input is empty", () =>
    withServer({ replies: [] }, ({ call }) =>
      Effect.gen(function* () {
        const response = yield* Effect.promise(() =>
          postJson(TESS_RUNTIME_TURN_PATH, { input: "" }, call),
        );
        expect(response.status).toBe(400);
        expect(yield* Effect.promise(() => response.json())).toEqual({
          error: "invalid_request",
        });
      }),
    ),
  );

  it.effect("reports the turn's trace and clears the conversation on reset", () =>
    withServer(
      { replies: [{ frames: [delta("Hello there."), finished] }] },
      ({ call, tracesPath }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const turn = yield* Effect.promise(() =>
            postJson(TESS_RUNTIME_TURN_PATH, { input: "Hi" }, call),
          );
          yield* Effect.promise(() => readAll(turn));

          const traces = yield* Effect.promise(() =>
            call(`${TESS_RUNTIME_TRACES_PATH}?limit=5`).then((response) => response.json()),
          );
          // "Hi" is a simple utterance, so the fast route answers it with the fast model.
          expect(traces).toMatchObject({
            traces: [{ meta: { model: "test-fast-model", outcome: "completed" } }],
          });
          expect((yield* fs.readFileString(tracesPath)).trim().split("\n")).toHaveLength(1);

          const reset = yield* Effect.promise(() => postJson(TESS_RUNTIME_RESET_PATH, {}, call));
          expect(yield* Effect.promise(() => reset.json())).toEqual({ cleared: true });
          const status = yield* Effect.promise(() =>
            call(TESS_RUNTIME_STATUS_PATH).then((response) => response.json()),
          );
          expect(status).toMatchObject({ messageCount: 0 });
        }),
    ),
  );

  it.effect("pins and releases the session through the maintain route", () =>
    withServer({ replies: [] }, ({ call }) =>
      Effect.gen(function* () {
        const pinned = yield* Effect.promise(() =>
          postJson(TESS_RUNTIME_SESSION_MAINTAIN_PATH, { maintainSession: true }, call),
        );
        expect(pinned.status).toBe(200);
        expect(yield* Effect.promise(() => pinned.json())).toMatchObject({
          sessionId: "default",
          maintainSession: true,
          session: { maintainSession: true, state: "active" },
        });

        const released = yield* Effect.promise(() =>
          postJson(TESS_RUNTIME_SESSION_MAINTAIN_PATH, { maintainSession: false }, call),
        );
        expect(yield* Effect.promise(() => released.json())).toMatchObject({
          maintainSession: false,
        });
      }),
    ),
  );

  it.effect("answers the end-of-session prompt by action or by what was said", () =>
    withServer({ replies: [] }, ({ call }) =>
      Effect.gen(function* () {
        const kept = yield* Effect.promise(() =>
          postJson(TESS_RUNTIME_SESSION_RESPOND_PATH, { action: "keep" }, call),
        );
        expect(kept.status).toBe(200);
        expect(yield* Effect.promise(() => kept.json())).toMatchObject({
          sessionId: "default",
          action: "keep",
          state: "active",
          ended: false,
        });

        const spoken = yield* Effect.promise(() =>
          postJson(
            TESS_RUNTIME_SESSION_RESPOND_PATH,
            { utterance: "You can wrap up when idle." },
            call,
          ),
        );
        expect(yield* Effect.promise(() => spoken.json())).toMatchObject({
          action: "end",
          state: "ended",
          ended: true,
        });

        // Neither a decision nor a reply: nothing to act on.
        const empty = yield* Effect.promise(() =>
          postJson(TESS_RUNTIME_SESSION_RESPOND_PATH, {}, call),
        );
        expect(empty.status).toBe(400);
        expect(yield* Effect.promise(() => empty.json())).toEqual({ error: "invalid_request" });

        const malformed = yield* Effect.promise(() =>
          postJson(TESS_RUNTIME_SESSION_RESPOND_PATH, { action: "maybe" }, call),
        );
        expect(malformed.status).toBe(400);

        const status = yield* Effect.promise(() =>
          call(TESS_RUNTIME_STATUS_PATH).then((response) => response.json()),
        );
        expect(status).toMatchObject({ session: { state: "ended" } });
      }),
    ),
  );

  it.effect("holds the session lifecycle open as server-sent events", () =>
    withServer({ replies: [] }, ({ call }) =>
      Effect.gen(function* () {
        const response = yield* Effect.promise(() => call(TESS_RUNTIME_SESSION_EVENTS_PATH));
        expect(response.status).toBe(200);
        expect(response.headers.get("content-type")).toContain("text/event-stream");
        yield* Effect.promise(() => response.body!.cancel());
      }),
    ),
  );

  it.effect("allows session events but refuses session mutations for a read-only client", () =>
    withServer({ replies: [], scopes: [AuthOrchestrationReadScope] }, ({ call }) =>
      Effect.gen(function* () {
        const maintain = yield* Effect.promise(() =>
          postJson(TESS_RUNTIME_SESSION_MAINTAIN_PATH, { maintainSession: true }, call),
        );
        expect(maintain.status).toBe(403);
        const respond = yield* Effect.promise(() =>
          postJson(TESS_RUNTIME_SESSION_RESPOND_PATH, { action: "keep" }, call),
        );
        expect(respond.status).toBe(403);
        const events = yield* Effect.promise(() => call(TESS_RUNTIME_SESSION_EVENTS_PATH));
        expect(events.status).toBe(200);
        yield* Effect.promise(() => events.body!.cancel());
      }),
    ),
  );

  it.effect("keeps archive deletion and activity controls behind operate access", () =>
    withServer({ replies: [], scopes: [AuthOrchestrationReadScope] }, ({ call }) =>
      Effect.gen(function* () {
        for (const [path, body] of [
          [TESS_RUNTIME_SESSION_DELETE_PATH, { sessionId: "missing" }],
          [TESS_RUNTIME_ACTIVITY_PAUSE_PATH, { durationMs: 60_000 }],
          [TESS_RUNTIME_ACTIVITY_DELETE_PATH, { all: true }],
        ] as const) {
          const response = yield* Effect.promise(() => postJson(path, body, call));
          expect(response.status).toBe(403);
        }
        const archives = yield* Effect.promise(() => call(TESS_RUNTIME_SESSIONS_PATH));
        expect(archives.status).toBe(200);
        const activity = yield* Effect.promise(() => call(TESS_RUNTIME_ACTIVITY_PATH));
        expect(activity.status).toBe(200);
      }),
    ),
  );

  it.effect("lists, reads, deletes, and streams archived Tess sessions", () =>
    withServer({ replies: [{ frames: [delta("Archived answer."), finished] }] }, ({ call }) =>
      Effect.gen(function* () {
        const turn = yield* Effect.promise(() =>
          postJson(TESS_RUNTIME_TURN_PATH, { input: "Archive this session." }, call),
        );
        expect(turn.status).toBe(200);
        const turnEvents = yield* Effect.promise(() => readAll(turn));
        expect(turnEvents.at(-1)).toMatchObject({ type: "done", outcome: "completed" });

        const listed = yield* Effect.promise(() => call(TESS_RUNTIME_SESSIONS_PATH));
        expect(listed.status).toBe(200);
        const listBody = (yield* Effect.promise(() => listed.json())) as {
          sessions: Array<Record<string, unknown>>;
        };
        expect(listBody.sessions).toHaveLength(1);
        expect(listBody.sessions[0]).toMatchObject({
          logicalSessionId: "default",
          state: "active",
          messageCount: 2,
          traceCount: 1,
        });
        const sessionId = String(listBody.sessions[0]!.sessionId);

        const read = yield* Effect.promise(() =>
          postJson(TESS_RUNTIME_SESSION_READ_PATH, { sessionId }, call),
        );
        expect(read.status).toBe(200);
        const readBody = (yield* Effect.promise(() => read.json())) as {
          session: { messages: Array<Record<string, unknown>>; traces: Array<unknown> };
        };
        expect(readBody.session.messages).toEqual([
          { role: "user", content: "Archive this session." },
          { role: "assistant", content: "Archived answer." },
        ]);
        expect(readBody.session.traces).toHaveLength(1);

        const events = yield* Effect.promise(() => call(TESS_RUNTIME_SESSION_ARCHIVE_EVENTS_PATH));
        expect(events.status).toBe(200);
        expect(events.headers.get("content-type")).toContain("text/event-stream");
        yield* Effect.promise(() => events.body!.cancel());

        const deleted = yield* Effect.promise(() =>
          postJson(TESS_RUNTIME_SESSION_DELETE_PATH, { sessionId }, call),
        );
        expect(deleted.status).toBe(200);
        const missing = yield* Effect.promise(() =>
          postJson(TESS_RUNTIME_SESSION_READ_PATH, { sessionId }, call),
        );
        expect(missing.status).toBe(404);
      }),
    ),
  );

  it.effect("serves activity status, actions, deep look, rollup, and deletion routes", () =>
    withServer(
      {
        replies: [],
        activity: {
          exclude: (app) =>
            Effect.succeed({
              settings: {
                enabled: true,
                pausedUntil: null,
                excludedApps: [app],
                retentionDays: 7,
              },
              recording: true,
              permission: "granted",
              permissionDetail: null,
              storageBytes: 0,
              eventCount: 0,
              lastEventAt: null,
              lastWriteAt: null,
              latestActivity: null,
              nowText: null,
              recentText: null,
              lastRollupAt: null,
              rollupCount: 0,
            }),
        },
      },
      ({ call }) =>
        Effect.promise(async () => {
          const status = await call(TESS_RUNTIME_ACTIVITY_PATH);
          expect(status.status).toBe(200);
          const statusBody = (await status.json()) as { status: { recording: boolean } };
          expect(statusBody.status.recording).toBe(true);

          for (const [path, body] of [
            [TESS_RUNTIME_ACTIVITY_LIST_PATH, { limit: 10 }],
            [TESS_RUNTIME_ACTIVITY_PAUSE_PATH, { durationMs: 60_000 }],
            [TESS_RUNTIME_ACTIVITY_RESUME_PATH, {}],
            [TESS_RUNTIME_ACTIVITY_INCLUDE_PATH, { app: "com.apple.Safari" }],
            [TESS_RUNTIME_ACTIVITY_DELETE_PATH, { all: true }],
            [TESS_RUNTIME_ACTIVITY_DEEP_LOOK_PATH, { keep: false, maxChars: 500 }],
            [TESS_RUNTIME_ACTIVITY_ROLLUP_PATH, {}],
          ] as const) {
            const response = await postJson(path, body, call);
            expect(response.status).toBe(200);
          }

          const excluded = await postJson(
            TESS_RUNTIME_ACTIVITY_EXCLUDE_PATH,
            { app: "com.apple.Safari" },
            call,
          );
          expect(excluded.status).toBe(200);
          const excludedBody = (await excluded.json()) as {
            status: { settings: { excludedApps: ReadonlyArray<string> } };
          };
          expect(excludedBody.status.settings.excludedApps).toEqual(["com.apple.Safari"]);
        }),
    ),
  );

  it.effect("serves profile, live awareness, and context preview capabilities", () =>
    withServer({ replies: [] }, ({ call }) =>
      Effect.gen(function* () {
        const profile = yield* Effect.promise(() => call(TESS_RUNTIME_PROFILE_PATH));
        expect(profile.status).toBe(200);
        const profileBody = (yield* Effect.promise(() => profile.json())) as Record<
          string,
          unknown
        >;
        expect(profileBody).toHaveProperty("profile");

        const updated = yield* Effect.promise(() =>
          postJson(TESS_RUNTIME_PROFILE_PATH, { tone: "direct" }, call),
        );
        expect(updated.status).toBe(200);
        const reset = yield* Effect.promise(() =>
          postJson(TESS_RUNTIME_PROFILE_RESET_PATH, {}, call),
        );
        expect(reset.status).toBe(200);

        const live = yield* Effect.promise(() => call(TESS_RUNTIME_LIVE_PATH));
        expect(live.status).toBe(200);
        const liveBody = (yield* Effect.promise(() => live.json())) as Record<string, unknown>;
        expect(liveBody).toMatchObject({ state: { enabled: true, runningAgents: 0 } });
        const disabled = yield* Effect.promise(() =>
          postJson(TESS_RUNTIME_LIVE_ENABLED_PATH, { enabled: false }, call),
        );
        expect(disabled.status).toBe(200);
        const dismissed = yield* Effect.promise(() =>
          postJson(TESS_RUNTIME_LIVE_DISMISS_PATH, { activityId: "live-test" }, call),
        );
        expect(dismissed.status).toBe(200);
        const restored = yield* Effect.promise(() =>
          postJson(TESS_RUNTIME_LIVE_RESTORE_PATH, { activityId: "live-test" }, call),
        );
        expect(restored.status).toBe(200);

        const preview = yield* Effect.promise(() =>
          postJson(TESS_RUNTIME_CONTEXT_PREVIEW_PATH, { input: "what just failed?" }, call),
        );
        expect(preview.status).toBe(200);
        const previewBody = (yield* Effect.promise(() => preview.json())) as Record<
          string,
          unknown
        >;
        expect(previewBody).toMatchObject({
          text: "",
          retentionOk: false,
          memoryIds: [],
          projectIds: [],
          threadIds: [],
        });
        expect(typeof previewBody.assemblyMs).toBe("number");
        expect(typeof previewBody.sourceBytes).toBe("number");

        const profileEvents = yield* Effect.promise(() => call(TESS_RUNTIME_PROFILE_EVENTS_PATH));
        expect(profileEvents.status).toBe(200);
        const liveEvents = yield* Effect.promise(() => call(TESS_RUNTIME_LIVE_EVENTS_PATH));
        expect(liveEvents.status).toBe(200);
      }),
    ),
  );

  it.effect("serves RSI approval data and refuses it without the operate scope", () =>
    withServer({ replies: [] }, ({ call }) =>
      Effect.gen(function* () {
        const status = yield* Effect.promise(() => call(TESS_RSI_STATUS_PATH));
        expect(status.status).toBe(200);
        const cycle = yield* Effect.promise(() =>
          postJson(TESS_RSI_CYCLE_PATH, { maxVariants: 6 }, call),
        );
        expect(cycle.status).toBe(200);
        const cycleBody = (yield* Effect.promise(() => cycle.json())) as {
          readonly proposals: ReadonlyArray<{ readonly id: string; readonly status: string }>;
          readonly variants: ReadonlyArray<unknown>;
        };
        expect(cycleBody.variants).toHaveLength(6);
        expect(cycleBody.proposals).toHaveLength(3);
        const proposal = cycleBody.proposals[0]!;

        const page = yield* Effect.promise(() => call(TESS_RSI_APPROVAL_PAGE_PATH));
        expect(page.status).toBe(200);
        const pageBody = (yield* Effect.promise(() => page.json())) as {
          readonly pendingProposals: ReadonlyArray<{ readonly id: string }>;
          readonly capabilities: ReadonlyArray<unknown>;
        };
        expect(pageBody.pendingProposals.map((entry) => entry.id)).toContain(proposal.id);
        expect(pageBody.capabilities.length).toBeGreaterThanOrEqual(7);

        const approved = yield* Effect.promise(() =>
          postJson(
            TESS_RSI_APPROVAL_DECISION_PATH,
            { proposalId: proposal.id, approved: true },
            call,
          ),
        );
        expect(approved.status).toBe(200);
        const rolledBack = yield* Effect.promise(() =>
          postJson(TESS_RSI_ROLLBACK_PATH, { proposalId: proposal.id }, call),
        );
        expect(rolledBack.status).toBe(200);
        const rollbackBody = (yield* Effect.promise(() => rolledBack.json())) as {
          readonly proposal: { readonly status: string };
        };
        expect(rollbackBody.proposal.status).toBe("rolled_back");

        const capabilities = yield* Effect.promise(() => call(TESS_RSI_CAPABILITIES_PATH));
        expect(capabilities.status).toBe(200);
      }),
    ),
  );

  it.effect("refuses RSI routes without the operate scope", () =>
    withServer({ replies: [], scopes: [AuthOrchestrationReadScope] }, ({ call }) =>
      Effect.gen(function* () {
        const status = yield* Effect.promise(() => call(TESS_RSI_STATUS_PATH));
        expect(status.status).toBe(403);
        const kill = yield* Effect.promise(() =>
          postJson(TESS_RSI_KILL_SWITCH_PATH, { engaged: true }, call),
        );
        expect(kill.status).toBe(403);
      }),
    ),
  );
});
