import type { ProviderCreditRate } from "@t3tools/contracts";

interface Candidate {
  readonly slug: string;
  readonly name: string;
  readonly creditRate?: ProviderCreditRate | undefined;
}

interface Hours {
  readonly start: string;
  readonly end: string;
  readonly zone: string;
  readonly offPeak: boolean;
}

// https://docs.qoder.com/events/offpeakrate lists ongoing discounts for these two exact models.
// This is a reference for the picker only. Account and session usage come from the provider.
const publishedRates = new Map<string, readonly [number, number]>([
  ["qwen38flash", [0.1, 0.04]],
  ["qwen38max", [0.5, 0.2]],
]);
const publishedAliases = new Map([
  ["qfmodel", "qwen38flash"],
  ["qmodel38flash", "qwen38flash"],
  ["qmodel38max", "qwen38max"],
]);
const clock = /^([01]\d|2[0-3]):([0-5]\d)$/;

const modelKey = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, "");

function publishedRate(model: Candidate): readonly [number, number] | undefined {
  for (const value of [model.name, model.slug]) {
    const key = modelKey(value);
    const rate = publishedRates.get(publishedAliases.get(key) ?? key);
    if (rate) return rate;
  }
  return undefined;
}

const cleanRate = (value: number) =>
  Number.isFinite(value) ? Number(value.toPrecision(12)) : value;

function timeWindow(rate: ProviderCreditRate | undefined, now: number): Hours | null {
  const { windowStart: start, windowEnd: end, timezone: zone } = rate?.promotion ?? {};
  if (!start || !end || !zone || start === end || !clock.test(start) || !clock.test(end))
    return null;
  try {
    const current = new Intl.DateTimeFormat("en-GB", {
      timeZone: zone,
      hourCycle: "h23",
      hour: "2-digit",
      minute: "2-digit",
    }).format(now);
    return {
      start,
      end,
      zone,
      offPeak: start < end ? current >= start && current < end : current >= start || current < end,
    };
  } catch {
    return null;
  }
}

export interface QoderRate {
  readonly price?: number | undefined;
  readonly source: "provider" | "schedule" | "stale";
  readonly hours: Hours | null;
  readonly offPeak: boolean | null;
}

export function qoderCreditRate(model: Candidate, now: number): QoderRate | null {
  const rate = model.creditRate;
  const published = publishedRate(model);
  const windowFor = (time: number) =>
    timeWindow(rate, time) ??
    (published && !rate?.promotion
      ? { start: "14:00", end: "00:00", zone: "UTC", offPeak: time % 86_400_000 >= 14 * 3_600_000 }
      : null);
  // An inactive promotion outside the discount window can still advertise upcoming hours.
  const checked = rate ? Date.parse(rate.checkedAt) : now;
  const then = windowFor(checked);
  const conflict = rate?.promotion && then && rate.promotion.active !== then.offPeak;
  const hours = conflict ? null : windowFor(now);
  const base = rate?.isFree === true ? 0 : rate?.priceFactor;
  const price = base === undefined ? undefined : cleanRate(base);
  if (rate && price !== undefined) {
    const age = now - checked;
    const fresh = age >= -120_000 && age < 15 * 60_000 && then?.offPeak === windowFor(now)?.offPeak;
    if (fresh) return { price, source: "provider", hours, offPeak: hours?.offPeak ?? null };
  }
  if (published && hours && !rate?.promotion) {
    return {
      price: published[hours.offPeak ? 1 : 0],
      source: "schedule",
      hours,
      offPeak: hours.offPeak,
    };
  }
  if (!rate || (!hours && price === undefined)) return null;
  return { source: "stale", hours, offPeak: hours?.offPeak ?? null };
}

export function qoderLocalHours(hours: Hours, now: number, locale?: string): string {
  const zoned = new Intl.DateTimeFormat("en-GB", {
    timeZone: hours.zone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const format = new Intl.DateTimeFormat(locale, {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const minutes = (hm: string) => {
    const [hour = 0, minute = 0] = hm.split(":").map(Number);
    return hour * 60 + minute;
  };
  const current = minutes(zoned.format(now));
  const start = minutes(hours.start);
  const end = minutes(hours.end);
  // Locate the current or next interval, including overnight windows and DST changes.
  const untilStart = (start - current + 1440) % 1440;
  const startAt = now + (hours.offPeak && untilStart > 0 ? untilStart - 1440 : untilStart) * 60_000;
  const endAt = startAt + ((end - start + 1440) % 1440) * 60_000;
  const local = (estimate: number, expected: number) => {
    const delta = expected - minutes(zoned.format(estimate));
    const corrected = estimate + (((delta + 2160) % 1440) - 720) * 60_000;
    return format.format(corrected);
  };
  return `${local(startAt, start)}–${local(endAt, end)}`;
}
