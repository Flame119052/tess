import * as HostProcess from "@t3tools/shared/HostProcess";
import { readCustomModelEntries } from "@t3tools/shared/model";
import { resolveSelfInvocation, type SelfInvocation } from "@t3tools/shared/nodeRuntime";
import { ProviderDriverKind } from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as EffectAcpErrors from "effect-acp/errors";

import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  AcpProviderCapabilitiesV2,
  makeAcpAdapterV2,
  type AcpAdapterV2Flavor,
  type AcpAdapterV2RuntimeInput,
} from "@t3tools/provider-acp/server/adapter";
import { makeAcpNativeLoggerFactory } from "@t3tools/provider-acp/server/nativeLogging";
import {
  ProviderAdapterDriverCreateError,
  type ProviderAdapterDriver,
  type ProviderAdapterDriverCreateInput,
} from "@t3tools/provider-core/server/adapterDriver";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import type * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import type * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";

import type { DevinSettings } from "../settings.ts";
import {
  normalizeDevinLiveConfiguration,
  type DevinLiveConfiguration,
} from "./devinModelDiscovery.ts";
import {
  DEVIN_CLIENT_CAPABILITIES_META,
  devinAnswerablePermissionOptions,
  extractDevinSubagentUpdate,
  normalizeDevinSessionUpdate,
  normalizeDevinToolCall,
} from "./devinAcp.ts";
import { DEVIN_ACP_ARGS, resolveDevinExecutable } from "./executable.ts";

const DEVIN_PROVIDER = ProviderDriverKind.make("devin");
const isAcpRequestError = Schema.is(EffectAcpErrors.AcpRequestError);

export interface DevinAdapterV2LiveHooks {
  readonly beginSession: () => string;
  readonly onSessionConfigurationUpdate?: (
    configuration: DevinLiveConfiguration,
    session: string,
  ) => Effect.Effect<void>;
}

export interface DevinAdapterV2Options {
  readonly instanceId: Parameters<typeof makeAcpAdapterV2>[0]["instanceId"];
  readonly settings: DevinSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly selfInvocation: SelfInvocation;
  readonly nativeLogging?: Parameters<typeof makeAcpAdapterV2>[0]["nativeLogging"];
  /** Replaces the Devin launch (replay tests). */
  readonly makeRuntime?: AcpAdapterV2Flavor["makeRuntime"];
  readonly assertComplete?: Effect.Effect<void, EffectAcpErrors.AcpError>;
  readonly testHooks?: Parameters<typeof makeAcpAdapterV2>[0]["testHooks"];
  readonly liveHooks?: DevinAdapterV2LiveHooks;
}

export function makeDevinSessionConfigurationPublisher(
  liveHooks: DevinAdapterV2LiveHooks | undefined,
): NonNullable<AcpAdapterV2Flavor["onSessionConfigurationUpdate"]> {
  return (configOptions, modeState, modelState, state) => {
    if (liveHooks?.onSessionConfigurationUpdate === undefined || state?.sessionKey === undefined)
      return Effect.void;
    const session = state.sessionKey;
    return liveHooks
      .onSessionConfigurationUpdate(
        normalizeDevinLiveConfiguration(configOptions, modeState, modelState),
        session,
      )
      .pipe(Effect.as(session));
  };
}

/** Devin's prompt errors carry a message meant for the user; makeProviderFailure bounds and redacts it. */
function devinPromptFailure(cause: unknown) {
  return makeProviderFailure({
    cause,
    ...(isAcpRequestError(cause) ? { message: cause.errorMessage, code: String(cause.code) } : {}),
    class: "provider_error",
  });
}

/** The `devin acp` launch for a session; the executable is resolved again for each start. */
export const buildDevinAcpSpawnInput = Effect.fn("DevinAdapterV2.buildSpawnInput")(function* (
  settings: Pick<DevinSettings, "binaryPath">,
  cwd: string,
  environment: NodeJS.ProcessEnv,
) {
  const home = environment.HOME || environment.USERPROFILE || (yield* HostProcess.HomeDirectory);
  const executable = yield* resolveDevinExecutable(settings, home, yield* HostProcess.Platform);
  return {
    command: executable.command,
    args: [...DEVIN_ACP_ARGS],
    cwd,
    env: environment,
  } satisfies AcpSessionRuntime.AcpSpawnInput;
});

export const makeDevinAdapterV2 = Effect.fn("makeDevinAdapterV2")(function* (
  options: DevinAdapterV2Options,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const customModels = readCustomModelEntries(options.settings.customModels).map(
    (entry) => entry.slug,
  );
  const makeRuntime =
    options.makeRuntime ??
    ((
      input: AcpAdapterV2RuntimeInput,
    ): Effect.Effect<
      AcpSessionRuntime.AcpSessionRuntime["Service"],
      EffectAcpErrors.AcpError,
      ChildProcessSpawner.ChildProcessSpawner | SecureRandom.SecureRandom | Scope.Scope
    > =>
      Effect.gen(function* () {
        const { runtimePolicy: _runtimePolicy, processEnvironment, ...runtimeInput } = input;
        const spawn = yield* buildDevinAcpSpawnInput(options.settings, input.cwd, {
          ...options.environment,
          ...processEnvironment,
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        );
        const context = yield* Layer.build(
          AcpSessionRuntime.layer({ ...runtimeInput, spawn, customModels }),
        );
        return yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(
          Effect.provide(context),
        );
      }));
  const flavor: AcpAdapterV2Flavor = {
    driver: DEVIN_PROVIDER,
    runtimeHarness: "Devin",
    capabilities: AcpProviderCapabilitiesV2,
    customModels,
    requireOfferedCustomModelsForHelpers: true,
    compactViaAdvertisedCommand: true,
    promptFailure: devinPromptFailure,
    clientCapabilitiesMeta: DEVIN_CLIENT_CAPABILITIES_META,
    normalizeSessionUpdate: normalizeDevinSessionUpdate,
    normalizeToolCall: normalizeDevinToolCall,
    extractSubagentUpdate: extractDevinSubagentUpdate,
    answerablePermissionOptions: devinAnswerablePermissionOptions,
    ...(options.liveHooks === undefined
      ? {}
      : { onSessionConfigurationStart: options.liveHooks.beginSession }),
    onSessionConfigurationUpdate: makeDevinSessionConfigurationPublisher(options.liveHooks),
    makeRuntime,
    ...(options.assertComplete === undefined ? {} : { assertComplete: options.assertComplete }),
  };
  return yield* makeAcpAdapterV2({
    instanceId: options.instanceId,
    flavor,
    selfInvocation: options.selfInvocation,
    // Devin runs commands through client terminals and has no ask mode over ACP to fall back on.
    clientTerminals: { environment: options.environment, shellCommands: true },
    ...(options.nativeLogging === undefined ? {} : { nativeLogging: options.nativeLogging }),
    ...(options.testHooks === undefined ? {} : { testHooks: options.testHooks }),
  });
});

export type DevinAdapterV2DriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | IdAllocator.IdAllocatorV2
  | Path.Path
  | McpProviderSessions.McpProviderSessions
  | ProviderEventLoggers.ProviderEventLoggers
  | ProviderHost.ProviderHost;

export const makeDevinAdapterV2Driver = (
  liveHooks?: DevinAdapterV2LiveHooks,
): ProviderAdapterDriver<DevinSettings, DevinAdapterV2DriverEnv> => ({
  create: Effect.fn("DevinAdapterV2Driver.create")(
    function* (input: ProviderAdapterDriverCreateInput<DevinSettings>) {
      const hostEnvironment = yield* HostProcess.Environment;
      const selfInvocation = yield* resolveSelfInvocation();
      const providerEventLoggers = yield* ProviderEventLoggers.ProviderEventLoggers;
      const makeNativeLogger = yield* makeAcpNativeLoggerFactory();
      return yield* makeDevinAdapterV2({
        instanceId: input.instanceId,
        settings: { ...input.config, enabled: input.enabled },
        environment: yield* mergeProviderInstanceEnvironment(input.environment, hostEnvironment),
        selfInvocation,
        nativeLogging: (threadId) =>
          makeNativeLogger({
            nativeEventLogger: providerEventLoggers.native,
            provider: DEVIN_PROVIDER,
            threadId,
          }),
        ...(liveHooks === undefined ? {} : { liveHooks }),
      });
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapterDriverCreateError({
              driver: DEVIN_PROVIDER,
              instanceId: input.instanceId,
              detail: "Failed to create Devin ACP adapter.",
              cause,
            }),
        ),
      ),
  ),
});
