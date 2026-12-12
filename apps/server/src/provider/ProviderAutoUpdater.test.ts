import { describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSettingsService from "../serverSettings.ts";
import * as AntigravityInstallation from "./AntigravityInstallation.ts";
import * as CodexInstallation from "./CodexInstallation.ts";
import * as ProviderAutoUpdater from "./ProviderAutoUpdater.ts";
import * as ProviderMaintenanceRunner from "./providerMaintenanceRunner.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";

const CODEX_DRIVER = ProviderDriverKind.make("codex");
const OPENCODE_DRIVER = ProviderDriverKind.make("opencode");
const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");
const ANTIGRAVITY_DRIVER = ProviderDriverKind.make("antigravity");

const CHECKED_AT = "2026-11-27T00:00:00.000Z";

function makeProvider(overrides: Partial<ServerProvider> = {}): ServerProvider {
  const driver = overrides.driver ?? CODEX_DRIVER;
  const instanceId = overrides.instanceId ?? ProviderInstanceId.make(driver);
  return {
    instanceId,
    driver,
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: CHECKED_AT,
    models: [],
    slashCommands: [],
    skills: [],
    versionAdvisory: {
      status: "behind_latest",
      currentVersion: "1.0.0",
      latestVersion: "1.1.0",
      canUpdate: true,
      updateCommand: "npm install -g @openai/codex@latest",
      checkedAt: CHECKED_AT,
      message: null,
    },
    compatibilityAdvisory: {
      status: "supported",
      latestVersionStatus: "supported",
      recommendedVersion: null,
      recommendedRange: null,
      message: null,
    },
    ...overrides,
  };
}

describe("selectAutoUpdateCandidates", () => {
  it("selects ACP self-updates and leaves Antigravity to its managed auto-updater", () => {
    const versionAdvisory = {
      status: "behind_latest",
      currentVersion: "1.0.0",
      latestVersion: "1.1.0",
      canUpdate: true,
      updateCommand: null,
      checkedAt: CHECKED_AT,
      message: null,
    } satisfies ServerProvider["versionAdvisory"];
    const acpRegistry = ProviderDriverKind.make("acpRegistry");
    const candidates = ProviderAutoUpdater.selectAutoUpdateCandidates([
      makeProvider({ driver: ANTIGRAVITY_DRIVER, versionAdvisory }),
      makeProvider({ driver: acpRegistry, versionAdvisory }),
    ]);

    expect(candidates.map((candidate) => [candidate.driver, candidate.updateCommand])).toEqual([
      [acpRegistry, null],
    ]);
  });

  it("selects eligible providers, deduplicates shared commands, and excludes ineligible ones", () => {
    const candidates = ProviderAutoUpdater.selectAutoUpdateCandidates([
      makeProvider({
        instanceId: ProviderInstanceId.make("codex-alt"),
        driver: CODEX_DRIVER,
      }),
      makeProvider({
        instanceId: ProviderInstanceId.make("codex"),
        driver: CODEX_DRIVER,
      }),
      makeProvider({
        instanceId: ProviderInstanceId.make("opencode"),
        driver: OPENCODE_DRIVER,
        versionAdvisory: {
          status: "behind_latest",
          currentVersion: "2.4.1",
          latestVersion: "2.4.2",
          canUpdate: false,
          updateCommand: null,
          checkedAt: CHECKED_AT,
          message: null,
        },
      }),
      makeProvider({
        instanceId: ProviderInstanceId.make("claudeAgent"),
        driver: CLAUDE_DRIVER,
        compatibilityAdvisory: {
          status: "supported",
          latestVersionStatus: "broken",
          recommendedVersion: null,
          recommendedRange: null,
          message: "known regression",
        },
        versionAdvisory: {
          status: "behind_latest",
          currentVersion: "2.1.0",
          latestVersion: "2.2.0",
          canUpdate: true,
          updateCommand: "claude update",
          checkedAt: CHECKED_AT,
          message: null,
        },
      }),
      makeProvider({
        instanceId: ProviderInstanceId.make("codex-running"),
        driver: CODEX_DRIVER,
        updateState: {
          status: "running",
          message: "Updating…",
          startedAt: CHECKED_AT,
          finishedAt: null,
          output: null,
        },
        versionAdvisory: {
          status: "behind_latest",
          currentVersion: "1.0.0",
          latestVersion: "1.1.0",
          canUpdate: true,
          updateCommand: "brew upgrade codex",
          checkedAt: CHECKED_AT,
          message: null,
        },
      }),
    ]);

    expect(candidates).toEqual([
      {
        driver: CODEX_DRIVER,
        instanceId: ProviderInstanceId.make("codex"),
        latestVersion: "1.1.0",
        updateCommand: "npm install -g @openai/codex@latest",
      },
    ]);
  });

  it("identifies installed enabled providers whose current or unknown advisories need refresh", () => {
    const ids = ProviderAutoUpdater.selectVersionAdvisoryRefreshInstanceIds([
      makeProvider({
        instanceId: ProviderInstanceId.make("opencode"),
        driver: OPENCODE_DRIVER,
        versionAdvisory: {
          status: "unknown",
          currentVersion: "2.4.1",
          latestVersion: null,
          canUpdate: false,
          updateCommand: null,
          checkedAt: CHECKED_AT,
          message: null,
        },
      }),
      makeProvider({
        instanceId: ProviderInstanceId.make("codex"),
        driver: CODEX_DRIVER,
        versionAdvisory: {
          status: "current",
          currentVersion: "1.1.0",
          latestVersion: "1.1.0",
          canUpdate: true,
          updateCommand: "npm install -g @openai/codex@latest",
          checkedAt: CHECKED_AT,
          message: null,
        },
      }),
      makeProvider({
        instanceId: ProviderInstanceId.make("claudeAgent"),
        driver: CLAUDE_DRIVER,
        enabled: false,
        versionAdvisory: {
          status: "unknown",
          currentVersion: "2.1.0",
          latestVersion: null,
          canUpdate: false,
          updateCommand: null,
          checkedAt: CHECKED_AT,
          message: null,
        },
      }),
    ]);
    expect(ids).toEqual([ProviderInstanceId.make("opencode"), ProviderInstanceId.make("codex")]);
  });
});

describe("ProviderAutoUpdater service", () => {
  const setup = Effect.fn("test.provider_auto_updater.setup")(function* (options: {
    readonly initialSettings?: Partial<ServerSettings>;
    readonly initialProviders: ReadonlyArray<ServerProvider>;
    readonly onUpdateProvider?: (input: {
      readonly provider: ProviderDriverKind;
      readonly instanceId?: ProviderInstanceId | undefined;
      readonly requireSupportedLatest?: boolean | undefined;
    }) => Effect.Effect<{ readonly providers: ReadonlyArray<ServerProvider> }>;
    readonly onRefreshInstance?: (
      instanceId: ProviderInstanceId,
    ) => Effect.Effect<ReadonlyArray<ServerProvider>>;
    readonly managedCodex?: {
      readonly installedVersion: string | null;
      readonly latestVersion: string | null;
      readonly onStart: () => Effect.Effect<void>;
    };
  }) {
    const settingsRef = yield* Ref.make<ServerSettings>({
      ...DEFAULT_SERVER_SETTINGS,
      ...options.initialSettings,
    });
    const settingsPubSub = yield* PubSub.unbounded<ServerSettings>();
    const providersRef = yield* Ref.make<ReadonlyArray<ServerProvider>>(options.initialProviders);
    const providersPubSub = yield* PubSub.unbounded<ReadonlyArray<ServerProvider>>();
    const updateCalls = yield* Ref.make<Array<{ provider: string; instanceId?: string }>>([]);
    const refreshCalls = yield* Ref.make<Array<string>>([]);
    const activation = yield* Deferred.make<void>();

    const settingsLayer = Layer.mock(ServerSettingsService.ServerSettingsService)({
      getSettings: Ref.get(settingsRef),
      subscribeChanges: Effect.succeed(Stream.fromPubSub(settingsPubSub)),
      updateSettings: (patch) =>
        Effect.gen(function* () {
          const next = yield* Ref.updateAndGet(settingsRef, (current) => ({
            ...current,
            ...(patch.autoUpdateProviders !== undefined
              ? { autoUpdateProviders: patch.autoUpdateProviders }
              : {}),
            ...(patch.enableProviderUpdateChecks !== undefined
              ? { enableProviderUpdateChecks: patch.enableProviderUpdateChecks }
              : {}),
          }));
          yield* PubSub.publish(settingsPubSub, next);
          return next;
        }),
    });

    const registryLayer = Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: Ref.get(providersRef),
      streamChanges: Stream.fromPubSub(providersPubSub),
      refreshInstance: (instanceId) =>
        Effect.gen(function* () {
          yield* Ref.update(refreshCalls, (calls) => [...calls, instanceId]);
          if (options.onRefreshInstance) {
            return yield* options.onRefreshInstance(instanceId);
          }
          return yield* Ref.get(providersRef);
        }),
    });

    const maintenanceLayer = Layer.mock(ProviderMaintenanceRunner.ProviderMaintenanceRunner)({
      updateProvider: (input) =>
        Effect.gen(function* () {
          const normalized = typeof input === "string" ? { provider: input } : input;
          yield* Ref.update(updateCalls, (calls) => [
            ...calls,
            {
              provider: normalized.provider,
              ...(normalized.instanceId !== undefined ? { instanceId: normalized.instanceId } : {}),
            },
          ]);
          if (options.onUpdateProvider) {
            return yield* options.onUpdateProvider(normalized);
          }
          return { providers: yield* Ref.get(providersRef) };
        }),
    });

    const codexVersion = options.managedCodex?.latestVersion ?? null;
    const codexLayer = options.managedCodex
      ? Layer.mock(CodexInstallation.CodexInstallation)({
          managedDirectory: "/tmp/managed-codex",
          checkForUpdate: Effect.void,
          state: Effect.sync(() => ({
            driver: CODEX_DRIVER,
            operationId: null,
            phase: "succeeded" as const,
            version: codexVersion,
            installedVersion: options.managedCodex!.installedVersion,
            canRemove: true,
            progressPercent: null,
            downloadedBytes: 0,
            totalBytes: null,
            message: null,
          })),
          start: options.managedCodex.onStart().pipe(
            Effect.as({
              driver: CODEX_DRIVER,
              operationId: null,
              phase: "idle" as const,
              version: codexVersion,
              installedVersion: codexVersion,
              canRemove: true,
              progressPercent: null,
              downloadedBytes: 0,
              totalBytes: null,
              message: null,
            }),
          ),
        })
      : Layer.empty;

    const antigravityLayer = Layer.mock(AntigravityInstallation.AntigravityInstallation)({
      managedDirectory: "/tmp/managed-antigravity",
      supported: true,
      checkForUpdate: Effect.void,
      state: Effect.succeed({
        driver: ANTIGRAVITY_DRIVER,
        operationId: null,
        phase: "idle" as const,
        version: null,
        installedVersion: null,
        canRemove: false,
        progressPercent: null,
        downloadedBytes: 0,
        totalBytes: null,
        message: null,
      }),
      start: Effect.die("unexpected antigravity update"),
    });

    return {
      settingsRef,
      settingsPubSub,
      providersRef,
      providersPubSub,
      updateCalls,
      refreshCalls,
      activation,
      layer: Layer.mergeAll(
        settingsLayer,
        registryLayer,
        maintenanceLayer,
        antigravityLayer,
        codexLayer,
      ),
    };
  });

  it.effect(
    "auto-updates outdated providers, refreshes unknown advisories, and respects cooldown",
    () =>
      Effect.gen(function* () {
        const firstUpdate = yield* Deferred.make<void>();
        const secondUpdate = yield* Deferred.make<void>();
        let attempt = 0;

        const codexOutdated = makeProvider({
          instanceId: ProviderInstanceId.make("codex"),
          driver: CODEX_DRIVER,
        });
        const opencodeUnknown = makeProvider({
          instanceId: ProviderInstanceId.make("opencode"),
          driver: OPENCODE_DRIVER,
          versionAdvisory: {
            status: "unknown",
            currentVersion: "2.4.1",
            latestVersion: null,
            canUpdate: false,
            updateCommand: null,
            checkedAt: CHECKED_AT,
            message: null,
          },
        });

        const harness = yield* setup({
          initialProviders: [codexOutdated, opencodeUnknown],
          onUpdateProvider: () =>
            Effect.gen(function* () {
              attempt += 1;
              if (attempt === 1) {
                yield* Deferred.succeed(firstUpdate, undefined);
              } else if (attempt === 2) {
                yield* Deferred.succeed(secondUpdate, undefined);
              }
              return {
                providers: [
                  {
                    ...codexOutdated,
                    updateState: {
                      status: "failed",
                      message: "transient failure",
                      startedAt: CHECKED_AT,
                      finishedAt: "2026-11-27T00:00:01.000Z",
                      output: null,
                    },
                  },
                ],
              };
            }),
        });

        yield* ProviderAutoUpdater.make({
          sweepInterval: Duration.minutes(30),
          failureCooldownMs: 60_000,
          awaitActivation: Deferred.await(harness.activation),
        }).pipe(Effect.provide(harness.layer));

        // Nothing runs before activation.
        yield* Effect.yieldNow;
        expect(yield* Ref.get(harness.updateCalls)).toEqual([]);

        yield* Deferred.succeed(harness.activation, undefined);
        yield* Deferred.await(firstUpdate);

        expect(yield* Ref.get(harness.refreshCalls)).toEqual(["opencode"]);
        expect(yield* Ref.get(harness.updateCalls)).toEqual([
          { provider: "codex", instanceId: "codex" },
        ]);

        // Within cooldown, stream emission of same outdated version does not retry.
        yield* PubSub.publish(harness.providersPubSub, [codexOutdated]);
        yield* TestClock.adjust(Duration.seconds(30));
        yield* Effect.yieldNow;
        expect(yield* Ref.get(harness.updateCalls)).toHaveLength(1);

        // After cooldown elapses, the next emission retries.
        yield* TestClock.adjust(Duration.seconds(35));
        yield* PubSub.publish(harness.providersPubSub, [codexOutdated]);
        yield* Deferred.await(secondUpdate);
        expect(yield* Ref.get(harness.updateCalls)).toHaveLength(2);
      }),
  );

  it.effect("does nothing while autoUpdateProviders is off and updates once enabled", () =>
    Effect.gen(function* () {
      const updated = yield* Deferred.make<void>();
      const codexOutdated = makeProvider();

      const harness = yield* setup({
        initialSettings: { autoUpdateProviders: false },
        initialProviders: [codexOutdated],
        onUpdateProvider: () =>
          Deferred.succeed(updated, undefined).pipe(Effect.as({ providers: [codexOutdated] })),
      });

      yield* ProviderAutoUpdater.make({
        sweepInterval: Duration.hours(1),
        awaitActivation: Effect.void,
      }).pipe(Effect.provide(harness.layer));

      yield* TestClock.adjust(Duration.seconds(5));
      expect(yield* Ref.get(harness.updateCalls)).toEqual([]);

      // Enable auto-updates via settings change.
      yield* Ref.update(harness.settingsRef, (s) => ({ ...s, autoUpdateProviders: true }));
      yield* PubSub.publish(harness.settingsPubSub, {
        ...DEFAULT_SERVER_SETTINGS,
        autoUpdateProviders: true,
      });

      yield* Deferred.await(updated);
      expect(yield* Ref.get(harness.updateCalls)).toEqual([
        { provider: "codex", instanceId: "codex" },
      ]);
    }),
  );

  it.effect(
    "auto-updates installed managed Codex installation when a newer version is published",
    () =>
      Effect.gen(function* () {
        const managedStarted = yield* Deferred.make<void>();
        const harness = yield* setup({
          initialProviders: [],
          managedCodex: {
            installedVersion: "0.171.0",
            latestVersion: "0.172.0",
            onStart: () => Deferred.succeed(managedStarted, undefined).pipe(Effect.asVoid),
          },
        });

        yield* ProviderAutoUpdater.make({
          sweepInterval: Duration.hours(1),
          awaitActivation: Effect.void,
        }).pipe(Effect.provide(harness.layer));

        yield* Deferred.await(managedStarted);
      }),
  );
});
