import {
  defaultInstanceIdForDriver,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { compareSemverVersions } from "@t3tools/shared/semver";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerActivation from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AntigravityInstallation from "./AntigravityInstallation.ts";
import * as CodexInstallation from "./CodexInstallation.ts";
import * as ProviderMaintenanceRunner from "./providerMaintenanceRunner.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";

const AUTO_UPDATE_SWEEP_INTERVAL = Duration.hours(1);
const AUTO_UPDATE_FAILURE_COOLDOWN_MS = 6 * 60 * 60 * 1_000;

export interface AutoUpdateCandidate {
  readonly driver: ProviderDriverKind;
  readonly instanceId: ProviderInstanceId;
  readonly latestVersion: string;
  /** Null when T3 Code replaces its own install instead of running an installer command. */
  readonly updateCommand: string | null;
}

function chooseRepresentative(
  current: AutoUpdateCandidate | undefined,
  candidate: AutoUpdateCandidate,
): AutoUpdateCandidate {
  if (!current) return candidate;
  const defaultId = defaultInstanceIdForDriver(candidate.driver);
  if (candidate.instanceId === defaultId) return candidate;
  if (current.instanceId === defaultId) return current;
  return current;
}

/**
 * Selects enabled, installed providers that are behind latest, compatible with this T3 release,
 * idle, and updatable through a proven installer. Deduplicates instances sharing a command.
 */
export function selectAutoUpdateCandidates(
  providers: ReadonlyArray<ServerProvider>,
): ReadonlyArray<AutoUpdateCandidate> {
  const byCommand = new Map<string, AutoUpdateCandidate>();
  for (const provider of providers) {
    if (!provider.enabled || !provider.installed) continue;
    // The managed sweep checks for an existing Antigravity install before updating it.
    if (provider.driver === "antigravity") continue;
    if (provider.compatibilityAdvisory?.latestVersionStatus !== "supported") continue;
    const advisory = provider.versionAdvisory;
    if (
      advisory?.status !== "behind_latest" ||
      advisory.canUpdate !== true ||
      advisory.latestVersion === null
    ) {
      continue;
    }
    const updateStatus = provider.updateState?.status;
    if (updateStatus === "queued" || updateStatus === "running") continue;

    // An install T3 Code owns has no command, so its driver alone identifies it.
    const key = `${provider.driver}\0${advisory.updateCommand ?? ""}`;
    const candidate: AutoUpdateCandidate = {
      driver: provider.driver,
      instanceId: provider.instanceId,
      latestVersion: advisory.latestVersion,
      updateCommand: advisory.updateCommand,
    };
    byCommand.set(key, chooseRepresentative(byCommand.get(key), candidate));
  }
  return [...byCommand.values()];
}

export function selectVersionAdvisoryRefreshInstanceIds(
  providers: ReadonlyArray<ServerProvider>,
): ReadonlyArray<ProviderInstanceId> {
  return providers
    .filter(
      (provider) =>
        provider.enabled &&
        provider.installed &&
        (provider.versionAdvisory?.status === "unknown" ||
          provider.versionAdvisory?.status === "current") &&
        provider.updateState?.status !== "queued" &&
        provider.updateState?.status !== "running",
    )
    .map((provider) => provider.instanceId);
}

const managedInstallationActive = (phase: string) =>
  phase === "downloading" || phase === "extracting" || phase === "verifying";

interface AttemptRecord {
  readonly version: string;
  readonly attemptedAt: number;
}

export interface ProviderAutoUpdaterOptions {
  readonly sweepInterval?: Duration.Input;
  readonly failureCooldownMs?: number;
  readonly awaitActivation?: Effect.Effect<void>;
}

export const make = Effect.fn("ProviderAutoUpdater.make")(function* (
  options?: ProviderAutoUpdaterOptions,
) {
  const settings = yield* ServerSettings.ServerSettingsService;
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const maintenanceRunner = yield* ProviderMaintenanceRunner.ProviderMaintenanceRunner;
  const antigravityInstallation = yield* Effect.serviceOption(
    AntigravityInstallation.AntigravityInstallation,
  );
  const codexInstallation = yield* Effect.serviceOption(CodexInstallation.CodexInstallation);
  const serverActivation = yield* ServerActivation.ServerActivation;

  const sweepInterval = options?.sweepInterval ?? AUTO_UPDATE_SWEEP_INTERVAL;
  const failureCooldownMs = options?.failureCooldownMs ?? AUTO_UPDATE_FAILURE_COOLDOWN_MS;
  const awaitActivation = options?.awaitActivation ?? serverActivation ?? Effect.void;

  const attemptsRef = yield* Ref.make(new Map<string, AttemptRecord>());
  const inFlightRef = yield* Ref.make(new Set<string>());
  const autoUpdatesEnabledRef = yield* Ref.make(false);
  const sweepPermit = yield* Semaphore.make(1);

  const shouldAttempt = Effect.fn("ProviderAutoUpdater.shouldAttempt")(function* (
    key: string,
    version: string,
  ) {
    if ((yield* Ref.get(inFlightRef)).has(key)) return false;
    const previous = (yield* Ref.get(attemptsRef)).get(key);
    if (!previous || previous.version !== version) return true;
    const now = yield* Clock.currentTimeMillis;
    return now - previous.attemptedAt >= failureCooldownMs;
  });

  const recordAttempt = (key: string, version: string) =>
    Clock.currentTimeMillis.pipe(
      Effect.flatMap((attemptedAt) =>
        Ref.update(attemptsRef, (current) => {
          const next = new Map(current);
          next.set(key, { version, attemptedAt });
          return next;
        }),
      ),
    );

  const isEnabled = Effect.fn("ProviderAutoUpdater.isEnabled")(function* () {
    const current = yield* settings.getSettings.pipe(Effect.orElseSucceed(() => null));
    return (
      current !== null &&
      current.enableProviderUpdateChecks === true &&
      current.autoUpdateProviders === true
    );
  });

  const updateManagedInstallation = Effect.fn("ProviderAutoUpdater.updateManagedInstallation")(
    function* <E>(
      key: string,
      installation: {
        readonly checkForUpdate: Effect.Effect<void>;
        readonly state: Effect.Effect<{
          readonly phase: string;
          readonly version: string | null;
          readonly installedVersion: string | null;
        }>;
        readonly start: Effect.Effect<unknown, E>;
      },
    ) {
      const before = yield* installation.state;
      if (before.installedVersion === null || managedInstallationActive(before.phase)) return;
      yield* installation.checkForUpdate.pipe(Effect.ignore);
      const after = yield* installation.state;
      if (
        after.installedVersion === null ||
        after.version === null ||
        managedInstallationActive(after.phase) ||
        compareSemverVersions(after.installedVersion, after.version) >= 0
      ) {
        return;
      }
      if (!(yield* shouldAttempt(key, after.version))) return;
      yield* recordAttempt(key, after.version);
      yield* installation.start.pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("Automatic managed provider update failed", {
                provider: key,
                targetVersion: after.version,
                cause: Cause.pretty(cause),
              }),
        ),
      );
    },
  );

  const runCandidates = Effect.fn("ProviderAutoUpdater.runCandidates")(function* (
    providers: ReadonlyArray<ServerProvider>,
  ) {
    if (!(yield* isEnabled())) return;
    const candidates = selectAutoUpdateCandidates(providers);
    for (const candidate of candidates) {
      const key = `provider:${candidate.driver}\0${candidate.updateCommand ?? ""}`;
      if (!(yield* shouldAttempt(key, candidate.latestVersion))) continue;
      yield* Ref.update(inFlightRef, (current) => new Set(current).add(key));
      yield* recordAttempt(key, candidate.latestVersion);
      yield* maintenanceRunner
        .updateProvider({
          provider: candidate.driver,
          instanceId: candidate.instanceId,
          requireSupportedLatest: true,
        })
        .pipe(
          Effect.tap((payload) => {
            const updated = payload.providers.find(
              (provider) => provider.instanceId === candidate.instanceId,
            );
            return updated?.updateState?.status === "succeeded"
              ? Effect.logInfo("Automatically updated provider", {
                  provider: candidate.driver,
                  instanceId: candidate.instanceId,
                  version: updated.installedVersion ?? updated.version,
                })
              : Effect.logWarning("Automatic provider update did not succeed", {
                  provider: candidate.driver,
                  instanceId: candidate.instanceId,
                  status: updated?.updateState?.status ?? "unknown",
                  message: updated?.updateState?.message ?? null,
                });
          }),
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logWarning("Automatic provider update failed", {
                  provider: candidate.driver,
                  instanceId: candidate.instanceId,
                  cause: Cause.pretty(cause),
                }),
          ),
          Effect.ensuring(
            Ref.update(inFlightRef, (current) => {
              const next = new Set(current);
              next.delete(key);
              return next;
            }),
          ),
          Effect.forkScoped,
        );
    }
  });

  const runSweep = Effect.fn("ProviderAutoUpdater.runSweep")(function* () {
    return yield* sweepPermit.withPermits(1)(
      Effect.gen(function* () {
        if (!(yield* isEnabled())) return;
        const currentProviders = yield* registry.getProviders;
        const refreshIds = selectVersionAdvisoryRefreshInstanceIds(currentProviders);
        if (refreshIds.length > 0) {
          yield* Effect.forEach(
            refreshIds,
            (instanceId) => registry.refreshInstance(instanceId).pipe(Effect.ignore),
            { concurrency: "unbounded", discard: true },
          );
        }
        const providers = yield* registry.getProviders;
        yield* runCandidates(providers);
        if (Option.isSome(antigravityInstallation)) {
          yield* updateManagedInstallation("managed:antigravity", antigravityInstallation.value);
        }
        if (Option.isSome(codexInstallation)) {
          yield* updateManagedInstallation("managed:codex", codexInstallation.value);
        }
      }),
    );
  });

  yield* Effect.gen(function* () {
    yield* awaitActivation;
    yield* Ref.set(autoUpdatesEnabledRef, yield* isEnabled());
    yield* runSweep().pipe(Effect.ignoreCause({ log: true }));

    yield* Stream.runForEach(registry.streamChanges, (providers) =>
      runCandidates(providers).pipe(Effect.ignoreCause({ log: true })),
    ).pipe(Effect.forkScoped);

    const settingsChanges = yield* settings.subscribeChanges;
    yield* Stream.runForEach(settingsChanges, (nextSettings) =>
      Effect.gen(function* () {
        const enabled =
          nextSettings.enableProviderUpdateChecks === true &&
          nextSettings.autoUpdateProviders === true;
        const wasEnabled = yield* Ref.getAndSet(autoUpdatesEnabledRef, enabled);
        if (!enabled || wasEnabled) return;
        yield* Ref.set(attemptsRef, new Map());
        yield* runSweep().pipe(Effect.ignoreCause({ log: true }));
      }),
    ).pipe(Effect.forkScoped);

    yield* Effect.sleep(sweepInterval).pipe(
      Effect.andThen(runSweep().pipe(Effect.ignoreCause({ log: true }))),
      Effect.forever,
      Effect.forkScoped,
    );
  }).pipe(Effect.forkScoped);
});

export const layer = Layer.effectDiscard(make());
