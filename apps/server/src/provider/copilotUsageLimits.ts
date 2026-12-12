// oxlint-disable effecttsgo/node-builtin-import -- the Copilot CLI login lives in the OS keychain, which has no Effect API.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeUtil from "node:util";

import {
  ProviderDriverKind,
  type ServerProviderUsageLimits,
  type ServerProviderUsageWindow,
} from "@t3tools/contracts";
import type { ProviderAgentUsageLimitsReader } from "@t3tools/provider-core/server/agentUsageLimits";
import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const COPILOT_USER_URL = "https://api.github.com/copilot_internal/user";
const CACHE_TTL_MS = 60_000;
const COPILOT_USAGE_DRIVER = ProviderDriverKind.make("github-copilot-cli");

const QuotaSnapshot = Schema.Struct({
  percent_remaining: Schema.optional(Schema.Finite),
  quota_remaining: Schema.optional(Schema.Finite),
  remaining: Schema.optional(Schema.Finite),
  entitlement: Schema.optional(Schema.Finite),
  unlimited: Schema.optional(Schema.Boolean),
});
const CopilotUser = Schema.Struct({
  id: Schema.Finite,
  copilot_plan: Schema.optional(Schema.String),
  quota_reset_date: Schema.optional(Schema.String),
  quota_reset_date_utc: Schema.optional(Schema.String),
  quota_snapshots: Schema.optional(Schema.Record(Schema.String, QuotaSnapshot)),
});
const decodeCopilotUser = Schema.decodeUnknownSync(CopilotUser);

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);

async function readMacKeychainToken(): Promise<string | undefined> {
  try {
    const { stdout } = await execFile(
      "/usr/bin/security",
      ["find-generic-password", "-s", "copilot-cli", "-w"],
      { encoding: "utf8", timeout: 3_000 },
    );
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

function sha256(text: string) {
  return NodeCrypto.createHash("sha256").update(text).digest("hex");
}

function isoResetDate(input: {
  readonly quota_reset_date?: string | undefined;
  readonly quota_reset_date_utc?: string | undefined;
}): string | undefined {
  const raw = input.quota_reset_date_utc ?? input.quota_reset_date;
  if (!raw) return undefined;
  const time = Date.parse(raw.length === 10 ? `${raw}T00:00:00.000Z` : raw);
  return Number.isFinite(time) ? DateTime.formatIso(DateTime.makeUnsafe(time)) : undefined;
}

const QUOTA_LABELS: ReadonlyArray<readonly [string, string]> = [
  ["premium_interactions", "Premium interactions"],
  ["chat", "Chat"],
  ["completions", "Completions"],
];

function copilotUsageResponseToLimits(input: {
  readonly response: typeof CopilotUser.Type;
  readonly checkedAt: string;
}): ServerProviderUsageLimits {
  const snapshots = input.response.quota_snapshots ?? {};
  const resetsAt = isoResetDate(input.response);
  const windows: ServerProviderUsageWindow[] = [];
  for (const [quotaId, label] of QUOTA_LABELS) {
    const quota = snapshots[quotaId];
    if (!quota || quota.unlimited === true) continue;
    const percentRemaining = quota.percent_remaining;
    if (percentRemaining === undefined) continue;
    // An unlimited or zero-entitlement row is not a quota the user can spend down.
    if ((quota.entitlement ?? 0) <= 0 && percentRemaining >= 100) continue;
    windows.push({
      id: `copilot-${quotaId}`,
      kind: "monthly",
      label,
      usedPercent: clampPercent(100 - percentRemaining),
      ...(resetsAt === undefined ? {} : { resetsAt }),
    });
  }
  const plan = input.response.copilot_plan?.trim();
  return {
    ...makeUsageLimits({ checkedAt: input.checkedAt, windows }),
    usageDriver: COPILOT_USAGE_DRIVER,
    credentialFingerprint: sha256(`github-copilot-account\0${input.response.id}`),
    ...(plan ? { plan: `GitHub Copilot ${plan[0]!.toUpperCase()}${plan.slice(1)}` } : {}),
  };
}

export function makeCopilotUsageLimitsReader(
  environment: NodeJS.ProcessEnv,
  options: {
    readonly fetch?: typeof fetch;
    readonly now?: () => number;
    readonly readKeychainToken?: () => Promise<string | undefined>;
  } = {},
): ProviderAgentUsageLimitsReader {
  const now = options.now ?? Date.now;
  let cached: { readonly at: number; readonly result: ServerProviderUsageLimits } | undefined;

  async function readUncached(): Promise<ServerProviderUsageLimits> {
    const at = now();
    const checkedAt = DateTime.formatIso(DateTime.makeUnsafe(at));
    const configured =
      environment.COPILOT_GITHUB_TOKEN?.trim() ||
      environment.GH_TOKEN?.trim() ||
      environment.GITHUB_TOKEN?.trim();
    const token =
      configured || (await (options.readKeychainToken ?? readMacKeychainToken)()) || undefined;
    if (token === undefined) {
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "unsupported",
        message: "No GitHub Copilot login was readable from the environment or system keychain.",
      });
    }
    try {
      // The credential goes only to GitHub's fixed Copilot endpoint, never through redirects.
      const response = await (options.fetch ?? fetch)(COPILOT_USER_URL, {
        method: "GET",
        redirect: "error",
        signal: AbortSignal.timeout(5_000),
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
          "User-Agent": "t3-usage-probe",
        },
      });
      if (response.status === 401 || response.status === 403) {
        return makeUnavailableUsageLimits({
          checkedAt,
          reason: "unsupported",
          message: "GitHub rejected the Copilot login. Sign in to Copilot CLI again.",
        });
      }
      if (!response.ok) throw new Error("Copilot usage read failed");
      const result = copilotUsageResponseToLimits({
        response: decodeCopilotUser(await response.json()),
        checkedAt,
      });
      cached = { at, result };
      return result;
    } catch {
      return (
        cached?.result ??
        makeUnavailableUsageLimits({
          checkedAt,
          reason: "probeFailed",
          message: "GitHub Copilot usage could not be read.",
        })
      );
    }
  }

  return {
    read: Effect.promise(async () => {
      if (cached !== undefined && now() - cached.at < CACHE_TTL_MS) return cached.result;
      return readUncached();
    }),
    invalidate: Effect.sync(() => {
      cached = undefined;
    }),
  };
}
