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
}

export interface DevinModelCatalogState {
  readonly models: ReadonlyArray<DevinDiscoveredModel>;
  readonly currentModelId: string | null;
  readonly sharedOptions: ReadonlyArray<ProviderOptionDescriptor>;
  readonly modelOptions: Readonly<Record<string, ReadonlyArray<ProviderOptionDescriptor>>>;
  readonly nativeOptions?: Readonly<Record<string, ReadonlyArray<ProviderOptionDescriptor>>>;
}

export const emptyDevinModelCatalogState: DevinModelCatalogState = {
  models: [],
  currentModelId: null,
  sharedOptions: [],
  modelOptions: {},
};

const MAX_MODELS = 2_048;
const MAX_ID_LENGTH = 128;
const MAX_NAME_LENGTH = 160;
const MAX_DESCRIPTION_LENGTH = 1_024;
const THOUGHT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
const SPEEDS = ["standard", "ultrafast"] as const;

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
  const models = normalizeModels(candidates);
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
  };
}

function normalizeModels(candidates: ReadonlyArray<DevinDiscoveredModel>) {
  const models = new Map<string, DevinDiscoveredModel>();
  for (const candidate of candidates) {
    if (models.size >= MAX_MODELS) break;
    const id = boundedOpaqueValue(candidate.id, MAX_ID_LENGTH);
    if (id === undefined || models.has(id)) continue;
    models.set(id, {
      id,
      name: boundedText(candidate.name, MAX_NAME_LENGTH) || id,
      description: boundedText(candidate.description, MAX_DESCRIPTION_LENGTH) || null,
    });
  }
  return [...models.values()];
}

const NativeModels = Schema.fromJsonString(
  Schema.Struct({
    families: Schema.Array(
      Schema.Struct({
        family_uid: Schema.String,
        variants: Schema.Array(
          Schema.Struct({
            model_uid: Schema.String,
            label: Schema.String,
            description: Schema.optionalKey(Schema.NullOr(Schema.String)),
          }),
        ),
      }),
    ),
  }),
);

export const decodeDevinNativeCatalog = Schema.decodeUnknownEffect(NativeModels);
type DevinNativeCatalog = typeof NativeModels.Type;

// The native list encodes SWE-2.1's Thinking and Speed choices as variant IDs.
function sweOptions(family: DevinNativeCatalog["families"][number]) {
  const variants = family.variants.flatMap(({ model_uid }) => {
    const match = /^swe-2-1(?:-(low|medium|high|xhigh|max))?(-lightning)?$/.exec(model_uid);
    return match
      ? [
          {
            id: model_uid,
            thought: match[1] ?? "medium",
            speed: match[2] ? "ultrafast" : "standard",
          },
        ]
      : [];
  });
  const choice = (id: string) => ({
    id,
    label: id === "xhigh" ? "XHigh" : id.slice(0, 1).toUpperCase() + id.slice(1),
  });
  return variants.map(({ id, thought, speed }) => {
    const thoughts = new Set(
      variants.filter((variant) => variant.speed === speed).map((v) => v.thought),
    );
    const speeds = new Set(
      variants.filter((variant) => variant.thought === thought).map((v) => v.speed),
    );
    const options: ProviderOptionDescriptor[] = [];
    if (thoughts.size > 1) {
      options.push({
        id: "thought_level",
        label: "Thinking",
        type: "select",
        role: "reasoning",
        currentValue: thought,
        options: THOUGHT_LEVELS.filter((level) => thoughts.has(level)).map(choice),
      });
    }
    if (speeds.size > 1) {
      options.push({
        id: "speed",
        label: "Speed",
        type: "select",
        currentValue: speed,
        options: SPEEDS.filter((value) => speeds.has(value)).map(choice),
      });
    }
    return [id, options] as const;
  });
}

function mergeOptions(
  ...groups: ReadonlyArray<ReadonlyArray<ProviderOptionDescriptor> | undefined>
): ReadonlyArray<ProviderOptionDescriptor> {
  const merged = new Map<string, ProviderOptionDescriptor>();
  for (const group of groups) {
    if (!Array.isArray(group)) continue;
    for (const option of group) merged.set(option.id, option);
  }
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
      optionDescriptors: mergeOptions(
        state.sharedOptions,
        state.nativeOptions?.[model.id],
        state.modelOptions[model.id],
      ),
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
  nativeOptions: Schema.optionalKey(
    Schema.Record(Schema.String, Schema.Array(ProviderOptionDescriptor)),
  ),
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
        return Equal.equals(updated, current) ? [undefined, current] : [updated, updated];
      }).pipe(
        Effect.flatMap((updated) => (updated === undefined ? Effect.void : persist(updated))),
        Effect.uninterruptible,
        lock.withPermits(1),
      );

    return {
      get: Ref.get(state),
      filePath,
      refreshNative: (catalog: DevinNativeCatalog) =>
        update((current) => {
          const models = normalizeModels(
            catalog.families.flatMap((family) =>
              family.variants.map((variant) => ({
                id: variant.model_uid,
                name: variant.label,
                description: variant.description ?? null,
              })),
            ),
          );
          if (models.length === 0) return current;
          return {
            ...current,
            models,
            nativeOptions: Object.fromEntries(
              catalog.families
                .filter((family) => family.family_uid === "swe-2-1")
                .flatMap(sweOptions),
            ),
          };
        }),
      learn: (configuration: DevinLiveConfiguration) =>
        update((current) => {
          // ACP can advertise a quota-filtered subset of the CLI catalog.
          const seen = new Set(current.models.map((model) => model.id));
          const additions = configuration.models.filter((model) => !seen.has(model.id));
          const currentModelId = configuration.currentModelId ?? current.currentModelId;
          const modelOptionIds = new Set(configuration.modelOptionIds);
          const sharedOptions = configuration.configOptions.filter(
            (option) => !modelOptionIds.has(option.id),
          );
          const ownOptions = configuration.configOptions.filter((option) =>
            modelOptionIds.has(option.id),
          );
          const modelOptions =
            configuration.currentModelId !== null && ownOptions.length > 0
              ? { ...current.modelOptions, [configuration.currentModelId]: ownOptions }
              : current.modelOptions;
          return {
            ...current,
            models: additions.length > 0 ? [...current.models, ...additions] : current.models,
            currentModelId,
            sharedOptions: sharedOptions.length > 0 ? sharedOptions : current.sharedOptions,
            modelOptions,
          };
        }),
    };
  },
);
