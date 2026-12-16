import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { EnvironmentId, type TessEntityHost } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { expect } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as IdentityVerification from "../identity/IdentityVerificationService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as ServerSettings from "../serverSettings.ts";
import { initialTessEntityStoredState, TessEntityStore } from "./entity/TessEntityStore.ts";
import * as TessModelClient from "./TessModelClient.ts";

const capabilities: TessEntityHost["capabilities"] = {
  microphone: false,
  camera: false,
  screen: false,
  touchId: false,
  localModels: true,
  foregroundComputerControl: false,
  backgroundWorkspace: true,
  visibleBrowser: false,
  headlessBrowser: true,
  workers: true,
};

const peerResolution = {
  link: {},
  url: "https://peer.example.test",
  token: "peer-token",
  capabilities,
} as unknown as PeerLinks.ResolvedPeerLink;

const host = (hostId: string): TessEntityHost => ({
  hostId,
  environmentId: EnvironmentId.make(hostId),
  kind: "server",
  label: hostId,
  urls: [],
  capabilities,
  lastSeenAt: "2026-12-05T00:00:00.000Z",
  stateVersion: 1,
  reachable: true,
  resources: {
    cpuPercent: 10,
    memoryPercent: 20,
    load1: 0,
    load5: 0,
    load15: 0,
    sampledAt: "2026-12-05T00:00:00.000Z",
  },
  machineSetup: {
    state: "ready",
    approved: true,
    installed: true,
    versionCompatible: true,
    homeCreated: true,
    models: [],
    ttsTiers: [],
    steps: [],
    installPlan: [],
    detail: null,
    updatedAt: "2026-12-05T00:00:00.000Z",
  },
});

const layerHttp = (
  responses: ReadonlyArray<Response>,
  calls: HttpClientRequest.HttpClientRequest[],
) => {
  const remaining = [...responses];
  return Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) => {
      calls.push(request);
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          remaining.shift() ?? new Response("no more scripted replies", { status: 500 }),
        ),
      );
    }),
  );
};

const makePeerEvents = () => ({
  outcomes: [] as Array<{ environmentId: EnvironmentId; error: string | null }>,
  relinks: [] as Array<EnvironmentId>,
});

const makeLayer = (
  httpLayer: Layer.Layer<HttpClient.HttpClient>,
  placementMode: "local" | "host" = "host",
  peerEvents: ReturnType<typeof makePeerEvents> = makePeerEvents(),
) => {
  const serverConfig = ServerConfig.layerTest(process.cwd(), { prefix: "t3-model-offload-" }).pipe(
    Layer.provide(NodeServices.layer),
  );
  const base = Layer.mergeAll(
    NodeServices.layer,
    serverConfig,
    httpLayer,
    Layer.mock(ServerEnvironment.ServerEnvironment)({
      getEnvironmentId: Effect.succeed(EnvironmentId.make("local")),
    }),
    Layer.mock(IdentityVerification.IdentityVerificationService)({
      signDevicePayload: () =>
        Effect.succeed({
          deviceId: "test-device",
          publicKey: "test-public-key",
          signature: "test-peer-signature",
        }),
    }),
    Layer.mock(PeerLinks.PeerLinks)({
      resolve: () => Effect.succeed(peerResolution),
      recordOutcome: (environmentId, outcome) =>
        Effect.sync(() => {
          peerEvents.outcomes.push({ environmentId, error: outcome.error });
        }),
      requireRelink: (environmentId) =>
        Effect.sync(() => {
          peerEvents.relinks.push(environmentId);
        }),
    }),
    ServerSettings.layerTest({
      tessModelPlacement: {
        mind: { mode: placementMode, hostId: placementMode === "host" ? "peer" : null },
        tts: { mode: "local", hostId: null },
      },
    }),
  );
  return TessModelClient.layer.pipe(Layer.provideMerge(base));
};

const writeOffloadEntityState = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const store = new TessEntityStore(`${config.stateDir}/tess/entity/entity-store.json`);
  yield* Effect.sync(() =>
    store.write({
      ...initialTessEntityStoredState({
        localHostId: "local",
        nowIso: "2026-12-05T00:00:00.000Z",
      }),
      hosts: [host("local"), host("peer")],
    }),
  );
});

const chatRequest: TessModelClient.TessModelChatRequest = {
  providerMode: "openai-compatible",
  baseUrl: "https://models.example.test/v1",
  apiKey: "local-model-key",
  model: "test-model",
  systemPrompt: "Answer briefly.",
  messages: [{ role: "user", content: "hello" }],
  tools: [],
};

const sseBody = (frames: ReadonlyArray<unknown>) =>
  frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("");

const sseResponse = (frames: ReadonlyArray<unknown>, status = 200) =>
  new Response(sseBody(frames), {
    status,
    headers: { "content-type": "text/event-stream" },
  });

const peerFrames = (text: string): ReadonlyArray<unknown> => [
  { type: "text_delta", text },
  { type: "finish", finishReason: "stop" },
];

const openAiFrames = (text: string): ReadonlyArray<unknown> => [
  { choices: [{ delta: { content: text } }] },
  { choices: [{ delta: {}, finish_reason: "stop" }] },
];

const collectChat = (
  client: TessModelClient.TessModelClient["Service"],
  request: TessModelClient.TessModelChatRequest = chatRequest,
) => Stream.runCollect(client.streamChat(request)).pipe(Effect.map(Array.from));

const runWithHttp = <A, E, R>(
  responses: ReadonlyArray<Response>,
  body: (calls: ReadonlyArray<HttpClientRequest.HttpClientRequest>) => Effect.Effect<A, E, R>,
  peerEvents: ReturnType<typeof makePeerEvents> = makePeerEvents(),
) => {
  const calls: HttpClientRequest.HttpClientRequest[] = [];
  return body(calls).pipe(
    Effect.provide(makeLayer(layerHttp(responses, calls), "host", peerEvents)),
  );
};

it.effect("sends the same cacheable OpenAI system message in warm and real requests", () =>
  runWithHttp([sseResponse(openAiFrames("warm")), sseResponse(openAiFrames("answer"))], (calls) =>
    Effect.gen(function* () {
      const client = yield* TessModelClient.TessModelClient;
      const prefix = "Stable instructions";
      const request = {
        ...chatRequest,
        baseUrl: "https://api.openai.com/v1",
        model: "gpt-4.1",
        systemPromptPrefix: prefix,
        disableOffload: true,
      };
      yield* collectChat(client, { ...request, systemPrompt: prefix, maxTokens: 1 });
      yield* collectChat(client, { ...request, systemPrompt: `${prefix}\n\nTurn context` });
      const bodies = calls.map(({ body }) =>
        body._tag === "Uint8Array" ? JSON.parse(new TextDecoder().decode(body.body)) : null,
      );
      expect(bodies[0]).toMatchObject({
        max_completion_tokens: 1,
        messages: [
          { role: "system", content: prefix },
          { role: "user", content: "hello" },
        ],
      });
      expect(bodies[1]).toMatchObject({
        messages: [
          { role: "system", content: prefix },
          { role: "system", content: "Turn context" },
          { role: "user", content: "hello" },
        ],
      });
    }),
  ),
);

it.effect(
  "streams mind inference from the approved peer without exposing local provider secrets",
  () =>
    runWithHttp([sseResponse(peerFrames("peer answer"))], (calls) =>
      Effect.gen(function* () {
        yield* writeOffloadEntityState;
        const client = yield* TessModelClient.TessModelClient;

        const chunks = yield* collectChat(client);

        expect(chunks).toEqual([
          { type: "text_delta", text: "peer answer" },
          { type: "finish", finishReason: "stop" },
        ]);
        expect(calls).toHaveLength(1);
        expect(calls[0]?.url).toBe("https://peer.example.test/api/tess/entity/peer/model-stream");
        expect(calls[0]?.headers.authorization).toBe("Bearer peer-token");
        expect(calls[0]?.headers["x-tess-peer-environment"]).toBe("local");
        expect(calls[0]?.headers["x-tess-peer-signature"]).toBe("test-peer-signature");
        const body =
          calls[0]?.body._tag === "Uint8Array"
            ? (JSON.parse(new TextDecoder().decode(calls[0].body.body)) as Record<string, unknown>)
            : null;
        expect(body).not.toHaveProperty("apiKey");
        expect(body).not.toHaveProperty("baseUrl");
        expect(body).toMatchObject({ model: "test-model", systemPrompt: "Answer briefly." });
      }),
    ),
);

it.effect("falls back to the local model when the peer refuses before streaming", () =>
  runWithHttp(
    [new Response("busy", { status: 503 }), sseResponse(openAiFrames("local answer"))],
    (calls) =>
      Effect.gen(function* () {
        yield* writeOffloadEntityState;
        const client = yield* TessModelClient.TessModelClient;

        const chunks = yield* collectChat(client);

        expect(chunks).toContainEqual({ type: "text_delta", text: "local answer" });
        expect(calls).toHaveLength(2);
        expect(calls[1]?.url).toBe("https://models.example.test/v1/chat/completions");
      }),
  ),
);

it.effect("falls back locally when the peer stream errors before its first token", () =>
  runWithHttp(
    [
      sseResponse([{ type: "error", detail: "peer model unavailable" }]),
      sseResponse(openAiFrames("local recovery")),
    ],
    (calls) =>
      Effect.gen(function* () {
        yield* writeOffloadEntityState;
        const client = yield* TessModelClient.TessModelClient;

        const chunks = yield* collectChat(client);

        expect(chunks).toContainEqual({ type: "text_delta", text: "local recovery" });
        expect(calls).toHaveLength(2);
      }),
  ),
);

it.effect("does not retry locally after peer tokens have already started", () =>
  runWithHttp(
    [
      sseResponse([
        { type: "text_delta", text: "partial" },
        { type: "error", detail: "peer crashed" },
      ]),
      sseResponse(openAiFrames("duplicate local answer")),
    ],
    (calls) =>
      Effect.gen(function* () {
        yield* writeOffloadEntityState;
        const client = yield* TessModelClient.TessModelClient;

        const exit = yield* Effect.exit(collectChat(client));

        expect(Exit.isFailure(exit)).toBe(true);
        expect(calls).toHaveLength(1);
      }),
  ),
);

it.effect("does not mark the peer link failing when model offload gets a transient 5xx", () => {
  const peerEvents = makePeerEvents();
  return runWithHttp(
    [new Response("busy", { status: 503 }), sseResponse(openAiFrames("local answer"))],
    () =>
      Effect.gen(function* () {
        yield* writeOffloadEntityState;
        const client = yield* TessModelClient.TessModelClient;

        const chunks = yield* collectChat(client);

        expect(chunks).toContainEqual({ type: "text_delta", text: "local answer" });
        expect(peerEvents.outcomes).toEqual([]);
        expect(peerEvents.relinks).toEqual([]);
      }),
    peerEvents,
  );
});

it.effect("does not mark the peer link failing when model offload times out", () => {
  const peerEvents = makePeerEvents();
  const started = Deferred.makeUnsafe<void>();
  const responses = [sseResponse(openAiFrames("local answer"))];
  const calls: HttpClientRequest.HttpClientRequest[] = [];
  const pendingHttp = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) => {
      calls.push(request);
      if (calls.length === 1) {
        return Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never));
      }
      return Effect.succeed(HttpClientResponse.fromWeb(request, responses.shift()!));
    }),
  );
  return Effect.gen(function* () {
    yield* writeOffloadEntityState;
    const client = yield* TessModelClient.TessModelClient;
    const pending = yield* collectChat(client).pipe(Effect.forkScoped);
    yield* Deferred.await(started);
    yield* TestClock.adjust(Duration.seconds(11));
    expect(yield* Fiber.join(pending)).toContainEqual({
      type: "text_delta",
      text: "local answer",
    });
    expect(peerEvents.outcomes).toEqual([]);
    expect(peerEvents.relinks).toEqual([]);
  }).pipe(Effect.provide(makeLayer(pendingHttp, "host", peerEvents)));
});

it.effect("requires relinking when model offload is rejected with 401", () => {
  const peerEvents = makePeerEvents();
  return runWithHttp(
    [new Response("unauthorized", { status: 401 }), sseResponse(openAiFrames("local answer"))],
    () =>
      Effect.gen(function* () {
        yield* writeOffloadEntityState;
        const client = yield* TessModelClient.TessModelClient;

        const chunks = yield* collectChat(client);

        expect(chunks).toContainEqual({ type: "text_delta", text: "local answer" });
        expect(peerEvents.relinks).toEqual([EnvironmentId.make("peer")]);
        expect(peerEvents.outcomes).toEqual([]);
      }),
    peerEvents,
  );
});

it.effect("disableOffload keeps even an approved placement on the local model", () =>
  runWithHttp([sseResponse(openAiFrames("forced local"))], (calls) =>
    Effect.gen(function* () {
      yield* writeOffloadEntityState;
      const client = yield* TessModelClient.TessModelClient;

      const chunks = yield* collectChat(client, { ...chatRequest, disableOffload: true });

      expect(chunks).toContainEqual({ type: "text_delta", text: "forced local" });
      expect(calls).toHaveLength(1);
      expect(calls[0]?.url).toBe("https://models.example.test/v1/chat/completions");
    }),
  ),
);
