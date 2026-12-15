import { ProviderDriverKind, type ServerProvider } from "@t3tools/contracts";
import { MuseSettings } from "../settings.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Semaphore from "effect/Semaphore";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import { makeMuseTextGeneration } from "./textGeneration.ts";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import { makeMuseAdapterV2 } from "./adapter.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { checkMuseProviderStatus, makePendingMuseProvider, museCatalogStatus } from "./status.ts";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import type { ProviderUsageLimitsReport } from "@t3tools/provider-core/server/snapshot";
import { makeUsageLimits } from "@t3tools/provider-core/server/usageLimits";
import { enrichMuseSnapshot, latestMuseVersion, museMaintenance } from "./maintenance.ts";
import { makeMuseEnvironment } from "./sdk.ts";
import { museUsageReader } from "./usage.ts";
import { museCurrentUsageWindows, museUsageRefreshDue, museWaitUntil } from "./usageLimits.ts";
import { resolveMuseBinary } from "./managedBinary.ts";
import type * as MuseUsageHome from "./MuseUsageHome.ts";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import {
  makeCachedProviderMaintenanceResolution,
  resolveProviderMaintenanceCapabilitiesEffect,
} from "@t3tools/provider-core/server/maintenanceResolver";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@t3tools/provider-core/server/snapshotSettings";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";

const DRIVER_KIND = ProviderDriverKind.make("muse");
const decodeMuseSettings = Schema.decodeSync(MuseSettings);

export type MuseDriverEnv =
  | IdAllocator.IdAllocatorV2
  | McpProviderSessions.McpProviderSessions
  | ProviderHost.ProviderHost
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | HttpClient.HttpClient
  | ProviderLatestVersions.ProviderLatestVersions
  | Path.Path
  | ProviderEventLoggers.ProviderEventLoggers;

export const MuseDriver: ProviderDriver<
  MuseSettings,
  MuseDriverEnv,
  Path.Path | MuseUsageHome.MuseUsageHome | FileSystem.FileSystem
> = {
  driverKind: DRIVER_KIND,
  metadata: { displayName: "Muse Code", supportsMultipleInstances: true },
  usage: museUsageReader,
  configSchema: MuseSettings,
  defaultConfig: () => decodeMuseSettings({}),
  create: Effect.fn("MuseDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    usageAccess = Effect.succeed(false),
    enabled,
    config,
  }) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const httpClient = yield* HttpClient.HttpClient;
    const latestVersions = yield* ProviderLatestVersions.ProviderLatestVersions;
    const host = yield* ProviderHost.ProviderHost;
    const eventLoggers = yield* ProviderEventLoggers.ProviderEventLoggers;
    const { cwd } = host.paths;
    const continuationRequests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
    const hostEnvironment = yield* HostProcess.Environment;
    // Drop an inherited META_API_KEY so Muse uses its login; an instance value still wins.
    const processEnvironment = yield* mergeProviderInstanceEnvironment(
      environment,
      makeMuseEnvironment(hostEnvironment),
    );
    const binaryPath = yield* resolveMuseBinary(
      expandHomePath(config.binaryPath, yield* HostProcess.HomeDirectory),
      processEnvironment,
      host.paths.baseDir,
    );
    const effectiveConfig = {
      ...config,
      enabled,
      binaryPath,
    } satisfies MuseSettings;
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
    const latestUsage = yield* SubscriptionRef.make<
      (ProviderUsageLimitsReport & { readonly passive?: true }) | undefined
    >(undefined);
    const usagePermit = yield* Semaphore.make(1);
    const usageRefreshPermit = yield* Semaphore.make(1);
    const withLatestUsage = (checked: ServerProvider) =>
      usagePermit.withPermits(1)(
        Effect.gen(function* () {
          const report = yield* SubscriptionRef.get(latestUsage);
          const signedOut = checked.auth.status === "unauthenticated";
          const revoked =
            (report?.passive ||
              checked.usageLimits !== undefined ||
              checked.auth.status !== "unknown") &&
            !(yield* usageAccess);
          const provider = revoked
            ? {
                ...checked,
                ...(signedOut
                  ? { message: undefined, ...museCatalogStatus(checked.models.length) }
                  : {}),
                auth: { status: "unknown" as const },
                usageLimits: undefined,
              }
            : checked;
          if (signedOut || (revoked && report?.passive)) {
            yield* SubscriptionRef.set(latestUsage, undefined);
            return provider;
          }
          const reading = provider.usageLimits;
          // A launcher reread cannot supersede a turn report from the same instant.
          const newest =
            reading !== undefined &&
            reading.windows.length > 0 &&
            (!report ||
              Date.parse(reading.checkedAt) > Date.parse(report.checkedAt) ||
              (report.passive && reading.checkedAt === report.checkedAt))
              ? {
                  checkedAt: reading.checkedAt,
                  windows: reading.windows,
                  ...(provider.auth.label ? { authLabel: provider.auth.label } : {}),
                }
              : report;
          // A reading from before its window reset no longer describes the current allowance.
          // Drop the ended windows before they reach the snapshot or the passive cache.
          const windows =
            newest === undefined
              ? undefined
              : museCurrentUsageWindows(newest.windows, yield* Clock.currentTimeMillis);
          if (newest === undefined || windows === undefined) {
            yield* SubscriptionRef.set(latestUsage, undefined);
            return reading === undefined ? provider : { ...provider, usageLimits: undefined };
          }
          // Keep a turn report's origin: only launcher-file reads become the passive reading
          // that usage access can drop. Trimming an ended window must not change that.
          const passive = newest === report ? report?.passive === true : true;
          yield* SubscriptionRef.set(latestUsage, {
            ...(passive ? { passive: true as const } : {}),
            checkedAt: newest.checkedAt,
            windows,
            ...(newest.authLabel ? { authLabel: newest.authLabel } : {}),
          });
          // A cached plan label cannot dress up an unverified sign-in.
          const authLabel = provider.auth.status === "authenticated" ? newest.authLabel : undefined;
          return {
            ...provider,
            ...(authLabel ? { auth: { ...provider.auth, label: authLabel } } : {}),
            usageLimits: makeUsageLimits({ checkedAt: newest.checkedAt, windows }),
          };
        }),
      );
    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
    const resolveInstallation = yield* makeCachedProviderMaintenanceResolution(
      resolveProviderMaintenanceCapabilitiesEffect(museMaintenance, {
        binaryPath: effectiveConfig.binaryPath,
        env: processEnvironment,
        npmCacheDir: path.join(host.paths.providerStatusCacheDir, "npm"),
      }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      ),
    );
    const resolveMaintenance = Effect.fn("MuseDriver.resolveMaintenance")(function* (options?: {
      readonly fresh?: boolean;
    }) {
      const capabilities = yield* resolveInstallation(options);
      // The maintenance runner requests fresh capabilities around an explicit update
      // and needs the native target version to verify that the command actually upgraded.
      const latestVersion =
        options?.fresh && !capabilities.lookupLatestVersion
          ? yield* latestMuseVersion(processEnvironment, { fresh: true }).pipe(
              Effect.provideService(HttpClient.HttpClient, httpClient),
              Effect.provideService(ProviderLatestVersions.ProviderLatestVersions, latestVersions),
            )
          : undefined;
      return latestVersion !== undefined ? { ...capabilities, latestVersion } : capabilities;
    });
    const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<MuseSettings>>({
      // Status refresh respects update checks; explicit updates use the resolver below.
      resolveMaintenance: (options) =>
        host.settings.get.pipe(
          Effect.orDie,
          Effect.flatMap((settings) =>
            settings.enableProviderUpdateChecks
              ? resolveMaintenance(options)
              : resolveInstallation(options),
          ),
        ),
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: (settings) =>
        makePendingMuseProvider(settings.provider).pipe(Effect.map(stampIdentity)),
      checkProvider: checkMuseProviderStatus(
        effectiveConfig,
        processEnvironment,
        cwd,
        undefined,
        usageAccess,
      ).pipe(
        Effect.map(stampIdentity),
        Effect.flatMap(withLatestUsage),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      ),
      awaitEnrichmentOnRefresh: true,
      enrichSnapshot: ({ settings, snapshot: currentSnapshot, publishSnapshot }) =>
        resolveMaintenance().pipe(
          Effect.flatMap((maintenanceCapabilities) =>
            enrichMuseSnapshot({
              snapshot: currentSnapshot,
              maintenanceCapabilities,
              enableProviderUpdateChecks: settings.enableProviderUpdateChecks,
              environment: processEnvironment,
            }),
          ),
          Effect.provideService(HttpClient.HttpClient, httpClient),
          Effect.provideService(ProviderLatestVersions.ProviderLatestVersions, latestVersions),
          Effect.flatMap(publishSnapshot),
        ),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: "Failed to build Muse Code snapshot.",
            cause,
          }),
      ),
    );
    const modelCatalog = snapshot.getSnapshot.pipe(Effect.map((current) => current.models));
    const orchestrationAdapter = yield* makeMuseAdapterV2({
      instanceId,
      settings: effectiveConfig,
      environment: processEnvironment,
      modelCatalog,
      ...(eventLoggers.native ? { nativeEventLogger: eventLoggers.native } : {}),
      continuationRequests,
      onUsageLimits: (report) =>
        usagePermit.withPermits(1)(
          Effect.gen(function* () {
            if ((yield* snapshot.getSnapshot).auth.status === "unauthenticated") return;
            const previous = yield* SubscriptionRef.get(latestUsage);
            if (previous && Date.parse(report.checkedAt) < Date.parse(previous.checkedAt)) return;
            yield* SubscriptionRef.set(latestUsage, report);
            yield* snapshot.applyUsageLimits({ ...report, complete: true });
          }),
        ),
    });
    // Keep the original reset times for the next on-demand refresh. An open Usage
    // page can drop an ended window without waking the launcher or guessing a refill.
    const getSnapshot = Effect.gen(function* () {
      const current = yield* snapshot.getSnapshot;
      const usage = current.usageLimits;
      if (!usage) return current;
      const now = yield* Clock.currentTimeMillis;
      if (!museUsageRefreshDue(usage, now)) return current;
      const windows = museCurrentUsageWindows(usage.windows, now);
      return { ...current, usageLimits: windows ? { ...usage, windows } : undefined };
    });
    const resets = SubscriptionRef.changes(latestUsage).pipe(
      Stream.switchMap((report) => {
        const times = report?.windows
          .map((window) => Date.parse(window.resetsAt ?? ""))
          .filter(Number.isFinite)
          .sort((a, b) => a - b);
        return Stream.fromIterable(new Set(times)).pipe(Stream.mapEffect(museWaitUntil));
      }),
    );
    const textGeneration = yield* makeMuseTextGeneration(effectiveConfig, {
      environment: processEnvironment,
      modelCatalog,
    });
    return {
      instanceId,
      driverKind: DRIVER_KIND,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      snapshot: {
        ...snapshot,
        getSnapshot,
        streamChanges: Stream.merge(snapshot.streamChanges, resets).pipe(
          Stream.mapEffect(() => getSnapshot),
        ),
        resolveMaintenance,
        refreshUsage: ({ fresh = false } = {}) =>
          fresh
            ? Effect.asVoid(snapshot.refresh)
            : // Automatic refreshes read only when the last reading has a window that reset.
              // Concurrent callers share one read because each rechecks after the first ends.
              usageRefreshPermit.withPermits(1)(
                Effect.gen(function* () {
                  const current = yield* snapshot.getSnapshot;
                  if (!museUsageRefreshDue(current.usageLimits, yield* Clock.currentTimeMillis))
                    return;
                  yield* snapshot.refresh;
                }),
              ),
      },
      orchestrationAdapter,
      textGeneration,
    } satisfies ProviderInstance;
  }),
};
