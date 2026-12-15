import {
  CALM_HOST_PRESSURE,
  EnvironmentId,
  type HostPressure,
  severeHostPressureKinds,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { hideHostPressure, shownHostPressureKinds } from "./hostPressureDismissals.ts";

const studio = EnvironmentId.make("studio");
const HOUR = 60 * 60 * 1000;
const machine = (overrides: Partial<HostPressure>) => {
  const pressure = { ...CALM_HOST_PRESSURE, ...overrides };
  return { environmentId: studio, pressure, kinds: severeHostPressureKinds(pressure) };
};

describe("host pressure dismissals", () => {
  it("hides until the problem clears, then shows its return", () => {
    const overloaded = machine({ cpu: "severe", severeSince: { cpu: 1_000 } });
    const hidden = hideHostPressure([], [overloaded], "untilClear", 5_000);
    expect(shownHostPressureKinds(hidden, overloaded, 5_000 + 48 * HOUR)).toEqual([]);

    const returned = machine({ cpu: "severe", severeSince: { cpu: 90_000 } });
    expect(shownHostPressureKinds(hidden, returned, 100_000)).toEqual(["cpu"]);
  });

  it("shows a timed hide again once its time passes", () => {
    const overloaded = machine({ cpu: "severe", severeSince: { cpu: 1_000 } });
    const hidden = hideHostPressure([], [overloaded], "hour", 5_000);
    expect(shownHostPressureKinds(hidden, overloaded, 5_000 + HOUR - 1)).toEqual([]);
    expect(shownHostPressureKinds(hidden, overloaded, 5_000 + HOUR)).toEqual(["cpu"]);
  });

  it("keeps showing a different problem on the same machine", () => {
    const overloaded = machine({ cpu: "severe", severeSince: { cpu: 1_000 } });
    const hidden = hideHostPressure([], [overloaded], "untilClear", 5_000);
    const alsoFull = machine({
      cpu: "severe",
      disk: "severe",
      severeSince: { cpu: 1_000, disk: 6_000 },
    });
    expect(shownHostPressureKinds(hidden, alsoFull, 7_000)).toEqual(["disk"]);
  });

  it("falls back to a one-hour timed hide when severeSince is missing so warnings cannot hide forever", () => {
    const missingSince = machine({ memory: "severe", severeSince: {} });
    const hidden = hideHostPressure([], [missingSince], "untilClear", 5_000);
    expect(hidden).toEqual([
      { environmentId: studio, kind: "memory", since: null, until: 5_000 + HOUR },
    ]);
    expect(shownHostPressureKinds(hidden, missingSince, 5_000 + HOUR - 1)).toEqual([]);
    expect(shownHostPressureKinds(hidden, missingSince, 5_000 + HOUR)).toEqual(["memory"]);
  });

  it("expires a tomorrow dismissal at 09:00 on the next local day", () => {
    const overloaded = machine({ disk: "severe", severeSince: { disk: 1_000 } });
    const start = DateTime.toEpochMillis(DateTime.makeUnsafe("2026-09-13T14:30:00.000Z"));
    const hidden = hideHostPressure([], [overloaded], "tomorrow", start);
    const until = hidden[0]?.until;
    expect(until).not.toBeNull();
    expect(until).toBeGreaterThan(start);
    const localUntil = DateTime.setZone(DateTime.makeUnsafe(until!), DateTime.zoneMakeLocal());
    expect(DateTime.getPart(localUntil, "hour")).toBe(9);
    expect(DateTime.getPart(localUntil, "minute")).toBe(0);
    expect(shownHostPressureKinds(hidden, overloaded, until! - 1)).toEqual([]);
    expect(shownHostPressureKinds(hidden, overloaded, until!)).toEqual(["disk"]);
  });
});
