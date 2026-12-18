import { ProviderDriverKind, type ServerProvider, TextGenerationError } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@t3tools/provider-core/server/snapshotSettings";
import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";

import { DevinSettings } from "../settings.ts";
import { type DevinAdapterV2DriverEnv, makeDevinAdapterV2Driver } from "./adapter.ts";
import { DEVIN_POOL_ACCOUNTS_ENV, makeDevinUsageLimitsReader } from "./devinUsageLimits.ts";
import { devinAccountsDirectory, devinHome } from "./credentials.ts";
import { isDevinPoolExecutable, resolveDevinExecutable } from "./executable.ts";
import { devinUsageReader } from "./devinUsageScan.ts";
import {
  makeDevinModelCatalogStore,
  withDevinModelCatalog,
  type DevinLiveConfiguration,
  type DevinModelCatalogState,
} from "./devinModelDiscovery.ts";
import { probeDevinLiveConfiguration, probeDevinNativeCatalog } from "./devinProbe.ts";
import { buildInitialDevinProviderSnapshot, checkDevinProviderStatus } from "./status.ts";

const DRIVER_KIND = ProviderDriverKind.make("devin");
const decodeDevinSettings = Schema.decodeSync(DevinSettings);
export function devinRoutingSnapshot(
  account: ServerProvider,
  state: DevinModelCatalogState,
  report: DevinLiveConfiguration,
  customModels: DevinSettings["customModels"],
) {
  const advertised = new Set(report.models.map((model) => model.id));
  const snapshot = withDevinModelCatalog(
    account,
    {
      ...state,
      models: report.models,
      currentModelId: report.currentModelId,
      selectableModelIds: report.models.map((model) => model.id),
    },
    customModels,
  );
  return { ...snapshot, models: snapshot.models.filter((model) => advertised.has(model.slug)) };
}

export const learnDevinProbeConfigurations = Effect.fn("DevinDriver.learnProbeConfigurations")(
  function* (
    store: {
      readonly learn: (
        configuration: DevinLiveConfiguration,
        session: string,
      ) => Effect.Effect<void>;
    },
    configurations: ReadonlyArray<DevinLiveConfiguration>,
    session: string,
  ) {
    yield* Effect.forEach(configurations, (configuration) => store.learn(configuration, session), {
      discard: true,
    });
  },
);
// Devin updates itself (`devin update`), so T3 offers no one-click update.
const MAINTENANCE = makeManualOnlyProviderMaintenanceCapabilities({
  provider: DRIVER_KIND,
  packageName: null,
  manualCommand: "devin update",
});

const unsupportedTextGeneration: ProviderTextGeneration = (() => {
  const unsupported = (operation: string) =>
    Effect.fail(
      new TextGenerationError({
        operation,
        detail: "Devin does not provide application text generation.",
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

export type DevinDriverEnv =
  | DevinAdapterV2DriverEnv
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | Path.Path
  | ProviderHost.ProviderHost;

export const DevinDriver: ProviderDriver<DevinSettings, DevinDriverEnv> = {
  driverKind: DRIVER_KIND,
  metadata: {
    displayName: "Devin",
    supportsMultipleInstances: true,
  },
  configSchema: DevinSettings,
  defaultConfig: (): DevinSettings => decodeDevinSettings({}),
  usage: devinUsageReader,
  create: Effect.fn("DevinDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    config,
  }) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const random = yield* SecureRandom.SecureRandom;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const processEnv = yield* mergeProviderInstanceEnvironment(
      environment,
      yield* HostProcess.Environment,
    );
    const home = yield* HostProcess.HomeDirectory;
    const host = yield* ProviderHost.ProviderHost;
    const continuationIdentity = defaultProviderContinuationIdentity({
      driverKind: DRIVER_KIND,
      instanceId,
    });
    const stampIdentity = withInstanceIdentity({
      instanceId,
      driverKind: DRIVER_KIND,
      displayName,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    });
    const effectiveConfig = {
      ...config,
      enabled,
      binaryPath: expandHomePath(config.binaryPath, home),
      accountsDirectory: expandHomePath(config.accountsDirectory, home),
    } satisfies DevinSettings;

    const runtimeHome = devinHome(processEnv, home);
    const executable = yield* resolveDevinExecutable(effectiveConfig, runtimeHome);
    const accountsDirectory =
      effectiveConfig.accountsDirectory ||
      (isDevinPoolExecutable(executable.command)
        ? devinAccountsDirectory(undefined, runtimeHome, path)
        : "");
    const usageLimits = yield* makeDevinUsageLimitsReader(
      {
        ...processEnv,
        // Only an instance's own variable selects a pool; an inherited one would leak across instances.
        [DEVIN_POOL_ACCOUNTS_ENV]: environment.some(
          (variable) => variable.name.toUpperCase() === DEVIN_POOL_ACCOUNTS_ENV,
        )
          ? processEnv[DEVIN_POOL_ACCOUNTS_ENV]
          : undefined,
      },
      { accountsDirectory },
    ).pipe(Effect.provide(FetchHttpClient.layer));
    const checkUsageLimits = effectiveConfig.enabled ? usageLimits.read : Effect.undefined;
    const modelCatalog = yield* makeDevinModelCatalogStore({
      cacheDir: host.paths.providerStatusCacheDir,
      instanceId,
      settings: effectiveConfig,
    });
    const catalogChanges = yield* Effect.acquireRelease(PubSub.sliding<void>(1), PubSub.shutdown);
    const publishCatalogChange = PubSub.publish(catalogChanges, undefined).pipe(Effect.asVoid);
    const lastProbeRef = yield* Ref.make<{ readonly key: string; readonly atMs: number } | null>(
      null,
    );
    const DEVIN_PROBE_TTL_MS = 5 * 60_000;
    const applyModelCatalog = Effect.fnUntraced(function* (provider: ServerProvider) {
      return provider.enabled
        ? withDevinModelCatalog(provider, yield* modelCatalog.get, effectiveConfig.customModels)
        : provider;
    });
    const checkProvider = checkDevinProviderStatus(effectiveConfig, processEnv).pipe(
      // Usage is read only once the CLI runs and a sign-in may exist.
      Effect.filterOrElse(
        (provider) =>
          !provider.enabled || !provider.installed || provider.auth.status === "unauthenticated",
        (provider) =>
          Effect.map(usageLimits.read, (limits) => ({ ...provider, usageLimits: limits })),
      ),
      Effect.map(stampIdentity),
      Effect.flatMap(applyModelCatalog),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );

    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
    const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<DevinSettings>>({
      resolveMaintenance: () => Effect.succeed(MAINTENANCE),
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: (settings) =>
        buildInitialDevinProviderSnapshot(settings.provider).pipe(
          Effect.map(stampIdentity),
          Effect.flatMap(applyModelCatalog),
        ),
      checkProvider,
      checkUsageLimits,
      invalidateUsageCache: usageLimits.invalidate,
      enrichSnapshot: Effect.fn("DevinProviderDriver.enrichSnapshot")(function* ({
        snapshot,
        getSnapshot,
        publishSnapshot,
        signalEnriched,
      }) {
        const publishCurrent = Effect.gen(function* () {
          yield* publishSnapshot(yield* applyModelCatalog(yield* getSnapshot));
        });
        const probeInput = {
          settings: effectiveConfig,
          cwd: host.paths.cwd,
          environment: processEnv,
        };
        const probeKey = `${snapshot.version ?? ""}\0${snapshot.auth.status}\0${snapshot.auth.label ?? ""}`;
        const nowMs = yield* Clock.currentTimeMillis;
        const previousProbe = yield* Ref.get(lastProbeRef);
        const shouldProbe =
          snapshot.installed &&
          snapshot.auth.status !== "unauthenticated" &&
          (previousProbe === null ||
            previousProbe.key !== probeKey ||
            nowMs - previousProbe.atMs >= DEVIN_PROBE_TTL_MS);
        if (shouldProbe) {
          const nativeProbe = probeDevinNativeCatalog(probeInput).pipe(
            Effect.tap((catalog) =>
              catalog === undefined
                ? Effect.void
                : modelCatalog.refreshNative(catalog).pipe(Effect.andThen(publishCurrent)),
            ),
            Effect.ignoreCause({ log: true }),
          );
          yield* Effect.withSpan("DevinDriver.probeCatalog")(
            nativeProbe.pipe(
              Effect.andThen(
                Effect.suspend(() => {
                  const session = modelCatalog.beginSession();
                  return probeDevinLiveConfiguration(probeInput).pipe(
                    Effect.tap((configurations) =>
                      learnDevinProbeConfigurations(modelCatalog, configurations, session),
                    ),
                  );
                }),
              ),
              Effect.andThen(
                Clock.currentTimeMillis.pipe(
                  Effect.flatMap((completedMs) =>
                    Ref.set(lastProbeRef, { key: probeKey, atMs: completedMs }),
                  ),
                ),
              ),
              Effect.andThen(publishCurrent),
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
              Effect.provideService(SecureRandom.SecureRandom, random),
              Effect.provideService(FileSystem.FileSystem, fileSystem),
              Effect.provideService(Path.Path, path),
              Effect.ignoreCause({ log: true }),
            ),
          );
        }
        yield* signalEnriched;
        yield* Stream.fromPubSub(catalogChanges).pipe(
          Stream.mapEffect(() => publishCurrent),
          Stream.runDrain,
        );
      }),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            // The cause keeps the failure; the detail reaches the snapshot, so it stays fixed.
            detail: "Failed to build Devin snapshot.",
            cause,
          }),
      ),
    );

    const orchestrationAdapter = yield* makeDevinAdapterV2Driver({
      beginSession: modelCatalog.beginSession,
      onSessionConfigurationUpdate: (configuration, session) =>
        modelCatalog.learn(configuration, session).pipe(Effect.andThen(publishCatalogChange)),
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
              driver: DRIVER_KIND,
              instanceId,
              detail: "Failed to build Devin orchestration adapter.",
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
      snapshot,
      snapshotForRouting: Effect.fn("DevinDriver.snapshotForRouting")(function* (cwd) {
        const account = yield* checkProvider;
        if (!account.installed || account.auth.status === "unauthenticated") return account;
        const reports = yield* probeDevinLiveConfiguration({
          settings: effectiveConfig,
          cwd: cwd ?? host.paths.cwd,
          environment: processEnv,
          discoverOptions: false,
        }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(SecureRandom.SecureRandom, random),
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
          Effect.orElseSucceed(() => []),
        );
        const report = reports[0];
        if (!report?.models.length) return undefined;
        return devinRoutingSnapshot(
          account,
          yield* modelCatalog.get,
          report,
          effectiveConfig.customModels,
        );
      }),
      orchestrationAdapter,
      textGeneration: unsupportedTextGeneration,
    } satisfies ProviderInstance;
  }),
};
