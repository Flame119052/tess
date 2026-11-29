import {
  ProviderOptionDescriptor,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerProviderModel,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { createModelCapabilities } from "@t3tools/shared/model";
import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import type * as EffectAcpSchema from "effect-acp/compat";

import { findModelConfigOption } from "@t3tools/provider-acp/server/runtimeModel";
import {
  acpProviderOptionDescriptors,
  flattenSelectChoices,
  isAcpThoughtLevelOption,
} from "@t3tools/provider-acp/server/sessionConfig";
import { providerModelsFromSettings } from "@t3tools/provider-core/server/snapshotProbe";
import type { DevinSettings } from "../settings.ts";

export interface DevinDiscoveredModel {
  readonly id: string;
  readonly name: string;
  readonly description: string | null;
}

/** The model and option catalog one live Devin ACP session reported. */
export interface DevinLiveConfiguration {
  readonly models: ReadonlyArray<DevinDiscoveredModel>;
  readonly currentModelId: string | null;
  readonly configOptions: ReadonlyArray<ProviderOptionDescriptor>;
  readonly modelOptionIds: ReadonlyArray<string>;
  readonly modelsFromModelSelect: boolean;
}

export interface DevinModelCatalogState {
  readonly models: ReadonlyArray<DevinDiscoveredModel>;
  readonly currentModelId: string | null;
  readonly sharedOptions: ReadonlyArray<ProviderOptionDescriptor>;
  readonly modelOptions: Readonly<Record<string, ReadonlyArray<ProviderOptionDescriptor>>>;
  readonly modelsFromModelSelect: boolean;
}

export const emptyDevinModelCatalogState: DevinModelCatalogState = {
  models: [],
  currentModelId: null,
  sharedOptions: [],
  modelOptions: {},
  modelsFromModelSelect: false,
};

const MAX_MODELS = 256;
const MAX_ID_LENGTH = 128;
const MAX_NAME_LENGTH = 160;
const MAX_DESCRIPTION_LENGTH = 1_024;

const boundedText = (value: string | null | undefined, maximumLength: number): string =>
  (value ?? "").trim().slice(0, maximumLength);
const boundedOpaqueValue = (value: string, maximumLength: number): string | undefined =>
  value.length > 0 && value === value.trim() && value.length <= maximumLength ? value : undefined;

function isDevinModelSpecificOption(option: EffectAcpSchema.SessionConfigOption): boolean {
  return (
    isAcpThoughtLevelOption(option) ||
    option.category === "model_config" ||
    option.id === "thought_level" ||
    option.id === "thinking" ||
    option.id === "speed" ||
    option.category === "speed"
  );
}

/** Normalizes Devin's ACP session configuration into the catalog T3's picker stores. */
export function normalizeDevinLiveConfiguration(
  configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>,
  modeState?: Parameters<typeof acpProviderOptionDescriptors>[0]["modeState"],
  modelState?: EffectAcpSchema.SessionModelState | null,
): DevinLiveConfiguration {
  const modelOption = findModelConfigOption(configOptions);
  const currentModelId =
    modelOption?.type === "select" ? modelOption.currentValue : modelState?.currentModelId;
  const candidates =
    modelOption === undefined
      ? (modelState?.availableModels ?? []).map((model) => ({
          id: model.modelId,
          name: model.name,
          description: model.description ?? null,
        }))
      : flattenSelectChoices(modelOption.options).map((model) => ({
          id: model.value,
          name: model.name,
          description: model.description ?? null,
        }));
  const boundedCurrentModelId =
    currentModelId === undefined
      ? null
      : (boundedOpaqueValue(currentModelId, MAX_ID_LENGTH) ?? null);
  const seen = new Set<string>();
  const models: DevinDiscoveredModel[] = [];
  for (const candidate of candidates) {
    if (models.length === MAX_MODELS) break;
    const id = boundedOpaqueValue(candidate.id, MAX_ID_LENGTH);
    if (id === undefined || seen.has(id)) continue;
    seen.add(id);
    models.push({
      id,
      name: boundedText(candidate.name, MAX_NAME_LENGTH) || id,
      description:
        candidate.description === null
          ? null
          : boundedText(candidate.description, MAX_DESCRIPTION_LENGTH) || null,
    });
  }
  const descriptors = acpProviderOptionDescriptors({ configOptions, modeState });
  const modelOptionIds = new Set(
    configOptions.filter(isDevinModelSpecificOption).map((option) => option.id),
  );
  return {
    models,
    currentModelId: models.some((model) => model.id === boundedCurrentModelId)
      ? boundedCurrentModelId
      : null,
    configOptions: descriptors,
    modelOptionIds: descriptors
      .filter((descriptor) => modelOptionIds.has(descriptor.id))
      .map((descriptor) => descriptor.id),
    modelsFromModelSelect: modelOption !== undefined,
  };
}

function mergeOptions(
  shared: ReadonlyArray<ProviderOptionDescriptor>,
  own: ReadonlyArray<ProviderOptionDescriptor>,
): ReadonlyArray<ProviderOptionDescriptor> {
  const merged = new Map<string, ProviderOptionDescriptor>();
  for (const option of [...shared, ...own]) merged.set(option.id, option);
  return [...merged.values()];
}

/** Renders the persisted catalog as provider models, preserving user customizations. */
function devinModelsFromCatalog(
  state: DevinModelCatalogState,
  customModels: DevinSettings["customModels"],
): ReadonlyArray<ServerProviderModel> {
  const builtIn = state.models.map((model): ServerProviderModel => ({
    slug: model.id,
    name: model.name,
    isCustom: false,
    ...(model.id === state.currentModelId ? { isDefault: true } : {}),
    capabilities: createModelCapabilities({
      optionDescriptors: mergeOptions(state.sharedOptions, state.modelOptions[model.id] ?? []),
    }),
  }));
  return providerModelsFromSettings(
    builtIn,
    customModels,
    createModelCapabilities({ optionDescriptors: [] }),
  );
}

/** Replaces only the discovered part of a passive snapshot; custom models remain settings-owned. */
export function withDevinModelCatalog(
  provider: ServerProvider,
  state: DevinModelCatalogState,
  customModels: DevinSettings["customModels"],
): ServerProvider {
  if (state.models.length === 0) return provider;
  return { ...provider, models: devinModelsFromCatalog(state, customModels) };
}

const StoredState = Schema.Struct({
  models: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      name: Schema.String,
      description: Schema.NullOr(Schema.String),
    }),
  ),
  currentModelId: Schema.NullOr(Schema.String),
  sharedOptions: Schema.Array(ProviderOptionDescriptor),
  modelOptions: Schema.Record(Schema.String, Schema.Array(ProviderOptionDescriptor)),
  modelsFromModelSelect: Schema.Boolean,
});
const StoredFile = Schema.fromJsonString(
  Schema.Struct({ binding: Schema.String, state: StoredState }),
);
const decodeStoredFile = Schema.decodeUnknownEffect(StoredFile);
const digest = (value: string) => bytesToHex(sha256(new TextEncoder().encode(value)));

/**
 * The last catalog a live session or enrichment probe reported. It is instance-scoped and bound to
 * the configured launch binary so two Devin instances cannot share account-specific catalogs.
 */
export const makeDevinModelCatalogStore = Effect.fn("makeDevinModelCatalogStore")(
  function* (input: {
    readonly cacheDir: string;
    readonly instanceId: ProviderInstanceId;
    readonly settings: Pick<DevinSettings, "binaryPath">;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const filePath = path.join(
      input.cacheDir,
      `devin-model-catalog-${digest(input.instanceId).slice(0, 32)}.json`,
    );
    const binding = digest(`devin-model-catalog:${input.settings.binaryPath}`).slice(0, 32);
    const stored = yield* fs.readFileString(filePath).pipe(
      Effect.flatMap(decodeStoredFile),
      Effect.orElseSucceed(() => undefined),
    );
    const state = yield* Ref.make<DevinModelCatalogState>(
      stored?.binding === binding ? stored.state : emptyDevinModelCatalogState,
    );
    const lock = yield* Semaphore.make(1);
    const persist = (current: DevinModelCatalogState) =>
      writeFileStringAtomically({
        filePath,
        contents: JSON.stringify({ binding, state: current }),
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.tapError(() => Effect.logWarning("Could not save Devin's model catalog.")),
        Effect.ignore,
      );
    const update = (next: (current: DevinModelCatalogState) => DevinModelCatalogState) =>
      Ref.modify(state, (current) => {
        const updated = next(current);
        return [updated, updated] as const;
      }).pipe(Effect.tap(persist), lock.withPermits(1));

    return {
      get: Ref.get(state),
      filePath,
      learn: (configuration: DevinLiveConfiguration) =>
        update((current) => {
          const catalogChanged = configuration.models.length > 0;
          const models = catalogChanged ? configuration.models : current.models;
          const currentModelId =
            configuration.currentModelId ?? (catalogChanged ? null : current.currentModelId);
          const modelOptionIds = new Set(configuration.modelOptionIds);
          const sharedOptions = configuration.configOptions.filter(
            (option) => !modelOptionIds.has(option.id),
          );
          const ownOptions = configuration.configOptions.filter((option) =>
            modelOptionIds.has(option.id),
          );
          const modelOptions = { ...current.modelOptions };
          if (currentModelId !== null) {
            modelOptions[currentModelId] = ownOptions;
          }
          const next: DevinModelCatalogState = {
            models,
            currentModelId,
            sharedOptions,
            modelOptions,
            modelsFromModelSelect: catalogChanged
              ? configuration.modelsFromModelSelect
              : current.modelsFromModelSelect,
          };
          return Equal.equals(next, current) ? current : next;
        }),
      clear: update((current) =>
        Equal.equals(current, emptyDevinModelCatalogState) ? current : emptyDevinModelCatalogState,
      ),
    };
  },
);
