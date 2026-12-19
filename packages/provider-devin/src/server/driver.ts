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
  withDevinModelCatalogForSnapshot,
  type DevinLiveConfiguration,
  type DevinModelCatalogState,
  type DevinNativeCatalog,
} from "./devinModelDiscovery.ts";
import { probeDevinLiveConfiguration, probeDevinNativeCatalog } from "./devinProbe.ts";
import {
  buildInitialDevinProviderSnapshot,
  checkDevinProviderStatusWithCredentials,
  detectDevinCredentialIdentity,
} from "./status.ts";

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

export interface DevinCatalogProbeController {
  /** Applies a conclusive credential observation; inconclusive status leaves the catalog bound. */
  readonly observeCredential: (input: {
    readonly authStatus: ServerProvider["auth"]["status"];
    readonly credentialIdentity: string | null | undefined;
  }) => Effect.Effect<void>;
  /** Rebinds the catalog to the current private credential identity. */
  readonly bindCredential: (identity: string | null) => Effect.Effect<void>;
  /** Drops the catalog and probe cache when the user signs out. */
  readonly clearForSignedOut: Effect.Effect<void>;
  /** Forces the next enrichment pass to probe even inside the TTL. */
  readonly requestExplicitRefresh: Effect.Effect<void>;
  readonly probeIfNeeded: <R, E1, E2, E3>(input: {
    readonly snapshot: Pick<ServerProvider, "installed" | "auth">;
    readonly probeKey: string;
    readonly probeNative: Effect.Effect<DevinNativeCatalog | undefined, E1, R>;
    readonly probeLive: Effect.Effect<ReadonlyArray<DevinLiveConfiguration>, E2, R>;
    readonly publishCurrent: Effect.Effect<void, E3, R>;
  }) => Effect.Effect<boolean, never, R>;
}

export const makeDevinCatalogProbeController = Effect.fn("DevinDriver.makeCatalogProbeController")(
  function* (input: {
    readonly modelCatalog: {
      readonly refreshNative: (
        catalog: DevinNativeCatalog,
        credentialIdentity?: string | null,
      ) => Effect.Effect<void>;
      readonly learn: (
        configuration: DevinLiveConfiguration,
        session?: string,
        credentialIdentity?: string | null,
      ) => Effect.Effect<void>;
      readonly beginSession: () => string;
      readonly ensureCredential: (identity: string | null) => Effect.Effect<boolean>;
      readonly clear: () => Effect.Effect<void>;
    };
    readonly ttlMs: number;
    readonly initialCredentialIdentity: string | null;
  }) {
    const lastProbeRef = yield* Ref.make<{
      readonly key: string;
      readonly atMs: number;
      readonly generation: number;
    } | null>(null);
    const explicitRefreshRef = yield* Ref.make(0);
    const credentialIdentityRef = yield* Ref.make<string | null>(input.initialCredentialIdentity);
    const accountEpochRef = yield* Ref.make(0);

    const bindCredential = Effect.fn("DevinDriver.bindCredential")(function* (
      identity: string | null,
    ) {
      const changed = yield* input.modelCatalog.ensureCredential(identity);
      yield* Ref.set(credentialIdentityRef, identity);
      if (changed) {
        yield* Ref.update(accountEpochRef, (epoch) => epoch + 1);
        yield* Ref.set(lastProbeRef, null);
      }
    });
    const clearForSignedOut = Effect.gen(function* () {
      const previousIdentity = yield* Ref.get(credentialIdentityRef);
      const previousProbe = yield* Ref.get(lastProbeRef);
      const changed = yield* input.modelCatalog.ensureCredential(null);
      yield* input.modelCatalog.clear();
      yield* Ref.set(credentialIdentityRef, null);
      if (changed || previousIdentity !== null || previousProbe !== null) {
        yield* Ref.update(accountEpochRef, (epoch) => epoch + 1);
        yield* Ref.set(lastProbeRef, null);
      }
    });
    const observeCredential = Effect.fn("DevinDriver.observeCredential")(function* (input: {
      readonly authStatus: ServerProvider["auth"]["status"];
      readonly credentialIdentity: string | null | undefined;
    }) {
      if (input.authStatus === "unauthenticated") return yield* clearForSignedOut;
      if (input.authStatus === "authenticated" && typeof input.credentialIdentity === "string") {
        return yield* bindCredential(input.credentialIdentity);
      }
      // Failed or skipped version/auth reads cannot prove the account changed; keep the bound
      // catalog for a later conclusive check rather than replacing it with an empty one.
    });
    const requestExplicitRefresh = Ref.update(explicitRefreshRef, (value) => value + 1).pipe(
      Effect.asVoid,
    );
    const probeIfNeeded = Effect.fn("DevinDriver.probeIfNeeded")(function* <R, E1, E2, E3>(params: {
      readonly snapshot: Pick<ServerProvider, "installed" | "auth">;
      readonly probeKey: string;
      readonly probeNative: Effect.Effect<DevinNativeCatalog | undefined, E1, R>;
      readonly probeLive: Effect.Effect<ReadonlyArray<DevinLiveConfiguration>, E2, R>;
      readonly publishCurrent: Effect.Effect<void, E3, R>;
    }): Effect.fn.Return<boolean, never, R> {
      const identity = yield* Ref.get(credentialIdentityRef);
      const probeKey = `${params.probeKey}\0${identity ?? ""}`;
      const generation = yield* Ref.get(explicitRefreshRef);
      const epoch = yield* Ref.get(accountEpochRef);
      const stillCurrent = Ref.get(accountEpochRef).pipe(
        Effect.map((current) => current === epoch),
      );
      const nowMs = yield* Clock.currentTimeMillis;
      const previous = yield* Ref.get(lastProbeRef);
      const shouldProbe =
        params.snapshot.installed &&
        params.snapshot.auth.status === "authenticated" &&
        (previous === null ||
          previous.key !== probeKey ||
          previous.generation !== generation ||
          nowMs - previous.atMs >= input.ttlMs);
      if (!shouldProbe) return false;
      yield* Effect.withSpan("DevinDriver.probeCatalog")(
        Effect.gen(function* () {
          yield* params.probeNative.pipe(
            Effect.flatMap((catalog) =>
              catalog === undefined
                ? Effect.void
                : Effect.gen(function* () {
                    if (!(yield* stillCurrent)) return;
                    yield* input.modelCatalog.refreshNative(catalog, identity);
                    yield* params.publishCurrent;
                  }),
            ),
            Effect.ignoreCause({ log: true }),
          );
          const liveApplied = yield* Ref.make(false);
          yield* Effect.gen(function* () {
            if (!(yield* stillCurrent)) return;
            const session = input.modelCatalog.beginSession();
            const configurations = yield* params.probeLive;
            if (!(yield* stillCurrent)) return;
            yield* Effect.forEach(
              configurations,
              (configuration) => input.modelCatalog.learn(configuration, session, identity),
              { discard: true },
            );
            yield* Ref.set(liveApplied, true);
          }).pipe(Effect.ignoreCause({ log: true }));
          if (!(yield* Ref.get(liveApplied))) return;
          if (!(yield* stillCurrent)) return;
          const completedMs = yield* Clock.currentTimeMillis;
          yield* Ref.set(lastProbeRef, { key: probeKey, atMs: completedMs, generation });
          yield* params.publishCurrent.pipe(Effect.ignoreCause({ log: true }));
        }),
      );
      return true;
    });

    return {
      observeCredential,
      bindCredential,
      clearForSignedOut,
      requestExplicitRefresh,
      probeIfNeeded,
    } satisfies DevinCatalogProbeController;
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
    const initialCredentialIdentity = yield* detectDevinCredentialIdentity(
      effectiveConfig,
      processEnv,
      executable.command,
    );
    const initialBoundIdentity = initialCredentialIdentity ?? null;
    const modelCatalog = yield* makeDevinModelCatalogStore({
      cacheDir: host.paths.providerStatusCacheDir,
      instanceId,
      settings: effectiveConfig,
      credentialIdentity: initialBoundIdentity,
    });
    const catalogChanges = yield* Effect.acquireRelease(PubSub.sliding<void>(1), PubSub.shutdown);
    const publishCatalogChange = PubSub.publish(catalogChanges, undefined).pipe(Effect.asVoid);
    const DEVIN_PROBE_TTL_MS = 5 * 60_000;
    const probeController = yield* makeDevinCatalogProbeController({
      modelCatalog,
      ttlMs: DEVIN_PROBE_TTL_MS,
      initialCredentialIdentity: initialBoundIdentity,
    });
    const applyModelCatalog = Effect.fnUntraced(function* (provider: ServerProvider) {
      return withDevinModelCatalogForSnapshot(
        provider,
        yield* modelCatalog.get,
        effectiveConfig.customModels,
      );
    });
    const checkProvider = checkDevinProviderStatusWithCredentials(effectiveConfig, processEnv).pipe(
      Effect.tap(({ snapshot, credentialIdentity }) =>
        probeController.observeCredential({
          authStatus: snapshot.auth.status,
          credentialIdentity,
        }),
      ),
      Effect.map(({ snapshot }) => snapshot),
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
        yield* probeController
          .probeIfNeeded({
            snapshot,
            probeKey,
            probeNative: probeDevinNativeCatalog(probeInput),
            probeLive: probeDevinLiveConfiguration(probeInput),
            publishCurrent,
          })
          .pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provideService(SecureRandom.SecureRandom, random),
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(Path.Path, path),
          );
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
      snapshot: {
        ...snapshot,
        refresh: probeController.requestExplicitRefresh.pipe(Effect.andThen(snapshot.refresh)),
      },
      snapshotForRouting: Effect.fn("DevinDriver.snapshotForRouting")(function* (cwd) {
        const account = yield* checkProvider;
        if (!account.installed || account.auth.status !== "authenticated") return account;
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
