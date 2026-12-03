import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { DEFAULT_TTS_MODEL_ID, VOICE_MEMORY_BUDGET_BYTES } from "@t3tools/contracts";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { beforeEach, expect, vi } from "vite-plus/test";

import * as ServerSettings from "../serverSettings.ts";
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

const makeLayer = (
  platform: NodeJS.Platform = "darwin",
  flags: Partial<FeatureFlags.FeatureFlagValues> = {},
  settings: Parameters<typeof ServerSettings.layerTest>[0] = {},
) => {
  const base = Layer.mergeAll(
    NodeServices.layer,
    VoiceMemoryCoordinator.layer,
    FeatureFlags.layerTest(flags),
    storeLayer,
    ServerSettings.layerTest({
      ttsModelId: DEFAULT_TTS_MODEL_ID,
      ttsVoiceId: "af_heart",
      ttsRate: 1.0,
      ttsModelUnloadTimeout: "min_2",
      ...settings,
    }),
    Layer.succeed(HostProcess.Platform, platform),
  );
  return TtsService.layer.pipe(Layer.provideMerge(base));
};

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
  }).pipe(
    Effect.provide(makeLayer("darwin", {}, { ttsModelId: "ResembleAI/chatterbox-nano-mlx" })),
  ),
);

it.effect("exposes experimental expressive engines only when the development flag is on", () =>
  Effect.gen(function* () {
    const tts = yield* TtsService.TtsService;
    const modelIds = (yield* tts.models).models.map((model) => model.id);
    expect(modelIds).toContain("ResembleAI/chatterbox-nano-mlx");
    expect(modelIds).toContain("mlx-community/Qwen3-TTS-12Hz-0.6B-CustomVoice-8bit");
  }).pipe(Effect.provide(makeLayer("darwin", { experimentalExpressiveTts: true }))),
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
