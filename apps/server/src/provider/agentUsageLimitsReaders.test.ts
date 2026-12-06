import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProviderAgentUsageLimitsReaders } from "@t3tools/provider-core/server/agentUsageLimits";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as AgentUsageLimitsReaders from "./agentUsageLimitsReaders.ts";
import { makeCopilotUsageLimitsReader } from "./copilotUsageLimits.ts";
import { makeGlmUsageLimitsReader } from "./glmUsageLimits.ts";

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

  it.effect("maps hosted agents with an honest quota source and explains the rest", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();
      const mapped = yield* ProviderAgentUsageLimitsReaders;
      for (const agentId of ["mistral-vibe", "github-copilot-cli", "glm-acp-agent", "zcode-acp"]) {
        expect(yield* mapped.forAgent(agentId, { HOME: home })).toBeDefined();
      }
      for (const agentId of ["cline"]) {
        const reader = yield* mapped.forAgent(agentId, { HOME: home });
        const limits = yield* reader!.read;
        expect(limits.unavailable?.reason).toBe("unsupported");
        expect(limits.unavailable?.message).toBeTruthy();
      }
      expect(yield* mapped.forAgent("mock-agent", { HOME: home })).toBeUndefined();
    }),
  );

  it.effect("reads Copilot's premium quota with the keychain login", () =>
    Effect.gen(function* () {
      let authorization: string | undefined;
      const reader = makeCopilotUsageLimitsReader(
        {},
        {
          readKeychainToken: async () => "copilot-test-token",
          fetch: async (_url, init) => {
            authorization = new Headers(init?.headers).get("authorization") ?? undefined;
            return new Response(
              JSON.stringify({
                id: 146615010,
                copilot_plan: "individual",
                quota_reset_date_utc: "2027-01-01T00:00:00.000Z",
                quota_snapshots: {
                  premium_interactions: {
                    percent_remaining: 75,
                    remaining: 150,
                    entitlement: 200,
                    unlimited: false,
                  },
                  chat: { percent_remaining: 100, entitlement: 0, unlimited: true },
                },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          },
        },
      );
      const limits = yield* reader.read;
      expect(authorization).toBe("Bearer copilot-test-token");
      expect(limits.usageDriver).toBe("github-copilot-cli");
      expect(limits.windows).toEqual([
        {
          id: "copilot-premium_interactions",
          kind: "monthly",
          label: "Premium interactions",
          usedPercent: 25,
          resetsAt: "2027-01-01T00:00:00.000Z",
        },
      ]);
    }),
  );
  it.effect("reads GLM token and MCP quotas with Z.AI's raw-key authentication", () =>
    Effect.gen(function* () {
      let authorization: string | undefined;
      const reader = makeGlmUsageLimitsReader(
        { Z_AI_API_KEY: "glm-test-token" },
        {
          fetch: async (_url, init) => {
            authorization = new Headers(init?.headers).get("authorization") ?? undefined;
            return new Response(
              JSON.stringify({
                code: 200,
                success: true,
                data: {
                  level: "pro",
                  limits: [
                    {
                      type: "TOKENS_LIMIT",
                      unit: 3,
                      number: 5,
                      percentage: 40,
                      nextResetTime: 1798758000000,
                    },
                    {
                      type: "TIME_LIMIT",
                      percentage: 20,
                      currentValue: 20,
                      usage: 100,
                      nextResetTime: 1798758000000,
                    },
                  ],
                },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          },
        },
      );
      const limits = yield* reader.read;
      expect(authorization).toBe("glm-test-token");
      expect(limits.usageDriver).toBe("glm-acp-agent");
      expect(limits.plan).toBe("GLM pro");
      expect(limits.windows.map((window) => [window.id, window.usedPercent])).toEqual([
        ["glm-tokens-session-0", 40],
        ["glm-mcp-monthly", 20],
      ]);
    }),
  );
});
