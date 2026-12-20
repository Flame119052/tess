import { EnvironmentId } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";

import {
  decideComputeEnvironment,
  pickComputeEnvironment,
  type ComputeCandidate,
} from "./ComputePlacement.ts";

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
  enforcesJobClass: true,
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

  it("spreads work by open tasks, and never places on the coordinator host", () => {
    const loaded = candidate({ label: "Loaded", openTasks: 3 });
    const free = candidate({ label: "Free" });
    assert.equal(pickComputeEnvironment([loaded, free])?.label, "Free");

    const host = candidate({
      label: "Mac",
      isCoordinatorHost: true,
      cpuUsedPercent: 0,
      memoryAvailableGb: 64,
      memoryTotalGb: 64,
    });
    const other = candidate({ label: "omarchy", cpuUsedPercent: 80 });
    assert.equal(pickComputeEnvironment([host, other])?.label, "omarchy");
    assert.isNull(pickComputeEnvironment([host]));
    assert.equal(pickComputeEnvironment([host], { allowCoordinatorHost: true })?.label, "Mac");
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

describe("fleet reserves and stale snapshots", () => {
  const NOW_MS = 1_700_000_000_000;

  it("does not place a job that would eat into Oracle's reserve there", () => {
    const oracle = candidate({
      label: "Oracle",
      sampleAgeMs: 1_000,
      receivedAtMs: NOW_MS,
      reserve: { memoryGb: 2.5, cpu: 1 },
      cpuCount: 4,
      cpuUsedPercent: 0,
      memoryAvailableGb: 4,
      memoryTotalGb: 8,
    });
    const dell = candidate({
      environmentId: EnvironmentId.make("environment-dell"),
      label: "Dell",
      sampleAgeMs: 1_000,
      receivedAtMs: NOW_MS,
      cpuUsedPercent: 50,
    });
    const options = { jobClass: "heavy" as const, nowMs: NOW_MS };
    assert.equal(pickComputeEnvironment([oracle, dell], options)?.label, "Dell");
    assert.isNull(pickComputeEnvironment([oracle], options));
    const decision = decideComputeEnvironment([oracle], options);
    assert.equal(decision.type, "wait");
    if (decision.type === "wait") {
      assert.include(decision.reason, "Oracle: keeping room for its other work");
    }
    // A light job fits above the reserve.
    assert.equal(
      pickComputeEnvironment([oracle], { jobClass: "light", nowMs: NOW_MS })?.label,
      "Oracle",
    );
  });

  it("never places a heavy job on a stale machine", () => {
    const stale = candidate({
      label: "StaleBox",
      sampleAgeMs: 5 * 60_000,
      receivedAtMs: NOW_MS,
      cpuUsedPercent: 0,
      cpuCount: 32,
      memoryAvailableGb: 64,
      memoryTotalGb: 64,
    });
    const fresh = candidate({
      environmentId: EnvironmentId.make("environment-fresh"),
      label: "FreshBox",
      sampleAgeMs: 1_000,
      receivedAtMs: NOW_MS,
      cpuUsedPercent: 90,
      cpuCount: 32,
    });
    const options = { jobClass: "heavy" as const, nowMs: NOW_MS };
    assert.equal(pickComputeEnvironment([stale, fresh], options)?.label, "FreshBox");
    assert.isNull(pickComputeEnvironment([stale], options));
    // Light work may use the stale machine when nothing fresher fits.
    assert.equal(
      pickComputeEnvironment([stale], { jobClass: "light", nowMs: NOW_MS })?.label,
      "StaleBox",
    );
  });
});

describe("review findings: legacy peers and the coordinator host", () => {
  const NOW_MS = 1_700_000_100_000;

  it("lets a heavy job go to a legacy peer with no reading", () => {
    const legacy = candidate({
      label: "OldBox",
      cpuUsedPercent: null,
      cpuCount: null,
      memoryAvailableGb: null,
      memoryTotalGb: null,
      diskFreeGb: null,
      sampleAgeMs: null,
    });
    assert.equal(
      pickComputeEnvironment([legacy], { jobClass: "heavy", nowMs: NOW_MS })?.label,
      "OldBox",
    );
  });

  it("never sends a non-light job to a build that cannot hold its reserve", () => {
    const old = candidate({ label: "OldBox", enforcesJobClass: false });
    assert.isNull(pickComputeEnvironment([old], { jobClass: "heavy", nowMs: NOW_MS }));
    assert.isNull(pickComputeEnvironment([old], { jobClass: "medium", nowMs: NOW_MS }));
    assert.equal(
      pickComputeEnvironment([old], { jobClass: "light", nowMs: NOW_MS })?.label,
      "OldBox",
    );
    const decision = decideComputeEnvironment([old], { jobClass: "heavy", nowMs: NOW_MS });
    assert.equal(decision.type, "wait");
    if (decision.type === "wait") {
      assert.include(decision.reason, "OldBox: runs a build that cannot hold reserves");
    }
  });

  it("never places on the coordinator host unless explicitly allowed", () => {
    const host = candidate({ label: "Mac", isCoordinatorHost: true });
    assert.isNull(pickComputeEnvironment([host], { jobClass: "light", nowMs: NOW_MS }));
    assert.equal(
      pickComputeEnvironment([host], {
        jobClass: "light",
        nowMs: NOW_MS,
        allowCoordinatorHost: true,
      })?.label,
      "Mac",
    );
  });

  it("labels skip reasons with the machine", () => {
    const stalling = candidate({
      label: "Oracle",
      severePressure: true,
      reserve: { memoryGb: 2.5, cpu: 1 },
      memoryAvailableGb: 4,
      memoryTotalGb: 8,
      sampleAgeMs: 1_000,
    });
    const decision = decideComputeEnvironment([stalling], { jobClass: "heavy", nowMs: NOW_MS });
    assert.equal(decision.type, "wait");
    if (decision.type === "wait") {
      assert.include(decision.reason, "Oracle: under resource pressure");
    }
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
