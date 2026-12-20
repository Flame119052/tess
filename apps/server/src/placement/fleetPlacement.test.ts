import { EnvironmentId, jobClassForRole } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";

import { decideFleetPlacement, type FleetMachineSnapshot } from "./fleetPlacement.ts";

const NOW_MS = 1_000_000;

const machine = (overrides: Partial<FleetMachineSnapshot>): FleetMachineSnapshot => ({
  environmentId: EnvironmentId.make("env-x"),
  label: "Dell",
  reachable: true,
  sampleAgeMs: 1_000,
  receivedAtMs: NOW_MS,
  cpuUsedPercent: 10,
  cpuCount: 16,
  memoryAvailableGb: 32,
  memoryTotalGb: 64,
  diskFreeGb: 100,
  loadLevel: "calm",
  loadGuardState: undefined,
  severePressure: false,
  runningHelpers: 0,
  maxHelpers: null,
  openTasks: 0,
  queuedCount: 0,
  weight: 50,
  reportedReserve: null,
  enforcesJobClass: true,
  isCoordinatorHost: false,
  ...overrides,
});

/** Oracle holds its own reserve in its settings and reports it with its reading. */
const oracle = (overrides: Partial<FleetMachineSnapshot> = {}): FleetMachineSnapshot =>
  machine({
    environmentId: EnvironmentId.make("env-oracle"),
    label: "Oracle",
    cpuUsedPercent: 0,
    cpuCount: 4,
    memoryAvailableGb: 4,
    memoryTotalGb: 8,
    reportedReserve: { memoryGb: 2.5, cpu: 1 },
    ...overrides,
  });

const decide = (
  machines: ReadonlyArray<FleetMachineSnapshot>,
  jobClass: "light" | "medium" | "heavy",
  options: { readonly allowCoordinatorHost?: boolean } = {},
) => decideFleetPlacement({ machines, jobClass, nowMs: NOW_MS, ...options });

describe("fleet placement reserves", () => {
  it("does not place a job on Oracle when it would eat into Oracle's reserve", () => {
    // Oracle has 4 GB free; its own 2.5 GB reserve leaves 1.5 GB usable, below a heavy job's 4 GB.
    const decision = decide([oracle(), machine({ label: "Dell", cpuUsedPercent: 50 })], "heavy");
    expect(decision.type).toBe("place");
    if (decision.type === "place") expect(decision.machine.label).toBe("Dell");
  });

  it("waits with a reserve reason when only Oracle could take the job", () => {
    const decision = decide([oracle()], "heavy");
    expect(decision.type).toBe("wait");
    if (decision.type === "wait") {
      expect(decision.reason).toContain("Oracle: keeping room for its other work");
    }
  });

  it("places Oracle jobs that fit above its reserve", () => {
    // Light needs 0.5 GB; Oracle has 1.5 GB above its reserve.
    const decision = decide([oracle()], "light");
    expect(decision.type).toBe("place");
    if (decision.type === "place") expect(decision.machine.label).toBe("Oracle");
  });

  it("holds back 15% of RAM, at least 1 GB, when a machine reports no reserve", () => {
    // 16 GB total keeps 2.4 GB; 3 GB free leaves 0.6 GB usable: medium (1.5 GB) is skipped, light fits.
    const dell = machine({ memoryAvailableGb: 3, memoryTotalGb: 16 });
    expect(decide([dell], "medium").type).toBe("wait");
    expect(decide([dell], "light").type).toBe("place");
  });

  it("holds back Oracle CPU so a heavy job is skipped on RAM alone fitting", () => {
    // 2 CPUs free minus the 1-CPU reserve leaves 1 usable; heavy wants 2 CPUs.
    const cramped = oracle({ cpuCount: 2, memoryAvailableGb: 64, memoryTotalGb: 64 });
    expect(decide([cramped], "heavy").type).toBe("wait");
    expect(decide([cramped], "medium").type).toBe("place");
  });

  it("takes the reserve from the machine's own report, not its label", () => {
    // No reported reserve: coordinator default is 15% of 8 GB = 1.2 GB, leaving 4.8 GB usable.
    const unnamed = machine({
      label: "Oracle",
      memoryAvailableGb: 6,
      memoryTotalGb: 8,
      reportedReserve: null,
    });
    expect(decide([unnamed], "heavy").type).toBe("place");
    // Any label with a reported 2.5 GB reserve keeps heavy work out of 4 GB free.
    const reported = machine({
      label: "Box",
      memoryAvailableGb: 4,
      memoryTotalGb: 8,
      reportedReserve: { memoryGb: 2.5, cpu: 1 },
    });
    const decision = decide([reported], "heavy");
    expect(decision.type).toBe("wait");
    if (decision.type === "wait") {
      expect(decision.reason).toContain("Box: keeping room for its other work");
    }
    // A machine reporting no reserve keeps only the default.
    const none = oracle({ reportedReserve: { memoryGb: 0, cpu: 0 } });
    expect(decide([none], "heavy").type).toBe("place");
  });
});

describe("fleet placement stale snapshots", () => {
  const stale = (overrides: Partial<FleetMachineSnapshot> = {}): FleetMachineSnapshot =>
    machine({
      label: "StaleBox",
      sampleAgeMs: 5 * 60_000,
      cpuUsedPercent: 0,
      memoryAvailableGb: 64,
      memoryTotalGb: 64,
      ...overrides,
    });

  it("never places a heavy job on a stale machine", () => {
    const freshBusy = machine({
      environmentId: EnvironmentId.make("env-fresh"),
      label: "FreshBox",
      cpuUsedPercent: 90,
      cpuCount: 32,
      memoryAvailableGb: 8,
      memoryTotalGb: 16,
    });
    const decision = decide([stale(), freshBusy], "heavy");
    expect(decision.type).toBe("place");
    if (decision.type === "place") expect(decision.machine.label).toBe("FreshBox");
    expect(decide([stale()], "heavy").type).toBe("wait");
  });

  it("uses a stale machine for light work only when nothing fresher fits", () => {
    const freshBusy = machine({
      environmentId: EnvironmentId.make("env-fresh"),
      label: "FreshBox",
      cpuUsedPercent: 90,
      cpuCount: 32,
      memoryAvailableGb: 8,
      memoryTotalGb: 16,
    });
    const withFresh = decide([stale(), freshBusy], "light");
    expect(withFresh.type).toBe("place");
    if (withFresh.type === "place") expect(withFresh.machine.label).toBe("FreshBox");
    const staleOnly = decide([stale()], "light");
    expect(staleOnly.type).toBe("place");
    if (staleOnly.type === "place") expect(staleOnly.machine.label).toBe("StaleBox");
  });

  it("judges freshness by reported sample age, never remote wall clocks", () => {
    // Received just now but sampled five minutes ago on its own clock: stale for heavy.
    const aged = stale({ receivedAtMs: NOW_MS });
    expect(decide([aged], "heavy").type).toBe("wait");
    // Time passing between receipt and decision ages the reading further.
    const late = machine({ sampleAgeMs: 119_000, receivedAtMs: NOW_MS - 5_000 });
    expect(decide([late], "heavy").type).toBe("wait");
    expect(decide([machine({ sampleAgeMs: 119_000, receivedAtMs: NOW_MS })], "heavy").type).toBe(
      "place",
    );
  });

  it("treats a missing age as a legacy peer, which heavy work may still use", () => {
    const legacy = stale({
      sampleAgeMs: null,
      receivedAtMs: null,
      cpuUsedPercent: null,
      cpuCount: null,
      memoryAvailableGb: null,
      memoryTotalGb: null,
      diskFreeGb: null,
    });
    expect(decide([legacy], "heavy").type).toBe("place");
  });
});

describe("fleet placement job-class enforcement", () => {
  it("never sends a non-light job to a build that cannot hold its reserve", () => {
    const old = machine({ label: "OldBox", enforcesJobClass: false });
    const decision = decide([old], "medium");
    expect(decision.type).toBe("wait");
    if (decision.type === "wait") {
      expect(decision.reason).toContain("OldBox: runs a build that cannot hold reserves");
    }
    expect(decide([old], "heavy").type).toBe("wait");
    // Light work needs no enforcement and still goes.
    expect(decide([old], "light").type).toBe("place");
  });
});

describe("fleet placement coordinator host", () => {
  it("never places on the coordinator host unless explicitly allowed", () => {
    const host = machine({ label: "Mac", isCoordinatorHost: true });
    expect(decide([host], "light").type).toBe("wait");
    expect(decide([host], "light", { allowCoordinatorHost: true }).type).toBe("place");
    const remote = machine({
      environmentId: EnvironmentId.make("env-remote"),
      label: "Dell",
      cpuUsedPercent: 90,
    });
    const decision = decide([host, remote], "light");
    expect(decision.type).toBe("place");
    if (decision.type === "place") expect(decision.machine.label).toBe("Dell");
  });

  it("puts the machine label in skip reasons", () => {
    const stalling = machine({ label: "Box", severePressure: true });
    const decision = decide([stalling], "light");
    expect(decision.type).toBe("wait");
    if (decision.type === "wait") {
      expect(decision.reason).toContain("Box: under resource pressure");
    }
  });
});

describe("job classes", () => {
  it("labels jobs from their role", () => {
    expect(jobClassForRole("review")).toBe("light");
    expect(jobClassForRole("research")).toBe("light");
    expect(jobClassForRole("implementation")).toBe("medium");
    expect(jobClassForRole("test")).toBe("heavy");
    expect(jobClassForRole("general")).toBe("light");
    expect(jobClassForRole(undefined)).toBe("light");
  });
});

describe("fleet placement with bypassResourceQueue", () => {
  it("bypasses reserve, pressure, and stale-heavy holds while keeping coordinator exclusion", () => {
    const tightOracle = oracle({
      memoryAvailableGb: 2.6,
      severePressure: true,
      sampleAgeMs: 10 * 60_000,
    });
    expect(
      decideFleetPlacement({ machines: [tightOracle], jobClass: "heavy", nowMs: NOW_MS }).type,
    ).toBe("wait");
    const bypassed = decideFleetPlacement({
      machines: [tightOracle],
      jobClass: "heavy",
      nowMs: NOW_MS,
      bypassResourceQueue: true,
    });
    expect(bypassed.type).toBe("place");
    if (bypassed.type === "place") {
      expect(bypassed.machine.label).toBe("Oracle");
    }

    const coordinator = machine({ label: "iMac", isCoordinatorHost: true });
    expect(
      decideFleetPlacement({
        machines: [coordinator],
        jobClass: "light",
        nowMs: NOW_MS,
        bypassResourceQueue: true,
      }).type,
    ).toBe("wait");
    expect(
      decideFleetPlacement({
        machines: [machine({ label: "Offline", reachable: false })],
        jobClass: "light",
        nowMs: NOW_MS,
        bypassResourceQueue: true,
      }).type,
    ).toBe("wait");
  });
});
