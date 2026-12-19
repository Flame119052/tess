import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { makeQoderAcpAdapterFlavor } from "./adapter.ts";
import { qoderModelsFromSession, makeQoderModelCatalog } from "./catalog.ts";
import {
  parseQoderAcpModelDescription,
  parseQoderListModels,
  qoderCreditRateFromAcp,
  qoderModelsFromIds,
  qoderModelsFromModelInfo,
  resolveQoderWireModelId,
  stripQoderDefaultSuffix,
} from "./models.ts";

const checkedAt = "2026-12-17T10:00:00.000Z";

describe("Qoder models", () => {
  it("reads --list-models only when it printed the MODEL header", () => {
    assert.deepEqual(
      parseQoderListModels({ code: 0, stdout: "MODEL\nauto\nqwen3.8-max\nqwen3.8-max\n\n" }),
      ["auto", "qwen3.8-max"],
    );
    assert.isUndefined(
      parseQoderListModels({
        code: 1,
        stdout: "Not logged in. Run `qodercli login` to authenticate.\n",
      }),
    );
    assert.isUndefined(parseQoderListModels({ code: 0, stdout: "Something else\nauto\n" }));
    assert.isUndefined(parseQoderListModels(undefined));
  });

  it("reads traits and the credit rate from an ACP model description", () => {
    const traits = parseQoderAcpModelDescription("Reasoning · Vision · New · 0.50x Credit");
    assert.deepEqual(traits, {
      reasoning: true,
      vision: true,
      isNew: true,
      isFree: false,
      priceFactor: 0.5,
    });
    assert.deepEqual(qoderCreditRateFromAcp(traits, checkedAt), { checkedAt, priceFactor: 0.5 });
    assert.deepEqual(
      qoderCreditRateFromAcp(parseQoderAcpModelDescription("Vision · Free"), checkedAt),
      { checkedAt, isFree: true },
    );
    assert.isUndefined(
      qoderCreditRateFromAcp(parseQoderAcpModelDescription("Reasoning"), checkedAt),
    );
    assert.deepEqual(stripQoderDefaultSuffix("Auto (default)"), { name: "Auto", isDefault: true });
    assert.deepEqual(stripQoderDefaultSuffix("Qwen3.8 Max"), {
      name: "Qwen3.8 Max",
      isDefault: false,
    });
  });

  it("maps SDK ModelInfo with its live promotion and skips BYOK and disabled models", () => {
    const models = qoderModelsFromModelInfo(
      [
        {
          value: "qwen3.8-max",
          displayName: "Qwen3.8 Max",
          priceFactor: 0.5,
          originalPriceFactor: 1,
          isNew: true,
          efforts: ["low", "high"],
          defaultEffort: "high",
          source: "system",
          promotion: {
            active: true,
            discount_factor: 0.5,
            before_promotion_price_factor: 1,
            timezone: "UTC",
            window_start: "14:00",
            window_end: "00:00",
            badge: { en: "Off-peak 50% off", zh: "闲时五折" },
          },
        },
        { value: "auto", displayName: "Auto", isDefault: true, tags: ["limited_time_free"] },
        { value: "my-claude", displayName: "My key", source: "byok", priceFactor: 1 },
        { value: "retired", displayName: "Retired", isEnabled: false },
        { displayName: "no value" },
      ],
      checkedAt,
    );
    assert.deepEqual(
      models.map((model) => model.slug),
      ["qwen3.8-max", "auto"],
    );
    const [max, auto] = models;
    assert.deepEqual(max?.creditRate, {
      checkedAt,
      priceFactor: 0.5,
      originalPriceFactor: 1,
      promotion: {
        active: true,
        discountFactor: 0.5,
        beforePromotionPriceFactor: 1,
        windowStart: "14:00",
        windowEnd: "00:00",
        timezone: "UTC",
        badge: "Off-peak 50% off",
      },
    });
    assert.equal(max?.badge, "new");
    const effort = max?.capabilities?.optionDescriptors?.[0];
    assert.equal(effort?.id, "reasoning_effort");
    assert.equal(effort?.type === "select" ? effort.options.length : 0, 2);
    assert.deepEqual(auto?.creditRate, { checkedAt, isFree: true });
    assert.isTrue(auto?.isDefault);
  });

  it.effect("reads the models a live ACP session offers and keeps one default", () =>
    Effect.gen(function* () {
      const session = qoderModelsFromSession(
        [
          {
            id: "model",
            name: "Model",
            type: "select",
            category: "model",
            currentValue: "qwen3.8-max",
            options: [
              { value: "auto", name: "Auto", description: "Free" },
              {
                value: "qwen3.8-max",
                name: "Qwen3.8 Max (default)",
                description: "Reasoning · New · 0.50x Credit",
              },
            ],
          },
          {
            id: "reasoning_effort",
            name: "Reasoning",
            type: "select",
            category: "thought_level",
            currentValue: "high",
            options: [
              { value: "low", name: "Low" },
              { value: "high", name: "High" },
            ],
          },
        ],
        null,
        checkedAt,
      );
      assert.deepEqual(
        session.map(({ slug, name, isDefault }) => ({ slug, name, isDefault })),
        [
          { slug: "auto", name: "Auto", isDefault: undefined },
          { slug: "qwen3.8-max", name: "Qwen3.8 Max", isDefault: true },
        ],
      );
      assert.equal(session[0]?.capabilities?.optionDescriptors?.length, 0);
      assert.equal(session[1]?.capabilities?.optionDescriptors?.[0]?.id, "reasoning_effort");

      const catalog = yield* makeQoderModelCatalog({ customModels: ["my-own"] });
      assert.isTrue(yield* catalog.learnSession(session));
      assert.isFalse(
        yield* catalog.learnSession(
          session.map((model) =>
            model.creditRate === undefined
              ? model
              : {
                  ...model,
                  creditRate: { ...model.creditRate, checkedAt: "2026-12-18T00:00:00Z" },
                },
          ),
        ),
      );
      const applied = yield* catalog.apply({
        enabled: true,
        models: qoderModelsFromIds(["Auto", "Qwen3.8-Max", "qwen3.8-flash"]),
      } as unknown as ServerProvider);
      assert.deepEqual(
        applied.models.map((model) => model.slug),
        ["auto", "qwen3.8-max", "qwen3.8-flash", "my-own"],
      );
      assert.deepEqual(
        applied.models.filter((model) => model.isDefault === true).map((model) => model.slug),
        ["qwen3.8-max"],
      );
      assert.equal(applied.models[1]?.creditRate?.priceFactor, 0.5);
    }),
  );

  it.effect("deduplicates --list-models display names against SDK internal slugs", () =>
    Effect.gen(function* () {
      const catalog = yield* makeQoderModelCatalog({ customModels: ["my-custom"] });
      const reported = qoderModelsFromModelInfo(
        [
          { value: "auto", displayName: "Auto", isDefault: true, priceFactor: 0.3 },
          {
            value: "ultimate",
            displayName: "Ultimate",
            isFree: true,
            priceFactor: 0,
            originalPriceFactor: 2,
          },
          { value: "gmodel_latest", displayName: "GLM-5.4", priceFactor: 0.8, isNew: true },
          { value: "dmodel", displayName: "DeepSeek-V4-Pro", priceFactor: 0.5 },
          { value: "mmodel_latest", displayName: "MiniMax-M4", priceFactor: 0.2, isNew: true },
          {
            value: "qmodel_38max",
            displayName: "Qwen3.8-Max",
            priceFactor: 0.5,
            promotion: {
              active: false,
              discount_factor: 0.4,
              before_promotion_price_factor: 0.5,
              timezone: "Asia/Singapore",
              window_start: "22:00",
              window_end: "08:00",
            },
          },
        ],
        checkedAt,
      );
      yield* catalog.setReported(reported);
      const applied = yield* catalog.apply({
        enabled: true,
        models: qoderModelsFromIds([
          "Auto",
          "Ultimate",
          "GLM-5.4",
          "DeepSeek-V4-Pro",
          "MiniMax-M4",
          "Qwen3.8-Max",
        ]),
      } as unknown as ServerProvider);
      assert.deepEqual(
        applied.models.map((model) => ({
          slug: model.slug,
          name: model.name,
          priceFactor: model.creditRate?.priceFactor,
        })),
        [
          { slug: "auto", name: "Auto", priceFactor: 0.3 },
          { slug: "ultimate", name: "Ultimate", priceFactor: 0 },
          { slug: "gmodel_latest", name: "GLM-5.4", priceFactor: 0.8 },
          { slug: "dmodel", name: "DeepSeek-V4-Pro", priceFactor: 0.5 },
          { slug: "mmodel_latest", name: "MiniMax-M4", priceFactor: 0.2 },
          { slug: "qmodel_38max", name: "Qwen3.8-Max", priceFactor: 0.5 },
          { slug: "my-custom", name: "my-custom", priceFactor: undefined },
        ],
      );
    }),
  );

  it.effect(
    "retains listed models across transient probe failures and clears them on sign-out or reset",
    () =>
      Effect.gen(function* () {
        const catalog = yield* makeQoderModelCatalog({ customModels: [] });
        const listed = qoderModelsFromIds(["Auto", "MiniMax-M4", "GLM-5.4"]);
        yield* catalog.setListed(listed);

        // Transient `--list-models` failure falls back to `[auto]` on the raw snapshot,
        // but `apply` retains the valid listed models for the same login.
        const duringOutage = yield* catalog.apply({
          enabled: true,
          auth: { status: "authenticated" },
          models: qoderModelsFromIds(["auto"]),
        } as unknown as ServerProvider);
        assert.deepEqual(
          duringOutage.models.map((model) => model.slug),
          ["Auto", "MiniMax-M4", "GLM-5.4"],
        );

        // Sign-out / account change resets all retained models unconditionally.
        yield* catalog.reset;
        const signedOut = yield* catalog.apply({
          enabled: true,
          auth: { status: "unauthenticated" },
          models: qoderModelsFromIds(["auto"]),
        } as unknown as ServerProvider);
        assert.deepEqual(
          signedOut.models.map((model) => model.slug),
          ["auto"],
        );
      }),
  );

  it.effect(
    "resolves canonical wire ids and saved display names (MiniMax-M4 -> mmodel_latest) without falling back to auto",
    () =>
      Effect.gen(function* () {
        const configOptions = [
          {
            id: "model",
            name: "Model",
            type: "select" as const,
            category: "model",
            currentValue: "auto",
            options: [
              { value: "auto", name: "Auto (default)" },
              { value: "mmodel_latest", name: "MiniMax-M4" },
              { value: "gmodel_latest", name: "GLM-5.4" },
            ],
          },
        ];

        assert.strictEqual(
          resolveQoderWireModelId({
            requested: "mmodel_latest",
            configOptions,
            modelState: null,
          }),
          "mmodel_latest",
        );
        assert.strictEqual(
          resolveQoderWireModelId({
            requested: "MiniMax-M4",
            configOptions,
            modelState: null,
          }),
          "mmodel_latest",
        );
        assert.strictEqual(
          resolveQoderWireModelId({
            requested: "Auto",
            configOptions,
            modelState: null,
          }),
          "auto",
        );
        assert.isUndefined(
          resolveQoderWireModelId({
            requested: "nonexistent-model",
            configOptions,
            modelState: null,
          }),
        );

        const appliedCalls: Array<{ readonly id: string; readonly value: string }> = [];
        const flavor = makeQoderAcpAdapterFlavor({
          instanceId: ProviderInstanceId.make("qoder"),
          command: "/fake/qodercli",
          environment: {},
          selfInvocation: { command: process.execPath, entrypoint: undefined },
        });
        assert.isDefined(flavor.applyModelSelection);
        const runtime = {
          getConfigOptions: Effect.succeed(configOptions),
          setConfigOption: (id: string, value: string) =>
            Effect.sync(() => {
              appliedCalls.push({ id, value });
              return configOptions;
            }),
          setSessionModel: () => Effect.void,
        };
        const startResult = { sessionSetupResult: { models: null } };

        const appliedDisplay = yield* flavor.applyModelSelection!({
          runtime: runtime as never,
          startResult: startResult as never,
          modelSelection: {
            instanceId: ProviderInstanceId.make("qoder"),
            model: "MiniMax-M4",
          },
        });
        assert.strictEqual(appliedDisplay, "mmodel_latest");

        const appliedCanonical = yield* flavor.applyModelSelection!({
          runtime: runtime as never,
          startResult: startResult as never,
          modelSelection: {
            instanceId: ProviderInstanceId.make("qoder"),
            model: "mmodel_latest",
          },
        });
        assert.strictEqual(appliedCanonical, "mmodel_latest");
        assert.deepEqual(appliedCalls, [
          { id: "model", value: "mmodel_latest" },
          { id: "model", value: "mmodel_latest" },
        ]);

        const rejected = yield* Effect.flip(
          flavor.applyModelSelection!({
            runtime: runtime as never,
            startResult: startResult as never,
            modelSelection: {
              instanceId: ProviderInstanceId.make("qoder"),
              model: "unknown-model",
            },
          }),
        );
        assert.strictEqual(rejected._tag, "AcpRequestError");
        if (rejected._tag === "AcpRequestError") {
          assert.strictEqual(rejected.code, -32602);
        }
        assert.strictEqual(appliedCalls.length, 2, "must not silently fall back to auto");
      }),
  );

  it.effect("does not merge different wire ids or route an ambiguous saved name", () =>
    Effect.gen(function* () {
      const catalog = yield* makeQoderModelCatalog({ customModels: [] });
      const entries = [
        { value: "wire_one", displayName: "Example Pro" },
        { value: "wire_two", displayName: "Example-Pro" },
      ];
      const models = qoderModelsFromModelInfo(entries, "2026-12-18T00:00:00.000Z");
      const snapshot = yield* catalog.apply({
        enabled: true,
        auth: { status: "authenticated" },
        models: [...qoderModelsFromIds(["Example-Pro"]), ...models],
      } as unknown as ServerProvider);
      assert.deepEqual(
        snapshot.models.map((model) => model.slug),
        ["wire_one", "wire_two"],
      );
      assert.isFalse(snapshot.models.some((model) => model.aliases?.includes("Example-Pro")));
      const selection = {
        configOptions: [],
        modelState: {
          currentModelId: "wire_one",
          availableModels: entries.map((entry) => ({
            modelId: entry.value,
            name: entry.displayName,
          })),
        },
      };
      assert.isUndefined(resolveQoderWireModelId({ ...selection, requested: "Example-Pro" }));
      assert.strictEqual(
        resolveQoderWireModelId({ ...selection, requested: "wire_two" }),
        "wire_two",
      );
    }),
  );

  it.effect(
    "collapses a stale 38-entry cache (19 display names + 19 canonical ids) into 19 single canonical choices",
    () =>
      Effect.gen(function* () {
        const pairs: ReadonlyArray<readonly [wireId: string, displayName: string]> = [
          ["auto", "Auto"],
          ["ultimate", "Ultimate"],
          ["performance", "Performance"],
          ["efficient", "Efficient"],
          ["lite", "Lite"],
          ["qmodel_latest", "Qwen4-Max"],
          ["qmodel_38max", "Qwen3.8-Max"],
          ["qfmodel", "Qwen3.8-Flash"],
          ["gmodel_latest", "GLM-5.4"],
          ["dmodel", "DeepSeek-V4-Pro"],
          ["mmodel_latest", "MiniMax-M4"],
          ["kmodel_latest", "Kimi-K3"],
          ["cmodel_opus", "Claude-Opus-4.7"],
          ["cmodel_sonnet", "Claude-Sonnet-4.6"],
          ["cmodel_haiku", "Claude-Haiku-4.5"],
          ["omodel_codex", "GPT-5.4-Codex"],
          ["omodel_mini", "GPT-5.4-Mini"],
          ["gem_pro", "Gemini-3.1-Pro"],
          ["gem_flash", "Gemini-3.1-Flash"],
        ];

        const displayEntries = qoderModelsFromIds(pairs.map(([, displayName]) => displayName));
        const canonicalEntries = qoderModelsFromModelInfo(
          pairs.map(([wireId, displayName], index) => ({
            value: wireId,
            displayName,
            description: "",
            priceFactor: index === 0 ? 1 : 0.2,
          })),
          checkedAt,
        );

        // Previous Tess cache exposed all 38 entries (display name + wire id for every model).
        const stale38 = [...displayEntries, ...canonicalEntries];
        assert.strictEqual(stale38.length, 38);

        const catalog = yield* makeQoderModelCatalog({ customModels: [] });
        const applied = yield* catalog.apply({
          enabled: true,
          auth: { status: "authenticated" },
          models: stale38,
        } as unknown as ServerProvider);

        assert.strictEqual(applied.models.length, 19);
        assert.deepEqual(
          applied.models.map((model) => model.slug),
          pairs.map(([wireId]) => wireId),
        );
        const minimaxChoices = applied.models.filter(
          (model) => model.slug === "mmodel_latest" || model.name === "MiniMax-M4",
        );
        assert.strictEqual(minimaxChoices.length, 1);
        assert.strictEqual(minimaxChoices[0]?.slug, "mmodel_latest");
        assert.strictEqual(minimaxChoices[0]?.name, "MiniMax-M4");
        assert.include(minimaxChoices[0]?.aliases ?? [], "MiniMax-M4");
        const currentOnly = yield* catalog.apply({ ...applied, models: canonicalEntries });
        assert.include(
          currentOnly.models.find((model) => model.slug === "mmodel_latest")?.aliases ?? [],
          "MiniMax-M4",
        );

        // Reversed cache order (canonical first, stale display second) also yields 19 canonical keys.
        const reversed = yield* catalog.apply({
          enabled: true,
          auth: { status: "authenticated" },
          models: [...canonicalEntries, ...displayEntries],
        } as unknown as ServerProvider);
        assert.strictEqual(reversed.models.length, 19);
        assert.deepEqual(
          reversed.models.map((model) => model.slug),
          pairs.map(([wireId]) => wireId),
        );
      }),
  );
});
