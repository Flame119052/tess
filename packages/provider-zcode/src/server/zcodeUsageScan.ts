// @effect-diagnostics nodeBuiltinImport:off -- node:sqlite has no Effect API; reads stay short and read-only.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import type {
  ProviderUsageReader,
  ProviderUsageScan,
  UsageRecord,
} from "@t3tools/provider-core/server/usage";
import { tokenCount, totalTokens } from "@t3tools/provider-core/server/usage";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

import type { ZCodeSettings } from "../settings.ts";

const START_PLAN_PREFIX = "builtin:zai-start-plan\\";
const RATE_MODELS = new Set(["glm-5.4", "glm-5.3", "glm-5.3-flash", "glm-5.2", "glm-5-turbo"]);

/** Normalize only the Start Plan models T3 knows how to price; unknown ids stay unpriced. */
export function zcodeRateModel(model: string): string {
  const stripped = model.startsWith(START_PLAN_PREFIX)
    ? model.slice(START_PLAN_PREFIX.length)
    : model;
  const normalized = stripped.toLowerCase();
  return RATE_MODELS.has(normalized) ? normalized : model;
}

function parseTimestampMs(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  // ZCode writes epoch milliseconds; tolerate seconds fixtures and older rows.
  return value < 10_000_000_000 ? Math.round(value * 1000) : Math.round(value);
}

interface ZCodeUsageRow {
  readonly id: unknown;
  readonly session_id: unknown;
  readonly model_id: unknown;
  readonly started_at: unknown;
  readonly completed_at: unknown;
  readonly input_tokens: unknown;
  readonly output_tokens: unknown;
  readonly reasoning_tokens: unknown;
  readonly cache_creation_input_tokens: unknown;
  readonly cache_read_input_tokens: unknown;
}

export function zcodeUsageRowToRecord(row: ZCodeUsageRow): UsageRecord | null {
  const id = typeof row.id === "string" ? row.id : "";
  const sessionId = typeof row.session_id === "string" ? row.session_id : "";
  const model =
    typeof row.model_id === "string" && row.model_id.trim() ? row.model_id.trim() : "unknown";
  const timestampMs = parseTimestampMs(row.completed_at) ?? parseTimestampMs(row.started_at);
  if (!id || !sessionId || timestampMs === null) return null;
  const cachedInputTokens = tokenCount(row.cache_read_input_tokens);
  const cacheCreationTokens = tokenCount(row.cache_creation_input_tokens);
  // Verified against the live ZCode database: input_tokens already includes cache reads.
  const uncachedInputTokens = Math.max(
    0,
    tokenCount(row.input_tokens) - cachedInputTokens - cacheCreationTokens,
  );
  const reasoningTokens = tokenCount(row.reasoning_tokens);
  const totals = {
    uncachedInputTokens,
    cachedInputTokens,
    cacheCreationTokens,
    outputTokens: Math.max(tokenCount(row.output_tokens), reasoningTokens),
    reasoningTokens,
  };
  // Zero-token rows are failed retries or cancelled setup work; partial positive rows are real spend.
  if (totalTokens(totals) === 0) return null;
  const rateModel = zcodeRateModel(model);
  return {
    provider: "zcode",
    timestampMs,
    model,
    ...(rateModel !== model ? { rateModel } : {}),
    sessionId,
    totals,
    reportedCostUsd: null,
    speed: "standard",
    dedupeKey: `zcode:${id}`,
  };
}

/** Read one snapshot of ZCode's local CLI database strictly read-only. */
export function readZCodeUsageDatabase(databasePath: string, cutoffMs = 0): readonly UsageRecord[] {
  const database = new NodeSqlite.DatabaseSync(databasePath, { readOnly: true });
  try {
    database.exec("PRAGMA busy_timeout = 100");
    const rows = database
      .prepare(
        `SELECT id, session_id, model_id, started_at, completed_at,
           input_tokens, output_tokens, reasoning_tokens,
           cache_creation_input_tokens, cache_read_input_tokens
         FROM model_usage
         WHERE COALESCE(completed_at, started_at) >= ?
         ORDER BY COALESCE(completed_at, started_at) ASC`,
      )
      .iterate(Math.max(0, Math.floor(cutoffMs))) as unknown as Iterable<ZCodeUsageRow>;
    const seen = new Set<string>();
    const records: UsageRecord[] = [];
    for (const row of rows) {
      const record = zcodeUsageRowToRecord(row);
      if (record === null) continue;
      if (seen.has(record.dedupeKey!)) continue;
      seen.add(record.dedupeKey!);
      records.push(record);
    }
    return records;
  } finally {
    database.close();
  }
}

const databaseCache = new Map<string, { stamp: string; records: readonly UsageRecord[] }>();

export function readZCodeUsageDatabaseCached(
  databasePath: string,
  cutoffMs = 0,
): readonly UsageRecord[] {
  const stat = NodeFS.statSync(databasePath);
  // Live ZCode writes usually land in the WAL before the main database file changes.
  let walStamp = "none";
  try {
    const wal = NodeFS.statSync(`${databasePath}-wal`);
    walStamp = `${wal.mtimeMs}:${wal.ctimeMs}:${wal.size}`;
  } catch {}
  const stamp = `${stat.dev}:${stat.ino}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}:${walStamp}`;
  const cutoff = Math.max(0, Math.floor(cutoffMs));
  const cached = databaseCache.get(databasePath);
  if (cached?.stamp === stamp) {
    return cached.records.filter((record) => record.timestampMs >= cutoff);
  }
  // Cache the broad snapshot so a later, larger cutoff cannot reuse rows that were
  // filtered out by an earlier smaller cutoff.
  const records = readZCodeUsageDatabase(databasePath, 0);
  databaseCache.set(databasePath, { stamp, records });
  return records.filter((record) => record.timestampMs >= cutoff);
}

/** Test hook: database files are host-global, so cached entries must not leak between fixtures. */
export function clearZCodeUsageDatabaseCache(): void {
  databaseCache.clear();
}

export function zcodeUsageDatabasePath(environment: NodeJS.ProcessEnv, home: string): string {
  return NodePath.resolve(
    environment.ZCODE_HOME || NodePath.join(home, ".zcode"),
    "cli",
    "db",
    "db.sqlite",
  );
}

export const zcodeUsageReader: ProviderUsageReader<ZCodeSettings, never> = {
  kind: "scan",
  provider: "zcode",
  rateModel: zcodeRateModel,
  scan: Effect.fn("zcodeUsageReader.scan")(function* (input) {
    const fallbackHome = yield* HostProcess.HomeDirectory;
    const hostEnvironment = yield* HostProcess.Environment;
    const databases = new Map<string, { home: string; configured: boolean }>([
      [
        zcodeUsageDatabasePath(hostEnvironment, fallbackHome),
        { home: fallbackHome, configured: false },
      ],
    ]);
    for (const instance of input.instances) {
      const home = instance.environment.HOME || instance.environment.USERPROFILE || fallbackHome;
      const databasePath = zcodeUsageDatabasePath(instance.environment, home);
      const existing = databases.get(databasePath);
      databases.set(databasePath, {
        home: existing?.home ?? home,
        configured: (existing?.configured ?? false) || instance.configured,
      });
    }
    const cutoff = Math.max(input.windowStartMs, input.retentionCutoffMs);
    return [...databases].flatMap(([databasePath, { home, configured }]): ProviderUsageScan[] => {
      const databaseDir = NodePath.dirname(databasePath);
      const dir = NodeFS.existsSync(databaseDir)
        ? databaseDir
        : NodeFS.existsSync(home)
          ? home
          : NodePath.parse(home).root;
      try {
        const records = readZCodeUsageDatabaseCached(databasePath, cutoff);
        return [
          {
            dir,
            files: [
              {
                path: databasePath,
                records: records.filter((record) => record.timestampMs >= cutoff),
              },
            ],
          },
        ];
      } catch (error) {
        const missing =
          typeof error === "object" &&
          error !== null &&
          "code" in error &&
          (error.code === "ENOENT" || error.code === "ENOTDIR");
        if (missing && !configured) return [];
        return [
          {
            dir,
            files: null,
            ...(missing
              ? {}
              : {
                  status: "partial" as const,
                  message: "ZCode's local usage database could not be read.",
                }),
          },
        ];
      }
    });
  }),
};
