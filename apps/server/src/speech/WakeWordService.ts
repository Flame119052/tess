import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as NodeURL from "node:url";

import {
  DEFAULT_TESS_WAKE_MODEL_SETTINGS,
  type EnvironmentWakeStatus,
  type TessWakeModelSettings,
  type TessWakeModelSettingsPatch,
  type WakeBackend,
  type WakeModelState,
  VoiceModuleError,
} from "@t3tools/contracts";
import * as ServerConfig from "../config.ts";
import { expandHomePath } from "../os-jank.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  Pcm80msFrameChunker,
  WAKE_FRAME_SAMPLES,
  WakeDetectorStateMachine,
} from "./OpenWakeWordBridge.ts";
import { decodeSpeechPcm } from "./SpeechService.ts";
import { PythonJsonLinesProcess } from "./pythonJsonLines.ts";

export interface WakeScore {
  readonly score: number;
  readonly threshold: number;
  readonly frameIndex: number;
  readonly backend: WakeBackend;
  readonly detected: boolean;
}

export interface WakeWordSession {
  readonly activeBackend: WakeBackend;
  readonly modelState: WakeModelState;
  readonly feed: (pcmBytes: Uint8Array) => Effect.Effect<readonly WakeScore[], VoiceModuleError>;
  readonly close: Effect.Effect<void>;
}

export class WakeWordService extends Context.Service<
  WakeWordService,
  {
    readonly status: Effect.Effect<EnvironmentWakeStatus, VoiceModuleError>;
    readonly updateSettings: (
      patch: TessWakeModelSettingsPatch,
    ) => Effect.Effect<EnvironmentWakeStatus, VoiceModuleError>;
    readonly saveRecording: (
      pcmBytes: Uint8Array,
    ) => Effect.Effect<EnvironmentWakeStatus, VoiceModuleError>;
    readonly clearRecordings: () => Effect.Effect<EnvironmentWakeStatus, VoiceModuleError>;
    readonly openSession: Effect.Effect<WakeWordSession, VoiceModuleError, Scope.Scope>;
  }
>()("t3/speech/WakeWordService") {}

const sidecarPath = NodeURL.fileURLToPath(
  new URL("./sidecars/openwakeword_sidecar.py", import.meta.url),
);
const WAKE_RECORDING_MAX_SECONDS = 30;

const isVoiceModuleError = Schema.is(VoiceModuleError);

const asError = (operation: string, cause: unknown) =>
  isVoiceModuleError(cause)
    ? cause
    : new VoiceModuleError({
        module: "wake",
        reason: operation,
        detail: cause instanceof Error ? cause.message : String(cause),
      });

const asSidecarStartError = (cause: unknown) => {
  const error = asError("sidecar_start", cause);
  return error.detail?.includes("ENOENT")
    ? new VoiceModuleError({
        module: "wake",
        reason: "sidecar_start",
        detail:
          "dependency_missing: install uv so Tess can manage its Python wake-word environment",
      })
    : error;
};

const encodeWav16 = (pcm: Float32Array, sampleRate: number) => {
  const dataBytes = pcm.length * 2;
  const wav = new Uint8Array(44 + dataBytes);
  const view = new DataView(wav.buffer);
  const writeAscii = (offset: number, text: string) => {
    for (let index = 0; index < text.length; index++)
      view.setUint8(offset + index, text.charCodeAt(index));
  };
  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(36, "data");
  view.setUint32(40, dataBytes, true);
  for (let index = 0; index < pcm.length; index++) {
    const sample = Math.max(-1, Math.min(1, pcm[index]!));
    view.setInt16(44 + index * 2, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
  }
  return wav;
};

const mergeSettings = (
  current: TessWakeModelSettings,
  patch: TessWakeModelSettingsPatch,
): TessWakeModelSettings => ({
  modelPath: patch.modelPath ?? current.modelPath,
  threshold: patch.threshold ?? current.threshold,
  minConsecutiveFrames: patch.minConsecutiveFrames ?? current.minConsecutiveFrames,
  cooldownMs: patch.cooldownMs ?? current.cooldownMs,
  recordingEnabled: patch.recordingEnabled ?? current.recordingEnabled,
});

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const clock = yield* Clock.Clock;
  const recordingsDir = path.join(config.stateDir, "voice", "wake-recordings");
  const lastError = yield* Ref.make<string | null>(null);
  const activeSidecars = yield* Ref.make(0);

  const settingsEffect = serverSettings.getSettings.pipe(
    Effect.map((settings) => settings.tessWakeModel ?? DEFAULT_TESS_WAKE_MODEL_SETTINGS),
    Effect.mapError((cause) => asError("settings_read", cause)),
  );

  const expandedModelPath = Effect.fn("WakeWordService.expandedModelPath")(function* (
    modelPath: string,
  ) {
    const trimmed = modelPath.trim();
    if (!trimmed) return undefined;
    return path.resolve(
      yield* expandHomePath(trimmed).pipe(
        Effect.provideService(Path.Path, path),
        Effect.mapError((cause) => asError("model_path_expand", cause)),
      ),
    );
  });

  const modelStateFor = Effect.fn("WakeWordService.modelStateFor")(function* (
    settings: TessWakeModelSettings,
  ) {
    const modelPath = yield* expandedModelPath(settings.modelPath);
    if (!modelPath) return { state: "unconfigured" as const, modelPath: undefined };
    const info = yield* fs.stat(modelPath).pipe(Effect.orElseSucceed(() => undefined));
    if (info?.type !== "File" || Number(info.size) === 0 || !modelPath.endsWith(".onnx")) {
      return { state: "missing" as const, modelPath };
    }
    const error = yield* Ref.get(lastError);
    if (error?.startsWith("dependency_missing:"))
      return { state: "dependency_missing" as const, modelPath };
    if (error) return { state: "error" as const, modelPath };
    return { state: "ready" as const, modelPath };
  });

  const statusEffect = Effect.fn("WakeWordService.status")(function* () {
    const settings = yield* settingsEffect;
    const model = yield* modelStateFor(settings);
    const names = yield* fs.readDirectory(recordingsDir).pipe(Effect.orElseSucceed(() => []));
    const savedWakeCount = names.filter((name) => name.endsWith(".wav")).length;
    const error = yield* Ref.get(lastError);
    const running = (yield* Ref.get(activeSidecars)) > 0;
    const activeBackend: WakeBackend =
      model.state === "ready" || running ? "openwakeword_onnx" : "stt_regex_fallback";
    return {
      settings,
      activeBackend,
      modelState: model.state,
      sidecarRunning: running,
      lastError: error,
      savedWakeCount,
    } satisfies EnvironmentWakeStatus;
  });

  const spawnSidecar = Effect.fn("WakeWordService.spawnSidecar")(function* (modelPath: string) {
    const sidecar = yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: async () => {
          const process = PythonJsonLinesProcess.start(
            "uv",
            [
              "run",
              "--no-project",
              "--python",
              "3.11",
              "--with",
              "openwakeword==0.6.0",
              "--with",
              "onnxruntime==1.32.0",
              "--with",
              "numpy==2.2.6",
              "python",
              sidecarPath,
              "--model",
              modelPath,
            ],
            config.cwd,
          );
          await process.startup;
          return process;
        },
        catch: asSidecarStartError,
      }),
      (process) =>
        Effect.sync(() => {
          process.close();
        }),
    );
    yield* Ref.update(activeSidecars, (count) => count + 1);
    yield* Effect.addFinalizer(() => Ref.update(activeSidecars, (count) => Math.max(0, count - 1)));
    return sidecar;
  });

  const openSession = Effect.gen(function* () {
    const settings = yield* settingsEffect;
    const model = yield* modelStateFor(settings);
    let sidecar: PythonJsonLinesProcess | undefined;
    let activeBackend: WakeBackend = "stt_regex_fallback";
    let modelState: WakeModelState = model.state;
    if (model.modelPath && model.state !== "missing") {
      const started = yield* spawnSidecar(model.modelPath).pipe(Effect.result);
      if (started._tag === "Success") {
        sidecar = started.success;
        activeBackend = "openwakeword_onnx";
        modelState = "ready";
        yield* Ref.set(lastError, null);
      } else {
        const detail = started.failure.detail ?? started.failure.message;
        yield* Ref.set(lastError, detail);
        modelState = detail.startsWith("dependency_missing:") ? "dependency_missing" : "error";
      }
    }
    const detector = new WakeDetectorStateMachine({
      modelPath: activeBackend === "openwakeword_onnx" ? (model.modelPath ?? null) : null,
      threshold: settings.threshold,
      cooldownMs: settings.cooldownMs,
      minConsecutiveFrames: settings.minConsecutiveFrames,
    });
    const chunker = new Pcm80msFrameChunker();
    let requestChain: Promise<readonly WakeScore[]> = Promise.resolve([]);
    const close = Effect.sync(() => {
      sidecar?.close();
      sidecar = undefined;
    });
    yield* Effect.addFinalizer(() => close);

    const feed = (pcmBytes: Uint8Array): Effect.Effect<readonly WakeScore[], VoiceModuleError> =>
      Effect.tryPromise({
        try: async () => {
          if (!sidecar) return [];
          const pcm = decodeSpeechPcm(pcmBytes);
          const frames = chunker.pushFloat32(pcm);
          if (frames.length === 0) return [];
          const run = requestChain.then(async () => {
            const events: WakeScore[] = [];
            for (const frame of frames) {
              if (!sidecar) break;
              const response = await sidecar.request(
                {
                  cmd: "score",
                  pcm_int16_b64: Buffer.from(
                    frame.buffer,
                    frame.byteOffset,
                    frame.byteLength,
                  ).toString("base64"),
                },
                2_000,
              );
              const scores = Array.isArray(response.scores) ? response.scores : [];
              const rawScore = scores.every((score) => typeof score === "number")
                ? Math.max(0, ...(scores as readonly number[]))
                : 0;
              const event = detector.scoreFrame(rawScore, clock.currentTimeMillisUnsafe());
              events.push({
                score: event.score,
                threshold: event.threshold,
                frameIndex: event.frameIndex,
                backend: activeBackend,
                detected: event.detected,
              });
            }
            return events;
          });
          requestChain = run.catch(() => []);
          return await run;
        },
        catch: (cause) => asError("score", cause),
      });

    return {
      activeBackend,
      modelState,
      feed,
      close,
    } satisfies WakeWordSession;
  });

  return WakeWordService.of({
    status: statusEffect(),
    updateSettings: Effect.fn("WakeWordService.updateSettings")(function* (patch) {
      const current = yield* settingsEffect;
      const next = mergeSettings(current, patch);
      yield* serverSettings
        .updateSettings({ tessWakeModel: next })
        .pipe(Effect.mapError((cause) => asError("settings_update", cause)));
      if (patch.modelPath !== undefined) yield* Ref.set(lastError, null);
      return yield* statusEffect();
    }),
    saveRecording: Effect.fn("WakeWordService.saveRecording")(function* (pcmBytes) {
      const settings = yield* settingsEffect;
      if (settings.recordingEnabled) {
        const pcm = yield* Effect.try({
          try: () => decodeSpeechPcm(pcmBytes).slice(0, WAKE_RECORDING_MAX_SECONDS * 16_000),
          catch: (cause) => asError("invalid_wake_recording", cause),
        });
        if (pcm.length >= WAKE_FRAME_SAMPLES) {
          yield* fs
            .makeDirectory(recordingsDir, { recursive: true })
            .pipe(Effect.mapError((cause) => asError("wake_recording_directory", cause)));
          const wav = encodeWav16(pcm, 16_000);
          const filePath = path.join(
            recordingsDir,
            `${DateTime.formatIso(yield* DateTime.now).replace(/[:.]/g, "-")}.wav`,
          );
          yield* fs
            .writeFile(filePath, wav, { mode: 0o600 })
            .pipe(Effect.mapError((cause) => asError("wake_recording_write", cause)));
        }
      }
      return yield* statusEffect();
    }),
    clearRecordings: Effect.fn("WakeWordService.clearRecordings")(function* () {
      const names = yield* fs.readDirectory(recordingsDir).pipe(Effect.orElseSucceed(() => []));
      yield* Effect.forEach(
        names.filter((name) => name.endsWith(".wav")),
        (name) => fs.remove(path.join(recordingsDir, name), { force: true }),
        { discard: true },
      ).pipe(Effect.mapError((cause) => asError("wake_recording_clear", cause)));
      return yield* statusEffect();
    }),
    openSession,
  });
});

export const layer = Layer.effect(WakeWordService, make);
export const layerTest = (settings?: Partial<TessWakeModelSettings>) =>
  layer.pipe(
    Layer.provideMerge(
      ServerSettings.layerTest({
        tessWakeModel: { ...DEFAULT_TESS_WAKE_MODEL_SETTINGS, ...settings },
      }),
    ),
  );
