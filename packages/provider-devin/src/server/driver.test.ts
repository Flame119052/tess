// oxlint-disable effecttsgo/node-builtin-import -- Temporary cache fixtures use host paths.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as EffectAcpErrors from "effect-acp/errors";

import { DevinDriver, devinRoutingSnapshot, makeDevinCatalogProbeController } from "./driver.ts";
import { makeDevinSessionConfigurationPublisher } from "./adapter.ts";
import { resolveDevinExecutable } from "./executable.ts";
import { devinUsageReader } from "./devinUsageScan.ts";
import { devinQuotaWindows } from "./devinUsageLimits.ts";
import {
  decodeDevinNativeCatalog,
  type DevinLiveConfiguration,
  type DevinModelCatalogState,
  emptyDevinModelCatalogState,
  makeDevinModelCatalogStore,
  normalizeDevinLiveConfiguration,
  withDevinModelCatalog,
  withDevinModelCatalogForSnapshot,
} from "./devinModelDiscovery.ts";
import { probeDevinSessionConfigurations } from "./devinProbe.ts";
import { buildInitialDevinProviderSnapshot, detectDevinCredentialIdentity } from "./status.ts";

const configOptions = [
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: "swe-2-1",
    options: [
      { value: "swe-2-1", name: "SWE 2.1", description: "Default coding model" },
      { value: "claude-opus-5-5-high", name: "Claude Opus 5.5 High" },
    ],
  },
  {
    id: "thought_level",
    name: "Thinking Level",
    category: "thought_level",
    type: "select",
    currentValue: "high",
    options: [
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
    ],
  },
  {
    id: "speed",
    name: "Speed",
    category: "speed",
    type: "select",
    currentValue: "standard",
    options: [
      { value: "standard", name: "Standard" },
      { value: "lightning", name: "Lightning" },
    ],
  },
] as const satisfies ReadonlyArray<EffectAcpSchema.SessionConfigOption>;

const liveConfiguration = (ids: ReadonlyArray<string>) =>
  normalizeDevinLiveConfiguration([
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: ids[0] ?? "",
      options: ids.map((value) => ({ value, name: value })),
    },
  ] satisfies ReadonlyArray<EffectAcpSchema.SessionConfigOption>);

const sweFixtureNames: Readonly<Record<string, string>> = {
  "swe-2-1": "SWE-2.1",
  "swe-2-1-medium": "SWE-2.1 Medium",
  "swe-2-high": "SWE-2 High",
  "swe-2-1-priority": "SWE-2.1 Priority",
  "swe-2-medium-priority": "SWE-2 Medium Priority",
  "swe-2-flash-medium": "SWE-2 Flash Medium",
  "swe-2-flash-max": "SWE-2 Flash Max",
  "swe-2-flash-medium-priority": "SWE-2 Flash Medium Priority",
};

const sweLiveConfiguration = (input: {
  readonly ids: ReadonlyArray<string>;
  readonly currentModelId?: string;
  readonly thoughtLevels?: ReadonlyArray<string>;
  readonly speeds?: ReadonlyArray<string>;
}) => {
  const config: EffectAcpSchema.SessionConfigOption[] = [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: input.currentModelId ?? input.ids[0] ?? "",
      options: input.ids.map((value) => ({ value, name: sweFixtureNames[value] ?? value })),
    },
  ];
  if (input.thoughtLevels !== undefined) {
    config.push({
      id: "thought_level",
      name: "Thinking Level",
      category: "thought_level",
      type: "select",
      currentValue: input.thoughtLevels[0] ?? "",
      options: input.thoughtLevels.map((value) => ({
        value,
        name: value === "xhigh" ? "XHigh" : value.slice(0, 1).toUpperCase() + value.slice(1),
      })),
    });
  }
  if (input.speeds !== undefined) {
    config.push({
      id: "speed",
      name: "Speed",
      category: "speed",
      type: "select",
      currentValue: input.speeds[0] ?? "",
      options: input.speeds.map((value) => ({
        value,
        name: value.slice(0, 1).toUpperCase() + value.slice(1),
      })),
    });
  }
  return normalizeDevinLiveConfiguration(config);
};

const rawModelConfigOptions = (ids: ReadonlyArray<string>, currentModelId?: string) =>
  [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: currentModelId ?? ids[0] ?? "",
      options: ids.map((value) => ({ value, name: value })),
    },
  ] satisfies ReadonlyArray<EffectAcpSchema.SessionConfigOption>;

const learnProbeConfigurations = (
  store: {
    readonly learn: (configuration: DevinLiveConfiguration, session: string) => Effect.Effect<void>;
  },
  configurations: ReadonlyArray<DevinLiveConfiguration>,
  session: string,
) =>
  Effect.forEach(configurations, (configuration) => store.learn(configuration, session), {
    discard: true,
  });

type ProbeRuntime = Parameters<typeof probeDevinSessionConfigurations>[0];

const makeProbeRuntime = (input: {
  readonly setupConfigOptions?: ReadonlyArray<EffectAcpSchema.SessionConfigOption>;
  readonly setupModels?: EffectAcpSchema.SessionModelState | null;
  readonly startupUpdates?: ReadonlyArray<ReadonlyArray<EffectAcpSchema.SessionConfigOption>>;
  readonly configurationForModel?: (
    modelId: string,
  ) => ReadonlyArray<EffectAcpSchema.SessionConfigOption>;
}) =>
  Effect.gen(function* () {
    let handler: Parameters<ProbeRuntime["handleSessionUpdate"]>[0] | undefined;
    const currentConfigOptions = yield* Ref.make(input.setupConfigOptions ?? []);
    const emit = (configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>) =>
      Effect.gen(function* () {
        yield* Ref.set(currentConfigOptions, configOptions);
        if (handler === undefined) return;
        yield* handler({
          sessionId: "probe-session",
          update: { sessionUpdate: "config_option_update", configOptions },
        });
      });
    const runtime: ProbeRuntime = {
      handleSessionUpdate: (next) =>
        Effect.sync(() => {
          handler = next;
        }),
      start: () =>
        Effect.gen(function* () {
          for (const configOptions of input.startupUpdates ?? []) {
            yield* emit(configOptions);
          }
          return {
            sessionId: "probe-session",
            initializeResult: { protocolVersion: 1 },
            sessionSetupResult: {
              sessionId: "probe-session",
              configOptions: input.setupConfigOptions ?? null,
              models: input.setupModels ?? null,
            },
            modelConfigId: "model",
          };
        }),
      deleteSession: () => Effect.succeed({}),
      getConfigOptions: Ref.get(currentConfigOptions),
      getModeState: Effect.undefined,
      setConfigOption: (configId, value, writeOptions) =>
        Effect.gen(function* () {
          const current = yield* Ref.get(currentConfigOptions);
          const configOption = current.find((option) => option.id === configId);
          const allowedValues =
            configOption?.type === "select"
              ? configOption.options.flatMap((entry) =>
                  "value" in entry ? [entry.value] : entry.options.map((choice) => choice.value),
                )
              : [];
          if (
            configOption !== undefined &&
            typeof value === "string" &&
            !allowedValues.includes(value) &&
            writeOptions?.allowUnlistedValue !== true
          ) {
            return yield* new EffectAcpErrors.AcpRequestError({
              code: -32602,
              errorMessage: `Unlisted model ${value}`,
            });
          }
          const base =
            typeof value === "string" ? (input.configurationForModel?.(value) ?? current) : current;
          const next = base.map((option) =>
            option.id === configId && option.type === "select" && typeof value === "string"
              ? { ...option, currentValue: value }
              : option,
          );
          yield* Ref.set(currentConfigOptions, next);
          return { configOptions: next };
        }),
    };
    return { runtime, emit };
  });

const providerWithCatalog = (instanceId: ProviderInstanceId, state: DevinModelCatalogState) =>
  Effect.map(
    buildInitialDevinProviderSnapshot({ ...DevinDriver.defaultConfig(), enabled: true }),
    (base) =>
      withDevinModelCatalog(
        {
          ...base,
          instanceId,
          driver: ProviderDriverKind.make("devin"),
          displayName: "Devin",
        },
        state,
        [],
      ),
  );

const modeState = {
  currentModeId: "accept-edits",
  availableModes: [
    { id: "accept-edits", name: "Code" },
    { id: "plan", name: "Plan" },
  ],
} satisfies EffectAcpSchema.SessionModeState;

describe("Devin driver", () => {
  it.effect.each(["standalone", ".tess", ".t3"] as const)(
    "keeps the pool wrapper with a %s Devin install",
    (install) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped();
        const pool = path.join(home, ".local", "bin", "devin-pool");
        const cli =
          install === "standalone"
            ? path.join(home, ".local", "bin", "devin")
            : path.join(
                home,
                install,
                "tools",
                "devin",
                "3000.15.14",
                "darwin-arm64",
                "bin",
                "devin",
              );
        for (const file of [cli, pool]) {
          yield* fs.makeDirectory(path.dirname(file), { recursive: true });
          yield* fs.writeFileString(file, "");
        }
        assert.deepEqual(yield* resolveDevinExecutable({ binaryPath: "" }, home, "darwin"), {
          command: pool,
          versionCommand: cli,
        });
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("retains the pooled models and options when ACP advertises a smaller catalog", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cacheDir = yield* fs.makeTempDirectoryScoped();
      const input = {
        cacheDir,
        instanceId: ProviderInstanceId.make("devin-pooled"),
        settings: DevinDriver.defaultConfig(),
      };
      const store = yield* makeDevinModelCatalogStore(input);
      const full = normalizeDevinLiveConfiguration(configOptions, modeState);
      yield* store.learn(full);
      yield* store.learn(
        normalizeDevinLiveConfiguration([
          {
            ...configOptions[0],
            options: [configOptions[0].options[0]],
          },
        ]),
      );
      const reloaded = yield* makeDevinModelCatalogStore(input);
      const state = yield* reloaded.get;
      assert.deepEqual(
        state.selectableModelIds,
        full.models.map((model) => model.id),
      );
      assert.deepEqual(
        state.modelOptions["swe-2-1"]?.map((option) => option.id),
        ["thought_level", "speed"],
      );
      assert.deepEqual(
        state.sharedOptions.map((option) => option.id),
        ["_t3/session-mode"],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("replaces an overlapping catalog on a new session and recovers when it returns", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const input = {
        cacheDir: yield* fs.makeTempDirectoryScoped(),
        instanceId: ProviderInstanceId.make("devin-session-switch"),
        settings: DevinDriver.defaultConfig(),
      };
      const store = yield* makeDevinModelCatalogStore(input);
      const large = liveConfiguration(["shared-a", "shared-b", "large-only"]);
      const small = liveConfiguration(["shared-a", "shared-b"]);
      const firstSession = store.beginSession();
      const secondSession = store.beginSession();
      yield* store.learn(large, firstSession);
      yield* store.learn(liveConfiguration(["shared-a"]), firstSession);
      assert.deepEqual((yield* store.get).selectableModelIds, [
        "shared-a",
        "shared-b",
        "large-only",
      ]);
      yield* store.learn(small, secondSession);
      const reloaded = yield* makeDevinModelCatalogStore(input);
      const provider = yield* providerWithCatalog(input.instanceId, yield* reloaded.get);
      assert.deepEqual(
        provider.models.map((model) => model.slug),
        ["shared-a", "shared-b"],
      );
      yield* store.learn(large, firstSession);
      assert.deepEqual((yield* store.get).selectableModelIds, ["shared-a", "shared-b"]);
      yield* store.learn(large, store.beginSession());
      const recovered = yield* providerWithCatalog(input.instanceId, yield* store.get);
      assert.deepEqual(
        recovered.models.map((model) => model.slug),
        ["shared-a", "shared-b", "large-only"],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("replaces a richer catalog with a sparse new account's single model", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const input = {
        cacheDir: yield* fs.makeTempDirectoryScoped(),
        instanceId: ProviderInstanceId.make("devin-sparse-account"),
        settings: DevinDriver.defaultConfig(),
      };
      const store = yield* makeDevinModelCatalogStore(input);
      const session = store.beginSession();
      yield* store.learn(liveConfiguration(["swe-2-1", "claude-opus-5-5-high", "gpt-5"]), session);
      const next = store.beginSession();
      yield* store.learn(liveConfiguration(["swe-1-6-slow"]), next);
      const state = yield* store.get;
      assert.deepEqual(state.selectableModelIds, ["swe-1-6-slow"]);
      const provider = yield* providerWithCatalog(input.instanceId, state);
      assert.deepEqual(
        provider.models.map((model) => model.slug),
        ["swe-1-6-slow"],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "keeps equal CLI versions from sharing one account's catalog with another instance",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cacheDir = yield* fs.makeTempDirectoryScoped();
        const settings = DevinDriver.defaultConfig();
        const first = yield* makeDevinModelCatalogStore({
          cacheDir,
          instanceId: ProviderInstanceId.make("devin-account-a"),
          settings,
        });
        const second = yield* makeDevinModelCatalogStore({
          cacheDir,
          instanceId: ProviderInstanceId.make("devin-account-b"),
          settings,
        });
        yield* first.learn(liveConfiguration(["account-a-only", "shared"]), first.beginSession());
        yield* second.learn(liveConfiguration(["account-b-only"]), second.beginSession());
        assert.deepEqual((yield* first.get).selectableModelIds, ["account-a-only", "shared"]);
        assert.deepEqual((yield* second.get).selectableModelIds, ["account-b-only"]);
        const reloaded = yield* makeDevinModelCatalogStore({
          cacheDir,
          instanceId: ProviderInstanceId.make("devin-account-b"),
          settings,
        });
        assert.deepEqual((yield* reloaded.get).selectableModelIds, ["account-b-only"]);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "does not share one Devin account's model catalog with another account inside the TTL",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cacheDir = yield* fs.makeTempDirectoryScoped();
        const instanceId = ProviderInstanceId.make("devin-account-switch");
        const settings = DevinDriver.defaultConfig();
        const store = yield* makeDevinModelCatalogStore({
          cacheDir,
          instanceId,
          settings,
          credentialIdentity: "account-a",
        });
        const controller = yield* makeDevinCatalogProbeController({
          modelCatalog: store,
          ttlMs: 5 * 60_000,
          initialCredentialIdentity: "account-a",
        });
        const snapshot = {
          installed: true,
          auth: { status: "authenticated" as const, label: "Devin account" },
        };
        let probes = 0;
        const probe = (ids: ReadonlyArray<string>, fail = false) =>
          controller.probeIfNeeded({
            snapshot,
            probeKey: "3000.1\0authenticated\0Devin account",
            probeNative: Effect.undefined,
            probeLive: Effect.suspend(() => {
              probes += 1;
              return fail ? Effect.die("probe failed") : Effect.succeed([liveConfiguration(ids)]);
            }),
            publishCurrent: Effect.void,
          });

        const accountASession = store.beginSession();
        assert.isTrue(yield* probe(["account-a-only", "shared"]));
        assert.deepEqual((yield* store.get).selectableModelIds, ["account-a-only", "shared"]);
        assert.isFalse(yield* probe(["should-not-run"]));
        assert.equal(probes, 1);

        yield* controller.bindCredential("account-b");
        assert.deepEqual((yield* store.get).models, []);
        // A live session or probe that began under the previous account cannot write here.
        yield* store.learn(liveConfiguration(["stale-account-a"]), accountASession);
        const staleNative = yield* decodeDevinNativeCatalog(
          JSON.stringify({
            families: [
              {
                family_uid: "stale-family",
                variants: [{ model_uid: "stale-native-a", label: "Stale Native A" }],
              },
            ],
          }),
        );
        yield* store.refreshNative(staleNative, "account-a");
        assert.deepEqual((yield* store.get).models, []);
        assert.isTrue(yield* probe(["account-b-only"]));
        assert.equal(probes, 2);
        assert.deepEqual((yield* store.get).selectableModelIds, ["account-b-only"]);

        const restarted = yield* makeDevinModelCatalogStore({
          cacheDir,
          instanceId,
          settings,
          credentialIdentity: "account-c",
        });
        assert.deepEqual((yield* restarted.get).models, []);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "drops the Devin catalog when the account signs out and retries after a failed probe",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cacheDir = yield* fs.makeTempDirectoryScoped();
        const instanceId = ProviderInstanceId.make("devin-account-failure");
        const settings = DevinDriver.defaultConfig();
        const store = yield* makeDevinModelCatalogStore({
          cacheDir,
          instanceId,
          settings,
          credentialIdentity: "account-a",
        });
        const controller = yield* makeDevinCatalogProbeController({
          modelCatalog: store,
          ttlMs: 5 * 60_000,
          initialCredentialIdentity: "account-a",
        });
        const snapshot = {
          installed: true,
          auth: { status: "authenticated" as const, label: "Devin account" },
        };
        let probes = 0;
        const probe = (ids: ReadonlyArray<string>, fail = false) =>
          controller.probeIfNeeded({
            snapshot,
            probeKey: "3000.1\0authenticated\0Devin account",
            probeNative: Effect.undefined,
            probeLive: Effect.suspend(() => {
              probes += 1;
              return fail ? Effect.die("probe failed") : Effect.succeed([liveConfiguration(ids)]);
            }),
            publishCurrent: Effect.void,
          });

        assert.isTrue(yield* probe(["account-a-only"]));
        yield* controller.bindCredential("account-b");
        assert.isTrue(yield* probe(["account-b-only"], true));
        assert.deepEqual((yield* store.get).models, []);
        // A failed probe leaves the cached catalog empty and is retried immediately.
        assert.isTrue(yield* probe(["account-b-only"]));
        assert.equal(probes, 3);
        assert.deepEqual((yield* store.get).selectableModelIds, ["account-b-only"]);

        yield* controller.clearForSignedOut;
        assert.deepEqual((yield* store.get).models, []);
        const signedOut = yield* controller.probeIfNeeded({
          snapshot: { installed: true, auth: { status: "unauthenticated" } },
          probeKey: "3000.1\0unauthenticated\0",
          probeNative: Effect.die("must not probe while signed out"),
          probeLive: Effect.die("must not probe while signed out"),
          publishCurrent: Effect.void,
        });
        assert.isFalse(signedOut);
        const restarted = yield* makeDevinModelCatalogStore({
          cacheDir,
          instanceId,
          settings,
          credentialIdentity: null,
        });
        assert.deepEqual((yield* restarted.get).models, []);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("honors an explicit refresh inside the TTL without probing on ordinary polls", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cacheDir = yield* fs.makeTempDirectoryScoped();
      const store = yield* makeDevinModelCatalogStore({
        cacheDir,
        instanceId: ProviderInstanceId.make("devin-explicit-refresh"),
        settings: DevinDriver.defaultConfig(),
        credentialIdentity: "account-a",
      });
      const controller = yield* makeDevinCatalogProbeController({
        modelCatalog: store,
        ttlMs: 5 * 60_000,
        initialCredentialIdentity: "account-a",
      });
      const snapshot = {
        installed: true,
        auth: { status: "authenticated" as const, label: "Devin account" },
      };
      let probes = 0;
      const probe = () =>
        controller.probeIfNeeded({
          snapshot,
          probeKey: "3000.1\0authenticated\0Devin account",
          probeNative: Effect.undefined,
          probeLive: Effect.sync(() => {
            probes += 1;
            return [liveConfiguration(["model-a"])];
          }),
          publishCurrent: Effect.void,
        });

      assert.isTrue(yield* probe());
      assert.isFalse(yield* probe());
      yield* controller.requestExplicitRefresh;
      assert.isTrue(yield* probe());
      assert.isFalse(yield* probe());
      assert.equal(probes, 2);
      yield* TestClock.adjust("5 minutes");
      assert.isTrue(yield* probe());
      assert.equal(probes, 3);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("fingerprints local Devin credentials to detect account changes and sign-out", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped();
      const settings = { accountsDirectory: "" };
      const envA = yield* detectDevinCredentialIdentity(
        settings,
        { HOME: home, WINDSURF_API_KEY: "fixture-key-a" },
        "devin",
      );
      const envB = yield* detectDevinCredentialIdentity(
        settings,
        { HOME: home, WINDSURF_API_KEY: "fixture-key-b" },
        "devin",
      );
      assert.isString(envA);
      assert.isString(envB);
      assert.notEqual(envA, envB);
      assert.isFalse(envA!.includes("fixture-key-a"));
      assert.isNull(yield* detectDevinCredentialIdentity(settings, { HOME: home }, "devin"));

      const dataDir = path.join(home, "devin-data");
      yield* fs.makeDirectory(dataDir, { recursive: true });
      const credentialsFile = path.join(dataDir, "credentials.toml");
      yield* fs.writeFileString(credentialsFile, 'windsurf_api_key = "fixture-saved-a"\n');
      const savedA = yield* detectDevinCredentialIdentity(
        settings,
        { HOME: home, DEVIN_DATA_DIR: dataDir },
        "devin",
      );
      yield* fs.writeFileString(credentialsFile, 'windsurf_api_key = "fixture-saved-b"\n');
      const savedB = yield* detectDevinCredentialIdentity(
        settings,
        { HOME: home, DEVIN_DATA_DIR: dataDir },
        "devin",
      );
      assert.isString(savedA);
      assert.isString(savedB);
      assert.notEqual(savedA, savedB);
      yield* fs.remove(credentialsFile);
      assert.isNull(
        yield* detectDevinCredentialIdentity(
          settings,
          { HOME: home, DEVIN_DATA_DIR: dataDir },
          "devin",
        ),
      );

      const poolHome = path.join(home, "pool-home");
      const pool = path.join(poolHome, "pool");
      yield* fs.makeDirectory(pool, { recursive: true });
      const poolFile = path.join(pool, "a.json");
      yield* fs.writeFileString(
        poolFile,
        JSON.stringify({ type: "devin", api_key: "fixture-pool-a" }),
      );
      const poolA = yield* detectDevinCredentialIdentity(
        { accountsDirectory: pool },
        { HOME: poolHome },
        "devin",
      );
      yield* fs.writeFileString(
        poolFile,
        JSON.stringify({ type: "devin", api_key: "fixture-pool-b" }),
      );
      const poolB = yield* detectDevinCredentialIdentity(
        { accountsDirectory: pool },
        { HOME: poolHome },
        "devin",
      );
      assert.isString(poolA);
      assert.isString(poolB);
      assert.notEqual(poolA, poolB);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "preserves a bound Devin catalog through inconclusive status and clears on sign-out or account change",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cacheDir = yield* fs.makeTempDirectoryScoped();
        const instanceId = ProviderInstanceId.make("devin-inconclusive-status");
        const settings = DevinDriver.defaultConfig();
        const store = yield* makeDevinModelCatalogStore({
          cacheDir,
          instanceId,
          settings,
          credentialIdentity: "account-a",
        });
        const controller = yield* makeDevinCatalogProbeController({
          modelCatalog: store,
          ttlMs: 5 * 60_000,
          initialCredentialIdentity: "account-a",
        });
        const authenticated = {
          installed: true,
          auth: { status: "authenticated" as const, label: "Devin account" },
        };
        let probes = 0;
        const probe = () =>
          controller.probeIfNeeded({
            snapshot: authenticated,
            probeKey: "3000.1\0authenticated\0Devin account",
            probeNative: Effect.undefined,
            probeLive: Effect.sync(() => {
              probes += 1;
              return [liveConfiguration(["account-a-only"])];
            }),
            publishCurrent: Effect.void,
          });
        assert.isTrue(yield* probe());
        assert.deepEqual((yield* store.get).selectableModelIds, ["account-a-only"]);
        assert.isFalse(
          yield* controller.probeIfNeeded({
            snapshot: { installed: true, auth: { status: "unknown" } },
            probeKey: "3000.1\0unknown\0",
            probeNative: Effect.undefined,
            probeLive: Effect.die("must not probe while auth is unknown"),
            publishCurrent: Effect.void,
          }),
        );

        // Transient settings read failure (unknown auth) and a failed CLI version probe cannot
        // prove the account changed, so neither clears the bound catalog or probe cache.
        yield* controller.observeCredential({ authStatus: "unknown", credentialIdentity: null });
        yield* controller.observeCredential({
          authStatus: "unknown",
          credentialIdentity: undefined,
        });
        assert.deepEqual((yield* store.get).selectableModelIds, ["account-a-only"]);
        assert.isFalse(yield* probe());
        assert.equal(probes, 1);

        // Confirming the same account still trusts the persisted cache.
        yield* controller.observeCredential({
          authStatus: "authenticated",
          credentialIdentity: "account-a",
        });
        assert.isFalse(yield* probe());
        const reloaded = yield* makeDevinModelCatalogStore({
          cacheDir,
          instanceId,
          settings,
          credentialIdentity: "account-a",
        });
        assert.deepEqual((yield* reloaded.get).selectableModelIds, ["account-a-only"]);

        yield* controller.observeCredential({
          authStatus: "authenticated",
          credentialIdentity: "account-b",
        });
        assert.deepEqual((yield* store.get).models, []);

        yield* controller.observeCredential({
          authStatus: "unauthenticated",
          credentialIdentity: null,
        });
        const afterSignOut = yield* makeDevinModelCatalogStore({
          cacheDir,
          instanceId,
          settings,
          credentialIdentity: "account-a",
        });
        assert.deepEqual((yield* afterSignOut.get).models, []);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("distinguishes unreadable Devin credentials from a confirmed sign-out", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped();
      const dataDir = path.join(home, "devin-data");
      yield* fs.makeDirectory(path.join(dataDir, "credentials.toml"), { recursive: true });
      assert.isUndefined(
        yield* detectDevinCredentialIdentity(
          { accountsDirectory: "" },
          { HOME: home, DEVIN_DATA_DIR: dataDir },
          "devin",
        ),
      );
      assert.isNull(
        yield* detectDevinCredentialIdentity(
          { accountsDirectory: "" },
          { HOME: home, DEVIN_DATA_DIR: path.join(home, "missing") },
          "devin",
        ),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "preserves a persisted Devin catalog through an uncertain startup and erases it on confirmed sign-out",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cacheDir = yield* fs.makeTempDirectoryScoped();
        const instanceId = ProviderInstanceId.make("devin-uncertain-startup");
        const settings = DevinDriver.defaultConfig();
        const seed = yield* makeDevinModelCatalogStore({
          cacheDir,
          instanceId,
          settings,
          credentialIdentity: "account-a",
        });
        yield* seed.learn(liveConfiguration(["account-a-only"]), seed.beginSession());

        const uncertain = yield* makeDevinModelCatalogStore({
          cacheDir,
          instanceId,
          settings,
          credentialIdentity: null,
        });
        assert.deepEqual((yield* uncertain.get).models, []);
        yield* uncertain.ensureCredential("account-a");
        assert.deepEqual((yield* uncertain.get).selectableModelIds, ["account-a-only"]);

        const changed = yield* makeDevinModelCatalogStore({
          cacheDir,
          instanceId,
          settings,
          credentialIdentity: null,
        });
        yield* changed.ensureCredential("account-b");
        const afterChange = yield* makeDevinModelCatalogStore({
          cacheDir,
          instanceId,
          settings,
          credentialIdentity: "account-a",
        });
        assert.deepEqual((yield* afterChange.get).models, []);

        const seedAgain = yield* makeDevinModelCatalogStore({
          cacheDir,
          instanceId,
          settings,
          credentialIdentity: "account-a",
        });
        yield* seedAgain.learn(liveConfiguration(["account-a-only"]), seedAgain.beginSession());
        const signedOutStartup = yield* makeDevinModelCatalogStore({
          cacheDir,
          instanceId,
          settings,
          credentialIdentity: null,
        });
        assert.deepEqual((yield* signedOutStartup.get).models, []);
        yield* signedOutStartup.clear();
        const afterSignOut = yield* makeDevinModelCatalogStore({
          cacheDir,
          instanceId,
          settings,
          credentialIdentity: "account-a",
        });
        assert.deepEqual((yield* afterSignOut.get).models, []);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "bounds Devin live-session credentials and rejects stale or unknown session writes",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const store = yield* makeDevinModelCatalogStore({
          cacheDir: yield* fs.makeTempDirectoryScoped(),
          instanceId: ProviderInstanceId.make("devin-session-lifetime"),
          settings: DevinDriver.defaultConfig(),
          credentialIdentity: "account-a",
        });
        const oldest = store.beginSession();
        let newest = oldest;
        for (let index = 0; index < 100; index += 1) newest = store.beginSession();
        yield* store.learn(liveConfiguration(["stale-model"]), oldest);
        yield* store.learn(liveConfiguration(["unknown-model"]), "unknown-session");
        yield* store.learn(liveConfiguration(["no-session-model"]));
        assert.deepEqual((yield* store.get).models, []);
        yield* store.learn(liveConfiguration(["fresh-model"]), newest);
        assert.deepEqual((yield* store.get).selectableModelIds, ["fresh-model"]);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("hides cached Devin models until auth confirms the bound account", () =>
    Effect.gen(function* () {
      const state = {
        ...emptyDevinModelCatalogState,
        models: liveConfiguration(["cached-account-model"]).models,
        selectableModelIds: ["cached-account-model"],
      } satisfies DevinModelCatalogState;
      const base = yield* buildInitialDevinProviderSnapshot({
        ...DevinDriver.defaultConfig(),
        enabled: true,
      });
      const provider = {
        ...base,
        instanceId: ProviderInstanceId.make("devin-hidden-catalog"),
        driver: ProviderDriverKind.make("devin"),
        displayName: "Devin",
      };
      for (const status of ["unknown", "unauthenticated"] as const) {
        const hidden = withDevinModelCatalogForSnapshot(
          { ...provider, auth: { status } },
          state,
          [],
        );
        assert.isFalse(hidden.models.some((model) => model.slug === "cached-account-model"));
      }
      const visible = withDevinModelCatalogForSnapshot(
        { ...provider, auth: { status: "authenticated" } },
        state,
        [],
      );
      assert.isTrue(visible.models.some((model) => model.slug === "cached-account-model"));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("publishes live adapter reports within their session boundary", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const store = yield* makeDevinModelCatalogStore({
        cacheDir: yield* fs.makeTempDirectoryScoped(),
        instanceId: ProviderInstanceId.make("devin-live-session"),
        settings: DevinDriver.defaultConfig(),
      });
      const publish = makeDevinSessionConfigurationPublisher({
        beginSession: store.beginSession,
        onSessionConfigurationUpdate: (configuration, session) =>
          store.learn(configuration, session),
      });
      const large = rawModelConfigOptions(["shared-a", "shared-b", "large-only"]);
      const small = rawModelConfigOptions(["shared-a", "shared-b"]);
      const session = store.beginSession();
      const first = yield* publish(large, undefined, null, {
        lastCatalogKey: null,
        sessionKey: session,
      });
      assert.isString(first);
      yield* publish(rawModelConfigOptions(["shared-a"]), undefined, null, {
        lastCatalogKey: null,
        sessionKey: session,
      });
      assert.deepEqual((yield* store.get).selectableModelIds, [
        "shared-a",
        "shared-b",
        "large-only",
      ]);
      yield* publish(small, undefined, null, {
        lastCatalogKey: null,
        sessionKey: store.beginSession(),
      });
      assert.deepEqual((yield* store.get).selectableModelIds, ["shared-a", "shared-b"]);
      yield* publish(large, undefined, null, {
        lastCatalogKey: null,
        sessionKey: store.beginSession(),
      });
      assert.deepEqual((yield* store.get).selectableModelIds, [
        "shared-a",
        "shared-b",
        "large-only",
      ]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("rejects a delayed first report from an older activated session", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const store = yield* makeDevinModelCatalogStore({
        cacheDir: yield* fs.makeTempDirectoryScoped(),
        instanceId: ProviderInstanceId.make("devin-delayed-first"),
        settings: DevinDriver.defaultConfig(),
      });
      const publish = makeDevinSessionConfigurationPublisher({
        beginSession: store.beginSession,
        onSessionConfigurationUpdate: (configuration, session) =>
          store.learn(configuration, session),
      });
      const older = store.beginSession();
      const newer = store.beginSession();
      yield* publish(rawModelConfigOptions(["shared-a", "shared-b"]), undefined, null, {
        sessionKey: newer,
      });
      yield* publish(rawModelConfigOptions(["shared-a", "shared-b", "old-only"]), undefined, null, {
        sessionKey: older,
      });
      assert.deepEqual((yield* store.get).selectableModelIds, ["shared-a", "shared-b"]);
      const oldProbe = store.beginSession();
      const newerLive = store.beginSession();
      yield* publish(rawModelConfigOptions(["shared-a", "shared-b"]), undefined, null, {
        sessionKey: newerLive,
      });
      yield* learnProbeConfigurations(
        store,
        [liveConfiguration(["shared-a", "old-only"])],
        oldProbe,
      );
      assert.deepEqual((yield* store.get).selectableModelIds, ["shared-a", "shared-b"]);
      yield* learnProbeConfigurations(
        store,
        [liveConfiguration(["shared-a", "shared-b", "new-only"])],
        store.beginSession(),
      );
      yield* publish(rawModelConfigOptions(["shared-a", "shared-b"]), undefined, null, {
        sessionKey: newerLive,
      });
      assert.deepEqual((yield* store.get).selectableModelIds, ["shared-a", "shared-b", "new-only"]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("confirms newly advertised choices from a shorter partial report", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cacheDir = yield* fs.makeTempDirectoryScoped();
      const store = yield* makeDevinModelCatalogStore({
        cacheDir,
        instanceId: ProviderInstanceId.make("devin-partial"),
        settings: DevinDriver.defaultConfig(),
      });
      yield* store.learn(liveConfiguration(["swe-2-1", "claude-opus-5-5-high", "gpt-5"]));
      yield* store.learn(liveConfiguration(["swe-2-1", "gpt-6"]));
      const state = yield* store.get;
      assert.deepEqual(state.selectableModelIds, [
        "swe-2-1",
        "claude-opus-5-5-high",
        "gpt-5",
        "gpt-6",
      ]);
      assert.isTrue(state.models.some((model) => model.id === "gpt-6"));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it("uses the richer session model state when a config report is fallback-only", () => {
    const modelState = {
      currentModelId: "synthetic-full-a",
      availableModels: ["synthetic-full-a", "synthetic-full-b", "fallback-a"].map((modelId) => ({
        modelId,
        name: modelId,
      })),
    } satisfies EffectAcpSchema.SessionModelState;
    const normalized = normalizeDevinLiveConfiguration(
      [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: "fallback-a",
          options: [
            { value: "fallback-a", name: "fallback-a" },
            { value: "fallback-b", name: "fallback-b" },
          ],
        },
      ] satisfies ReadonlyArray<EffectAcpSchema.SessionConfigOption>,
      undefined,
      modelState,
    );
    assert.deepEqual(
      normalized.models.map((model) => model.id),
      ["synthetic-full-a", "synthetic-full-b", "fallback-a"],
    );
    assert.equal(normalized.currentModelId, "fallback-a");
  });

  it("keeps distinct session choices when option and model reports tie", () => {
    const normalized = normalizeDevinLiveConfiguration(
      rawModelConfigOptions(["first", "shared"], "first"),
      undefined,
      {
        currentModelId: "second",
        availableModels: [
          { modelId: "shared", name: "Shared" },
          { modelId: "second", name: "Second" },
        ],
      },
    );
    assert.deepEqual(
      normalized.models.map(({ id }) => id),
      ["first", "shared", "second"],
    );
    assert.equal(normalized.currentModelId, "first");
  });

  it.effect("waits through a quiet gap after the two-model startup report", () =>
    Effect.gen(function* () {
      const fallback = rawModelConfigOptions(["swe-2-flash-medium", "swe-1-6-slow"]);
      const fixture = yield* makeProbeRuntime({ setupConfigOptions: fallback });
      const probing = yield* probeDevinSessionConfigurations(fixture.runtime).pipe(
        Effect.scoped,
        Effect.forkChild,
      );
      yield* TestClock.adjust("2 seconds");
      assert.isUndefined(probing.pollUnsafe());
      yield* fixture.emit(rawModelConfigOptions(["swe-2-1-medium", "full-b", "full-c"]));
      yield* TestClock.adjust("500 millis");
      const configurations = yield* Fiber.join(probing);
      assert.deepEqual(
        configurations.at(-1)?.models.map(({ id }) => id),
        ["swe-2-1-medium", "full-b", "full-c"],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps a larger report emitted 500 ms into the grace window", () =>
    Effect.gen(function* () {
      const fallback = rawModelConfigOptions(["swe-2-flash-medium", "swe-1-6-slow"]);
      const fixture = yield* makeProbeRuntime({ setupConfigOptions: fallback });
      const probing = yield* probeDevinSessionConfigurations(fixture.runtime).pipe(
        Effect.scoped,
        Effect.forkChild,
      );
      yield* TestClock.adjust("500 millis");
      yield* fixture.emit(rawModelConfigOptions(["swe-2-1-medium", "full-b", "full-c"]));
      yield* TestClock.adjust("500 millis");
      const configurations = yield* Fiber.join(probing);
      assert.deepEqual(
        configurations.at(-1)?.models.map(({ id }) => id),
        ["swe-2-1-medium", "full-b", "full-c"],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("confirms routing choices without switching the session model", () =>
    Effect.gen(function* () {
      const changes: string[] = [];
      const options = rawModelConfigOptions(["first", "swe-2-1-medium", "another"], "first");
      const fixture = yield* makeProbeRuntime({
        setupConfigOptions: options,
        configurationForModel: (id) => {
          changes.push(id);
          return options;
        },
      });
      const checking = yield* probeDevinSessionConfigurations(fixture.runtime, false).pipe(
        Effect.scoped,
        Effect.forkChild,
      );
      yield* TestClock.adjust("500 millis");
      const reports = yield* Fiber.join(checking);
      assert.deepEqual(
        reports[0]?.models.map(({ id }) => id),
        ["first", "swe-2-1-medium", "another"],
      );
      assert.deepEqual(changes, []);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "routes only models advertised by the current session, even with cached and custom models",
    () =>
      Effect.gen(function* () {
        const instanceId = ProviderInstanceId.make("devin-routing");
        const account = yield* providerWithCatalog(instanceId, emptyDevinModelCatalogState);
        const report = liveConfiguration(["available", "another"]);
        const cached = {
          ...emptyDevinModelCatalogState,
          models: liveConfiguration(["cached"]).models,
          selectableModelIds: ["cached"],
        };
        const passive = withDevinModelCatalog(account, cached, ["custom-missing"]);
        assert.isTrue(passive.models.find((model) => model.slug === "custom-missing")?.isCustom);
        const snapshot = devinRoutingSnapshot(account, cached, report, [
          "available",
          "custom-missing",
        ]);
        assert.deepEqual(
          snapshot.models.map((model) => model.slug),
          ["available", "another"],
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("probes lazy SWE options from the richer session model state", () =>
    Effect.gen(function* () {
      const fallback = rawModelConfigOptions(["fallback-a"], "fallback-a");
      const probedSwe = [
        ...rawModelConfigOptions(["fallback-a"], "swe-2-1-medium"),
        {
          id: "thought_level",
          name: "Thinking Level",
          category: "thought_level",
          type: "select",
          currentValue: "medium",
          options: [
            { value: "medium", name: "Medium" },
            { value: "high", name: "High" },
          ],
        },
        {
          id: "speed",
          name: "Speed",
          category: "speed",
          type: "select",
          currentValue: "standard",
          options: [
            { value: "standard", name: "Standard" },
            { value: "ultrafast", name: "Ultrafast" },
          ],
        },
      ] satisfies ReadonlyArray<EffectAcpSchema.SessionConfigOption>;
      const fixture = yield* makeProbeRuntime({
        setupConfigOptions: fallback,
        setupModels: {
          currentModelId: "swe-2-1-medium",
          availableModels: [
            { modelId: "fallback-a", name: "fallback-a" },
            { modelId: "swe-2-1-medium", name: "SWE-2.1 Medium" },
          ],
        },
        configurationForModel: (modelId) => (modelId === "swe-2-1-medium" ? probedSwe : fallback),
      });
      const probing = yield* probeDevinSessionConfigurations(fixture.runtime).pipe(
        Effect.scoped,
        Effect.forkChild,
      );
      yield* Effect.yieldNow;
      yield* TestClock.adjust("5 seconds");
      const configurations = yield* Fiber.join(probing);
      const probed = configurations.find(
        (configuration) => configuration.currentModelId === "swe-2-1-medium",
      );
      assert.deepEqual(
        probed?.configOptions.map((option) => option.id),
        ["thought_level", "speed"],
      );
      const initial = configurations.at(-1);
      assert.equal(initial?.currentModelId, "fallback-a");
      assert.deepEqual(
        initial?.models.map((model) => model.id),
        ["fallback-a", "swe-2-1-medium"],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("recovers a persisted fallback catalog from an ordered richer probe report", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cacheDir = yield* fs.makeTempDirectoryScoped();
      const store = yield* makeDevinModelCatalogStore({
        cacheDir,
        instanceId: ProviderInstanceId.make("devin-ordered-recovery"),
        settings: DevinDriver.defaultConfig(),
      });
      const fallback = rawModelConfigOptions(["fallback-a", "fallback-b"]);
      yield* store.learn(normalizeDevinLiveConfiguration(fallback));
      const full = rawModelConfigOptions([
        "fallback-a",
        "fallback-b",
        "synthetic-full-a",
        "synthetic-full-b",
      ]);
      const fixture = yield* makeProbeRuntime({
        setupConfigOptions: [],
        startupUpdates: [fallback],
      });
      const probing = yield* probeDevinSessionConfigurations(fixture.runtime).pipe(
        Effect.scoped,
        Effect.forkChild,
      );
      yield* Effect.yieldNow;
      assert.isUndefined(probing.pollUnsafe());
      yield* fixture.emit(full);
      yield* TestClock.adjust("500 millis");
      const configurations = yield* Fiber.join(probing);
      assert.isAtLeast(configurations.length, 1);
      yield* learnProbeConfigurations(store, configurations, store.beginSession());
      assert.deepEqual((yield* store.get).selectableModelIds, [
        "fallback-a",
        "fallback-b",
        "synthetic-full-a",
        "synthetic-full-b",
      ]);
      yield* learnProbeConfigurations(
        store,
        [liveConfiguration(["fallback-a", "fallback-b"])],
        store.beginSession(),
      );
      assert.deepEqual((yield* store.get).selectableModelIds, ["fallback-a", "fallback-b"]);
      yield* learnProbeConfigurations(store, configurations, store.beginSession());
      assert.deepEqual((yield* store.get).selectableModelIds, [
        "fallback-a",
        "fallback-b",
        "synthetic-full-a",
        "synthetic-full-b",
      ]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps confirmed choices when an equal-sized report swaps members", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cacheDir = yield* fs.makeTempDirectoryScoped();
      const store = yield* makeDevinModelCatalogStore({
        cacheDir,
        instanceId: ProviderInstanceId.make("devin-equal"),
        settings: DevinDriver.defaultConfig(),
      });
      yield* store.learn(liveConfiguration(["swe-2-1", "claude-opus-5-5-high"]));
      yield* store.learn(liveConfiguration(["swe-2-1", "gpt-6"]));
      assert.deepEqual((yield* store.get).selectableModelIds, [
        "swe-2-1",
        "claude-opus-5-5-high",
        "gpt-6",
      ]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("replaces a disjoint catalog", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cacheDir = yield* fs.makeTempDirectoryScoped();
      const store = yield* makeDevinModelCatalogStore({
        cacheDir,
        instanceId: ProviderInstanceId.make("devin-foreign"),
        settings: DevinDriver.defaultConfig(),
      });
      yield* store.learn(liveConfiguration(["swe-2-1", "claude-opus-5-5-high", "gpt-5"]));
      yield* store.learn(liveConfiguration(["other-a", "other-b"]));
      assert.deepEqual((yield* store.get).selectableModelIds, ["other-a", "other-b"]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "keeps the confirmed catalog when the first report after a restart is fallback-only",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cacheDir = yield* fs.makeTempDirectoryScoped();
        const input = {
          cacheDir,
          instanceId: ProviderInstanceId.make("devin-restart"),
          settings: DevinDriver.defaultConfig(),
        };
        const store = yield* makeDevinModelCatalogStore(input);
        yield* store.learn(liveConfiguration(["swe-2-1", "claude-opus-5-5-high", "gpt-5"]));
        const restarted = yield* makeDevinModelCatalogStore(input);
        yield* restarted.learn(liveConfiguration(["swe-2-1"]));
        const reloaded = yield* makeDevinModelCatalogStore(input);
        assert.deepEqual((yield* reloaded.get).selectableModelIds, [
          "swe-2-1",
          "claude-opus-5-5-high",
          "gpt-5",
        ]);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("recovers when a fallback-only first report is followed by the full catalog", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cacheDir = yield* fs.makeTempDirectoryScoped();
      const store = yield* makeDevinModelCatalogStore({
        cacheDir,
        instanceId: ProviderInstanceId.make("devin-fallback"),
        settings: DevinDriver.defaultConfig(),
      });
      yield* store.learn(liveConfiguration(["fallback-a", "fallback-b"]));
      assert.deepEqual((yield* store.get).selectableModelIds, ["fallback-a", "fallback-b"]);
      yield* store.learn(
        liveConfiguration(["fallback-a", "fallback-b", "swe-2-1", "claude-opus-5-5-high"]),
      );
      assert.deepEqual((yield* store.get).selectableModelIds, [
        "fallback-a",
        "fallback-b",
        "swe-2-1",
        "claude-opus-5-5-high",
      ]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("refreshes model settings even when the model list is unchanged", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const store = yield* makeDevinModelCatalogStore({
        cacheDir: yield* fs.makeTempDirectoryScoped(),
        instanceId: ProviderInstanceId.make("devin-same"),
        settings: DevinDriver.defaultConfig(),
      });
      yield* store.learn(normalizeDevinLiveConfiguration([configOptions[0]]));
      yield* store.learn(normalizeDevinLiveConfiguration(configOptions, modeState));
      const state = yield* store.get;
      assert.deepEqual(
        state.modelOptions["swe-2-1"]?.map((option) => option.id),
        ["thought_level", "speed"],
      );
      assert.deepEqual(
        state.sharedOptions.map((option) => option.id),
        ["_t3/session-mode"],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps shared options when a partial report advertises fewer capabilities", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cacheDir = yield* fs.makeTempDirectoryScoped();
      const store = yield* makeDevinModelCatalogStore({
        cacheDir,
        instanceId: ProviderInstanceId.make("devin-options"),
        settings: DevinDriver.defaultConfig(),
      });
      yield* store.learn(normalizeDevinLiveConfiguration(configOptions, modeState));
      yield* store.learn(
        normalizeDevinLiveConfiguration([
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "swe-2-1",
            options: [{ value: "swe-2-1", name: "SWE 2.1" }],
          },
        ] satisfies ReadonlyArray<EffectAcpSchema.SessionConfigOption>),
      );
      const state = yield* store.get;
      assert.deepEqual(
        state.sharedOptions.map((option) => option.id),
        ["_t3/session-mode"],
      );
      assert.deepEqual(
        state.modelOptions["swe-2-1"]?.map((option) => option.id),
        ["thought_level", "speed"],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("renders clear SWE names without changing transport IDs or live options", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const instanceId = ProviderInstanceId.make("devin-swe-names");
      const input = {
        cacheDir: yield* fs.makeTempDirectoryScoped(),
        instanceId,
        settings: DevinDriver.defaultConfig(),
      };
      const store = yield* makeDevinModelCatalogStore(input);
      yield* store.learn(
        sweLiveConfiguration({
          ids: [
            "swe-2-1-medium",
            "swe-2-1-priority",
            "swe-2-high",
            "swe-2-medium-priority",
            "swe-2-flash-medium",
            "swe-2-flash-medium-priority",
            "swe-2-flash-max",
          ],
          currentModelId: "swe-2-1-medium",
          thoughtLevels: ["medium", "low", "high", "xhigh", "max"],
          speeds: ["standard", "ultrafast"],
        }),
      );
      const restarted = yield* makeDevinModelCatalogStore(input);
      const provider = yield* providerWithCatalog(instanceId, yield* restarted.get);
      assert.deepEqual(
        provider.models.map((model) => [model.slug, model.name]),
        [
          ["swe-2-1-medium", "SWE-2.1"],
          ["swe-2-1-priority", "SWE-2.1 Priority"],
          ["swe-2-high", "SWE-2"],
          ["swe-2-medium-priority", "SWE-2 Priority"],
          ["swe-2-flash-medium", "SWE-2 Flash"],
          ["swe-2-flash-medium-priority", "SWE-2 Flash Priority"],
          ["swe-2-flash-max", "SWE-2 Flash Max"],
        ],
      );
      const swe = provider.models.find((model) => model.slug === "swe-2-1-medium");
      assert.deepEqual(
        swe?.capabilities?.optionDescriptors?.flatMap((option) =>
          option.type === "select"
            ? [[option.id, option.currentValue, option.options.map((choice) => choice.id)]]
            : [],
        ),
        [
          ["thought_level", "medium", ["low", "medium", "high", "xhigh", "max"]],
          ["speed", "standard", ["standard", "ultrafast"]],
        ],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps a bare SWE variant distinct from its configurable transport", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const instanceId = ProviderInstanceId.make("devin-swe-collision");
      const store = yield* makeDevinModelCatalogStore({
        cacheDir: yield* fs.makeTempDirectoryScoped(),
        instanceId,
        settings: DevinDriver.defaultConfig(),
      });
      yield* store.learn(
        sweLiveConfiguration({
          ids: ["swe-2-1", "swe-2-1-medium"],
          currentModelId: "swe-2-1",
        }),
      );
      const provider = yield* providerWithCatalog(instanceId, yield* store.get);
      assert.deepEqual(
        provider.models.map((model) => [model.slug, model.name]),
        [
          ["swe-2-1", "SWE-2.1"],
          ["swe-2-1-medium", "SWE-2.1 Medium"],
        ],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("recovers Flash options after a fallback-only report omits them", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const instanceId = ProviderInstanceId.make("devin-flash-fallback");
      const input = {
        cacheDir: yield* fs.makeTempDirectoryScoped(),
        instanceId,
        settings: DevinDriver.defaultConfig(),
      };
      const store = yield* makeDevinModelCatalogStore(input);
      yield* store.learn(
        sweLiveConfiguration({
          ids: ["swe-2-1-medium", "swe-2-flash-medium"],
          currentModelId: "swe-2-1-medium",
          thoughtLevels: ["medium", "low", "high", "xhigh", "max"],
          speeds: ["standard", "ultrafast"],
        }),
      );
      yield* store.learn(
        sweLiveConfiguration({
          ids: ["swe-2-flash-medium"],
          currentModelId: "swe-2-flash-medium",
        }),
      );
      assert.isFalse(Object.hasOwn((yield* store.get).modelOptions, "swe-2-flash-medium"));
      const restarted = yield* makeDevinModelCatalogStore(input);
      yield* restarted.learn(
        sweLiveConfiguration({
          ids: ["swe-2-flash-medium"],
          currentModelId: "swe-2-flash-medium",
          thoughtLevels: ["medium", "high", "max"],
          speeds: ["standard", "ultrafast"],
        }),
      );
      const provider = yield* providerWithCatalog(instanceId, yield* restarted.get);
      assert.deepEqual(
        provider.models.filter((model) => model.isDefault).map((model) => model.slug),
        ["swe-2-1-medium"],
      );
      const flash = provider.models.find((model) => model.slug === "swe-2-flash-medium");
      const flashThought = flash?.capabilities?.optionDescriptors?.find(
        (option) => option.id === "thought_level",
      );
      const flashSpeed = flash?.capabilities?.optionDescriptors?.find(
        (option) => option.id === "speed",
      );
      assert.deepEqual(
        flashThought?.type === "select"
          ? flashThought.options.map((choice) => choice.id)
          : undefined,
        ["medium", "high", "max"],
      );
      assert.deepEqual(
        flashSpeed?.type === "select" ? flashSpeed.options.map((choice) => choice.id) : undefined,
        ["standard", "ultrafast"],
      );
      const swe = provider.models.find((model) => model.slug === "swe-2-1-medium");
      const sweThought = swe?.capabilities?.optionDescriptors?.find(
        (option) => option.id === "thought_level",
      );
      assert.deepEqual(
        sweThought?.type === "select" ? sweThought.options.map((choice) => choice.id) : undefined,
        ["low", "medium", "high", "xhigh", "max"],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it("owns Devin metadata, settings defaults, and the scan usage reader", () => {
    assert.equal(DevinDriver.driverKind, "devin");
    assert.deepEqual(DevinDriver.metadata, {
      displayName: "Devin",
      supportsMultipleInstances: true,
    });
    assert.deepEqual(DevinDriver.defaultConfig(), {
      enabled: false,
      binaryPath: "",
      accountsDirectory: "",
      customModels: [],
    });
    assert.strictEqual(DevinDriver.usage, devinUsageReader);
    assert.equal(devinUsageReader.kind, "scan");
    assert.equal(devinUsageReader.provider, "devin");
  });

  it("builds a passive initial snapshot with only the fallback model", () => {
    const snapshot = buildInitialDevinProviderSnapshot(DevinDriver.defaultConfig()).pipe(
      Effect.runSync,
    );
    assert.equal(snapshot.enabled, false);
    assert.equal(snapshot.status, "disabled");
    assert.deepEqual(
      snapshot.models.map((model) => model.slug),
      ["default"],
    );
  });

  it("keeps pooled usage windows labeled Daily and Weekly while account labels stay separate", () => {
    const windows = devinQuotaWindows(
      {
        dailyQuotaRemainingPercent: 25,
        dailyQuotaResetAtUnix: Date.parse("2099-01-01T00:00:00Z") / 1000,
        weeklyQuotaRemainingPercent: 50,
        weeklyQuotaResetAtUnix: Date.parse("2099-01-08T00:00:00Z") / 1000,
      },
      { id: "account-1", label: "Ada" },
      Date.parse("2026-01-01T00:00:00Z"),
      "2026-01-01T00:00:00.000Z",
    );
    assert.deepEqual(
      windows.map((window) => window.label),
      ["Daily", "Weekly"],
    );
  });

  it.effect("learns live model and option configuration and persists it across refresh", () =>
    Effect.gen(function* () {
      const cacheDir = yield* Effect.acquireRelease(
        Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "devin-catalog-"))),
        (dir) => Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
      );
      const instanceId = ProviderInstanceId.make("devin-test");
      const settings = DevinDriver.defaultConfig();
      const store = yield* makeDevinModelCatalogStore({ cacheDir, instanceId, settings });
      const live = normalizeDevinLiveConfiguration(configOptions, modeState, null);

      assert.deepEqual(
        live.models.map((model) => model.id),
        ["swe-2-1", "claude-opus-5-5-high"],
      );
      assert.equal(live.currentModelId, "swe-2-1");
      assert.deepEqual(live.modelOptionIds, ["thought_level", "speed"]);
      yield* store.learn(live);
      const nativeCatalog = yield* decodeDevinNativeCatalog(
        JSON.stringify({
          families: [
            {
              family_uid: "swe-2-1",
              variants: [
                { model_uid: "swe-2-1", label: "SWE-2.1" },
                { model_uid: "swe-2-1-medium", label: "SWE-2.1 Medium" },
                { model_uid: "swe-2-1-low", label: "SWE-2.1 Low", description: null },
                { model_uid: "swe-2-1-max", label: "SWE-2.1 Max" },
                { model_uid: "swe-2-1-medium-lightning", label: "SWE-2.1 Ultrafast Medium" },
              ],
            },
            {
              family_uid: "claude-opus-5-5",
              variants: [{ model_uid: "claude-opus-5-5-high", label: "Claude Opus 5.5 High" }],
            },
          ],
        }),
      );
      yield* store.refreshNative(nativeCatalog);
      yield* store.learn(
        normalizeDevinLiveConfiguration(
          [
            {
              ...configOptions[0],
              currentValue: "swe-2-flash-medium",
              options: [
                { value: "swe-2-flash-medium", name: "SWE-2 Flash Medium" },
                { value: "swe-1-6-slow", name: "SWE-1.6 Slow" },
              ],
            },
          ],
          modeState,
        ),
      );
      yield* store.refreshNative({ families: [] });

      const restarted = yield* makeDevinModelCatalogStore({ cacheDir, instanceId, settings });
      const persisted = yield* restarted.get;
      assert.notDeepEqual(persisted, emptyDevinModelCatalogState);
      const base = yield* buildInitialDevinProviderSnapshot({
        ...settings,
        enabled: true,
      });
      const enriched = withDevinModelCatalog(
        {
          ...base,
          instanceId,
          driver: ProviderDriverKind.make("devin"),
          displayName: "Devin",
        },
        persisted,
        [],
      );
      assert.deepEqual(
        enriched.models.map((model) => model.slug),
        ["swe-2-flash-medium", "swe-1-6-slow"],
      );
      assert.lengthOf(persisted.models, 8);
      assert.equal(enriched.models[0]?.isDefault, true);
      assert.deepEqual(
        enriched.models[0]?.capabilities?.optionDescriptors?.map((option) => option.id),
        ["_t3/session-mode"],
      );
      yield* restarted.learn(live);
      const recovered = withDevinModelCatalog(enriched, yield* restarted.get, []);
      const swe = recovered.models.find((model) => model.slug === "swe-2-1");
      assert.deepEqual(
        swe?.capabilities?.optionDescriptors?.flatMap((option) =>
          option.type === "select" && option.id !== "_t3/session-mode"
            ? [[option.id, option.options.map((choice) => choice.id)]]
            : [],
        ),
        [
          ["thought_level", ["medium", "high"]],
          ["speed", ["standard", "lightning"]],
        ],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "upgrades a legacy collapsed cache on native refresh without dropping shared modes",
    () =>
      Effect.gen(function* () {
        const cacheDir = yield* Effect.acquireRelease(
          Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "devin-legacy-"))),
          (dir) => Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
        );
        const instanceId = ProviderInstanceId.make("devin-legacy");
        const settings = DevinDriver.defaultConfig();
        const seed = yield* makeDevinModelCatalogStore({ cacheDir, instanceId, settings });
        yield* seed.learn(
          normalizeDevinLiveConfiguration(
            [
              {
                ...configOptions[0],
                currentValue: "swe-2-flash-medium",
                options: [
                  { value: "swe-2-flash-medium", name: "SWE-2 Flash Medium" },
                  { value: "swe-1-6-slow", name: "SWE-1.6 Slow" },
                ],
              },
            ],
            modeState,
          ),
        );
        const existing = JSON.parse(
          yield* Effect.promise(() => NodeFSP.readFile(seed.filePath, "utf8")),
        );
        delete existing.state.selectableModelIds;
        existing.state.modelsFromModelSelect = true;
        yield* Effect.promise(() => NodeFSP.writeFile(seed.filePath, JSON.stringify(existing)));

        const upgraded = yield* makeDevinModelCatalogStore({ cacheDir, instanceId, settings });
        const catalog = yield* decodeDevinNativeCatalog(
          JSON.stringify({
            families: [
              {
                family_uid: "swe-2-1",
                variants: [
                  { model_uid: "swe-2-1-medium", label: "SWE-2.1 Medium" },
                  { model_uid: "swe-2-1-low", label: "SWE-2.1 Low", description: null },
                  { model_uid: "swe-2-1-max", label: "SWE-2.1 Max" },
                ],
              },
            ],
          }),
        );
        yield* upgraded.refreshNative(catalog);
        const state = yield* upgraded.get;
        assert.deepEqual(
          state.models.map((model) => model.id),
          ["swe-2-1-medium", "swe-2-1-low", "swe-2-1-max"],
        );
        assert.deepEqual(
          state.sharedOptions.map((option) => option.id),
          ["_t3/session-mode"],
        );
        assert.isUndefined(state.selectableModelIds);
        yield* upgraded.learn(normalizeDevinLiveConfiguration(configOptions, modeState));
        assert.deepEqual((yield* upgraded.get).selectableModelIds, [
          "swe-2-1",
          "claude-opus-5-5-high",
        ]);
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
