import { describe, expect, it } from "vite-plus/test";

import {
  admitPaidJob,
  DEFAULT_PAID_ALLOWANCE_CENTS,
  DEFAULT_WAKE_ALLOWANCE_CENTS,
  DiskGuard,
  evaluateDellssdRisk,
  reserveCheck,
  workerDiskAdmission,
} from "./MachineAdmission.ts";

describe("DellSSD at-risk state", () => {
  it("holds remote-backed work when the wedged marker is set", () => {
    const risk = evaluateDellssdRisk({ wedgedMarkerPresent: true, probeBlocked: false });
    expect(risk.atRisk).toBe(true);
    expect(risk.reason).toContain("da-wedged");
  });

  it("holds remote-backed work when a probe blocks", () => {
    const risk = evaluateDellssdRisk({ wedgedMarkerPresent: false, probeBlocked: true });
    expect(risk.atRisk).toBe(true);
    expect(risk.reason).toContain("probe");
  });

  it("allows work when neither signal fires", () => {
    expect(evaluateDellssdRisk({ wedgedMarkerPresent: false, probeBlocked: false }).atRisk).toBe(
      false,
    );
  });
});

describe("disk guard bands", () => {
  it("warns below 40 GiB, denies heavy work below 30 GiB, halts staging writes below 20 GiB", () => {
    const guard = new DiskGuard();
    expect(guard.observe(41).level).toBe("ok");
    const warned = guard.observe(39);
    expect(warned.level).toBe("warn");
    expect(warned.admitHeavy).toBe(true);
    const denied = guard.observe(29);
    expect(denied.level).toBe("deny-heavy");
    expect(denied.admitHeavy).toBe(false);
    expect(denied.admitLight).toBe(true);
    const halted = guard.observe(19);
    expect(halted.level).toBe("halt-writes");
    expect(halted.admitLight).toBe(false);
    expect(halted.admitHeavy).toBe(false);
  });

  it("resumes heavy work only above 35 GiB after two healthy samples", () => {
    const guard = new DiskGuard();
    guard.observe(29);
    expect(guard.observe(36).admitHeavy).toBe(false);
    expect(guard.observe(36).admitHeavy).toBe(true);
  });

  it("reserves temporary plus rollback bytes before admitting a job", () => {
    const guard = new DiskGuard();
    guard.observe(50);
    expect(reserveCheck({ freeGiB: 50, tempGiB: 60, rollbackGiB: 5, heavy: true }).admitted).toBe(
      false,
    );
    expect(reserveCheck({ freeGiB: 50, tempGiB: 10, rollbackGiB: 5, heavy: true }).admitted).toBe(
      true,
    );
    expect(reserveCheck({ freeGiB: 50, tempGiB: 10, rollbackGiB: 5, heavy: false }).admitted).toBe(
      true,
    );
  });
});

describe("worker disk percentages", () => {
  it("warns at 80% and stops new work at 90%", () => {
    expect(workerDiskAdmission(79)).toBe("ok");
    expect(workerDiskAdmission(80)).toBe("warn");
    expect(workerDiskAdmission(90)).toBe("deny-new-work");
  });
});

describe("zero-paid and zero-wake defaults", () => {
  it("defaults paid and wake allowances to zero cents", () => {
    expect(DEFAULT_PAID_ALLOWANCE_CENTS).toBe(0);
    expect(DEFAULT_WAKE_ALLOWANCE_CENTS).toBe(0);
  });

  it("an Oracle wake replay starts no paid run and reserves $0", () => {
    const decision = admitPaidJob({
      kind: "wake",
      worker: "krish-oracle",
      estimatedCostCents: 25,
    });
    expect(decision.admitted).toBe(false);
    expect(decision.reservedCents).toBe(0);
  });

  it("never admits a paid job above the approved allowance", () => {
    const decision = admitPaidJob({ kind: "job", estimatedCostCents: 500, allowanceCents: 100 });
    expect(decision.admitted).toBe(false);
    expect(decision.reservedCents).toBe(0);
  });

  it("queues a job with an unknown rate instead of guessing", () => {
    const decision = admitPaidJob({ kind: "job", estimatedCostCents: null, allowanceCents: 100 });
    expect(decision.admitted).toBe(false);
    expect(decision.reason).toContain("unknown");
  });

  it("admits a free route at $0 and reserves only the estimate within allowance", () => {
    expect(admitPaidJob({ kind: "job", estimatedCostCents: 0 }).admitted).toBe(true);
    const decision = admitPaidJob({ kind: "job", estimatedCostCents: 40, allowanceCents: 100 });
    expect(decision.admitted).toBe(true);
    expect(decision.reservedCents).toBe(40);
  });

  it("a bounded owner exception raises the ceiling explicitly, never silently", () => {
    const decision = admitPaidJob({
      kind: "job",
      estimatedCostCents: 150,
      allowanceCents: 100,
      exceptionCents: 100,
    });
    expect(decision.admitted).toBe(true);
    expect(decision.reservedCents).toBe(150);
  });
});
