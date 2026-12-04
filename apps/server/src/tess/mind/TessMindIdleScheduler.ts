import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";

import { BackgroundPolicy } from "../../background/BackgroundPolicy.ts";
import { HostPowerMonitor } from "../../background/HostPowerMonitor.ts";
import { TessHomeService } from "../home/TessHomeService.ts";
import { TessRsiService } from "../rsi/TessRsiService.ts";
import { TessSessionLifecycle } from "../TessSessionLifecycle.ts";
import { TessMindService } from "./TessMindService.ts";

const IDLE_MS = 10 * 60_000;
const DREAM_EVERY_MS = 6 * 3_600_000;
const CYCLE_EVERY_MS = 24 * 3_600_000;

/**
 * Tess's own background work, all of it local and cheap: embed what is missing, dream over
 * recent turns, and at most daily look for a better set of context knobs. It only runs while
 * both the machine and every Tess session are idle, so it never competes with a live turn.
 */
export const makeIdleTick = Effect.fn("TessMindIdleScheduler.tick")(function* (deps: {
  readonly mind: TessMindService["Service"];
  readonly rsi: Option.Option<TessRsiService["Service"]>;
  readonly home?: Option.Option<TessHomeService["Service"]>;
  readonly idle: Effect.Effect<boolean>;
  readonly last: Ref.Ref<{ readonly dream: number; readonly cycle: number }>;
}) {
  if (!(yield* deps.idle)) return "busy" as const;
  yield* deps.mind.backfillEmbeddings(256);
  const now = yield* Clock.currentTimeMillis;
  const last = yield* Ref.get(deps.last);
  if (now - last.dream >= DREAM_EVERY_MS) {
    yield* Ref.update(deps.last, (l) => ({ ...l, dream: now }));
    yield* deps.mind.dream({});
    // Dreaming also tidies scratch: every step is reversible and journaled.
    if (deps.home && Option.isSome(deps.home)) yield* deps.home.value.tidy.pipe(Effect.ignore);
  }
  if (Option.isSome(deps.rsi) && now - last.cycle >= CYCLE_EVERY_MS) {
    const page = yield* deps.rsi.value.approvalPage();
    const waiting = page.pendingProposals.some((p) => p.layer === "tess-memory");
    if (!page.killSwitchEngaged && !waiting) {
      yield* Ref.update(deps.last, (l) => ({ ...l, cycle: now }));
      yield* deps.rsi.value.startCycle({ layer: "tess-memory" });
    }
  }
  return "ran" as const;
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const mind = yield* TessMindService;
    const rsi = yield* Effect.serviceOption(TessRsiService);
    const home = yield* Effect.serviceOption(TessHomeService);
    const power = yield* Effect.serviceOption(HostPowerMonitor);
    const policy = yield* Effect.serviceOption(BackgroundPolicy);
    const lifecycle = yield* Effect.serviceOption(TessSessionLifecycle);
    const idle = Effect.gen(function* () {
      if (Option.isNone(power) || Option.isNone(lifecycle)) return false;
      if (Option.isSome(policy) && !(yield* policy.value.shouldRunHostWork)) return false;
      const snapshot = yield* power.value.snapshot;
      if (snapshot.stale || snapshot.suspended || snapshot.idle !== "true") return false;
      if ((snapshot.idleSeconds ?? 0) * 1000 < IDLE_MS) return false;
      return (yield* lifecycle.value.minimumIdleMs) >= IDLE_MS;
    });
    const last = yield* Ref.make({ dream: 0, cycle: 0 });
    yield* makeIdleTick({ mind, rsi, home, idle, last }).pipe(
      Effect.ignore,
      Effect.repeat(Schedule.spaced("15 minutes")),
      Effect.delay("10 minutes"),
      Effect.forkScoped,
    );
  }),
);
