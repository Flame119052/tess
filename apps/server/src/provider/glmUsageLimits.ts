// oxlint-disable effecttsgo/node-builtin-import -- GLM's credential file and account fingerprint have no Effect API.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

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

const DEFAULT_BASE_URL = "https://api.z.ai/api/coding/paas/v4";
const CACHE_TTL_MS = 60_000;
const GLM_USAGE_DRIVER = ProviderDriverKind.make("glm-acp-agent");

const QuotaLimit = Schema.Struct({
  type: Schema.optional(Schema.Unknown),
  rawType: Schema.optional(Schema.Unknown),
  unit: Schema.optional(Schema.Unknown),
  number: Schema.optional(Schema.Unknown),
  percentage: Schema.optional(Schema.Unknown),
  currentValue: Schema.optional(Schema.Unknown),
  usage: Schema.optional(Schema.Unknown),
  nextResetTime: Schema.optional(Schema.Unknown),
  resetTime: Schema.optional(Schema.Unknown),
});
const QuotaPayload = Schema.Struct({
  level: Schema.optional(Schema.Unknown),
  limits: Schema.optional(Schema.Array(QuotaLimit)),
});
const QuotaResponse = Schema.Struct({
  code: Schema.optional(Schema.Finite),
  success: Schema.optional(Schema.Boolean),
  data: Schema.optional(QuotaPayload),
  level: Schema.optional(Schema.Unknown),
  limits: Schema.optional(Schema.Array(QuotaLimit)),
});
const decodeQuotaResponse = Schema.decodeUnknownSync(QuotaResponse);

const numberValue = (value: unknown): number | undefined => {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(n) ? n : undefined;
};

function isoFromEpoch(value: unknown): string | undefined {
  const n = numberValue(value);
  if (n === undefined || n <= 0) return undefined;
  const ms = n > 1e12 ? n : n * 1000;
  return DateTime.formatIso(DateTime.makeUnsafe(ms));
}

function quotaWindow(
  limit: typeof QuotaLimit.Type,
  index: number,
): ServerProviderUsageWindow | undefined {
  const type = typeof limit.rawType === "string" ? limit.rawType : limit.type;
  if (type !== "TOKENS_LIMIT" && type !== "CREDIT_LIMIT" && type !== "TIME_LIMIT") return undefined;
  const percentage = numberValue(limit.percentage);
  const used = numberValue(limit.currentValue);
  const total = numberValue(limit.usage);
  const usedPercent =
    percentage !== undefined
      ? clampPercent(percentage)
      : used !== undefined && total !== undefined && total > 0
        ? clampPercent((used / total) * 100)
        : undefined;
  if (usedPercent === undefined) return undefined;
  const unit = numberValue(limit.unit);
  const count = numberValue(limit.number);
  const durationMins =
    type === "TIME_LIMIT"
      ? 30 * 24 * 60
      : unit === 3 && count !== undefined
        ? count * 60
        : unit === 6 && count !== undefined
          ? count * 7 * 24 * 60
          : 5 * 60;
  const kind = type === "TIME_LIMIT" ? "monthly" : durationMins <= 24 * 60 ? "session" : "weekly";
  const label =
    type === "TIME_LIMIT"
      ? "MCP tool usage"
      : kind === "session"
        ? `${Math.round(durationMins / 60)}-hour tokens`
        : "Weekly tokens";
  const resetsAt = isoFromEpoch(limit.nextResetTime ?? limit.resetTime);
  return {
    id: type === "TIME_LIMIT" ? "glm-mcp-monthly" : `glm-tokens-${kind}-${index}`,
    kind,
    label,
    usedPercent,
    windowDurationMins: Math.round(durationMins),
    ...(resetsAt === undefined ? {} : { resetsAt }),
  };
}

function quotaResponseToLimits(input: {
  readonly response: typeof QuotaResponse.Type;
  readonly checkedAt: string;
  readonly credentialFingerprint: string;
}): ServerProviderUsageLimits {
  const payload = input.response.data ?? {
    ...(input.response.level === undefined ? {} : { level: input.response.level }),
    ...(input.response.limits === undefined ? {} : { limits: input.response.limits }),
  };
  const windows = (payload.limits ?? []).flatMap((limit, index) => {
    const window = quotaWindow(limit, index);
    return window === undefined ? [] : [window];
  });
  const level = typeof payload.level === "string" ? payload.level.trim() : "";
  return {
    ...makeUsageLimits({ checkedAt: input.checkedAt, windows }),
    usageDriver: GLM_USAGE_DRIVER,
    credentialFingerprint: input.credentialFingerprint,
    ...(level ? { plan: `GLM ${level}` } : {}),
  };
}

function quotaUrl(baseUrl: string | undefined): string | undefined {
  try {
    const url = new URL(baseUrl?.trim() || DEFAULT_BASE_URL);
    if (
      url.hostname !== "api.z.ai" &&
      url.hostname !== "open.bigmodel.cn" &&
      url.hostname !== "dev.bigmodel.cn"
    )
      return undefined;
    return `${url.origin}/api/monitor/usage/quota/limit`;
  } catch {
    return undefined;
  }
}

async function readCredentialFile(environment: NodeJS.ProcessEnv): Promise<string | undefined> {
  const home = environment.HOME ?? environment.USERPROFILE;
  const base = environment.XDG_CONFIG_HOME?.trim() || (home ? NodePath.join(home, ".config") : "");
  if (!base) return undefined;
  try {
    const text = await NodeFSP.readFile(
      NodePath.join(base, "glm-acp-agent", "credentials.json"),
      "utf8",
    );
    const parsed: unknown = JSON.parse(text);
    const key =
      typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
        ? (parsed as { readonly z_ai_api_key?: unknown }).z_ai_api_key
        : undefined;
    return typeof key === "string" && key.trim() ? key.trim() : undefined;
  } catch {
    return undefined;
  }
}

export function makeGlmUsageLimitsReader(
  environment: NodeJS.ProcessEnv,
  options: {
    readonly fetch?: typeof fetch;
    readonly now?: () => number;
    readonly readCredentialFile?: () => Promise<string | undefined>;
  } = {},
): ProviderAgentUsageLimitsReader {
  const now = options.now ?? Date.now;
  let cached: { readonly at: number; readonly result: ServerProviderUsageLimits } | undefined;

  async function readUncached(): Promise<ServerProviderUsageLimits> {
    const at = now();
    const checkedAt = DateTime.formatIso(DateTime.makeUnsafe(at));
    const key =
      environment.Z_AI_API_KEY?.trim() ||
      (await (options.readCredentialFile ?? (() => readCredentialFile(environment)))());
    if (!key) {
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "unsupported",
        message: "Set Z_AI_API_KEY or run glm-acp-agent --setup to see GLM usage limits.",
      });
    }
    const url = quotaUrl(environment.ACP_GLM_BASE_URL);
    if (url === undefined) {
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "unsupported",
        message: "GLM usage can be read only for Z.AI's own API hosts.",
      });
    }
    try {
      // Z.AI's monitor endpoint expects the raw key in Authorization, unlike its OpenAI-compatible API.
      const response = await (options.fetch ?? fetch)(url, {
        method: "GET",
        redirect: "error",
        signal: AbortSignal.timeout(5_000),
        headers: {
          Authorization: key,
          Accept: "application/json",
          "Accept-Language": "en-US,en",
          "Content-Type": "application/json",
        },
      });
      if (!response.ok) throw new Error("GLM quota read failed");
      const decoded = decodeQuotaResponse(await response.json());
      if (decoded.success === false || (decoded.code !== undefined && decoded.code !== 200)) {
        return makeUnavailableUsageLimits({
          checkedAt,
          reason: "unsupported",
          message: "Z.AI rejected the GLM credential. Sign in again to see usage limits.",
        });
      }
      const result = quotaResponseToLimits({
        response: decoded,
        checkedAt,
        credentialFingerprint: NodeCrypto.createHash("sha256")
          .update(`glm-credential\0${key}`)
          .digest("hex"),
      });
      cached = { at, result };
      return result;
    } catch {
      return (
        cached?.result ??
        makeUnavailableUsageLimits({
          checkedAt,
          reason: "probeFailed",
          message: "GLM usage could not be read.",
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
