// @effect-diagnostics nodeBuiltinImport:off -- node:sqlite has no Effect API, so the scan stats and reads Devin's database synchronously beside it.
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

import type { DevinSettings } from "../settings.ts";

/**
 * The rate-table name for a Devin model id: effort and speed suffixes come off, and a
 * dashed GPT minor version (`gpt-6-2`) becomes the dotted one the rate table uses.
 */
export function devinRateModel(model: string): string {
  if (!/^(?:claude-|gpt-|gemini-|swe-|fusion-)/.test(model)) return model;
  return model
    .replace(
      /(?:-(?:low|medium|high|xhigh|max|ultra|fast|ultrafast|turbo|thinking|lightning))+$/,
      "",
    )
    .replace(/^(gpt-\d+)-(\d{1,2})(?=-|$)/, "$1.$2");
}

function parseTimestampMs(value: unknown): number | null {
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : parsed;
  }
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    // Devin's node timestamps are seconds; millisecond values remain valid input for fixtures.
    return value < 10_000_000_000 ? Math.round(value * 1000) : Math.round(value);
  }
  return null;
}

interface DevinUsageRow {
  readonly sessionId: unknown;
  readonly sessionModel: unknown;
  readonly rowId: number;
  readonly id: unknown;
  readonly requestId: unknown;
  readonly createdAt: unknown;
  readonly nodeCreatedAt: unknown;
  readonly model: unknown;
  readonly input: unknown;
  readonly output: unknown;
  readonly cacheRead: unknown;
  readonly cacheWrite: unknown;
  readonly cacheWrite5m: unknown;
  readonly cacheWrite1h: unknown;
  readonly reasoning: unknown;
  readonly cost: unknown;
}

function devinUsageRowToRecord(row: DevinUsageRow): UsageRecord | null {
  const sessionId = typeof row.sessionId === "string" ? row.sessionId : "";
  const timestampMs = parseTimestampMs(row.createdAt) ?? parseTimestampMs(row.nodeCreatedAt);
  const generationModel = typeof row.model === "string" ? row.model.trim() : "";
  const sessionModel = typeof row.sessionModel === "string" ? row.sessionModel.trim() : "";
  const model = generationModel || sessionModel || "unknown";
  if (!sessionId || timestampMs === null) return null;
  const reasoningTokens = tokenCount(row.reasoning);
  const cacheCreation1hTokens = tokenCount(row.cacheWrite1h);
  const reportedCostUsd =
    typeof row.cost === "number" && Number.isFinite(row.cost) && row.cost >= 0 ? row.cost : null;
  const totals = {
    // input_tokens excludes cache reads and writes (context_input_tokens includes both).
    uncachedInputTokens: tokenCount(row.input),
    cachedInputTokens: tokenCount(row.cacheRead),
    cacheCreationTokens: Math.max(
      tokenCount(row.cacheWrite),
      tokenCount(row.cacheWrite5m) + cacheCreation1hTokens,
    ),
    // reasoning_tokens is part of output_tokens, so it only raises an under-reported output.
    outputTokens: Math.max(tokenCount(row.output), reasoningTokens),
    reasoningTokens,
  };
  // Any positive channel keeps the row: input-only and cache-only rows are real spend.
  if (totalTokens(totals) === 0 && reportedCostUsd === null) return null;
  const requestId = typeof row.requestId === "string" && row.requestId.trim();
  const messageId = typeof row.id === "string" && row.id.trim();
  const key = requestId
    ? ["request", requestId]
    : messageId
      ? ["message", messageId]
      : ["row", row.rowId];
  const rateModel = devinRateModel(model);
  return {
    provider: "devin",
    timestampMs,
    model,
    ...(rateModel !== model ? { rateModel } : {}),
    sessionId,
    totals,
    ...(cacheCreation1hTokens > 0 ? { cacheCreation1hTokens } : {}),
    reportedCostUsd,
    speed: "standard",
    dedupeKey: `devin:${JSON.stringify([sessionId, ...key])}`,
  };
}

/** Read one snapshot of Devin's local CLI database strictly read-only. */
export function readDevinUsageDatabase(databasePath: string, cutoffMs = 0): readonly UsageRecord[] {
  const database = new NodeSqlite.DatabaseSync(databasePath, { readOnly: true });
  try {
    database.exec("PRAGMA busy_timeout = 100");
    const metric = (name: string) => `json_extract(chat_message, '$.metadata.metrics.${name}')`;
    const rows = database
      .prepare(
        `SELECT message_nodes.session_id AS sessionId,
           sessions.model AS sessionModel,
           message_nodes.row_id AS rowId,
           json_extract(chat_message, '$.message_id') AS id,
           json_extract(chat_message, '$.metadata.request_id') AS requestId,
           json_extract(chat_message, '$.metadata.created_at') AS createdAt,
           message_nodes.created_at AS nodeCreatedAt,
           json_extract(chat_message, '$.metadata.generation_model') AS model,
           ${metric("input_tokens")} AS input,
           ${metric("output_tokens")} AS output,
           ${metric("cache_read_tokens")} AS cacheRead,
           COALESCE(${metric("cache_creation_tokens")},
             ${metric("cache_creation_input_tokens")}) AS cacheWrite,
           COALESCE(${metric("cache_creation_5m_tokens")},
             ${metric("cache_creation.ephemeral_5m_input_tokens")}) AS cacheWrite5m,
           COALESCE(${metric("cache_creation_1h_tokens")},
             ${metric("cache_creation.ephemeral_1h_input_tokens")}) AS cacheWrite1h,
           ${metric("reasoning_tokens")} AS reasoning,
           ${metric("cost_usd")} AS cost
         FROM message_nodes
         LEFT JOIN sessions ON message_nodes.session_id = sessions.id
         WHERE CASE WHEN json_valid(chat_message) THEN
           json_type(chat_message, '$.metadata.metrics') = 'object'
           AND COALESCE(
             unixepoch(json_extract(chat_message, '$.metadata.created_at'), 'subsec') * 1000,
             CASE WHEN message_nodes.created_at < 10000000000
               THEN message_nodes.created_at * 1000 ELSE message_nodes.created_at END
           ) >= ?
         END
         ORDER BY message_nodes.row_id DESC`,
      )
      .iterate(Math.max(0, Math.floor(cutoffMs))) as unknown as Iterable<DevinUsageRow>;
    const seen = new Set<string>();
    const records: UsageRecord[] = [];
    for (const row of rows) {
      const record = devinUsageRowToRecord(row);
      if (record === null) continue;
      if (record.dedupeKey !== null) {
        if (seen.has(record.dedupeKey)) continue;
        seen.add(record.dedupeKey);
      }
      records.push(record);
    }
    return records.reverse();
  } finally {
    database.close();
  }
}

const databaseCache = new Map<
  string,
  { stamp: string; cutoffMs: number; records: readonly UsageRecord[] }
>();

export function readDevinUsageDatabaseCached(
  databasePath: string,
  cutoffMs = 0,
): readonly UsageRecord[] {
  const stat = NodeFS.statSync(databasePath);
  // Live Devin writes usually land in the WAL before the main database file changes.
  let walStamp = "none";
  try {
    const wal = NodeFS.statSync(`${databasePath}-wal`);
    walStamp = `${wal.mtimeMs}:${wal.ctimeMs}:${wal.size}`;
  } catch {}
  const stamp = `${stat.dev}:${stat.ino}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}:${walStamp}`;
  const cached = databaseCache.get(databasePath);
  if (cached?.stamp === stamp && cached.cutoffMs <= cutoffMs) return cached.records;
  const records = readDevinUsageDatabase(databasePath, cutoffMs);
  databaseCache.set(databasePath, { stamp, cutoffMs, records });
  return records;
}

/** Test hook: database files are host-global, so cached entries must not leak between fixtures. */
export function clearDevinUsageDatabaseCache(): void {
  databaseCache.clear();
}

/** `sessions.db` under DEVIN_SESSIONS_DIR, else DEVIN_DATA_DIR/cli, else XDG_DATA_HOME/devin/cli. */
function devinUsageDatabasePath(environment: NodeJS.ProcessEnv, home: string): string {
  const dataHome = environment.XDG_DATA_HOME || NodePath.join(home, ".local", "share");
  const dataDir = environment.DEVIN_DATA_DIR || NodePath.join(dataHome, "devin");
  const sessionsDir = environment.DEVIN_SESSIONS_DIR || NodePath.join(dataDir, "cli");
  return NodePath.resolve(sessionsDir, "sessions.db");
}

export const devinUsageReader: ProviderUsageReader<DevinSettings, never> = {
  kind: "scan",
  provider: "devin",
  rateModel: devinRateModel,
  scan: Effect.fn("devinUsageReader.scan")(function* (input) {
    const fallbackHome = yield* HostProcess.HomeDirectory;
    const hostEnvironment = yield* HostProcess.Environment;
    // The host's own Devin history counts even when no configured instance points at it.
    const databases = new Map<string, { home: string; configured: boolean }>([
      [
        devinUsageDatabasePath(hostEnvironment, fallbackHome),
        { home: fallbackHome, configured: false },
      ],
    ]);
    for (const instance of input.instances) {
      const home = instance.environment.HOME || instance.environment.USERPROFILE || fallbackHome;
      const databasePath = devinUsageDatabasePath(instance.environment, home);
      const existing = databases.get(databasePath);
      databases.set(databasePath, {
        home: existing?.home ?? home,
        configured: (existing?.configured ?? false) || instance.configured,
      });
    }
    const cutoff = Math.max(input.windowStartMs, input.retentionCutoffMs);
    return [...databases].flatMap(([databasePath, { home, configured }]): ProviderUsageScan[] => {
      const databaseDir = NodePath.dirname(databasePath);
      // UsageService resolves every scan directory's volume even when the database is absent.
      const dir = NodeFS.existsSync(databaseDir)
        ? databaseDir
        : NodeFS.existsSync(home)
          ? home
          : NodePath.parse(home).root;
      try {
        const records = readDevinUsageDatabaseCached(databasePath, cutoff);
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
                  message: "Devin's local usage database could not be read.",
                }),
          },
        ];
      }
    });
  }),
};
