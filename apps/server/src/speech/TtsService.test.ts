import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import {
  DEFAULT_TTS_MODEL_ID,
  EnvironmentId,
  type TessEntityHost,
  VOICE_MEMORY_BUDGET_BYTES,
} from "@t3tools/contracts";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { afterEach, beforeEach, expect, vi } from "vite-plus/test";

import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as IdentityVerification from "../identity/IdentityVerificationService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as ServerSettings from "../serverSettings.ts";
import { initialTessEntityStoredState, TessEntityStore } from "../tess/entity/TessEntityStore.ts";
import { SYSTEM_TTS_MODEL_ID } from "./ttsModel.ts";
import * as TtsModelStore from "./TtsModelStore.ts";
import * as TtsService from "./TtsService.ts";
import * as VoiceMemoryCoordinator from "./VoiceMemoryCoordinator.ts";

const mocks = vi.hoisted(() => {
  const wav = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0, 0, 0]);
  const workerDispose = vi.fn(async () => undefined);
  const workerSynthesize = vi.fn(
    async (_input: {
      text: string;
      voiceId: string;
      voicePath: string;
      rate: number;
      renderPlan?: unknown;
    }) => wav,
  );
  const pythonStart = vi.fn();
  const loadNativeTtsWorker = vi.fn(async () => ({
    engine: "kokoro-onnx" as const,
    synthesize: workerSynthesize,
    rssBytes: () => 185 * 1_024 * 1_024,
    dispose: workerDispose,
  }));
  const synthesizeWithMacOsSay = vi.fn(
    async (_input: { text: string; voiceId: string; rate: number; signal: AbortSignal }) => wav,
  );
  return {
    wav,
    workerDispose,
    workerSynthesize,
    loadNativeTtsWorker,
    synthesizeWithMacOsSay,
    pythonStart,
    installedFiles: new Set<string>(),
  };
});

vi.mock("./ttsWorker.ts", () => ({
  loadNativeTtsWorker: mocks.loadNativeTtsWorker,
  synthesizeWithMacOsSay: mocks.synthesizeWithMacOsSay,
}));

vi.mock("./pythonJsonLines.ts", () => ({
  PythonJsonLinesProcess: { start: mocks.pythonStart },
}));

const storeLayer = Layer.succeed(
  TtsModelStore.TtsModelStore,
  TtsModelStore.TtsModelStore.of({
    isReady: (file) => Effect.sync(() => mocks.installedFiles.has(file.localFilename)),
    installedPath: (file) =>
      Effect.sync(() =>
        mocks.installedFiles.has(file.localFilename)
          ? `/mock/tts/${file.localFilename}`
          : undefined,
      ),
    download: (file) =>
      Effect.sync(() => {
        mocks.installedFiles.add(file.localFilename);
        return `/mock/tts/${file.localFilename}`;
      }),
    linkedFrom: () => Effect.undefined,
    remove: (file) =>
      Effect.sync(() => {
        mocks.installedFiles.delete(file.localFilename);
      }),
  }),
);

const peerResolution = {
  link: {},
  url: "https://peer.example.test",
  token: "peer-token",
  capabilities: {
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
  },
} as unknown as PeerLinks.ResolvedPeerLink;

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
  platform: NodeJS.Platform = "darwin",
  settingsOverrides: Parameters<typeof ServerSettings.layerTest>[0] = {},
  httpLayer: Layer.Layer<HttpClient.HttpClient> = layerHttp([], []),
  flags: Partial<FeatureFlags.FeatureFlagValues> = {},
  peerEvents: ReturnType<typeof makePeerEvents> = makePeerEvents(),
) => {
  const serverConfig = ServerConfig.layerTest(process.cwd(), { prefix: "t3-tts-offload-" }).pipe(
    Layer.provide(NodeServices.layer),
  );
  const base = Layer.mergeAll(
    NodeServices.layer,
    serverConfig,
    VoiceMemoryCoordinator.layer,
    FeatureFlags.layerTest(flags),
    storeLayer,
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
      ttsModelId: DEFAULT_TTS_MODEL_ID,
      ttsVoiceId: "af_heart",
      ttsRate: 1.0,
      ttsModelUnloadTimeout: "min_2",
      ...settingsOverrides,
    }),
    Layer.succeed(HostProcess.Platform, platform),
  );
  return TtsService.layer.pipe(Layer.provideMerge(base));
};

const host = (
  hostId: string,
  options?: { approved?: boolean; reachable?: boolean; tierReady?: boolean },
): TessEntityHost => ({
  hostId,
  environmentId: EnvironmentId.make(hostId),
  kind: "server",
  label: hostId,
  urls: [],
  capabilities: {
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
  },
  lastSeenAt: "2026-12-05T00:00:00.000Z",
  stateVersion: 1,
  reachable: options?.reachable ?? true,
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
    approved: options?.approved ?? true,
    installed: true,
    versionCompatible: true,
    homeCreated: true,
    models: [],
    ttsTiers: [
      {
        tierId: "local-low",
        label: "Low memory local",
        ready: options?.tierReady ?? true,
        activeModelId: "kokoro-onnx-compat",
        reasons: [],
      },
    ],
    steps: [],
    installPlan: [],
    detail: null,
    updatedAt: "2026-12-05T00:00:00.000Z",
  },
});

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

const hostPlacementSettings = {
  tessModelPlacement: {
    mind: { mode: "local" as const, hostId: null },
    tts: { mode: "host" as const, hostId: "peer" },
  },
};

afterEach(() => {
  vi.unstubAllGlobals();
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.installedFiles.clear();
  mocks.workerSynthesize.mockResolvedValue(mocks.wav);
  mocks.synthesizeWithMacOsSay.mockResolvedValue(mocks.wav);
});

it.effect(
  "emits the first PCM segment while the next render is pending and disposes on abort",
  () =>
    Effect.gen(function* () {
      const tts = yield* TtsService.TtsService;
      yield* tts.downloadModel(DEFAULT_TTS_MODEL_ID);
      const started = Deferred.makeUnsafe<void>();
      const pending = Promise.withResolvers<Uint8Array<ArrayBuffer>>();
      const wav = new Uint8Array(46);
      wav.set([12, 34], 44);
      mocks.workerSynthesize.mockResolvedValueOnce(wav).mockImplementationOnce(() => {
        Deferred.doneUnsafe(started, Effect.void);
        return pending.promise;
      });
      const audio = yield* tts.stream({
        modelId: DEFAULT_TTS_MODEL_ID,
        text: "Here is the first segment. Here is the second segment.",
      });
      const first = Deferred.makeUnsafe<Uint8Array>();
      const fiber = yield* audio.pipe(
        Stream.tap((chunk) => Deferred.succeed(first, chunk)),
        Stream.runDrain,
        Effect.forkScoped,
      );
      expect(yield* Deferred.await(first)).toEqual(new Uint8Array([12, 34]));
      yield* Deferred.await(started);
      yield* Fiber.interrupt(fiber);
      pending.resolve(wav);
      expect(mocks.workerDispose).toHaveBeenCalledTimes(1);
      expect(
        yield* tts.synthesize({
          modelId: DEFAULT_TTS_MODEL_ID,
          text: "Ready.",
        }),
      ).toEqual(mocks.wav);
      expect(mocks.loadNativeTtsWorker).toHaveBeenCalledTimes(2);
    }).pipe(Effect.provide(makeLayer())),
);

it.effect(
  "falls back to zero-RAM macOS system voice when local ONNX weights are not installed",
  () =>
    Effect.gen(function* () {
      const tts = yield* TtsService.TtsService;
      const status = yield* tts.status;
      expect(status.supported).toBe(true);
      if (status.supported) {
        expect(status.state).toBe("ready");
        expect(status.engine).toBe("system");
        expect(status.systemFallbackAvailable).toBe(true);
        expect(status.memory.totalRssBytes).toBe(0);
      }

      const audio = yield* tts.synthesize({ text: "Hello from Tess." });
      expect(audio).toEqual(mocks.wav);
      expect(mocks.synthesizeWithMacOsSay).toHaveBeenCalledTimes(1);
      expect(mocks.loadNativeTtsWorker).not.toHaveBeenCalled();
    }).pipe(Effect.provide(makeLayer("darwin"))),
);

it.effect(
  "synthesizes with Kokoro ONNX, evicts idle STT to stay under 1 GB, and unloads on idle",
  () =>
    Effect.gen(function* () {
      mocks.installedFiles.add("kokoro-82m-v1.0-q8f16.onnx");
      mocks.installedFiles.add("kokoro-af_heart.bin");

      const tts = yield* TtsService.TtsService;
      const memory = yield* VoiceMemoryCoordinator.VoiceMemoryCoordinator;

      // Simulate an idle 820 MB Parakeet STT worker already loaded in memory.
      const sttUnloaded = vi.fn();
      yield* memory.report("stt", {
        loaded: true,
        active: false,
        rssBytes: 820 * 1_024 * 1_024,
        unload: () =>
          Effect.sync(() => {
            sttUnloaded();
          }).pipe(Effect.andThen(memory.report("stt", { loaded: false, rssBytes: 0 }))),
      });

      const audio = yield* tts.synthesize({ text: "Build is green." });
      expect(audio).toEqual(mocks.wav);
      expect(mocks.loadNativeTtsWorker).toHaveBeenCalledTimes(1);
      expect(mocks.workerSynthesize).toHaveBeenCalledWith({
        text: "Build is green.",
        voiceId: "af_heart",
        voicePath: "/mock/tts/kokoro-af_heart.bin",
        rate: 1.0,
      });
      // Combined 820 MB + 185 MB = 1005 MB > 960 MB soft ceiling, so idle STT was evicted first.
      expect(sttUnloaded).toHaveBeenCalledTimes(1);

      const snapshot = yield* memory.snapshot;
      expect(snapshot.sttLoaded).toBe(false);
      expect(snapshot.ttsLoaded).toBe(true);
      expect(snapshot.totalRssBytes).toBeLessThanOrEqual(VOICE_MEMORY_BUDGET_BYTES);

      // Advance test clock to 1 ms before the 2-minute idle unload timeout, then across it.
      yield* TestClock.adjust(2 * 60_000 - 1);
      expect(mocks.workerDispose).not.toHaveBeenCalled();
      yield* TestClock.adjust(1);
      expect(mocks.workerDispose).toHaveBeenCalledTimes(1);
      const afterUnload = yield* memory.snapshot;
      expect(afterUnload.ttsLoaded).toBe(false);
      expect(afterUnload.totalRssBytes).toBe(0);
    }).pipe(Effect.provide(makeLayer("darwin"))),
);

it.effect("cancels in-flight TTS synthesis immediately on barge-in interruption", () =>
  Effect.gen(function* () {
    mocks.installedFiles.add("kokoro-82m-v1.0-q8f16.onnx");
    mocks.installedFiles.add("kokoro-af_heart.bin");

    const started = yield* Deferred.make<void>();
    mocks.workerSynthesize.mockImplementationOnce(
      () =>
        new Promise((_resolve) => {
          Deferred.doneUnsafe(started, Exit.void);
        }),
    );

    const tts = yield* TtsService.TtsService;
    const fiber = yield* tts.synthesize({ text: "Long spoken answer..." }).pipe(Effect.forkChild);
    yield* Deferred.await(started);
    yield* Fiber.interrupt(fiber);

    expect(mocks.workerDispose).toHaveBeenCalled();
  }).pipe(Effect.provide(makeLayer("darwin"))),
);

it.effect("routes the single tts_output contract through the low-tier registry candidate", () =>
  Effect.gen(function* () {
    mocks.installedFiles.add("kokoro-82m-v1.0-q8f16.onnx");
    mocks.installedFiles.add("kokoro-af_heart.bin");
    const tts = yield* TtsService.TtsService;
    const audio = yield* tts.synthesize({ text: "Tiered hello.", tierId: "local-low" });
    expect(audio).toEqual(mocks.wav);
    expect(mocks.workerSynthesize).toHaveBeenCalledWith({
      text: "Tiered hello.",
      voiceId: "af_heart",
      voicePath: "/mock/tts/kokoro-af_heart.bin",
      rate: 1.0,
    });
  }).pipe(Effect.provide(makeLayer("darwin"))),
);

it.effect(
  "routes expressive cloud speech through provider adapters without exposing provider choice",
  () =>
    Effect.gen(function* () {
      const cloudAudio = new Uint8Array([0x49, 0x44, 0x33, 4, 5]);
      const fetchMock = vi.fn(async () => new Response(cloudAudio, { status: 200 }));
      vi.stubGlobal("fetch", fetchMock);
      const tts = yield* TtsService.TtsService;

      const audio = yield* tts.synthesize({
        text: "A warmer hello.",
        tierId: "cloud-expressive",
        direction: "warm",
      });

      expect(audio).toEqual(cloudAudio);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0]! as unknown as [string, { body: string }];
      expect(url).toContain("/v1/text-to-speech/");
      expect(JSON.parse(init.body)).toMatchObject({
        text: "A warmer hello.",
        model_id: "eleven_v4_turbo",
      });
      expect(mocks.loadNativeTtsWorker).not.toHaveBeenCalled();
    }).pipe(
      Effect.provide(
        makeLayer("darwin", {
          cloudSpeechCredentials: { eleven: "eleven-key" },
        }),
      ),
    ),
);

it.effect("refuses a registered tier that has no installed runtime adapter yet", () =>
  Effect.gen(function* () {
    const tts = yield* TtsService.TtsService;
    const exit = yield* Effect.exit(tts.synthesize({ text: "Hello.", tierId: "local-high" }));
    expect(Exit.isFailure(exit)).toBe(true);
    expect(mocks.loadNativeTtsWorker).not.toHaveBeenCalled();
  }).pipe(Effect.provide(makeLayer("darwin"))),
);

it.effect("allows selecting the zero-RAM system voice model explicitly", () =>
  Effect.gen(function* () {
    const tts = yield* TtsService.TtsService;
    const updated = yield* tts.selectModel(SYSTEM_TTS_MODEL_ID);
    const system = updated.models.find((model) => model.id === SYSTEM_TTS_MODEL_ID);
    expect(system?.active).toBe(true);
  }).pipe(Effect.provide(makeLayer("darwin"))),
);

it.effect("hides experimental expressive engines and never starts their sidecars by default", () =>
  Effect.gen(function* () {
    const tts = yield* TtsService.TtsService;
    const modelIds = (yield* tts.models).models.map((model) => model.id);
    expect(modelIds).not.toContain("ResembleAI/chatterbox-nano-mlx");
    expect(modelIds).not.toContain("mlx-community/Qwen3-TTS-12Hz-0.6B-CustomVoice-8bit");

    const selectExit = yield* Effect.exit(tts.selectModel("ResembleAI/chatterbox-nano-mlx"));
    const downloadExit = yield* Effect.exit(tts.downloadModel("ResembleAI/chatterbox-nano-mlx"));
    const removeExit = yield* Effect.exit(tts.removeModel("ResembleAI/chatterbox-nano-mlx"));
    expect(Exit.isFailure(selectExit)).toBe(true);
    expect(Exit.isFailure(downloadExit)).toBe(true);
    expect(Exit.isFailure(removeExit)).toBe(true);

    yield* tts.synthesize({ text: "Do not load hidden weights." });
    expect(mocks.pythonStart).not.toHaveBeenCalled();
  }).pipe(Effect.provide(makeLayer("darwin", { ttsModelId: "ResembleAI/chatterbox-nano-mlx" }))),
);

it.effect("exposes experimental expressive engines only when the development flag is on", () =>
  Effect.gen(function* () {
    const tts = yield* TtsService.TtsService;
    const modelIds = (yield* tts.models).models.map((model) => model.id);
    expect(modelIds).toContain("ResembleAI/chatterbox-nano-mlx");
    expect(modelIds).toContain("mlx-community/Qwen3-TTS-12Hz-0.6B-CustomVoice-8bit");
  }).pipe(Effect.provide(makeLayer("darwin", {}, undefined, { experimentalExpressiveTts: true }))),
);

it.effect("passes a bounded render plan to the Kokoro worker for private speech direction", () =>
  Effect.gen(function* () {
    mocks.installedFiles.add("kokoro-82m-v1.0-q8f16.onnx");
    mocks.installedFiles.add("kokoro-af_heart.bin");

    const tts = yield* TtsService.TtsService;
    yield* tts.synthesize({
      text: "Okay. I'm here, and listening.",
      direction: "tired but warm, let it sit",
    });

    expect(mocks.workerSynthesize).toHaveBeenCalledTimes(1);
    const input = mocks.workerSynthesize.mock.calls[0]?.[0] as {
      renderPlan?: {
        direction: string;
        leadingSilenceMs: number;
        trailingSilenceMs: number;
        segments: ReadonlyArray<{ text: string; rateScale: number; trailingSilenceMs: number }>;
      };
    };
    expect(input.renderPlan?.direction).toBe("tired but warm, let it sit");
    expect(input.renderPlan?.trailingSilenceMs).toBe(500);
    expect(input.renderPlan?.segments).toHaveLength(2);
    expect(input.renderPlan?.segments[0]?.rateScale).toBeLessThan(1);
    expect(input.renderPlan?.segments[0]?.trailingSilenceMs).toBeGreaterThan(0);
    expect(mocks.installedFiles.has("kokoro-af_nova.bin")).toBe(true);
  }).pipe(Effect.provide(makeLayer("darwin"))),
);

it.effect("omits the render plan when direction control is disabled", () =>
  Effect.gen(function* () {
    mocks.installedFiles.add("kokoro-82m-v1.0-q8f16.onnx");
    mocks.installedFiles.add("kokoro-af_heart.bin");

    const tts = yield* TtsService.TtsService;
    yield* tts.updateSettings({ directionEnabled: false });
    yield* tts.synthesize({
      text: "Okay. I'm here, and listening.",
      direction: "tired but warm, let it sit",
    });

    const input = mocks.workerSynthesize.mock.calls[0]?.[0] as { renderPlan?: unknown };
    expect(input.renderPlan).toBeUndefined();
  }).pipe(Effect.provide(makeLayer("darwin"))),
);

const runSpeechWithHttp = <A, E, R>(
  responses: ReadonlyArray<Response>,
  body: (calls: ReadonlyArray<HttpClientRequest.HttpClientRequest>) => Effect.Effect<A, E, R>,
  peerEvents: ReturnType<typeof makePeerEvents> = makePeerEvents(),
) => {
  const calls: HttpClientRequest.HttpClientRequest[] = [];
  return body(calls).pipe(
    Effect.provide(
      makeLayer("darwin", hostPlacementSettings, layerHttp(responses, calls), {}, peerEvents),
    ),
  );
};

it.effect("synthesizes on the approved peer when voice placement names it", () =>
  runSpeechWithHttp(
    [
      new Response(JSON.stringify({ audioBase64: Buffer.from(mocks.wav).toString("base64") }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    ],
    (calls) =>
      Effect.gen(function* () {
        yield* writeOffloadEntityState;
        const tts = yield* TtsService.TtsService;

        const audio = yield* tts.synthesize({ text: "Peer hello.", tierId: "local-low" });

        expect(audio).toEqual(mocks.wav);
        expect(calls).toHaveLength(1);
        expect(calls[0]?.url).toBe("https://peer.example.test/api/tess/entity/peer/tts-synthesize");
        expect(calls[0]?.headers.authorization).toBe("Bearer peer-token");
        expect(calls[0]?.headers["x-tess-peer-environment"]).toBe("local");
        expect(calls[0]?.headers["x-tess-peer-signature"]).toBe("test-peer-signature");
        const body =
          calls[0]?.body._tag === "Uint8Array"
            ? JSON.parse(new TextDecoder().decode(calls[0].body.body))
            : null;
        expect(body).toEqual({
          request: { text: "Peer hello.", tierId: "local-low" },
        });
        expect(mocks.synthesizeWithMacOsSay).not.toHaveBeenCalled();
        expect(mocks.loadNativeTtsWorker).not.toHaveBeenCalled();
      }),
  ),
);

it.effect("falls back to local speech synthesis when the approved peer refuses", () =>
  runSpeechWithHttp([new Response("busy", { status: 503 })], (calls) =>
    Effect.gen(function* () {
      yield* writeOffloadEntityState;
      const tts = yield* TtsService.TtsService;

      const audio = yield* tts.synthesize({ text: "Local recovery.", tierId: "local-low" });

      expect(audio).toEqual(mocks.wav);
      expect(calls).toHaveLength(1);
      expect(mocks.synthesizeWithMacOsSay).toHaveBeenCalledTimes(1);
    }),
  ),
);

it.effect("does not mark the peer link failing when speech offload gets a transient 5xx", () => {
  const peerEvents = makePeerEvents();
  return runSpeechWithHttp(
    [new Response("busy", { status: 503 })],
    (calls) =>
      Effect.gen(function* () {
        yield* writeOffloadEntityState;
        const tts = yield* TtsService.TtsService;

        const audio = yield* tts.synthesize({ text: "Transient failure.", tierId: "local-low" });

        expect(audio).toEqual(mocks.wav);
        expect(calls).toHaveLength(1);
        expect(peerEvents.outcomes).toEqual([]);
        expect(peerEvents.relinks).toEqual([]);
      }),
    peerEvents,
  );
});

it.effect("does not mark the peer link failing when speech offload times out", () => {
  const peerEvents = makePeerEvents();
  const started = Deferred.makeUnsafe<void>();
  const neverHttp = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make(() => Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never))),
  );
  return Effect.gen(function* () {
    yield* writeOffloadEntityState;
    const tts = yield* TtsService.TtsService;
    const pending = yield* tts
      .synthesize({ text: "Timeout.", tierId: "local-low" })
      .pipe(Effect.forkScoped);
    yield* Deferred.await(started);
    yield* TestClock.adjust(Duration.seconds(31));
    expect(yield* Fiber.join(pending)).toEqual(mocks.wav);
    expect(peerEvents.outcomes).toEqual([]);
    expect(peerEvents.relinks).toEqual([]);
  }).pipe(Effect.provide(makeLayer("darwin", hostPlacementSettings, neverHttp, {}, peerEvents)));
});

it.effect("requires relinking when speech offload is rejected with 401", () => {
  const peerEvents = makePeerEvents();
  return runSpeechWithHttp(
    [new Response("unauthorized", { status: 401 })],
    () =>
      Effect.gen(function* () {
        yield* writeOffloadEntityState;
        const tts = yield* TtsService.TtsService;

        const audio = yield* tts.synthesize({ text: "Revoked link.", tierId: "local-low" });

        expect(audio).toEqual(mocks.wav);
        expect(peerEvents.relinks).toEqual([EnvironmentId.make("peer")]);
        expect(peerEvents.outcomes).toEqual([]);
      }),
    peerEvents,
  );
});

it.effect("disableOffload keeps speech synthesis local even when placement names a peer", () =>
  runSpeechWithHttp([new Response("unused", { status: 500 })], (calls) =>
    Effect.gen(function* () {
      yield* writeOffloadEntityState;
      const tts = yield* TtsService.TtsService;

      const audio = yield* tts.synthesize(
        { text: "Forced local.", tierId: "local-low" },
        { disableOffload: true },
      );

      expect(audio).toEqual(mocks.wav);
      expect(calls).toHaveLength(0);
      expect(mocks.synthesizeWithMacOsSay).toHaveBeenCalledTimes(1);
    }),
  ),
);
