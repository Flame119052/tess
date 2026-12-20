import {
  DEFAULT_TESS_RUNTIME_CONFIG,
  ProviderInstanceId,
  TESS_MIND_JUDGE_MODEL,
  TESS_MIND_JUDGE_PROVIDER_INSTANCE_ID,
  TESS_MIND_TERRA_MODEL,
  TESS_MIND_TERRA_PROVIDER_INSTANCE_ID,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { TessModelClient } from "../TessModelClient.ts";
import { TessSubscriptionAdapter } from "../TessSubscriptionAdapter.ts";
import {
  defaultRoles,
  judgeFamilyConflict,
  judgeFamilyConflictOnSave,
  makeRoleCaller,
  rolesFromRuntimeConfig,
} from "./TessMindModels.ts";

async function runEffect<A>(effect: Effect.Effect<A, never, never>): Promise<A> {
  // oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests -- @effect/vitest is not initialized reliably in isolated vite-plus server runs.
  return Effect.runPromise(effect);
}

function mockClients(input: {
  readonly subscriptionText?: string;
  readonly localText?: string;
  readonly onSubscription?: () => void;
  readonly onLocal?: () => void;
}) {
  const subscription = Layer.mock(TessSubscriptionAdapter)({
    streamTurn: () => {
      input.onSubscription?.();
      return input.subscriptionText
        ? Stream.fromIterable([{ type: "text_delta" as const, text: input.subscriptionText }])
        : Stream.empty;
    },
    closeSession: () => Effect.succeed(true),
  });
  const local = Layer.mock(TessModelClient)({
    streamChat: () => {
      input.onLocal?.();
      return input.localText
        ? Stream.fromIterable([{ type: "text_delta" as const, text: input.localText }])
        : Stream.empty;
    },
  });
  return Layer.merge(subscription, local);
}

describe("TessMindModels roles", () => {
  it("defaults the working roles to Terra and the judge to Muse Ember", () => {
    const roles = defaultRoles().roles;
    expect(roles.every((r) => r.backend === "subscription")).toBe(true);
    expect(roles.find((r) => r.role === "judge")).toMatchObject({
      providerInstanceId: TESS_MIND_JUDGE_PROVIDER_INSTANCE_ID,
      model: TESS_MIND_JUDGE_MODEL,
    });
    expect(roles.find((r) => r.role === "dream")?.model).toBe("gpt-6.1-terra");
    expect(judgeFamilyConflictOnSave(roles, defaultRoles().roles)).toBeNull();
  });

  it("refuses a saved explicit Terra judge next to the Terra working roles", () => {
    const terraJudge = {
      providerInstanceId: TESS_MIND_TERRA_PROVIDER_INSTANCE_ID,
      model: TESS_MIND_TERRA_MODEL,
    };
    const roles = defaultRoles().roles.map((r) =>
      r.role === "judge" ? { ...r, ...terraJudge } : r,
    );
    expect(judgeFamilyConflictOnSave(roles, roles, { judgeExplicitlySaved: true })).toMatch(
      /judge/,
    );
    // An untouched built-in judge keeps the exemption even when a working role matches it.
    const sharedWithJudge = defaultRoles().roles.map((r) =>
      r.role === "scout"
        ? {
            ...r,
            providerInstanceId: TESS_MIND_JUDGE_PROVIDER_INSTANCE_ID,
            model: TESS_MIND_JUDGE_MODEL,
          }
        : r,
    );
    expect(judgeFamilyConflictOnSave(sharedWithJudge, defaultRoles().roles)).toBeNull();
    expect(
      judgeFamilyConflictOnSave(sharedWithJudge, sharedWithJudge, {
        judgeExplicitlySaved: true,
      }),
    ).toMatch(/judge/);
  });

  it("still refuses a judge the person points at a working role's model", () => {
    const current = defaultRoles().roles;
    const shared = {
      providerInstanceId: "opencode-main",
      model: "opencode/deepseek-v4.1-flash-free",
    };
    const next = current.map((r) =>
      r.role === "judge" || r.role === "scout" ? { ...r, ...shared } : r,
    );
    expect(judgeFamilyConflictOnSave(next, current)).toMatch(/judge/);
  });

  it("refuses an explicit judge that is the same model as a role it grades, in either tier", () => {
    const roles = defaultRoles().roles;
    const shared = {
      providerInstanceId: "opencode-main",
      model: "opencode/deepseek-v4.1-flash-free",
    };
    const sameSub = roles.map((r) =>
      r.role === "judge" || r.role === "scout" ? { ...r, ...shared } : r,
    );
    expect(judgeFamilyConflict(sameSub)).toMatch(/judge/);
    const local = roles.map((r) => ({
      ...r,
      backend: "local" as const,
      localBaseUrl: "http://127.0.0.1:18431/v1",
    }));
    expect(judgeFamilyConflict(local)).toMatch(/judge/);
  });

  it("routes a cloud role to its subscription model without touching the local fallback", async () => {
    let subscriptionCalls = 0;
    let localCalls = 0;
    await runEffect(
      Effect.gen(function* () {
        const layer = mockClients({
          subscriptionText: '{"ops":[]}',
          onSubscription: () => subscriptionCalls++,
          onLocal: () => localCalls++,
        });
        const caller = yield* makeRoleCaller.pipe(Effect.provide(layer));
        const role = defaultRoles().roles.find((r) => r.role === "dream")!;
        const completion = yield* caller({
          config: role,
          system: "system",
          user: "user",
          maxTokens: 100,
          allowRemote: true,
        });
        expect(completion?.text).toBe('{"ops":[]}');
      }),
    );
    expect(subscriptionCalls).toBe(1);
    expect(localCalls).toBe(0);
  });

  it("closes the subscription session when a role is interrupted", async () => {
    const closed: string[] = [];
    await runEffect(
      Effect.gen(function* () {
        const started = yield* Deferred.make<string>();
        const subscription = Layer.mock(TessSubscriptionAdapter)({
          streamTurn: ({ sessionId }) =>
            Stream.fromEffect(
              Deferred.succeed(started, sessionId).pipe(Effect.andThen(Effect.never)),
            ),
          closeSession: (sessionId) =>
            Effect.sync(() => {
              closed.push(sessionId);
              return true;
            }),
        });
        const caller = yield* makeRoleCaller.pipe(Effect.provide(subscription));
        const role = defaultRoles().roles.find((entry) => entry.role === "dream")!;
        const judgment = yield* caller({
          config: role,
          system: "system",
          user: "user",
          maxTokens: 100,
          allowRemote: true,
        }).pipe(Effect.forkChild);
        const sessionId = yield* Deferred.await(started);
        yield* Fiber.interrupt(judgment);
        expect(closed).toEqual([sessionId]);
      }),
    );
  });

  it("never falls back to cloud when a local role is unavailable", async () => {
    let subscriptionCalls = 0;
    let localCalls = 0;
    await runEffect(
      Effect.gen(function* () {
        const layer = mockClients({
          subscriptionText: "cloud",
          onSubscription: () => subscriptionCalls++,
          onLocal: () => localCalls++,
        });
        const caller = yield* makeRoleCaller.pipe(Effect.provide(layer));
        const role = {
          ...defaultRoles().roles.find((r) => r.role === "dream")!,
          backend: "local" as const,
          localBaseUrl: "http://127.0.0.1:18431/v1",
          localModel: "missing-local-model",
        };
        const completion = yield* caller({
          config: role,
          system: "system",
          user: "user",
          maxTokens: 100,
          allowRemote: true,
        });
        expect(completion).toBeNull();
      }),
    );
    expect(localCalls).toBe(1);
    expect(subscriptionCalls).toBe(0);
  });

  it("does not invent a default local model when none is configured", async () => {
    let subscriptionCalls = 0;
    let localCalls = 0;
    await runEffect(
      Effect.gen(function* () {
        const layer = mockClients({
          subscriptionText: "cloud",
          localText: "local",
          onSubscription: () => subscriptionCalls++,
          onLocal: () => localCalls++,
        });
        const caller = yield* makeRoleCaller.pipe(Effect.provide(layer));
        const role = {
          ...defaultRoles().roles.find((r) => r.role === "dream")!,
          backend: "local" as const,
          localBaseUrl: "http://127.0.0.1:18431/v1",
          localModel: "",
        };
        const completion = yield* caller({
          config: role,
          system: "system",
          user: "user",
          maxTokens: 100,
          allowRemote: true,
        });
        expect(completion).toBeNull();
      }),
    );
    expect(localCalls).toBe(0);
    expect(subscriptionCalls).toBe(0);
  });

  it("does not replace a failed cloud role with a local model", async () => {
    let subscriptionCalls = 0;
    let localCalls = 0;
    await runEffect(
      Effect.gen(function* () {
        const layer = mockClients({
          localText: "local",
          onSubscription: () => subscriptionCalls++,
          onLocal: () => localCalls++,
        });
        const caller = yield* makeRoleCaller.pipe(Effect.provide(layer));
        const role = defaultRoles().roles.find((r) => r.role === "dream")!;
        const completion = yield* caller({
          config: role,
          system: "system",
          user: "user",
          maxTokens: 100,
          allowRemote: true,
        });
        expect(completion).toBeNull();
      }),
    );
    expect(subscriptionCalls).toBe(1);
    expect(localCalls).toBe(0);
  });
});

describe("Tess runtime role overrides", () => {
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
      providerInstanceId: TESS_MIND_JUDGE_PROVIDER_INSTANCE_ID,
      model: TESS_MIND_JUDGE_MODEL,
    });
  });
});
