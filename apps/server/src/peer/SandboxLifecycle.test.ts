import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { expect } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import { SandboxLifecycle, SandboxLifecycleStore, layer } from "./SandboxLifecycle.ts";
import type { SandboxBox } from "./SandboxProvider.ts";

// Synthetic timestamps and identities only: no provider, network or clock.
const box = (overrides: Partial<SandboxBox> = {}): SandboxBox => ({
  provider: "instabox",
  accountId: "4207",
  boxId: "box-1",
  name: "alpha",
  state: "running",
  ...overrides,
});

const MANAGER = "home-env";
const TARGET = "box-env";
const T0 = "2026-12-12T00:00:00.000Z";
const T1 = "2026-12-12T00:01:00.000Z";
const T2 = "2026-12-12T00:02:00.000Z";
const T3 = "2026-12-12T00:03:00.000Z";
const LINKED_AT = "2026-12-12T00:00:30.000Z";
const LINKED_LATER = "2026-12-12T00:04:00.000Z";

const makeLifecycleHarness = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const configContext = yield* Layer.build(
    ServerConfig.layerTest(import.meta.dirname, { prefix: "t3-sandbox-lifecycle-" }).pipe(
      Layer.provide(NodeServices.layer),
    ),
  );
  const config = Context.get(configContext, ServerConfig.ServerConfig);
  const dependencies = Layer.mergeAll(
    NodeServices.layer,
    Layer.succeed(ServerConfig.ServerConfig, config),
  );
  const open = () =>
    Layer.build(layer.pipe(Layer.provide(dependencies))).pipe(
      Effect.map((context) => Context.get(context, SandboxLifecycle)),
    );
  return {
    fs,
    statePath: path.join(config.stateDir, "sandbox-lifecycle.json"),
    open,
  };
});

describe("SandboxLifecycleStore", () => {
  it("records a provisioned box once and replays its request id idempotently", () => {
    const store = new SandboxLifecycleStore();
    const first = store.recordProvisioned({
      box: box(),
      managerEnvironmentId: MANAGER,
      requestId: "req-1",
      now: T0,
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.link).toMatchObject({
      accountId: "4207",
      boxId: "box-1",
      environmentId: MANAGER,
      origin: "created",
      state: "active",
      revision: 1,
    });
    expect(first.link.targetEnvironmentId).toBeUndefined();

    const retry = store.recordProvisioned({
      box: box(),
      managerEnvironmentId: MANAGER,
      requestId: "req-1",
      now: T1,
    });
    expect(retry.ok && retry.idempotent).toBe(true);
    expect(store.list(MANAGER)).toHaveLength(1);
  });

  it("refuses the same request id for a different box instead of rebinding it", () => {
    const store = new SandboxLifecycleStore();
    store.recordProvisioned({
      box: box(),
      managerEnvironmentId: MANAGER,
      requestId: "req-1",
      now: T0,
    });
    const clash = store.recordProvisioned({
      box: box({ boxId: "box-2", name: "beta" }),
      managerEnvironmentId: MANAGER,
      requestId: "req-1",
      now: T1,
    });
    expect(clash.ok).toBe(false);
    if (clash.ok) return;
    expect(clash.reason).toBe("confirmation-failed");
    expect(store.find({ accountId: "4207", boxId: "box-2", environmentId: MANAGER })).toBeNull();
  });

  it("scopes request ids to their manager and account", () => {
    const store = new SandboxLifecycleStore();
    const first = store.recordProvisioned({
      box: box(),
      managerEnvironmentId: MANAGER,
      requestId: "req-shared",
      now: T0,
    });
    const otherAccount = store.recordProvisioned({
      box: box({ accountId: "9999" }),
      managerEnvironmentId: MANAGER,
      requestId: "req-shared",
      now: T0,
    });
    const otherManager = store.recordProvisioned({
      box: box(),
      managerEnvironmentId: "other-manager",
      requestId: "req-shared",
      now: T0,
    });
    expect(first.ok && otherAccount.ok && otherManager.ok).toBe(true);
    expect(store.list(MANAGER)).toHaveLength(2);
    expect(store.list("other-manager")).toHaveLength(1);
  });

  it("never resurrects a forgotten box through its provision request id", () => {
    const store = new SandboxLifecycleStore();
    store.recordProvisioned({
      box: box(),
      managerEnvironmentId: MANAGER,
      requestId: "req-1",
      now: T0,
    });
    store.confirmForget({
      accountId: "4207",
      boxId: "box-1",
      managerEnvironmentId: MANAGER,
      activeBoxIds: [],
      now: T1,
    });
    const retry = store.recordProvisioned({
      box: box(),
      managerEnvironmentId: MANAGER,
      requestId: "req-1",
      now: T2,
    });
    expect(retry.ok).toBe(false);
    if (retry.ok) return;
    expect(retry.reason).toBe("confirmation-failed");
    expect(store.find({ accountId: "4207", boxId: "box-1", environmentId: MANAGER })?.state).toBe(
      "forgotten",
    );
  });

  it("adopts an existing box onto an exact verified environment, never by name", () => {
    const store = new SandboxLifecycleStore();
    const adopted = store.adopt({
      box: box(),
      managerEnvironmentId: MANAGER,
      targetEnvironmentId: TARGET,
      now: T0,
    });
    expect(adopted.ok).toBe(true);
    if (!adopted.ok) return;
    expect(adopted.link.targetEnvironmentId).toBe(TARGET);
    expect(adopted.link.origin).toBe("attached");

    const again = store.adopt({
      box: box(),
      managerEnvironmentId: MANAGER,
      targetEnvironmentId: TARGET,
      now: T1,
    });
    expect(again.ok && again.idempotent).toBe(true);
    const rebind = store.adopt({
      box: box(),
      managerEnvironmentId: MANAGER,
      targetEnvironmentId: "other-env",
      now: T1,
    });
    expect(rebind.ok).toBe(false);
    if (rebind.ok) return;
    expect(rebind.reason).toBe("already-managed");

    const self = store.adopt({
      box: box({ boxId: "box-9" }),
      managerEnvironmentId: MANAGER,
      targetEnvironmentId: MANAGER,
      now: T1,
    });
    expect(self.ok).toBe(false);
    if (self.ok) return;
    expect(self.reason).toBe("environment-mismatch");
  });

  it("keeps a retired target claimed until its link is removed", () => {
    const store = new SandboxLifecycleStore();
    store.adopt({
      box: box(),
      managerEnvironmentId: MANAGER,
      targetEnvironmentId: TARGET,
      targetLinkedAt: LINKED_AT,
      now: T0,
    });
    const duplicate = store.adopt({
      box: box({ accountId: "9999", boxId: "box-2" }),
      managerEnvironmentId: "other-manager",
      targetEnvironmentId: TARGET,
      now: T0,
    });
    expect(duplicate.ok).toBe(false);
    if (duplicate.ok) return;
    expect(duplicate.reason).toBe("already-managed");

    store.confirmForget({
      accountId: "4207",
      boxId: "box-1",
      managerEnvironmentId: MANAGER,
      activeBoxIds: [],
      now: T1,
    });
    const reused = store.adopt({
      box: box({ boxId: "box-2" }),
      managerEnvironmentId: MANAGER,
      targetEnvironmentId: TARGET,
      now: T2,
    });
    expect(reused.ok).toBe(false);
    if (reused.ok) return;
    expect(reused.reason).toBe("already-managed");

    store.confirmLinkCleanup({
      accountId: "4207",
      boxId: "box-1",
      managerEnvironmentId: MANAGER,
    });
    expect(
      store.adopt({
        box: box({ boxId: "box-2" }),
        managerEnvironmentId: MANAGER,
        targetEnvironmentId: TARGET,
        now: T3,
      }).ok,
    ).toBe(true);
  });

  it("drops a remembered link identity when a reconnect cannot prove it", () => {
    const store = new SandboxLifecycleStore();
    store.adopt({
      box: box(),
      managerEnvironmentId: MANAGER,
      targetEnvironmentId: TARGET,
      targetLinkedAt: LINKED_AT,
      now: T0,
    });
    // A replacement appeared, so this flow reuses the address without proof of its link.
    const reused = store.adopt({
      box: box(),
      managerEnvironmentId: MANAGER,
      targetEnvironmentId: TARGET,
      now: T1,
    });
    expect(reused.ok && reused.idempotent).toBe(false);
    store.confirmForget({
      accountId: "4207",
      boxId: "box-1",
      managerEnvironmentId: MANAGER,
      activeBoxIds: [],
      now: T2,
    });
    // Without a remembered identity, cleanup must leave the replacement for its owner.
    expect(store.pendingLinkCleanups(MANAGER)).toEqual([]);
  });

  it("lets separate managers manage the same box and target", () => {
    const store = new SandboxLifecycleStore();
    const first = store.adopt({
      box: box(),
      managerEnvironmentId: MANAGER,
      targetEnvironmentId: TARGET,
      now: T0,
    });
    const second = store.adopt({
      box: box(),
      managerEnvironmentId: "other-manager",
      targetEnvironmentId: TARGET,
      now: T0,
    });
    expect(first.ok && second.ok).toBe(true);
    expect(store.list(MANAGER)).toHaveLength(1);
    expect(store.list("other-manager")).toHaveLength(1);
  });

  it("upgrades a provisioned record exactly once without changing its origin", () => {
    const store = new SandboxLifecycleStore();
    store.recordProvisioned({
      box: box(),
      managerEnvironmentId: MANAGER,
      requestId: "req-1",
      now: T0,
    });
    const adopted = store.adopt({
      box: box(),
      managerEnvironmentId: MANAGER,
      targetEnvironmentId: TARGET,
      now: T1,
    });
    expect(adopted.ok).toBe(true);
    if (!adopted.ok) return;
    expect(adopted.link.origin).toBe("created");
    expect(adopted.link.targetEnvironmentId).toBe(TARGET);
    expect(adopted.link.revision).toBe(2);

    const rebind = store.adopt({
      box: box(),
      managerEnvironmentId: MANAGER,
      targetEnvironmentId: "other-env",
      now: T2,
    });
    expect(rebind.ok).toBe(false);
  });

  it("keeps collision-shaped account, manager and box tuples distinct", () => {
    const store = new SandboxLifecycleStore();
    const first = store.adopt({
      box: box({ accountId: "a", boxId: "b:c" }),
      managerEnvironmentId: "d",
      targetEnvironmentId: "target-1",
      now: T0,
    });
    const second = store.adopt({
      box: box({ accountId: "a", boxId: "b" }),
      managerEnvironmentId: "c:d",
      targetEnvironmentId: "target-2",
      now: T0,
    });
    expect(first.ok && second.ok).toBe(true);
    expect(store.list("d")).toHaveLength(1);
    expect(store.list("c:d")).toHaveLength(1);
    expect(store.find({ accountId: "a", boxId: "b:c", environmentId: "d" })).not.toBeNull();
    expect(store.find({ accountId: "a", boxId: "b", environmentId: "c:d" })).not.toBeNull();
  });

  it("quarantines only after repeated complete absence and restores on presence", () => {
    const store = new SandboxLifecycleStore();
    store.recordProvisioned({
      box: box(),
      managerEnvironmentId: MANAGER,
      requestId: "req-1",
      now: T0,
    });
    store.reconcile({
      managerEnvironmentId: MANAGER,
      accountId: "4207",
      boxes: [],
      now: T1,
      activeBoxIds: [],
    });
    expect(store.list(MANAGER)[0]?.state).toBe("active");
    store.reconcile({
      managerEnvironmentId: MANAGER,
      accountId: "4207",
      boxes: [],
      now: T2,
      activeBoxIds: [],
    });
    expect(store.list(MANAGER)[0]?.state).toBe("quarantined");

    store.reconcile({
      managerEnvironmentId: MANAGER,
      accountId: "4207",
      boxes: [],
      now: T3,
      activeBoxIds: [],
    });
    expect(store.list(MANAGER)).toHaveLength(1);

    store.reconcile({
      managerEnvironmentId: MANAGER,
      accountId: "4207",
      boxes: [box({ name: "renamed" })],
      now: T3,
      activeBoxIds: [],
    });
    expect(store.list(MANAGER)[0]?.state).toBe("active");
  });

  it("reconciles exactly one account without exposing or changing another", () => {
    const store = new SandboxLifecycleStore();
    store.adopt({
      box: box(),
      managerEnvironmentId: MANAGER,
      targetEnvironmentId: TARGET,
      now: T0,
    });
    store.adopt({
      box: box({ accountId: "9999", boxId: "box-9" }),
      managerEnvironmentId: MANAGER,
      targetEnvironmentId: "other-env",
      now: T0,
    });
    const first = store.reconcile({
      managerEnvironmentId: MANAGER,
      accountId: "4207",
      boxes: [],
      now: T1,
      activeBoxIds: [],
    });
    expect(first.map((link) => link.accountId)).toEqual(["4207"]);
    const second = store.reconcile({
      managerEnvironmentId: MANAGER,
      accountId: "4207",
      boxes: [],
      now: T2,
      activeBoxIds: [],
    });
    expect(second).toHaveLength(1);
    expect(second[0]?.state).toBe("quarantined");
    expect(store.find({ accountId: "9999", boxId: "box-9", environmentId: MANAGER })?.state).toBe(
      "active",
    );
  });

  it("keeps same-label different-id boxes independent", () => {
    const store = new SandboxLifecycleStore();
    store.adopt({
      box: box(),
      managerEnvironmentId: MANAGER,
      targetEnvironmentId: TARGET,
      now: T0,
    });
    store.reconcile({
      managerEnvironmentId: MANAGER,
      accountId: "4207",
      boxes: [box({ boxId: "box-2" })],
      now: T1,
      activeBoxIds: [],
    });
    store.reconcile({
      managerEnvironmentId: MANAGER,
      accountId: "4207",
      boxes: [box({ boxId: "box-2" })],
      now: T2,
      activeBoxIds: [],
    });
    expect(store.list(MANAGER)).toHaveLength(1);
    expect(store.list(MANAGER)[0]?.state).toBe("quarantined");
    expect(store.find({ accountId: "4207", boxId: "box-2", environmentId: MANAGER })).toBeNull();
  });

  it("never lets provider absence quarantine or forget a manual record", () => {
    const store = new SandboxLifecycleStore();
    store.registerManual({ box: box(), managerEnvironmentId: MANAGER, now: T0 });
    store.reconcile({
      managerEnvironmentId: MANAGER,
      accountId: "4207",
      boxes: [],
      now: T1,
      activeBoxIds: [],
    });
    store.reconcile({
      managerEnvironmentId: MANAGER,
      accountId: "4207",
      boxes: [],
      now: T2,
      activeBoxIds: [],
    });
    store.reconcile({
      managerEnvironmentId: MANAGER,
      accountId: "4207",
      boxes: [],
      now: T3,
      activeBoxIds: [],
    });
    expect(store.list(MANAGER)[0]?.state).toBe("active");
  });

  it("forgets only the exact record on confirmed deletion and keeps the tombstone", () => {
    const store = new SandboxLifecycleStore();
    store.adopt({
      box: box(),
      managerEnvironmentId: MANAGER,
      targetEnvironmentId: TARGET,
      now: T0,
    });
    store.adopt({
      box: box({ boxId: "box-2", name: "beta" }),
      managerEnvironmentId: MANAGER,
      targetEnvironmentId: "other-env",
      now: T0,
    });
    const forgotten = store.confirmForget({
      accountId: "4207",
      boxId: "box-1",
      managerEnvironmentId: MANAGER,
      expectedRevision: 1,
      activeBoxIds: [],
      now: T1,
    });
    expect(forgotten.ok).toBe(true);
    if (!forgotten.ok) return;
    expect(forgotten.link.state).toBe("forgotten");

    expect(store.list(MANAGER).map((link) => link.boxId)).toEqual(["box-2"]);
    expect(store.find({ accountId: "4207", boxId: "box-1", environmentId: MANAGER })?.state).toBe(
      "forgotten",
    );

    const retry = store.confirmForget({
      accountId: "4207",
      boxId: "box-1",
      managerEnvironmentId: MANAGER,
      activeBoxIds: [],
      now: T2,
    });
    expect(retry.ok && retry.idempotent).toBe(true);
  });

  it("refuses a stale revision and an unknown identity", () => {
    const store = new SandboxLifecycleStore();
    store.adopt({
      box: box(),
      managerEnvironmentId: MANAGER,
      targetEnvironmentId: TARGET,
      now: T0,
    });
    const stale = store.confirmForget({
      accountId: "4207",
      boxId: "box-1",
      managerEnvironmentId: MANAGER,
      expectedRevision: 99,
      activeBoxIds: [],
      now: T1,
    });
    expect(stale.ok).toBe(false);
    if (stale.ok) return;
    expect(stale.reason).toBe("stale-revision");
    expect(store.list(MANAGER)[0]?.state).toBe("active");

    const unknown = store.confirmForget({
      accountId: "9999",
      boxId: "box-1",
      managerEnvironmentId: MANAGER,
      activeBoxIds: [],
      now: T1,
    });
    expect(unknown.ok).toBe(false);
    if (unknown.ok) return;
    expect(unknown.reason).toBe("not-managed");
  });

  it("defers the tombstone while work runs on the box, then completes it when drained", () => {
    const store = new SandboxLifecycleStore();
    store.adopt({
      box: box(),
      managerEnvironmentId: MANAGER,
      targetEnvironmentId: TARGET,
      now: T0,
    });
    const deferred = store.confirmForget({
      accountId: "4207",
      boxId: "box-1",
      managerEnvironmentId: MANAGER,
      activeBoxIds: ["box-1"],
      now: T1,
    });
    expect(deferred.ok).toBe(false);
    if (deferred.ok) return;
    expect(deferred.reason).toBe("jobs-running");
    expect(store.list(MANAGER)[0]?.state).toBe("quarantined");

    const repeated = store.confirmForget({
      accountId: "4207",
      boxId: "box-1",
      managerEnvironmentId: MANAGER,
      expectedRevision: 2,
      activeBoxIds: ["box-1"],
      now: T2,
    });
    expect(repeated.ok).toBe(false);
    expect(store.list(MANAGER)[0]?.revision).toBe(2);

    store.reconcile({
      managerEnvironmentId: MANAGER,
      accountId: "4207",
      boxes: [],
      now: T2,
      activeBoxIds: ["box-1"],
    });
    expect(store.list(MANAGER)).toHaveLength(1);

    store.reconcile({
      managerEnvironmentId: MANAGER,
      accountId: "4207",
      boxes: [],
      now: T3,
      activeBoxIds: [],
    });
    expect(store.list(MANAGER)).toHaveLength(0);
    expect(store.find({ accountId: "4207", boxId: "box-1", environmentId: MANAGER })?.state).toBe(
      "forgotten",
    );
  });

  it("cancels a pending forget when the box reappears", () => {
    const store = new SandboxLifecycleStore();
    store.adopt({
      box: box(),
      managerEnvironmentId: MANAGER,
      targetEnvironmentId: TARGET,
      now: T0,
    });
    store.confirmForget({
      accountId: "4207",
      boxId: "box-1",
      managerEnvironmentId: MANAGER,
      activeBoxIds: ["box-1"],
      now: T1,
    });
    store.reconcile({
      managerEnvironmentId: MANAGER,
      accountId: "4207",
      boxes: [box()],
      now: T2,
      activeBoxIds: [],
    });
    expect(store.list(MANAGER)[0]?.state).toBe("active");
    store.reconcile({
      managerEnvironmentId: MANAGER,
      accountId: "4207",
      boxes: [],
      now: T3,
      activeBoxIds: [],
    });
    expect(store.list(MANAGER)[0]?.state).toBe("active");
  });

  it("scopes records to their manager environment", () => {
    const store = new SandboxLifecycleStore();
    store.adopt({
      box: box(),
      managerEnvironmentId: MANAGER,
      targetEnvironmentId: TARGET,
      now: T0,
    });
    expect(store.list(TARGET)).toHaveLength(0);
    const wrongManager = store.confirmForget({
      accountId: "4207",
      boxId: "box-1",
      managerEnvironmentId: TARGET,
      activeBoxIds: [],
      now: T1,
    });
    expect(wrongManager.ok).toBe(false);
    expect(store.list(MANAGER)).toHaveLength(1);
  });

  it("returns frozen read-only manager lists", () => {
    const store = new SandboxLifecycleStore();
    store.adopt({
      box: box(),
      managerEnvironmentId: MANAGER,
      targetEnvironmentId: TARGET,
      now: T0,
    });
    const links = store.list(MANAGER);
    expect(Object.isFrozen(links)).toBe(true);
    expect(Object.isFrozen(links[0])).toBe(true);
  });
});

it.effect("persists records, request ids and pending forgets across a restart", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const harness = yield* makeLifecycleHarness;
      yield* Effect.scoped(
        Effect.gen(function* () {
          const service = yield* harness.open();
          yield* service.recordProvisioned({
            box: box(),
            managerEnvironmentId: MANAGER,
            requestId: "req-1",
            now: T0,
          });
          yield* service.adopt({
            box: box(),
            managerEnvironmentId: MANAGER,
            targetEnvironmentId: TARGET,
            now: T1,
          });
          const deferred = yield* Effect.flip(
            service.confirmForget({
              accountId: "4207",
              boxId: "box-1",
              managerEnvironmentId: MANAGER,
              activeBoxIds: ["box-1"],
              now: T2,
            }),
          );
          expect(deferred.stage).toBe("jobs-running");

          yield* service.recordProvisioned({
            box: box({ boxId: "box-2", name: "beta" }),
            managerEnvironmentId: MANAGER,
            requestId: "req-2",
            now: T0,
          });
          yield* service.confirmForget({
            accountId: "4207",
            boxId: "box-2",
            managerEnvironmentId: MANAGER,
            activeBoxIds: [],
            now: T1,
          });
        }),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const service = yield* harness.open();
          const links = yield* service.list(MANAGER);
          expect(links).toHaveLength(1);
          expect(links[0]).toMatchObject({
            boxId: "box-1",
            origin: "created",
            state: "quarantined",
            targetEnvironmentId: TARGET,
            revision: 3,
          });

          const resurrect = yield* Effect.flip(
            service.recordProvisioned({
              box: box({ boxId: "box-2", name: "beta" }),
              managerEnvironmentId: MANAGER,
              requestId: "req-2",
              now: T2,
            }),
          );
          expect(resurrect.stage).toBe("confirmation-failed");

          const remaining = yield* service.reconcile({
            managerEnvironmentId: MANAGER,
            accountId: "4207",
            boxes: [],
            activeBoxIds: [],
            now: T3,
          });
          expect(remaining).toHaveLength(0);
          expect(yield* service.list(MANAGER)).toHaveLength(0);
        }),
      );
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("keeps a retired link's cleanup pending across a restart until confirmed", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const harness = yield* makeLifecycleHarness;
      yield* Effect.scoped(
        Effect.gen(function* () {
          const service = yield* harness.open();
          yield* service.adopt({
            box: box(),
            managerEnvironmentId: MANAGER,
            targetEnvironmentId: TARGET,
            targetLinkedAt: LINKED_AT,
            now: T0,
          });
          yield* service.confirmForget({
            accountId: "4207",
            boxId: "box-1",
            managerEnvironmentId: MANAGER,
            activeBoxIds: [],
            now: T1,
          });
          expect(yield* service.pendingLinkCleanups(MANAGER)).toEqual([
            {
              accountId: "4207",
              boxId: "box-1",
              targetEnvironmentId: TARGET,
              linkedAt: LINKED_AT,
            },
          ]);
        }),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const service = yield* harness.open();
          expect(yield* service.pendingLinkCleanups(MANAGER)).toHaveLength(1);
          yield* service.confirmLinkCleanup({
            accountId: "4207",
            boxId: "box-1",
            managerEnvironmentId: MANAGER,
          });
          expect(yield* service.pendingLinkCleanups(MANAGER)).toHaveLength(0);
        }),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const service = yield* harness.open();
          expect(yield* service.pendingLinkCleanups(MANAGER)).toHaveLength(0);
        }),
      );
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("leaves a link an older build retired to the owner's own repair", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const harness = yield* makeLifecycleHarness;
      yield* harness.fs.writeFileString(
        harness.statePath,
        JSON.stringify({
          version: 1,
          records: [
            {
              provider: "instabox",
              accountId: "4207",
              boxId: "box-1",
              environmentId: MANAGER,
              targetEnvironmentId: TARGET,
              origin: "created",
              state: "forgotten",
              revision: 3,
              createdAt: T0,
              absenceStreak: 0,
              pendingForget: false,
            },
          ],
        }),
      );
      const service = yield* harness.open();
      // No remembered `linkedAt`: nothing proves the target link is this box's own.
      expect(yield* service.pendingLinkCleanups(MANAGER)).toEqual([]);
      expect(yield* service.list(MANAGER)).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it("keeps a retired link's cleanup pending only while no live record claims the target", () => {
  const store = new SandboxLifecycleStore([
    {
      link: {
        provider: "instabox",
        accountId: "4207",
        boxId: "box-1",
        environmentId: MANAGER,
        targetEnvironmentId: TARGET,
        targetLinkedAt: LINKED_AT,
        origin: "created",
        state: "forgotten",
        revision: 3,
      },
      createdAt: T0,
      absenceStreak: 0,
      pendingForget: false,
      linkCleanupPending: true,
    },
    {
      link: {
        provider: "instabox",
        accountId: "4207",
        boxId: "box-2",
        environmentId: MANAGER,
        targetEnvironmentId: TARGET,
        targetLinkedAt: LINKED_LATER,
        origin: "manual",
        state: "active",
        revision: 1,
      },
      createdAt: T2,
      absenceStreak: 0,
      pendingForget: false,
      linkCleanupPending: false,
    },
  ]);
  expect(store.pendingLinkCleanups(MANAGER)).toEqual([]);
});

it.effect("keeps absence evidence across a restart", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const harness = yield* makeLifecycleHarness;
      yield* Effect.scoped(
        Effect.gen(function* () {
          const service = yield* harness.open();
          yield* service.recordProvisioned({
            box: box(),
            managerEnvironmentId: MANAGER,
            requestId: "req-1",
            now: T0,
          });
          yield* service.reconcile({
            managerEnvironmentId: MANAGER,
            accountId: "4207",
            boxes: [],
            activeBoxIds: [],
            now: T1,
          });
        }),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const service = yield* harness.open();
          yield* service.reconcile({
            managerEnvironmentId: MANAGER,
            accountId: "4207",
            boxes: [],
            activeBoxIds: [],
            now: T2,
          });
          expect((yield* service.list(MANAGER))[0]?.state).toBe("quarantined");
        }),
      );
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("does not write on reads or unchanged reconciles", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const harness = yield* makeLifecycleHarness;
      yield* Effect.scoped(
        Effect.gen(function* () {
          const service = yield* harness.open();
          yield* service.list(MANAGER);
          yield* service.reconcile({
            managerEnvironmentId: MANAGER,
            accountId: "4207",
            boxes: [],
            activeBoxIds: [],
            now: T0,
          });
          expect(yield* harness.fs.exists(harness.statePath)).toBe(false);

          yield* service.recordProvisioned({
            box: box(),
            managerEnvironmentId: MANAGER,
            requestId: "req-1",
            now: T0,
          });
          expect(yield* harness.fs.exists(harness.statePath)).toBe(true);
          const before = yield* harness.fs.readFileString(harness.statePath);
          expect(before).not.toContain("alpha");
          yield* service.list(MANAGER);
          yield* service.reconcile({
            managerEnvironmentId: MANAGER,
            accountId: "4207",
            boxes: [box()],
            activeBoxIds: [],
            now: T1,
          });
          expect(yield* harness.fs.readFileString(harness.statePath)).toBe(before);

          yield* service.reconcile({
            managerEnvironmentId: MANAGER,
            accountId: "4207",
            boxes: [],
            activeBoxIds: [],
            now: T2,
          });
          const afterFirstAbsence = yield* harness.fs.readFileString(harness.statePath);
          expect(afterFirstAbsence).not.toBe(before);

          yield* service.reconcile({
            managerEnvironmentId: MANAGER,
            accountId: "4207",
            boxes: [],
            activeBoxIds: [],
            now: T3,
          });
          expect(yield* harness.fs.readFileString(harness.statePath)).not.toBe(afterFirstAbsence);
        }),
      );
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("serializes concurrent claims for one target environment", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const harness = yield* makeLifecycleHarness;
      yield* Effect.scoped(
        Effect.gen(function* () {
          const service = yield* harness.open();
          const adoptOne = (boxId: string) =>
            service
              .adopt({
                box: box({ boxId }),
                managerEnvironmentId: MANAGER,
                targetEnvironmentId: TARGET,
                now: T0,
              })
              .pipe(
                Effect.match({
                  onFailure: (error) => ({ ok: false as const, stage: error.stage }),
                  onSuccess: () => ({ ok: true as const }),
                }),
              );
          const outcomes = yield* Effect.all([adoptOne("box-1"), adoptOne("box-2")], {
            concurrency: "unbounded",
          });
          expect(outcomes.filter((outcome) => outcome.ok)).toHaveLength(1);
          expect(
            outcomes.filter((outcome) => "stage" in outcome && outcome.stage === "already-managed"),
          ).toHaveLength(1);
          expect(yield* service.list(MANAGER)).toHaveLength(1);
        }),
      );
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("fails typed on corrupt state without resetting it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const harness = yield* makeLifecycleHarness;
      const corrupt = '{"version":1,"records":"SECRET-CORRUPT"';
      yield* harness.fs.writeFileString(harness.statePath, corrupt);
      yield* Effect.scoped(
        Effect.gen(function* () {
          const service = yield* harness.open();
          const listed = yield* Effect.flip(service.list(MANAGER));
          expect(listed.stage).toBe("state-corrupt");
          expect(listed.message).not.toContain("SECRET");

          const mutation = yield* Effect.flip(
            service.recordProvisioned({
              box: box(),
              managerEnvironmentId: MANAGER,
              requestId: "req-1",
              now: T0,
            }),
          );
          expect(mutation.stage).toBe("state-corrupt");
        }),
      );
      expect(yield* harness.fs.readFileString(harness.statePath)).toBe(corrupt);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("accepts one box target shared across manager records", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const harness = yield* makeLifecycleHarness;
      const row = (environmentId: string) => ({
        provider: "instabox",
        accountId: "4207",
        boxId: "box-1",
        environmentId,
        targetEnvironmentId: TARGET,
        origin: "attached",
        state: "active",
        revision: 1,
        createdAt: T0,
        absenceStreak: 0,
        pendingForget: false,
      });
      yield* harness.fs.writeFileString(
        harness.statePath,
        `${JSON.stringify({ version: 1, records: [row(MANAGER), row("other-manager")] })}\n`,
      );
      yield* Effect.scoped(
        Effect.gen(function* () {
          const service = yield* harness.open();
          expect(yield* service.list(MANAGER)).toHaveLength(1);
          expect(yield* service.list("other-manager")).toHaveLength(1);
        }),
      );
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("treats duplicate persisted target claims as corrupt", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const harness = yield* makeLifecycleHarness;
      const row = (boxId: string) => ({
        provider: "instabox",
        accountId: "4207",
        boxId,
        environmentId: MANAGER,
        targetEnvironmentId: TARGET,
        origin: "attached",
        state: "active",
        revision: 1,
        createdAt: T0,
        absenceStreak: 0,
        pendingForget: false,
      });
      const contents = `${JSON.stringify({ version: 1, records: [row("box-1"), row("box-2")] })}\n`;
      yield* harness.fs.writeFileString(harness.statePath, contents);
      yield* Effect.scoped(
        Effect.gen(function* () {
          const service = yield* harness.open();
          const error = yield* Effect.flip(service.list(MANAGER));
          expect(error.stage).toBe("state-corrupt");
        }),
      );
      expect(yield* harness.fs.readFileString(harness.statePath)).toBe(contents);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);
