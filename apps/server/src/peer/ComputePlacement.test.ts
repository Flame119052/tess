import { EnvironmentId } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";

import { pickComputeEnvironment, type ComputeCandidate } from "./ComputePlacement.ts";

const candidate = (overrides: Partial<ComputeCandidate>): ComputeCandidate => ({
  environmentId: EnvironmentId.make("environment-x"),
  label: "Box",
  reachable: true,
  cpuUsedPercent: 20,
  memoryAvailableGb: 8,
  memoryTotalGb: 16,
  diskFreeGb: 100,
  severePressure: false,
  openTasks: 0,
  hasProvider: true,
  protectedHost: false,
  ...overrides,
});

describe("pickComputeEnvironment", () => {
  it("applies machine preferences inside the eligible load tier", () => {
    const preferred = candidate({ weight: 100 });
    const normal = candidate({ weight: 50 });
    assert.equal(pickComputeEnvironment([normal, preferred]), preferred);
    assert.isNull(pickComputeEnvironment([candidate({ weight: 0 })]));
    assert.equal(pickComputeEnvironment([normal, { ...preferred, severePressure: true }]), normal);
    assert.equal(pickComputeEnvironment([normal, { ...preferred, openTasks: 8 }]), normal);
  });

  it("picks the least loaded eligible machine", () => {
    const busy = candidate({
      environmentId: EnvironmentId.make("environment-busy"),
      label: "Busy",
      cpuUsedPercent: 90,
      memoryAvailableGb: 1,
    });
    const idle = candidate({
      environmentId: EnvironmentId.make("environment-idle"),
      label: "Idle",
    });
    assert.equal(pickComputeEnvironment([busy, idle])?.label, "Idle");
    assert.equal(pickComputeEnvironment([idle, busy])?.label, "Idle");
  });

  it("excludes unreachable, stalling, diskless, and providerless machines", () => {
    const good = candidate({ label: "Good" });
    const excluded = [
      candidate({ label: "Down", reachable: false, cpuUsedPercent: 0 }),
      candidate({ label: "Stalling", severePressure: true, cpuUsedPercent: 0 }),
      candidate({ label: "Full disk", diskFreeGb: 0.5, cpuUsedPercent: 0 }),
      candidate({ label: "No provider", hasProvider: false, cpuUsedPercent: 0 }),
      candidate({ label: "No RAM", memoryAvailableGb: 0.1, cpuUsedPercent: 0 }),
    ];
    assert.equal(pickComputeEnvironment([...excluded, good])?.label, "Good");
    assert.equal(pickComputeEnvironment(excluded), null);
    assert.equal(pickComputeEnvironment([]), null);
  });

  it("spreads work by open tasks, and protects the host machine", () => {
    const loaded = candidate({ label: "Loaded", openTasks: 3 });
    const free = candidate({ label: "Free" });
    assert.equal(pickComputeEnvironment([loaded, free])?.label, "Free");

    const imac = candidate({
      label: "iMac",
      protectedHost: true,
      cpuUsedPercent: 0,
      memoryAvailableGb: 64,
      memoryTotalGb: 64,
    });
    const other = candidate({ label: "omarchy", cpuUsedPercent: 80 });
    assert.equal(pickComputeEnvironment([imac, other])?.label, "omarchy");
    assert.equal(pickComputeEnvironment([imac])?.label, "iMac");
  });

  it("weighs disk pressure and unknown CPU without excluding", () => {
    const tightDisk = candidate({ label: "Tight", diskFreeGb: 5, cpuUsedPercent: 40 });
    const roomy = candidate({ label: "Roomy", cpuUsedPercent: 60 });
    assert.equal(pickComputeEnvironment([tightDisk, roomy])?.label, "Roomy");

    const unknownCpu = candidate({ label: "Unknown", cpuUsedPercent: null });
    const knownBusy = candidate({ label: "KnownBusy", cpuUsedPercent: 95 });
    assert.equal(pickComputeEnvironment([knownBusy, unknownCpu])?.label, "Unknown");
  });
});

describe("load guard", () => {
  it("prefers a calm machine over a busier idle one", () => {
    const busy = candidate({
      label: "Busy",
      loadGuardState: "busy",
      queuedCount: 0,
      cpuUsedPercent: 0,
      memoryAvailableGb: 64,
      memoryTotalGb: 64,
    });
    const calm = candidate({ label: "Calm", loadGuardState: "calm", cpuUsedPercent: 95 });
    assert.equal(pickComputeEnvironment([busy, calm])?.label, "Calm");
  });

  it("falls back to the least queued when none is calm", () => {
    const queueing = candidate({ label: "Queueing", loadGuardState: "queueing", queuedCount: 5 });
    const busy = candidate({ label: "Busy", loadGuardState: "busy", queuedCount: 1 });
    assert.equal(pickComputeEnvironment([queueing, busy])?.label, "Busy");
  });

  it("treats a missing load guard as unknown, not disqualifying", () => {
    const older = candidate({ label: "Older" });
    const queueing = candidate({ label: "Queueing", loadGuardState: "queueing", queuedCount: 9 });
    // No explicitly calm machine: both are eligible, least score wins.
    assert.equal(pickComputeEnvironment([queueing, older])?.label, "Older");
    assert.equal(pickComputeEnvironment([older])?.label, "Older");
  });
});

describe("guard tiers and read-only links", () => {
  it("ranks a reporting calm machine above an unknown one", () => {
    const unknown = candidate({
      label: "Unknown",
      cpuUsedPercent: 0,
      memoryAvailableGb: 64,
      memoryTotalGb: 64,
    });
    const calm = candidate({ label: "Calm", loadGuardState: "calm", cpuUsedPercent: 95 });
    assert.equal(pickComputeEnvironment([unknown, calm])?.label, "Calm");
  });

  it("ranks an unknown machine above a busy one", () => {
    const unknown = candidate({ label: "Unknown", cpuUsedPercent: 95 });
    const busy = candidate({
      label: "Busy",
      loadGuardState: "busy",
      cpuUsedPercent: 0,
      memoryAvailableGb: 64,
      memoryTotalGb: 64,
    });
    assert.equal(pickComputeEnvironment([busy, unknown])?.label, "Unknown");
  });

  it("never picks a read-only link", () => {
    const readOnly = candidate({ label: "ReadOnly", readOnly: true, loadGuardState: "calm" });
    const busy = candidate({ label: "Busy", loadGuardState: "busy" });
    assert.equal(pickComputeEnvironment([readOnly, busy])?.label, "Busy");
    assert.equal(pickComputeEnvironment([readOnly]), null);
  });
});
