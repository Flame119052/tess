import { type ProviderCreditRate } from "@t3tools/contracts";
import { qoderCreditRate, qoderLocalHours } from "@t3tools/shared/qoderCreditRate";
import { useGT } from "gt-react";
import { useNowMinute } from "../../hooks/useNowMinute";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

type Model = {
  readonly name: string;
  readonly slug: string;
  readonly creditRate?: ProviderCreditRate | undefined;
};

export function QoderCreditPrice(props: Model) {
  const gt = useGT();
  const now = Date.parse(useNowMinute() + "Z");
  const rate = qoderCreditRate(props, now);
  if (!rate) return null;
  const label =
    rate.price === undefined
      ? gt`Rate changed. Refresh Qoder to check the next price.`
      : rate.source === "schedule"
        ? gt`Qoder’s published rate. Actual usage depends on your account.`
        : gt`Credit multiplier reported by Qoder`;
  const detail = rate.hours
    ? gt`${{ label }} Off-peak ${{ hours: qoderLocalHours(rate.hours, now) }}`
    : label;
  return (
    <SharedTooltipTrigger
      label={detail}
      align="end"
      render={
        <span
          aria-label={
            rate.price === undefined ? label : gt`${{ rate: rate.price }}× · ${{ detail }}`
          }
          className={
            rate.offPeak && rate.price !== undefined
              ? "text-xs tabular-nums text-foreground"
              : "text-xs tabular-nums text-muted-foreground"
          }
        >
          {rate.price === undefined
            ? gt`Refresh rate`
            : rate.price === 0
              ? gt`Free`
              : `${rate.source === "schedule" ? "≈" : ""}${rate.price}×`}
        </span>
      }
    />
  );
}

export function QoderCreditHours({ models }: { readonly models: readonly Model[] }) {
  const gt = useGT();
  const now = Date.parse(useNowMinute() + "Z");
  const hours = models.flatMap((model) => qoderCreditRate(model, now)?.hours ?? []);
  const schedule = hours[0];
  if (!schedule) return null;
  const times = new Set(hours.map((h) => qoderLocalHours(h, now)));
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-t border-border/60 px-3 py-2 text-xs text-muted-foreground">
      {times.size === 1 ? (
        <>
          <span>{schedule.offPeak ? gt`Off-peak now` : gt`Regular hours`}</span>
          <span className="tabular-nums">{gt`Off-peak ${{ time: [...times][0] }}`}</span>
        </>
      ) : (
        gt`Off-peak times vary by model. Check its multiplier.`
      )}
    </div>
  );
}
