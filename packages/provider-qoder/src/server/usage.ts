import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";
import type { ServerProviderUsageLimits, ServerProviderUsageWindow } from "@t3tools/contracts";
import type * as AcpSchema from "effect-acp/compat";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/**
 * Qoder 1.1.114 fills `PromptResponse.usage` from Anthropic-style counters, whose
 * `inputTokens` leaves out cache reads and writes. T3 counts input with both.
 */
export function normalizeQoderPromptUsage(usage: AcpSchema.Usage): AcpSchema.Usage {
  const inputTokens =
    usage.inputTokens + (usage.cachedReadTokens ?? 0) + (usage.cachedWriteTokens ?? 0);
  return { ...usage, inputTokens, totalTokens: inputTokens + usage.outputTokens };
}

const Count = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));

const PromptQuota = Schema.Struct({
  total_credits: Schema.optional(Count),
  credits_by_model: Schema.optional(Schema.Record(Schema.String, Count)),
  credits_history_incomplete: Schema.optional(Schema.Boolean),
  model_usage: Schema.optional(
    Schema.Array(
      Schema.Struct({
        model: Schema.String,
        token_count: Schema.Struct({
          input_tokens: Schema.optional(Count),
          output_tokens: Schema.optional(Count),
          cache_read_input_tokens: Schema.optional(Count),
          cache_creation_input_tokens: Schema.optional(Count),
        }),
      }),
    ),
  ),
});
const decodePromptQuota = Schema.decodeUnknownOption(Schema.Struct({ quota: PromptQuota }));

export interface QoderPromptQuota {
  /** Credits the session has used so far, as Qoder reports them; absent when unreported. */
  readonly sessionCredits?: number;
  readonly sessionCreditsByModel?: Readonly<Record<string, number>>;
  /** Qoder could not read the whole session's credit history, so the total is a lower bound. */
  readonly creditsHistoryIncomplete: boolean;
  readonly modelTokens: ReadonlyArray<{
    readonly model: string;
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly cacheReadTokens: number;
    readonly cacheCreationTokens: number;
  }>;
}

/** Reads `PromptResponse._meta.quota`, which Qoder 1.1.114 adds to each prompt result. */
export function readQoderPromptQuota(meta: unknown): QoderPromptQuota | undefined {
  const quota = Option.getOrUndefined(decodePromptQuota(meta))?.quota;
  if (quota === undefined) return undefined;
  return {
    ...(quota.total_credits === undefined ? {} : { sessionCredits: quota.total_credits }),
    ...(quota.credits_by_model === undefined
      ? {}
      : { sessionCreditsByModel: quota.credits_by_model }),
    creditsHistoryIncomplete: quota.credits_history_incomplete === true,
    modelTokens: (quota.model_usage ?? []).map((entry) => ({
      model: entry.model,
      inputTokens: entry.token_count.input_tokens ?? 0,
      outputTokens: entry.token_count.output_tokens ?? 0,
      cacheReadTokens: entry.token_count.cache_read_input_tokens ?? 0,
      cacheCreationTokens: entry.token_count.cache_creation_input_tokens ?? 0,
    })),
  };
}

const QuotaBucket = Schema.Struct({
  total: Schema.optional(Count),
  cap: Schema.optional(Count),
  used: Schema.optional(Count),
  remaining: Schema.optional(Schema.Finite),
  percentage: Schema.optional(Schema.Finite),
  available: Schema.optional(Schema.Boolean),
  unit: Schema.optional(Schema.String),
});

/** Account quotas from the SDK UsageInfo response. */
export const QoderUsageInfo = Schema.Struct({
  userType: Schema.optional(Schema.String),
  userId: Schema.optional(Schema.String),
  totalUsagePercentage: Schema.optional(Schema.Finite),
  isQuotaExceeded: Schema.optional(Schema.Boolean),
  userQuota: Schema.optional(QuotaBucket),
  addOnQuota: Schema.optional(QuotaBucket),
  orgResourcePackage: Schema.optional(QuotaBucket),
  dedicatedResourcePackages: Schema.optional(Schema.NullOr(Schema.Array(Schema.Unknown))),
});
export type QoderUsageInfo = typeof QoderUsageInfo.Type;

export const QoderUsageInfoResponse = Schema.Struct({
  usage: Schema.optional(Schema.NullOr(Schema.Unknown)),
  session: Schema.optional(Schema.NullOr(Schema.Unknown)),
  usage_error: Schema.optional(Schema.NullOr(Schema.String)),
});
const decodeUsageInfo = Schema.decodeUnknownOption(QoderUsageInfo);
const decodeUsageInfoResponse = Schema.decodeUnknownOption(QoderUsageInfoResponse);

/** The account quota in a `get_usage_info` response, or nothing when Qoder reported none. */
export function readQoderUsageInfo(response: unknown): QoderUsageInfo | undefined {
  const usage = Option.getOrUndefined(decodeUsageInfoResponse(response))?.usage;
  return usage === null || usage === undefined
    ? undefined
    : Option.getOrUndefined(decodeUsageInfo(usage));
}

const clampPercent = (value: number) => Math.min(100, Math.max(0, value));

function bucketWindow(
  id: string,
  kind: ServerProviderUsageWindow["kind"],
  label: string,
  bucket: typeof QuotaBucket.Type | undefined,
): ServerProviderUsageWindow | undefined {
  if (bucket === undefined || bucket.available === false) return undefined;
  const total = bucket.total ?? bucket.cap;
  // used/total is unambiguous; `percentage` is the fallback (0-100 on the CLI's panel).
  // A pool with no credits has nothing left, whatever percentage Qoder reports.
  const usedPercent =
    total !== undefined && total > 0 && bucket.used !== undefined
      ? (bucket.used / total) * 100
      : total === 0
        ? 100
        : bucket.percentage;
  if (usedPercent === undefined || !Number.isFinite(usedPercent)) return undefined;
  const remaining =
    bucket.remaining !== undefined && bucket.remaining >= 0 ? bucket.remaining : undefined;
  const credits = {
    ...(total === undefined ? {} : { total }),
    ...(bucket.used === undefined ? {} : { used: bucket.used }),
    ...(remaining === undefined ? {} : { remaining }),
  };
  return {
    id,
    kind,
    label,
    usedPercent: clampPercent(usedPercent),
    ...(Object.keys(credits).length === 0 ? {} : { credits }),
  };
}

const QODER_USER_TYPE_PLANS: Readonly<Record<string, string>> = {
  personal_free: "Free",
  personal_plus: "Plus",
  personal_pro: "Pro",
  personal_professional: "Pro",
  personal_ultimate: "Ultimate",
};

const formatQoderPlan = (userType: string | undefined): string | undefined => {
  const trimmed = userType?.trim();
  if (!trimmed) return undefined;
  return QODER_USER_TYPE_PLANS[trimmed.toLowerCase()] ?? trimmed;
};

/**
 * Maps Qoder's account quota onto usage windows. No reset time is set: Qoder reports a
 * plan expiry, not when Credits refill.
 */
export function qoderUsageLimits(
  info: QoderUsageInfo,
  checkedAt: string,
  personalFingerprint?: string,
): ServerProviderUsageLimits {
  const windows = [
    bucketWindow("qoder-plan-credits", "monthly", "Plan credits", info.userQuota),
    bucketWindow("qoder-add-on-credits", "other", "Add-on credits", info.addOnQuota),
    bucketWindow("qoder-org-credits", "other", "Organization credits", info.orgResourcePackage),
  ].filter((window) => window !== undefined);
  const plan = formatQoderPlan(info.userType);
  const fingerprint = info.userId?.trim()
    ? bytesToHex(sha256("qoder-account:" + info.userId.trim())).slice(0, 32)
    : windows.length > 0
      ? personalFingerprint
      : undefined;
  return {
    checkedAt,
    windows,
    ...(plan ? { plan } : {}),
    ...(fingerprint && !info.orgResourcePackage && !info.dedicatedResourcePackages?.length
      ? { credentialFingerprint: fingerprint }
      : {}),
    ...(info.isQuotaExceeded === true
      ? { notes: ["Qoder reports the Credits quota is used up."] }
      : {}),
    ...(windows.length === 0
      ? {
          unavailable: {
            reason: "probeFailed" as const,
            message: "Qoder reported no Credits quota.",
          },
        }
      : {}),
  };
}
