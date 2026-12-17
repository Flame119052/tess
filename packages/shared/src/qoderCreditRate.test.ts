import { describe, it, expect } from "vite-plus/test";
import { qoderCreditRate, qoderLocalHours } from "./qoderCreditRate.ts";
const options = { name: "Qwen3.8-Flash", slug: "unknown" };
const iso = (hm: string) => `2026-12-17T${hm}:00Z`;
const time = (hm: string) => Date.parse(iso(hm));
describe("Qoder's rates", () => {
  it("uses UTC boundaries, shows a reference only for exact currently eligible names and never carries an ended promotion", () => {
    expect(qoderCreditRate(options, time("13:59"))).toMatchObject({
      price: 0.1,
      offPeak: false,
      source: "schedule",
    });
    expect(qoderCreditRate(options, time("14:00"))).toMatchObject({
      price: 0.04,
      offPeak: true,
      source: "schedule",
    });
    expect(qoderCreditRate(options, time("00:00"))).toMatchObject({ price: 0.1, offPeak: false });
    for (const name of ["Qwen3.8-Flash-preview", "Ultimate", "MiniMax-M4", "Qwen3.7-Max"])
      expect(qoderCreditRate({ name, slug: name }, time("17:00"))).toBeNull();
  });
  it("prefers what Qoder reported even if it differs from the public estimate", () => {
    const rate = { checkedAt: iso("14:01"), priceFactor: 0.07 };
    expect(qoderCreditRate({ ...options, creditRate: rate }, time("14:02"))).toMatchObject({
      price: 0.07,
      source: "provider",
    });
    expect(
      qoderCreditRate({ ...options, creditRate: { ...rate, isFree: true } }, time("14:02"))?.price,
    ).toBe(0);
    expect(qoderCreditRate({ ...options, creditRate: rate }, time("16:00"))).toMatchObject({
      price: 0.04,
      source: "schedule",
    });
  });
  it("understands crossing midnight in the provider’s zone and doesn't invent a multiplier after a transition", () => {
    const promotion = {
      active: true,
      windowStart: "22:00",
      windowEnd: "08:00",
      timezone: "Asia/Singapore",
    };
    const rate = { checkedAt: iso("23:59"), priceFactor: 0.1, promotion };
    expect(
      qoderCreditRate({ name: "Auto", slug: "auto", creditRate: rate }, time("23:59")),
    ).toMatchObject({ source: "provider", price: 0.1, offPeak: true });
    expect(
      qoderCreditRate({ name: "Auto", slug: "auto", creditRate: rate }, time("23:59") + 60000)
        ?.price,
    ).toBeUndefined();
  });
  it("shows the same local hours for the live Singapore and the published UTC schedule", () => {
    for (const hm of ["09:00", "14:00", "22:00"]) {
      const now = time(hm);
      const hourly = {
        start: "22:00",
        end: "08:00",
        offPeak: hm !== "09:00",
        zone: "Asia/Singapore",
      };
      const published = { ...hourly, start: "14:00", end: "00:00", zone: "UTC" };
      expect(qoderLocalHours(hourly, now, "en-GB")).toEqual(
        qoderLocalHours(published, now, "en-GB"),
      );
    }
  });
  it("does not turn missing data into free use, even with incomplete or malformed promotions", () => {
    const rate = {
      checkedAt: iso("11:59"),
      promotion: {
        active: true,
        windowStart: "12:30",
        windowEnd: "23:00",
        timezone: "Invalid/Zone",
      },
    };
    expect(
      qoderCreditRate({ name: "Auto", slug: "auto", creditRate: rate }, time("12:00")),
    ).toBeNull();
  });
});

it("keeps upcoming hours before a promotion, without advertising an inactive discount inside the window", () => {
  const promotion = { active: false, windowStart: "14:00", windowEnd: "00:00", timezone: "UTC" };
  const model = (hm: string) => ({
    slug: "Auto",
    name: "Auto",
    creditRate: { checkedAt: iso(hm), priceFactor: 1, promotion },
  });
  expect(qoderCreditRate(model("13:58"), time("13:59"))).toMatchObject({
    source: "provider",
    price: 1,
    offPeak: false,
    hours: { start: "14:00" },
  });
  expect(qoderCreditRate(model("14:15"), time("14:16"))).toMatchObject({
    source: "provider",
    price: 1,
    offPeak: null,
    hours: null,
  });
  expect(qoderCreditRate(model("13:58"), time("14:01"))?.price).toBeUndefined();
});
