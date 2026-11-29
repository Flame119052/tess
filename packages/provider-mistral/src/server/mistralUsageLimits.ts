import type { ServerProviderUsageLimits, ServerProviderUsageWindow } from "@t3tools/contracts";
import { clampPercent } from "@t3tools/provider-core/server/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type { MistralAccount } from "./local.ts";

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
  } = {},
) {
  const now = options.now ?? Date.now;
  let baseline: ServerProviderUsageLimits | undefined;
  let exhausted: ServerProviderUsageWindow | undefined;
  let identity: string | undefined;
  let revision = 0;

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

  async function read(account: MistralAccount): Promise<ServerProviderUsageLimits> {
    const probe = ++revision;
    if (identity !== undefined && identity !== account.principal) {
      baseline = undefined;
      exhausted = undefined;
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
    let result: ServerProviderUsageLimits;
    if (!account.apiKey) {
      result = unavailable(
        "No Mistral API credential is available for the billing read. Vibe still reports rate limits during turns.",
      );
    } else {
      try {
        // Never send a credential to a cache- or config-supplied URL, including redirects.
        const response = await (options.fetch ?? fetch)(
          "https://api.mistral.ai/v1/billing/budget",
          {
            method: "GET",
            redirect: "error",
            signal: AbortSignal.timeout(5000),
            headers: {
              Authorization: `Bearer ${Redacted.value(account.apiKey)}`,
              Accept: "application/json",
            },
          },
        );
        if ([401, 403, 404].includes(response.status)) {
          result = unavailable("This credential cannot read the Mistral Vibe billing budget.");
        } else {
          if (!response.ok) throw new Error("Budget read failed");
          const { vibe_budget: budget } = decodeBudget(await response.json());
          const resetsAt = isoTime(budget?.reset_at);
          result =
            budget && budget.initial_budget > 0
              ? {
                  ...base,
                  windows: [
                    {
                      id: "vibe-monthly",
                      kind: "monthly",
                      label: "Vibe monthly budget",
                      checkedAt,
                      usedPercent: clampPercent(budget.usage_percentage),
                      ...(resetsAt ? { resetsAt } : {}),
                    },
                  ],
                }
              : unavailable("Mistral reports no monthly Vibe allowance for this account.");
        }
      } catch {
        result = baseline?.windows.length
          ? baseline
          : unavailable("Could not read Mistral's billing budget.", "probeFailed");
      }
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
