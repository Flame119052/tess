import { assert, describe, it } from "@effect/vitest";
import type { ServerProvider } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { qoderModelsFromSession, makeQoderModelCatalog } from "./catalog.ts";
import {
  parseQoderAcpModelDescription,
  parseQoderListModels,
  qoderCreditRateFromAcp,
  qoderModelsFromIds,
  qoderModelsFromModelInfo,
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
});
