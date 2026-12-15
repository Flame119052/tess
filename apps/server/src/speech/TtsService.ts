import {
  DEFAULT_TTS_MODEL_ID,
  modelRegistryEntry,
  ttsOutputTierRegistryEntry,
  type EnvironmentTtsModel,
  type EnvironmentTtsModelDownload,
  type EnvironmentTtsEvent,
  type EnvironmentTtsSettingsUpdateRequest,
  type EnvironmentTtsStatus,
  type EnvironmentTtsSynthesizeRequest,
  type SpeechModelUnloadTimeout,
  TESS_ENTITY_PEER_TTS_SYNTHESIZE_PATH,
  TessPeerTtsSynthesizeResponse,
} from "@t3tools/contracts";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { splitTtsSentences } from "@t3tools/shared/tts";
import { resolveTessEnvironmentSettings } from "@t3tools/shared/serverSettings";
import { decideTessModelPlacement } from "@t3tools/shared/tessModelPlacement";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Base64 from "effect/encoding/Base64";
import { HttpBody, HttpClient, HttpClientRequest } from "effect/http";
import * as Stream from "effect/Stream";

import * as NodeURL from "node:url";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as IdentityVerification from "../identity/IdentityVerificationService.ts";
import { signEntityPeerRequest } from "../tess/entity/peerProof.ts";
import * as ServerConfig from "../config.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as ServerSettings from "../serverSettings.ts";
import { readLocalTessEntityState } from "../tess/entityStateFile.ts";
import {
  getTtsModel,
  resolveTtsVoiceId,
  isExternalMlxTtsEngine,
  SYSTEM_TTS_MODEL_ID,
  TTS_MODELS,
  type TtsModelDefinition,
} from "./ttsModel.ts";
import * as TtsModelStore from "./TtsModelStore.ts";
import { synthesizeRegisteredTierTts } from "./ttsRuntimeAdapters.ts";
import { loadNativeTtsWorker, synthesizeWithMacOsSay, type LoadedTtsWorker } from "./ttsWorker.ts";
import * as VoiceMemoryCoordinator from "./VoiceMemoryCoordinator.ts";
import { interpretTtsDirection } from "./expressiveDirection.ts";
import {
  buildKokoroDirectionPlan,
  splitKokoroOpening,
  withKokoroBlendVoicePath,
} from "./kokoroDirection.ts";
import { PythonJsonLinesProcess } from "./pythonJsonLines.ts";

const encodePeerBody = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

export class TtsOperationError extends Schema.TaggedError<TtsOperationError>()(
  "TtsOperationError",
  {
    operation: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Local TTS ${this.operation} failed.`;
  }
}

export class TtsModelNotFoundError extends Schema.TaggedError<TtsModelNotFoundError>()(
  "TtsModelNotFoundError",
  { modelId: Schema.String },
) {}

export class TtsBusyError extends Schema.TaggedError<TtsBusyError>()("TtsBusyError", {
  operation: Schema.String,
}) {}

export class TtsDownloadCancelledError extends Schema.TaggedError<TtsDownloadCancelledError>()(
  "TtsDownloadCancelledError",
  { modelId: Schema.String },
) {}

export type TtsError =
  | TtsOperationError
  | TtsModelNotFoundError
  | TtsBusyError
  | TtsDownloadCancelledError;

const isTtsError = Schema.is(
  Schema.Union([TtsOperationError, TtsModelNotFoundError, TtsBusyError, TtsDownloadCancelledError]),
);

type TtsModelsPayload = { readonly models: ReadonlyArray<EnvironmentTtsModel> };

export class TtsService extends Context.Service<
  TtsService,
  {
    readonly status: Effect.Effect<EnvironmentTtsStatus, TtsError>;
    readonly models: Effect.Effect<TtsModelsPayload, TtsError>;
    readonly downloadModel: (
      modelId: string,
    ) => Effect.Effect<Required<EnvironmentTtsModelDownload>, TtsError>;
    readonly selectModel: (modelId: string) => Effect.Effect<TtsModelsPayload, TtsError>;
    readonly cancelDownload: (modelId: string) => Effect.Effect<TtsModelsPayload, TtsError>;
    readonly removeModel: (modelId: string) => Effect.Effect<TtsModelsPayload, TtsError>;
    readonly updateSettings: (
      patch: EnvironmentTtsSettingsUpdateRequest,
    ) => Effect.Effect<EnvironmentTtsStatus, TtsError>;
    readonly synthesize: (
      request: EnvironmentTtsSynthesizeRequest,
      options?: { readonly disableOffload?: boolean },
    ) => Effect.Effect<Uint8Array<ArrayBuffer>, TtsError>;
    readonly stream: (
      request: EnvironmentTtsSynthesizeRequest,
    ) => Effect.Effect<Stream.Stream<Uint8Array, TtsError>, TtsError>;
    readonly unload: Effect.Effect<void>;
    readonly events: Stream.Stream<EnvironmentTtsEvent>;
  }
>()("t3/speech/TtsService") {}

const UNLOAD_MILLISECONDS: Record<Exclude<SpeechModelUnloadTimeout, "never">, number> = {
  immediately: 0,
  min_2: 2 * 60_000,
  min_5: 5 * 60_000,
  min_10: 10 * 60_000,
  min_15: 15 * 60_000,
  hour_1: 60 * 60_000,
};

const expressiveSidecarPath = NodeURL.fileURLToPath(
  new URL("./sidecars/expressive_tts_sidecar.py", import.meta.url),
);

const make = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  const featureFlags = yield* FeatureFlags.FeatureFlags;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const identity = yield* Effect.serviceOption(IdentityVerification.IdentityVerificationService);
  const environment = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
  const peerLinksOption = yield* Effect.serviceOption(PeerLinks.PeerLinks);
  const http = yield* HttpClient.HttpClient;
  const store = yield* TtsModelStore.TtsModelStore;
  const memory = yield* VoiceMemoryCoordinator.VoiceMemoryCoordinator;
  const scope = yield* Effect.scope;
  const clock = yield* Clock.Clock;
  const now = () => clock.currentTimeMillisUnsafe();
  const synthesisLock = yield* Semaphore.make(1);
  const pubsub = yield* PubSub.unbounded<EnvironmentTtsEvent>();
  const systemFallbackAvailable = platform === "darwin";

  let worker: LoadedTtsWorker | undefined;
  let loadedModelId: string | undefined;
  let loading: Promise<LoadedTtsWorker> | undefined;
  const expressiveProcesses = new Map<string, Promise<PythonJsonLinesProcess>>();
  let activeSyntheses = 0;
  let activeOperation: Promise<unknown> | undefined;
  let closing = false;
  let unloadTimeout: SpeechModelUnloadTimeout = "min_2";
  // oxlint-disable-next-line effecttsgo/abort-controller-in-effect -- Isolated worker must abort on service shutdown.
  const lifetime = new AbortController();

  let downloading:
    | {
        modelId: string;
        downloaded: number;
        verifying: boolean;
        fiber: Deferred.Deferred<Fiber.Fiber<void, TtsError>>;
      }
    | undefined;

  const ttsError = (operation: string, cause: unknown): TtsError =>
    isTtsError(cause) ? cause : new TtsOperationError({ operation, cause });

  const unloadRequests = yield* Queue.sliding<{ deadline: number } | null>(1);
  const clearUnloadTimer = () => Queue.offerUnsafe(unloadRequests, null);
  const scheduleUnload = (minimumDelayMs = 0) => {
    if ((!worker && expressiveProcesses.size === 0) || closing || unloadTimeout === "never") {
      clearUnloadTimer();
      return;
    }
    Queue.offerUnsafe(unloadRequests, {
      deadline: now() + Math.max(minimumDelayMs, UNLOAD_MILLISECONDS[unloadTimeout]),
    });
  };

  const reportWorkerMemory = (loaded: boolean, rssBytes: number) =>
    memory.report("tts", {
      loaded,
      active: activeSyntheses > 0,
      rssBytes,
      unload: () => unloadWorker,
    });

  const disposeExpressiveProcessesAsync = async () => {
    const processes = await Promise.allSettled(expressiveProcesses.values());
    expressiveProcesses.clear();
    for (const process of processes) {
      if (process.status === "fulfilled") process.value.close();
    }
  };

  const disposeWorkerAsync = async () => {
    const target = worker;
    if (!target) return;
    worker = undefined;
    loadedModelId = undefined;
    memory.reportSync("tts", {
      loaded: false,
      active: false,
      rssBytes: 0,
      unload: () => unloadWorker,
    });
    await target.dispose().catch(() => undefined);
  };

  const disposeLoadedWorker: Effect.Effect<void> = Effect.promise(async () => {
    await disposeWorkerAsync();
    await disposeExpressiveProcessesAsync();
    memory.reportSync("tts", {
      loaded: false,
      active: false,
      rssBytes: 0,
      unload: () => unloadWorker,
    });
  }).pipe(Effect.uninterruptible, Effect.withSpan("TtsService.unload"));

  const unloadWorker: Effect.Effect<void> = Effect.suspend(() => {
    clearUnloadTimer();
    return disposeLoadedWorker;
  });

  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      closing = true;
      clearUnloadTimer();
      lifetime.abort();
      yield* unloadWorker;
    }),
  );

  yield* Stream.fromQueue(unloadRequests).pipe(
    Stream.switchMap((request) =>
      request === null
        ? Stream.empty
        : Stream.fromEffect(
            Effect.gen(function* () {
              const delayMs = request.deadline - now();
              if (delayMs > 0) {
                yield* Effect.sleep(delayMs);
              }
              if (closing) return;
              if (activeOperation || downloading || activeSyntheses > 0 || loading) {
                scheduleUnload(1_000);
                return;
              }
              yield* disposeLoadedWorker;
            }),
          ),
    ),
    Stream.runDrain,
    Effect.forkScoped,
  );

  const readSettings = (operation: string) =>
    serverSettings.getSettings.pipe(
      Effect.map(resolveTessEnvironmentSettings),
      Effect.tap((settings) =>
        Effect.sync(() => {
          if (unloadTimeout !== settings.ttsModelUnloadTimeout) {
            unloadTimeout = settings.ttsModelUnloadTimeout;
            scheduleUnload();
          }
        }),
      ),
      Effect.mapError((cause) => new TtsOperationError({ operation, cause })),
    );

  const writeSettings = (
    operation: string,
    patch: Parameters<ServerSettings.ServerSettingsService["Service"]["updateSettings"]>[0],
  ) =>
    serverSettings
      .updateSettings(patch)
      .pipe(Effect.mapError((cause) => new TtsOperationError({ operation, cause })));

  const modelAvailable = (definition: TtsModelDefinition) =>
    !isExternalMlxTtsEngine(definition.engine) || featureFlags.experimentalExpressiveTts;

  const selectableModel = (modelId: string): TtsModelDefinition | undefined => {
    const definition = getTtsModel(modelId);
    return definition && modelAvailable(definition) ? definition : undefined;
  };

  const selectedModel = (modelId: string): TtsModelDefinition =>
    selectableModel(modelId) ?? getTtsModel(DEFAULT_TTS_MODEL_ID)!;

  const listedModels = TTS_MODELS.filter(modelAvailable);

  const isModelReady = (definition: TtsModelDefinition): Effect.Effect<boolean> => {
    if (definition.engine === "system") return Effect.succeed(systemFallbackAvailable);
    if (isExternalMlxTtsEngine(definition.engine)) return Effect.succeed(true);
    if (!definition.modelFile) return Effect.succeed(false);
    return store.isReady(definition.modelFile);
  };

  const linkedFrom = (definition: TtsModelDefinition): Effect.Effect<string | undefined> =>
    definition.modelFile ? store.linkedFrom(definition.modelFile) : Effect.undefined;

  const listModels = Effect.fn("TtsService.listModels")(function* (
    selectedId: string,
  ): Effect.fn.Return<TtsModelsPayload> {
    const selected = selectedModel(selectedId);
    const models = yield* Effect.forEach(
      listedModels,
      (definition) =>
        Effect.all([isModelReady(definition), linkedFrom(definition)]).pipe(
          Effect.map(([ready, linked]): EnvironmentTtsModel => {
            const operation = downloading?.modelId === definition.id ? downloading : undefined;
            return {
              id: definition.id,
              name: definition.name,
              description: definition.description,
              engine: definition.engine,
              size: definition.size,
              estimatedRssMb: definition.estimatedRssMb,
              recommended: definition.recommended,
              active: selected.id === definition.id && (ready || definition.engine === "system"),
              state: operation
                ? operation.verifying
                  ? "verifying"
                  : "downloading"
                : ready
                  ? "installed"
                  : "downloadable",
              ...(operation ? { downloaded: operation.downloaded } : {}),
              ...(ready && linked ? { linkedFrom: linked } : {}),
              voices: definition.voices,
            };
          }),
        ),
      { concurrency: "unbounded" },
    );
    return { models };
  });

  const currentStatus = Effect.fn("TtsService.currentStatus")(function* (): Effect.fn.Return<
    EnvironmentTtsStatus,
    TtsError
  > {
    const settings = yield* readSettings("status");
    const definition = selectedModel(settings.ttsModelId);
    const ready = yield* isModelReady(definition);
    const memorySnapshot = yield* memory.snapshot;
    return {
      supported: true,
      state:
        activeSyntheses > 0
          ? "synthesizing"
          : ready || systemFallbackAvailable
            ? "ready"
            : "missing-model",
      engine: ready ? definition.engine : systemFallbackAvailable ? "system" : definition.engine,
      modelId: definition.id,
      model: definition.name,
      voiceId: resolveTtsVoiceId(definition, settings.ttsVoiceId),
      rate: settings.ttsRate,
      modelUnloadTimeout: settings.ttsModelUnloadTimeout,
      directionEnabled: settings.ttsDirectionEnabled,
      voices: definition.voices,
      systemFallbackAvailable,
      memory: memorySnapshot,
    };
  });

  const publishEvent = Effect.fn("TtsService.publishEvent")(function* (
    reason: EnvironmentTtsEvent["reason"],
  ) {
    const status = yield* currentStatus();
    const event: EnvironmentTtsEvent = { type: "state", reason, status };
    yield* PubSub.publish(pubsub, event);
  });

  const exclusive = <A, E, R>(operation: string, effect: Effect.Effect<A, E, R>) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.suspend<A, E | TtsBusyError, R>(() => {
        if (closing || activeOperation || downloading) {
          return Effect.fail(new TtsBusyError({ operation }));
        }
        const gate = Promise.withResolvers<void>();
        activeOperation = gate.promise;
        return restore(effect).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (activeOperation === gate.promise) activeOperation = undefined;
              scheduleUnload();
              gate.resolve();
            }),
          ),
        );
      }),
    );

  const expressiveProcess = async (engine: TtsModelDefinition["engine"]) => {
    const key = engine;
    const existing = expressiveProcesses.get(key);
    if (existing) return existing;
    const started = (async () => {
      const dependencyArgs =
        engine === "chatterbox-nano-mlx"
          ? [
              "--with",
              "chatterbox-mlx==1.3.3",
              "--with",
              "soundfile==0.14.0",
              "--with",
              "numpy==2.3.5",
            ]
          : engine === "qwen3-tts-mlx"
            ? [
                "--with",
                "mlx-audio==0.6.9",
                "--with",
                "soundfile==0.14.0",
                "--with",
                "numpy==2.3.5",
              ]
            : [];
      const child = PythonJsonLinesProcess.start(
        "uv",
        [
          "run",
          "--no-project",
          "--python",
          "3.11",
          ...dependencyArgs,
          "python",
          expressiveSidecarPath,
          "--engine",
          engine,
        ],
        process.cwd(),
        120_000,
      );
      await child.startup;
      return child;
    })();
    expressiveProcesses.set(key, started);
    started.catch(() => expressiveProcesses.delete(key));
    return started;
  };

  const synthesizeWithExpressiveEngine = Effect.fn("TtsService.expressiveSynthesis")(function* (
    definition: TtsModelDefinition,
    input: {
      readonly text: string;
      readonly voiceId: string;
      readonly rate: number;
      readonly direction?: string;
    },
  ) {
    const interpreted = interpretTtsDirection(input.direction);
    return yield* synthesisLock.withPermits(1)(
      Effect.gen(function* () {
        // External Python/MLX processes participate in the same combined voice-memory budget.
        // The coordinator can evict idle STT/VAD peers before a large expressive model starts.
        yield* memory.reserveBudget("tts", definition.estimatedRssMb * 1_024 * 1_024);
        const response = yield* Effect.tryPromise({
          try: async () => {
            const process = await expressiveProcess(definition.engine);
            return await process.request(
              {
                cmd: "synthesize",
                engine: definition.engine,
                model: definition.id,
                text: input.text,
                voice: input.voiceId,
                rate: input.rate,
                direction: interpreted.originalDirection,
                exaggeration: interpreted.exaggeration,
                rateScale: interpreted.rateScale,
                tags: interpreted.tags,
                leadingBeatMs: interpreted.leadingBeatMs,
                trailingBeatMs: interpreted.trailingBeatMs,
              },
              300_000,
            );
          },
          catch: (cause) => ttsError("expressive synthesis", cause),
        });
        if (typeof response.wav_b64 !== "string") {
          return yield* ttsError(
            "expressive synthesis",
            new Error("Expressive TTS sidecar returned no WAV payload."),
          );
        }
        const metrics =
          typeof response.metrics === "object" && response.metrics !== null
            ? (response.metrics as Record<string, unknown>)
            : {};
        const rssBytes = typeof metrics.rss_bytes === "number" ? metrics.rss_bytes : 0;
        yield* reportWorkerMemory(true, rssBytes);
        scheduleUnload();
        return new Uint8Array(Buffer.from(response.wav_b64, "base64"));
      }),
    );
  });

  const ensureVoiceFile = Effect.fn("TtsService.ensureVoiceFile")(function* (
    definition: TtsModelDefinition,
    voiceId: string,
  ) {
    if (definition.sharedVoicePack) {
      return yield* store
        .download(definition.sharedVoicePack)
        .pipe(Effect.mapError((cause) => ttsError("voice download", cause)));
    }
    const voiceFile =
      definition.voiceFiles?.[voiceId] ??
      (definition.voiceFiles ? Object.values(definition.voiceFiles)[0] : undefined);
    if (!voiceFile) {
      return yield* new TtsModelNotFoundError({ modelId: `${definition.id}:${voiceId}` });
    }
    return yield* store
      .download(voiceFile)
      .pipe(Effect.mapError((cause) => ttsError("voice download", cause)));
  });

  const downloadFiber = Effect.fn("TtsService.downloadFiber")(function* (modelId: string) {
    const definition = selectableModel(modelId);
    if (!definition) return yield* new TtsModelNotFoundError({ modelId });
    if (definition.engine === "system") {
      const done = yield* Effect.void.pipe(Effect.forkIn(scope));
      return done;
    }
    if (closing || activeOperation || (downloading && downloading.modelId !== modelId)) {
      return yield* new TtsBusyError({ operation: "model download" });
    }
    if (downloading) return yield* Deferred.await(downloading.fiber);

    const transfer = {
      modelId,
      downloaded: 0,
      verifying: false,
      fiber: Deferred.makeUnsafe<Fiber.Fiber<void, TtsError>>(),
    };
    downloading = transfer;

    const defaultVoice =
      definition.sharedVoicePack ??
      (definition.voiceFiles ? Object.values(definition.voiceFiles)[0] : undefined);

    const fiber = yield* Effect.gen(function* () {
      if (!definition.modelFile) return;
      const modelSize = definition.modelFile.size;
      yield* store.download(definition.modelFile, {
        onProgress: (downloaded) => {
          transfer.downloaded = downloaded;
          transfer.verifying = false;
        },
        onVerificationStart: () => {
          transfer.verifying = true;
        },
      });
      if (defaultVoice) {
        yield* store.download(defaultVoice, {
          onProgress: (downloaded) => {
            transfer.downloaded = modelSize + downloaded;
            transfer.verifying = false;
          },
          onVerificationStart: () => {
            transfer.verifying = true;
          },
        });
      }
    }).pipe(
      Effect.mapError((cause) => ttsError("model download", cause)),
      Effect.forkIn(scope),
    );

    fiber.addObserver(() => {
      if (downloading !== transfer) return;
      downloading = undefined;
      scheduleUnload();
    });
    yield* Deferred.succeed(transfer.fiber, fiber);
    return fiber;
  }, Effect.uninterruptible);

  const loadWorker = Effect.fn("TtsService.loadWorker")(function* (
    definition: TtsModelDefinition,
    modelPath: string,
  ) {
    if (definition.engine === "system") {
      return yield* new TtsModelNotFoundError({ modelId: definition.id });
    }
    if (worker && loadedModelId === definition.id) {
      scheduleUnload();
      return worker;
    }
    if (loading) {
      return yield* Effect.tryPromise({
        try: () => loading!,
        catch: (cause) => ttsError("model load", cause),
      });
    }
    // Enforce < 1 GB combined RSS budget before spinning up the TTS ONNX worker.
    yield* memory.reserveBudget("tts", definition.estimatedRssMb * 1_024 * 1_024);
    yield* unloadWorker;

    const engine = definition.engine;
    const loaded = yield* Effect.tryPromise({
      try: (startupSignal) => {
        const pending = loadNativeTtsWorker({
          engine,
          modelPath,
          signal: lifetime.signal,
          startupSignal,
        }).then(async (candidate) => {
          if (closing || startupSignal.aborted) {
            await candidate.dispose().catch(() => undefined);
            throw new TtsBusyError({ operation: "model load" });
          }
          worker = candidate;
          loadedModelId = definition.id;
          memory.reportSync("tts", {
            loaded: true,
            active: activeSyntheses > 0,
            rssBytes: candidate.rssBytes(),
            unload: () => unloadWorker,
          });
          return candidate;
        });
        loading = pending;
        return pending;
      },
      catch: (cause) => ttsError("model load", cause),
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          loading = undefined;
        }),
      ),
    );
    scheduleUnload();
    return loaded;
  });

  const resolveRenderPlan = Effect.fn("TtsService.resolveRenderPlan")(function* (
    definition: TtsModelDefinition,
    plan: NonNullable<ReturnType<typeof buildKokoroDirectionPlan>>,
  ) {
    const blendVoiceId = plan.segments.find((segment) => segment.voiceBlend)?.voiceBlend?.voiceId;
    const blendVoicePath = blendVoiceId
      ? Option.getOrUndefined(yield* ensureVoiceFile(definition, blendVoiceId).pipe(Effect.option))
      : undefined;
    return withKokoroBlendVoicePath(plan, blendVoicePath);
  });

  const render = Effect.fn("TtsService.render")(function* (
    loaded: LoadedTtsWorker,
    input: Parameters<LoadedTtsWorker["synthesize"]>[0],
  ) {
    const wav = yield* Effect.tryPromise({
      try: async (signal) => {
        const onAbort = () => {
          if (worker === loaded) {
            worker = undefined;
            loadedModelId = undefined;
            memory.reportSync("tts", {
              loaded: false,
              active: activeSyntheses > 0,
              rssBytes: 0,
              unload: () => unloadWorker,
            });
          }
          void loaded.dispose().catch(() => undefined);
        };
        signal.addEventListener("abort", onAbort, { once: true });
        try {
          signal.throwIfAborted();
          return await loaded.synthesize(input);
        } finally {
          signal.removeEventListener("abort", onAbort);
        }
      },
      catch: (cause) => ttsError("synthesis", cause),
    });
    yield* reportWorkerMemory(worker === loaded, loaded.rssBytes());
    return wav;
  });

  const stream: TtsService["Service"]["stream"] = Effect.fn("TtsService.stream")(
    function* (request) {
      const settings = yield* readSettings("stream synthesis");
      const tier = ttsOutputTierRegistryEntry(request.tierId ?? settings.ttsOutputTier);
      const tierModelId = tier?.candidateModelIds
        .map((modelId) => modelRegistryEntry(modelId)?.runtimeModelId)
        .find((modelId) => modelId !== undefined);
      const modelId = request.modelId ?? tierModelId ?? settings.ttsModelId;
      const definition = selectableModel(modelId);
      if (definition?.engine !== "kokoro-onnx" || definition.modelFile === undefined) {
        return yield* new TtsModelNotFoundError({ modelId });
      }
      const modelPath = yield* store.installedPath(definition.modelFile);
      if (!modelPath) return yield* new TtsModelNotFoundError({ modelId });
      const text = request.text.trim();
      if (!text) return Stream.empty;
      const rate = request.rate ?? settings.ttsRate;
      const voiceId = resolveTtsVoiceId(definition, request.voiceId ?? settings.ttsVoiceId);
      const maxSegmentChars = 100;
      const shortOpening = text.length > maxSegmentChars;
      const directionPlan = settings.ttsDirectionEnabled
        ? buildKokoroDirectionPlan({
            text,
            voiceId,
            maxSegmentChars,
            shortOpening,
            ...(request.direction === undefined ? {} : { direction: request.direction }),
          })
        : undefined;

      return Stream.unwrap(
        Effect.gen(function* () {
          yield* Effect.acquireRelease(synthesisLock.take(1), () => synthesisLock.release(1), {
            interruptible: true,
          });
          yield* Effect.acquireRelease(
            Effect.sync(() => {
              activeSyntheses += 1;
            }).pipe(Effect.andThen(memory.setActive("tts", true))),
            () =>
              Effect.gen(function* () {
                activeSyntheses -= 1;
                yield* memory.setActive("tts", activeSyntheses > 0);
                if (activeSyntheses === 0) scheduleUnload();
              }),
          );
          const voicePath = yield* ensureVoiceFile(definition, voiceId);
          const plan = directionPlan
            ? yield* resolveRenderPlan(definition, directionPlan)
            : undefined;
          const loaded = yield* loadWorker(definition, modelPath);
          const plainSegments = plan ? [] : splitTtsSentences(text, maxSegmentChars);
          const opening =
            shortOpening && plainSegments[0] ? splitKokoroOpening(plainSegments[0]) : undefined;
          if (opening) plainSegments.splice(0, 1, ...opening);
          const segments = plan
            ? plan.segments.map((segment, index) => ({
                text: segment.text,
                renderPlan: {
                  ...plan,
                  leadingSilenceMs: index === 0 ? plan.leadingSilenceMs : 0,
                  trailingSilenceMs:
                    index === plan.segments.length - 1 ? plan.trailingSilenceMs : 0,
                  segments: [segment],
                },
              }))
            : plainSegments.map((text) => ({ text }));

          return Stream.fromIterable(segments).pipe(
            Stream.mapEffect((segment) =>
              render(loaded, { ...segment, voiceId, voicePath, rate }).pipe(
                // The worker encodes a fixed 44-byte PCM16 WAV header.
                Effect.map((wav) => wav.subarray(44)),
              ),
            ),
          );
        }),
      );
    },
  );

  const synthesizeLocal = Effect.fn("TtsService.synthesizeLocal")(function* (
    request: EnvironmentTtsSynthesizeRequest,
  ) {
    const settings = yield* readSettings("synthesis");
    const tierId = request.tierId ?? settings.ttsOutputTier;
    const tier = ttsOutputTierRegistryEntry(tierId);
    const tierRuntimeModelId =
      tier === undefined || request.modelId !== undefined
        ? undefined
        : tier.candidateModelIds
            .map((modelId) => modelRegistryEntry(modelId)?.runtimeModelId)
            .find((modelId) => modelId !== undefined);
    const definition = selectedModel(request.modelId ?? tierRuntimeModelId ?? settings.ttsModelId);
    const rate = request.rate ?? settings.ttsRate;
    const voiceId = resolveTtsVoiceId(definition, request.voiceId ?? settings.ttsVoiceId);
    const text = request.text.trim();
    if (!text) return new Uint8Array(0);

    activeSyntheses += 1;
    yield* memory.setActive("tts", true);

    return yield* Effect.gen(function* () {
      if (tier !== undefined && request.modelId === undefined) {
        const adaptedAudio = yield* Effect.tryPromise({
          try: (signal) =>
            synthesizeRegisteredTierTts({
              tier,
              settings,
              text,
              rate,
              direction: request.direction,
              signal: AbortSignal.any([signal, lifetime.signal]),
              hasLocalRuntimeFallback: tierRuntimeModelId !== undefined,
            }),
          catch: (cause) => ttsError("registry synthesis", cause),
        });
        if (adaptedAudio !== undefined) return adaptedAudio;
      }
      if (isExternalMlxTtsEngine(definition.engine)) {
        return yield* synthesizeWithExpressiveEngine(definition, {
          text,
          voiceId,
          rate,
          ...(settings.ttsDirectionEnabled && request.direction !== undefined
            ? { direction: request.direction }
            : {}),
        });
      }

      const installedModelPath =
        definition.engine === "system" || !definition.modelFile
          ? undefined
          : yield* store.installedPath(definition.modelFile);

      // Zero-RAM macOS native fallback when System Voice is selected or neural weights aren't installed yet.
      if (definition.engine === "system" || installedModelPath === undefined) {
        if (!systemFallbackAvailable) {
          return yield* new TtsModelNotFoundError({ modelId: definition.id });
        }
        return yield* Effect.tryPromise({
          try: (signal) =>
            synthesizeWithMacOsSay({
              text,
              voiceId: definition.engine === "system" ? voiceId : "system:Samantha",
              rate,
              signal: AbortSignal.any([signal, lifetime.signal]),
            }),
          catch: (cause) => ttsError("system synthesis", cause),
        });
      }

      const voicePath = yield* ensureVoiceFile(definition, voiceId);
      let renderPlan =
        definition.engine === "kokoro-onnx" && settings.ttsDirectionEnabled
          ? buildKokoroDirectionPlan({
              text,
              ...(request.direction !== undefined ? { direction: request.direction } : {}),
              voiceId,
            })
          : undefined;
      if (renderPlan) renderPlan = yield* resolveRenderPlan(definition, renderPlan);
      // Serialize ONNX worker requests so concurrent sentence prefetching stays ordered and cancellable.
      return yield* synthesisLock.withPermits(1)(
        Effect.gen(function* () {
          const loaded = yield* loadWorker(definition, installedModelPath);
          return yield* render(loaded, {
            text,
            voiceId,
            voicePath,
            rate,
            ...(renderPlan ? { renderPlan } : {}),
          });
        }),
      );
    }).pipe(
      Effect.ensuring(
        Effect.gen(function* () {
          activeSyntheses = Math.max(0, activeSyntheses - 1);
          yield* memory.setActive("tts", activeSyntheses > 0);
          if (activeSyntheses === 0) scheduleUnload();
        }),
      ),
    );
  });

  const decodePeerAudio = Schema.decodeUnknownEffect(TessPeerTtsSynthesizeResponse);

  /**
   * Speech inference may use an approved peer, but only before work starts. Once a peer accepts,
   * its answer is the answer; a connection, refusal, or failure falls back to the local tier.
   */
  const tryPeerSynthesize = Effect.fn("TtsService.tryPeerSynthesize")(function* (
    request: EnvironmentTtsSynthesizeRequest,
    settings: ReturnType<typeof resolveTessEnvironmentSettings>,
    tierId: string,
  ) {
    const entityState = yield* readLocalTessEntityState(serverConfig.stateDir).pipe(
      Effect.orElseSucceed(() => null),
    );
    if (entityState === null) return null;
    const decision = decideTessModelPlacement({
      placement: settings.tessModelPlacement,
      role: "tts",
      hosts: entityState.hosts,
      localHostId: entityState.localHostId,
      ttsTierId: tierId,
    });
    if (decision.type === "local" || decision.host.environmentId === null) return null;
    if (Option.isNone(peerLinksOption)) return null;
    const peerLinks = peerLinksOption.value;
    const environmentId = decision.host.environmentId;
    const resolved = yield* peerLinks.resolve(environmentId).pipe(Effect.option);
    if (Option.isNone(resolved)) {
      yield* Effect.logWarning("Tess speech offload fell back to local synthesis.", {
        hostId: decision.host.hostId,
        label: decision.host.label,
        reason: "peer link unavailable",
      });
      return null;
    }
    if (Option.isNone(identity) || Option.isNone(environment)) return null;
    const encoded = yield* encodePeerBody({
      request,
    }).pipe(Effect.option);
    if (Option.isNone(encoded)) return null;
    const proof = yield* signEntityPeerRequest(
      TESS_ENTITY_PEER_TTS_SYNTHESIZE_PATH,
      environmentId,
      encoded.value,
    ).pipe(
      Effect.provideService(IdentityVerification.IdentityVerificationService, identity.value),
      Effect.provideService(ServerEnvironment.ServerEnvironment, environment.value),
      Effect.option,
    );
    if (Option.isNone(proof)) return null;
    const response = yield* http
      .execute(
        HttpClientRequest.post(
          `${resolved.value.url.replace(/\/$/, "")}${TESS_ENTITY_PEER_TTS_SYNTHESIZE_PATH}`,
        ).pipe(
          HttpClientRequest.setHeaders({
            ...proof.value,
            accept: "application/json",
            authorization: `Bearer ${resolved.value.token}`,
          }),
          HttpClientRequest.setBody(HttpBody.text(encoded.value, "application/json")),
        ),
      )
      .pipe(Effect.timeout(30_000), Effect.option);
    if (Option.isNone(response)) {
      yield* Effect.logWarning("Tess speech offload fell back to local synthesis.", {
        hostId: decision.host.hostId,
        label: decision.host.label,
        status: null,
      });
      return null;
    }
    const status = response.value.status;
    if (status === 401) {
      yield* peerLinks
        .requireRelink(environmentId, { expectedLinkedAt: resolved.value.link.linkedAt })
        .pipe(Effect.ignore);
      yield* Effect.logWarning("Tess speech offload fell back to local synthesis.", {
        hostId: decision.host.hostId,
        label: decision.host.label,
        status,
      });
      return null;
    }
    if (status < 200 || status >= 300) {
      if (status < 500) {
        yield* peerLinks
          .recordOutcome(
            environmentId,
            { error: `speech synthesis HTTP ${status}` },
            { expectedLinkedAt: resolved.value.link.linkedAt },
          )
          .pipe(Effect.ignore);
      }
      yield* Effect.logWarning("Tess speech offload fell back to local synthesis.", {
        hostId: decision.host.hostId,
        label: decision.host.label,
        status,
      });
      return null;
    }
    const json = yield* response.value.json.pipe(Effect.option);
    if (Option.isNone(json)) return null;
    const decoded = yield* decodePeerAudio(json.value).pipe(Effect.option);
    if (Option.isNone(decoded)) return null;
    const audio = yield* Effect.fromResult(Base64.decode(decoded.value.audioBase64)).pipe(
      Effect.option,
    );
    if (Option.isNone(audio)) return null;
    yield* peerLinks
      .recordOutcome(
        environmentId,
        { error: null },
        { expectedLinkedAt: resolved.value.link.linkedAt },
      )
      .pipe(Effect.ignore);
    yield* Effect.logInfo("Tess speech synthesis ran on an approved peer.", {
      hostId: decision.host.hostId,
      label: decision.host.label,
      tierId,
    });
    return audio.value;
  });

  const synthesize: TtsService["Service"]["synthesize"] = Effect.fn("TtsService.synthesize")(
    function* (request, options?: { readonly disableOffload?: boolean } | undefined) {
      if (options?.disableOffload === true) return yield* synthesizeLocal(request);
      const settings = yield* readSettings("synthesis");
      const tierId = request.tierId ?? settings.ttsOutputTier;
      const remote = yield* tryPeerSynthesize(request, settings, tierId);
      if (remote !== null) return new Uint8Array(remote);
      return yield* synthesizeLocal(request);
    },
  );

  const readModels = readSettings("model listing").pipe(
    Effect.flatMap((settings) => listModels(settings.ttsModelId)),
  );

  return TtsService.of({
    status: currentStatus(),
    models: readModels,
    downloadModel: Effect.fn("TtsService.downloadModel")(function* (modelId) {
      const exit = yield* Fiber.await(yield* downloadFiber(modelId));
      const cancelled = Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause);
      if (Exit.isFailure(exit) && !cancelled) {
        return yield* Effect.failCause(exit.cause);
      }
      if (!cancelled) {
        const definition = selectableModel(modelId);
        if (definition) {
          const settings = yield* readSettings("model download");
          yield* writeSettings("model download", {
            ttsModelId: definition.id,
            ttsVoiceId: resolveTtsVoiceId(definition, settings.ttsVoiceId),
          });
          yield* publishEvent("model_selected");
        }
      }
      return { ...(yield* readModels), cancelled };
    }),
    selectModel: Effect.fn("TtsService.selectModel")((modelId) =>
      exclusive(
        "model selection",
        Effect.gen(function* () {
          const definition = selectableModel(modelId);
          if (!definition) return yield* new TtsModelNotFoundError({ modelId });
          if (definition.engine !== "system" && !(yield* isModelReady(definition))) {
            return yield* new TtsModelNotFoundError({ modelId });
          }
          const settings = yield* readSettings("model selection");
          yield* unloadWorker;
          yield* writeSettings("model selection", {
            ttsModelId: definition.id,
            ttsVoiceId: resolveTtsVoiceId(definition, settings.ttsVoiceId),
          });
          yield* publishEvent("model_selected");
        }),
      ).pipe(Effect.andThen(readModels)),
    ),
    cancelDownload: Effect.fn("TtsService.cancelDownload")((modelId) =>
      Effect.suspend(() =>
        downloading?.modelId === modelId
          ? Deferred.await(downloading.fiber).pipe(Effect.flatMap(Fiber.interrupt))
          : Effect.void,
      ).pipe(Effect.andThen(readModels)),
    ),
    removeModel: Effect.fn("TtsService.removeModel")((modelId) =>
      exclusive(
        "model removal",
        Effect.gen(function* () {
          const definition = selectableModel(modelId);
          if (!definition) return yield* new TtsModelNotFoundError({ modelId });
          if (definition.engine === "system") return;
          if (loadedModelId === modelId) yield* unloadWorker;
          if (definition.modelFile) {
            yield* store
              .remove(definition.modelFile)
              .pipe(Effect.mapError((cause) => ttsError("model removal", cause)));
          }
          if (definition.sharedVoicePack) {
            yield* store
              .remove(definition.sharedVoicePack)
              .pipe(Effect.mapError((cause) => ttsError("model removal", cause)));
          }
          const settings = yield* readSettings("model removal");
          if (settings.ttsModelId === modelId) {
            const replacement = Option.getOrUndefined(
              Option.fromNullishOr(
                (yield* Effect.forEach(
                  listedModels.filter((candidate) => candidate.id !== modelId),
                  (candidate) =>
                    isModelReady(candidate).pipe(Effect.map((ready) => ({ candidate, ready }))),
                )).find(({ ready }) => ready)?.candidate,
              ),
            );
            const fallbackId = replacement?.id ?? SYSTEM_TTS_MODEL_ID;
            const fallbackModel = getTtsModel(fallbackId)!;
            yield* writeSettings("model removal", {
              ttsModelId: fallbackModel.id,
              ttsVoiceId: resolveTtsVoiceId(fallbackModel, settings.ttsVoiceId),
            });
            yield* publishEvent("model_selected");
          }
        }),
      ).pipe(Effect.andThen(readModels)),
    ),
    updateSettings: Effect.fn("TtsService.updateSettings")(function* (patch) {
      const settings = yield* readSettings("settings update");
      const definition = selectedModel(settings.ttsModelId);
      yield* writeSettings("settings update", {
        ...(patch.voiceId !== undefined
          ? { ttsVoiceId: resolveTtsVoiceId(definition, patch.voiceId) }
          : {}),
        ...(patch.rate !== undefined ? { ttsRate: patch.rate } : {}),
        ...(patch.unloadTimeout !== undefined
          ? { ttsModelUnloadTimeout: patch.unloadTimeout }
          : {}),
        ...(patch.directionEnabled !== undefined
          ? { ttsDirectionEnabled: patch.directionEnabled }
          : {}),
      });
      yield* publishEvent("settings_updated");
      return yield* currentStatus();
    }),
    synthesize,
    stream,
    unload: unloadWorker,
    events: Stream.fromPubSub(pubsub),
  });
});

export const layer = Layer.effect(TtsService, make);
