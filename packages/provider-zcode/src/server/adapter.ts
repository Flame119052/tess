import {
  ProviderDriverKind,
  type OrchestrationV2ProviderCapabilities,
  type RuntimeMode,
} from "@t3tools/contracts";
import { ZCodeSettings } from "../settings.ts";
import { resolveSelfInvocation, type SelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { readCustomModelEntries } from "@t3tools/shared/model";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as EffectAcpErrors from "effect-acp/errors";

import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  AcpProviderCapabilitiesV2,
  makeAcpAdapterV2,
  type AcpAdapterV2Flavor,
  type AcpAdapterV2RuntimeInput,
} from "@t3tools/provider-acp/server/adapter";
import {
  acpPermissionDisposition,
  type AcpPermissionDisposition,
} from "@t3tools/provider-acp/server/clientPolicy";
import { makeAcpNativeLoggerFactory } from "@t3tools/provider-acp/server/nativeLogging";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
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
import { makeZCodeAcpRuntime } from "./acpSupport.ts";

export const ZCODE_PROVIDER = ProviderDriverKind.make("zcode");
const DEFAULT_ZCODE_SETTINGS = Schema.decodeSync(ZCodeSettings)({});
const isAcpRequestError = Schema.is(EffectAcpErrors.AcpRequestError);

const ZCodeProviderCapabilitiesV2 = {
  ...AcpProviderCapabilitiesV2,
  sessions: {
    ...AcpProviderCapabilitiesV2.sessions,
    supportsModelSwitchInSession: true,
    supportsRuntimeModeSwitchInSession: true,
  },
  tools: {
    ...AcpProviderCapabilitiesV2.tools,
    supportsMcpTools: true,
  },
} satisfies OrchestrationV2ProviderCapabilities;

const zcodeTextForClassification = (cause: unknown): string => {
  if (!isAcpRequestError(cause)) return "";
  const parts = [cause.errorMessage, String(cause.code)];
  try {
    if (cause.data !== undefined) parts.push(JSON.stringify(cause.data));
  } catch {}
  return parts.join("\n").toLowerCase();
};

export function zcodeIsUsageLimitError(cause: unknown): boolean {
  if (isAcpRequestError(cause) && cause.code === 1302) return true;
  const text = zcodeTextForClassification(cause);
  return (
    text.includes("[1302]") ||
    text.includes("rate_limited") ||
    text.includes("rate limit") ||
    text.includes("model_rate_limited") ||
    text.includes("insufficient balance") ||
    text.includes("quota exceeded")
  );
}

/** Z.ai plan errors (notably `[1302]`) mean the account quota is exhausted, not a broken turn. */
export function zcodePromptFailure(cause: unknown) {
  const usageLimit = zcodeIsUsageLimitError(cause);
  return makeProviderFailure({
    cause,
    ...(isAcpRequestError(cause) ? { message: cause.errorMessage, code: String(cause.code) } : {}),
    class: usageLimit ? "usage_limit" : "provider_error",
    ...(usageLimit ? { retryable: false } : {}),
  });
}

/** Conservative mapping: only ZCode modes that cannot widen the thread's T3 permission ceiling. */
export function zcodeSessionModeForPolicy(
  policy: ProviderAdapter.ProviderAdapterV2RuntimePolicy,
): "plan" | "edit" | "build" | "yolo" {
  if (policy.approvalPolicy !== undefined || policy.sandboxPolicy !== undefined) return "plan";
  switch (policy.runtimeMode) {
    case "approval-required":
      return "plan";
    case "auto-accept-edits":
      return "edit";
    case "auto":
      return "build";
    case "full-access":
      return "yolo";
  }
}

export function zcodeRuntimeModeForSessionMode(modeId: string): RuntimeMode | undefined {
  switch (modeId) {
    case "plan":
      return "approval-required";
    case "edit":
      return "auto-accept-edits";
    case "build":
    case "guarded":
      return "auto";
    case "yolo":
      return "full-access";
    default:
      return undefined;
  }
}

function zcodePermissionDisposition(
  policy: ProviderAdapter.ProviderAdapterV2RuntimePolicy,
  request: Parameters<typeof acpPermissionDisposition>[1],
): AcpPermissionDisposition {
  return zcodeSessionModeForPolicy(policy) === "yolo"
    ? acpPermissionDisposition(policy, request)
    : "ask";
}

export interface ZCodeAdapterV2Options {
  readonly instanceId: Parameters<typeof makeAcpAdapterV2>[0]["instanceId"];
  readonly settings: ZCodeSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly selfInvocation: SelfInvocation;
  readonly nativeLogging?: Parameters<typeof makeAcpAdapterV2>[0]["nativeLogging"];
  readonly onSessionConfigurationUpdate?: AcpAdapterV2Flavor["onSessionConfigurationUpdate"];
  readonly makeRuntime?: (
    input: AcpAdapterV2RuntimeInput,
  ) => Effect.Effect<
    AcpSessionRuntime.AcpSessionRuntime["Service"],
    EffectAcpErrors.AcpError,
    ChildProcessSpawner.ChildProcessSpawner | SecureRandom.SecureRandom | Scope.Scope
  >;
  readonly assertComplete?: Effect.Effect<void, EffectAcpErrors.AcpError>;
  readonly testHooks?: Parameters<typeof makeAcpAdapterV2>[0]["testHooks"];
}

function makeZCodeAcpAdapterFlavor(options: ZCodeAdapterV2Options): AcpAdapterV2Flavor {
  const makeRuntime =
    options.makeRuntime ??
    (({ runtimePolicy: _runtimePolicy, processEnvironment, ...input }: AcpAdapterV2RuntimeInput) =>
      makeZCodeAcpRuntime({
        ...input,
        settings: options.settings,
        environment: { ...options.environment, ...processEnvironment },
      }));
  return {
    driver: ZCODE_PROVIDER,
    runtimeHarness: "ZCode",
    capabilities: ZCodeProviderCapabilitiesV2,
    customModels: readCustomModelEntries(options.settings.customModels).map((entry) => entry.slug),
    alwaysSetModel: true,
    makeRuntime,
    promptFailure: zcodePromptFailure,
    lockSessionModeToPolicy: true,
    sessionModeForPolicy: zcodeSessionModeForPolicy,
    runtimeModeForSessionMode: zcodeRuntimeModeForSessionMode,
    permissionDisposition: zcodePermissionDisposition,
    compactViaAdvertisedCommand: true,
    ...(options.onSessionConfigurationUpdate === undefined
      ? {}
      : { onSessionConfigurationUpdate: options.onSessionConfigurationUpdate }),
    ...(options.assertComplete === undefined ? {} : { assertComplete: options.assertComplete }),
  };
}

const makeZCodeAdapterV2 = Effect.fn("makeZCodeAdapterV2")(function* (
  options: ZCodeAdapterV2Options,
) {
  return yield* makeAcpAdapterV2({
    instanceId: options.instanceId,
    flavor: makeZCodeAcpAdapterFlavor(options),
    selfInvocation: options.selfInvocation,
    ...(options.nativeLogging === undefined ? {} : { nativeLogging: options.nativeLogging }),
    ...(options.testHooks === undefined ? {} : { testHooks: options.testHooks }),
  });
});

export type ZCodeAdapterV2DriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | IdAllocator.IdAllocatorV2
  | Path.Path
  | McpProviderSessions.McpProviderSessions
  | ProviderEventLoggers.ProviderEventLoggers
  | ProviderHost.ProviderHost;

export const makeZCodeAdapterV2Driver = (
  driverOptions?: Pick<ZCodeAdapterV2Options, "onSessionConfigurationUpdate">,
): ProviderAdapterDriver<ZCodeSettings, ZCodeAdapterV2DriverEnv> => ({
  driverKind: ZCODE_PROVIDER,
  configSchema: ZCodeSettings,
  defaultConfig: (): ZCodeSettings => DEFAULT_ZCODE_SETTINGS,
  create: Effect.fn("ZCodeAdapterV2Driver.create")(
    function* (input: ProviderAdapterDriverCreateInput<ZCodeSettings>) {
      const hostEnvironment = yield* HostProcess.Environment;
      const selfInvocation = yield* resolveSelfInvocation();
      const providerEventLoggers = yield* ProviderEventLoggers.ProviderEventLoggers;
      const makeNativeLogger = yield* makeAcpNativeLoggerFactory();
      return yield* makeZCodeAdapterV2({
        instanceId: input.instanceId,
        settings: { ...input.config, enabled: input.enabled },
        environment: yield* mergeProviderInstanceEnvironment(input.environment, hostEnvironment),
        selfInvocation,
        ...driverOptions,
        nativeLogging: (threadId) =>
          makeNativeLogger({
            nativeEventLogger: providerEventLoggers.native,
            provider: ZCODE_PROVIDER,
            threadId,
          }),
      });
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapterDriverCreateError({
              driver: ZCODE_PROVIDER,
              instanceId: input.instanceId,
              detail: "Failed to create the ZCode ACP adapter.",
              cause,
            }),
        ),
      ),
  ),
});
