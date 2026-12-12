// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/process-env-in-effect, effecttsgo/global-date-in-effect, effecttsgo/global-fetch-in-effect, effecttsgo/global-date -- machine setup performs local installer/model-file work directly.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  MODEL_REGISTRY,
  modelRegistryEntry,
  TTS_OUTPUT_TIER_REGISTRY,
  type ModelRegistryEntry,
  type TessEntityMachineSetup,
  type TessEntityMachineSetupStep,
  type TessEntityModelReadiness,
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
import { cloudCredentialConfiguredForModel } from "../speech/ttsRuntimeAdapters.ts";
import { getTtsModel } from "../speech/ttsModel.ts";

export class TessMachineSetupError extends Schema.TaggedError<TessMachineSetupError>()(
  "TessMachineSetupError",
  {
    step: Schema.String,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

const baseSteps = [
  { id: "install", label: "Install or update Tess" },
  { id: "home", label: "Create Tess home" },
] as const;
const requiredModels = () => MODEL_REGISTRY.filter((model) => model.requiredForEntitySetup);
const modelStepId = (model: ModelRegistryEntry) => `model:${model.id}`;
const pendingSteps = (): TessEntityMachineSetupStep[] =>
  [
    ...baseSteps,
    ...requiredModels().map((model) => ({ id: modelStepId(model), label: model.label })),
  ].map((step) => ({ ...step, state: "pending" as const, detail: null }));

export const tessHomeRootFor = (baseDir: string): string => {
  const override =
    process.env.TESS_HOME_ROOT ?? process.env.T3CODE_HOME_ROOT ?? process.env.T3_TESS_HOME;
  if (override !== undefined && override.trim().length > 0) return override;
  const userHome = NodeOS.homedir();
  const realInstall = [".tess", ".t3"].some(
    (name) => NodePath.resolve(baseDir) === NodePath.join(userHome, name),
  );
  return realInstall ? NodePath.join(userHome, "Tess") : NodePath.join(baseDir, "tess-home");
};

const isTessMachineSetupError = Schema.is(TessMachineSetupError);
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const exists = (path: string) => NodeFS.existsSync(path);
const nonEmptyFile = (path: string) => exists(path) && NodeFS.statSync(path).size > 0;
const modelDirName = (id: string) => id.replaceAll("_", "-");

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
    const simulation =
      (process.env.TESS_MACHINE_SETUP_SIMULATE ??
        process.env.T3CODE_MACHINE_SETUP_SIMULATE ??
        process.env.T3_TESS_MACHINE_SETUP_SIMULATE) === "1";
    const homeRoot = Effect.sync(() => tessHomeRootFor(serverConfig.baseDir));
    const modelRoot = NodePath.join(serverConfig.stateDir, "tess", "models");
    const modelDirectory = (model: ModelRegistryEntry) =>
      process.env[`T3_TESS_MODEL_DIR_${model.id.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`] ??
      NodePath.join(modelRoot, modelDirName(model.id));
    const artifactPath = (model: ModelRegistryEntry, relativePath: string) =>
      NodePath.join(modelDirectory(model), relativePath);

    const installPlan = (root: string) => [
      "Install/update Tess with the target machine's existing Tess self-update service; on a machine without the background service the one-time bootstrap command is `tess service install`, then the service installs the exact pinned runtime and restarts it.",
      ...MODEL_REGISTRY.flatMap((model) =>
        model.installSteps.map(
          (step) =>
            `${model.label}: ${step.detail}${model.environmentVariable ? ` (${model.environmentVariable})` : ""}`,
        ),
      ),
      `mkdir -p ${NodePath.join(root, "scratch")} && git -C ${root} init`,
    ];

    const inspectTtsStoreModel = Effect.fn("TessMachineSetupService.inspectTtsStoreModel")(
      function* (model: ModelRegistryEntry) {
        const definition = model.runtimeModelId ? getTtsModel(model.runtimeModelId) : undefined;
        const modelFile = definition?.modelFile;
        const voiceFile = definition?.voiceFiles?.af_heart;
        if (modelFile === undefined || voiceFile === undefined) {
          return {
            modelId: model.id,
            role: model.role,
            label: model.label,
            installed: false,
            required: model.requiredForEntitySetup,
            detail: `No registered speech runtime model ${model.runtimeModelId ?? "<missing>"}.`,
          } satisfies TessEntityModelReadiness;
        }
        const ready = simulation
          ? nonEmptyFile(
              NodePath.join(serverConfig.stateDir, "speech", "tts", modelFile.localFilename),
            ) &&
            nonEmptyFile(
              NodePath.join(serverConfig.stateDir, "speech", "tts", voiceFile.localFilename),
            )
          : yield* Effect.zip(ttsStore.isReady(modelFile), ttsStore.isReady(voiceFile)).pipe(
              Effect.map(([modelReady, voiceReady]) => modelReady && voiceReady),
              Effect.orElseSucceed(() => false),
            );
        return {
          modelId: model.id,
          role: model.role,
          label: model.label,
          installed: ready,
          required: model.requiredForEntitySetup,
          detail: ready ? null : `${model.label} artifacts are missing or unverified.`,
        } satisfies TessEntityModelReadiness;
      },
    );

    const configuredModelPath = (model: ModelRegistryEntry, settings: unknown) => {
      if (!model.serverSettingsKey || settings === null || typeof settings !== "object")
        return undefined;
      const value = (settings as Record<string, unknown>)[model.serverSettingsKey];
      if (value === null || typeof value !== "object") return undefined;
      const modelPath = (value as { modelPath?: unknown }).modelPath;
      return typeof modelPath === "string" && modelPath.trim().length > 0 ? modelPath : undefined;
    };

    const inspectModel = Effect.fn("TessMachineSetupService.inspectModel")(function* (
      model: ModelRegistryEntry,
      settings: unknown,
    ) {
      if (model.installAdapter === "tts-model-store") {
        return yield* inspectTtsStoreModel(model);
      }
      let installed = false;
      let detail: string | null = null;
      if (model.installAdapter === "http-artifacts") {
        installed = model.artifacts.every((artifact) =>
          nonEmptyFile(artifactPath(model, artifact.relativePath)),
        );
        detail = installed ? null : `${model.label} artifacts are missing.`;
      } else if (model.installAdapter === "configured-or-downloaded-file") {
        const artifact = model.artifacts[0];
        const configured = configuredModelPath(model, settings);
        installed =
          (configured !== undefined && nonEmptyFile(configured)) ||
          (artifact !== undefined && nonEmptyFile(artifactPath(model, artifact.relativePath)));
        detail = installed ? null : `${model.label} is not installed or configured.`;
      } else if (model.installAdapter === "external-runtime") {
        const configured = model.environmentVariable
          ? process.env[model.environmentVariable]
          : undefined;
        const command = model.commandEnvironmentVariable
          ? process.env[model.commandEnvironmentVariable]
          : undefined;
        installed =
          configured !== undefined &&
          configured.trim().length > 0 &&
          nonEmptyFile(configured) &&
          command !== undefined &&
          command.trim().length > 0;
        detail = installed
          ? null
          : `${model.environmentVariable ?? "The model path"} or ${model.commandEnvironmentVariable ?? "runtime command"} is not configured.`;
      } else if (model.installAdapter === "external-service") {
        installed = cloudCredentialConfiguredForModel(model, settings);
        detail = installed
          ? null
          : `Missing ${model.settingsCredentialKey ? `${model.settingsCredentialKey} credential or ` : ""}${model.secretEnvironmentVariables.join(", ")}.`;
      } else {
        detail = `${model.label} is registered for a future Voice Lab runtime.`;
      }
      return {
        modelId: model.id,
        role: model.role,
        label: model.label,
        installed,
        required: model.requiredForEntitySetup,
        detail,
      } satisfies TessEntityModelReadiness;
    });

    const inspectAllModels = (settings: unknown) =>
      Effect.forEach(MODEL_REGISTRY, (model) => inspectModel(model, settings), {
        concurrency: 1,
      });

    const tierReadiness = (models: readonly TessEntityModelReadiness[]) => {
      const freeMb = simulation ? 4096 : NodeOS.freemem() / (1024 * 1024);
      const byId = new Map(models.map((model) => [model.modelId, model]));
      return TTS_OUTPUT_TIER_REGISTRY.map((tier) => {
        const candidates = tier.candidateModelIds.flatMap((id) => {
          const readiness = byId.get(id);
          const registry = modelRegistryEntry(id);
          return readiness && registry ? [{ readiness, registry }] : [];
        });
        const installed = candidates.filter(({ readiness }) => readiness.installed);
        const fitting = installed.find(({ registry }) => registry.estimatedRssMb <= freeMb);
        const reasons: string[] = [];
        if (installed.length === 0) reasons.push("No candidate model is installed or configured.");
        if (installed.length > 0 && fitting === undefined) {
          reasons.push(
            `Installed candidates need more free memory than the ${Math.floor(freeMb)} MB currently available.`,
          );
        }
        if (freeMb < tier.minimumFreeMemoryMb) {
          reasons.push(`Machine has under ${tier.minimumFreeMemoryMb} MB free memory.`);
        }
        return {
          tierId: tier.id,
          label: tier.label,
          ready: fitting !== undefined && freeMb >= tier.minimumFreeMemoryMb,
          activeModelId: fitting?.registry.id ?? null,
          reasons,
        };
      });
    };

    const computeStatus = Effect.fn("TessMachineSetupService.computeStatus")(function* (
      persisted: TessEntityMachineSetup | null,
    ) {
      const root = yield* homeRoot;
      const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
      const models = yield* inspectAllModels(settings);
      const homeCreated =
        exists(root) &&
        exists(NodePath.join(root, ".git")) &&
        exists(NodePath.join(root, "scratch"));
      const base: TessEntityMachineSetup = persisted ?? {
        state: "unapproved",
        approved: false,
        installed: false,
        versionCompatible: false,
        homeCreated,
        models,
        ttsTiers: tierReadiness(models),
        steps: pendingSteps(),
        installPlan: installPlan(root),
        detail: null,
        updatedAt: iso(Date.now()),
      };
      const next = {
        ...base,
        models,
        ttsTiers: tierReadiness(models),
        homeCreated,
        installPlan: installPlan(root),
      } satisfies TessEntityMachineSetup;
      return next.approved &&
        next.installed &&
        next.versionCompatible &&
        next.homeCreated &&
        models.every((model) => !model.required || model.installed)
        ? { ...next, state: "ready" as const, detail: null }
        : next;
    });

    const status = Effect.sync(() => readJson(setupPath)).pipe(Effect.flatMap(computeStatus));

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

    const installModel = (
      model: ModelRegistryEntry,
    ): Effect.Effect<string, TessMachineSetupError> => {
      if (model.installAdapter === "tts-model-store") {
        return Effect.gen(function* () {
          const definition = model.runtimeModelId ? getTtsModel(model.runtimeModelId) : undefined;
          if (
            definition?.modelFile === undefined ||
            definition.voiceFiles?.af_heart === undefined
          ) {
            return yield* new TessMachineSetupError({
              step: modelStepId(model),
              detail: `The registered speech runtime model ${model.runtimeModelId ?? "<missing>"} is unavailable.`,
            });
          }
          if (simulation) {
            const directory = NodePath.join(serverConfig.stateDir, "speech", "tts");
            NodeFS.mkdirSync(directory, { recursive: true, mode: 0o700 });
            NodeFS.writeFileSync(
              NodePath.join(directory, definition.modelFile.localFilename),
              "simulated tts model\n",
              { mode: 0o600 },
            );
            NodeFS.writeFileSync(
              NodePath.join(directory, definition.voiceFiles.af_heart.localFilename),
              "simulated tts voice\n",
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
                    step: modelStepId(model),
                    detail: cause instanceof Error ? cause.message : String(cause),
                  }),
              ),
            );
          }
          return `${model.label} is downloaded.`;
        });
      }
      if (model.installAdapter === "http-artifacts") {
        return Effect.all(
          model.artifacts.flatMap((artifact) =>
            artifact.url
              ? [
                  downloadFile(
                    artifact.url,
                    artifactPath(model, artifact.relativePath),
                    `${model.label} ${artifact.label}`,
                  ),
                ]
              : [],
          ),
          { concurrency: 1 },
        ).pipe(Effect.as(`${model.label} is present.`));
      }
      if (model.installAdapter === "configured-or-downloaded-file") {
        return Effect.gen(function* () {
          const artifact = model.artifacts[0];
          if (artifact === undefined) return `${model.label} has no artifact to install.`;
          const destination = artifactPath(model, artifact.relativePath);
          if (simulation) {
            NodeFS.mkdirSync(NodePath.dirname(destination), { recursive: true, mode: 0o700 });
            NodeFS.writeFileSync(destination, `simulated ${model.label}\n`, { mode: 0o600 });
          } else if (!nonEmptyFile(destination)) {
            const settings = yield* serverSettings.getSettings.pipe(
              Effect.orElseSucceed(() => null),
            );
            const configured = configuredModelPath(model, settings);
            if (configured !== undefined && nonEmptyFile(configured)) {
              return `${model.label} is already configured.`;
            }
            const source = model.environmentVariable
              ? process.env[model.environmentVariable]
              : undefined;
            if (source === undefined || source.trim().length === 0) {
              return yield* new TessMachineSetupError({
                step: modelStepId(model),
                detail: `No artifact is configured. Set ${model.environmentVariable ?? "the model path"} or choose an existing model in settings.`,
              });
            }
            yield* downloadFile(source, destination, model.label);
          }
          if (!simulation && model.serverSettingsKey === "tessWakeModel") {
            yield* serverSettings
              .updateSettings({ tessWakeModel: { modelPath: destination } })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new TessMachineSetupError({
                      step: modelStepId(model),
                      detail: cause instanceof Error ? cause.message : String(cause),
                    }),
                ),
              );
          }
          return `${model.label} is present and configured.`;
        });
      }
      return Effect.fail(
        new TessMachineSetupError({
          step: modelStepId(model),
          detail: `${model.label} uses ${model.installAdapter}, which machine setup does not install automatically.`,
        }),
      );
    };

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
        id: string,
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
      const runStep = (id: string, effect: Effect.Effect<string, TessMachineSetupError>) =>
        mark(id, "running", null).pipe(
          Effect.andThen(effect),
          Effect.flatMap((detail) => mark(id, "completed", detail)),
          Effect.catch((error) => {
            setup = {
              ...setup,
              state: "setup_failed",
              detail: error.detail,
            };
            return mark(id, "failed", error.detail).pipe(
              Effect.andThen(
                Effect.fail(new TessMachineSetupError({ step: id, detail: error.detail })),
              ),
            );
          }),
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

      for (const model of requiredModels()) {
        yield* runStep(modelStepId(model), installModel(model));
      }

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
