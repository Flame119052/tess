import { assert, describe, it } from "@effect/vitest";
import {
  CALM_HOST_PRESSURE,
  CommandId,
  EnvironmentId,
  EventId,
  type HostPressure,
  type OrchestrationV2AppThread,
  type OrchestrationV2DelegatedFrom,
  type OrchestrationV2ThreadProjection,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcessSpawner } from "effect/process";

import * as LoadGuard from "../loadGuard/LoadGuard.ts";
import { RunningHelpers } from "../loadGuard/RunningHelpers.ts";
import { placeHelper, placementNote, type PlacementMachine } from "../mcp/helperPlacement.ts";
import { pickComputeEnvironment, type ComputeCandidate } from "../peer/ComputePlacement.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import * as ServerSettings from "../serverSettings.ts";
import { applyToProjection } from "./ProjectionStore.ts";
import { withCreationProvenance } from "./ThreadManagementService.ts";
import { threadBypassesResourceQueue, threadIsSelfOrDescendant } from "./resourceBypass.ts";

const SEVERE_MEMORY: HostPressure = { ...CALM_HOST_PRESSURE, memory: "severe" };

function threadStub(
  id: string,
  opts: {
    readonly parentThreadId?: string | null;
    readonly relationshipToParent?: "subagent" | "fork" | null;
    readonly rootThreadId?: string;
    readonly bypassResourceQueue?: boolean;
    readonly launchedByThreadId?: string;
    readonly delegatedFrom?: OrchestrationV2DelegatedFrom;
  } = {},
): OrchestrationV2AppThread {
  const now = DateTime.makeUnsafe("2026-12-20T00:00:00.000Z");
  const threadId = ThreadId.make(id);
  const parentThreadId = opts.parentThreadId ? ThreadId.make(opts.parentThreadId) : null;
  const rootThreadId = ThreadId.make(opts.rootThreadId ?? opts.parentThreadId ?? id);
  const relationship =
    opts.relationshipToParent === undefined
      ? parentThreadId
        ? "subagent"
        : null
      : opts.relationshipToParent;
  return {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId: ProjectId.make("project:test"),
    title: id,
    providerInstanceId: ProviderInstanceId.make("inst-test"),
    modelSelection: {
      instanceId: ProviderInstanceId.make("inst-test"),
      model: "model-a",
    },
    runtimeMode: "approval-required",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    pullRequests: [],
    lineage: {
      parentThreadId,
      relationshipToParent: relationship,
      rootThreadId,
    },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    lastVisitedAt: null,
    deletedAt: null,
    ...(opts.bypassResourceQueue === undefined
      ? {}
      : { bypassResourceQueue: opts.bypassResourceQueue }),
    ...(opts.launchedByThreadId === undefined
      ? {}
      : { launchedByThreadId: ThreadId.make(opts.launchedByThreadId) }),
    ...(opts.delegatedFrom === undefined ? {} : { delegatedFrom: opts.delegatedFrom }),
  };
}

function makeLookup(threads: ReadonlyArray<OrchestrationV2AppThread>) {
  const byId = new Map(threads.map((thread) => [thread.id, thread]));
  return {
    findThread: (id: ThreadId) => Effect.succeed(byId.get(id) ?? null),
  };
}

const makeGuardLayer = (
  pressure: Ref.Ref<HostPressure>,
  diskFreeBytes: Ref.Ref<number | null> = Ref.makeUnsafe<number | null>(null),
) =>
  LoadGuard.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(RunningHelpers, { count: () => Effect.succeed(0) }),
        Layer.succeed(HostResources.HostResources, {
          read: Effect.never,
          pressure: Stream.empty,
          readPressure: Ref.get(pressure),
          readDiskFreeBytes: Ref.get(diskFreeBytes),
        }),
        ServerSettings.layerTest({ loadGuard: { enabled: true, scope: "all" } }),
        Layer.succeed(HostProcess.Platform, "linux"),
        Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() => Effect.die("unused")),
        ),
      ),
    ),
  );

describe("threadBypassesResourceQueue", () => {
  it.effect(
    "inherits to subagent children and agent-launched threads only, never to forks or unrelated threads",
    () =>
      Effect.gen(function* () {
        const rootOn = threadStub("root-on", { bypassResourceQueue: true });
        const rootOff = threadStub("root-off");
        const subagent = threadStub("subagent", {
          parentThreadId: "root-on",
          rootThreadId: "root-on",
        });
        const subSubagent = threadStub("sub-subagent", {
          parentThreadId: "subagent",
          rootThreadId: "root-on",
        });
        const fork = threadStub("fork", {
          parentThreadId: "root-on",
          relationshipToParent: "fork",
          rootThreadId: "root-on",
        });
        const launched = threadStub("launched", { launchedByThreadId: "root-on" });
        const launchedByChild = threadStub("launched-by-child", {
          launchedByThreadId: "subagent",
        });
        const unrelated = threadStub("unrelated");
        const lookup = makeLookup([
          rootOn,
          rootOff,
          subagent,
          subSubagent,
          fork,
          launched,
          launchedByChild,
          unrelated,
        ]);

        assert.isTrue(yield* threadBypassesResourceQueue(lookup, rootOn.id));
        assert.isFalse(yield* threadBypassesResourceQueue(lookup, rootOff.id));
        assert.isTrue(yield* threadBypassesResourceQueue(lookup, subagent.id));
        assert.isTrue(yield* threadBypassesResourceQueue(lookup, subSubagent.id));
        assert.isFalse(yield* threadBypassesResourceQueue(lookup, fork.id));
        assert.isTrue(yield* threadBypassesResourceQueue(lookup, launched.id));
        assert.isTrue(yield* threadBypassesResourceQueue(lookup, launchedByChild.id));
        assert.isFalse(yield* threadBypassesResourceQueue(lookup, unrelated.id));

        assert.isTrue(yield* threadIsSelfOrDescendant(lookup, subSubagent.id, rootOn.id));
        assert.isTrue(yield* threadIsSelfOrDescendant(lookup, launched.id, rootOn.id));
        assert.isFalse(yield* threadIsSelfOrDescendant(lookup, fork.id, rootOn.id));
        assert.isFalse(yield* threadIsSelfOrDescendant(lookup, unrelated.id, rootOn.id));

        const afterDisable = makeLookup([
          threadStub("root-on", { bypassResourceQueue: false }),
          subagent,
          subSubagent,
          launched,
        ]);
        assert.isFalse(yield* threadBypassesResourceQueue(afterDisable, subagent.id));
        assert.isFalse(yield* threadBypassesResourceQueue(afterDisable, launched.id));
      }),
  );

  it.effect("reads a delegated thread's grant from delegatedFrom and stops the walk there", () =>
    Effect.gen(function* () {
      const delegatedOn = threadStub("delegated-on", {
        delegatedFrom: {
          environmentId: EnvironmentId.make("env:peer"),
          threadId: ThreadId.make("thread:remote-parent"),
          title: "parent",
          resourceBypass: true,
        },
      });
      const delegatedOff = threadStub("delegated-off", {
        delegatedFrom: {
          environmentId: EnvironmentId.make("env:peer"),
          threadId: ThreadId.make("thread:remote-parent"),
          title: "parent",
        },
      });
      // Even with a bypassed local ancestor, the remote grant is terminal.
      const bypassedAncestor = threadStub("bypassed-ancestor", { bypassResourceQueue: true });
      const delegatedUnderBypass = threadStub("delegated-under-bypass", {
        launchedByThreadId: "bypassed-ancestor",
        delegatedFrom: {
          environmentId: EnvironmentId.make("env:peer"),
          threadId: ThreadId.make("thread:remote-parent"),
          title: "parent",
        },
      });
      const lookup = makeLookup([
        delegatedOn,
        delegatedOff,
        bypassedAncestor,
        delegatedUnderBypass,
      ]);

      assert.isTrue(yield* threadBypassesResourceQueue(lookup, delegatedOn.id));
      assert.isFalse(yield* threadBypassesResourceQueue(lookup, delegatedOff.id));
      assert.isFalse(yield* threadBypassesResourceQueue(lookup, delegatedUnderBypass.id));

      // A subagent of a delegated thread inherits the mirrored grant.
      const delegatedChild = threadStub("delegated-child", {
        parentThreadId: "delegated-on",
        rootThreadId: "delegated-on",
      });
      const withChild = makeLookup([delegatedOn, delegatedChild]);
      assert.isTrue(yield* threadBypassesResourceQueue(withChild, delegatedChild.id));
    }),
  );
});

describe("LoadGuard bypass release and revert", () => {
  it.effect(
    "releases held run on enable, reverts unstarted run on disable, keeps manual startNow",
    () =>
      Effect.gen(function* () {
        const pressure = yield* Ref.make<HostPressure>(SEVERE_MEMORY);
        const threadId = ThreadId.make("thread:bypass");
        const otherThreadId = ThreadId.make("thread:other");
        const runBypass = RunId.make("run:bypass");
        const runManual = RunId.make("run:manual");

        yield* Effect.gen(function* () {
          const guard = yield* LoadGuard.LoadGuard;
          yield* TestClock.adjust("5 seconds");
          assert.strictEqual(
            yield* guard.request({ threadId, runId: runBypass, origin: Effect.succeed("agent") }),
            "hold",
          );
          assert.strictEqual(
            yield* guard.request({
              threadId: otherThreadId,
              runId: runManual,
              origin: Effect.succeed("agent"),
            }),
            "hold",
          );
          assert.lengthOf((yield* guard.state).held, 2);

          yield* guard.startNow(runManual);
          yield* guard.releaseForBypass!(threadId, runBypass);
          assert.lengthOf((yield* guard.state).held, 1);

          // Disable bypass before the unstarted run is admitted; it must return to normal admission.
          yield* guard.clearBypassed!((candidate) => Effect.succeed(candidate === threadId));
          assert.strictEqual(
            yield* guard.request({ threadId, runId: runBypass, origin: Effect.succeed("agent") }),
            "hold",
          );
          // Unrelated manual startNow must stay forced.
          assert.strictEqual(
            yield* guard.request({
              threadId: otherThreadId,
              runId: runManual,
              origin: Effect.succeed("agent"),
            }),
            "admit",
          );

          // Exempt preparation must not leak admission to the turn start once bypass turns off.
          const prepRun = RunId.make("run:prep");
          assert.strictEqual(
            yield* guard.request({
              threadId,
              runId: prepRun,
              preparation: true,
              exempt: Effect.succeed(true),
              origin: Effect.succeed("agent"),
            }),
            "admit",
          );
          assert.strictEqual(
            yield* guard.request({
              threadId,
              runId: prepRun,
              exempt: Effect.succeed(false),
              origin: Effect.succeed("agent"),
            }),
            "hold",
          );
        }).pipe(Effect.provide(makeGuardLayer(pressure)));
      }),
  );

  it.effect("holds bypassed and exempt-bypass runs only while the disk is critically full", () =>
    Effect.gen(function* () {
      const GiB = 1024 ** 3;
      const pressure = yield* Ref.make<HostPressure>(SEVERE_MEMORY);
      // Under the 8 GiB soft disk threshold but above the 2 GiB critical floor.
      const diskFreeBytes = yield* Ref.make<number | null>(3 * GiB);
      const threadId = ThreadId.make("thread:bypass-disk");
      const bypassRun = RunId.make("run:bypass-disk");
      const releasedRun = RunId.make("run:bypass-released");
      const otherExemptRun = RunId.make("run:other-exempt");

      yield* Effect.gen(function* () {
        const guard = yield* LoadGuard.LoadGuard;
        yield* TestClock.adjust("5 seconds");
        // A bypassed run skips the soft disk hold.
        assert.strictEqual(
          yield* guard.request({
            threadId,
            runId: bypassRun,
            exempt: Effect.succeed(true),
            bypass: Effect.succeed(true),
            origin: Effect.succeed("agent"),
          }),
          "admit",
        );
        // Exempt work that is not the thread's bypass is not held either.
        assert.strictEqual(
          yield* guard.request({
            threadId: ThreadId.make("thread:other"),
            runId: otherExemptRun,
            exempt: Effect.succeed(true),
            origin: Effect.succeed("agent"),
          }),
          "admit",
        );
        // A run released for bypass waits again once the disk is critical.
        yield* Ref.set(diskFreeBytes, 1 * GiB);
        yield* TestClock.adjust("11 seconds");
        assert.strictEqual(
          yield* guard.request({
            threadId,
            runId: releasedRun,
            origin: Effect.succeed("agent"),
          }),
          "hold",
        );
        yield* guard.releaseForBypass!(threadId, releasedRun);
        assert.strictEqual(
          yield* guard.request({
            threadId,
            runId: releasedRun,
            exempt: Effect.succeed(true),
            bypass: Effect.succeed(true),
            origin: Effect.succeed("agent"),
          }),
          "hold",
        );
        // The same exemption without the thread's bypass still admits.
        assert.strictEqual(
          yield* guard.request({
            threadId: ThreadId.make("thread:other"),
            runId: otherExemptRun,
            exempt: Effect.succeed(true),
            origin: Effect.succeed("agent"),
          }),
          "admit",
        );
      }).pipe(Effect.provide(makeGuardLayer(pressure, diskFreeBytes)));
    }),
  );
});

describe("withCreationProvenance", () => {
  it("strips spoofed server-only fields from client thread.create commands", () => {
    const command = withCreationProvenance(
      {
        type: "thread.create",
        commandId: CommandId.make("cmd:1"),
        threadId: ThreadId.make("thread:1"),
        projectId: ProjectId.make("project:1"),
        title: "test",
        modelSelection: {
          instanceId: ProviderInstanceId.make("inst-1"),
          model: "model-a",
        },
        runtimeMode: "approval-required",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        launchedByThreadId: ThreadId.make("thread:parent"),
        delegatedFrom: {
          environmentId: EnvironmentId.make("env:peer"),
          threadId: ThreadId.make("thread:remote"),
          title: "remote",
          resourceBypass: true,
        },
        createdBy: "user",
        creationSource: "web",
      },
      { createdBy: "user", creationSource: "web" },
    );
    assert.strictEqual(command.type, "thread.create");
    if (command.type === "thread.create") {
      assert.isUndefined(command.launchedByThreadId);
      assert.isUndefined(command.delegatedFrom);
    }
  });
});

describe("placement resource gates with bypassResourceQueue", () => {
  const providerEntry = {
    providerInstanceId: ProviderInstanceId.make("inst-codex"),
    driverKind: ProviderDriverKind.make("codex"),
    displayName: "Codex",
    canRunChildTask: true,
    canRunCrossProviderChildTask: true,
    constraints: [],
    models: [{ id: "gpt-test", label: "GPT Test", favorite: true as const }],
  };

  const machine = (overrides: Partial<PlacementMachine> = {}): PlacementMachine => ({
    environmentId: EnvironmentId.make("env:oracle"),
    label: "Oracle",
    helpersHere: "always",
    runningHelpers: 4,
    maxHelpers: 2,
    load: "severe",
    providers: [providerEntry],
    ...overrides,
  });

  const choice = { driverKind: "codex", model: "gpt-test" };

  it("bypasses load and helperLimit queues while preserving dedicated-machine and auth policies", () => {
    const normal = placeHelper({ named: undefined, choices: [choice], machines: [machine()] });
    assert.strictEqual(normal.type, "start");
    if (normal.type === "start") assert.isTrue(normal.queued);

    const bypassed = placeHelper({
      named: undefined,
      choices: [choice],
      machines: [machine()],
      bypassResourceQueue: true,
    });
    assert.strictEqual(bypassed.type, "start");
    if (bypassed.type === "start") {
      assert.isFalse(bypassed.queued);
      assert.isTrue(bypassed.bypassed);
      assert.include(placementNote(bypassed), "bypassing resource queue");
    }

    const dedicated = placeHelper({
      named: undefined,
      choices: [choice],
      machines: [machine({ helpersHere: "whenAsked" })],
      bypassResourceQueue: true,
    });
    assert.strictEqual(dedicated.type, "refuse");

    const unauth = placeHelper({
      named: undefined,
      choices: [choice],
      machines: [
        machine({
          providers: [
            {
              ...providerEntry,
              canRunChildTask: false,
              constraints: ["Provider is not authenticated."],
            },
          ],
        }),
      ],
      bypassResourceQueue: true,
    });
    assert.strictEqual(unauth.type, "refuse");
  });

  it("compute placement bypasses pressure/memory/queueing but keeps readOnly, unreachable, provider, and low-disk guards", () => {
    const base: ComputeCandidate = {
      environmentId: EnvironmentId.make("env:dell"),
      label: "Dell",
      reachable: true,
      cpuUsedPercent: 95,
      memoryAvailableGb: 0.2,
      memoryTotalGb: 8,
      diskFreeGb: 20,
      severePressure: true,
      openTasks: 3,
      hasProvider: true,
      isCoordinatorHost: false,
      loadGuardState: "queueing",
    };

    assert.isNull(pickComputeEnvironment([base]));
    assert.strictEqual(
      pickComputeEnvironment([base], { bypassResourceQueue: true })?.environmentId,
      base.environmentId,
    );
    assert.isNull(
      pickComputeEnvironment([{ ...base, readOnly: true }], { bypassResourceQueue: true }),
    );
    assert.isNull(
      pickComputeEnvironment([{ ...base, reachable: false }], { bypassResourceQueue: true }),
    );
    assert.isNull(
      pickComputeEnvironment([{ ...base, hasProvider: false }], { bypassResourceQueue: true }),
    );
    assert.isNull(
      pickComputeEnvironment([{ ...base, diskFreeGb: 1 }], { bypassResourceQueue: true }),
    );
  });
});

describe("projection replay for thread.resource-bypass-set", () => {
  it("persists enable and disable transitions across replay", () => {
    const now = DateTime.makeUnsafe("2026-12-20T00:00:00.000Z");
    const initial = threadStub("thread-replay");
    const baseProjection = {
      thread: initial,
      runs: [],
      messages: [],
      turnItems: [],
      subagents: [],
      runtimeRequests: [],
      contextTransfers: [],
      providerThreads: [],
      checkpoints: [],
      visibleTurnItems: [],
      updatedAt: now,
    } as unknown as OrchestrationV2ThreadProjection;

    const enabledThread = { ...initial, bypassResourceQueue: true, updatedAt: now };
    const afterEnable = applyToProjection(baseProjection, {
      id: EventId.make("evt-bypass-on"),
      type: "thread.resource-bypass-set",
      threadId: initial.id,
      providerInstanceId: initial.providerInstanceId,
      occurredAt: now,
      payload: enabledThread,
    });
    assert.isTrue(afterEnable.thread.bypassResourceQueue);

    const disabledThread = { ...enabledThread, bypassResourceQueue: false, updatedAt: now };
    const afterDisable = applyToProjection(afterEnable, {
      id: EventId.make("evt-bypass-off"),
      type: "thread.resource-bypass-set",
      threadId: initial.id,
      providerInstanceId: initial.providerInstanceId,
      occurredAt: now,
      payload: disabledThread,
    });
    assert.isFalse(afterDisable.thread.bypassResourceQueue);
  });
});
