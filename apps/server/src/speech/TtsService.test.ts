import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { DEFAULT_TTS_MODEL_ID, VOICE_MEMORY_BUDGET_BYTES } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { afterEach, beforeEach, expect, vi } from "vite-plus/test";

import * as ServerSettings from "../serverSettings.ts";
import { SYSTEM_TTS_MODEL_ID } from "./ttsModel.ts";
import * as TtsModelStore from "./TtsModelStore.ts";
import * as TtsService from "./TtsService.ts";
import * as VoiceMemoryCoordinator from "./VoiceMemoryCoordinator.ts";

const mocks = vi.hoisted(() => {
  const wav = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0, 0, 0]);
  const workerDispose = vi.fn(async () => undefined);
  const workerSynthesize = vi.fn(
    async (_input: { text: string; voiceId: string; voicePath: string; rate: number }) => wav,
  );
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
    installedFiles: new Set<string>(),
  };
});

vi.mock("./ttsWorker.ts", () => ({
  loadNativeTtsWorker: mocks.loadNativeTtsWorker,
  synthesizeWithMacOsSay: mocks.synthesizeWithMacOsSay,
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

const makeLayer = (
  platform: NodeJS.Platform = "darwin",
  settingsOverrides: Parameters<typeof ServerSettings.layerTest>[0] = {},
) => {
  const base = Layer.mergeAll(
    NodeServices.layer,
    VoiceMemoryCoordinator.layer,
    storeLayer,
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
