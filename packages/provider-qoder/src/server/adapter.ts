import { type OrchestrationV2ProviderCapabilities, ProviderDriverKind } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { readCustomModelEntries } from "@t3tools/shared/model";
import { resolveSelfInvocation, type SelfInvocation } from "@t3tools/shared/nodeRuntime";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import type * as Scope from "effect/Scope";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  AcpProviderCapabilitiesV2,
  makeAcpAdapterV2,
  type AcpAdapterV2Flavor,
  type AcpAdapterV2RuntimeInput,
} from "@t3tools/provider-acp/server/adapter";
import { makeAcpNativeLoggerFactory } from "@t3tools/provider-acp/server/nativeLogging";
import type { AcpSessionModeState } from "@t3tools/provider-acp/server/runtimeModel";
import {
  ProviderAdapterDriverCreateError,
  type ProviderAdapterDriver,
  type ProviderAdapterDriverCreateInput,
} from "@t3tools/provider-core/server/adapterDriver";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import type * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import type * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";

import type { QoderSettings } from "../settings.ts";
import {
  makeQoderAcpRuntime,
  qoderPermissionDisposition,
  qoderRequiresSignIn,
  qoderRuntimeModeForSessionMode,
  qoderSessionModeForPolicy,
} from "./acpSupport.ts";
import { findQoderModelConfigOption, resolveQoderWireModelId } from "./models.ts";
import { normalizeQoderPromptUsage } from "./usage.ts";

const QODER_PROVIDER = ProviderDriverKind.make("qoder");

/**
 * Qoder 1.1.114 switches models in a session (`set_config_option` and
 * `unstable_setSessionModel`) and takes client MCP servers over stdio, http and sse.
 * Fork and resume are advertised but not yet proven against a recording, so they stay off.
 */
const QoderProviderCapabilitiesV2 = {
  ...AcpProviderCapabilitiesV2,
  sessions: {
    ...AcpProviderCapabilitiesV2.sessions,
    supportsModelSwitchInSession: true,
  },
  tools: {
    ...AcpProviderCapabilitiesV2.tools,
    supportsMcpTools: true,
  },
} satisfies OrchestrationV2ProviderCapabilities;

export interface QoderAdapterV2Options {
  readonly instanceId: Parameters<typeof makeAcpAdapterV2>[0]["instanceId"];
  readonly command: string;
  readonly customModels?: ReadonlyArray<string>;
  readonly onPromptUsage?: AcpAdapterV2Flavor["onPromptUsage"];
  readonly environment: NodeJS.ProcessEnv;
  readonly selfInvocation: SelfInvocation;
  readonly nativeLogging?: Parameters<typeof makeAcpAdapterV2>[0]["nativeLogging"];
  /** Live session adverts (models, their rates and effort levels) for the provider catalog. */
  readonly onSessionConfigurationUpdate?: (
    configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>,
    modeState: AcpSessionModeState | undefined,
    modelState: EffectAcpSchema.SessionModelState | null | undefined,
  ) => Effect.Effect<void>;
  /** Replaces the `qodercli --acp` launch (tests). */
  readonly makeRuntime?: (
    input: AcpAdapterV2RuntimeInput,
  ) => Effect.Effect<
    AcpSessionRuntime.AcpSessionRuntime["Service"],
    EffectAcpErrors.AcpError,
    ChildProcessSpawner.ChildProcessSpawner | SecureRandom.SecureRandom | Scope.Scope
  >;
  readonly testHooks?: Parameters<typeof makeAcpAdapterV2>[0]["testHooks"];
}

export function makeQoderAcpAdapterFlavor(options: QoderAdapterV2Options): AcpAdapterV2Flavor {
  const customModels = options.customModels ?? [];
  const makeRuntime =
    options.makeRuntime ??
    ((input: AcpAdapterV2RuntimeInput) => {
      const { runtimePolicy: _runtimePolicy, processEnvironment, ...runtimeInput } = input;
      return makeQoderAcpRuntime({
        ...runtimeInput,
        command: options.command,
        environment: { ...options.environment, ...processEnvironment },
      });
    });
  const onUpdate = options.onSessionConfigurationUpdate;
  return {
    driver: QODER_PROVIDER,
    runtimeHarness: "Qoder",
    capabilities: QoderProviderCapabilitiesV2,
    ...(customModels.length > 0 ? { customModels } : {}),
    makeRuntime,
    requiresSignIn: qoderRequiresSignIn,
    lockSessionModeToPolicy: true,
    sessionModeForPolicy: qoderSessionModeForPolicy,
    runtimeModeForSessionMode: qoderRuntimeModeForSessionMode,
    permissionDisposition: qoderPermissionDisposition,
    applyModelSelection: Effect.fnUntraced(function* ({ runtime, startResult, modelSelection }) {
      const requested = modelSelection.model.trim();
      if (requested.length === 0 || requested === "default") return undefined;
      const configOptions = yield* runtime.getConfigOptions;
      const modelState = startResult.sessionSetupResult.models;
      const resolved = resolveQoderWireModelId({
        requested,
        configOptions,
        modelState,
        customModels,
      });
      if (resolved === undefined) {
        return yield* EffectAcpErrors.AcpRequestError.invalidParams(
          `The requested model "${modelSelection.model}" is not available in this Qoder session.`,
        );
      }
      const modelOption = findQoderModelConfigOption(configOptions);
      if (modelOption !== undefined) {
        yield* runtime.setConfigOption(modelOption.id, resolved, {
          allowUnlistedValue: customModels.includes(resolved),
        });
      } else if (modelState != null) {
        if (modelState.currentModelId !== resolved) {
          yield* runtime.setSessionModel(resolved);
        }
      } else {
        return yield* EffectAcpErrors.AcpRequestError.invalidParams(
          `The requested model "${modelSelection.model}" is not available in this Qoder session.`,
        );
      }
      return resolved;
    }),
    // Counters reset with each prompt (Qoder 1.1.114 `beginPrompt`); input needs its cache added.
    reportsPerTurnPromptUsage: true,
    ...(options.onPromptUsage ? { onPromptUsage: options.onPromptUsage } : {}),
    normalizePromptUsage: normalizeQoderPromptUsage,
    ...(onUpdate === undefined
      ? {}
      : {
          onSessionConfigurationUpdate: (configOptions, modeState, modelState) =>
            onUpdate(configOptions, modeState, modelState),
        }),
  };
}

const makeQoderAdapterV2 = Effect.fn("makeQoderAdapterV2")(function* (
  options: QoderAdapterV2Options,
) {
  return yield* makeAcpAdapterV2({
    instanceId: options.instanceId,
    flavor: makeQoderAcpAdapterFlavor(options),
    selfInvocation: options.selfInvocation,
    ...(options.nativeLogging === undefined ? {} : { nativeLogging: options.nativeLogging }),
    ...(options.testHooks === undefined ? {} : { testHooks: options.testHooks }),
  });
});

export type QoderAdapterV2DriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | IdAllocator.IdAllocatorV2
  | Path.Path
  | McpProviderSessions.McpProviderSessions
  | ProviderEventLoggers.ProviderEventLoggers
  | ProviderHost.ProviderHost;

export const makeQoderAdapterV2Driver = (input: {
  readonly command: string;
  readonly onPromptUsage?: AcpAdapterV2Flavor["onPromptUsage"];
  readonly onSessionConfigurationUpdate?: QoderAdapterV2Options["onSessionConfigurationUpdate"];
}): ProviderAdapterDriver<QoderSettings, QoderAdapterV2DriverEnv> => ({
  create: Effect.fn("QoderAdapterV2Driver.create")(
    function* (create: ProviderAdapterDriverCreateInput<QoderSettings>) {
      const hostEnvironment = yield* HostProcess.Environment;
      const selfInvocation = yield* resolveSelfInvocation();
      const providerEventLoggers = yield* ProviderEventLoggers.ProviderEventLoggers;
      const makeNativeLogger = yield* makeAcpNativeLoggerFactory();
      return yield* makeQoderAdapterV2({
        instanceId: create.instanceId,
        command: input.command,
        customModels: readCustomModelEntries(create.config.customModels).map((entry) => entry.slug),
        onPromptUsage: input.onPromptUsage,
        environment: yield* mergeProviderInstanceEnvironment(create.environment, hostEnvironment),
        selfInvocation,
        ...(input.onSessionConfigurationUpdate === undefined
          ? {}
          : { onSessionConfigurationUpdate: input.onSessionConfigurationUpdate }),
        nativeLogging: (threadId) =>
          makeNativeLogger({
            nativeEventLogger: providerEventLoggers.native,
            provider: QODER_PROVIDER,
            threadId,
          }),
      });
    },
    (effect, create) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapterDriverCreateError({
              driver: QODER_PROVIDER,
              instanceId: create.instanceId,
              detail: "Failed to create Qoder ACP adapter.",
              cause,
            }),
        ),
      ),
  ),
});
