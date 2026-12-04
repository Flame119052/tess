import { describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_TESS_RUNTIME_CONFIG,
  ProviderInstanceId,
  TESS_MIND_SWE_MODEL,
  TESS_MIND_SWE_PROVIDER_INSTANCE_ID,
  TESS_MIND_TERRA_MODEL,
  TESS_MIND_TERRA_PROVIDER_INSTANCE_ID,
  type TessMindRole,
  type TessMindRoleConfig,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import {
  TessModelClient,
  type TessModelChatRequest,
  type TessModelStreamChunk,
} from "../TessModelClient.ts";
import * as TessSubscriptionAdapter from "../TessSubscriptionAdapter.ts";
import {
  defaultRoles,
  judgeFamilyConflict,
  makeRoleCaller,
  rolesFromRuntimeConfig,
} from "./TessMindModels.ts";

const text = (value: string): TessModelStreamChunk => ({ type: "text_delta", text: value });
const finish: TessModelStreamChunk = { type: "finish", finishReason: "stop" };

const roleConfig = (role: TessMindRole): TessMindRoleConfig => {
  const config = defaultRoles().roles.find((candidate) => candidate.role === role);
  if (config === undefined) throw new Error(`missing role ${role}`);
  return config;
};

const makeHarness = (options?: { readonly failTurns?: boolean }) => {
  const opened: Array<TessSubscriptionAdapter.TessSubscriptionSessionRequest> = [];
  const spoken: Array<string> = [];
  const localRequests: Array<TessModelChatRequest> = [];
  const subscriptionError = new TessSubscriptionAdapter.TessSubscriptionError({
    code: "session_failed",
    detail: "subscription turn failed",
  });
  const driver: TessSubscriptionAdapter.TessSubscriptionDriver = {
    describe: (request) =>
      Effect.succeed({
        instanceId: request.providerInstanceId,
        driverKind: "codex",
        enabled: true,
        modelIds: [request.model],
      }),
    openSession: (request) =>
      Effect.sync(() => {
        opened.push(request);
        return {
          stream: ({ text: input }) =>
            Stream.unwrap(
              Effect.sync(() => {
                spoken.push(input);
              }).pipe(
                Effect.as(
                  options?.failTurns === true
                    ? Stream.fail(subscriptionError)
                    : Stream.fromIterable([text("subscription answer"), finish]),
                ),
              ),
            ),
          close: Effect.void,
        };
      }),
  };
  const layers = Layer.mergeAll(
    TessSubscriptionAdapter.layerWithDriver(driver),
    Layer.succeed(
      TessModelClient,
      TessModelClient.of({
        streamChat: (request) =>
          Stream.unwrap(
            Effect.sync(() => {
              localRequests.push(request);
            }).pipe(Effect.as(Stream.fromIterable([text("local answer"), finish]))),
          ),
      }),
    ),
  );
  return { opened, spoken, localRequests, layers };
};

describe("TessMindModels roles", () => {
  it("defaults every role to a subscription model and keeps the judge a different family", () => {
    const roles = defaultRoles().roles;
    expect(roles.every((role) => role.backend === "subscription")).toBe(true);
    expect(roles.find((role) => role.role === "judge")?.model).toBe(TESS_MIND_SWE_MODEL);
    expect(roles.find((role) => role.role === "dream")?.model).toBe(TESS_MIND_TERRA_MODEL);
    expect(judgeFamilyConflict(roles)).toBeNull();
  });

  it("refuses a judge that is the same model as a role it grades", () => {
    const roles = defaultRoles().roles.map((role) =>
      role.role === "judge"
        ? {
            ...role,
            providerInstanceId: TESS_MIND_TERRA_PROVIDER_INSTANCE_ID,
            model: TESS_MIND_TERRA_MODEL,
          }
        : role,
    );
    expect(judgeFamilyConflict(roles)).toMatch(/judge/);
  });

  it("projects runtime overrides into the Personality role contract without forking it", () => {
    const projected = rolesFromRuntimeConfig({
      ...DEFAULT_TESS_RUNTIME_CONFIG,
      roleModels: {
        ...DEFAULT_TESS_RUNTIME_CONFIG.roleModels,
        dreaming: null,
        selfImprovementScout: {
          instanceId: ProviderInstanceId.make("opencode-main"),
          model: "opencode/deepseek-v4.1-flash-free",
        },
      },
    });

    expect(projected.roles.find((role) => role.role === "dream")).toMatchObject({
      backend: "brain",
    });
    expect(projected.roles.find((role) => role.role === "scout")).toMatchObject({
      backend: "subscription",
      providerInstanceId: "opencode-main",
      model: "opencode/deepseek-v4.1-flash-free",
    });
    expect(projected.roles.find((role) => role.role === "researcher")).toMatchObject({
      backend: "subscription",
      providerInstanceId: TESS_MIND_TERRA_PROVIDER_INSTANCE_ID,
      model: TESS_MIND_TERRA_MODEL,
    });
    expect(projected.roles.find((role) => role.role === "judge")).toMatchObject({
      backend: "subscription",
      providerInstanceId: TESS_MIND_SWE_PROVIDER_INSTANCE_ID,
      model: TESS_MIND_SWE_MODEL,
    });
  });

  it.effect("runs a subscription role on one warm tool-less session and never calls local", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const caller = yield* makeRoleCaller;
      const config = roleConfig("dream");
      const input = {
        config,
        system: "You are the dreaming role.",
        user: "first dream input",
        maxTokens: 200,
        allowRemote: true,
      };

      const first = yield* caller(input);
      const second = yield* caller({ ...input, user: "second dream input" });

      expect(first?.backend).toBe("brain-subscription");
      expect(second?.backend).toBe("brain-subscription");
      expect(first?.model).toBe(`${TESS_MIND_TERRA_PROVIDER_INSTANCE_ID}/${TESS_MIND_TERRA_MODEL}`);
      expect(harness.localRequests).toEqual([]);
      expect(harness.opened).toHaveLength(1);
      expect(harness.opened[0]).toMatchObject({
        sessionId: "tess-mind-dream",
        providerInstanceId: TESS_MIND_TERRA_PROVIDER_INSTANCE_ID,
        model: TESS_MIND_TERRA_MODEL,
        tools: [],
        mcpServers: [],
      });
      expect(harness.opened[0]?.systemPrompt).not.toContain("Tools you may call:");
      expect(harness.spoken).toEqual(["first dream input", "second dream input"]);
    }).pipe(Effect.provide(harness.layers));
  });

  it.effect("falls back to the loopback model only after the subscription turn fails", () => {
    const harness = makeHarness({ failTurns: true });
    return Effect.gen(function* () {
      const caller = yield* makeRoleCaller;
      const result = yield* caller({
        config: { ...roleConfig("scout"), localModel: "qwen-local" },
        system: "You are the scout role.",
        user: "research this",
        maxTokens: 200,
        allowRemote: true,
      });

      expect(result).toMatchObject({
        backend: "local",
        text: "local answer",
        model: "local:qwen-local",
      });
      expect(harness.spoken).toEqual(["research this"]);
      expect(harness.localRequests).toHaveLength(1);
      expect(harness.localRequests[0]).toMatchObject({
        providerMode: "openai-compatible",
        baseUrl: "http://127.0.0.1:18431/v1",
        model: "qwen-local",
        tools: [],
      });
    }).pipe(Effect.provide(harness.layers));
  });
});
