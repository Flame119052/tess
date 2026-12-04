import type { ServerProviderUsageLimits, ServerProviderUsageWindow } from "@t3tools/contracts";
import { clampPercent } from "@t3tools/provider-core/server/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type { MistralAccount } from "./local.ts";
import { parseVibePlanUsage } from "./vibePlanUsage.ts";

/** A spawn costs a second, and only a plan reset moves the number, so one reading is reused. */
const PLAN_CACHE_TTL_MS = 5 * 60_000;

interface BudgetReading {
  readonly window: ServerProviderUsageWindow | undefined;
  readonly failure: {
    readonly message: string;
    readonly reason: "unsupported" | "probeFailed";
    /** A transport failure keeps the last good reading instead of clearing the window. */
    readonly crashed: boolean;
  };
}

interface PlanReading {
  readonly window?: ServerProviderUsageWindow;
  /** Vibe's reply when it reports a reason instead of a percentage. */
  readonly text?: string;
}

const Budget = Schema.Struct({
  vibe_budget: Schema.NullOr(
    Schema.Struct({
      initial_budget: Schema.Finite,
      usage_percentage: Schema.Finite,
      reset_at: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  ),
});

const isoMillis = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const decodeBudget = Schema.decodeUnknownSync(Budget);
function isoTime(value: string | null | undefined) {
  if (!value) return undefined;
  const time = Date.parse(value);
  return Number.isFinite(time) ? isoMillis(time) : undefined;
}

function retryReset(detail: string, now: number) {
  const absolute = detail.match(
    /\b(?:reset(?:s)?(?:\s+at)?|retry(?:\s+at)?|try again at)\s*[:=]?\s*(\d{4}-\d\d-\d\d[T ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d))/i,
  );
  if (absolute) return isoTime(absolute[1]);
  const relative = detail.match(
    /\b(?:retry[- ]after|retry in|try again in|resets? in)\s*[:=]?\s*(\d+(?:\.\d+)?)\s*(milliseconds?|ms|seconds?|secs?|s\b|minutes?|mins?|m\b|hours?|hrs?|h\b|days?|d\b)?/i,
  );
  if (!relative) return undefined;
  const unit = relative[2]?.toLowerCase() ?? "s";
  const scale =
    unit === "ms" || unit.startsWith("milli")
      ? 1
      : unit[0] === "m"
        ? 60_000
        : unit[0] === "h"
          ? 3_600_000
          : unit[0] === "d"
            ? 86_400_000
            : 1000;
  const time = now + Number(relative[1]) * scale;
  return time <= 8.64e15 ? isoMillis(time) : undefined;
}

export function makeMistralUsageLimitsReader(
  options: {
    readonly fetch?: typeof fetch;
    readonly now?: () => number;
    /** Vibe's own `/usage` reply; asked only when the billing read has no Vibe budget. */
    readonly readVibePlan?: (() => Promise<string | undefined>) | undefined;
  } = {},
) {
  const now = options.now ?? Date.now;
  let baseline: ServerProviderUsageLimits | undefined;
  let exhausted: ServerProviderUsageWindow | undefined;
  let identity: string | undefined;
  let revision = 0;
  /** Vibe's `/usage` state changes at most as often as its plan resets, so a reading is reused. */
  let planCache: { readonly at: number; readonly reading: PlanReading } | undefined;
  let planInFlight: Promise<string | undefined> | undefined;

  function current(): ServerProviderUsageLimits | undefined {
    if (!exhausted || (exhausted.resetsAt && Date.parse(exhausted.resetsAt) <= now()))
      return baseline;
    const windows = baseline?.windows ?? [];
    return {
      checkedAt: exhausted.checkedAt!,
      ...(baseline?.plan ? { plan: baseline.plan } : {}),
      ...(identity ? { credentialFingerprint: identity } : {}),
      windows: [...windows, exhausted],
    };
  }

  async function readBudget(
    key: Redacted.Redacted<string>,
    checkedAt: string,
  ): Promise<BudgetReading> {
    try {
      // Never send a credential to a cache- or config-supplied URL, including redirects.
      const response = await (options.fetch ?? fetch)("https://api.mistral.ai/v1/billing/budget", {
        method: "GET",
        redirect: "error",
        signal: AbortSignal.timeout(5000),
        headers: {
          Authorization: `Bearer ${Redacted.value(key)}`,
          Accept: "application/json",
        },
      });
      if ([401, 403, 404].includes(response.status)) {
        return {
          window: undefined,
          failure: {
            message: "This credential cannot read the Mistral Vibe billing budget.",
            reason: "unsupported",
            crashed: false,
          },
        };
      }
      if (!response.ok) throw new Error("Budget read failed");
      const { vibe_budget: budget } = decodeBudget(await response.json());
      const resetsAt = isoTime(budget?.reset_at);
      return {
        window:
          budget && budget.initial_budget > 0
            ? {
                id: "vibe-monthly",
                kind: "monthly",
                label: "Vibe monthly budget",
                checkedAt,
                usedPercent: clampPercent(budget.usage_percentage),
                ...(resetsAt ? { resetsAt } : {}),
              }
            : undefined,
        failure: {
          message: "Mistral reports no monthly Vibe allowance for this account.",
          reason: "unsupported",
          crashed: false,
        },
      };
    } catch {
      return {
        window: undefined,
        failure: {
          message: "Could not read Mistral's billing budget.",
          reason: "probeFailed",
          crashed: true,
        },
      };
    }
  }

  async function readPlan(): Promise<PlanReading> {
    const read = options.readVibePlan;
    if (read === undefined) return {};
    if (planCache !== undefined && now() - planCache.at < PLAN_CACHE_TTL_MS)
      return planCache.reading;
    planInFlight ??= read()
      .catch(() => undefined)
      .finally(() => {
        planInFlight = undefined;
      });
    const text = await planInFlight;
    const usage = text === undefined ? undefined : parseVibePlanUsage(text);
    const reading: PlanReading =
      usage === undefined
        ? text === undefined
          ? {}
          : { text }
        : {
            window: {
              id: "vibe-plan",
              kind: "monthly",
              label: "Vibe plan",
              checkedAt: isoMillis(now()),
              usedPercent: usage.usedPercent,
              ...(usage.resetsAt ? { resetsAt: usage.resetsAt } : {}),
            },
          };
    // Only a reading that produced a number is worth reusing; a failed probe retries next read.
    if (usage !== undefined) planCache = { at: now(), reading };
    return reading;
  }

  async function read(
    account: MistralAccount,
    settingsKey?: string,
  ): Promise<ServerProviderUsageLimits> {
    const probe = ++revision;
    if (identity !== undefined && identity !== account.principal) {
      baseline = undefined;
      exhausted = undefined;
      planCache = undefined;
    }
    identity = account.principal;
    const checkedAt = isoMillis(now());
    const base = {
      checkedAt,
      ...(identity ? { credentialFingerprint: identity } : {}),
      ...(account.plan ? { plan: account.plan } : {}),
    };
    const unavailable = (
      message: string,
      reason: "unsupported" | "probeFailed" = "unsupported",
    ): ServerProviderUsageLimits => ({ ...base, windows: [], unavailable: { reason, message } });
    const key = settingsKey?.trim() ? Redacted.make(settingsKey.trim()) : account.apiKey;
    const budget = key === undefined ? undefined : await readBudget(key, checkedAt);
    // A billing read that failed on the way keeps its last good window rather than paying for a
    // spawn, so the agent is asked only when Mistral answered that this account has no budget.
    const plan =
      budget?.window === undefined &&
      budget?.failure.crashed !== true &&
      options.readVibePlan !== undefined
        ? await readPlan()
        : undefined;
    let result: ServerProviderUsageLimits;
    if (budget?.window !== undefined) {
      result = { ...base, windows: [budget.window] };
    } else if (plan?.window !== undefined) {
      result = { ...base, windows: [plan.window] };
    } else if (budget?.failure.crashed && baseline?.windows.length) {
      result = baseline;
    } else if (plan?.text !== undefined) {
      // Vibe explains itself when it has no plan to report, such as a non-Mistral model.
      result = unavailable(plan.text, "probeFailed");
    } else if (budget !== undefined) {
      result = unavailable(budget.failure.message, budget.failure.reason);
    } else if (options.readVibePlan !== undefined) {
      result = unavailable("Could not read your Vibe plan usage.", "probeFailed");
    } else {
      result = unavailable(
        "No Mistral API credential is available for the billing read. Vibe still reports rate limits during turns.",
      );
    }
    if (revision === probe) baseline = result;
    return current() ?? result;
  }
  return {
    read,
    current,
    onRateLimited(detail: string) {
      const at = now();
      const reset =
        retryReset(detail, at) ??
        (exhausted?.resetsAt && Date.parse(exhausted.resetsAt) > at
          ? exhausted.resetsAt
          : undefined);
      exhausted = {
        id: "vibe-rate-limit",
        kind: "other",
        label: "Vibe rate limit",
        usedPercent: 100,
        checkedAt: isoMillis(at),
        ...(reset ? { resetsAt: reset } : {}),
      };
      return reset;
    },
    onTurnSucceeded() {
      const changed = exhausted !== undefined;
      exhausted = undefined;
      return changed;
    },
  };
}
