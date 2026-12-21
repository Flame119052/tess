import { describe, expect, it } from "vite-plus/test";

import {
  applyManualSubscriptionFees,
  BUILT_IN_USAGE_SUBSCRIPTION_PLANS,
  calendarMonthDays,
  isNexusModel,
  NEXUS_PRO_SUGGESTED_MONTHLY_FEE_USD,
  parseManualMonthlyFee,
  summarizeUsageSubscriptions,
  totalMonthlySubscriptionFees,
  type UsageSubscriptionRow,
} from "./usageSubscription.ts";

const NEXUS_AUTO = "nexus-fireworks/auto";

const row = (overrides: Partial<UsageSubscriptionRow>): UsageSubscriptionRow => ({
  provider: "opencode",
  model: NEXUS_AUTO,
  day: "2026-12-10",
  costUsd: 0,
  totalTokens: 1_000,
  records: 10,
  unpricedRecords: 10,
  unpricedTokens: 1_000,
  ...overrides,
});

const nexusRow = (overrides: Partial<UsageSubscriptionRow> = {}) => row(overrides);
const minimaxRow = (overrides: Partial<UsageSubscriptionRow> = {}) =>
  row({
    provider: "pi",
    model: "MiniMax-M2.5",
    driverKind: "minimaxCode",
    costUsd: 12,
    totalTokens: 2_000,
    records: 20,
    unpricedRecords: 0,
    unpricedTokens: 0,
    ...overrides,
  });

describe("usage subscription accounting", () => {
  it("matches every attested Nexus model by its exact namespace only", () => {
    expect(isNexusModel("opencode", NEXUS_AUTO)).toBe(true);
    expect(isNexusModel("opencode", ` ${NEXUS_AUTO} `)).toBe(true);
    expect(isNexusModel("opencode", "nexus-fireworks/accounts/fireworks/models/glm-5")).toBe(true);
    expect(isNexusModel("opencode", "nexus-fireworks/deepseek-v3")).toBe(true);
    expect(isNexusModel("opencode", "auto")).toBe(false);
    expect(isNexusModel("opencode", "nexus-fireworks")).toBe(false);
    expect(isNexusModel("opencode", "nexus-fireworks/")).toBe(false);
    expect(isNexusModel("opencode", "Nexus-Fireworks/Auto")).toBe(false);
    expect(isNexusModel("opencode", "other/nexus-fireworks/auto")).toBe(false);
    expect(isNexusModel("pi", NEXUS_AUTO)).toBe(false);
  });

  it("owns all Nexus models under Nexus Pro and never claims foreign spoofs", () => {
    const plans = applyManualSubscriptionFees(BUILT_IN_USAGE_SUBSCRIPTION_PLANS, {
      "nexus-pro": 8,
    });
    const summaries = summarizeUsageSubscriptions(
      [
        nexusRow({ model: NEXUS_AUTO, totalTokens: 1_000, records: 10 }),
        nexusRow({
          model: "nexus-fireworks/accounts/fireworks/models/glm-5",
          totalTokens: 2_000,
          records: 20,
          unpricedRecords: 20,
          unpricedTokens: 2_000,
        }),
        nexusRow({
          model: "nexus-fireworks/deepseek-v3",
          totalTokens: 500,
          records: 5,
          unpricedRecords: 5,
          unpricedTokens: 500,
        }),
        // Foreign, empty or bare-name rows must never be claimed as Nexus usage.
        nexusRow({ model: "nexus-fireworks/", totalTokens: 9000, records: 90 }),
        nexusRow({ provider: "pi", model: NEXUS_AUTO, totalTokens: 9_000, records: 90 }),
        nexusRow({ model: "auto", totalTokens: 9_000, records: 90 }),
        nexusRow({ model: "other/auto", totalTokens: 9_000, records: 90 }),
        nexusRow({ model: "nexus-fireworks", totalTokens: 9_000, records: 90 }),
      ],
      plans,
      "2026-12",
    );
    const nexus = summaries.find((summary) => summary.planId === "nexus-pro")!;
    expect(nexus).toMatchObject({
      monthlyFeeUsd: 8,
      feeSource: "manual",
      suggestedMonthlyFeeUsd: 8,
      totalTokens: 3_500,
      records: 35,
      coverage: "unknown",
      // Unpriced Nexus usage is unknown value, never claimed as included $0.
      includedValueUsd: null,
    });
    expect(nexus.models.map((model) => model.model).sort()).toEqual([
      "nexus-fireworks/accounts/fireworks/models/glm-5",
      "nexus-fireworks/auto",
      "nexus-fireworks/deepseek-v3",
    ]);
    // The spoof rows belong to no plan: only the manual Nexus fee is counted.
    expect(totalMonthlySubscriptionFees(summaries)).toBe(8);
  });

  it("keeps mixed-provider rows with their own plans only", () => {
    const plans = applyManualSubscriptionFees(BUILT_IN_USAGE_SUBSCRIPTION_PLANS, {
      "nexus-pro": 8,
      "minimax-code": 20,
    });
    const summaries = summarizeUsageSubscriptions(
      [
        nexusRow({
          model: "nexus-fireworks/glm-5",
          costUsd: 3,
          unpricedRecords: 0,
          unpricedTokens: 0,
        }),
        minimaxRow(),
        row({
          provider: "opencode",
          model: "claude-sonnet-4-5",
          costUsd: 50,
          totalTokens: 5_000,
          records: 50,
          unpricedRecords: 0,
          unpricedTokens: 0,
        }),
      ],
      plans,
      "2026-12",
    );
    const nexus = summaries.find((summary) => summary.planId === "nexus-pro")!;
    expect(nexus.models.map((model) => model.model)).toEqual(["nexus-fireworks/glm-5"]);
    expect(nexus).toMatchObject({ includedValueUsd: 3, records: 10 });
    const minimax = summaries.find((summary) => summary.planId === "minimax-code")!;
    expect(minimax.models.map((model) => model.model)).toEqual(["MiniMax-M2.5"]);
    expect(totalMonthlySubscriptionFees(summaries)).toBe(28);
  });

  it("does not assume a Nexus subscription fee from matching usage alone", () => {
    expect(NEXUS_PRO_SUGGESTED_MONTHLY_FEE_USD).toBe(8);
    const summaries = summarizeUsageSubscriptions(
      [nexusRow()],
      BUILT_IN_USAGE_SUBSCRIPTION_PLANS,
      "2026-12",
    );
    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toMatchObject({
      planId: "nexus-pro",
      monthlyFeeUsd: null,
      feeSource: "none",
      suggestedMonthlyFeeUsd: 8,
      coverage: "unknown",
      // Unpriced is unknown value, never shown as a known $0.
      includedValueUsd: null,
      differenceUsd: null,
      coversFee: null,
    });
    expect(totalMonthlySubscriptionFees(summaries)).toBe(0);
  });

  it("leaves fee-less plans with no usage out, but keeps manually funded plans", () => {
    const plans = applyManualSubscriptionFees(BUILT_IN_USAGE_SUBSCRIPTION_PLANS, {
      "nexus-pro": 8,
    });
    const summaries = summarizeUsageSubscriptions([], plans, "2026-12");
    expect(summaries.map((summary) => summary.planId)).toEqual(["nexus-pro"]);
    expect(summaries[0]).toMatchObject({
      monthlyFeeUsd: 8,
      feeSource: "manual",
      coverage: "none",
      includedValueUsd: 0,
      differenceUsd: -8,
      coversFee: false,
    });
  });

  it("reports partial coverage as a lower bound, not the full value", () => {
    const plans = applyManualSubscriptionFees(BUILT_IN_USAGE_SUBSCRIPTION_PLANS, {
      "nexus-pro": 8,
      "minimax-code": 20,
    });
    const summaries = summarizeUsageSubscriptions(
      [nexusRow({ costUsd: 3, unpricedRecords: 4, unpricedTokens: 400 }), minimaxRow()],
      plans,
      "2026-12",
    );
    const nexus = summaries.find((summary) => summary.planId === "nexus-pro")!;
    expect(nexus).toMatchObject({
      coverage: "partial",
      includedValueUsd: 3,
      knownCostUsd: 3,
      differenceUsd: -5,
      coversFee: null,
      pricedTokens: 600,
      unpricedTokens: 400,
    });
    const minimax = summaries.find((summary) => summary.planId === "minimax-code")!;
    expect(minimax).toMatchObject({
      coverage: "known",
      includedValueUsd: 12,
      differenceUsd: -8,
      coversFee: false,
    });
    // Each fee is counted once, however many models or days a plan owns.
    expect(totalMonthlySubscriptionFees(summaries)).toBe(28);
  });

  it("uses a price override value for a Nexus model like any other model", () => {
    const plans = applyManualSubscriptionFees(BUILT_IN_USAGE_SUBSCRIPTION_PLANS, {
      "nexus-pro": 8,
    });
    const summaries = summarizeUsageSubscriptions(
      [nexusRow({ costUsd: 9.5, unpricedRecords: 0, unpricedTokens: 0 })],
      plans,
      "2026-12",
    );
    expect(summaries[0]).toMatchObject({
      coverage: "known",
      includedValueUsd: 9.5,
      differenceUsd: 1.5,
      coversFee: true,
    });
  });

  it("never counts one row for two plans", () => {
    const plans = applyManualSubscriptionFees(
      [
        ...BUILT_IN_USAGE_SUBSCRIPTION_PLANS,
        {
          id: "opencode-all",
          label: "All OpenCode",
          monthlyFeeUsd: 5,
          feeSource: "manual" as const,
          provider: "opencode" as const,
        },
      ],
      { "nexus-pro": 8 },
    );
    const summaries = summarizeUsageSubscriptions(
      [nexusRow({ costUsd: 4, unpricedRecords: 0, unpricedTokens: 0 })],
      plans,
      "2026-12",
    );
    const owning = summaries.filter((summary) => summary.models.length > 0);
    expect(owning.map((summary) => summary.planId)).toEqual(["nexus-pro"]);
    expect(summaries.find((summary) => summary.planId === "opencode-all")).toMatchObject({
      coverage: "none",
      includedValueUsd: 0,
    });
  });

  it("restricts rows to the selected calendar month", () => {
    const plans = applyManualSubscriptionFees(BUILT_IN_USAGE_SUBSCRIPTION_PLANS, {
      "minimax-code": 10,
    });
    const summaries = summarizeUsageSubscriptions(
      [
        minimaxRow({ day: "2026-11-30", costUsd: 100 }),
        minimaxRow({ day: "2026-12-01", costUsd: 7 }),
        minimaxRow({ day: "2026-12-31", costUsd: 3 }),
        minimaxRow({ day: "2027-01-01", costUsd: 100 }),
      ],
      plans,
      "2026-12",
    );
    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toMatchObject({ includedValueUsd: 10, records: 40 });
    expect(calendarMonthDays("2026-12")).toEqual({
      sinceDay: "2026-12-01",
      untilDay: "2026-12-31",
    });
    expect(calendarMonthDays("2028-02")).toEqual({
      sinceDay: "2028-02-01",
      untilDay: "2028-02-29",
    });
    expect(() => calendarMonthDays("2026-13")).toThrow(RangeError);
    expect(() => summarizeUsageSubscriptions([], plans, "2026-13")).toThrow(RangeError);
  });

  it("requires manual MiniMax fees and rejects invalid fees", () => {
    const withoutFee = summarizeUsageSubscriptions(
      [minimaxRow()],
      BUILT_IN_USAGE_SUBSCRIPTION_PLANS,
      "2026-12",
    );
    expect(withoutFee[0]).toMatchObject({ planId: "minimax-code", monthlyFeeUsd: null });

    const plans = applyManualSubscriptionFees(BUILT_IN_USAGE_SUBSCRIPTION_PLANS, {
      "minimax-code": 15,
    });
    expect(summarizeUsageSubscriptions([minimaxRow()], plans, "2026-12")[0]).toMatchObject({
      monthlyFeeUsd: 15,
      feeSource: "manual",
      suggestedMonthlyFeeUsd: null,
    });
    expect(() =>
      applyManualSubscriptionFees(BUILT_IN_USAGE_SUBSCRIPTION_PLANS, { "minimax-code": -1 }),
    ).toThrow(RangeError);
  });

  it("clears a manual fee back to no assumed billing", () => {
    const plans = applyManualSubscriptionFees(
      applyManualSubscriptionFees(BUILT_IN_USAGE_SUBSCRIPTION_PLANS, { "nexus-pro": 8 }),
      { "nexus-pro": null },
    );
    const summaries = summarizeUsageSubscriptions([nexusRow()], plans, "2026-12");
    expect(summaries[0]).toMatchObject({ monthlyFeeUsd: null, feeSource: "none" });
  });

  it("parses manual fee input", () => {
    expect(parseManualMonthlyFee("")).toEqual({ fee: null });
    expect(parseManualMonthlyFee(" $8 ")).toEqual({ fee: 8 });
    expect(parseManualMonthlyFee("1,234.50")).toEqual({ fee: 1234.5 });
    expect(parseManualMonthlyFee("-3")).toBeNull();
    expect(parseManualMonthlyFee("abc")).toBeNull();
  });
});
