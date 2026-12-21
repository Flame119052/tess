import type {
  UsageModelFilter,
  UsageModelSelector,
  UsageProviderKind,
  UsageSummary,
} from "@t3tools/contracts";

import type { PreAggregatedDayBucket, PreAggregatedFileRollup } from "./usageAggregation.ts";

export interface ParsedPersistedSummaryCache {
  readonly version: 1;
  readonly contractVersion: number;
  readonly scanCacheSize: number;
  readonly scanCacheMtimeMs: number;
  readonly ratesCacheSize: number;
  readonly ratesCacheMtimeMs: number;
  readonly entries: ReadonlyArray<{ readonly key: string; readonly summary: UsageSummary }>;
}

const USAGE_DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

const VALID_PROVIDERS = new Set<string>([
  "claude",
  "codex",
  "grok",
  "cursor",
  "opencode",
  "antigravity",
  "pi",
  "muse",
  "devin",
  "qoder",
  "mistral",
  "minimax",
]);

const VALID_COST_SOURCES = new Set<string>(["providerReported", "modelPriced", "unpriced"]);
const VALID_SOURCE_STATUSES = new Set<string>(["ok", "missing", "partial", "failed"]);
const VALID_PRICING_STATUSES = new Set<string>(["fresh", "cached", "unavailable"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNum(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isNonNegInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isNonBlankString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isValidUsageDay(value: unknown): value is string {
  return typeof value === "string" && USAGE_DAY_PATTERN.test(value);
}

function isValidModelSelectors(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  for (let i = 0; i < value.length; i += 1) {
    const selector = value[i];
    if (!isPlainObject(selector)) return false;
    if (!isNonBlankString(selector["model"])) return false;
    if (selector["provider"] !== undefined && !isNonBlankString(selector["provider"])) return false;
  }
  return true;
}

function isValidModelFilter(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  if (value["include"] !== undefined && !isValidModelSelectors(value["include"])) return false;
  if (value["exclude"] !== undefined && !isValidModelSelectors(value["exclude"])) return false;
  return true;
}

function isValidBucket(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  if (
    !isValidUsageDay(value["day"]) ||
    (value["hourStart"] !== undefined && !isNonBlankString(value["hourStart"])) ||
    typeof value["provider"] !== "string" ||
    !VALID_PROVIDERS.has(value["provider"]) ||
    !isNonBlankString(value["model"]) ||
    (value["sourcePath"] !== undefined && !isNonBlankString(value["sourcePath"])) ||
    !isFiniteNum(value["costUsd"]) ||
    !isFiniteNum(value["cacheSavingsUsd"]) ||
    typeof value["costSource"] !== "string" ||
    !VALID_COST_SOURCES.has(value["costSource"]) ||
    !isNonNegInt(value["records"]) ||
    !isNonNegInt(value["unpricedRecords"]) ||
    !isNonNegInt(value["sessions"])
  ) {
    return false;
  }
  const totals = value["totals"];
  if (
    !isPlainObject(totals) ||
    !isNonNegInt(totals["uncachedInputTokens"]) ||
    !isNonNegInt(totals["cachedInputTokens"]) ||
    !isNonNegInt(totals["cacheCreationTokens"]) ||
    !isNonNegInt(totals["outputTokens"]) ||
    !isNonNegInt(totals["reasoningTokens"])
  ) {
    return false;
  }
  if (
    value["reportedCredits"] !== undefined &&
    (!isFiniteNum(value["reportedCredits"]) || value["reportedCredits"] < 0)
  ) {
    return false;
  }
  if (value["creditRecords"] !== undefined && !isNonNegInt(value["creditRecords"])) return false;
  if (value["unpricedTokens"] !== undefined && !isNonNegInt(value["unpricedTokens"])) return false;
  if (value["fastCostUsd"] !== undefined && !isFiniteNum(value["fastCostUsd"])) return false;
  if (value["ultrafastCostUsd"] !== undefined && !isFiniteNum(value["ultrafastCostUsd"])) {
    return false;
  }
  if (value["speedPremiumUsd"] !== undefined && !isFiniteNum(value["speedPremiumUsd"])) {
    return false;
  }
  if (value["categoryCostUsd"] !== undefined) {
    const category = value["categoryCostUsd"];
    if (
      !isPlainObject(category) ||
      !isFiniteNum(category["input"]) ||
      !isFiniteNum(category["cacheRead"]) ||
      !isFiniteNum(category["cacheWrite"]) ||
      !isFiniteNum(category["output"])
    ) {
      return false;
    }
  }
  return true;
}

function isValidSource(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  const fingerprint = value["fingerprint"];
  if (
    !isPlainObject(fingerprint) ||
    !isNonBlankString(fingerprint["hostId"]) ||
    typeof fingerprint["provider"] !== "string" ||
    !VALID_PROVIDERS.has(fingerprint["provider"]) ||
    !isNonBlankString(fingerprint["resolvedHomePath"]) ||
    typeof fingerprint["volumeId"] !== "string" ||
    (fingerprint["physicalSourceId"] !== undefined &&
      !isNonBlankString(fingerprint["physicalSourceId"]))
  ) {
    return false;
  }
  if (
    typeof value["status"] !== "string" ||
    !VALID_SOURCE_STATUSES.has(value["status"]) ||
    !isNonNegInt(value["scannedFiles"]) ||
    !isNonNegInt(value["skippedFiles"]) ||
    !isNonNegInt(value["malformedRecords"]) ||
    !isNonNegInt(value["distinctSessions"]) ||
    (value["message"] !== null && !isNonBlankString(value["message"])) ||
    (value["refreshing"] !== undefined && value["refreshing"] !== true)
  ) {
    return false;
  }
  return true;
}

function isValidPricing(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  return (
    typeof value["status"] === "string" &&
    VALID_PRICING_STATUSES.has(value["status"]) &&
    isNonBlankString(value["source"]) &&
    (value["fetchedAt"] === null || typeof value["fetchedAt"] === "string") &&
    isNonNegInt(value["knownModels"])
  );
}

function isValidAccessRequest(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  if (
    !isNonBlankString(value["instanceId"]) ||
    !isNonBlankString(value["driver"]) ||
    typeof value["provider"] !== "string" ||
    !VALID_PROVIDERS.has(value["provider"]) ||
    !Array.isArray(value["paths"])
  ) {
    return false;
  }
  for (let i = 0; i < value["paths"].length; i += 1) {
    if (!isNonBlankString(value["paths"][i])) return false;
  }
  return true;
}

function isValidUsageSummary(value: unknown): value is UsageSummary {
  if (!isPlainObject(value)) return false;
  if (
    !isFiniteNum(value["contractVersion"]) ||
    typeof value["readAt"] !== "string" ||
    !isNonBlankString(value["timeZone"]) ||
    !isValidUsageDay(value["sinceDay"]) ||
    !isValidUsageDay(value["untilDay"]) ||
    !isNonNegInt(value["scanDurationMs"]) ||
    !Array.isArray(value["buckets"]) ||
    !Array.isArray(value["sources"]) ||
    !isValidPricing(value["pricing"]) ||
    value["notModified"] !== undefined ||
    (value["revision"] !== undefined && !isNonBlankString(value["revision"])) ||
    (value["modelFilter"] !== undefined && !isValidModelFilter(value["modelFilter"]))
  ) {
    return false;
  }
  const buckets = value["buckets"];
  for (let i = 0; i < buckets.length; i += 1) {
    if (!isValidBucket(buckets[i])) return false;
  }
  const sources = value["sources"];
  for (let i = 0; i < sources.length; i += 1) {
    if (!isValidSource(sources[i])) return false;
  }
  if (value["accessRequests"] !== undefined) {
    if (!Array.isArray(value["accessRequests"])) return false;
    for (let i = 0; i < value["accessRequests"].length; i += 1) {
      if (!isValidAccessRequest(value["accessRequests"][i])) return false;
    }
  }
  return true;
}

/**
 * Fast structural parser for the server-written `usage-summary-cache-v1.json` snapshot.
 * Validates every entry and array element without Effect Schema per-bucket decode overhead.
 */
export function parsePersistedSummaryCache(raw: string): ParsedPersistedSummaryCache | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;
  if (parsed["version"] !== 1) return null;
  const contractVersion = parsed["contractVersion"];
  const scanCacheSize = parsed["scanCacheSize"];
  const scanCacheMtimeMs = parsed["scanCacheMtimeMs"];
  const ratesCacheSize = parsed["ratesCacheSize"];
  const ratesCacheMtimeMs = parsed["ratesCacheMtimeMs"];
  const rawEntries = parsed["entries"];
  if (
    !isFiniteNum(contractVersion) ||
    !isFiniteNum(scanCacheSize) ||
    scanCacheSize < 0 ||
    !isFiniteNum(scanCacheMtimeMs) ||
    !isFiniteNum(ratesCacheSize) ||
    ratesCacheSize < 0 ||
    !isFiniteNum(ratesCacheMtimeMs) ||
    !Array.isArray(rawEntries)
  ) {
    return null;
  }
  const entries: Array<{ readonly key: string; readonly summary: UsageSummary }> = [];
  for (let i = 0; i < rawEntries.length; i += 1) {
    const item = rawEntries[i];
    if (!isPlainObject(item)) return null;
    const key = item["key"];
    const summary = item["summary"];
    if (typeof key !== "string" || !isValidUsageSummary(summary)) return null;
    entries.push({ key, summary });
  }
  return {
    version: 1,
    contractVersion,
    scanCacheSize,
    scanCacheMtimeMs,
    ratesCacheSize,
    ratesCacheMtimeMs,
    entries,
  };
}

/** Merges an incremental appended-records rollup into a base file rollup without re-pricing base records. */
export function mergePreAggregatedRollups(
  base: PreAggregatedFileRollup,
  added: PreAggregatedFileRollup,
): PreAggregatedFileRollup {
  if (added.buckets.length === 0 && added.rawDays.length === 0) return base;
  if (base.buckets.length === 0 && base.rawDays.length === 0) return added;

  const bucketMap = new Map<string, PreAggregatedDayBucket>();
  for (let i = 0; i < base.buckets.length; i += 1) {
    const bucket = base.buckets[i]!;
    bucketMap.set(`${bucket.day}\0${bucket.provider}\0${bucket.model}`, bucket);
  }
  for (let i = 0; i < added.buckets.length; i += 1) {
    const add = added.buckets[i]!;
    const key = `${add.day}\0${add.provider}\0${add.model}`;
    const prev = bucketMap.get(key);
    if (prev === undefined) {
      bucketMap.set(key, add);
      continue;
    }
    const mergedSessions =
      add.sessionIds.length === 0
        ? prev.sessionIds
        : prev.sessionIds.length === 0
          ? add.sessionIds
          : [...new Set([...prev.sessionIds, ...add.sessionIds])];
    const hasCredits = prev.reportedCredits !== undefined || add.reportedCredits !== undefined;
    bucketMap.set(key, {
      day: prev.day,
      provider: prev.provider,
      model: prev.model,
      totals: {
        uncachedInputTokens: prev.totals.uncachedInputTokens + add.totals.uncachedInputTokens,
        cachedInputTokens: prev.totals.cachedInputTokens + add.totals.cachedInputTokens,
        cacheCreationTokens: prev.totals.cacheCreationTokens + add.totals.cacheCreationTokens,
        outputTokens: prev.totals.outputTokens + add.totals.outputTokens,
        reasoningTokens: prev.totals.reasoningTokens + add.totals.reasoningTokens,
      },
      costUsd: prev.costUsd + add.costUsd,
      ...(hasCredits
        ? {
            reportedCredits: (prev.reportedCredits ?? 0) + (add.reportedCredits ?? 0),
            creditRecords: (prev.creditRecords ?? 0) + (add.creditRecords ?? 0),
          }
        : {}),
      cacheSavingsUsd: prev.cacheSavingsUsd + add.cacheSavingsUsd,
      categoryCostUsd:
        prev.categoryCostUsd === null
          ? add.categoryCostUsd
          : add.categoryCostUsd === null
            ? prev.categoryCostUsd
            : {
                input: prev.categoryCostUsd.input + add.categoryCostUsd.input,
                cacheRead: prev.categoryCostUsd.cacheRead + add.categoryCostUsd.cacheRead,
                cacheWrite: prev.categoryCostUsd.cacheWrite + add.categoryCostUsd.cacheWrite,
                output: prev.categoryCostUsd.output + add.categoryCostUsd.output,
              },
      fastCostUsd: prev.fastCostUsd + add.fastCostUsd,
      ultrafastCostUsd: prev.ultrafastCostUsd + add.ultrafastCostUsd,
      speedPremiumUsd: prev.speedPremiumUsd + add.speedPremiumUsd,
      records: prev.records + add.records,
      unpricedRecords: prev.unpricedRecords + add.unpricedRecords,
      unpricedTokens: prev.unpricedTokens + add.unpricedTokens,
      providerReportedRecords: prev.providerReportedRecords + add.providerReportedRecords,
      sessionIds: mergedSessions,
    });
  }

  let rawDays: readonly string[];
  if (added.rawDays.length === 0) {
    rawDays = base.rawDays;
  } else {
    const daySet = new Set(base.rawDays);
    for (let i = 0; i < added.rawDays.length; i += 1) daySet.add(added.rawDays[i]!);
    rawDays = daySet.size === base.rawDays.length ? base.rawDays : [...daySet];
  }

  return { buckets: [...bucketMap.values()], rawDays };
}

function keepsProviderModel(
  filter: UsageModelFilter,
  provider: UsageProviderKind,
  rawModel: string,
): boolean {
  const model = rawModel.trim();
  const matches = (selector: UsageModelSelector) =>
    selector.model === model && (selector.provider === undefined || selector.provider === provider);
  return (filter.include?.some(matches) ?? true) && !(filter.exclude?.some(matches) ?? false);
}

/**
 * Classifies how `filter` affects a file's distinct models so files whose models are all kept
 * reuse unfiltered rollups and files whose models are all excluded skip per-record pricing.
 */
export function classifyFileModelFilter(
  filter: UsageModelFilter | undefined,
  provider: UsageProviderKind,
  models: readonly { readonly model: string }[],
): "all" | "none" | "partial" {
  if (filter === undefined || models.length === 0) return "all";
  let kept = 0;
  for (let i = 0; i < models.length; i += 1) {
    if (keepsProviderModel(filter, provider, models[i]!.model)) kept += 1;
  }
  if (kept === models.length) return "all";
  if (kept === 0) return "none";
  return "partial";
}
