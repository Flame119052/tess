import {
  ProviderOptionDescriptor,
  type ModelCapabilities,
  type ProviderInstanceId,
  type ServerProviderModel,
} from "@t3tools/contracts";
import { createModelCapabilities } from "@t3tools/shared/model";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import type * as EffectAcpSchema from "effect-acp/compat";

import type { ZCodeSettings } from "../settings.ts";
import { ZCODE_START_PLAN_PROVIDER } from "./acpSupport.ts";
import {
  acpProviderOptionDescriptors,
  flattenSelectChoices,
  isAcpThoughtLevelOption,
} from "@t3tools/provider-acp/server/sessionConfig";
import {
  findModelConfigOption,
  type AcpSessionModeState,
} from "@t3tools/provider-acp/server/runtimeModel";
import {
  buildSelectOptionDescriptor,
  providerModelsFromSettings,
} from "@t3tools/provider-core/server/snapshotProbe";

const ACCOUNT_START_PLAN_PROVIDER = "account:zai-start-plan";
const MAX_MODELS = 256;
const MAX_ID_LENGTH = 128;
const MAX_NAME_LENGTH = 160;
const MAX_DESCRIPTION_LENGTH = 1_024;

const EMPTY_CAPABILITIES: ModelCapabilities = createModelCapabilities({ optionDescriptors: [] });
const START = `${ZCODE_START_PLAN_PROVIDER}\\`;

export interface ZCodeDiscoveredModel {
  readonly slug: string;
  readonly name: string;
  readonly description?: string | undefined;
  readonly optionDescriptors: ReadonlyArray<ProviderOptionDescriptor>;
}

export interface ZCodeLiveConfiguration {
  readonly models: ReadonlyArray<Pick<ZCodeDiscoveredModel, "slug" | "name" | "description">>;
  readonly currentModelId: string | null;
  readonly optionDescriptors: ReadonlyArray<ProviderOptionDescriptor>;
  readonly modelOptionIds: ReadonlyArray<string>;
  readonly modelsFromModelSelect: boolean;
}

export interface ZCodeLearnedModelCatalog {
  readonly catalog: ReadonlyArray<string>;
  readonly models: ReadonlyMap<string, ZCodeDiscoveredModel>;
  readonly sharedOptionDescriptors: ReadonlyArray<ProviderOptionDescriptor>;
}

/** ZCode's ACP bridge can spell the Start Plan provider in either config or registry dialect. */
export function canonicalizeZCodeStartPlanModelValue(
  value: string,
): { readonly slug: string; readonly modelId: string } | undefined {
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_ID_LENGTH * 2) return undefined;
  const separator = trimmed.indexOf("\\");
  const advertisedProvider =
    separator >= 0 ? trimmed.slice(0, separator) : ZCODE_START_PLAN_PROVIDER;
  const provider =
    advertisedProvider === ACCOUNT_START_PLAN_PROVIDER
      ? ZCODE_START_PLAN_PROVIDER
      : advertisedProvider;
  const modelId = (separator >= 0 ? trimmed.slice(separator + 1) : trimmed).trim();
  if (provider !== ZCODE_START_PLAN_PROVIDER || modelId.length === 0) return undefined;
  return { slug: `${START}${modelId}`, modelId };
}

const boundedText = (value: string, maximumLength: number): string =>
  value.trim().slice(0, maximumLength);

const boundedDescription = (value: string | null | undefined): string | undefined => {
  const bounded = boundedText(value ?? "", MAX_DESCRIPTION_LENGTH);
  return bounded.length > 0 ? bounded : undefined;
};

/** Normalize the model catalog and per-session options ZCode advertises over ACP. */
export function normalizeZCodeLiveConfiguration(
  configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>,
  modeState: AcpSessionModeState | undefined,
  modelState?: EffectAcpSchema.SessionModelState | null,
  options?: { readonly includeCatalog?: boolean },
): ZCodeLiveConfiguration {
  const modelOption = findModelConfigOption(configOptions);
  const rawCurrentModelId =
    modelOption?.type === "select" ? modelOption.currentValue : modelState?.currentModelId;
  const candidates =
    modelOption === undefined
      ? (modelState?.availableModels ?? []).map((model) => ({
          value: model.modelId,
          name: model.name,
          description: model.description ?? null,
        }))
      : flattenSelectChoices(modelOption.options).map((model) => ({
          value: model.value,
          name: model.name,
          description: model.description ?? null,
        }));

  const seen = new Set<string>();
  const models: ZCodeLiveConfiguration["models"][number][] = [];
  for (const candidate of candidates) {
    if (models.length === MAX_MODELS) break;
    const canonical = canonicalizeZCodeStartPlanModelValue(candidate.value);
    if (canonical === undefined || seen.has(canonical.slug)) continue;
    seen.add(canonical.slug);
    models.push({
      slug: canonical.slug,
      name: boundedText(candidate.name, MAX_NAME_LENGTH) || canonical.modelId,
      ...(boundedDescription(candidate.description)
        ? { description: boundedDescription(candidate.description) }
        : {}),
    });
  }

  const current = rawCurrentModelId
    ? canonicalizeZCodeStartPlanModelValue(rawCurrentModelId)
    : undefined;
  const optionDescriptors = acpProviderOptionDescriptors({ configOptions, modeState });
  const modelOptionIds = new Set(
    configOptions
      .filter((option) => isAcpThoughtLevelOption(option) || option.category === "model_config")
      .map((option) => option.id),
  );
  const includeCatalog = options?.includeCatalog !== false;
  return {
    models: includeCatalog ? models : [],
    currentModelId:
      current !== undefined && models.some((model) => model.slug === current.slug)
        ? current.slug
        : null,
    optionDescriptors,
    modelOptionIds: optionDescriptors
      .filter((descriptor) => modelOptionIds.has(descriptor.id))
      .map((descriptor) => descriptor.id),
    modelsFromModelSelect: includeCatalog && modelOption !== undefined,
  };
}

export function zcodeLiveCatalogKey(
  configuration: Pick<ZCodeLiveConfiguration, "models" | "modelsFromModelSelect">,
): string {
  if (configuration.models.length === 0) return "";
  return `${configuration.modelsFromModelSelect ? "select" : "list"}:${configuration.models
    .map((model) => `${model.slug}\0${model.name}`)
    .join("\u001f")}`;
}

function zcodeSelectDescriptor(input: {
  readonly id: string;
  readonly label: string;
  readonly role: "reasoning" | "mode";
  readonly options: ReadonlyArray<{
    readonly value: string;
    readonly label: string;
    readonly isDefault?: boolean;
  }>;
}): ProviderOptionDescriptor {
  return {
    ...buildSelectOptionDescriptor(input),
    role: input.role,
  };
}

/** Static Start Plan fallback, used until zcode-acp-server advertises its own catalog. */
function zcodeModelCapabilities(modelId: string): ModelCapabilities {
  const normalized = modelId.toLowerCase();
  const levels = normalized.includes("turbo")
    ? [{ value: "enabled", isDefault: true }, { value: "off" }]
    : normalized.startsWith("glm-5.3")
      ? [{ value: "low" }, { value: "high" }, { value: "max", isDefault: true }]
      : [
          { value: "low" },
          { value: "medium", isDefault: true },
          { value: "high" },
          { value: "xhigh" },
          { value: "max" },
        ];
  return createModelCapabilities({
    optionDescriptors: [
      zcodeSelectDescriptor({
        id: "thought",
        label: "Thinking",
        role: "reasoning",
        options: levels.map((level) => ({
          value: level.value,
          label:
            level.value === "off" ? "Off" : level.value[0]!.toUpperCase() + level.value.slice(1),
          ...(level.isDefault === true ? { isDefault: true } : {}),
        })),
      }),
      zcodeSelectDescriptor({
        id: "mode",
        label: "Mode",
        role: "mode",
        options: [
          { value: "plan", label: "Plan" },
          { value: "build", label: "Build" },
          { value: "edit", label: "Edit", isDefault: true },
          { value: "guarded", label: "Guarded" },
          { value: "yolo", label: "Yolo" },
        ],
      }),
    ],
  });
}

const ZCODE_START_PLAN_MODELS: ReadonlyArray<ServerProviderModel> = [
  "GLM-5.4",
  "GLM-5.3-Flash",
  "GLM-5.3",
  "GLM-5.2",
  "GLM-5-Turbo",
].map((model) => ({
  slug: `${START}${model}`,
  name: model,
  aliases: [model],
  isCustom: false,
  capabilities: zcodeModelCapabilities(model),
}));

function mergeOptionDescriptors(
  fallback: ReadonlyArray<ProviderOptionDescriptor>,
  learned: ReadonlyArray<ProviderOptionDescriptor>,
): ReadonlyArray<ProviderOptionDescriptor> {
  if (learned.length === 0) return fallback;
  const learnedById = new Map(learned.map((descriptor) => [descriptor.id, descriptor] as const));
  const merged = fallback.map((descriptor) => learnedById.get(descriptor.id) ?? descriptor);
  const fallbackIds = new Set(fallback.map((descriptor) => descriptor.id));
  return [...merged, ...learned.filter((descriptor) => !fallbackIds.has(descriptor.id))];
}

/** Merge the static floor with learned Start Plan catalog entries and per-model options. */
export function zcodeProviderModels(
  customModels: ZCodeSettings["customModels"],
  learned?: ZCodeLearnedModelCatalog,
): ReadonlyArray<ServerProviderModel> {
  const staticBySlug = new Map(
    ZCODE_START_PLAN_MODELS.map((model) => [model.slug, model] as const),
  );
  const learnedCatalog = learned?.catalog ?? [];
  const orderedSlugs = [
    ...learnedCatalog,
    ...ZCODE_START_PLAN_MODELS.map((model) => model.slug).filter(
      (slug) => !learnedCatalog.includes(slug),
    ),
  ];
  const seen = new Set<string>();
  const builtIn: ServerProviderModel[] = [];
  for (const slug of orderedSlugs) {
    if (seen.has(slug)) continue;
    seen.add(slug);
    const fallback = staticBySlug.get(slug);
    const learnedModel = learned?.models.get(slug);
    if (fallback === undefined && learnedModel === undefined) continue;
    const modelId = canonicalizeZCodeStartPlanModelValue(slug)?.modelId ?? slug;
    const fallbackDescriptors =
      fallback?.capabilities?.optionDescriptors ??
      zcodeModelCapabilities(modelId).optionDescriptors ??
      [];
    const sharedDescriptors = learned?.sharedOptionDescriptors ?? [];
    const learnedDescriptors = learnedModel?.optionDescriptors ?? [];
    builtIn.push({
      slug,
      name: learnedModel?.name ?? fallback?.name ?? modelId,
      aliases: fallback?.aliases ?? [modelId],
      isCustom: false,
      capabilities: createModelCapabilities({
        optionDescriptors: mergeOptionDescriptors(
          mergeOptionDescriptors(fallbackDescriptors, sharedDescriptors),
          learnedDescriptors,
        ),
      }),
    });
  }
  return providerModelsFromSettings(builtIn, customModels, EMPTY_CAPABILITIES);
}

export function withZCodeLearnedModels<
  Provider extends { readonly models: ReadonlyArray<ServerProviderModel> },
>(
  provider: Provider,
  learned: ZCodeLearnedModelCatalog,
  customModels: ZCodeSettings["customModels"],
): Provider & { readonly models: ReadonlyArray<ServerProviderModel> } {
  return { ...provider, models: zcodeProviderModels(customModels, learned) };
}

/** The model-specific options a session reported for its current model. */
export function zcodeCurrentModelOptions(
  configuration: ZCodeLiveConfiguration,
):
  | { readonly modelId: string; readonly options: ReadonlyArray<ProviderOptionDescriptor> }
  | undefined {
  if (configuration.currentModelId === null) return undefined;
  const ids = new Set(configuration.modelOptionIds);
  return {
    modelId: configuration.currentModelId,
    options: configuration.optionDescriptors.filter((option) => ids.has(option.id)),
  };
}

/** Options such as ZCode's mode select that describe the session rather than one model. */
export function zcodeSharedOptions(
  configuration: ZCodeLiveConfiguration,
): ReadonlyArray<ProviderOptionDescriptor> {
  const modelIds = new Set(configuration.modelOptionIds);
  return configuration.optionDescriptors.filter((option) => !modelIds.has(option.id));
}

const StoredModel = Schema.Struct({
  slug: Schema.String,
  name: Schema.String,
  description: Schema.optional(Schema.String),
  optionDescriptors: Schema.Array(ProviderOptionDescriptor),
});
const StoredCatalog = Schema.Struct({
  binding: Schema.String,
  version: Schema.NullOr(Schema.String),
  catalog: Schema.Array(Schema.String),
  models: Schema.Record(Schema.String, StoredModel),
  sharedOptionDescriptors: Schema.Array(ProviderOptionDescriptor),
});
const decodeStored = Schema.decodeUnknownEffect(Schema.fromJsonString(StoredCatalog));
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const hash = Effect.fn("ZCodeLearnedModels.hash")(function* (value: unknown) {
  const crypto = yield* Digest.Digest;
  const json = yield* encodeJson(value).pipe(Effect.orDie);
  const digest = yield* crypto
    .digest(Digest.sha256, new TextEncoder().encode(json))
    .pipe(Effect.orDie);
  return Hex.encode(digest);
});

interface LearnedState {
  readonly version: string | null;
  readonly catalog: ReadonlyArray<string>;
  readonly models: ReadonlyMap<string, ZCodeDiscoveredModel>;
  readonly sharedOptionDescriptors: ReadonlyArray<ProviderOptionDescriptor>;
  readonly saved:
    | {
        readonly version: string | null;
        readonly catalog: ReadonlyArray<string>;
        readonly models: ReadonlyMap<string, ZCodeDiscoveredModel>;
        readonly sharedOptionDescriptors: ReadonlyArray<ProviderOptionDescriptor>;
      }
    | undefined;
}

const toStoredModels = (models: ReadonlyMap<string, ZCodeDiscoveredModel>) =>
  Object.fromEntries(
    [...models].map(([slug, model]) => [
      slug,
      {
        slug: model.slug,
        name: model.name,
        ...(model.description === undefined ? {} : { description: model.description }),
        optionDescriptors: [...model.optionDescriptors],
      },
    ]),
  );

const fromStoredModels = (
  models: Readonly<Record<string, typeof StoredModel.Type>>,
): ReadonlyMap<string, ZCodeDiscoveredModel> =>
  new Map(
    Object.entries(models).map(([slug, model]) => [
      slug,
      {
        slug: model.slug,
        name: model.name,
        ...(model.description === undefined ? {} : { description: model.description }),
        optionDescriptors: model.optionDescriptors,
      },
    ]),
  );

/** Live Start Plan catalog/options, persisted per provider instance and trusted per binary version. */
export const makeZCodeLearnedModelStore = Effect.fn("makeZCodeLearnedModelStore")(
  function* (input: {
    readonly cacheDir: string;
    readonly instanceId: ProviderInstanceId;
    readonly settings: Pick<ZCodeSettings, "binaryPath">;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const filePath = path.join(
      input.cacheDir,
      `zcode-models-${yield* hash(input.instanceId)}.json`,
    );
    const binding = yield* hash({
      driver: "zcode",
      provider: ZCODE_START_PLAN_PROVIDER,
      binaryPath: input.settings.binaryPath,
    });
    const saved = yield* fs.readFileString(filePath).pipe(
      Effect.flatMap(decodeStored),
      Effect.orElseSucceed(() => undefined),
    );
    const state = yield* Ref.make<LearnedState>({
      version: null,
      catalog: [],
      models: new Map(),
      sharedOptionDescriptors: [],
      saved:
        saved?.binding === binding
          ? {
              version: saved.version,
              catalog: saved.catalog,
              models: fromStoredModels(saved.models),
              sharedOptionDescriptors: saved.sharedOptionDescriptors,
            }
          : undefined,
    });
    const lock = yield* Semaphore.make(1);
    const persist = (current: LearnedState) =>
      writeFileStringAtomically({
        filePath,
        contents: JSON.stringify({
          binding,
          version: current.version,
          catalog: current.catalog,
          models: toStoredModels(current.models),
          sharedOptionDescriptors: [...current.sharedOptionDescriptors],
        }),
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.tapError(() => Effect.logWarning("Could not save ZCode model catalog.")),
        Effect.ignore,
      );
    const update = (next: (current: LearnedState) => LearnedState) =>
      lock.withPermit(
        Ref.modify(state, (current) => {
          const updated = next(current);
          return [updated === current ? undefined : updated, updated] as const;
        }).pipe(
          Effect.flatMap((updated) => (updated === undefined ? Effect.void : persist(updated))),
        ),
      );

    return {
      get: Ref.get(state).pipe(
        Effect.map((current): ZCodeLearnedModelCatalog => ({
          catalog: current.catalog,
          models: current.models,
          sharedOptionDescriptors: current.sharedOptionDescriptors,
        })),
      ),
      setVersion: (version: string | null) =>
        update((current) => {
          if (version === null || version === current.version) return current;
          const learnedThisRun =
            current.version === null
              ? {
                  catalog: current.catalog,
                  models: current.models,
                  sharedOptionDescriptors: current.sharedOptionDescriptors,
                }
              : {
                  catalog: [],
                  models: new Map<string, ZCodeDiscoveredModel>(),
                  sharedOptionDescriptors: [],
                };
          const stored =
            current.saved?.version === version
              ? {
                  catalog: current.saved.catalog,
                  models: current.saved.models,
                  sharedOptionDescriptors: current.saved.sharedOptionDescriptors,
                }
              : {
                  catalog: [],
                  models: new Map<string, ZCodeDiscoveredModel>(),
                  sharedOptionDescriptors: [],
                };
          const mergedModels = new Map([...stored.models, ...learnedThisRun.models]);
          const catalog = [
            ...learnedThisRun.catalog,
            ...stored.catalog.filter((slug) => !learnedThisRun.catalog.includes(slug)),
          ];
          return {
            version,
            catalog,
            models: mergedModels,
            sharedOptionDescriptors:
              learnedThisRun.sharedOptionDescriptors.length > 0
                ? learnedThisRun.sharedOptionDescriptors
                : stored.sharedOptionDescriptors,
            saved: undefined,
          };
        }),
      learnCatalog: (models: ZCodeLiveConfiguration["models"]) =>
        update((current) => {
          if (models.length === 0) return current;
          const nextModels = new Map(current.models);
          let changed = !Equal.equals(
            current.catalog,
            models.map((model) => model.slug),
          );
          for (const model of models) {
            const existing = nextModels.get(model.slug);
            const next = {
              slug: model.slug,
              name: model.name,
              ...(model.description === undefined ? {} : { description: model.description }),
              optionDescriptors: existing?.optionDescriptors ?? [],
            };
            if (
              existing === undefined ||
              existing.name !== next.name ||
              existing.description !== next.description
            ) {
              changed = true;
              nextModels.set(model.slug, next);
            }
          }
          if (!changed) return current;
          return {
            ...current,
            catalog: models.map((model) => model.slug),
            models: nextModels,
          };
        }),
      learnOptions: (
        modelId: string,
        options: ReadonlyArray<ProviderOptionDescriptor>,
        source: "live" | "discovered",
      ) =>
        update((current) => {
          const existing = current.models.get(modelId);
          if (
            existing !== undefined &&
            (source === "discovered" || Equal.equals(existing.optionDescriptors, options))
          ) {
            return current;
          }
          const modelName = canonicalizeZCodeStartPlanModelValue(modelId)?.modelId ?? modelId;
          const models = new Map(current.models);
          models.set(modelId, {
            slug: modelId,
            name: existing?.name ?? modelName,
            ...(existing?.description === undefined ? {} : { description: existing.description }),
            optionDescriptors: [...options],
          });
          return { ...current, models };
        }),
      learnSharedOptions: (
        options: ReadonlyArray<ProviderOptionDescriptor>,
        source: "live" | "discovered",
      ) =>
        update((current) => {
          if (
            options.length === 0 ||
            (source === "discovered" && current.sharedOptionDescriptors.length > 0) ||
            Equal.equals(current.sharedOptionDescriptors, options)
          ) {
            return current;
          }
          return { ...current, sharedOptionDescriptors: [...options] };
        }),
      clear: update((current) => ({
        ...current,
        catalog: [],
        models: new Map(),
        sharedOptionDescriptors: [],
        saved: undefined,
      })),
    };
  },
);
