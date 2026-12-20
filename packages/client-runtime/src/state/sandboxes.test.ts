import {
  AuthAccessReadScope,
  AuthAccessWriteScope,
  AuthTerminalOperateScope,
  EnvironmentId,
  SandboxOperationError,
  WS_METHODS,
  type AuthEnvironmentScope,
  type AuthSessionState,
  type SandboxBox,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import { EnvironmentRegistry } from "../connection/registry.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  BearerConnectionTarget,
  type PreparedConnection,
} from "../connection/model.ts";
import * as RpcHttp from "../rpc/http.ts";
import type { RpcSession } from "../rpc/session.ts";
import { createCommandPermissions } from "./commandPermissions.ts";
import { createPeerLinkEnvironmentAtoms } from "./peerLinks.ts";
import { createEnvironmentSessionAtoms } from "./session.ts";
import {
  canAdoptSandbox,
  canForgetManagedSandbox,
  canRemoveSandbox,
  createSandboxEnvironmentAtoms,
  duplicateSandboxKey,
  hasVerifiedSandboxConnection,
  isExactSandboxNameConfirmation,
  isSameSandbox,
  managedLinkForBox,
  provisionNameIsValid,
  resolveProvisionRequestId,
  sandboxAdoptInput,
  sandboxForgetInput,
  sandboxKey,
  sandboxProvisionInput,
  sandboxProvisionOutcome,
  sandboxRemoveInput,
  validProvisionName,
  type ProvisionRequestIntent,
} from "./sandboxes.ts";

const env = EnvironmentId.make("primary");

// The server requires access:read to list, and access:write + terminal:operate to write.
const READ_SCOPES = [AuthAccessReadScope] as const;
const WRITE_SCOPES = [AuthAccessWriteScope, AuthTerminalOperateScope] as const;

const grant = (scopes: ReadonlyArray<AuthEnvironmentScope>): AuthSessionState => ({
  authenticated: true,
  auth: {
    policy: "remote-reachable",
    bootstrapMethods: [],
    sessionMethods: [],
    sessionCookieName: "test",
  },
  scopes: [...scopes],
  permissions: [...scopes],
});

const box = (overrides: Partial<SandboxBox> = {}): SandboxBox => ({
  provider: "instabox",
  accountId: "123",
  boxId: "box-1",
  name: "alpha",
  state: "running",
  ...overrides,
});

describe("sandbox identity and pure inputs", () => {
  it("keys identity by provider, account and immutable box id, never by name", () => {
    expect(sandboxKey(box())).toBe("instabox:123:box-1");
    expect(isSameSandbox(box(), box({ name: "renamed" }))).toBe(true);
    expect(isSameSandbox(box(), box({ accountId: "999" }))).toBe(false);
    expect(isSameSandbox(box(), box({ boxId: "box-2" }))).toBe(false);
    expect(duplicateSandboxKey([box(), box({ name: "same id, other name" })])).toBe(
      "instabox:123:box-1",
    );
    expect(duplicateSandboxKey([box(), box({ boxId: "box-2" })])).toBeNull();
  });

  it("accepts only the provider's provision-name bounds, trimmed", () => {
    expect(validProvisionName(" alpha-1 ")).toBe("alpha-1");
    expect(provisionNameIsValid("a".repeat(64))).toBe(true);
    expect(provisionNameIsValid("a".repeat(65))).toBe(false);
    expect(provisionNameIsValid("")).toBe(false);
    expect(provisionNameIsValid("-leading-dash")).toBe(false);
    expect(provisionNameIsValid("has/slash")).toBe(false);
    expect(provisionNameIsValid("has;semicolon")).toBe(false);
  });

  it("refuses removal for an unknown-state box", () => {
    expect(canRemoveSandbox(box())).toBe(true);
    expect(canRemoveSandbox(box({ state: "stopped" }))).toBe(true);
    expect(canRemoveSandbox(box({ state: "unknown" }))).toBe(false);
  });

  it("requires the typed confirmation to be the exact box name", () => {
    expect(isExactSandboxNameConfirmation(box(), "alpha")).toBe(true);
    expect(isExactSandboxNameConfirmation(box(), "Alpha")).toBe(false);
    expect(isExactSandboxNameConfirmation(box(), " alpha")).toBe(false);
    expect(isExactSandboxNameConfirmation(box(), "alpha ")).toBe(false);
    expect(sandboxRemoveInput(box(), "alpha")).toEqual({
      accountId: "123",
      boxId: "box-1",
      confirmedName: "alpha",
    });
    expect(sandboxRemoveInput(box(), "beta")).toBeNull();
  });

  it("keeps one request id across a retry of the same name and renews it for a new name", () => {
    let generated = 0;
    const generate = () => `uuid-${++generated}`;
    const intent: ProvisionRequestIntent = { name: "alpha", requestId: "uuid-1" };
    expect(resolveProvisionRequestId(intent, "alpha", generate)).toBe("uuid-1");
    expect(generated).toBe(0);
    // A new name is a new attempt: the generator runs.
    expect(resolveProvisionRequestId(intent, "beta", generate)).toBe("uuid-1");
    expect(resolveProvisionRequestId(null, "beta", generate)).toBe("uuid-2");
    // No secure generator: a retry still reuses its id, a new attempt gets none.
    expect(resolveProvisionRequestId(intent, "alpha", () => null)).toBe("uuid-1");
    expect(resolveProvisionRequestId(null, "beta", () => null)).toBeNull();
    expect(sandboxProvisionInput(" alpha ", "uuid-1")).toEqual({
      name: "alpha",
      requestId: "uuid-1",
    });
    expect(sandboxProvisionInput(" alpha ", "uuid-1", true)).toEqual({
      name: "alpha",
      requestId: "uuid-1",
      connect: true,
    });
    expect(sandboxProvisionInput("bad/name", "uuid-1")).toBeNull();
  });

  it("counts only an explicit linked result as connected", () => {
    expect(sandboxProvisionOutcome({ connection: "linked" })).toBe("linked");
    expect(sandboxProvisionOutcome({ connection: "setup-needed" })).toBe("setup-needed");
    expect(sandboxProvisionOutcome({})).toBe("unverified");
  });

  it("matches managed links by immutable identity and gates adopt and retire", () => {
    const link = {
      provider: "instabox",
      accountId: "123",
      boxId: "box-1",
      environmentId: "home-env",
      targetEnvironmentId: "box-env",
      origin: "created",
      state: "active",
      revision: 3,
    } as const;
    expect(managedLinkForBox([link], box())).toEqual(link);
    // A renamed box is the same identity; another account or id is not.
    expect(managedLinkForBox([link], box({ name: "renamed" }))).toEqual(link);
    expect(managedLinkForBox([link], box({ accountId: "999" }))).toBeNull();
    expect(managedLinkForBox([link], box({ boxId: "box-2" }))).toBeNull();

    const unverifiedLink = {
      provider: "instabox",
      accountId: "123",
      boxId: "box-1",
      environmentId: "home-env",
      origin: "created",
      state: "active",
      revision: 3,
    } as const;
    expect(hasVerifiedSandboxConnection(link)).toBe(true);
    expect(hasVerifiedSandboxConnection(unverifiedLink)).toBe(false);
    expect(hasVerifiedSandboxConnection({ ...link, state: "quarantined" })).toBe(false);
    expect(hasVerifiedSandboxConnection(null)).toBe(false);

    expect(canAdoptSandbox(box(), [])).toBe(true);
    expect(canAdoptSandbox(box({ state: "paused" }), [])).toBe(false);
    expect(canAdoptSandbox(box(), [link])).toBe(false);
    expect(canAdoptSandbox(box(), [unverifiedLink])).toBe(true);
    expect(sandboxAdoptInput(box())).toEqual({
      accountId: "123",
      boxId: "box-1",
      connect: true,
    });
    expect(sandboxAdoptInput(box({ state: "paused" }))).toBeNull();

    expect(canForgetManagedSandbox(link, false)).toBe(false);
    expect(canForgetManagedSandbox({ ...link, state: "quarantined" }, true)).toBe(false);
    expect(canForgetManagedSandbox({ ...link, state: "quarantined" }, false)).toBe(true);
    expect(sandboxForgetInput({ ...link, state: "quarantined" }, "home-env")).toEqual({
      accountId: "123",
      boxId: "box-1",
      environmentId: "home-env",
      expectedRevision: 3,
    });
  });
});

it.effect("lists, provisions and removes through the typed commands, gated by permission", () =>
  Effect.gen(function* () {
    const created = box({ boxId: "box-9", name: "fresh" });
    let boxes: ReadonlyArray<SandboxBox> = [box()];
    const agentLink = { environmentId: EnvironmentId.make("worker"), label: created.name };
    let retired = false;
    // A removal can be held open to observe the optimistic row before it settles.
    let holdRemove = false;
    const removeStarted = yield* Deferred.make<void, never>();
    const removeGate = yield* Deferred.make<void, never>();
    const readLinks = () => Effect.sync(() => ({ links: retired ? [] : [agentLink] }));
    const client = {
      [WS_METHODS.peerLinksList]: vi.fn(readLinks),
      [WS_METHODS.peerLinksNames]: vi.fn(readLinks),
      [WS_METHODS.sandboxesList]: vi.fn(() => Effect.sync(() => ({ boxes }))),
      [WS_METHODS.sandboxesProvision]: vi.fn(
        ({ name, requestId: _requestId }: { name: string; requestId: string }) =>
          Effect.sync(() => {
            boxes = [...boxes, created];
            return { box: { ...created, name } };
          }),
      ),
      [WS_METHODS.sandboxesRemove]: vi.fn(
        ({ boxId }: { accountId: string; boxId: string; confirmedName: string }) =>
          Effect.gen(function* () {
            if (holdRemove) {
              yield* Deferred.succeed(removeStarted, undefined);
              yield* Deferred.await(removeGate);
              return yield* new SandboxOperationError({
                operation: "remove",
                stage: "process-failed",
                boxId,
              });
            }
            const removed = boxes.find((candidate) => candidate.boxId === boxId)!;
            boxes = boxes.filter((candidate) => candidate.boxId !== boxId);
            return { box: removed };
          }),
      ),
    };
    // Real session atoms: the supervisor carries a prepared connection and a
    // transport session, and the HTTP layer answers session fetches with the
    // grant currently set. A new transport session makes the atom refetch.
    let currentScopes: ReadonlyArray<AuthEnvironmentScope> = [];
    const target = new BearerConnectionTarget({
      environmentId: env,
      label: "Primary",
      connectionId: "test",
    });
    const prepared: PreparedConnection = {
      environmentId: env,
      label: "Primary",
      httpBaseUrl: "https://primary.example.test",
      socketUrl: "wss://primary.example.test/ws",
      httpAuthorization: { _tag: "Bearer", token: "test-token" },
      target,
    };
    const transport = yield* SubscriptionRef.make(Option.some({ client } as unknown as RpcSession));
    const supervisor = {
      target,
      session: transport,
      prepared: yield* SubscriptionRef.make(Option.some(prepared)),
      state: yield* SubscriptionRef.make({
        ...AVAILABLE_CONNECTION_STATE,
        phase: "connected" as const,
      }),
      connect: Effect.void,
      disconnect: Effect.void,
      retryNow: Effect.void,
      checkHttpOrigin: Effect.void,
    } as EnvironmentSupervisor["Service"];
    const runtime = Atom.runtime(
      Layer.mergeAll(
        Layer.succeed(EnvironmentRegistry, {
          run: (id: EnvironmentId, effect: Effect.Effect<unknown>) => {
            expect(id).toBe(env);
            return Effect.provideService(effect, EnvironmentSupervisor, supervisor);
          },
          // The connection atom reads the session through this stream; throwing
          // here would leave every query waiting forever.
          followStream: (id: EnvironmentId, stream: Stream.Stream<unknown>) => {
            expect(id).toBe(env);
            return Stream.provideService(stream, EnvironmentSupervisor, supervisor);
          },
        } as unknown as EnvironmentRegistry["Service"]),
        RpcHttp.layerRemoteHttpClient(async () => Response.json(grant(currentScopes))),
        Layer.succeed(Clock.Clock, yield* Clock.Clock),
      ),
    );
    const onRetired = vi.fn(() => Effect.void);
    const sandboxes = createSandboxEnvironmentAtoms(runtime, { onRetired });
    const listPermission = createCommandPermissions(runtime, WS_METHODS.sandboxesList);
    const registry = AtomRegistry.make();
    yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
    const sessionResults =
      yield* Queue.unbounded<AsyncResult.AsyncResult<AuthSessionState, unknown>>();
    const unsubscribe = registry.subscribe(
      createEnvironmentSessionAtoms(runtime).sessionStateAtom(env),
      (result) => Queue.offerUnsafe(sessionResults, result),
      { immediate: true },
    );
    yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
    const setScopes = Effect.fn("SandboxesTest.setScopes")(function* (
      scopes: ReadonlyArray<AuthEnvironmentScope>,
    ) {
      currentScopes = scopes;
      yield* SubscriptionRef.set(transport, Option.some({ client } as unknown as RpcSession));
      for (;;) {
        const result = yield* Queue.take(sessionResults);
        if (
          result._tag === "Success" &&
          !result.waiting &&
          (result.value.permissions ?? []).join(",") === scopes.join(",")
        ) {
          return;
        }
      }
    });

    // Listing needs access:read: without it the permission atom is false,
    // authorization fails, and the provider is never asked.
    yield* setScopes([]);
    expect(registry.get(listPermission.permissionAtom(env))).toBe(false);
    expect((yield* listPermission.authorize(registry, env).pipe(Effect.flip))._tag).toBe(
      "EnvironmentAuthorizationError",
    );
    const list = sandboxes.list({ environmentId: env, input: {} });
    registry.mount(list);
    const readList = AtomRegistry.getResult(registry, list, { suspendOnWaiting: true });
    expect((yield* Effect.exit(readList))._tag).toBe("Failure");
    expect(client[WS_METHODS.sandboxesList]).not.toHaveBeenCalled();

    yield* setScopes(READ_SCOPES);
    expect(registry.get(listPermission.permissionAtom(env))).toBe(true);
    yield* listPermission.authorize(registry, env);
    registry.refresh(list);
    expect(yield* readList).toEqual({ boxes: [box()] });
    expect(client[WS_METHODS.sandboxesList]).toHaveBeenCalled();

    // Writes need access:write AND terminal:operate. Each scope alone, and
    // neither, leaves both permission atoms false and both commands unrun.
    for (const partial of [[AuthAccessWriteScope], [AuthTerminalOperateScope], []] as const) {
      yield* setScopes([...READ_SCOPES, ...partial]);
      expect(registry.get(sandboxes.provision.permissionAtom(env))).toBe(false);
      expect(registry.get(sandboxes.remove.permissionAtom(env))).toBe(false);
      expect(
        (yield* Effect.exit(
          sandboxes.provision.run(registry, {
            environmentId: env,
            input: { name: "fresh", requestId: "uuid-denied" },
          }),
        ))._tag,
      ).toBe("Failure");
      expect(
        (yield* Effect.exit(
          sandboxes.remove.run(registry, {
            environmentId: env,
            input: { accountId: "123", boxId: "box-1", confirmedName: "alpha" },
          }),
        ))._tag,
      ).toBe("Failure");
    }
    expect(client[WS_METHODS.sandboxesProvision]).not.toHaveBeenCalled();
    expect(client[WS_METHODS.sandboxesRemove]).not.toHaveBeenCalled();
    expect(yield* readList).toEqual({ boxes: [box()] });

    // Both write scopes: provision returns the confirmed box and the list rereads.
    yield* setScopes([...READ_SCOPES, ...WRITE_SCOPES]);
    expect(registry.get(sandboxes.provision.permissionAtom(env))).toBe(true);
    expect(registry.get(sandboxes.remove.permissionAtom(env))).toBe(true);
    const provisioned = yield* sandboxes.provision.run(registry, {
      environmentId: env,
      input: { name: "fresh", requestId: "uuid-1" },
    });
    expect(provisioned).toEqual({ box: created });
    expect(client[WS_METHODS.sandboxesProvision]).toHaveBeenCalledExactlyOnceWith({
      name: "fresh",
      requestId: "uuid-1",
    });
    expect(yield* readList).toEqual({ boxes: [box(), created] });

    const removed = yield* sandboxes.remove.run(registry, {
      environmentId: env,
      input: { accountId: "123", boxId: "box-9", confirmedName: "fresh" },
    });
    expect(removed).toEqual({ box: created });
    expect(client[WS_METHODS.sandboxesRemove]).toHaveBeenCalledExactlyOnceWith({
      accountId: "123",
      boxId: "box-9",
      confirmedName: "fresh",
    });
    expect(yield* readList).toEqual({ boxes: [box()] });
    expect(onRetired).toHaveBeenCalledExactlyOnceWith(registry, env);

    // The map is already open when the initial unlink fails and the manager retries.
    const revision = Atom.make(0);
    const peerLinks = createPeerLinkEnvironmentAtoms(runtime, () => revision);
    const map = peerLinks.list({ environmentId: env, input: {} });
    const names = peerLinks.names({ environmentId: env, input: {} });
    registry.mount(map);
    registry.mount(names);
    const readMap = AtomRegistry.getResult(registry, map, { suspendOnWaiting: true });
    const readNames = AtomRegistry.getResult(registry, names, { suspendOnWaiting: true });
    expect((yield* readMap).links).toEqual([agentLink]);
    expect((yield* readNames).links).toEqual([agentLink]);
    retired = true;
    registry.set(revision, 1);
    expect((yield* readMap).links).toEqual([]);
    expect((yield* readNames).links).toEqual([]);
    expect(client[WS_METHODS.peerLinksList]).toHaveBeenCalledTimes(2);
    expect(client[WS_METHODS.peerLinksNames]).toHaveBeenCalledTimes(2);

    // A failed removal hides its row at once, then restores it when the request fails.
    holdRemove = true;
    const beforeRemoval = yield* readList;
    const attempt = yield* sandboxes.remove
      .run(registry, {
        environmentId: env,
        input: { accountId: "123", boxId: "box-1", confirmedName: "alpha" },
      })
      .pipe(Effect.exit, Effect.forkChild);
    yield* Deferred.await(removeStarted);
    expect((yield* readList).boxes).toEqual([]);
    yield* Deferred.succeed(removeGate, undefined);
    expect(Exit.isFailure(yield* Fiber.join(attempt))).toBe(true);
    expect(yield* readList).toEqual(beforeRemoval);
  }),
);
