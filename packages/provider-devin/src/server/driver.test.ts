// oxlint-disable effecttsgo/node-builtin-import -- Temporary cache fixtures use host paths.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as EffectAcpSchema from "effect-acp/compat";

import { DevinDriver } from "./driver.ts";
import { resolveDevinExecutable } from "./executable.ts";
import { devinUsageReader } from "./devinUsageScan.ts";
import { devinQuotaWindows } from "./devinUsageLimits.ts";
import {
  decodeDevinNativeCatalog,
  type DevinModelCatalogState,
  emptyDevinModelCatalogState,
  makeDevinModelCatalogStore,
  normalizeDevinLiveConfiguration,
  withDevinModelCatalog,
} from "./devinModelDiscovery.ts";
import { buildInitialDevinProviderSnapshot } from "./status.ts";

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
