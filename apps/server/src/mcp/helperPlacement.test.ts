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
        machines: [other, machine({ runningHelpers: 2 })],
      }),
    ).toMatchObject({ machine: { label: "Mac" } });
  });

  it("keeps the requested model available by alias subject to its canonical quota", () => {
    const choose = (outOfQuotaUntil?: null) =>
      placeHelper({
        named: undefined,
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
        named: undefined,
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
        machines: [machine({}), machine({ environmentId: dell, label: "Dell", ...remote })],
        preferences: { enabled: true, localEnvironmentId: "desk", weights: { [dell]: weight } },
      });
    expect(pick(100)).toMatchObject({ machine: { label: "Dell" } });
    expect(pick(25)).toMatchObject({ machine: { label: "Mac" } });
    expect(pick(0)).toMatchObject({ machine: { label: "Mac" } });
    expect(pick(0, {}, dell)).toMatchObject({ machine: { label: "Dell" } });
    expect(pick(100, { load: "elevated" })).toMatchObject({ machine: { label: "Mac" } });
    expect(pick(100, { runningHelpers: 2, maxHelpers: 2 })).toMatchObject({
      machine: { label: "Mac" },
    });
    expect(
      placeHelper({
        named: undefined,
        choices: opus,
        machines: [machine({})],
        preferences: { enabled: true, localEnvironmentId: "desk", weights: { desk: 0 } },
      }),
    ).toMatchObject({ type: "refuse" });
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
      named: undefined,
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

  it("takes the first choice any machine can run, in the order given", () => {
    const placed = placeHelper({
      named: undefined,
      choices: [
        { driverKind: "codex", model: "gpt-5.5" },
        { driverKind: "claudeAgent", model: "claude-opus" },
      ],
      machines: [machine({})],
    });
    expect(placed).toMatchObject({ type: "start", choice: { driverKind: "claudeAgent" } });
  });
});
