import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProviderAgentUsageLimitsReaders } from "@t3tools/provider-core/server/agentUsageLimits";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as AgentUsageLimitsReaders from "./agentUsageLimitsReaders.ts";

const layerTest = AgentUsageLimitsReaders.layer.pipe(Layer.provideMerge(NodeServices.layer));

it.layer(layerTest)("agent usage limits readers", (it) => {
  it.effect("maps the Devin agent id to Devin's own quota reader", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();
      const mapped = yield* ProviderAgentUsageLimitsReaders;
      const reader = yield* mapped.forAgent("devin", { HOME: home });
      expect(reader).toBeDefined();
      const limits = yield* reader!.read;
      // Devin names its own driver, so the panel attributes these bars to Devin rather than
      // to the ACP registry instance hosting it.
      expect(limits.usageDriver).toBe("devin");
      expect(limits.windows).toEqual([]);
      expect(limits.unavailable?.message).toBe("Sign in to Devin CLI to see usage limits.");
    }),
  );

  it.effect("has no quota reader for an agent that publishes none", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();
      const mapped = yield* ProviderAgentUsageLimitsReaders;
      for (const agentId of ["cline", "copilot", "mistral-vibe", "zcode", "mock-agent"]) {
        expect(yield* mapped.forAgent(agentId, { HOME: home })).toBeUndefined();
      }
    }),
  );
});
