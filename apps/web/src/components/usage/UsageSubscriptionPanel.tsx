import type { UsageProviderKind, UsageSummaryInput } from "@t3tools/contracts";
import { formatTokens, formatUsd } from "@t3tools/shared/usageFormat";
import type { MergedUsage } from "@t3tools/shared/usageMerge";
import {
  applyManualSubscriptionFees,
  BUILT_IN_USAGE_SUBSCRIPTION_PLANS,
  calendarMonthDays,
  NEXUS_AUTO_MODEL,
  parseManualMonthlyFee,
  summarizeUsageSubscriptions,
  type UsageSubscriptionSummary,
} from "@t3tools/shared/usageSubscription";
import { T, useGT, useLocale, Var } from "gt-react";
import { useState } from "react";

import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { PROVIDER_PRESENTATION } from "./usageProviders";
import {
  readUsageSubscriptionFees,
  saveUsageSubscriptionFees,
  type UsageSubscriptionFees,
} from "./usageSubscriptionPreferences";

const MONTH_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/;

function coverageLabel(summary: UsageSubscriptionSummary, gt: ReturnType<typeof useGT>) {
  switch (summary.coverage) {
    case "known":
      return gt`Known cost`;
    case "partial":
      return gt`Partial cost`;
    case "unknown":
      return gt`Unknown cost`;
    case "none":
      return gt`No usage`;
  }
}

/**
 * Subscription plans beside the pay-per-token estimate: the value a plan's
 * usage would have cost per token, against the monthly fee the user entered.
 * Fees are manual; matching usage never assumes a subscription.
 */
export function UsageSubscriptionPanel({
  merged,
  shownWindow,
  hiddenProviders,
}: {
  readonly merged: MergedUsage;
  readonly shownWindow: UsageSummaryInput;
  readonly hiddenProviders: ReadonlySet<UsageProviderKind>;
}) {
  const gt = useGT();
  const locale = useLocale();
  const [month, setMonth] = useState(() => shownWindow.untilDay.slice(0, 7));
  const [fees, setFees] = useState<UsageSubscriptionFees>(readUsageSubscriptionFees);
  const [drafts, setDrafts] = useState<Readonly<Record<string, string>>>({});
  const [invalidFees, setInvalidFees] = useState<ReadonlySet<string>>(new Set());

  const validMonth =
    MONTH_PATTERN.test(month) &&
    month >= shownWindow.sinceDay.slice(0, 7) &&
    month <= shownWindow.untilDay.slice(0, 7)
      ? month
      : shownWindow.untilDay.slice(0, 7);
  const monthDays = calendarMonthDays(validMonth);
  const coversFullMonth =
    shownWindow.sinceDay <= monthDays.sinceDay && shownWindow.untilDay >= monthDays.untilDay;

  const plans = applyManualSubscriptionFees(BUILT_IN_USAGE_SUBSCRIPTION_PLANS, fees);
  const rows = merged.modelDays
    .filter((row) => !hiddenProviders.has(row.provider))
    .map((row) => ({
      provider: row.provider,
      model: row.model,
      driverKind: String(PROVIDER_PRESENTATION[row.provider].driverKind),
      day: row.day,
      costUsd: row.costUsd,
      totalTokens: row.totalTokens,
      records: row.records,
      unpricedRecords: row.unpricedRecords,
      unpricedTokens: row.unpricedTokens,
    }));
  const summaries = summarizeUsageSubscriptions(rows, plans, validMonth);
  const summarizedIds = new Set(summaries.map((summary) => summary.planId));
  const candidates = BUILT_IN_USAGE_SUBSCRIPTION_PLANS.filter(
    (plan) => !summarizedIds.has(plan.id),
  );

  const commitFee = (planId: string, input: string) => {
    const parsed = parseManualMonthlyFee(input);
    if (parsed === null) {
      setInvalidFees((previous) => new Set(previous).add(planId));
      return;
    }
    const next = { ...fees };
    if (parsed.fee === null) delete next[planId];
    else next[planId] = parsed.fee;
    setFees(next);
    saveUsageSubscriptionFees(next);
    setDrafts((previous) => {
      const copy = { ...previous };
      delete copy[planId];
      return copy;
    });
    setInvalidFees((previous) => {
      const copy = new Set(previous);
      copy.delete(planId);
      return copy;
    });
  };

  const feeField = (
    planId: string,
    label: string,
    currentFee: number | null,
    suggestedFee: number | undefined,
    onUseSuggested: (() => void) | undefined,
  ) => {
    const draft = drafts[planId];
    const value = draft ?? (currentFee === null ? "" : String(currentFee));
    const invalid = invalidFees.has(planId);
    return (
      <div className="flex items-center gap-2">
        <Label htmlFor={`usage-subscription-fee-${planId}`} className="shrink-0">
          {gt`Monthly fee`}
        </Label>
        <Input
          id={`usage-subscription-fee-${planId}`}
          size="compact"
          inputMode="decimal"
          className="w-24"
          value={value}
          placeholder={suggestedFee === undefined ? undefined : `$${suggestedFee}`}
          aria-label={gt`${{ label }} monthly fee in USD`}
          aria-invalid={invalid || undefined}
          onChange={(event) =>
            setDrafts((previous) => ({ ...previous, [planId]: event.target.value }))
          }
          onBlur={(event) => commitFee(planId, event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") event.currentTarget.blur();
          }}
        />
        {onUseSuggested && suggestedFee !== undefined ? (
          <Button type="button" variant="outline" size="xs" onClick={onUseSuggested}>
            {gt`Use ${{ amount: formatUsd(suggestedFee, locale) }}`}
          </Button>
        ) : null}
        {invalid ? (
          <span role="alert" className="text-xs text-destructive">
            {gt`Enter a fee of 0 or more.`}
          </span>
        ) : null}
      </div>
    );
  };

  return (
    <section aria-label={gt`Subscription plans`} className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-medium text-foreground">
          <T>Subscription plans</T>
        </h2>
        <div className="flex items-center gap-2">
          <Label htmlFor="usage-subscription-month">
            <T>Month</T>
          </Label>
          <Input
            id="usage-subscription-month"
            type="month"
            size="compact"
            value={validMonth}
            min={shownWindow.sinceDay.slice(0, 7)}
            max={shownWindow.untilDay.slice(0, 7)}
            onChange={(event) => {
              if (MONTH_PATTERN.test(event.target.value)) setMonth(event.target.value);
            }}
          />
        </div>
      </div>
      <p className="text-xs text-muted-foreground">
        <T>Compare estimated API costs with your monthly fee. Fees stay in this browser.</T>
        {!coversFullMonth ? (
          <>
            {" "}
            <T>
              Only the loaded days in <Var>{validMonth}</Var> are included.
            </T>
          </>
        ) : null}
      </p>

      {summaries.map((summary) => (
        <div key={summary.planId} className="rounded-lg border border-border p-3">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <p className="text-sm font-medium text-foreground">{summary.label}</p>
            <p className="text-xs text-muted-foreground">{coverageLabel(summary, gt)}</p>
          </div>
          <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1 text-sm sm:grid-cols-4">
            <div>
              <dt className="text-xs text-muted-foreground">
                <T>Included value</T>
              </dt>
              <dd className="tabular-nums">
                {summary.includedValueUsd === null
                  ? gt`Unknown`
                  : formatUsd(summary.includedValueUsd, locale)}
              </dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">
                <T>Value minus fee</T>
              </dt>
              <dd className="tabular-nums">
                {summary.differenceUsd === null || summary.coverage === "partial"
                  ? gt`Unknown`
                  : formatUsd(summary.differenceUsd, locale)}
              </dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">
                <T>Priced tokens</T>
              </dt>
              <dd className="tabular-nums">{formatTokens(summary.pricedTokens, locale)}</dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">
                <T>Unpriced tokens</T>
              </dt>
              <dd className="tabular-nums">{formatTokens(summary.unpricedTokens, locale)}</dd>
            </div>
          </dl>
          <div className="mt-2">
            {feeField(
              summary.planId,
              summary.label,
              summary.monthlyFeeUsd,
              summary.suggestedMonthlyFeeUsd ?? undefined,
              summary.planId === "nexus-pro" && summary.monthlyFeeUsd === null
                ? () => commitFee("nexus-pro", String(summary.suggestedMonthlyFeeUsd ?? 8))
                : undefined,
            )}
          </div>
          {summary.planId === "nexus-pro" ? (
            <p className="mt-2 text-xs text-muted-foreground">
              <T>
                Set a custom price for <Var>{NEXUS_AUTO_MODEL}</Var> to estimate its API cost.
              </T>
            </p>
          ) : null}
          {summary.models.length > 0 ? (
            <ul className="mt-2 flex flex-col gap-1 text-xs text-muted-foreground">
              {summary.models.map((model) => (
                <li
                  key={`${model.provider}:${model.model}`}
                  className="flex flex-wrap items-baseline justify-between gap-2"
                >
                  <span className="min-w-0 truncate">{model.model}</span>
                  <span className="shrink-0 tabular-nums">
                    {formatTokens(model.totalTokens, locale)} ·{" "}
                    {model.coverage === "unknown" || model.coverage === "none"
                      ? gt`Unknown cost`
                      : formatUsd(model.costUsd, locale)}
                    {model.coverage === "partial" ? gt` · partial` : null}
                  </span>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ))}

      {candidates.map((plan) => (
        <div key={plan.id} className="rounded-lg border border-border p-3">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <p className="text-sm font-medium text-foreground">{plan.label}</p>
            <p className="text-xs text-muted-foreground">
              {gt`No usage in ${{ month: validMonth }}`}
            </p>
          </div>
          <div className="mt-2">
            {feeField(
              plan.id,
              plan.label,
              fees[plan.id] ?? null,
              plan.suggestedMonthlyFeeUsd,
              plan.id === "nexus-pro"
                ? () => commitFee("nexus-pro", String(plan.suggestedMonthlyFeeUsd ?? 8))
                : undefined,
            )}
          </div>
        </div>
      ))}
    </section>
  );
}
