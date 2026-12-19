import type { ProviderCreditRate } from "@t3tools/contracts";
import { describe, it, expect } from "vite-plus/test";
import { qoderCreditRate, qoderLocalHours } from "./qoderCreditRate.ts";
const options = { name: "Qwen3.8-Flash", slug: "unknown" };
const iso = (hm: string) => `2026-12-17T${hm}:00Z`;
const time = (hm: string) => Date.parse(iso(hm));
const promotion = (overrides: Partial<NonNullable<ProviderCreditRate["promotion"]>> = {}) => ({
  active: false,
  windowStart: "14:00",
  windowEnd: "00:00",
  timezone: "UTC",
  ...overrides,
});
const rate = (
  priceFactor: number | undefined,
  overrides: Partial<ProviderCreditRate> = {},
): ProviderCreditRate => ({
  checkedAt: iso("12:00"),
  ...(priceFactor === undefined ? {} : { priceFactor }),
  ...overrides,
});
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
  const inactive = promotion();
  const model = (hm: string) => ({
    slug: "Auto",
    name: "Auto",
    creditRate: { checkedAt: iso(hm), priceFactor: 1, promotion: inactive },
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

describe("Qoder provider-reported model shapes", () => {
  const cases: ReadonlyArray<
    readonly [
      string,
      string,
      ProviderCreditRate,
      string,
      number | undefined,
      { readonly offPeak: boolean | null; readonly hours: null | object },
    ]
  > = [
    ["Auto with a zero multiplier", "Auto", rate(0), "12:00", 0, { offPeak: null, hours: null }],
    [
      "Auto marked free",
      "Auto",
      rate(undefined, { isFree: true }),
      "12:00",
      0,
      { offPeak: null, hours: null },
    ],
    [
      "Ultimate free from a 2x original",
      "Ultimate",
      rate(undefined, { isFree: true, originalPriceFactor: 2 }),
      "12:00",
      0,
      { offPeak: null, hours: null },
    ],
    [
      "Ultimate zero from a 2x original",
      "Ultimate",
      rate(0, { originalPriceFactor: 2 }),
      "12:00",
      0,
      { offPeak: null, hours: null },
    ],
    [
      "Step-5 discounted to 0.18 from 0.3",
      "Step-5",
      rate(0.18, { originalPriceFactor: 0.3 }),
      "12:00",
      0.18,
      { offPeak: null, hours: null },
    ],
    ["one-times model", "1x", rate(1), "12:00", 1, { offPeak: null, hours: null }],
    ["four-times model", "4x", rate(4), "12:00", 4, { offPeak: null, hours: null }],
    ["eight-times model", "8x", rate(8), "12:00", 8, { offPeak: null, hours: null }],
    ["0.1x model", "0.1x", rate(0.1), "12:00", 0.1, { offPeak: null, hours: null }],
    ["0.2x model", "0.2x", rate(0.2), "12:00", 0.2, { offPeak: null, hours: null }],
    ["0.3x model", "0.3x", rate(0.3), "12:00", 0.3, { offPeak: null, hours: null }],
    ["0.4x model", "0.4x", rate(0.4), "12:00", 0.4, { offPeak: null, hours: null }],
    ["0.5x model", "0.5x", rate(0.5), "12:00", 0.5, { offPeak: null, hours: null }],
    ["0.6x model", "0.6x", rate(0.6), "12:00", 0.6, { offPeak: null, hours: null }],
    ["0.8x model", "0.8x", rate(0.8), "12:00", 0.8, { offPeak: null, hours: null }],
    [
      "Qwen3.8-Max before its inactive off-peak window",
      "Qwen3.8-Max",
      rate(0.5, {
        checkedAt: iso("13:58"),
        originalPriceFactor: 1,
        promotion: promotion({ discountFactor: 0.4, beforePromotionPriceFactor: 0.5 }),
      }),
      "13:59",
      0.5,
      { offPeak: false, hours: {} },
    ],
    [
      "Qwen3.8-Max during its active off-peak window",
      "Qwen3.8-Max",
      rate(0.2, {
        checkedAt: iso("14:00"),
        originalPriceFactor: 1,
        promotion: promotion({
          active: true,
          discountFactor: 0.4,
          beforePromotionPriceFactor: 0.5,
        }),
      }),
      "14:01",
      0.2,
      { offPeak: true, hours: {} },
    ],
    [
      "Qwen3.8-Flash during its active off-peak window",
      "Qwen3.8-Flash",
      rate(0.04, {
        checkedAt: iso("14:00"),
        promotion: promotion({
          active: true,
          discountFactor: 0.4,
          beforePromotionPriceFactor: 0.1,
        }),
      }),
      "14:01",
      0.04,
      { offPeak: true, hours: {} },
    ],
    [
      "inactive promotion inside its window",
      "Auto",
      rate(1, { checkedAt: iso("14:15"), promotion: promotion() }),
      "14:16",
      1,
      { offPeak: null, hours: null },
    ],
  ];

  it.each(cases)("reports %s", (_label, name, creditRate, hm, expectedPrice, expectedWindow) => {
    const checkedAt = Date.parse(creditRate.checkedAt);
    const now = time(hm);
    const result = qoderCreditRate({ name, slug: name, creditRate }, now);
    expect(result?.source).toBe("provider");
    expect(result?.price).toBe(expectedPrice);
    expect(result?.offPeak).toBe(expectedWindow.offPeak);
    if (expectedWindow.hours === null) expect(result?.hours).toBeNull();
    else expect(result?.hours).not.toBeNull();
    expect(now - checkedAt).toBeLessThan(15 * 60_000);
  });

  it("does not double-discount an already-discounted active promotion priceFactor", () => {
    const flash = qoderCreditRate(
      {
        slug: "qfmodel",
        name: "Qwen3.8-Flash",
        creditRate: rate(0.04, {
          checkedAt: iso("14:00"),
          promotion: promotion({
            active: true,
            discountFactor: 0.4,
            beforePromotionPriceFactor: 0.1,
          }),
        }),
      },
      time("14:01"),
    );
    expect(flash?.price).toBe(0.04);
    expect(String(flash?.price)).toBe("0.04");
    const max = qoderCreditRate(
      {
        slug: "qmodel_38max",
        name: "Qwen3.8-Max",
        creditRate: rate(0.2, {
          checkedAt: iso("14:00"),
          promotion: promotion({
            active: true,
            discountFactor: 0.4,
            beforePromotionPriceFactor: 0.5,
          }),
        }),
      },
      time("14:01"),
    );
    expect(max?.price).toBe(0.2);
    expect(String(max?.price)).toBe("0.2");
  });
});

describe("Qoder SDK slugs and published schedules", () => {
  it.each([
    ["qmodel_38max", "Qwen3.8-Max", 0.5, 0.2],
    ["qmodel_38max", "qmodel_38max", 0.5, 0.2],
    ["unknown-slug", "Qwen3.8 Max", 0.5, 0.2],
    ["qfmodel", "Qwen3.8-Flash", 0.1, 0.04],
    ["qfmodel", "qfmodel", 0.1, 0.04],
    ["unknown-slug", "Qwen3.8 Flash", 0.1, 0.04],
  ] as const)(
    "uses the published schedule for slug %s with name %s",
    (slug, name, regular, offPeak) => {
      expect(qoderCreditRate({ slug, name }, time("13:59"))).toMatchObject({
        source: "schedule",
        price: regular,
        offPeak: false,
        hours: { start: "14:00", end: "00:00", zone: "UTC" },
      });
      expect(qoderCreditRate({ slug, name }, time("14:00"))).toMatchObject({
        source: "schedule",
        price: offPeak,
        offPeak: true,
      });
    },
  );

  it("prefers fresh provider-reported rates for SDK slugs over the published schedule", () => {
    const max = qoderCreditRate(
      {
        slug: "qmodel_38max",
        name: "Qwen3.8-Max",
        creditRate: rate(0.2, {
          checkedAt: iso("14:00"),
          promotion: promotion({
            active: true,
            discountFactor: 0.4,
            beforePromotionPriceFactor: 0.5,
          }),
        }),
      },
      time("14:01"),
    );
    expect(max).toMatchObject({ source: "provider", price: 0.2, offPeak: true });
    const flash = qoderCreditRate(
      {
        slug: "qfmodel",
        name: "Qwen3.8-Flash",
        creditRate: rate(0.07),
      },
      time("12:01"),
    );
    expect(flash).toMatchObject({ source: "provider", price: 0.07 });
  });
});

describe("Qoder stale, conflict, and missing rates", () => {
  it("offers a refresh state for a stale provider rate", () => {
    const max = qoderCreditRate(
      {
        slug: "qmodel_38max",
        name: "Qwen3.8-Max",
        creditRate: rate(0.5, {
          checkedAt: iso("14:00"),
          promotion: promotion({
            active: true,
            discountFactor: 0.4,
            beforePromotionPriceFactor: 0.5,
          }),
        }),
      },
      time("14:16"),
    );
    expect(max).toMatchObject({ source: "stale", offPeak: true });
    expect(max?.price).toBeUndefined();
    expect(max?.hours).not.toBeNull();

    const auto = qoderCreditRate(
      { slug: "Auto", name: "Auto", creditRate: { checkedAt: iso("12:00"), priceFactor: 1 } },
      time("12:16"),
    );
    expect(auto).toEqual({ source: "stale", hours: null, offPeak: null });
  });

  it("does not carry a promotion across a window transition or trust future timestamps", () => {
    const active = promotion({ active: true });
    expect(
      qoderCreditRate(
        {
          slug: "Auto",
          name: "Auto",
          creditRate: rate(1, { checkedAt: iso("13:58"), promotion: active }),
        },
        time("14:01"),
      )?.price,
    ).toBeUndefined();
    const future = qoderCreditRate(
      { slug: "Auto", name: "Auto", creditRate: rate(1, { checkedAt: iso("12:03") }) },
      time("12:00"),
    );
    expect(future).toEqual({ source: "stale", hours: null, offPeak: null });
  });

  it("does not invent rates for unprecise or unknown models", () => {
    for (const name of [
      "Qwen3.8-Flash-preview",
      "Qwen3.8-Max-preview",
      "Ultimate",
      "MiniMax-M4",
      "Qwen3.7-Max",
    ])
      expect(qoderCreditRate({ name, slug: name }, time("17:00"))).toBeNull();
  });
});
