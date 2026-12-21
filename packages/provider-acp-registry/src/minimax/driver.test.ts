import { ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Acp from "effect-acp/compat";

import * as AcpRegistryRuntimeCoordinator from "../server/AcpRegistryRuntimeCoordinator.ts";
import { makeMiniMaxLiveHooks, miniMaxLiveConfiguration } from "./driver.ts";
import { MiniMaxCodeSettings } from "./settings.ts";

const decodeSettings = Schema.decodeSync(MiniMaxCodeSettings);
const instanceId = ProviderInstanceId.make("minimax-test");

const select = (
  id: string,
  category: string,
  currentValue: string,
  values: string[],
): Acp.SessionConfigOption =>
  ({
    id,
    category,
    type: "select",
    name: id,
    currentValue,
    options: values.map((value) => ({ value, name: value })),
  }) as Acp.SessionConfigOption;

const offered = [
  "minimax/example#thinking",
  "minimax/example#none-thinking",
  "custom_provider:test/example",
];

const sessionOptions = (currentModel: string): ReadonlyArray<Acp.SessionConfigOption> => [
  select("model", "model", currentModel, offered),
  select("permissionMode", "_permission", "default", ["default", "bypassPermissions"]),
  select("thinkingEffort", "thought_level", "high", ["low", "high"]),
  select("contextWindow", "model_config", "100", ["100", "200"]),
  select("advisor", "advisor", "off", ["off", "minimax/example#thinking"]),
];

describe("MiniMax live hooks", () => {
  it.effect("publishes live slash commands and skills for this instance only", () =>
    Effect.gen(function* () {
      const coordinator = yield* AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator;
      const hooks = makeMiniMaxLiveHooks({
        instanceId,
        settings: decodeSettings({}),
        coordinator,
      });
      yield* hooks.onAvailableCommandsUpdate([
        {
          name: "compact",
          description: "Compact the conversation",
          input: { type: "text", hint: "what to keep" },
        },
        { name: "$deep-research", description: "Research deeply" },
        {
          name: "review",
          description: "Review the branch",
          _meta: { "cognition.ai/category": "Skills" },
        },
        { name: "compact", description: "Duplicate advertisement" },
      ]);
      const published = Option.getOrUndefined(yield* coordinator.getAvailableCommands(instanceId));
      expect(published?.slashCommands).toEqual([
        {
          name: "compact",
          description: "Compact the conversation",
          input: { hint: "what to keep" },
        },
      ]);
      expect(published?.skills.map((skill) => skill.name)).toEqual(["deep-research", "review"]);
      expect(
        Option.isNone(
          yield* coordinator.getAvailableCommands(ProviderInstanceId.make("minimax-other")),
        ),
      ).toBe(true);
    }).pipe(Effect.provide(AcpRegistryRuntimeCoordinator.layer)),
  );

  it.effect("publishes only built-in models with the current model's own options", () =>
    Effect.gen(function* () {
      const coordinator = yield* AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator;
      const hooks = makeMiniMaxLiveHooks({
        instanceId,
        settings: decodeSettings({}),
        coordinator,
      });
      const catalogKey = yield* hooks.onSessionConfigurationUpdate(
        sessionOptions("minimax/example#thinking"),
        undefined,
        null,
        {},
      );
      expect(typeof catalogKey).toBe("string");
      const published = Option.getOrUndefined(yield* coordinator.getLiveConfiguration(instanceId));
      expect(published?.models.map((model) => model.id)).toEqual(offered.slice(0, 2));
      expect(published?.currentModelId).toBe("minimax/example#thinking");
      expect(published?.configOptions.map((option) => option.id)).toEqual([
        "thinkingEffort",
        "contextWindow",
        "advisor",
      ]);
      expect(published?.modelOptionIds).toEqual(["thinkingEffort", "contextWindow", "advisor"]);
      expect(published?.modelsFromModelSelect).toBe(true);

      const repeatedKey = yield* hooks.onSessionConfigurationUpdate(
        sessionOptions("minimax/example#thinking"),
        undefined,
        null,
        { lastCatalogKey: catalogKey ?? null },
      );
      expect(repeatedKey).toBe(catalogKey);
      const optionsOnly = Option.getOrUndefined(
        yield* coordinator.getLiveConfiguration(instanceId),
      );
      expect(optionsOnly?.models).toEqual([]);
      expect(optionsOnly?.currentModelId).toBeNull();
      expect(optionsOnly?.configOptions.map((option) => option.id)).toEqual([
        "thinkingEffort",
        "contextWindow",
        "advisor",
      ]);
    }).pipe(Effect.provide(AcpRegistryRuntimeCoordinator.layer)),
  );

  it("never leaks a BYOK current model or its options", () => {
    const configuration = miniMaxLiveConfiguration(
      decodeSettings({}),
      sessionOptions("custom_provider:test/example"),
      null,
    );
    expect(configuration.models.map((model) => model.id)).toEqual(offered.slice(0, 2));
    expect(configuration.currentModelId).toBeNull();
    expect(configuration.configOptions).toEqual([]);
    expect(configuration.modelOptionIds).toEqual([]);
  });

  it.effect("is a no-op without a runtime coordinator", () =>
    Effect.gen(function* () {
      const hooks = makeMiniMaxLiveHooks({
        instanceId,
        settings: decodeSettings({}),
        coordinator: undefined,
      });
      yield* hooks.onAvailableCommandsUpdate([{ name: "compact", description: "Compact" }]);
      const key = yield* hooks.onSessionConfigurationUpdate(
        sessionOptions("minimax/example#thinking"),
        undefined,
        null,
        {},
      );
      expect(key).toBeNull();
    }),
  );
});
