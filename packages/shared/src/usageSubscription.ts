import type { UsageProviderKind } from "@t3tools/contracts";

/**
 * Subscription accounting for usage that a plan fee covers instead of per-token
 * billing. A plan only applies when the user configures one: matching a model
 * never assumes the user has a subscription or what it costs.
 */

/**
 * Exact model-ID namespace for attested Nexus rows (`nexus-fireworks/<id>`,
 * nested ids included). Their underlying models are not guaranteed.
 */
const NEXUS_MODEL_PREFIX = "nexus-fireworks/" as const;

/** Minimax Code driver kind; its usage rows carry this as their driver kind. */
const MINIMAX_CODE_DRIVER_KIND = "minimaxCode" as const;

/** Published Nexus Pro price (USD/month). A suggestion only; applying it is manual. */
export const NEXUS_PRO_SUGGESTED_MONTHLY_FEE_USD = 8 as const;

export type UsageSubscriptionFeeSource = "manual" | "suggested" | "none";

/**
 * One user-configured plan. `monthlyFeeUsd` null means no fee is assumed.
 * A row matches when every set selector matches; the first matching plan in
 * the list owns the row, so a row can never be counted for two plans.
 */
export interface UsageSubscriptionPlan {
  readonly id: string;
  readonly label: string;
  readonly monthlyFeeUsd: number | null;
  readonly feeSource: UsageSubscriptionFeeSource;
  /** Published price shown as a suggestion; never applied without a manual fee. */
  readonly suggestedMonthlyFeeUsd?: number;
  readonly driverKind?: string;
  readonly provider?: UsageProviderKind;
  /** Exact model ID, matched after trimming; never a bare-name or family alias. */
  readonly model?: string;
  /** Exact model-ID prefix, matched after trimming the row model (e.g. `nexus-fireworks/`). */
  readonly modelPrefix?: string;
}

/** A merged (already deduplicated) usage row: one provider/model, optionally one day. */
export interface UsageSubscriptionRow {
  readonly provider: UsageProviderKind;
  readonly model: string;
  /** Driver kind for the row's provider instance, when known. */
  readonly driverKind?: string;
  /** `YYYY-MM-DD`; rows without a day are taken as inside the selected month. */
  readonly day?: string;
  readonly costUsd: number;
  readonly totalTokens: number;
  readonly records: number;
  readonly unpricedRecords: number;
  readonly unpricedTokens: number;
}

export type UsageCostCoverage = "known" | "partial" | "unknown" | "none";

export interface UsageSubscriptionModelTotal {
  readonly provider: UsageProviderKind;
  readonly model: string;
  readonly driverKind: string | null;
  readonly costUsd: number;
  readonly totalTokens: number;
  readonly pricedTokens: number;
  readonly unpricedTokens: number;
  readonly records: number;
  readonly unpricedRecords: number;
  readonly coverage: UsageCostCoverage;
}

export interface UsageSubscriptionSummary {
  readonly planId: string;
  readonly label: string;
  /** Calendar month, `YYYY-MM`. */
  readonly month: string;
  readonly monthlyFeeUsd: number | null;
  readonly feeSource: UsageSubscriptionFeeSource;
  readonly suggestedMonthlyFeeUsd: number | null;
  /**
   * Pay-per-token value of the included usage. Null when unknown (every
   * record unpriced); when partial it is the known part only, a lower bound.
   */
  readonly includedValueUsd: number | null;
  /** Known cost even when the full value is unknown; equals includedValueUsd when not null. */
  readonly knownCostUsd: number;
  readonly coverage: UsageCostCoverage;
  readonly totalTokens: number;
  readonly pricedTokens: number;
  readonly unpricedTokens: number;
  readonly records: number;
  readonly unpricedRecords: number;
  /** Included value minus the monthly fee; null when either side is unknown. */
  readonly differenceUsd: number | null;
  /**
   * True when the known value already reaches the fee. Null when not known:
   * partial or unknown coverage can hide value above the fee.
   */
  readonly coversFee: boolean | null;
  readonly models: readonly UsageSubscriptionModelTotal[];
}

const MONTH_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/;

function assertUsageMonth(month: string): string {
  if (!MONTH_PATTERN.test(month)) {
    throw new RangeError(`Invalid calendar month "${month}"; expected YYYY-MM.`);
  }
  return month;
}

/** First and last day (`YYYY-MM-DD`) of a calendar month, leap-aware. */
export function calendarMonthDays(month: string): {
  readonly sinceDay: string;
  readonly untilDay: string;
} {
  assertUsageMonth(month);
  const year = Number(month.slice(0, 4));
  const monthNumber = Number(month.slice(5, 7));
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const lastDay = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][monthNumber - 1];
  return {
    sinceDay: `${month}-01`,
    untilDay: `${month}-${String(lastDay).padStart(2, "0")}`,
  };
}

/** True only for OpenCode rows in the exact `nexus-fireworks/` namespace (any nested id). */
export function isNexusModel(provider: UsageProviderKind, model: string): boolean {
  const trimmed = model.trim();
  return (
    provider === "opencode" &&
    trimmed.length > NEXUS_MODEL_PREFIX.length &&
    trimmed.startsWith(NEXUS_MODEL_PREFIX)
  );
}

function planMatchesRow(plan: UsageSubscriptionPlan, row: UsageSubscriptionRow): boolean {
  if (plan.model !== undefined && row.model.trim() !== plan.model.trim()) return false;
  if (plan.modelPrefix !== undefined) {
    const prefix = plan.modelPrefix.trim();
    const model = row.model.trim();
    if (!prefix || !model.startsWith(prefix) || !model.slice(prefix.length).trim()) return false;
  }
  if (plan.provider !== undefined && row.provider !== plan.provider) return false;
  if (plan.driverKind !== undefined && row.driverKind !== plan.driverKind) return false;
  return (
    plan.model !== undefined ||
    plan.modelPrefix !== undefined ||
    plan.provider !== undefined ||
    plan.driverKind !== undefined
  );
}

// Usage alone never activates a plan. The suggested fee needs explicit confirmation.
export const BUILT_IN_USAGE_SUBSCRIPTION_PLANS: readonly UsageSubscriptionPlan[] = [
  {
    id: "nexus-pro",
    label: "Nexus Pro",
    monthlyFeeUsd: null,
    feeSource: "none",
    suggestedMonthlyFeeUsd: NEXUS_PRO_SUGGESTED_MONTHLY_FEE_USD,
    provider: "opencode",
    modelPrefix: NEXUS_MODEL_PREFIX,
  },
  {
    id: "minimax-code",
    label: "MiniMax Code",
    monthlyFeeUsd: null,
    feeSource: "none",
    driverKind: MINIMAX_CODE_DRIVER_KIND,
  },
];

/**
 * Applies manual fees (keyed by plan id) over the built-in candidates.
 * A manual fee of null clears the fee; plans the user adds keep their
 * selectors. Unknown plan ids are ignored.
 */
export function applyManualSubscriptionFees(
  plans: readonly UsageSubscriptionPlan[],
  manualFees: Readonly<Record<string, number | null | undefined>>,
): readonly UsageSubscriptionPlan[] {
  return plans.map((plan) => {
    if (!Object.hasOwn(manualFees, plan.id)) return plan;
    const fee = manualFees[plan.id];
    if (fee === undefined) return plan;
    if (fee === null) {
      return {
        ...plan,
        monthlyFeeUsd: null,
        feeSource: "none" as const,
      };
    }
    assertFee(fee, plan.id);
    return { ...plan, monthlyFeeUsd: fee, feeSource: "manual" as const };
  });
}

function assertFee(fee: number, planId: string): void {
  if (!Number.isFinite(fee) || fee < 0) {
    throw new RangeError(`Invalid monthly fee for plan "${planId}": ${fee}.`);
  }
}

function coverageOf(records: number, unpricedRecords: number): UsageCostCoverage {
  if (records <= 0) return "none";
  if (unpricedRecords <= 0) return "known";
  if (unpricedRecords >= records) return "unknown";
  return "partial";
}

interface MutableModelTotal {
  provider: UsageProviderKind;
  model: string;
  driverKind: string | null;
  costUsd: number;
  totalTokens: number;
  records: number;
  unpricedRecords: number;
  unpricedTokens: number;
}

// The first matching plan owns each row, even if selectors overlap.
export function summarizeUsageSubscriptions(
  rows: readonly UsageSubscriptionRow[],
  plans: readonly UsageSubscriptionPlan[],
  month: string,
): readonly UsageSubscriptionSummary[] {
  assertUsageMonth(month);
  for (const plan of plans) {
    if (plan.monthlyFeeUsd !== null) assertFee(plan.monthlyFeeUsd, plan.id);
  }

  const owned = new Map<string, Map<string, MutableModelTotal>>();
  for (const plan of plans) owned.set(plan.id, new Map());
  for (const row of rows) {
    if (row.day !== undefined && !row.day.startsWith(`${month}-`)) continue;
    const plan = plans.find((candidate) => planMatchesRow(candidate, row));
    if (plan === undefined) continue;
    const byModel = owned.get(plan.id)!;
    const key = `${row.provider} ${row.model}`;
    const total = byModel.get(key) ?? {
      provider: row.provider,
      model: row.model,
      driverKind: row.driverKind ?? null,
      costUsd: 0,
      totalTokens: 0,
      records: 0,
      unpricedRecords: 0,
      unpricedTokens: 0,
    };
    total.costUsd += row.costUsd;
    total.totalTokens += row.totalTokens;
    total.records += row.records;
    total.unpricedRecords += row.unpricedRecords;
    total.unpricedTokens += row.unpricedTokens;
    if (total.driverKind === null && row.driverKind !== undefined) {
      total.driverKind = row.driverKind;
    }
    byModel.set(key, total);
  }

  const summaries: UsageSubscriptionSummary[] = [];
  for (const plan of plans) {
    const models: UsageSubscriptionModelTotal[] = [...owned.get(plan.id)!.values()]
      .map((total) => ({
        provider: total.provider,
        model: total.model,
        driverKind: total.driverKind,
        costUsd: total.costUsd,
        totalTokens: total.totalTokens,
        pricedTokens: Math.max(0, total.totalTokens - total.unpricedTokens),
        unpricedTokens: total.unpricedTokens,
        records: total.records,
        unpricedRecords: total.unpricedRecords,
        coverage: coverageOf(total.records, total.unpricedRecords),
      }))
      .sort((left, right) => right.totalTokens - left.totalTokens || right.costUsd - left.costUsd);
    const records = models.reduce((sum, model) => sum + model.records, 0);
    const unpricedRecords = models.reduce((sum, model) => sum + model.unpricedRecords, 0);
    if (plan.monthlyFeeUsd === null && records === 0) continue;
    const knownCostUsd = models.reduce((sum, model) => sum + model.costUsd, 0);
    const coverage = coverageOf(records, unpricedRecords);
    const includedValueUsd = coverage === "unknown" ? null : knownCostUsd;
    const fee = plan.monthlyFeeUsd;
    summaries.push({
      planId: plan.id,
      label: plan.label,
      month,
      monthlyFeeUsd: fee,
      feeSource: plan.feeSource,
      suggestedMonthlyFeeUsd: plan.suggestedMonthlyFeeUsd ?? null,
      includedValueUsd,
      knownCostUsd,
      coverage,
      totalTokens: models.reduce((sum, model) => sum + model.totalTokens, 0),
      pricedTokens: models.reduce((sum, model) => sum + model.pricedTokens, 0),
      unpricedTokens: models.reduce((sum, model) => sum + model.unpricedTokens, 0),
      records,
      unpricedRecords,
      differenceUsd: includedValueUsd === null || fee === null ? null : includedValueUsd - fee,
      coversFee:
        fee === null || includedValueUsd === null
          ? null
          : includedValueUsd >= fee
            ? true
            : coverage === "partial"
              ? null
              : false,
      models,
    });
  }
  return summaries;
}

/** Total configured monthly fees, each plan once. Plans with no fee add nothing. */
export function totalMonthlySubscriptionFees(
  summaries: readonly Pick<UsageSubscriptionSummary, "monthlyFeeUsd">[],
): number {
  return summaries.reduce((sum, summary) => sum + (summary.monthlyFeeUsd ?? 0), 0);
}

/** Parses a manual fee input; empty clears the fee, invalid input is null. */
export function parseManualMonthlyFee(input: string): { readonly fee: number | null } | null {
  const trimmed = input.trim().replace(/^\$/, "");
  if (trimmed === "") return { fee: null };
  const fee = Number(trimmed.replace(/,/g, ""));
  return Number.isFinite(fee) && fee >= 0 ? { fee } : null;
}
