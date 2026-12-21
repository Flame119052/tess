import * as Schema from "effect/Schema";

import { getLocalStorageItem, setLocalStorageItem } from "../../hooks/useLocalStorage";

const STORAGE_KEY = "t3code:usage-subscription-fees:v1";

/** Manual monthly plan fees (USD) by subscription plan id. Absent means no fee is assumed. */
const UsageSubscriptionFeesSchema = Schema.Record(
  Schema.String,
  Schema.Number.check(Schema.isFinite(), Schema.isGreaterThanOrEqualTo(0)),
);
export type UsageSubscriptionFees = typeof UsageSubscriptionFeesSchema.Type;

export function readUsageSubscriptionFees(): UsageSubscriptionFees {
  try {
    return getLocalStorageItem(STORAGE_KEY, UsageSubscriptionFeesSchema) ?? {};
  } catch (error) {
    console.error("Could not read usage subscription fees.", error);
    return {};
  }
}

export function saveUsageSubscriptionFees(fees: UsageSubscriptionFees): void {
  try {
    setLocalStorageItem(STORAGE_KEY, fees, UsageSubscriptionFeesSchema);
  } catch (error) {
    console.error("Could not save usage subscription fees.", error);
  }
}
