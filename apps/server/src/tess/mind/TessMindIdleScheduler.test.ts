import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import { TestClock } from "effect/testing";

import type { TessRsiService } from "../rsi/TessRsiService.ts";
import { makeIdleTick } from "./TessMindIdleScheduler.ts";
import type { TessMindService } from "./TessMindService.ts";

describe("TessMindIdleScheduler", () => {
  it.effect("does nothing while busy, then backfills, dreams and tunes at their own cadence", () =>
    Effect.gen(function* () {
      const calls: string[] = [];
      const mind = {
        backfillEmbeddings: () => Effect.sync(() => (calls.push("backfill"), 0)),
        dream: () => Effect.sync(() => (calls.push("dream"), null)),
      } as unknown as TessMindService["Service"];
      const pending: Array<{ layer: string }> = [];
      const rsi = {
        approvalPage: () => Effect.succeed({ killSwitchEngaged: false, pendingProposals: pending }),
        startCycle: () =>
          Effect.sync(() => {
            calls.push("cycle");
            pending.push({ layer: "tess-memory" });
          }),
      } as unknown as TessRsiService["Service"];
      const idle = yield* Ref.make(false);
      const tick = makeIdleTick({
        mind,
        rsi: Option.some(rsi),
        idle: Ref.get(idle),
        last: yield* Ref.make({ dream: 0, cycle: 0 }),
      });
      yield* TestClock.adjust("30 days");

      expect(yield* tick).toBe("busy");
      expect(calls).toEqual([]);
      yield* Ref.set(idle, true);
      yield* tick;
      expect(calls).toEqual(["backfill", "dream", "cycle"]);
      yield* tick;
      expect(calls).toEqual(["backfill", "dream", "cycle", "backfill"]);
      // A waiting proposal holds the next cycle even after a day.
      yield* TestClock.adjust("25 hours");
      yield* tick;
      expect(calls.slice(4)).toEqual(["backfill", "dream"]);
    }),
  );
});
