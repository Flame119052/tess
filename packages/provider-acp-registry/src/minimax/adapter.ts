import { isRuntimeModeAbove, type ServerProviderModel } from "@t3tools/contracts";
import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  AcpProviderCapabilitiesV2,
  type AcpAdapterV2Flavor,
} from "@t3tools/provider-acp/server/adapter";
import { findModelConfigOption } from "@t3tools/provider-acp/server/runtimeModel";
import { flattenSelectChoices } from "@t3tools/provider-acp/server/sessionConfig";
import type { ProviderAdapterV2RuntimePolicy } from "@t3tools/provider-core/server/ProviderAdapter";
import { providerModelsFromSettings } from "@t3tools/provider-core/server/snapshotProbe";
import { createModelCapabilities } from "@t3tools/shared/model";
import type * as Acp from "effect-acp/compat";
import { AcpRequestError } from "effect-acp/errors";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { normalizeAcpRegistryLiveConfiguration } from "../server/probe.ts";
import { accountEnvironment } from "./account.ts";
import { miniMaxDriverKind, type MiniMaxCodeSettings } from "./settings.ts";

const isRequestError = Schema.is(AcpRequestError);
export const requiresLogin = (cause: unknown) => isRequestError(cause) && cause.code === -32000;

// mcode also lists unrelated BYOK providers. Keep the complete native ID,
// including #variant, and never resolve an ambiguous bare name by list order.
const builtIn = (id: string) => id.startsWith("minimax/") && id.length > "minimax/".length;
export function resolveModel(requested: string, current: string, offered: readonly string[]) {
  const id = requested.trim();
  const candidates = offered.filter(builtIn);
  if (!id || id === "default") return candidates.includes(current) ? current : undefined;
  if (candidates.includes(id)) return id;
  const matches = candidates.filter((candidate) => candidate.slice("minimax/".length) === id);
  return matches.length === 1 ? matches[0] : undefined;
}

export function miniMaxModels(
  settings: MiniMaxCodeSettings,
  options: readonly Acp.SessionConfigOption[],
  models?: Acp.SessionModelState | null,
): readonly ServerProviderModel[] {
  const discovery = normalizeAcpRegistryLiveConfiguration(
    options.filter((option) => ["model", "thinkingEffort", "contextWindow"].includes(option.id)),
    undefined,
    models,
  );
  const catalog = discovery.models
    .filter((model) => builtIn(model.id))
    .map((model) => {
      const selected = model.id === discovery.currentModelId;
      return {
        slug: model.id,
        name: model.name,
        isDefault: selected,
        isCustom: false,
        capabilities: createModelCapabilities({
          optionDescriptors: selected ? discovery.configOptions : [],
        }),
      };
    });
  // A configured name can relabel a real choice, never introduce another billing route.
  return providerModelsFromSettings(catalog, settings.customModels, null).filter(
    (model) => !model.isCustom,
  );
}

export function permissionMode(policy: ProviderAdapterV2RuntimePolicy) {
  if (
    policy.approvalPolicy !== undefined ||
    policy.sandboxPolicy !== undefined ||
    (policy.maxRuntimeMode !== undefined &&
      isRuntimeModeAbove(policy.runtimeMode, policy.maxRuntimeMode))
  )
    return "default";
  switch (policy.runtimeMode) {
    case "auto":
      return "auto";
    case "full-access":
      return "bypassPermissions";
    default:
      return "default";
  }
}

export const makeRuntime = Effect.fn("MiniMaxCode.makeRuntime")(function* (
  command: string,
  env: NodeJS.ProcessEnv,
  input: Omit<AcpSessionRuntime.AcpSessionRuntimeOptions, "spawn">,
) {
  const context = yield* Layer.build(
    AcpSessionRuntime.layer({
      ...input,
      authenticateOnAuthRequired: false,
      spawn: { command, args: ["acp"], env, cwd: input.cwd },
    }),
  );
  return yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(Effect.provide(context));
});

const incomplete = Schema.is(
  Schema.Struct({
    "minimax-code/turn": Schema.Struct({ usageIncomplete: Schema.Literal(true) }),
  }),
);

export function makeMiniMaxFlavor(input: {
  readonly command: string;
  readonly env: NodeJS.ProcessEnv;
  readonly settings: MiniMaxCodeSettings;
  readonly verifyBilling: (cwd: string) => Effect.Effect<void, AcpRequestError>;
  readonly onSignedOut: Effect.Effect<void>;
  readonly onSessionConfigurationUpdate: NonNullable<
    AcpAdapterV2Flavor["onSessionConfigurationUpdate"]
  >;
  readonly onAvailableCommandsUpdate: NonNullable<AcpAdapterV2Flavor["onAvailableCommandsUpdate"]>;
}): AcpAdapterV2Flavor {
  return {
    driver: miniMaxDriverKind,
    runtimeHarness: "MiniMax Code",
    capabilities: {
      ...AcpProviderCapabilitiesV2,
      sessions: { ...AcpProviderCapabilitiesV2.sessions, supportsModelSwitchInSession: true },
      tools: { ...AcpProviderCapabilitiesV2.tools, supportsMcpTools: true },
    },
    mcpOverHttp: true,
    compactViaAdvertisedCommand: true,
    requiresSignIn: requiresLogin,
    onSessionConfigurationUpdate: input.onSessionConfigurationUpdate,
    onAvailableCommandsUpdate: input.onAvailableCommandsUpdate,
    ownedModelOptionIds: ["model", "permissionMode"],
    sessionConfigForPolicy: (policy) => [{ id: "permissionMode", value: permissionMode(policy) }],
    permissionDisposition: () => "ask",
    applyModelSelection: Effect.fnUntraced(function* ({ runtime, modelSelection }) {
      const option = findModelConfigOption(yield* runtime.getConfigOptions);
      const id =
        option &&
        resolveModel(
          modelSelection.model,
          option.currentValue,
          flattenSelectChoices(option.options).map((choice) => choice.value),
        );
      if (!option || !id)
        return yield* AcpRequestError.invalidParams(
          "Choose an available built-in MiniMax Code model.",
        );
      // Even a matching currentValue can be the CLI's provisional first entry.
      const result = yield* runtime.setConfigOption(option.id, id, { resendCurrentValue: true });
      if (findModelConfigOption(result.configOptions)?.currentValue !== id) {
        return yield* AcpRequestError.invalidParams(
          "MiniMax Code did not confirm the selected model.",
        );
      }
      return id;
    }),
    // packages/tui/src/acp/prompt-result.ts sums execution facts for one prompt,
    // with the two cache counts outside inputTokens.
    reportsPerTurnPromptUsage: true,
    normalizePromptUsage: (usage) => ({
      ...usage,
      inputTokens:
        usage.inputTokens + (usage.cachedReadTokens ?? 0) + (usage.cachedWriteTokens ?? 0),
    }),
    makeRuntime: Effect.fn("MiniMaxCode.open")(function* ({
      runtimePolicy,
      processEnvironment,
      ...options
    }) {
      const runtime = yield* makeRuntime(
        input.command,
        accountEnvironment({ ...input.env, ...processEnvironment }, input.settings),
        options,
      );
      const authFailure = (error: unknown) =>
        requiresLogin(error) ? input.onSignedOut : Effect.void;
      return {
        ...runtime,
        start: () => runtime.start().pipe(Effect.tapError(authFailure)),
        prompt: Effect.fn("MiniMaxCode.prompt")(function* (payload, promptOptions) {
          const config = yield* runtime.getConfigOptions;
          if (
            config.find((option) => option.id === "permissionMode")?.currentValue !==
            permissionMode(runtimePolicy)
          ) {
            return yield* AcpRequestError.invalidRequest(
              "MiniMax Code did not confirm the requested permissions.",
            );
          }
          const model = findModelConfigOption(config);
          if (!model || !builtIn(model.currentValue)) {
            return yield* AcpRequestError.invalidRequest(
              "MiniMax Code is not using a built-in model.",
            );
          }
          yield* input.verifyBilling(options.cwd);
          const response = yield* runtime
            .prompt(payload, promptOptions)
            .pipe(Effect.tapError(authFailure));
          if (!incomplete(response._meta)) return response;
          const { usage: _partial, ...rest } = response;
          return rest;
        }),
      } satisfies AcpSessionRuntime.AcpSessionRuntime["Service"];
    }),
  };
}
