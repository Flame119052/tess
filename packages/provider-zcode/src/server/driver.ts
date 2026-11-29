import { TextGenerationError } from "@t3tools/contracts";
import { ZCodeSettings } from "../settings.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Digest from "effect/crypto/Digest";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@t3tools/provider-core/server/snapshotSettings";
import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";
import {
  ZCODE_PROVIDER,
  makeZCodeAdapterV2Driver,
  type ZCodeAdapterV2DriverEnv,
  type ZCodeAdapterV2Options,
} from "./adapter.ts";
import { buildInitialZCodeProviderSnapshot, checkZCodeProviderStatus } from "./status.ts";
import { makeZCodeUsageLimitsReader } from "./zcodeUsageLimits.ts";
import { clearZCodeUsageDatabaseCache, zcodeUsageReader } from "./zcodeUsageScan.ts";
import {
  makeZCodeLearnedModelStore,
  normalizeZCodeLiveConfiguration,
  withZCodeLearnedModels,
  zcodeCurrentModelOptions,
  zcodeLiveCatalogKey,
  zcodeSharedOptions,
  type ZCodeLiveConfiguration,
} from "./zcodeLiveModels.ts";

const decodeZCodeSettings = Schema.decodeSync(ZCodeSettings);
const MAINTENANCE = makeManualOnlyProviderMaintenanceCapabilities({
  provider: ZCODE_PROVIDER,
  packageName: "zcode-acp-server",
  manualCommand: "npm install -g zcode-acp-server",
});

const unsupportedTextGeneration: ProviderTextGeneration = (() => {
  const unsupported = (operation: string) =>
    Effect.fail(
      new TextGenerationError({
        operation,
        detail: "ZCode does not provide application text generation.",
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

export type ZCodeDriverEnv =
  | ZCodeAdapterV2DriverEnv
  | ChildProcessSpawner.ChildProcessSpawner
  | SecureRandom.SecureRandom
  | Digest.Digest
  | FileSystem.FileSystem
  | Path.Path
  | ProviderHost.ProviderHost;

export const ZCodeDriver: ProviderDriver<ZCodeSettings, ZCodeDriverEnv> = {
  driverKind: ZCODE_PROVIDER,
  metadata: {
    displayName: "ZCode",
    supportsMultipleInstances: true,
  },
  configSchema: ZCodeSettings,
  defaultConfig: (): ZCodeSettings => decodeZCodeSettings({}),
  usage: zcodeUsageReader,
  create: Effect.fn("ZCodeDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    config,
  }) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fileSystem = yield* FileSystem.FileSystem;
    const pathService = yield* Path.Path;
    const processEnv = yield* mergeProviderInstanceEnvironment(
      environment,
      yield* HostProcess.Environment,
    );
    const hostHome = yield* HostProcess.HomeDirectory;
    const home = processEnv.HOME?.trim() || processEnv.USERPROFILE?.trim() || hostHome;
    const continuationIdentity = defaultProviderContinuationIdentity({
      driverKind: ZCODE_PROVIDER,
      instanceId,
    });
    const stampIdentity = withInstanceIdentity({
      instanceId,
      driverKind: ZCODE_PROVIDER,
      displayName,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    });
    const effectiveConfig = {
      ...config,
      enabled,
      binaryPath: expandHomePath(config.binaryPath, home),
    } satisfies ZCodeSettings;
    const host = yield* ProviderHost.ProviderHost;
    const learnedModels = yield* makeZCodeLearnedModelStore({
      cacheDir: host.paths.providerStatusCacheDir,
      instanceId,
      settings: effectiveConfig,
    });
    const liveConfigurations = yield* PubSub.unbounded<ZCodeLiveConfiguration>();
    const publishLiveConfiguration = Effect.fn("ZCodeDriver.publishLiveConfiguration")(function* (
      configuration: ZCodeLiveConfiguration,
    ) {
      if (configuration.models.length > 0) {
        yield* learnedModels.learnCatalog(configuration.models);
      }
      const reported = zcodeCurrentModelOptions(configuration);
      if (reported !== undefined) {
        yield* learnedModels.learnOptions(reported.modelId, reported.options, "live");
      }
      yield* learnedModels.learnSharedOptions(zcodeSharedOptions(configuration), "live");
      yield* PubSub.publish(liveConfigurations, configuration);
    });
    const onSessionConfigurationUpdate: NonNullable<
      ZCodeAdapterV2Options["onSessionConfigurationUpdate"]
    > = (configOptions, modeState, modelState, updateOptions) => {
      const normalized = normalizeZCodeLiveConfiguration(configOptions, modeState, modelState);
      const catalogKey = zcodeLiveCatalogKey(normalized);
      const includeCatalog = catalogKey.length > 0 && catalogKey !== updateOptions?.lastCatalogKey;
      const published = includeCatalog ? normalized : { ...normalized, models: [] };
      return publishLiveConfiguration(published).pipe(
        Effect.as(catalogKey.length > 0 ? catalogKey : null),
      );
    };
    const usageLimits = yield* makeZCodeUsageLimitsReader(processEnv, { home }).pipe(
      Effect.provide(FetchHttpClient.layer),
    );
    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
    const statusProbe = checkZCodeProviderStatus(effectiveConfig, processEnv, home).pipe(
      // @effect-diagnostics-next-line flatMapConditionalToFilterOrFail:off - the unauthenticated branch passes the provider through rather than failing.
      Effect.flatMap((provider) =>
        provider.enabled && provider.installed && provider.auth.status === "authenticated"
          ? Effect.map(usageLimits.read, (limits) => ({ ...provider, usageLimits: limits }))
          : Effect.succeed(provider),
      ),
      Effect.flatMap((provider) =>
        learnedModels.setVersion(provider.version).pipe(
          Effect.flatMap(() => learnedModels.get),
          Effect.map((learned) =>
            withZCodeLearnedModels(provider, learned, effectiveConfig.customModels),
          ),
        ),
      ),
      Effect.map(stampIdentity),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, pathService),
    );
    const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<ZCodeSettings>>({
      resolveMaintenance: () => Effect.succeed(MAINTENANCE),
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: (settings) =>
        buildInitialZCodeProviderSnapshot(settings.provider).pipe(Effect.map(stampIdentity)),
      checkProvider: statusProbe,
      ...(effectiveConfig.enabled ? { checkUsageLimits: usageLimits.read } : {}),
      invalidateUsageCache: usageLimits.invalidate,
      enrichSnapshot: ({ getSnapshot, publishSnapshot }) =>
        Effect.scoped(
          Effect.gen(function* () {
            const publishLearnedSnapshot = Effect.fnUntraced(function* () {
              const [current, learned] = yield* Effect.all([getSnapshot, learnedModels.get]);
              yield* publishSnapshot(
                withZCodeLearnedModels(current, learned, effectiveConfig.customModels),
              );
            });
            yield* publishLearnedSnapshot();
            const subscription = yield* PubSub.subscribe(liveConfigurations);
            yield* Stream.fromSubscription(subscription).pipe(
              Stream.runForEach(() => publishLearnedSnapshot()),
            );
          }),
        ),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: ZCODE_PROVIDER,
            instanceId,
            detail: "Failed to build the ZCode provider snapshot.",
            cause,
          }),
      ),
    );

    const orchestrationAdapter = yield* makeZCodeAdapterV2Driver({
      onSessionConfigurationUpdate,
    })
      .create({
        instanceId,
        displayName,
        accentColor,
        environment,
        enabled,
        config: effectiveConfig,
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new ProviderDriverError({
              driver: ZCODE_PROVIDER,
              instanceId,
              detail: "Failed to build the ZCode orchestration adapter.",
              cause,
            }),
        ),
      );

    return {
      instanceId,
      driverKind: ZCODE_PROVIDER,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      snapshot,
      orchestrationAdapter,
      textGeneration: unsupportedTextGeneration,
      invalidateCaches: Effect.all(
        [usageLimits.invalidate, Effect.sync(clearZCodeUsageDatabaseCache)],
        {
          discard: true,
        },
      ),
    } satisfies ProviderInstance;
  }),
};
