import { EnvironmentId, ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";

import {
  type PlacementMachine,
  placeHelper,
  placementNote,
  placementMachine,
  unreachableMachine,
} from "./helperPlacement.ts";

const dell = EnvironmentId.make("env-dell");
const NOW_MS = 1_700_000_000_000;
const vps = EnvironmentId.make("env-vps");

const claude = (
  overrides: { canRun?: boolean; outOfQuotaUntil?: string | null; constraints?: string[] } = {},
): PlacementMachine["providers"][number] => ({
  providerInstanceId: ProviderInstanceId.make("claudeAgent"),
  driverKind: ProviderDriverKind.make("claudeAgent"),
  displayName: "Claude",
  models: [
    {
      id: "claude-opus",
      ...(overrides.outOfQuotaUntil === undefined
        ? {}
        : { outOfQuotaUntil: overrides.outOfQuotaUntil }),
    },
  ],
  canRunChildTask: overrides.canRun ?? true,
  canRunCrossProviderChildTask: overrides.canRun ?? true,
  constraints: overrides.constraints ?? [],
});

const machine = (overrides: Partial<PlacementMachine>): PlacementMachine => ({
  environmentId: null,
  label: "Mac",
  helpersHere: "always",
  runningHelpers: 0,
  maxHelpers: null,
  load: "calm",
  providers: [claude()],
  enforcesJobClass: true,
  ...overrides,
});

const opus = [{ driverKind: "claudeAgent", model: "claude-opus" }];

describe("placeHelper", () => {
  it("requires a confirmed model even when a busier peer lists it beyond another machine's preview", () => {
    const partial = { ...claude(), models: [{ id: "another" }], omittedModels: 53 };
    const other = machine({ environmentId: dell, label: "Dell", providers: [partial] });
    expect(placeHelper({ named: undefined, choices: opus, machines: [other] })).toMatchObject({
      type: "refuse",
    });
    expect(
      placeHelper({
        named: undefined,
        choices: opus,
        machines: [other, machine({ environmentId: vps, label: "VPS", runningHelpers: 2 })],
      }),
    ).toMatchObject({ machine: { label: "VPS" } });
  });

  it("keeps the requested model available by alias subject to its canonical quota", () => {
    const choose = (outOfQuotaUntil?: null) =>
      placeHelper({
        named: null,
        choices: [{ ...opus[0]!, model: "opus-old" }],
        machines: [
          machine({
            providers: [
              {
                ...claude(),
                models: [{ id: "claude-opus", matchedAlias: "opus-old", outOfQuotaUntil }],
              },
            ],
          }),
        ],
      });
    expect(choose()).toMatchObject({ type: "start", choice: { model: "opus-old" } });
    expect(choose(null)).toMatchObject({ type: "refuse" });
  });

  it("preserves an explicitly named account when balancing several instances of one driver", () => {
    const custom = { ...claude(), providerInstanceId: ProviderInstanceId.make("work") };
    const choices = [{ ...opus[0]!, providerInstanceId: custom.providerInstanceId }];
    const other = machine({ environmentId: dell, label: "Dell" });
    expect(placeHelper({ named: undefined, choices, machines: [other] })).toMatchObject({
      type: "refuse",
    });
    expect(
      placeHelper({
        named: null,
        choices,
        machines: [machine({ providers: [claude(), custom] })],
      }),
    ).toMatchObject({ providerInstanceId: custom.providerInstanceId });
  });

  it("honors Manual only until named, and weighs idle machines without overriding pressure or slots", () => {
    const pick = (weight: number, remote: Partial<PlacementMachine> = {}, named?: typeof dell) =>
      placeHelper({
        named,
        choices: opus,
        machines: [
          machine({ environmentId: vps, label: "VPS" }),
          machine({ environmentId: dell, label: "Dell", ...remote }),
        ],
        preferences: { enabled: true, localEnvironmentId: "desk", weights: { [dell]: weight } },
      });
    expect(pick(100)).toMatchObject({ machine: { label: "Dell" } });
    expect(pick(25)).toMatchObject({ machine: { label: "VPS" } });
    expect(pick(0)).toMatchObject({ machine: { label: "VPS" } });
    expect(pick(0, {}, dell)).toMatchObject({ machine: { label: "Dell" } });
    expect(pick(100, { load: "elevated" })).toMatchObject({ machine: { label: "VPS" } });
    expect(pick(100, { runningHelpers: 2, maxHelpers: 2 })).toMatchObject({
      machine: { label: "VPS" },
    });
    expect(
      placeHelper({
        named: undefined,
        choices: opus,
        machines: [machine({ environmentId: dell, label: "Dell" })],
        preferences: { enabled: true, localEnvironmentId: "desk", weights: { [dell]: 0 } },
      }),
    ).toMatchObject({ type: "refuse" });
    // This machine itself is named only when a task names it.
    expect(
      placeHelper({
        named: null,
        choices: opus,
        machines: [machine({})],
        preferences: { enabled: true, localEnvironmentId: "desk", weights: { desk: 0 } },
      }),
    ).toMatchObject({ type: "start", machine: { label: "Mac" } });
  });

  it("uses an idle peer before an elevated machine and keeps named work pinned", () => {
    const machines = [
      machine({ load: "elevated" }),
      machine({ environmentId: dell, label: "Dell" }),
    ];
    expect(placeHelper({ named: undefined, choices: opus, machines })).toMatchObject({
      machine: { label: "Dell" },
    });
    expect(
      placeHelper({
        named: null,
        choices: opus,
        machines: [machine({ load: "severe" }), machines[1]!],
      }),
    ).toMatchObject({ machine: { label: "Mac" }, queued: true });
  });

  it("requires a named request for an older peer with unknown capacity", () => {
    const machines = [placementMachine(dell, "Dell", { providers: [claude()] })];
    expect(placeHelper({ named: undefined, choices: opus, machines }).type).toBe("refuse");
    expect(placeHelper({ named: dell, choices: opus, machines }).type).toBe("start");
  });

  it("starts here when this machine takes helpers and has room", () => {
    const placed = placeHelper({
      named: null,
      choices: opus,
      machines: [machine({}), machine({ environmentId: dell, label: "Dell" })],
    });
    expect(placed).toMatchObject({ type: "start", queued: false, machine: { label: "Mac" } });
  });

  it("never picks a machine that takes helpers only when asked, unless the task names it", () => {
    const machines = [
      machine({ helpersHere: "whenAsked" }),
      machine({ environmentId: dell, label: "Dell" }),
    ];
    expect(placeHelper({ named: undefined, choices: opus, machines })).toMatchObject({
      machine: { label: "Dell" },
    });
    expect(placeHelper({ named: null, choices: opus, machines })).toMatchObject({
      machine: { label: "Mac" },
    });
  });

  it("moves to the least loaded machine with the provider signed in and quota left", () => {
    const placed = placeHelper({
      named: undefined,
      choices: opus,
      machines: [
        machine({ providers: [claude({ outOfQuotaUntil: "2026-12-12T00:00:00.000Z" })] }),
        machine({ environmentId: vps, label: "VPS", load: "elevated" }),
        machine({
          environmentId: dell,
          label: "Dell",
          providers: [claude({ canRun: false, constraints: ["Provider is not authenticated."] })],
        }),
        machine({
          environmentId: EnvironmentId.make("env-pi"),
          label: "Pi",
          runningHelpers: 1,
          maxHelpers: 4,
        }),
      ],
    });
    expect(placed).toMatchObject({ type: "start", queued: false, machine: { label: "Pi" } });
  });

  it("queues where it can run when every machine is full, and says why", () => {
    const placed = placeHelper({
      named: undefined,
      choices: opus,
      machines: [
        machine({ helpersHere: "whenAsked" }),
        machine({ environmentId: dell, label: "Dell", runningHelpers: 2, maxHelpers: 2 }),
        unreachableMachine(vps, "VPS", "did not answer"),
      ],
    });
    expect(placed).toMatchObject({ type: "start", queued: true, machine: { label: "Dell" } });
    if (placed.type === "start") {
      expect(placementNote(placed)).toBe(
        "Queued on Dell because it already runs 2 of 2 helpers; it starts by itself when there is room.",
      );
    }
  });

  it("refuses with each machine's reason when none can run it", () => {
    const placed = placeHelper({
      named: undefined,
      choices: opus,
      machines: [
        machine({ helpersHere: "whenAsked" }),
        machine({
          environmentId: dell,
          label: "Dell",
          providers: [claude({ outOfQuotaUntil: "2026-12-12T00:00:00.000Z" })],
        }),
        unreachableMachine(vps, "VPS", "did not answer"),
      ],
    });
    expect(placed).toEqual({
      type: "refuse",
      reason:
        "No machine can start this helper. Mac: takes helpers only when a task names it. Dell: Claude is out of quota for claude-opus until 2026-12-12T00:00:00.000Z. VPS: did not answer.",
    });
  });

  it("does not place a job that would eat into a machine's reserve there", () => {
    const now = NOW_MS;
    const oracle = machine({
      environmentId: EnvironmentId.make("env-oracle"),
      label: "Oracle",
      resources: {
        sampleAgeMs: 1_000,
        cpuCount: 4,
        cpuUsedPercent: 0,
        memoryAvailableGb: 4,
        memoryTotalGb: 8,
        diskFreeGb: null,
        reserve: { memoryGb: 2.5, cpu: 1 },
      },
      receivedAtMs: now,
    });
    const dell = machine({
      environmentId: EnvironmentId.make("env-dell"),
      label: "Dell",
      resources: {
        sampleAgeMs: 1_000,
        cpuCount: 16,
        cpuUsedPercent: 10,
        memoryAvailableGb: 32,
        memoryTotalGb: 64,
        diskFreeGb: null,
      },
      receivedAtMs: now,
    });
    // Oracle has 4 GB free but keeps 2.5 GB back; a heavy job needs 4 GB above the reserve.
    expect(
      placeHelper({
        named: undefined,
        choices: opus,
        machines: [oracle, dell],
        jobClass: "heavy",
        nowMs: now,
      }),
    ).toMatchObject({ type: "start", queued: false, machine: { label: "Dell" } });
    // With nowhere else to go automatic placement refuses instead of dispatching.
    const refused = placeHelper({
      named: undefined,
      choices: opus,
      machines: [oracle],
      jobClass: "heavy",
      nowMs: now,
    });
    expect(refused.type).toBe("refuse");
    if (refused.type === "refuse") expect(refused.reason).toContain("Oracle: keeping room");
    // Named explicitly, it queues there and its own admission holds it.
    const queued = placeHelper({
      named: EnvironmentId.make("env-oracle"),
      choices: opus,
      machines: [oracle],
      jobClass: "heavy",
      nowMs: now,
    });
    expect(queued).toMatchObject({ type: "start", queued: true, machine: { label: "Oracle" } });
    if (queued.type === "start") {
      expect(placementNote(queued)).toContain("keeping room for its other work");
    }
  });

  it("never places a heavy job on a machine whose reading is stale", () => {
    const now = NOW_MS;
    const stale = machine({
      environmentId: EnvironmentId.make("env-stale"),
      label: "StaleBox",
      resources: {
        sampleAgeMs: 5 * 60_000,
        cpuCount: 32,
        cpuUsedPercent: 0,
        memoryAvailableGb: 64,
        memoryTotalGb: 64,
        diskFreeGb: null,
      },
      receivedAtMs: now,
    });
    const fresh = machine({
      environmentId: EnvironmentId.make("env-dell"),
      label: "Dell",
      load: "elevated",
      resources: {
        sampleAgeMs: 1_000,
        cpuCount: 32,
        cpuUsedPercent: 90,
        memoryAvailableGb: 8,
        memoryTotalGb: 16,
        diskFreeGb: null,
      },
      receivedAtMs: now,
    });
    expect(
      placeHelper({
        named: undefined,
        choices: opus,
        machines: [stale, fresh],
        jobClass: "heavy",
        nowMs: now,
      }),
    ).toMatchObject({ type: "start", machine: { label: "Dell" } });
    const refused = placeHelper({
      named: undefined,
      choices: opus,
      machines: [stale],
      jobClass: "heavy",
      nowMs: now,
    });
    expect(refused.type).toBe("refuse");
    if (refused.type === "refuse") expect(refused.reason).toContain("too old");
  });

  it("never dispatches an automatic job that would eat into a machine's reserve", () => {
    const oracle = machine({
      environmentId: EnvironmentId.make("env-oracle"),
      label: "Oracle",
      resources: {
        sampleAgeMs: 1_000,
        cpuCount: 4,
        cpuUsedPercent: 0,
        memoryAvailableGb: 4,
        memoryTotalGb: 8,
        diskFreeGb: null,
        reserve: { memoryGb: 2.5, cpu: 1 },
      },
    });
    // Automatic placement refuses with the reserve reason instead of queueing a start there.
    const refused = placeHelper({
      named: undefined,
      choices: opus,
      machines: [oracle],
      jobClass: "heavy",
      nowMs: NOW_MS,
    });
    expect(refused.type).toBe("refuse");
    if (refused.type === "refuse") expect(refused.reason).toContain("Oracle: keeping room");
    // An explicitly named machine still takes the job queued; its own admission holds it.
    const named = placeHelper({
      named: EnvironmentId.make("env-oracle"),
      choices: opus,
      machines: [oracle],
      jobClass: "heavy",
      nowMs: NOW_MS,
    });
    expect(named).toMatchObject({ type: "start", queued: true, machine: { label: "Oracle" } });
  });

  it("takes no automatic helper on the coordinator host", () => {
    expect(placeHelper({ named: undefined, choices: opus, machines: [machine({})] })).toMatchObject(
      { type: "refuse" },
    );
    expect(placeHelper({ named: null, choices: opus, machines: [machine({})] })).toMatchObject({
      type: "start",
      machine: { label: "Mac" },
    });
  });

  it("lets a heavy job go to a peer that reported no resources", () => {
    const legacy = machine({
      environmentId: EnvironmentId.make("env-legacy"),
      label: "OldBox",
    });
    expect(
      placeHelper({
        named: EnvironmentId.make("env-legacy"),
        choices: opus,
        machines: [legacy],
        jobClass: "heavy",
        nowMs: NOW_MS,
      }),
    ).toMatchObject({ type: "start", machine: { label: "OldBox" } });
  });

  it("never sends a non-light job to a build that cannot hold its reserve, named or not", () => {
    const old = machine({
      environmentId: dell,
      label: "OldBox",
      enforcesJobClass: false,
    });
    for (const named of [undefined, dell]) {
      const placed = placeHelper({
        named,
        choices: opus,
        machines: [old],
        jobClass: "heavy",
        nowMs: NOW_MS,
      });
      expect(placed.type).toBe("refuse");
      if (placed.type === "refuse") {
        expect(placed.reason).toContain("OldBox: runs a build that cannot hold reserves");
      }
    }
    // Light work needs no enforcement and still goes.
    expect(
      placeHelper({ named: undefined, choices: opus, machines: [old], nowMs: NOW_MS }),
    ).toMatchObject({ type: "start", machine: { label: "OldBox" } });
  });

  it("queues a named heavy job on a stale reading instead of refusing it", () => {
    const stale = machine({
      environmentId: dell,
      label: "StaleBox",
      resources: {
        sampleAgeMs: 5 * 60_000,
        cpuCount: 32,
        cpuUsedPercent: 0,
        memoryAvailableGb: 64,
        memoryTotalGb: 64,
        diskFreeGb: null,
      },
      receivedAtMs: NOW_MS,
    });
    const queued = placeHelper({
      named: dell,
      choices: opus,
      machines: [stale],
      jobClass: "heavy",
      nowMs: NOW_MS,
    });
    expect(queued).toMatchObject({ type: "start", queued: true, machine: { label: "StaleBox" } });
    if (queued.type === "start") {
      expect(queued.waitReason).toContain("too old to trust");
      expect(placementNote(queued)).toContain("its own guard decides");
    }
    // Automatic placement still refuses the same machine outright.
    const refused = placeHelper({
      named: undefined,
      choices: opus,
      machines: [stale],
      jobClass: "heavy",
      nowMs: NOW_MS,
    });
    expect(refused.type).toBe("refuse");
    if (refused.type === "refuse") expect(refused.reason).toContain("too old");
  });

  it("takes the first choice any machine can run, in the order given", () => {
    const placed = placeHelper({
      named: null,
      choices: [
        { driverKind: "codex", model: "gpt-5.5" },
        { driverKind: "claudeAgent", model: "claude-opus" },
      ],
      machines: [machine({})],
    });
    expect(placed).toMatchObject({ type: "start", choice: { driverKind: "claudeAgent" } });
  });
});
