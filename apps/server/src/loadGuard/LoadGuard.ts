import type {
  JobClass,
  LoadGuardHeldRun,
  LoadGuardReason,
  LoadGuardSettings,
  LoadGuardState,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import { CALM_LOAD_GUARD_STATE, DEFAULT_LOAD_GUARD_SETTINGS } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as EventLoopMonitor from "../observability/EventLoopMonitor.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import { RunningHelpers } from "./RunningHelpers.ts";
import {
  admits,
  busiedLoadRatio,
  criticalDiskHold,
  reserveBlocked,
  EVENT_LOOP_STALL_MAX_AGE_MS,
  gradeLoad,
  sustainedLoadRatio,
  type LoadSignals,
  type Waiter,
} from "./admission.ts";

const SAMPLE_INTERVAL = Duration.seconds(10);
// Waiters ask again every few seconds; one not heard from for this long has ended elsewhere.
const WAITER_STALE_MS = 15_000;
const ADMITTED_MEMORY_MS = 15 * 60_000;
// A stalled server cannot ask for a while, so a dropped waiter keeps its place in line this long.
const PLACE_MEMORY_MS = 60 * 60_000;
const STALE_PLACE_GRACE_MS = 10_000;
const SWAP_WINDOW_MS = 60_000;
/** Sustained CPU load is the floor across this window of samples. */
const CPU_LOAD_WINDOW_MS = 30_000;

/** Who started a run: `user` sent it from a client, `agent` from another agent or delegation. */
export type LoadGuardRunOrigin = "user" | "agent";

export interface LoadGuardRequest {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly effectId?: string;
  /** Work that must not wait, such as a continuation or a delegated result for a waiting parent. */
  readonly exempt?: Effect.Effect<boolean>;
  /**
   * The thread's resource-queue bypass. It lifts the same holds `exempt` does,
   * except the critical disk floor, which holds every start.
   */
  readonly bypass?: Effect.Effect<boolean>;
  /** The helper limit and the load policy both use the run's origin. */
  readonly origin?: Effect.Effect<LoadGuardRunOrigin>;
  /**
   * Worktree preparation before the turn starts: it waits its turn but does not spend the
   * admission. The provider-turn start re-grades and keeps this run's place in line.
   */
  readonly preparation?: boolean;
  /**
   * Rough size of this run for the reserve check; absent or resolving to nothing
   * counts as light. Read lazily, like `exempt` and `origin`, so a calm guard
   * never pays for the projection read.
   */
  readonly jobClass?: Effect.Effect<JobClass | undefined>;
}

export interface LoadGuardService {
  readonly state: Effect.Effect<LoadGuardState>;
  /** Emits the current state first, then every change. */
  readonly changes: Stream.Stream<LoadGuardState>;
  /** Whether this run may start now. A run that may not is remembered as waiting. */
  readonly request: (input: LoadGuardRequest) => Effect.Effect<"admit" | "hold">;
  /** Returns once the run may start. */
  readonly awaitAdmission: (input: LoadGuardRequest) => Effect.Effect<void>;
  /** Why this thread's run is waiting or would wait for the machine; null when it would start. Changes nothing. */
  readonly holdReason: (threadId: ThreadId) => Effect.Effect<LoadGuardReason | null>;
  /** Forgets a run that will not start after all, such as one that was stopped while waiting. */
  readonly release: (runId: RunId) => Effect.Effect<void>;
  readonly releaseEffects: (effectIds: ReadonlyArray<string>) => Effect.Effect<void>;
  /**
   * Lets one waiting run start despite the load; false when it is not waiting. The intent is
   * remembered even when the run has not asked yet, unless `current` says the run is not
   * queued or starting right now.
   */
  readonly startNow: (runId: RunId, current?: Effect.Effect<boolean>) => Effect.Effect<boolean>;
  /** Marks a currently held run as released by its thread's resource-queue bypass without making it a manual start-now override. */
  readonly releaseForBypass?: (threadId: ThreadId, runId: RunId) => Effect.Effect<void>;
  /** Drops pending bypass releases matching `predicate` so unstarted runs return to normal admission when bypass turns off. */
  readonly clearBypassed?: (
    predicate: (threadId: ThreadId) => Effect.Effect<boolean>,
  ) => Effect.Effect<void>;
  /** Helpers under way on this machine, which its helper limit counts. */
  readonly runningHelpers: Effect.Effect<number>;
}

/** Without the live layer nothing waits, which is what tests and the CLI want. */
export class LoadGuard extends Context.Reference<LoadGuardService>("t3/loadGuard/LoadGuard", {
  defaultValue: () => ({
    state: Effect.succeed(CALM_LOAD_GUARD_STATE),
    changes: Stream.make(CALM_LOAD_GUARD_STATE),
    request: () => Effect.succeed("admit" as const),
    awaitAdmission: () => Effect.void,
    holdReason: () => Effect.succeed(null),
    release: () => Effect.void,
    releaseEffects: () => Effect.void,
    startNow: () => Effect.succeed(false),
    runningHelpers: Effect.succeed(0),
  }),
}) {}

/** `used = 7781.06M` from `sysctl vm.swapusage`. */
export function parseSwapUsedBytes(output: string): number | null {
  const used = /\bused = ([\d.]+)([KMGT])/.exec(output);
  if (used === null) return null;
  const unit = { K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4 }[used[2] as "K"];
  const bytes = Number(used[1]) * unit;
  return Number.isFinite(bytes) ? bytes : null;
}

const make = Effect.gen(function* () {
  const hostResources = yield* HostResources.HostResources;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const runningHelpers = yield* RunningHelpers;
  const eventLoop = yield* EventLoopMonitor.EventLoopMonitor;
  const platform = yield* HostProcess.Platform;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const settings = settingsService.getSettings.pipe(
    Effect.map((current): LoadGuardSettings => current.loadGuard),
    // Without readable settings nothing waits, as before this feature had switches.
    Effect.orElseSucceed((): LoadGuardSettings => ({
      ...DEFAULT_LOAD_GUARD_SETTINGS,
      enabled: false,
    })),
  );

  const published = yield* SubscriptionRef.make<LoadGuardState>(CALM_LOAD_GUARD_STATE);
  const signals = yield* Ref.make<LoadSignals>({
    pressure: { memory: "none", cpu: "none", io: "none" },
    memoryFreeShare: null,
    swapGrowthBytesPerMinute: null,
    eventLoopStallMs: null,
    sustainedCpuLoadRatio: null,
    diskFreeBytes: null,
    memoryAvailableGb: null,
    memoryTotalGb: null,
    cpuFreeCores: null,
  });
  const waiters = new Map<RunId, Waiter & { readonly threadId: ThreadId }>();
  const heldThreads = (...also: ReadonlyArray<ThreadId>) => [
    ...new Set([...also, ...[...waiters.values()].map((waiter) => waiter.threadId)]),
  ];
  const places = new Map<
    RunId,
    { readonly since: number; readonly order: number; readonly seenAt: number }
  >();
  let arrivals = 0;
  const stalePlaceObserved = new Map<RunId, number>();
  const forced = new Map<RunId, number>();
  const bypassed = new Map<RunId, { readonly threadId: ThreadId; readonly at: number }>();
  const effectRuns = new Map<string, RunId>();
  const admitted = new Map<RunId, number>();
  let lastAdmittedAt: number | null = null;
  let swapHistory: Array<{ readonly at: number; readonly bytes: number }> = [];
  let loadHistory: Array<{ readonly at: number; readonly ratio: number }> = [];

  const heldRuns = (): ReadonlyArray<LoadGuardHeldRun> =>
    [...waiters.entries()]
      .toSorted(([, left], [, right]) => left.order - right.order)
      .map(([runId, waiter]) => ({
        threadId: waiter.threadId,
        runId,
        since: waiter.since,
        reason: waiter.reason,
        ...(waiter.measure === undefined ? {} : { measure: waiter.measure }),
      }));

  const publish = Effect.fnUntraced(function* () {
    const current = yield* settings;
    const grade = gradeLoad(yield* Ref.get(signals), current);
    const next: LoadGuardState = {
      enabled: current.enabled,
      level: current.enabled ? grade.level : "calm",
      reasons: current.enabled ? grade.causes.map((cause) => cause.reason) : [],
      held: current.enabled ? heldRuns() : [],
    };
    yield* SubscriptionRef.update(published, (previous) =>
      JSON.stringify(previous) === JSON.stringify(next) ? previous : next,
    );
  });

  const pruneWaiters = (now: number) => {
    for (const [runId, waiter] of waiters) {
      if (now - waiter.lastAskedAt > WAITER_STALE_MS) waiters.delete(runId);
    }
    for (const [runId, place] of places) {
      if (now - place.seenAt > PLACE_MEMORY_MS) {
        places.delete(runId);
        stalePlaceObserved.delete(runId);
        forced.delete(runId);
        for (const [effectId, effectRunId] of effectRuns)
          if (effectRunId === runId) effectRuns.delete(effectId);
      }
    }
    for (const [runId, at] of admitted) {
      if (now - at > ADMITTED_MEMORY_MS) admitted.delete(runId);
    }
    for (const [runId, at] of forced) {
      if (now - at > PLACE_MEMORY_MS) forced.delete(runId);
    }
    for (const [runId, entry] of bypassed) {
      if (now - entry.at > PLACE_MEMORY_MS) bypassed.delete(runId);
    }
  };

  const readSwapUsedBytes =
    platform === "darwin"
      ? spawner
          .string(
            ChildProcess.make("/usr/sbin/sysctl", ["-n", "vm.swapusage"], {
              stdin: "ignore",
              stderr: "ignore",
            }),
          )
          .pipe(
            Effect.timeout("2 seconds"),
            Effect.map(parseSwapUsedBytes),
            Effect.orElseSucceed(() => null),
          )
      : Effect.succeed(null);

  const swapGrowth = Effect.fnUntraced(function* (now: number) {
    const bytes = yield* readSwapUsedBytes;
    if (bytes === null) return null;
    swapHistory = [
      ...swapHistory.filter((entry) => now - entry.at <= SWAP_WINDOW_MS),
      { at: now, bytes },
    ];
    const oldest = swapHistory[0];
    if (oldest === undefined || now - oldest.at < SWAP_WINDOW_MS / 2) return 0;
    return Math.max(0, ((bytes - oldest.bytes) / (now - oldest.at)) * 60_000);
  });

  const sample = Effect.fn("LoadGuard.sample")(function* () {
    const current = yield* settings;
    if (!current.enabled) {
      waiters.clear();
      places.clear();
      forced.clear();
      stalePlaceObserved.clear();
      effectRuns.clear();
      loadHistory = [];
      yield* publish();
      return;
    }
    const now = yield* Clock.currentTimeMillis;
    pruneWaiters(now);
    const loadSample =
      hostResources.readLoadSample !== undefined
        ? yield* hostResources.readLoadSample
        : { loadPerCpu: null, cpuIdle: null };
    const busied = busiedLoadRatio(loadSample.loadPerCpu, loadSample.cpuIdle);
    loadHistory = [
      ...loadHistory.filter((entry) => now - entry.at <= CPU_LOAD_WINDOW_MS),
      ...(busied !== null ? [{ at: now, ratio: busied }] : []),
    ];
    const [pressure, growth, stall, diskFree, memoryFree, memoryGb] = yield* Effect.all(
      [
        hostResources.readPressure,
        swapGrowth(now),
        eventLoop.latestNoticeableStall,
        hostResources.readDiskFreeBytes ?? Effect.succeed(null),
        hostResources.readMemoryFreeShare ?? Effect.succeed(null),
        hostResources.readMemoryGb ?? Effect.succeed(null),
      ],
      { concurrency: "unbounded" },
    );
    const stallAge = stall === undefined ? null : now - Date.parse(stall.detectedAt);
    yield* Ref.set(signals, {
      pressure,
      memoryFreeShare: memoryFree,
      swapGrowthBytesPerMinute: growth,
      eventLoopStallMs:
        stall !== undefined && stallAge !== null && stallAge <= EVENT_LOOP_STALL_MAX_AGE_MS
          ? stall.durationMs
          : null,
      sustainedCpuLoadRatio: sustainedLoadRatio(loadHistory, now, CPU_LOAD_WINDOW_MS),
      diskFreeBytes: diskFree,
      memoryAvailableGb: memoryGb?.availableGb ?? null,
      memoryTotalGb: memoryGb?.totalGb ?? null,
      cpuFreeCores: memoryGb?.cpuFreeCores ?? null,
    });
    yield* publish();
  });

  yield* sample().pipe(
    Effect.catchCauseIf(
      (cause) => !Cause.hasInterruptsOnly(cause),
      (cause) => Effect.logWarning("load guard sample failed", cause),
    ),
    Effect.andThen(Effect.sleep(SAMPLE_INTERVAL)),
    Effect.forever,
    forkParked,
  );

  const request = Effect.fn("LoadGuard.request")(function* (input: LoadGuardRequest) {
    const current = yield* settings;
    if (!current.enabled) {
      yield* release(input.runId);
      return "admit" as const;
    }
    const origin = input.origin === undefined ? undefined : yield* input.origin;
    // A direct turn must not reserve a helper's queue position or reset its start spacing.
    if (current.scope === "agentStarted" && origin === "user") {
      if (places.has(input.runId) || waiters.has(input.runId) || forced.has(input.runId)) {
        yield* release(input.runId);
      }
      return "admit" as const;
    }
    const now = yield* Clock.currentTimeMillis;
    pruneWaiters(now);
    const finish = (verdict: "admit" | "hold") => publish().pipe(Effect.as(verdict));
    const admitNow = Effect.fn("LoadGuard.admitNow")(() => {
      waiters.delete(input.runId);
      places.delete(input.runId);
      forced.delete(input.runId);
      bypassed.delete(input.runId);
      stalePlaceObserved.delete(input.runId);
      if (input.effectId) effectRuns.delete(input.effectId);
      admitted.set(input.runId, now);
      lastAdmittedAt = now;
      return finish("admit");
    });
    const admitPreparation = Effect.fn("LoadGuard.admitPreparation")(() => {
      waiters.delete(input.runId);
      const place = places.get(input.runId) ?? { since: now, order: (arrivals += 1) };
      places.set(input.runId, { since: place.since, order: place.order, seenAt: now });
      stalePlaceObserved.delete(input.runId);
      if (input.effectId) effectRuns.set(input.effectId, input.runId);
      return finish("admit");
    });
    // A bypassed run still waits out a critically full disk; every softer
    // hold it skips. Admitted and start-now runs are deliberate and untouched.
    const mayAdmit =
      admitted.has(input.runId) ||
      forced.has(input.runId) ||
      (bypassed.has(input.runId) && !criticalDiskHold(yield* Ref.get(signals)));
    if (input.preparation === true) {
      if (mayAdmit) {
        return yield* admitPreparation();
      }
    } else if (mayAdmit) {
      return yield* admitNow();
    }
    const grade = gradeLoad(yield* Ref.get(signals), current);
    // A helper over this machine's limit waits for one to finish; it never queues others behind it.
    const helperLimited =
      input.preparation !== true &&
      current.maxHelpers > 0 &&
      origin === "agent" &&
      !(input.exempt !== undefined && (yield* input.exempt)) &&
      (yield* runningHelpers.count(heldThreads(input.threadId))) >= current.maxHelpers;
    const lead = grade.causes[0];
    const own = waiters.get(input.runId) ?? places.get(input.runId);
    const others = [...places.entries()].filter(([runId]) => {
      if (runId === input.runId) return false;
      if (waiters.get(runId)?.reason === "helperLimit") return false;
      if (waiters.has(runId)) return true;
      const observed = stalePlaceObserved.get(runId) ?? now;
      stalePlaceObserved.set(runId, observed);
      return now - observed < STALE_PLACE_GRACE_MS;
    });
    const isOldestWaiter = others.every(
      ([, waiter]) => own !== undefined && waiter.order > own.order,
    );
    // This machine's own reserve: an agent run never starts by eating into room
    // kept for the machine's other work. Preparation re-checks at the provider turn.
    const reserveApplies =
      input.preparation !== true && (origin === "agent" || current.scope === "all");
    const currentSignals = yield* Ref.get(signals);
    const needsClass = reserveApplies && reserveBlocked(currentSignals, current, "heavy") !== null;
    const size = needsClass && input.jobClass !== undefined ? yield* input.jobClass : undefined;
    const reserveHold = needsClass
      ? reserveBlocked(currentSignals, current, size ?? "light")
      : null;
    const decide = () =>
      !helperLimited &&
      admits({
        now,
        level: grade.level,
        settings: current,
        lastAdmittedAt,
        isOldestWaiter,
        // A run that waited only for a helper slot starts when one frees, not after the spacing.
        anyoneWaiting:
          others.length > 0 ||
          (own !== undefined && waiters.get(input.runId)?.reason !== "helperLimit"),
        waitingSince: own?.since ?? null,
      });
    if (reserveHold !== null || !decide()) {
      // A bypassed run still waits out a critically full disk; every softer
      // hold it skips. Other exemptions and manual starts are deliberate.
      const bypassHeld =
        input.bypass !== undefined &&
        (yield* input.bypass) &&
        criticalDiskHold(yield* Ref.get(signals));
      if (!bypassHeld && input.exempt !== undefined && (yield* input.exempt)) {
        return input.preparation === true ? yield* admitPreparation() : yield* admitNow();
      }
      const place = own ?? { since: now, order: (arrivals += 1) };
      places.set(input.runId, { since: place.since, order: place.order, seenAt: now });
      stalePlaceObserved.delete(input.runId);
      if (input.effectId) effectRuns.set(input.effectId, input.runId);
      const held = waiters.get(input.runId);
      const previous = held?.reason === "helperLimit" ? undefined : held;
      waiters.set(input.runId, {
        threadId: input.threadId,
        since: place.since,
        order: place.order,
        reason: helperLimited
          ? "helperLimit"
          : (reserveHold?.reason ?? previous?.reason ?? lead?.reason ?? "memory"),
        ...(helperLimited
          ? {}
          : reserveHold?.measure !== undefined
            ? { measure: reserveHold.measure }
            : previous?.measure !== undefined
              ? { measure: previous.measure }
              : lead?.measure === undefined
                ? {}
                : { measure: lead.measure }),
        lastAskedAt: now,
      });
      return yield* finish("hold");
    }
    return input.preparation === true ? yield* admitPreparation() : yield* admitNow();
  });

  const release = Effect.fn("LoadGuard.release")(function* (runId: RunId) {
    waiters.delete(runId);
    places.delete(runId);
    forced.delete(runId);
    bypassed.delete(runId);
    stalePlaceObserved.delete(runId);
    for (const [effectId, effectRunId] of effectRuns)
      if (effectRunId === runId) effectRuns.delete(effectId);
    yield* publish();
  });

  const releaseEffects = Effect.fn("LoadGuard.releaseEffects")(function* (
    effectIds: ReadonlyArray<string>,
  ) {
    for (const effectId of effectIds) {
      const runId = effectRuns.get(effectId);
      if (runId !== undefined) yield* release(runId);
    }
  });

  const awaitAdmission = Effect.fn("LoadGuard.awaitAdmission")(function* (input: LoadGuardRequest) {
    yield* Effect.gen(function* () {
      while ((yield* request(input)) === "hold") {
        yield* Effect.sleep("3 seconds");
      }
    }).pipe(Effect.onInterrupt(() => release(input.runId)));
  });

  const holdReason = Effect.fn("LoadGuard.holdReason")(function* (threadId: ThreadId) {
    const current = yield* settings;
    if (!current.enabled) return null;
    for (const waiter of waiters.values()) {
      if (waiter.threadId === threadId) return waiter.reason;
    }
    const now = yield* Clock.currentTimeMillis;
    const grade = gradeLoad(yield* Ref.get(signals), current);
    const wouldStart = admits({
      now,
      level: grade.level,
      settings: current,
      lastAdmittedAt,
      isOldestWaiter: waiters.size === 0,
      anyoneWaiting: waiters.size > 0,
      waitingSince: null,
    });
    return wouldStart ? null : (grade.causes[0]?.reason ?? "memory");
  });

  const startNow = Effect.fn("LoadGuard.startNow")(function* (
    runId: RunId,
    current?: Effect.Effect<boolean>,
  ) {
    if (current !== undefined && !(yield* current)) return false;
    // A stalled run's waiter is pruned after 15 s, but its place stays in line for an hour.
    const waiting = waiters.has(runId) || places.has(runId);
    // The run may not have asked yet (a steer right after commit, a restart before the first
    // claim), so record the intent either way; the first request admits it. Released when the
    // run ends and pruned after an hour, like a place in line.
    forced.set(runId, yield* Clock.currentTimeMillis);
    return waiting;
  });

  const releaseForBypass = Effect.fn("LoadGuard.releaseForBypass")(function* (
    threadId: ThreadId,
    runId: RunId,
  ) {
    bypassed.set(runId, { threadId, at: yield* Clock.currentTimeMillis });
    waiters.delete(runId);
    yield* publish();
  });

  const clearBypassed = Effect.fn("LoadGuard.clearBypassed")(function* (
    predicate: (threadId: ThreadId) => Effect.Effect<boolean>,
  ) {
    for (const [runId, entry] of bypassed.entries()) {
      if (yield* predicate(entry.threadId)) bypassed.delete(runId);
    }
  });

  return LoadGuard.of({
    state: SubscriptionRef.get(published),
    changes: SubscriptionRef.changes(published),
    request,
    awaitAdmission,
    holdReason,
    runningHelpers: Effect.suspend(() => runningHelpers.count(heldThreads())),
    release,
    releaseEffects,
    startNow,
    releaseForBypass,
    clearBypassed,
  });
});

export const layer = Layer.effect(LoadGuard, make);
