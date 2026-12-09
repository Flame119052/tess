import {
  TESS_MEMORY_BUDGET_BYTES,
  type TessMemoryBudgetStatus,
  type TessMemoryProcess,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const SAMPLE_INTERVAL = "1 minute";
const HEAVIEST_PROCESS_LIMIT = 5;
const PROCESS_TABLE_READ_ERROR = "Could not read the process table.";

const readProcessTable = ChildProcessSpawner.ChildProcessSpawner.use((spawner) =>
  spawner
    .string(
      ChildProcess.make("/bin/ps", ["-A", "-o", "pid=,ppid=,rss=,comm="], {
        stdin: "ignore",
        stderr: "ignore",
      }),
    )
    .pipe(Effect.timeoutOption("2 seconds"), Effect.orElseSucceed(Option.none)),
);

export class TessMemoryProcessTable extends Context.Reference<typeof readProcessTable>(
  "t3/tess/TessMemoryProcessTable",
  { defaultValue: () => readProcessTable },
) {}

export function parseTessMemoryProcessTable(table: string): ReadonlyArray<TessMemoryProcess> {
  const processes: TessMemoryProcess[] = [];
  for (const line of table.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const parentPid = Number(match[2]);
    const residentBytes = Number(match[3]) * 1024;
    if (
      !Number.isSafeInteger(pid) ||
      pid < 1 ||
      !Number.isSafeInteger(parentPid) ||
      parentPid < 0 ||
      !Number.isSafeInteger(residentBytes) ||
      residentBytes < 0
    ) {
      continue;
    }
    processes.push({ pid, parentPid, name: match[4] ?? "unknown", residentBytes });
  }
  return processes;
}

export function tessProcessTree(
  processes: ReadonlyArray<TessMemoryProcess>,
  rootPid: number,
): ReadonlyArray<TessMemoryProcess> {
  const byPid = new Map(processes.map((process) => [process.pid, process]));
  const children = new Map<number, number[]>();
  for (const process of processes) {
    const siblings = children.get(process.parentPid) ?? [];
    siblings.push(process.pid);
    children.set(process.parentPid, siblings);
  }

  const selected: TessMemoryProcess[] = [];
  const pending = [rootPid];
  const seen = new Set<number>();
  for (const pid of pending) {
    if (seen.has(pid)) continue;
    seen.add(pid);
    const process = byPid.get(pid);
    if (process !== undefined) selected.push(process);
    for (const child of children.get(pid) ?? []) pending.push(child);
  }
  return selected;
}

export function summarizeTessMemoryProcesses(input: {
  readonly processes: ReadonlyArray<TessMemoryProcess>;
  readonly rootPid: number;
  readonly sampledAt: number;
  readonly budgetBytes?: number;
}): TessMemoryBudgetStatus {
  const budgetBytes = input.budgetBytes ?? TESS_MEMORY_BUDGET_BYTES;
  const owned = tessProcessTree(input.processes, input.rootPid);
  const heaviestProcesses = owned
    .toSorted((left, right) => right.residentBytes - left.residentBytes || left.pid - right.pid)
    .slice(0, HEAVIEST_PROCESS_LIMIT);
  const totalResidentBytes = owned.reduce((total, process) => total + process.residentBytes, 0);
  return {
    sampledAt: input.sampledAt,
    budgetBytes,
    totalResidentBytes,
    processCount: owned.length,
    overBudget: totalResidentBytes > budgetBytes,
    biggestProcess: heaviestProcesses[0] ?? null,
    heaviestProcesses,
    error: null,
  };
}

const unavailableStatus = (sampledAt: number): TessMemoryBudgetStatus => ({
  sampledAt,
  budgetBytes: TESS_MEMORY_BUDGET_BYTES,
  totalResidentBytes: 0,
  processCount: 0,
  overBudget: false,
  biggestProcess: null,
  heaviestProcesses: [],
  error: PROCESS_TABLE_READ_ERROR,
});

const formatBytes = (bytes: number) =>
  bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(2)} GB` : `${Math.round(bytes / 1024 ** 2)} MB`;

export function tessMemoryWarningMessage(status: TessMemoryBudgetStatus): string {
  const biggest = status.biggestProcess;
  const biggestLabel =
    biggest === null
      ? "an unknown process"
      : `${biggest.name} (pid ${biggest.pid}) at ${formatBytes(biggest.residentBytes)}`;
  return `Tess is using ${formatBytes(status.totalResidentBytes)} resident memory across ${status.processCount} processes, over its ${formatBytes(status.budgetBytes)} budget. Biggest process: ${biggestLabel}.`;
}

export class TessMemoryBudget extends Context.Service<
  TessMemoryBudget,
  {
    readonly read: Effect.Effect<TessMemoryBudgetStatus>;
  }
>()("t3/tess/TessMemoryBudget") {}

const make = Effect.gen(function* () {
  const processTable = yield* TessMemoryProcessTable;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const wasOverBudget = yield* Ref.make(false);
  const mutex = yield* Semaphore.make(1);

  const sample = Effect.gen(function* () {
    const sampledAt = DateTime.toEpochMillis(yield* DateTime.now);
    const table = yield* processTable.pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
    const status = Option.isNone(table)
      ? unavailableStatus(sampledAt)
      : summarizeTessMemoryProcesses({
          processes: parseTessMemoryProcessTable(table.value),
          rootPid: process.pid,
          sampledAt,
        });
    const hadBeenOverBudget = yield* Ref.get(wasOverBudget);
    if (status.error === null) {
      yield* Ref.set(wasOverBudget, status.overBudget);
      if (status.overBudget && !hadBeenOverBudget) {
        yield* Effect.logWarning(tessMemoryWarningMessage(status), {
          totalResidentBytes: status.totalResidentBytes,
          processCount: status.processCount,
          biggestProcessPid: status.biggestProcess?.pid,
          biggestProcessName: status.biggestProcess?.name,
          biggestProcessResidentBytes: status.biggestProcess?.residentBytes,
        });
      }
    }
    return status;
  });
  const read = mutex.withPermits(1)(sample);

  yield* read.pipe(Effect.andThen(Effect.sleep(SAMPLE_INTERVAL)), Effect.forever, Effect.forkScoped);

  return TessMemoryBudget.of({ read });
});

export const layer = Layer.effect(TessMemoryBudget, make);
