// @effect-diagnostics nodeBuiltinImport:off processEnvInEffect:off globalDateInEffect:off globalFetchInEffect:off globalDate:off abortControllerInEffect:off -- machine setup performs local installer/model-file work directly, and a step's controller is aborted by a later `controlStep` request rather than by the fiber that created it.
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
  type TessMachineSetupEvent,
  type TessMachineSetupPreflight,
  type TessMachineSetupStepControlRequest,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import packageJson from "../../package.json" with { type: "json" };
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as ServerConfig from "../config.ts";
import * as ServerSelfUpdate from "../cloud/selfUpdate.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TtsModelStore from "../speech/TtsModelStore.ts";
import { cloudCredentialConfiguredForModel } from "../speech/ttsRuntimeAdapters.ts";
import { getTtsModel } from "../speech/ttsModel.ts";
import { downloadArtifact, freeDiskBytes, setupMarginBytes } from "./ArtifactDownloader.ts";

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

const existingAncestor = (path: string): string => {
  let current = path;
  while (!exists(current)) {
    const parent = NodePath.dirname(current);
    if (parent === current) return current;
    current = parent;
  }
  return current;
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
    readonly preflight: Effect.Effect<TessMachineSetupPreflight, TessMachineSetupError>;
    readonly controlStep: (
      input: TessMachineSetupStepControlRequest,
    ) => Effect.Effect<TessEntityMachineSetup, TessMachineSetupError>;
    readonly events: Stream.Stream<TessMachineSetupEvent>;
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
    // Simulation fakes the self-update and speech-store steps. Set
    // T3_TESS_SETUP_REAL_DOWNLOADS=1 together with T3_TESS_ARTIFACT_BASE_URL pointing at a stub
    // server to exercise real streaming downloads without pulling real multi-hundred-MB models.
    const realDownloads = process.env.T3_TESS_SETUP_REAL_DOWNLOADS === "1";
    const homeRoot = Effect.sync(() => tessHomeRootFor(serverConfig.baseDir));
    const modelRoot = NodePath.join(serverConfig.stateDir, "tess", "models");
    const pubsub = yield* PubSub.unbounded<TessMachineSetupEvent>();
    const hostArch = yield* HostProcess.Architecture;
    const hostPlatform = yield* HostProcess.Platform;
    const stepAbort = new Map<string, AbortController>();
    const cancelledSteps = new Set<string>();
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

    // A job interrupted by a server restart must never look stuck in "running": downloads resume
    // from their .partial files when the step is retried.
    const recovered = readJson(setupPath);
    if (recovered !== null && recovered.state === "setting_up") {
      writeJson(setupPath, {
        ...recovered,
        state: "setup_failed",
        detail: "Setup was interrupted by a restart. Retry a step to resume its download.",
        steps: recovered.steps.map((step) =>
          step.state === "running"
            ? {
                ...step,
                state: "failed" as const,
                detail: "Interrupted by a restart; retry to resume the download.",
              }
            : step,
        ),
        updatedAt: iso(Date.now()),
      });
    }

    const publish = (
      type: TessMachineSetupEvent["type"],
      step: TessEntityMachineSetupStep | null,
      detail: string | null,
    ) => PubSub.publish(pubsub, { type, step, detail, at: iso(Date.now()) }).pipe(Effect.asVoid);

    const requiredBytesTotal = () => {
      let total = 0;
      for (const model of requiredModels()) {
        for (const artifact of model.artifacts) total += artifact.sizeBytes ?? 0;
        if (model.installAdapter === "tts-model-store") {
          const definition = model.runtimeModelId ? getTtsModel(model.runtimeModelId) : undefined;
          if (definition?.modelFile) total += definition.modelFile.size;
          const voice = definition?.voiceFiles?.af_heart;
          if (voice) total += voice.size;
        }
      }
      return total;
    };

    const preflightEffect = Effect.gen(function* () {
      const root = yield* homeRoot;
      const requiredBytes = requiredBytesTotal();
      const marginBytes = setupMarginBytes(requiredBytes);
      const freeBytes = yield* Effect.try({
        try: () => freeDiskBytes(existingAncestor(root)),
        catch: (cause) => new TessMachineSetupError({ step: "preflight", detail: String(cause) }),
      });
      const networkReachable = yield* Effect.gen(function* () {
        const signal = yield* Effect.abortSignal;
        return yield* Effect.tryPromise({
          try: async () => {
            const base = process.env.T3_TESS_ARTIFACT_BASE_URL ?? "https://huggingface.co";
            const response = await fetch(base, { method: "HEAD", signal });
            return response.status < 500;
          },
          catch: () =>
            new TessMachineSetupError({ step: "preflight", detail: "network probe failed" }),
        });
      }).pipe(
        Effect.scoped,
        Effect.timeout("4 seconds"),
        Effect.orElseSucceed(() => false),
      );
      return {
        arch: hostArch,
        appleSilicon: hostPlatform === "darwin" && hostArch === "arm64",
        totalRamBytes: NodeOS.totalmem(),
        freeRamBytes: NodeOS.freemem(),
        freeDiskBytes: freeBytes,
        networkReachable,
        requiredBytes,
        freeBytes,
        marginBytes,
        fits: freeBytes >= requiredBytes + marginBytes,
      } satisfies TessMachineSetupPreflight;
    });

    const installModel = (
      model: ModelRegistryEntry,
      onProgress: (bytesDone: number, bytesTotal: number | null) => void,
      signal: AbortSignal,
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
        return Effect.gen(function* () {
          const artifacts = model.artifacts.filter((artifact) => artifact.url !== undefined);
          const totalBytes = artifacts.reduce(
            (sum, artifact) => sum + (artifact.sizeBytes ?? 0),
            0,
          );
          let doneBefore = 0;
          for (const artifact of artifacts) {
            if (signal.aborted) {
              return yield* new TessMachineSetupError({
                step: modelStepId(model),
                detail: "Download cancelled.",
              });
            }
            const destination = artifactPath(model, artifact.relativePath);
            if (simulation && !realDownloads) {
              NodeFS.mkdirSync(NodePath.dirname(destination), { recursive: true, mode: 0o700 });
              NodeFS.writeFileSync(destination, `simulated ${model.label} ${artifact.label}\n`, {
                mode: 0o600,
              });
              doneBefore += artifact.sizeBytes ?? 0;
              onProgress(doneBefore, totalBytes > 0 ? totalBytes : null);
              continue;
            }
            if (nonEmptyFile(destination)) {
              doneBefore += artifact.sizeBytes ?? 0;
              onProgress(doneBefore, totalBytes > 0 ? totalBytes : null);
              continue;
            }
            const artifactBase = doneBefore;
            yield* downloadArtifact({
              url: artifact.url as string,
              destPath: destination,
              sizeBytes: artifact.sizeBytes,
              sha256: artifact.sha256,
              signal,
              onProgress: (bytesDone) =>
                onProgress(artifactBase + bytesDone, totalBytes > 0 ? totalBytes : null),
            }).pipe(
              Effect.mapError(
                (cause) =>
                  new TessMachineSetupError({ step: modelStepId(model), detail: cause.detail }),
              ),
            );
            doneBefore += artifact.sizeBytes ?? 0;
          }
          return `${model.label} is present.`;
        });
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
            if (source.startsWith("http://") || source.startsWith("https://")) {
              yield* downloadArtifact({
                url: source,
                destPath: destination,
                sizeBytes: artifact.sizeBytes,
                sha256: artifact.sha256,
                signal,
              }).pipe(
                Effect.mapError(
                  (cause) =>
                    new TessMachineSetupError({ step: modelStepId(model), detail: cause.detail }),
                ),
              );
            } else {
              NodeFS.copyFileSync(source, destination);
            }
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

    // The setup job runs in a background fiber so approval returns immediately. Progress and
    // completion are carried by events; the persisted steps make status readable on reconnect.
    const runJob = Effect.fn("TessMachineSetupService.runJob")(function* (
      input: TessEntityPeerMachineSetupRequest,
    ) {
      const root = yield* homeRoot;
      let setup: TessEntityMachineSetup = {
        ...(yield* status),
        approved: true,
        state: "setting_up" as const,
        detail: null,
        updatedAt: iso(Date.now()),
      };
      yield* save(setup);

      const mark = (
        id: string,
        state: TessEntityMachineSetupStep["state"],
        detail: string | null,
        bytes?: { bytesDone: number; bytesTotal: number | null },
      ) => {
        const steps = setup.steps.map((step) =>
          step.id === id
            ? {
                ...step,
                state,
                detail,
                ...(bytes !== undefined
                  ? {
                      bytesDone: bytes.bytesDone,
                      ...(bytes.bytesTotal !== null ? { bytesTotal: bytes.bytesTotal } : {}),
                    }
                  : {}),
              }
            : step,
        );
        setup = { ...setup, steps, updatedAt: iso(Date.now()) };
        const updated = steps.find((step) => step.id === id) ?? null;
        return save(setup).pipe(Effect.andThen(publish("step", updated, detail)));
      };

      const runStep = Effect.fn("TessMachineSetupService.runStep")(function* (
        id: string,
        effect: (
          signal: AbortSignal,
          progress: (done: number, total: number | null) => void,
        ) => Effect.Effect<string, TessMachineSetupError>,
      ) {
        const current = setup.steps.find((step) => step.id === id);
        if (current !== undefined && current.state !== "pending") return;
        const controller = new AbortController();
        stepAbort.set(id, controller);
        let lastPublish = 0;
        const progress = (done: number) => {
          const now = Date.now();
          if (now - lastPublish < 150) return;
          lastPublish = now;
          setup = {
            ...setup,
            steps: setup.steps.map((step) =>
              step.id === id ? { ...step, bytesDone: done } : step,
            ),
          };
          const updated = setup.steps.find((step) => step.id === id) ?? null;
          // The downloader calls progress synchronously from its own stream loop; publishing
          // synchronously keeps the step's byte count visible without re-entering the runtime.
          PubSub.publishUnsafe(pubsub, {
            type: "step",
            step: updated,
            detail: null,
            at: iso(now),
          });
        };
        yield* mark(id, "running", null, { bytesDone: 0, bytesTotal: null });
        const outcome = yield* effect(controller.signal, progress).pipe(
          Effect.map((detail) => ({ ok: true as const, detail })),
          Effect.catch((error: TessMachineSetupError) =>
            Effect.succeed({ ok: false as const, detail: error.detail }),
          ),
        );
        stepAbort.delete(id);
        if (cancelledSteps.has(id)) {
          cancelledSteps.delete(id);
          yield* mark(id, "cancelled", "Cancelled.");
          return;
        }
        if (outcome.ok) {
          yield* mark(id, "completed", outcome.detail);
          return;
        }
        setup = { ...setup, state: "setup_failed", detail: outcome.detail };
        yield* mark(id, "failed", outcome.detail);
        return yield* new TessMachineSetupError({ step: id, detail: outcome.detail });
      });

      yield* runStep("install", () =>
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

      yield* runStep("home", () =>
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
        const id = modelStepId(model);
        yield* runStep(id, (signal, progress) => installModel(model, progress, signal));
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
      yield* publish("job-completed", null, null);
    });

    let jobRunning = false;
    const startJob = Effect.fn("TessMachineSetupService.startJob")(function* (
      input: TessEntityPeerMachineSetupRequest,
    ) {
      if (jobRunning) return; // already running
      jobRunning = true;
      yield* publish("job-started", null, null);
      // Detached: the job outlives the request that approved it and keeps running until the
      // server stops.
      yield* Effect.forkDetach(
        runJob(input).pipe(
          Effect.catch((error: TessMachineSetupError) => publish("job-failed", null, error.detail)),
          Effect.ensuring(
            Effect.sync(() => {
              jobRunning = false;
            }),
          ),
        ),
      );
    });

    const run = Effect.fn("TessMachineSetupService.run")(function* (
      input: TessEntityPeerMachineSetupRequest,
    ) {
      const current = yield* status;
      const next: TessEntityMachineSetup = {
        ...current,
        approved: true,
        state: "setting_up" as const,
        steps:
          current.state === "setting_up"
            ? current.steps
            : current.steps.map((step) =>
                step.state === "completed" || step.state === "skipped"
                  ? step
                  : { ...step, state: "pending" as const, detail: null },
              ),
        detail: null,
        updatedAt: iso(Date.now()),
      };
      yield* save(next);
      yield* startJob(input);
      return next;
    });

    const controlStep = Effect.fn("TessMachineSetupService.controlStep")(function* (
      input: TessMachineSetupStepControlRequest,
    ) {
      const current = yield* status;
      const step = current.steps.find((candidate) => candidate.id === input.stepId);
      if (step === undefined) {
        return yield* new TessMachineSetupError({
          step: input.stepId,
          detail: `No setup step ${input.stepId}.`,
        });
      }
      if (input.action === "cancel") {
        if (step.state === "running") {
          cancelledSteps.add(input.stepId);
          stepAbort.get(input.stepId)?.abort();
        } else if (step.state === "pending") {
          const next = {
            ...current,
            steps: current.steps.map((candidate) =>
              candidate.id === input.stepId
                ? { ...candidate, state: "cancelled" as const, detail: "Cancelled." }
                : candidate,
            ),
            updatedAt: iso(Date.now()),
          };
          yield* save(next);
        }
        return yield* status;
      }
      // retry: reset the step to pending and start the job if none is running. Downloads resume
      // from any .partial file left by the failed attempt.
      const next = {
        ...current,
        state: "setting_up" as const,
        detail: null,
        steps: current.steps.map((candidate) =>
          candidate.id === input.stepId
            ? { ...candidate, state: "pending" as const, detail: null }
            : candidate,
        ),
        updatedAt: iso(Date.now()),
      };
      yield* save(next);
      yield* startJob({ targetVersion: packageJson.version, approved: true });
      return yield* status;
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

    return TessMachineSetupService.of({
      status,
      run,
      unapprove,
      homeRoot,
      preflight: preflightEffect,
      controlStep,
      events: Stream.fromPubSub(pubsub),
    });
  }),
);
