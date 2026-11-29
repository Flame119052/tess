import type {
  ProviderOptionDescriptor,
  ServerProviderSkill,
  ServerProviderSlashCommand,
} from "@t3tools/contracts";
import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  AcpProviderCapabilitiesV2,
  makeAcpAdapterV2,
  type AcpAdapterV2ExtensionContext,
  type AcpAdapterV2Flavor,
} from "@t3tools/provider-acp/server/adapter";
import { makeAcpNativeLoggerFactory } from "@t3tools/provider-acp/server/nativeLogging";
import { findModelConfigOption } from "@t3tools/provider-acp/server/runtimeModel";
import {
  acpProviderOptionDescriptors,
  flattenSelectChoices,
  isAcpThoughtLevelOption,
} from "@t3tools/provider-acp/server/sessionConfig";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import type * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import {
  ProviderAdapterDriverCreateError,
  type ProviderAdapterDriver,
  type ProviderAdapterDriverCreateInput,
} from "@t3tools/provider-core/server/adapterDriver";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { createModelCapabilities, readCustomModelEntries } from "@t3tools/shared/model";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import { AcpRequestError } from "effect-acp/errors";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import type * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { decodeMistralSettings, MistralSettings } from "../settings.ts";
import { resolveVibeBinary } from "./local.ts";
import { MISTRAL_DRIVER, type LiveCatalog } from "./status.ts";

const MISTRAL_VIBE_RATE_LIMITED = -31001;
const Retrying = Schema.Struct({
  sessionId: Schema.String,
  category: Schema.String,
  detail: Schema.String,
});
const isRequestError = Schema.is(AcpRequestError);
export function mistralPromptFailure(cause: unknown) {
  return makeProviderFailure({
    cause,
    ...(isRequestError(cause)
      ? {
          class: cause.code === MISTRAL_VIBE_RATE_LIMITED ? "usage_limit" : "provider_error",
          code: String(cause.code),
          message: cause.errorMessage,
        }
      : { class: "provider_error" }),
  });
}

type SessionConfigurationUpdateArgs = Parameters<
  NonNullable<AcpAdapterV2Flavor["onSessionConfigurationUpdate"]>
>;

export interface MistralSessionOptionsUpdate {
  readonly currentModelId: string | null;
  readonly sharedOptions: ReadonlyArray<ProviderOptionDescriptor>;
  readonly modelOptions: ReadonlyArray<ProviderOptionDescriptor>;
}

function splitMistralSessionOptions(
  configOptions: SessionConfigurationUpdateArgs[0],
  modeState: SessionConfigurationUpdateArgs[1],
): Omit<MistralSessionOptionsUpdate, "currentModelId"> {
  const modelOptionIds = new Set(
    configOptions
      .filter((option) => isAcpThoughtLevelOption(option) || option.category === "model_config")
      .map((option) => option.id.trim())
      .filter((id) => id.length > 0),
  );
  const descriptors = acpProviderOptionDescriptors({ configOptions, modeState });
  return {
    sharedOptions: descriptors.filter((option) => !modelOptionIds.has(option.id)),
    modelOptions: descriptors.filter((option) => modelOptionIds.has(option.id)),
  };
}

interface Hooks {
  readonly onRateLimited: (detail: string) => Effect.Effect<void>;
  readonly onTurnSucceeded: Effect.Effect<void>;
  readonly onCatalog: (update: LiveCatalog) => Effect.Effect<void>;
  readonly onSessionOptions?: (update: MistralSessionOptionsUpdate) => Effect.Effect<void>;
}

export function registerMistralAcpExtensions(
  context: Pick<AcpAdapterV2ExtensionContext, "reportProviderRetry"> & {
    runtime: Pick<AcpAdapterV2ExtensionContext["runtime"], "handleExtNotification">;
  },
  onRateLimited: Hooks["onRateLimited"],
) {
  return context.runtime.handleExtNotification("_session/retrying", Retrying, (notice) => {
    const limited = notice.category === "rate_limited";
    return (limited ? onRateLimited(notice.detail) : Effect.void).pipe(
      Effect.andThen(
        context.reportProviderRetry({
          sessionId: notice.sessionId,
          failure: makeProviderFailure({
            message: notice.detail,
            retryable: true,
            class: limited
              ? "usage_limit"
              : notice.category === "unknown"
                ? "provider_error"
                : "transport_error",
          }),
        }),
      ),
    );
  });
}

type Prompt = AcpSessionRuntime.AcpSessionRuntime["Service"]["prompt"];
export function withMistralPromptUsage(
  prompt: Prompt,
  hooks: Pick<Hooks, "onRateLimited" | "onTurnSucceeded">,
): Prompt {
  return (...args) =>
    prompt(...args).pipe(
      Effect.tapError((error) =>
        isRequestError(error) && error.code === MISTRAL_VIBE_RATE_LIMITED
          ? hooks.onRateLimited(error.errorMessage)
          : Effect.void,
      ),
      Effect.tap((result) =>
        result.stopReason === "end_turn" ? hooks.onTurnSucceeded : Effect.void,
      ),
    );
}

export function makeMistralFlavor(
  settings: MistralSettings,
  environment: NodeJS.ProcessEnv,
  hooks: Hooks,
): AcpAdapterV2Flavor {
  const customModels = readCustomModelEntries(settings.customModels).map((m) => m.slug);
  return {
    driver: MISTRAL_DRIVER,
    capabilities: {
      ...AcpProviderCapabilitiesV2,
      sessions: { ...AcpProviderCapabilitiesV2.sessions, supportsModelSwitchInSession: true },
      tools: { ...AcpProviderCapabilitiesV2.tools, supportsMcpTools: true },
    },
    customModels,
    compactViaAdvertisedCommand: true,
    promptFailure: mistralPromptFailure,
    registerExtensions: (ctx) => registerMistralAcpExtensions(ctx, hooks.onRateLimited),
    onAvailableCommandsUpdate(commands) {
      const skills: ServerProviderSkill[] = [];
      const slashCommands: ServerProviderSlashCommand[] = [];
      for (const command of commands) {
        const name = command.name.trim();
        if (!name) continue;
        const description = command.description?.trim();
        if (name.startsWith("$") && name.length > 1) {
          skills.push({
            name: name.slice(1),
            scope: "agent",
            enabled: true,
            path: `acp://skill/${encodeURIComponent(name.slice(1))}`,
            ...(description ? { description } : {}),
          });
        } else {
          slashCommands.push({
            name,
            ...(description ? { description } : {}),
            ...(command.input?.hint ? { input: { hint: command.input.hint } } : {}),
          });
        }
      }
      return hooks.onCatalog({ skills, slashCommands });
    },
    onSessionConfigurationUpdate(configOptions, modeState, modelState) {
      const select = findModelConfigOption(configOptions);
      const current = select?.currentValue ?? modelState?.currentModelId;
      const advertisedChoices = select
        ? flattenSelectChoices(select.options)
        : (modelState?.availableModels ?? []).map((m) => ({ value: m.modelId, name: m.name }));
      const choices =
        current !== undefined && !advertisedChoices.some((choice) => choice.value === current)
          ? [...advertisedChoices, { value: current, name: current }]
          : advertisedChoices;
      const { sharedOptions, modelOptions } = splitMistralSessionOptions(configOptions, modeState);
      const learn =
        hooks.onSessionOptions !== undefined &&
        (configOptions.length > 0 || modeState !== undefined)
          ? hooks.onSessionOptions({
              currentModelId: current ?? null,
              sharedOptions,
              modelOptions,
            })
          : Effect.void;
      if (choices.length === 0) return learn;
      return learn.pipe(
        Effect.andThen(
          hooks.onCatalog({
            models: choices
              .filter((m) => m.value.trim())
              .map((m) => ({
                slug: m.value,
                name: m.name || m.value,
                isCustom: false,
                ...(current === m.value ? { isDefault: true } : {}),
                capabilities: createModelCapabilities({
                  optionDescriptors:
                    current === m.value ? [...sharedOptions, ...modelOptions] : sharedOptions,
                }),
              })),
          }),
        ),
      );
    },
    makeRuntime: Effect.fn(function* ({ processEnvironment, ...input }) {
      const env = { ...environment, ...processEnvironment };
      const platform = yield* HostProcess.Platform;
      const arch = yield* HostProcess.Architecture;
      const command = yield* Effect.promise(() =>
        resolveVibeBinary(settings.binaryPath, environment, platform, arch),
      );
      const context = yield* Layer.build(
        AcpSessionRuntime.layer({
          ...input,
          customModels,
          spawn: { command, args: [], env, cwd: input.cwd },
        }),
      );
      const runtime = yield* AcpSessionRuntime.AcpSessionRuntime.pipe(Effect.provide(context));
      return {
        ...runtime,
        prompt: withMistralPromptUsage(runtime.prompt, hooks),
      };
    }),
  };
}

export type MistralAdapterV2DriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | IdAllocator.IdAllocatorV2
  | Path.Path
  | McpProviderSessions.McpProviderSessions
  | ProviderEventLoggers.ProviderEventLoggers
  | ProviderHost.ProviderHost;

export function makeMistralAdapterV2Driver(
  hooks: Hooks,
): ProviderAdapterDriver<MistralSettings, MistralAdapterV2DriverEnv> {
  return {
    driverKind: MISTRAL_DRIVER,
    configSchema: MistralSettings,
    defaultConfig: () => decodeMistralSettings({}),
    create: Effect.fn("MistralAdapter.create")(
      function* (input: ProviderAdapterDriverCreateInput<MistralSettings>) {
        const env = yield* mergeProviderInstanceEnvironment(
          input.environment,
          yield* HostProcess.Environment,
        );
        const makeLogger = yield* makeAcpNativeLoggerFactory();
        const loggers = yield* ProviderEventLoggers.ProviderEventLoggers;
        return yield* makeAcpAdapterV2({
          instanceId: input.instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          flavor: makeMistralFlavor(input.config, env, hooks),
          continuationRequests: yield* ProviderContinuationRequests.ProviderContinuationRequests,
          nativeLogging: (threadId) =>
            makeLogger({ nativeEventLogger: loggers.native, provider: MISTRAL_DRIVER, threadId }),
        });
      },
      (effect, input) =>
        effect.pipe(
          Effect.mapError(
            (cause) =>
              new ProviderAdapterDriverCreateError({
                driver: MISTRAL_DRIVER,
                instanceId: input.instanceId,
                detail: "Could not create Mistral adapter.",
                cause,
              }),
          ),
        ),
    ),
  };
}
