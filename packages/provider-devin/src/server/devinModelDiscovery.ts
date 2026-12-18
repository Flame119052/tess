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
  readonly selectableModelIds?: ReadonlyArray<string>;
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
const SPEEDS = ["standard", "ultrafast", "lightning"] as const;

// Devin's SWE transport IDs encode only their default effort; effort remains configurable.
const SWE_TRANSPORT_MODEL_NAMES: Readonly<Record<string, string>> = {
  "swe-2-1-medium": "SWE-2.1",
  "swe-2-1-priority": "SWE-2.1 Priority",
  "swe-2-high": "SWE-2",
  "swe-2-medium-priority": "SWE-2 Priority",
  "swe-2-flash-medium": "SWE-2 Flash",
  "swe-2-flash-medium-priority": "SWE-2 Flash Priority",
};

function devinModelDisplayNames(models: ReadonlyArray<DevinDiscoveredModel>) {
  const proposed = models.map((model) => SWE_TRANSPORT_MODEL_NAMES[model.id] ?? model.name);
  const counts = new Map<string, number>();
  for (const name of proposed) {
    const key = name.toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return models.map((model, index) => {
    const name = proposed[index] ?? model.name;
    return name !== model.name && (counts.get(name.toLowerCase()) ?? 0) > 1 ? model.name : name;
  });
}

function orderDevinOptions(option: ProviderOptionDescriptor): ProviderOptionDescriptor {
  if (option.type !== "select") return option;
  const order: ReadonlyArray<string> | undefined =
    option.id === "thought_level" ? THOUGHT_LEVELS : option.id === "speed" ? SPEEDS : undefined;
  if (order === undefined) return option;
  const rank = (id: string) => {
    const index = order.indexOf(id);
    return index === -1 ? order.length : index;
  };
  return { ...option, options: option.options.toSorted((a, b) => rank(a.id) - rank(b.id)) };
}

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
  const configCandidates =
    modelOption === undefined
      ? []
      : flattenSelectChoices(modelOption.options).map((model) => ({
          id: model.value,
          name: model.name,
          description: model.description ?? null,
        }));
  const sessionCandidates = (modelState?.availableModels ?? []).map((model) => ({
    id: model.modelId,
    name: model.name,
    description: model.description ?? null,
  }));
  // Both reports come from the same session. A shorter list can be a fallback.
  // On ties keep distinct advertised IDs, preferring the latest option labels.
  const candidates =
    sessionCandidates.length === configCandidates.length
      ? [...configCandidates, ...sessionCandidates]
      : sessionCandidates.length > configCandidates.length
        ? sessionCandidates
        : configCandidates;
  const configCurrentModelId =
    modelOption?.type === "select" ? modelOption.currentValue : undefined;
  const currentModelId = configCurrentModelId ?? modelState?.currentModelId;
  const boundedCurrentModelId =
    currentModelId === undefined
      ? null
      : (boundedOpaqueValue(currentModelId, MAX_ID_LENGTH) ?? null);
  const models = normalizeModels(candidates);
  const descriptors = acpProviderOptionDescriptors({ configOptions, modeState }).map(
    orderDevinOptions,
  );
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
export type DevinNativeCatalog = typeof NativeModels.Type;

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
  const selectable = new Set(state.selectableModelIds);
  const selectableModels = state.models.filter((model) => selectable.has(model.id));
  const displayNames = devinModelDisplayNames(selectableModels);
  const builtIn = selectableModels.map((model, index): ServerProviderModel => ({
    slug: model.id,
    name: displayNames[index] ?? model.name,
    isCustom: false,
    ...(model.id === state.currentModelId ? { isDefault: true } : {}),
    capabilities: createModelCapabilities({
      optionDescriptors: mergeOptions(state.sharedOptions, state.modelOptions[model.id]),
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
  if (!state.selectableModelIds?.length) return provider;
  return { ...provider, models: devinModelsFromCatalog(state, customModels) };
}

/** Account-specific models are only visible once auth proves which account is active. */
export function withDevinModelCatalogForSnapshot(
  provider: ServerProvider,
  state: DevinModelCatalogState,
  customModels: DevinSettings["customModels"],
): ServerProvider {
  return provider.enabled && provider.auth.status === "authenticated"
    ? withDevinModelCatalog(provider, state, customModels)
    : provider;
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
  selectableModelIds: Schema.optionalKey(Schema.Array(Schema.String)),
});
const StoredFile = Schema.fromJsonString(
  Schema.Struct({ binding: Schema.String, state: StoredState }),
);
const decodeStoredFile = Schema.decodeUnknownEffect(StoredFile);
const digest = (value: string) => bytesToHex(sha256(new TextEncoder().encode(value)));
const MAX_TRACKED_CATALOG_SESSIONS = 64;

/**
 * The last catalog a live session or enrichment probe reported. It is instance-scoped and bound to
 * the configured launch binary so two Devin instances cannot share account-specific catalogs.
 */
export const makeDevinModelCatalogStore = Effect.fn("makeDevinModelCatalogStore")(
  function* (input: {
    readonly cacheDir: string;
    readonly instanceId: ProviderInstanceId;
    readonly settings: Pick<DevinSettings, "binaryPath">;
    /** Private account fingerprint; binds the persisted catalog to the account that produced it. */
    readonly credentialIdentity?: string | null;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const filePath = path.join(
      input.cacheDir,
      `devin-model-catalog-${digest(input.instanceId).slice(0, 32)}.json`,
    );
    const bindCredential = input.credentialIdentity !== undefined;
    const bindingFor = (credentialIdentity: string | null | undefined) =>
      digest(
        `devin-model-catalog:${input.settings.binaryPath}${
          bindCredential ? `\0${credentialIdentity ?? ""}` : ""
        }`,
      ).slice(0, 32);
    let binding = bindingFor(input.credentialIdentity);
    let currentCredentialIdentity = input.credentialIdentity;
    const stored = yield* fs.readFileString(filePath).pipe(
      Effect.flatMap(decodeStoredFile),
      Effect.orElseSucceed(() => undefined),
    );
    let persistedCatalog:
      | { readonly binding: string; readonly state: DevinModelCatalogState }
      | undefined =
      stored === undefined ? undefined : { binding: stored.binding, state: stored.state };
    const state = yield* Ref.make<DevinModelCatalogState>(
      stored?.binding === binding ? stored.state : emptyDevinModelCatalogState,
    );
    const lock = yield* Semaphore.make(1);
    const sessionCredentials = new Map<string, string | null>();
    let nextCatalogSession = 0;
    let catalogSession = 0;
    const persist = (current: DevinModelCatalogState) => {
      const currentBinding = binding;
      return writeFileStringAtomically({
        filePath,
        contents: JSON.stringify({ binding: currentBinding, state: current }),
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.tap(() =>
          Effect.sync(() => {
            persistedCatalog = { binding: currentBinding, state: current };
          }),
        ),
        Effect.tapError(() => Effect.logWarning("Could not save Devin's model catalog.")),
        Effect.ignore,
      );
    };
    const update = (
      next: (current: DevinModelCatalogState) => DevinModelCatalogState,
      credentialIdentity: string | null | undefined,
    ) =>
      lock.withPermits(1)(
        Effect.gen(function* () {
          // A probe or live session from the previous account must not write into the new
          // account's catalog, and unknown sessions never write into a bound catalog.
          if (
            bindCredential &&
            (credentialIdentity === undefined || credentialIdentity !== currentCredentialIdentity)
          ) {
            return;
          }
          const updated = yield* Ref.modify(state, (current) => {
            const nextState = next(current);
            return Equal.equals(nextState, current)
              ? ([undefined, current] as const)
              : ([nextState, nextState] as const);
          });
          if (updated !== undefined) yield* persist(updated);
        }).pipe(Effect.uninterruptible),
      );

    return {
      get: Ref.get(state),
      filePath,
      /**
       * Rebinds the catalog to a new private account fingerprint, dropping the previous
       * account's catalog. Returns true when the binding changed.
       */
      ensureCredential: (credentialIdentity: string | null) =>
        bindCredential
          ? lock.withPermits(1)(
              Effect.gen(function* () {
                if (credentialIdentity === currentCredentialIdentity) return false;
                currentCredentialIdentity = credentialIdentity;
                const nextBinding = bindingFor(credentialIdentity);
                if (nextBinding === binding) return false;
                binding = nextBinding;
                sessionCredentials.clear();
                if (persistedCatalog?.binding === nextBinding) {
                  yield* Ref.set(state, persistedCatalog.state);
                  return true;
                }
                yield* Ref.set(state, emptyDevinModelCatalogState);
                yield* persist(emptyDevinModelCatalogState);
                return true;
              }),
            )
          : Effect.succeed(false),
      clear: () =>
        lock.withPermits(1)(
          Effect.gen(function* () {
            sessionCredentials.clear();
            const current = yield* Ref.get(state);
            const persistedIsClear =
              persistedCatalog === undefined || persistedCatalog.binding === binding;
            if (Equal.equals(current, emptyDevinModelCatalogState) && persistedIsClear) return;
            yield* Ref.set(state, emptyDevinModelCatalogState);
            yield* persist(emptyDevinModelCatalogState);
          }),
        ),
      beginSession: () => {
        const session = String(++nextCatalogSession);
        if (bindCredential) {
          sessionCredentials.set(session, currentCredentialIdentity ?? null);
          while (sessionCredentials.size > MAX_TRACKED_CATALOG_SESSIONS) {
            const oldest = sessionCredentials.keys().next().value;
            if (oldest === undefined) break;
            sessionCredentials.delete(oldest);
          }
        }
        return session;
      },
      refreshNative: (catalog: DevinNativeCatalog, credentialIdentity?: string | null) =>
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
          const known = new Set(models.map((model) => model.id));
          const selectable = new Set(current.selectableModelIds);
          return {
            ...current,
            models: [
              ...models,
              ...current.models.filter((model) => selectable.has(model.id) && !known.has(model.id)),
            ],
          };
        }, credentialIdentity),
      learn: (
        configuration: DevinLiveConfiguration,
        session?: string,
        credentialIdentity?: string | null,
      ) => {
        // Without an explicit probe identity, trust only the live account that opened this session.
        const effectiveIdentity =
          credentialIdentity !== undefined
            ? credentialIdentity
            : session === undefined
              ? undefined
              : sessionCredentials.get(session);
        return update((current) => {
          if (configuration.models.length === 0 && configuration.configOptions.length === 0) {
            return current;
          }
          // CLI inventory can include models the ACP account cannot select.
          const hasAdvertisedModels = configuration.models.length > 0;
          const sessionNumber = session === undefined ? undefined : Number(session);
          if (sessionNumber !== undefined && sessionNumber < catalogSession) return current;
          const newSession =
            hasAdvertisedModels && sessionNumber !== undefined && sessionNumber !== catalogSession;
          if (hasAdvertisedModels && sessionNumber !== undefined) catalogSession = sessionNumber;
          const advertisedIds = configuration.models.map((model) => model.id);
          const confirmedIds = current.selectableModelIds ?? [];
          const confirmedSet = new Set(confirmedIds);
          // A pooled session may advertise a subset plus newly available models.
          // An unchanged list can still bring fresh Thinking and Speed settings.
          const partial =
            !newSession &&
            advertisedIds.length <= confirmedIds.length &&
            advertisedIds.some((id) => confirmedSet.has(id)) &&
            (advertisedIds.length < confirmedIds.length ||
              advertisedIds.some((id) => !confirmedSet.has(id)));
          const selectableModelIds = partial
            ? [...new Set([...confirmedIds, ...advertisedIds])].slice(-MAX_MODELS)
            : advertisedIds;
          const seen = new Set(current.models.map((model) => model.id));
          const additions = configuration.models.filter((model) => !seen.has(model.id));
          const currentModelId = newSession
            ? configuration.currentModelId
            : partial && current.currentModelId !== null
              ? current.currentModelId
              : (configuration.currentModelId ?? current.currentModelId);
          const modelOptionIds = new Set(configuration.modelOptionIds);
          const sharedOptions = configuration.configOptions.filter(
            (option) => !modelOptionIds.has(option.id),
          );
          const ownOptions = configuration.configOptions.filter((option) =>
            modelOptionIds.has(option.id),
          );
          const priorModelOptions = newSession ? {} : current.modelOptions;
          const modelOptions =
            configuration.currentModelId !== null && ownOptions.length > 0
              ? {
                  ...priorModelOptions,
                  [configuration.currentModelId]: mergeOptions(
                    priorModelOptions[configuration.currentModelId],
                    ownOptions,
                  ),
                }
              : priorModelOptions;
          return {
            ...current,
            models: additions.length > 0 ? [...current.models, ...additions] : current.models,
            currentModelId,
            ...(hasAdvertisedModels ? { selectableModelIds } : {}),
            sharedOptions:
              !partial && (hasAdvertisedModels || sharedOptions.length > 0)
                ? sharedOptions
                : current.sharedOptions,
            modelOptions,
          };
        }, effectiveIdentity);
      },
    };
  },
);
