import {
  ProviderDriverKind,
  ProviderSetupError,
  TextGenerationError,
  type ServerProvider,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import { AcpRequestError } from "effect-acp/errors";

import { makeAcpAdapterV2, type AcpAdapterV2Flavor } from "@t3tools/provider-acp/server/adapter";
import { findModelConfigOption } from "@t3tools/provider-acp/server/runtimeModel";
import { isAcpThoughtLevelOption } from "@t3tools/provider-acp/server/sessionConfig";
import type * as Acp from "effect-acp/compat";
import { ProviderAgentUsageLimitsReaders } from "@t3tools/provider-core/server/agentUsageLimits";
import { withUsageAccess } from "@t3tools/provider-core/server/usageLimits";
import { readMiniMaxAccount } from "./accountStatus.ts";
import { makeMiniMaxCodeUsageLimitsReader, readMiniMaxProviderList } from "./usage.ts";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as ProviderAuthFlow from "@t3tools/provider-core/server/providerAuthFlow";
import {
  providerModelsFromSettings,
  spawnAndCollect,
} from "@t3tools/provider-core/server/snapshotProbe";
import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";

import { AcpRegistrySettings } from "../settings.ts";
import { AcpRegistryDriver, type AcpRegistryDriverEnv } from "../server/driver.ts";
import {
  accountEnvironment,
  accountInstanceEnvironment,
  applyMiniMaxSnapshotGuards,
  billingProblem,
  isBuiltInMiniMaxModel,
  loginArgs,
  loginMethods,
} from "./account.ts";
import { miniMaxUsageReader, type MiniMaxUsageReaderEnv } from "./history.ts";
import { makeMiniMaxFlavor, miniMaxModels, scopeMiniMaxModel } from "./adapter.ts";
import * as AcpRegistryRuntimeCoordinator from "../server/AcpRegistryRuntimeCoordinator.ts";
import {
  acpRegistryLiveCatalogKey,
  normalizeAcpRegistryCommands,
  type AcpRegistryLiveConfiguration,
} from "../server/probe.ts";
import { MiniMaxCodeSettings } from "./settings.ts";

const DRIVER_KIND = ProviderDriverKind.make("minimaxCode");
const decodeSettings = Schema.decodeSync(MiniMaxCodeSettings);

const unsupportedTextGeneration: ProviderTextGeneration = (() => {
  const unsupported = (operation: string) =>
    Effect.fail(
      new TextGenerationError({
        operation,
        detail: "MiniMax Code does not provide application text generation.",
      }),
    );
  return {
    generateCommitMessage: () => unsupported("generateCommitMessage"),
    generatePrContent: () => unsupported("generatePrContent"),
    generateBranchName: () => unsupported("generateBranchName"),
    generateThreadTitle: () => unsupported("generateThreadTitle"),
    generateReviewGuide: () => unsupported("generateReviewGuide"),
    generateTranscriptionPostProcessing: () => unsupported("generateTranscriptionPostProcessing"),
  };
})();

export type MiniMaxCodeDriverEnv = AcpRegistryDriverEnv | ChildProcessSpawner.ChildProcessSpawner;

function makeAuth(input: {
  readonly instanceId: ProviderInstance["instanceId"];
  readonly settings: MiniMaxCodeSettings;
  readonly command: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly cwd: string;
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly onChanged: Effect.Effect<void>;
}) {
  const failure = (operation: string, detail: string, cause?: unknown) =>
    new ProviderSetupError({
      instanceId: input.instanceId,
      operation,
      detail,
      ...(cause === undefined ? {} : { cause }),
    });
  return ProviderAuthFlow.make({
    instanceId: input.instanceId,
    credentialBinding: { owner: "provider", key: `mcode:${input.instanceId}` },
    methods: Effect.succeed(loginMethods(input.settings)),
    authenticate: Effect.fn("MiniMaxCode.authenticate")(function* (methodId, context) {
      const args = loginArgs(input.settings, methodId);
      if (!args) {
        return yield* failure(
          "start",
          "Choose International or China sign-in, or use API billing configured in mcode.",
        );
      }
      const env = accountEnvironment(input.environment, input.settings);
      const child = yield* input.spawner
        .spawn(
          ChildProcess.make(input.command, args, {
            cwd: input.cwd,
            env,
            forceKillAfter: "2 seconds",
          }),
        )
        .pipe(
          Effect.mapError((cause) => failure("start", "Could not start `mcode login`.", cause)),
        );
      let transcript = "";
      let outputOffset = 0;
      const publish = Effect.fn("MiniMaxCode.publish")(function* (chunk: string) {
        if (chunk.length === 0) return;
        outputOffset += chunk.length;
        transcript = (transcript + chunk).slice(-16_384);
        yield* context.setInteraction(
          { type: "terminal", id: "terminal", output: transcript, outputOffset },
          () => Effect.void,
        );
      });
      const pump = Stream.merge(child.stdout, child.stderr).pipe(
        Stream.decodeText(),
        Stream.runForEach(publish),
        Effect.mapError((cause) => failure("start", "Could not read `mcode login` output.", cause)),
      );
      const result = yield* Effect.all(
        [
          pump,
          child.exitCode.pipe(
            Effect.mapError((cause) =>
              failure("start", "Could not wait for `mcode login`.", cause),
            ),
          ),
        ],
        { concurrency: "unbounded" },
      );
      const exitCode = Number(result[1]);
      if (exitCode !== 0) {
        return yield* failure(
          "start",
          `\`mcode login\` exited with code ${exitCode}. Check the account region and try again.`,
        );
      }
      yield* context.verifying;
      yield* input.onChanged;
    }),
    logout: Effect.gen(function* () {
      const env = accountEnvironment(input.environment, input.settings);
      const result = yield* spawnAndCollect(
        input.command,
        ChildProcess.make(input.command, ["logout"], {
          cwd: input.cwd,
          env,
          forceKillAfter: "2 seconds",
        }),
      ).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, input.spawner),
        Effect.mapError((cause) => failure("logout", "Could not run `mcode logout`.", cause)),
      );
      if (result.code !== 0) {
        return yield* failure("logout", `\`mcode logout\` exited with code ${result.code}.`);
      }
    }).pipe(Effect.andThen(input.onChanged)),
  });
}

export function miniMaxLiveConfiguration(
  settings: MiniMaxCodeSettings,
  configOptions: ReadonlyArray<Acp.SessionConfigOption>,
  modelState?: Acp.SessionModelState | null,
): AcpRegistryLiveConfiguration {
  const models = miniMaxModels(settings, configOptions, modelState);
  const current = models.find((model) => model.isDefault === true);
  const descriptors = current?.capabilities?.optionDescriptors ?? [];
  const modelOptionIds = new Set(
    configOptions
      .filter(
        (option) =>
          isAcpThoughtLevelOption(option) ||
          option.category === "model_config" ||
          option.id === "advisor",
      )
      .map((option) => option.id),
  );
  return {
    models: models.map((model) => ({ id: model.slug, name: model.name, description: null })),
    currentModelId: current?.slug ?? null,
    configOptions: descriptors,
    modelOptionIds: descriptors
      .filter((descriptor) => modelOptionIds.has(descriptor.id))
      .map((descriptor) => descriptor.id),
    modelsFromModelSelect: models.length > 0 && findModelConfigOption(configOptions) !== undefined,
  };
}

export function makeMiniMaxLiveHooks(input: {
  readonly instanceId: ProviderInstance["instanceId"];
  readonly settings: MiniMaxCodeSettings;
  readonly coordinator:
    | AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator["Service"]
    | undefined;
}): {
  readonly onAvailableCommandsUpdate: NonNullable<AcpAdapterV2Flavor["onAvailableCommandsUpdate"]>;
  readonly onSessionConfigurationUpdate: NonNullable<
    AcpAdapterV2Flavor["onSessionConfigurationUpdate"]
  >;
} {
  const { coordinator, instanceId, settings } = input;
  return {
    onAvailableCommandsUpdate: (commands) =>
      coordinator === undefined
        ? Effect.void
        : coordinator.publishAvailableCommands(instanceId, normalizeAcpRegistryCommands(commands)),
    onSessionConfigurationUpdate: Effect.fn("MiniMax.onSessionConfigurationUpdate")(function* (
      ...[configOptions, , modelState, updateOptions]: Parameters<
        NonNullable<AcpAdapterV2Flavor["onSessionConfigurationUpdate"]>
      >
    ) {
      if (coordinator === undefined) return null;
      const configuration = miniMaxLiveConfiguration(settings, configOptions, modelState);
      const catalogKey = acpRegistryLiveCatalogKey(configuration);
      const includeCatalog = catalogKey.length > 0 && catalogKey !== updateOptions?.lastCatalogKey;
      const published = includeCatalog
        ? configuration
        : { ...configuration, models: [], currentModelId: null, modelsFromModelSelect: false };
      yield* coordinator.publishLiveConfiguration(instanceId, published);
      return catalogKey || null;
    }),
  };
}

export const MiniMaxCodeDriver: ProviderDriver<
  MiniMaxCodeSettings,
  MiniMaxCodeDriverEnv,
  MiniMaxUsageReaderEnv
> = {
  usage: miniMaxUsageReader,
  driverKind: DRIVER_KIND,
  metadata: {
    displayName: "MiniMax Code",
    supportsMultipleInstances: true,
    hasDefaultInstance: false,
  },
  configSchema: MiniMaxCodeSettings,
  defaultConfig: () => decodeSettings({}),
  create: Effect.fn("MiniMaxCodeDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    config,
    usageAccess = Effect.succeed(false),
  }) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const hostEnvironment = yield* HostProcess.Environment;
    const host = yield* ProviderHost.ProviderHost;
    const continuationRequests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
    const selfInvocation = yield* resolveSelfInvocation();
    const effectiveConfig = { ...config, enabled } satisfies MiniMaxCodeSettings;
    const command = effectiveConfig.binaryPath.trim() || "mcode";
    const mergedEnvironment = yield* mergeProviderInstanceEnvironment(environment, hostEnvironment);
    const processEnvironment = accountEnvironment(mergedEnvironment, effectiveConfig);
    const continuationIdentity = defaultProviderContinuationIdentity({
      driverKind: DRIVER_KIND,
      instanceId,
    });

    const acpConfig: AcpRegistrySettings = {
      source: "local",
      enabled,
      agentId: "",
      commandPath: command,
      commandArgs: ["acp"],
      authMethodId: "",
      distribution: "auto",
      customModels: effectiveConfig.customModels,
    };
    const providerList = (cwd: string) =>
      readMiniMaxProviderList({ command, cwd, env: processEnvironment, spawner });
    const quota = makeMiniMaxCodeUsageLimitsReader({
      billing: effectiveConfig.billing,
      readProviderList: providerList(host.paths.cwd),
    });
    const base = yield* AcpRegistryDriver.create({
      instanceId,
      displayName,
      accentColor,
      // Status probing must see the same region and key-free account as
      // login and a turn; the raw instance env would read the host instead.
      environment: accountInstanceEnvironment(environment, effectiveConfig),
      enabled,
      config: acpConfig,
    }).pipe(
      Effect.provideService(ProviderAgentUsageLimitsReaders, {
        forAgent: () =>
          Effect.succeed({ ...quota, read: withUsageAccess(usageAccess, quota.read) }),
      }),
      Effect.provideService(
        ProviderContinuationRequests.ProviderContinuationRequests,
        continuationRequests,
      ),
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: "Failed to build the MiniMax Code provider snapshot.",
            cause,
          }),
      ),
    );
    const [readAccount, invalidateAccount] = yield* Effect.cachedInvalidateWithTTL(
      readMiniMaxAccount(command, host.paths.cwd, processEnvironment).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      ),
      "1 minute",
    );
    let accountStatus: "authenticated" | "unauthenticated" | undefined;
    const checkAccount = Effect.fn("MiniMaxCode.checkAccount")(function* (
      snapshot: ServerProvider,
    ) {
      if (
        snapshot.enabled &&
        snapshot.installed &&
        effectiveConfig.billing === "subscription" &&
        snapshot.status === "ready" &&
        snapshot.auth.status === "unknown" &&
        !snapshot.checkIssue
      ) {
        accountStatus = yield* readAccount;
      }
      return wrapSnapshot(snapshot);
    });
    const wrapSnapshot = (snapshot: ServerProvider): ServerProvider => {
      const guarded = applyMiniMaxSnapshotGuards(
        {
          ...snapshot,
          ...(accountStatus &&
          snapshot.auth.status === "unknown" &&
          snapshot.status === "ready" &&
          !snapshot.checkIssue
            ? {
                auth: {
                  ...snapshot.auth,
                  status: accountStatus,
                  canLogout: accountStatus === "authenticated",
                },
              }
            : {}),
          models: providerModelsFromSettings(
            snapshot.models
              .filter((model) => isBuiltInMiniMaxModel(model.slug))
              .map(scopeMiniMaxModel)
              .map((model) => ({ ...model, isCustom: false })),
            effectiveConfig.customModels,
            null,
          ).filter((model) => !model.isCustom),
        },
        effectiveConfig,
      );
      return {
        ...guarded,
        driver: DRIVER_KIND,
        ...(displayName === undefined ? {} : { displayName }),
        setup: {
          ...guarded.setup,
          canInstall: guarded.setup?.canInstall ?? false,
          canAuthenticate: enabled && guarded.enabled && loginMethods(effectiveConfig).length > 0,
        },
      };
    };
    const snapshot = {
      ...base.snapshot,
      getSnapshot: base.snapshot.getSnapshot.pipe(Effect.map(wrapSnapshot)),
      refresh: invalidateAccount.pipe(
        Effect.andThen(base.snapshot.refresh),
        Effect.flatMap(checkAccount),
      ),
      streamChanges: base.snapshot.streamChanges.pipe(Stream.mapEffect(checkAccount)),
    };
    const refreshAccount = Effect.suspend(() => {
      accountStatus = undefined;
      return snapshot.refresh;
    }).pipe(Effect.asVoid);
    const auth = yield* makeAuth({
      instanceId,
      settings: effectiveConfig,
      command,
      environment: processEnvironment,
      cwd: host.paths.cwd,
      spawner,
      onChanged: refreshAccount,
    });
    const verifyBilling = Effect.fn("MiniMaxCode.verifyBilling")(function* (cwd: string) {
      const problem = billingProblem(yield* providerList(cwd), effectiveConfig.billing);
      if (problem) return yield* AcpRequestError.invalidRequest(problem);
    });
    const runtimeCoordinator = Option.getOrUndefined(
      yield* Effect.serviceOption(AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator),
    );
    const liveHooks = makeMiniMaxLiveHooks({
      instanceId,
      settings: effectiveConfig,
      coordinator: runtimeCoordinator,
    });
    const orchestrationAdapter = yield* makeAcpAdapterV2({
      instanceId,
      selfInvocation,
      continuationRequests,
      flavor: makeMiniMaxFlavor({
        command,
        env: processEnvironment,
        settings: effectiveConfig,
        verifyBilling,
        onSignedOut: refreshAccount,
        onSessionConfigurationUpdate: liveHooks.onSessionConfigurationUpdate,
        onAvailableCommandsUpdate: liveHooks.onAvailableCommandsUpdate,
      }),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: "Failed to build the MiniMax Code orchestration adapter.",
            cause,
          }),
      ),
    );

    return {
      instanceId,
      driverKind: DRIVER_KIND,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      auth,
      snapshot,
      ...(base.snapshotForRouting === undefined
        ? {}
        : {
            snapshotForRouting: (cwd) =>
              base.snapshotForRouting!(cwd).pipe(
                Effect.map((current) =>
                  current === undefined ? undefined : wrapSnapshot(current),
                ),
              ),
          }),
      ...(base.invalidateCaches === undefined ? {} : { invalidateCaches: base.invalidateCaches }),
      orchestrationAdapter,
      textGeneration: unsupportedTextGeneration,
      ...(base.acpSessionManagement === undefined
        ? {}
        : { acpSessionManagement: base.acpSessionManagement }),
    } satisfies ProviderInstance;
  }),
};
