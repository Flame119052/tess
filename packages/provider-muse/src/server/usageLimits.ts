import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type { ServerProviderUsageWindow } from "@t3tools/contracts";
import { clampPercent } from "@t3tools/provider-core/server/usageLimits";
import type { ProviderUsageLimitsReport } from "@t3tools/provider-core/server/snapshot";

import { LATEST_DATE_MS, type MuseSubscriptionUsage } from "./protocol.ts";

/** Waits for a reset instant, rechecking wall time in case the system clock moved back. */
export const museWaitUntil = (atMs: number): Effect.Effect<void> =>
  Clock.currentTimeMillis.pipe(
    Effect.flatMap((now) =>
      now >= atMs
        ? Effect.void
        : Effect.sleep(atMs - now).pipe(Effect.andThen(museWaitUntil(atMs))),
    ),
  );

const isoMillis = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

/** Muse's account-wide report as Limits windows, with its tier as the plan. */
export function museUsageToLimits(
  usage: Pick<MuseSubscriptionUsage, "tier" | "observedAtMs" | "weekly"> & {
    readonly window: Omit<MuseSubscriptionUsage["window"], "windowDurationMins"> & {
      // A passive launcher reading omits the duration.
      readonly windowDurationMins?: number | undefined;
    };
  },
): ProviderUsageLimitsReport {
  const tier = usage.tier.trim();
  return {
    checkedAt: isoMillis(usage.observedAtMs),
    windows: [
      {
        id: "session",
        kind: "session",
        label: "Session",
        usedPercent: clampPercent(usage.window.usedPercent),
        resetsAt: isoMillis(usage.window.resetsAtMs),
        ...(usage.window.windowDurationMins === undefined
          ? {}
          : { windowDurationMins: usage.window.windowDurationMins }),
      },
      {
        id: "weekly",
        kind: "weekly",
        label: "Weekly",
        usedPercent: clampPercent(usage.weekly.usedPercent),
        resetsAt: isoMillis(usage.weekly.resetsAtMs),
        windowDurationMins: 7 * 24 * 60,
      },
    ],
    ...(tier ? { authLabel: tier } : {}),
  };
}

const windowResetAt = (window: Pick<ServerProviderUsageWindow, "resetsAt">) =>
  window.resetsAt === undefined ? Number.NaN : Date.parse(window.resetsAt);

/**
 * Drops windows whose reset time has passed: their percentage describes a window that ended.
 * Undefined means none of them still describe the current allowance.
 */
export function museCurrentUsageWindows(
  windows: readonly ServerProviderUsageWindow[],
  nowMs: number,
): readonly ServerProviderUsageWindow[] | undefined {
  const current = windows.filter((window) => {
    const resetsAt = windowResetAt(window);
    return !Number.isFinite(resetsAt) || resetsAt > nowMs;
  });
  return current.length === 0 ? undefined : current;
}

/** Whether the last reading contains a window that has reset since it was read. */
export function museUsageRefreshDue(
  limits: { readonly windows: readonly Pick<ServerProviderUsageWindow, "resetsAt">[] } | undefined,
  nowMs: number,
): boolean {
  return (
    limits?.windows.some((window) => {
      const resetsAt = windowResetAt(window);
      return Number.isFinite(resetsAt) && resetsAt <= nowMs;
    }) ?? false
  );
}

/** Credential proxies may omit error.quota from 429 refusals; inspect text too. */
export function isMuseUsageLimitFailure(message: string | undefined): boolean {
  return message !== undefined && /\b429\b/.test(message) && /quota|usage limit/i.test(message);
}

const NAMED_RESET =
  /\bresets at (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))/i;

/** Resume only after all exhausted windows reset; use the latest future reset from quota, refusal, or usage. */
export function museUsageLimitResetAt(
  usage: MuseSubscriptionUsage | undefined,
  nowMs: number,
  refusal?: {
    readonly quota?: { readonly resetsAtMs: number } | undefined;
    readonly message?: string | undefined;
  },
): string | null {
  const named = refusal?.message?.match(NAMED_RESET)?.[1];
  const resets = [
    ...[usage?.window, usage?.weekly].map((window) =>
      window && window.usedPercent >= 100 ? window.resetsAtMs : undefined,
    ),
    refusal?.quota?.resetsAtMs,
    named === undefined ? undefined : Date.parse(named),
  ].filter(
    (ms): ms is number =>
      ms !== undefined && Number.isFinite(ms) && ms > nowMs && ms <= LATEST_DATE_MS,
  );
  return resets.length > 0 ? isoMillis(Math.max(...resets)) : null;
}
