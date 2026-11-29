import {
  ProviderOptionDescriptor,
  type ProviderInstanceId,
  type ServerProviderModel,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { createModelCapabilities } from "@t3tools/shared/model";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import type { MistralSettings } from "../settings.ts";

export type MistralLearnedModelOptions = ReadonlyMap<
  string,
  ReadonlyArray<ProviderOptionDescriptor>
>;

export interface MistralLearnedOptions {
  readonly sharedOptions: ReadonlyArray<ProviderOptionDescriptor>;
  readonly models: MistralLearnedModelOptions;
}

const decodeStored = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      binding: Schema.String,
      version: Schema.NullOr(Schema.String),
      sharedOptions: Schema.Array(ProviderOptionDescriptor),
      models: Schema.Record(Schema.String, Schema.Array(ProviderOptionDescriptor)),
    }),
  ),
);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

interface LearnedState {
  readonly version: string | null;
  readonly sharedOptions: ReadonlyArray<ProviderOptionDescriptor>;
  readonly models: ReadonlyMap<string, ReadonlyArray<ProviderOptionDescriptor>>;
  readonly saved:
    | {
        readonly version: string | null;
        readonly sharedOptions: ReadonlyArray<ProviderOptionDescriptor>;
        readonly models: ReadonlyMap<string, ReadonlyArray<ProviderOptionDescriptor>>;
      }
    | undefined;
}

const mergeOptionDescriptors = (
  preferred: ReadonlyArray<ProviderOptionDescriptor>,
  fallback: ReadonlyArray<ProviderOptionDescriptor>,
) => {
  if (preferred.length === 0) return fallback;
  if (fallback.length === 0) return preferred;
  const ids = new Set(preferred.map((option) => option.id));
  return [...preferred, ...fallback.filter((option) => !ids.has(option.id))];
};

export const makeMistralLearnedModelOptionsStore = Effect.fn("makeMistralLearnedModelOptionsStore")(
  function* (input: {
    readonly cacheDir: string;
    readonly instanceId: ProviderInstanceId;
    readonly settings: Pick<MistralSettings, "binaryPath">;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const filePath = path.join(input.cacheDir, `mistral-model-options-${input.instanceId}.json`);
    const binding = yield* encodeJson({ binaryPath: input.settings.binaryPath }).pipe(Effect.orDie);
    const saved = yield* fs.readFileString(filePath).pipe(
      Effect.flatMap(decodeStored),
      Effect.orElseSucceed(() => undefined),
    );
    const state = yield* Ref.make<LearnedState>({
      version: null,
      sharedOptions: [],
      models: new Map(),
      saved:
        saved?.binding === binding
          ? {
              version: saved.version,
              sharedOptions: saved.sharedOptions,
              models: new Map(Object.entries(saved.models)),
            }
          : undefined,
    });
    const lock = yield* Semaphore.make(1);
    const persist = Effect.fn("MistralLearnedModelOptions.persist")(
      function* (current: LearnedState) {
        const contents = yield* encodeJson({
          binding,
          version: current.version,
          sharedOptions: current.sharedOptions,
          models: Object.fromEntries(current.models),
        }).pipe(Effect.orDie);
        return yield* writeFileStringAtomically({ filePath, contents });
      },
      (effect) =>
        effect.pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
          Effect.tapError(() => Effect.logWarning("Could not save Mistral model options.")),
          Effect.ignore,
        ),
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
        Effect.map((current) => ({
          sharedOptions: current.sharedOptions,
          models: current.models,
        })),
      ),
      setVersion: (version: string | null) =>
        update((current) => {
          if (version === null || version === current.version) return current;
          const learnedThisRun =
            current.version === null
              ? { sharedOptions: current.sharedOptions, models: current.models }
              : {
                  sharedOptions: [],
                  models: new Map<string, ReadonlyArray<ProviderOptionDescriptor>>(),
                };
          const stored =
            current.saved?.version === version
              ? current.saved
              : {
                  sharedOptions: [],
                  models: new Map<string, ReadonlyArray<ProviderOptionDescriptor>>(),
                };
          return {
            version,
            sharedOptions: mergeOptionDescriptors(
              learnedThisRun.sharedOptions,
              stored.sharedOptions,
            ),
            models: new Map([...stored.models, ...learnedThisRun.models]),
            saved: undefined,
          };
        }),
      learnShared: (options: ReadonlyArray<ProviderOptionDescriptor>) =>
        update((current) =>
          Equal.equals(current.sharedOptions, options)
            ? current
            : { ...current, sharedOptions: options },
        ),
      learn: (
        modelId: string,
        options: ReadonlyArray<ProviderOptionDescriptor>,
        source: "live" | "discovered",
      ) =>
        update((current) => {
          const existing = current.models.get(modelId);
          if (
            existing !== undefined &&
            (source === "discovered" || Equal.equals(existing, options))
          ) {
            return current;
          }
          return { ...current, models: new Map(current.models).set(modelId, options) };
        }),
      clear: update((current) => ({
        ...current,
        sharedOptions: [],
        models: new Map(),
        saved: undefined,
      })),
    };
  },
);

const isReasoningOption = (option: ProviderOptionDescriptor) =>
  option.type === "select" && option.role === "reasoning";

const uniqueOptionDescriptors = (options: ReadonlyArray<ProviderOptionDescriptor>) => {
  const seen = new Set<string>();
  return options.filter((option) => {
    if (seen.has(option.id)) return false;
    seen.add(option.id);
    return true;
  });
};

export function withMistralLearnedModelOptions(input: {
  readonly models: ReadonlyArray<ServerProviderModel>;
  readonly fallbackModels: ReadonlyArray<ServerProviderModel>;
  readonly sharedOptions: ReadonlyArray<ProviderOptionDescriptor>;
  readonly learned: MistralLearnedModelOptions;
  readonly liveModelSlugs?: ReadonlySet<string>;
}): ReadonlyArray<ServerProviderModel> {
  const fallbackBySlug = new Map(
    input.fallbackModels.filter((model) => !model.isCustom).map((model) => [model.slug, model]),
  );
  let changed = false;
  const models = input.models.map((model): ServerProviderModel => {
    if (model.isCustom) return model;
    const fallback = fallbackBySlug.get(model.slug);
    const withMetadata =
      model.aliases === undefined && fallback?.aliases !== undefined
        ? { ...model, aliases: fallback.aliases }
        : model;
    if (withMetadata !== model) changed = true;
    const currentOptions = withMetadata.capabilities?.optionDescriptors ?? [];
    const fallbackOptions = fallback?.capabilities?.optionDescriptors ?? [];
    const learnedOptions = [withMetadata.slug, ...(withMetadata.aliases ?? [])]
      .map((id) => input.learned.get(id))
      .find((options) => options !== undefined);
    const currentReasoning = input.liveModelSlugs?.has(withMetadata.slug)
      ? currentOptions.find(isReasoningOption)
      : undefined;
    const learnedReasoning = learnedOptions?.find(isReasoningOption);
    const fallbackReasoning = fallbackOptions.find(isReasoningOption);
    const reasoning =
      currentReasoning ?? (learnedOptions !== undefined ? learnedReasoning : fallbackReasoning);
    const nonReasoning = uniqueOptionDescriptors([
      ...currentOptions.filter((option) => !isReasoningOption(option)),
      ...(learnedOptions ?? []).filter((option) => !isReasoningOption(option)),
      ...fallbackOptions.filter((option) => !isReasoningOption(option)),
      ...input.sharedOptions,
    ]);
    const optionDescriptors = [...nonReasoning, ...(reasoning ? [reasoning] : [])];
    const capabilities =
      optionDescriptors.length === 0 ? null : createModelCapabilities({ optionDescriptors });
    const capabilitiesUnchanged =
      Equal.equals(currentOptions, optionDescriptors) &&
      (withMetadata.capabilities !== null) === (capabilities !== null);
    if (capabilitiesUnchanged) return withMetadata;
    changed = true;
    return { ...withMetadata, capabilities };
  });
  return changed ? models : input.models;
}
