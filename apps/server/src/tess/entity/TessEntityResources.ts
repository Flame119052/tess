// @effect-diagnostics nodeBuiltinImport:off globalDate:off -- host resource heartbeats intentionally sample the local operating system.
import * as NodeOS from "node:os";

import type { TessEntityResourceUsage } from "@t3tools/contracts";

const percent = (value: number) => Math.max(0, Math.min(100, value));

const cpuTotals = () => {
  let idle = 0;
  let total = 0;
  for (const cpu of NodeOS.cpus()) {
    idle += cpu.times.idle;
    total += cpu.times.user + cpu.times.nice + cpu.times.sys + cpu.times.idle + cpu.times.irq;
  }
  return { idle, total };
};

/** Samples real local host resources. CPU percentage is measured across calls; the first sample falls back to normalized load. */
export const makeLocalResourceSampler = (): (() => TessEntityResourceUsage) => {
  let previous = cpuTotals();
  return () => {
    const now = cpuTotals();
    const totalDiff = now.total - previous.total;
    const idleDiff = now.idle - previous.idle;
    const measuredCpu = totalDiff > 0 ? ((totalDiff - idleDiff) / totalDiff) * 100 : 0;
    previous = now;
    const [load1 = 0, load5 = 0, load15 = 0] = NodeOS.loadavg();
    const cpuCount = Math.max(NodeOS.cpus().length, 1);
    const totalMemory = NodeOS.totalmem();
    const memoryPercent =
      totalMemory > 0 ? ((totalMemory - NodeOS.freemem()) / totalMemory) * 100 : 0;
    return {
      cpuPercent: percent(measuredCpu || (load1 / cpuCount) * 100),
      memoryPercent: percent(memoryPercent),
      load1,
      load5,
      load15,
      cpuCount,
      sampledAt: new Date().toISOString(),
    };
  };
};
