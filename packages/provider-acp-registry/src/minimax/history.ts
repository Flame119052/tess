import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  tokenCount,
  totalTokens,
  type ProviderUsageReader,
  type UsageRecord,
} from "@t3tools/provider-core/server/usage";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import type { MiniMaxCodeSettings } from "./settings.ts";

const USAGE_TABLE = "local_runtime_token_usage";

interface UsageRow {
  readonly id: unknown;
  readonly session_id: unknown;
  readonly model: unknown;
  readonly ts: unknown;
  readonly input_tokens: unknown;
  readonly output_tokens: unknown;
  readonly reasoning_tokens: unknown;
  readonly cache_read_tokens: unknown;
  readonly cache_write_tokens: unknown;
  readonly cost_usd: unknown;
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/**
 * One stored fact from mcode's `local_runtime_token_usage` table. mcode
 * stores uncached input separately from cache counts and reports reasoning
 * outside its total formula (input + output + cache read + cache write), so
 * the columns map onto Tess totals without adding or removing tokens.
 */
export function parseMiniMaxUsageRow(row: UsageRow, database: string): UsageRecord | null {
  const model = text(row.model).trim();
  const timestampMs =
    typeof row.ts === "number" && Number.isFinite(row.ts) && row.ts > 0 ? row.ts : null;
  if (!model || timestampMs === null) return null;
  const totals = {
    uncachedInputTokens: tokenCount(row.input_tokens),
    cachedInputTokens: tokenCount(row.cache_read_tokens),
    cacheCreationTokens: tokenCount(row.cache_write_tokens),
    outputTokens: tokenCount(row.output_tokens),
    reasoningTokens: tokenCount(row.reasoning_tokens),
  };
  if (totalTokens(totals) === 0) return null;
  return {
    provider: "minimax",
    timestampMs,
    model,
    sessionId: text(row.session_id),
    totals,
    reportedCostUsd:
      typeof row.cost_usd === "number" && Number.isFinite(row.cost_usd) && row.cost_usd > 0
        ? row.cost_usd
        : null,
    speed: "standard",
    dedupeKey:
      typeof row.id === "number" && Number.isFinite(row.id)
        ? `minimax:${database}:${Math.trunc(row.id)}`
        : null,
  };
}

export type MiniMaxUsageReaderEnv = FileSystem.FileSystem | Path.Path;

interface CachedHistory {
  readonly stamp: string;
  readonly coveredSinceMs: number;
  readonly records: readonly UsageRecord[];
}

function stampOf(info: {
  readonly size: unknown;
  readonly mtime: Option.Option<{ readonly getTime: () => number }>;
}): string {
  const mtimeMs = Option.match(info.mtime, {
    onNone: () => -1,
    onSome: (mtime) => mtime.getTime(),
  });
  return `${info.size}:${mtimeMs}`;
}

// mcode records token counts in the runtime database. Read only those
// columns, never its raw account or conversation payloads.
export function makeMiniMaxUsageReader(
  home: string,
): ProviderUsageReader<MiniMaxCodeSettings, MiniMaxUsageReaderEnv> {
  let cache: CachedHistory | undefined;

  const scan = Effect.fn("MiniMaxUsageReader.scan")(function* (input: {
    readonly windowStartMs: number;
    readonly retentionCutoffMs: number;
    readonly fromMemory?: boolean | undefined;
  }) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = path.join(home, "v2", "sqlite");
    const dbPath = path.join(dir, "runtime-state.sqlite");
    const sinceMs = Math.max(input.windowStartMs, input.retentionCutoffMs);
    const cachedEntry = (records: readonly UsageRecord[]) => ({
      dir,
      files: [
        {
          path: dbPath,
          records: records.filter((record) => record.timestampMs >= sinceMs),
        },
      ],
      status: "ok" as const,
    });

    if (input.fromMemory === true && cache !== undefined && cache.coveredSinceMs <= sinceMs) {
      return [cachedEntry(cache.records)];
    }

    const stampOne = (target: string) =>
      fileSystem.stat(target).pipe(
        Effect.map(stampOf),
        Effect.catchCause(() => Effect.succeed("absent")),
      );
    const dbInfo = yield* fileSystem.stat(dbPath).pipe(Effect.exit);
    if (dbInfo._tag === "Failure") {
      cache = undefined;
      return [{ dir, files: null, status: "missing" as const }];
    }
    const stamp = `${stampOf(dbInfo.value)}|${yield* stampOne(`${dbPath}-wal`)}`;

    if (cache !== undefined && cache.stamp === stamp && cache.coveredSinceMs <= sinceMs) {
      return [cachedEntry(cache.records)];
    }

    cache = undefined;
    let missingTable = false;
    let failed = false;
    const records: UsageRecord[] = [];
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql.unsafe<UsageRow>(
        `SELECT id, session_id, model, ts, input_tokens, output_tokens,
                reasoning_tokens, cache_read_tokens, cache_write_tokens, cost_usd
           FROM ${USAGE_TABLE}
           WHERE ts >= ?
           ORDER BY ts ASC, id ASC`,
        [input.retentionCutoffMs],
      );
      for (const row of rows) {
        const record = parseMiniMaxUsageRow(row, dbPath);
        if (record !== null) records.push(record);
      }
    }).pipe(
      (read) => Effect.flatMap(SqlClient.SqlClient, (sql) => sql.withTransaction(read)),
      NodeSqliteClient.readOnly,
      Effect.provide(
        NodeSqliteClient.layer({ filename: dbPath, readonly: true, readerWorker: true }),
      ),
      Effect.catchTags({
        SqlError: (cause) => {
          const message = cause instanceof Error ? cause.message : String(cause);
          if (message.includes("no such table")) {
            missingTable = true;
          } else {
            failed = true;
          }
          return Effect.void;
        },
      }),
    );

    if (missingTable) {
      return [{ dir, files: null, status: "missing" as const }];
    }
    if (failed) {
      return [
        {
          dir,
          files: [{ path: dbPath, records: [] }],
          status: "partial" as const,
          message: "MiniMax Code usage history could not be read.",
        },
      ];
    }

    cache = { stamp, coveredSinceMs: input.retentionCutoffMs, records };
    return [cachedEntry(records)];
  });

  return {
    kind: "scan",
    provider: "minimax",
    scan: ({ windowStartMs, retentionCutoffMs, fromMemory }) =>
      scan({ windowStartMs, retentionCutoffMs, fromMemory }),
  };
}

const readers = new Map<string, ReturnType<typeof makeMiniMaxUsageReader>>();
export const miniMaxUsageReader: ProviderUsageReader<MiniMaxCodeSettings, MiniMaxUsageReaderEnv> = {
  kind: "scan",
  provider: "minimax",
  scan: Effect.fn("MiniMaxUsage.scan")(function* (input) {
    const path = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const home = yield* HostProcess.HomeDirectory;
    const roots = new Set<string>();
    for (const instance of input.instances) {
      const env = instance.environment;
      const accountHome = env["HOME"]?.trim() || env["USERPROFILE"]?.trim() || home;
      const override = env["MINIMAX_DATA_DIR"]?.trim() || env["MAVIS_DATA_DIR"]?.trim();
      const profile = env["MINIMAX_PROFILE"] || "default";
      if (
        !override &&
        (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(profile) ||
          profile.includes("..") ||
          profile.endsWith("."))
      )
        continue;
      const root = override
        ? expandHomePath(override, accountHome)
        : path.join(accountHome, profile === "default" ? ".minimax" : `.minimax-${profile}`);
      if (!path.isAbsolute(root)) continue;
      roots.add(yield* fs.realPath(root).pipe(Effect.orElseSucceed(() => path.normalize(root))));
    }
    const scans = [];
    for (const root of roots) {
      const reader = readers.get(root) ?? makeMiniMaxUsageReader(root);
      readers.set(root, reader);
      if (reader.kind === "scan") scans.push(...(yield* reader.scan(input)));
    }
    return scans;
  }),
};
