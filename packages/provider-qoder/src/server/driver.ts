import { ProviderDriverKind, type ServerProvider, TextGenerationError } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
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
import { withUsageAccess } from "@t3tools/provider-core/server/usageLimits";

import { QoderSettings } from "../settings.ts";
import { makeQoderAccountReader, readQoderControlReport } from "./account.ts";
import { makeQoderRecorder, qoderUsageReader } from "./history.ts";
import { type QoderAdapterV2DriverEnv, makeQoderAdapterV2Driver } from "./adapter.ts";
import { makeQoderModelCatalog, qoderModelsFromSession } from "./catalog.ts";
import { resolveQoderExecutable } from "./executable.ts";
import { buildInitialQoderProviderSnapshot, checkQoderProviderStatus } from "./status.ts";

const DRIVER_KIND = ProviderDriverKind.make("qoder");
const decodeQoderSettings = Schema.decodeSync(QoderSettings);

// Qoder updates itself (`qodercli update`); Tess's managed copy is replaced by Tess.
const MAINTENANCE = makeManualOnlyProviderMaintenanceCapabilities({
  provider: DRIVER_KIND,
  packageName: null,
  manualCommand: "qodercli update",
});

const unsupportedTextGeneration: ProviderTextGeneration = (() => {
  const unsupported = (operation: string) =>
    Effect.fail(
      new TextGenerationError({
        operation,
        detail: "Qoder does not provide application text generation.",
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

export type QoderDriverEnv =
  | QoderAdapterV2DriverEnv
  | ChildProcessSpawner.ChildProcessSpawner
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | Path.Path
  | ProviderHost.ProviderHost;

export const QoderDriver: ProviderDriver<QoderSettings, QoderDriverEnv, Path.Path> = {
  driverKind: DRIVER_KIND,
  metadata: {
    displayName: "Qoder",
    supportsMultipleInstances: true,
  },
  configSchema: QoderSettings,
  usage: qoderUsageReader,
  defaultConfig: (): QoderSettings => decodeQoderSettings({}),
  create: Effect.fn("QoderDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    usageAccess,
    config,
  }) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const host = yield* ProviderHost.ProviderHost;
    const home = yield* HostProcess.HomeDirectory;
    const processEnv = yield* mergeProviderInstanceEnvironment(
      environment,
      yield* HostProcess.Environment,
    );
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
    } satisfies QoderSettings;
    const command = yield* resolveQoderExecutable({
      settings: effectiveConfig,
      baseDir: host.paths.baseDir,
      home,
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );

    const catalog = yield* makeQoderModelCatalog(effectiveConfig);
    const catalogChanges = yield* Effect.acquireRelease(PubSub.sliding<void>(1), PubSub.shutdown);
    const publishCatalogChange = PubSub.publish(catalogChanges, undefined).pipe(Effect.asVoid);

    const account = yield* makeQoderAccountReader({
      readReport: readQoderControlReport({
        command,
        environment: processEnv,
        includeUsage: true,
      }),
      readModelsReport: readQoderControlReport({
        command,
        environment: processEnv,
        includeUsage: false,
      }),
    });
    // Quota reads require usage access; the live model catalog (multipliers and promotions) does not.
    const canReadUsage = usageAccess ?? Effect.succeed(false);
    const checkUsageLimits = withUsageAccess(
      canReadUsage,
      account.read.pipe(
        Effect.tap((report) =>
          catalog.setReported(report.models).pipe(Effect.andThen(publishCatalogChange)),
        ),
        Effect.map((report) => report.usageLimits),
      ),
    );
    const refreshLiveModels = account.readModels.pipe(
      Effect.tap((models) =>
        models.length === 0
          ? Effect.void
          : catalog.setReported(models).pipe(Effect.andThen(publishCatalogChange)),
      ),
      Effect.asVoid,
    );

    const setLogin = Effect.fnUntraced(function* (login: string | undefined) {
      const changed = yield* account.setLogin(login);
      if (changed || login === undefined) yield* catalog.reset;
      return changed;
    });
    const limitsForStatus = Effect.fnUntraced(function* (login: string) {
      const changed = yield* setLogin(login);
      const limits = yield* checkUsageLimits;
      if (limits.needsUsageAccess) {
        yield* refreshLiveModels;
      }
      // A failed probe normally retains the old windows, but they belong to another login here.
      return changed && limits.unavailable?.reason === "probeFailed" ? undefined : limits;
    });
    const checkProvider = checkQoderProviderStatus(
      effectiveConfig,
      command,
      processEnv,
      limitsForStatus,
      catalog.setListed,
    ).pipe(
      Effect.map(stampIdentity),
      Effect.flatMap(
        Effect.fnUntraced(function* (provider: ServerProvider) {
          if (!provider.enabled || provider.auth.status === "unauthenticated") {
            yield* setLogin(undefined);
            return provider;
          }
          if (provider.auth.status !== "unknown") return provider;
          // A timed-out status check is not a sign-out. Keep the original reading and timestamp.
          if (!(yield* canReadUsage)) {
            return provider;
          }
          const cached = yield* account.lastLimits;
          return cached ? { ...provider, usageLimits: cached } : provider;
        }),
      ),
      Effect.flatMap((provider: ServerProvider) => catalog.apply(provider)),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );

    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
    const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<QoderSettings>>({
      resolveMaintenance: () => Effect.succeed(MAINTENANCE),
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: (settings) =>
        buildInitialQoderProviderSnapshot(settings.provider).pipe(
          Effect.map(stampIdentity),
          Effect.flatMap((provider: ServerProvider) => catalog.apply(provider)),
        ),
      checkProvider,
      ...(effectiveConfig.enabled
        ? { checkUsageLimits, invalidateUsageCache: account.invalidate }
        : {}),
      enrichSnapshot: ({ getSnapshot, publishSnapshot }) =>
        Stream.fromPubSub(catalogChanges).pipe(
          Stream.mapEffect(() =>
            getSnapshot.pipe(Effect.flatMap(catalog.apply), Effect.flatMap(publishSnapshot)),
          ),
          Stream.runDrain,
        ),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            // The cause keeps the failure; the detail reaches the snapshot, so it stays fixed.
            detail: "Failed to build Qoder snapshot.",
            cause,
          }),
      ),
    );

    const learnSessionModels = Effect.fn("QoderDriver.learnSessionModels")(function* (
      configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>,
      _modeState: unknown,
      modelState: EffectAcpSchema.SessionModelState | null | undefined,
    ) {
      const checkedAt = DateTime.formatIso(yield* DateTime.now);
      const changed = yield* catalog.learnSession(
        qoderModelsFromSession(configOptions, modelState, checkedAt),
      );
      if (changed) yield* publishCatalogChange;
    });

    const orchestrationAdapter = yield* makeQoderAdapterV2Driver({
      command,
      onSessionConfigurationUpdate: learnSessionModels,
      onPromptUsage: makeQoderRecorder({
        path,
        fileSystem,
        stateDir: host.paths.stateDir,
        instanceId,
        allowed: usageAccess ?? Effect.succeed(false),
      }),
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
              detail: "Failed to build Qoder orchestration adapter.",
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
      orchestrationAdapter,
      textGeneration: unsupportedTextGeneration,
    } satisfies ProviderInstance;
  }),
};
