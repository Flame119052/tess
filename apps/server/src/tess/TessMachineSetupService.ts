// @effect-diagnostics nodeBuiltinImport:off processEnvInEffect:off globalDateInEffect:off globalFetchInEffect:off globalDate:off -- machine setup performs local installer/model-file work directly.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  DEFAULT_TTS_MODEL_ID,
  type TessEntityMachineSetup,
  type TessEntityMachineSetupStep,
  type TessEntityPeerMachineSetupRequest,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import packageJson from "../../package.json" with { type: "json" };
import * as ServerConfig from "../config.ts";
import * as ServerSelfUpdate from "../cloud/selfUpdate.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TtsModelStore from "../speech/TtsModelStore.ts";
import { getTtsModel } from "../speech/ttsModel.ts";

export class TessMachineSetupError extends Schema.TaggedError<TessMachineSetupError>()(
  "TessMachineSetupError",
  {
    step: Schema.String,
    detail: Schema.String,
  },
) {}

const EMBEDDER_BASE = "https://huggingface.co/Xenova/bge-small-en-v1.5/resolve/main";
const RERANKER_BASE = "https://huggingface.co/Xenova/ms-marco-MiniLM-L-6-v2/resolve/main";
const KOKORO_BASE =
  "https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX/resolve/1939ad2a8e416c0acfeecc08a694d14ef25f2231";

const stepIds = ["install", "home", "kokoro", "embedding", "reranker", "wake"] as const;
type StepId = (typeof stepIds)[number];

const stepLabels: Record<StepId, string> = {
  install: "Install or update Tess",
  home: "Create Tess home",
  kokoro: "Download Kokoro TTS",
  embedding: "Download embedding model",
  reranker: "Download reranker model",
  wake: "Install wake-word model",
};

const pendingSteps = (): TessEntityMachineSetupStep[] =>
  stepIds.map((id) => ({ id, label: stepLabels[id], state: "pending", detail: null }));

export const tessHomeRootFor = (baseDir: string): string => {
  const override = process.env.T3_TESS_HOME;
  if (override !== undefined && override.trim().length > 0) return override;
  const userHome = NodeOS.homedir();
  const realInstall = NodePath.resolve(baseDir) === NodePath.join(userHome, ".t3");
  return realInstall ? NodePath.join(userHome, "Tess") : NodePath.join(baseDir, "tess-home");
};

const isTessMachineSetupError = Schema.is(TessMachineSetupError);
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const exists = (path: string) => NodeFS.existsSync(path);
const nonEmptyFile = (path: string) => exists(path) && NodeFS.statSync(path).size > 0;

const writeJson = (path: string, value: unknown) => {
  NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  NodeFS.writeFileSync(temporary, JSON.stringify(value, null, 2), { mode: 0o600 });
  NodeFS.renameSync(temporary, path);
};

const readJson = (path: string): TessEntityMachineSetup | null => {
  try {
    return JSON.parse(NodeFS.readFileSync(path, "utf8")) as TessEntityMachineSetup;
  } catch {
    return null;
  }
};

export class TessMachineSetupService extends Context.Service<
  TessMachineSetupService,
  {
    readonly status: Effect.Effect<TessEntityMachineSetup, TessMachineSetupError>;
    readonly run: (
      input: TessEntityPeerMachineSetupRequest,
    ) => Effect.Effect<TessEntityMachineSetup, TessMachineSetupError>;
    readonly unapprove: Effect.Effect<TessEntityMachineSetup, TessMachineSetupError>;
    readonly homeRoot: Effect.Effect<string>;
  }
>()("t3/tess/TessMachineSetupService") {}

export const layer: Layer.Layer<
  TessMachineSetupService,
  never,
  | ServerConfig.ServerConfig
  | ServerSettings.ServerSettingsService
  | TtsModelStore.TtsModelStore
  | ServerSelfUpdate.ServerSelfUpdate
  | ProcessRunner.ProcessRunner
> = Layer.effect(
  TessMachineSetupService,
  Effect.gen(function* () {
    const serverConfig = yield* ServerConfig.ServerConfig;
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const ttsStore = yield* TtsModelStore.TtsModelStore;
    const selfUpdate = yield* ServerSelfUpdate.ServerSelfUpdate;
    const runner = yield* ProcessRunner.ProcessRunner;
    const setupPath = NodePath.join(serverConfig.stateDir, "tess", "entity", "machine-setup.json");
    const simulation = process.env.T3_TESS_MACHINE_SETUP_SIMULATE === "1";

    const homeRoot = Effect.sync(() => tessHomeRootFor(serverConfig.baseDir));

    const modelRoot = NodePath.join(serverConfig.stateDir, "tess", "models");
    const embedderRoot =
      process.env.T3_TESS_EMBEDDER_DIR ?? NodePath.join(modelRoot, "bge-small-en-v1.5");
    const rerankerRoot =
      process.env.T3_TESS_RERANKER_DIR ?? NodePath.join(modelRoot, "ms-marco-MiniLM-L-6-v2");
    const wakeRoot = NodePath.join(modelRoot, "wake");
    const wakeModelPath = NodePath.join(wakeRoot, "tess.onnx");

    const installPlan = (root: string) => [
      "Install/update Tess with the target machine's existing T3 self-update service; on a machine without the background service the one-time bootstrap command is `t3 service install`, then the service installs the exact pinned runtime and restarts it.",
      `TTS artifacts come through TtsModelStore: curl -fL ${KOKORO_BASE}/onnx/model_q8f16.onnx and curl -fL ${KOKORO_BASE}/voices/af_heart.bin (with sha256 verification).`,
      `curl -fL ${EMBEDDER_BASE}/tokenizer.json -o ${NodePath.join(embedderRoot, "tokenizer.json")} && curl -fL ${EMBEDDER_BASE}/onnx/model_quantized.onnx -o ${NodePath.join(embedderRoot, "onnx", "model_quantized.onnx")}`,
      `curl -fL ${RERANKER_BASE}/tokenizer.json -o ${NodePath.join(rerankerRoot, "tokenizer.json")} && curl -fL ${RERANKER_BASE}/onnx/model_quantized.onnx -o ${NodePath.join(rerankerRoot, "onnx", "model_quantized.onnx")}`,
      `Wake word: install the trained tess.onnx artifact configured by T3_TESS_WAKE_MODEL_URL into ${wakeModelPath}; the openwakeword sidecar itself runs through uv with openwakeword==0.6.0.`,
      `mkdir -p ${NodePath.join(root, "scratch")} && git -C ${root} init`,
    ];

    const computeStatus = Effect.fn("TessMachineSetupService.computeStatus")(function* (
      persisted: TessEntityMachineSetup | null,
    ) {
      const root = yield* homeRoot;
      const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
      const kokoroDefinition = getTtsModel(DEFAULT_TTS_MODEL_ID);
      const kokoroModelFile = kokoroDefinition?.modelFile;
      const kokoroVoiceFile = kokoroDefinition?.voiceFiles?.af_heart;
      const kokoroModelPath =
        kokoroModelFile === undefined
          ? undefined
          : NodePath.join(serverConfig.stateDir, "speech", "tts", kokoroModelFile.localFilename);
      const kokoroVoicePath =
        kokoroVoiceFile === undefined
          ? undefined
          : NodePath.join(serverConfig.stateDir, "speech", "tts", kokoroVoiceFile.localFilename);
      const kokoro = yield* kokoroModelFile !== undefined &&
      kokoroVoiceFile !== undefined &&
      kokoroModelPath !== undefined &&
      kokoroVoicePath !== undefined
        ? simulation
          ? Effect.succeed(nonEmptyFile(kokoroModelPath) && nonEmptyFile(kokoroVoicePath))
          : Effect.zip(ttsStore.isReady(kokoroModelFile), ttsStore.isReady(kokoroVoiceFile)).pipe(
              Effect.map(([modelReady, voiceReady]) => modelReady && voiceReady),
              Effect.orElseSucceed(() => false),
            )
        : Effect.succeed(false);
      const configuredWake = settings?.tessWakeModel?.modelPath.trim();
      const wakeReady =
        nonEmptyFile(wakeModelPath) ||
        (configuredWake !== undefined && configuredWake.length > 0 && nonEmptyFile(configuredWake));
      const models = {
        kokoroTts: kokoro === true,
        embedding:
          nonEmptyFile(NodePath.join(embedderRoot, "tokenizer.json")) &&
          nonEmptyFile(NodePath.join(embedderRoot, "onnx", "model_quantized.onnx")),
        reranker:
          nonEmptyFile(NodePath.join(rerankerRoot, "tokenizer.json")) &&
          nonEmptyFile(NodePath.join(rerankerRoot, "onnx", "model_quantized.onnx")),
        wake: wakeReady,
      };
      const base: TessEntityMachineSetup = persisted ?? {
        state: "unapproved",
        approved: false,
        installed: false,
        versionCompatible: false,
        homeCreated: false,
        models,
        steps: pendingSteps(),
        installPlan: installPlan(root),
        detail: null,
        updatedAt: iso(Date.now()),
      };
      const homeCreated =
        exists(root) &&
        exists(NodePath.join(root, ".git")) &&
        exists(NodePath.join(root, "scratch"));
      const next = {
        ...base,
        models,
        homeCreated,
        installPlan: installPlan(root),
      } satisfies TessEntityMachineSetup;
      return next.approved &&
        next.installed &&
        next.versionCompatible &&
        next.homeCreated &&
        models.kokoroTts &&
        models.embedding &&
        models.reranker &&
        models.wake
        ? { ...next, state: "ready" as const, detail: null }
        : next;
    });

    const status = computeStatus(readJson(setupPath));

    const save = (setup: TessEntityMachineSetup) =>
      Effect.try({
        try: () => writeJson(setupPath, setup),
        catch: (cause) => new TessMachineSetupError({ step: "persist", detail: String(cause) }),
      });

    const downloadFile = (url: string, destination: string, simulatedLabel: string) =>
      Effect.tryPromise({
        try: async () => {
          NodeFS.mkdirSync(NodePath.dirname(destination), { recursive: true, mode: 0o700 });
          if (simulation) {
            NodeFS.writeFileSync(destination, `simulated ${simulatedLabel}\n`, { mode: 0o600 });
            return;
          }
          const response = await fetch(url);
          if (!response.ok) throw new Error(`GET ${url} failed with HTTP ${response.status}`);
          NodeFS.writeFileSync(destination, Buffer.from(await response.arrayBuffer()), {
            mode: 0o600,
          });
        },
        catch: (cause) => new TessMachineSetupError({ step: "download", detail: String(cause) }),
      });

    const run = Effect.fn("TessMachineSetupService.run")(function* (
      input: TessEntityPeerMachineSetupRequest,
    ) {
      const root = yield* homeRoot;
      let setup: TessEntityMachineSetup = {
        ...(yield* status),
        approved: true,
        state: "setting_up" as const,
        installed: false,
        versionCompatible: false,
        steps: pendingSteps(),
        detail: null,
        updatedAt: iso(Date.now()),
      } satisfies TessEntityMachineSetup;
      yield* save(setup);

      const mark = (
        id: StepId,
        state: TessEntityMachineSetupStep["state"],
        detail: string | null,
      ) => {
        setup = {
          ...setup,
          steps: setup.steps.map((step) => (step.id === id ? { ...step, state, detail } : step)),
          updatedAt: iso(Date.now()),
        };
        return save(setup);
      };
      const runStep = (
        id: StepId,
        effect: Effect.Effect<string, TessMachineSetupError>,
      ): Effect.Effect<void, TessMachineSetupError> =>
        mark(id, "running", null).pipe(
          Effect.andThen(effect),
          Effect.flatMap((detail) => mark(id, "completed", detail)),
          Effect.catch((error) =>
            mark(id, "failed", error.detail).pipe(
              Effect.andThen(
                Effect.fail(new TessMachineSetupError({ step: id, detail: error.detail })),
              ),
            ),
          ),
        );

      yield* runStep(
        "install",
        Effect.gen(function* () {
          if (packageJson.version === input.targetVersion) {
            setup = { ...setup, installed: true, versionCompatible: true };
            return `Tess ${packageJson.version} is already installed and compatible.`;
          }
          if (simulation) {
            setup = { ...setup, installed: true, versionCompatible: true };
            return `Simulated update from ${packageJson.version} to ${input.targetVersion}.`;
          }
          yield* selfUpdate.update({ targetVersion: input.targetVersion }).pipe(
            Effect.mapError(
              (cause) =>
                new TessMachineSetupError({
                  step: "install",
                  detail: cause instanceof Error ? cause.message : String(cause),
                }),
            ),
          );
          setup = { ...setup, installed: true, versionCompatible: true };
          return `Updated Tess to ${input.targetVersion}.`;
        }),
      );

      yield* runStep(
        "home",
        Effect.gen(function* () {
          NodeFS.mkdirSync(NodePath.join(root, "scratch"), { recursive: true, mode: 0o700 });
          const gitignore = NodePath.join(root, ".gitignore");
          if (!exists(gitignore))
            NodeFS.writeFileSync(gitignore, "scratch/\n*.secret\n.env*\n", { mode: 0o600 });
          if (!exists(NodePath.join(root, ".git"))) {
            const result = yield* runner
              .run({ command: "git", args: ["init"], cwd: root, timeout: "10 seconds" })
              .pipe(
                Effect.mapError(
                  (cause) => new TessMachineSetupError({ step: "home", detail: cause.message }),
                ),
              );
            if (result.code !== 0) {
              return yield* new TessMachineSetupError({
                step: "home",
                detail: result.stderr || "git init failed",
              });
            }
          }
          setup = { ...setup, homeCreated: true };
          return `Tess home is ready at ${root}.`;
        }).pipe(
          Effect.mapError((cause) =>
            isTessMachineSetupError(cause)
              ? cause
              : new TessMachineSetupError({ step: "home", detail: String(cause) }),
          ),
        ),
      );

      yield* runStep(
        "kokoro",
        Effect.gen(function* () {
          const definition = getTtsModel(DEFAULT_TTS_MODEL_ID);
          if (
            definition?.modelFile === undefined ||
            definition.voiceFiles?.af_heart === undefined
          ) {
            return yield* new TessMachineSetupError({
              step: "kokoro",
              detail: "The default Kokoro model definition is unavailable.",
            });
          }
          if (simulation) {
            const directory = NodePath.join(serverConfig.stateDir, "speech", "tts");
            NodeFS.mkdirSync(directory, { recursive: true, mode: 0o700 });
            NodeFS.writeFileSync(
              NodePath.join(directory, definition.modelFile.localFilename),
              "simulated kokoro model\n",
              { mode: 0o600 },
            );
            NodeFS.writeFileSync(
              NodePath.join(directory, definition.voiceFiles.af_heart.localFilename),
              "simulated kokoro voice\n",
              { mode: 0o600 },
            );
          } else {
            yield* Effect.all(
              [
                ttsStore.download(definition.modelFile),
                ttsStore.download(definition.voiceFiles.af_heart),
              ],
              { concurrency: 1 },
            ).pipe(
              Effect.mapError(
                (cause) =>
                  new TessMachineSetupError({
                    step: "kokoro",
                    detail: cause instanceof Error ? cause.message : String(cause),
                  }),
              ),
            );
          }
          return "Kokoro TTS is downloaded.";
        }),
      );
      yield* runStep(
        "embedding",
        Effect.all(
          [
            downloadFile(
              `${EMBEDDER_BASE}/tokenizer.json`,
              NodePath.join(embedderRoot, "tokenizer.json"),
              "embedding tokenizer",
            ),
            downloadFile(
              `${EMBEDDER_BASE}/onnx/model_quantized.onnx`,
              NodePath.join(embedderRoot, "onnx", "model_quantized.onnx"),
              "embedding model",
            ),
          ],
          { concurrency: 1 },
        ).pipe(Effect.as("bge-small-en-v1.5 is present.")),
      );
      yield* runStep(
        "reranker",
        Effect.all(
          [
            downloadFile(
              `${RERANKER_BASE}/tokenizer.json`,
              NodePath.join(rerankerRoot, "tokenizer.json"),
              "reranker tokenizer",
            ),
            downloadFile(
              `${RERANKER_BASE}/onnx/model_quantized.onnx`,
              NodePath.join(rerankerRoot, "onnx", "model_quantized.onnx"),
              "reranker model",
            ),
          ],
          { concurrency: 1 },
        ).pipe(Effect.as("ms-marco-MiniLM-L-6-v2 is present.")),
      );
      yield* runStep(
        "wake",
        Effect.gen(function* () {
          if (simulation) {
            NodeFS.mkdirSync(wakeRoot, { recursive: true, mode: 0o700 });
            NodeFS.writeFileSync(wakeModelPath, "simulated wake model\n", { mode: 0o600 });
          } else if (!nonEmptyFile(wakeModelPath)) {
            const source = process.env.T3_TESS_WAKE_MODEL_URL;
            if (source === undefined || source.trim().length === 0) {
              const settings = yield* serverSettings.getSettings.pipe(
                Effect.orElseSucceed(() => null),
              );
              const configured = settings?.tessWakeModel?.modelPath.trim();
              if (configured !== undefined && configured.length > 0 && nonEmptyFile(configured)) {
                return "The configured wake-word model is already present.";
              }
              return yield* new TessMachineSetupError({
                step: "wake",
                detail:
                  "No trained tess.onnx artifact is configured. Set T3_TESS_WAKE_MODEL_URL on this machine or choose an existing wake model in voice settings.",
              });
            }
            yield* downloadFile(source, wakeModelPath, "wake model");
          }
          if (!simulation) {
            yield* serverSettings
              .updateSettings({ tessWakeModel: { modelPath: wakeModelPath } })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new TessMachineSetupError({
                      step: "wake",
                      detail: cause instanceof Error ? cause.message : String(cause),
                    }),
                ),
              );
          }
          return "Wake-word model is present and configured.";
        }),
      );

      const finished = yield* status;
      setup = {
        ...finished,
        approved: true,
        state: "ready",
        installed: true,
        versionCompatible: true,
        steps: setup.steps,
        detail: null,
        updatedAt: iso(Date.now()),
      };
      yield* save(setup);
      return setup;
    });

    const unapprove = Effect.gen(function* () {
      const current = yield* status;
      const next = {
        ...current,
        approved: false,
        state: "unapproved" as const,
        detail: "Tess is not approved to move to this machine.",
        updatedAt: iso(Date.now()),
      } satisfies TessEntityMachineSetup;
      yield* save(next);
      return next;
    });

    return TessMachineSetupService.of({ status, run, unapprove, homeRoot });
  }),
);
