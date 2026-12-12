// oxlint-disable effecttsgo/node-builtin-import -- node:sqlite runs inside the worker because it has no Effect API.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeWorkerThreads from "node:worker_threads";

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

export interface DevinUsageRow {
  readonly rowId: number;
  readonly sessionId?: unknown;
  readonly sessionModel?: unknown;
  readonly id?: unknown;
  readonly requestId?: unknown;
  readonly createdAt?: unknown;
  readonly nodeCreatedAt?: unknown;
  readonly model?: unknown;
  readonly input?: unknown;
  readonly output?: unknown;
  readonly cacheRead?: unknown;
  readonly cacheWrite?: unknown;
  readonly cacheWrite5m?: unknown;
  readonly cacheWrite1h?: unknown;
  readonly reasoning?: unknown;
  readonly cost?: unknown;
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
    speed: model.endsWith("-lightning") ? "ultrafast" : "standard",
    dedupeKey: `devin:${JSON.stringify([sessionId, ...key])}`,
  };
}

/** Partial copies share a billed message's key: keep each token channel's maximum and cost. */
function mergeDevinUsageCopies(held: UsageRecord, copy: UsageRecord): UsageRecord {
  const a = held.totals;
  const b = copy.totals;
  const reportedCostUsd =
    held.reportedCostUsd === null || copy.reportedCostUsd === null
      ? (held.reportedCostUsd ?? copy.reportedCostUsd)
      : Math.max(held.reportedCostUsd, copy.reportedCostUsd);
  const cacheCreation1hTokens = Math.max(
    held.cacheCreation1hTokens ?? 0,
    copy.cacheCreation1hTokens ?? 0,
  );
  return {
    ...held,
    ...(cacheCreation1hTokens > 0 ? { cacheCreation1hTokens } : {}),
    totals: {
      uncachedInputTokens: Math.max(a.uncachedInputTokens, b.uncachedInputTokens),
      cachedInputTokens: Math.max(a.cachedInputTokens, b.cachedInputTokens),
      cacheCreationTokens: Math.max(a.cacheCreationTokens, b.cacheCreationTokens),
      outputTokens: Math.max(a.outputTokens, b.outputTokens),
      reasoningTokens: Math.max(a.reasoningTokens, b.reasoningTokens),
    },
    reportedCostUsd,
  };
}

function devinUsageRowsToRecords(rows: readonly DevinUsageRow[]): readonly UsageRecord[] {
  const kept: UsageRecord[] = [];
  const firstIndex = new Map<string, number>();
  for (const row of rows) {
    const record = devinUsageRowToRecord(row);
    if (record === null) continue;
    if (record.dedupeKey !== null) {
      const index = firstIndex.get(record.dedupeKey);
      if (index !== undefined) {
        const held = kept[index];
        if (held !== undefined) kept[index] = mergeDevinUsageCopies(held, record);
        continue;
      }
      firstIndex.set(record.dedupeKey, kept.length);
    }
    kept.push(record);
  }
  return kept.reverse();
}

const metric = (name: string) => `json_extract(chat_message, '$.metadata.metrics.${name}')`;
const DEVIN_USAGE_SQL = `SELECT message_nodes.session_id AS sessionId,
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
 ORDER BY message_nodes.row_id DESC`;

// Devin's database can be several gigabytes. The eval'd source keeps SQLite off the server event
// loop in development and in the packaged Electron app.
const scanWorkerSource = `
const { parentPort, workerData } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");
const database = new DatabaseSync(workerData.databasePath, { readOnly: true });
try {
  database.exec("PRAGMA busy_timeout = 100");
  const rows = [];
  for (const row of database.prepare(workerData.sql).iterate(workerData.cutoffMs)) {
    rows.push(row);
  }
  parentPort.postMessage({ rows });
} finally {
  database.close();
}
`;

export interface DevinUsageWorkerResult {
  readonly rows: readonly DevinUsageRow[];
}

interface DevinUsageWorkerHandle {
  readonly result: Promise<DevinUsageWorkerResult>;
  readonly terminate: () => Promise<number>;
}

type StartDevinUsageWorker = (input: {
  readonly databasePath: string;
  readonly cutoffMs: number;
}) => DevinUsageWorkerHandle;

function parseWorkerRow(value: unknown): DevinUsageRow {
  if (typeof value !== "object" || value === null || !("rowId" in value)) {
    throw new Error("Devin usage worker returned a row without a row id.");
  }
  const rowId = value.rowId;
  if (typeof rowId !== "number" || !Number.isFinite(rowId) || rowId < 0) {
    throw new Error("Devin usage worker returned an invalid row id.");
  }
  return { ...value, rowId };
}

function parseWorkerResult(message: unknown): DevinUsageWorkerResult {
  if (typeof message !== "object" || message === null) {
    throw new Error("Devin usage worker returned no result.");
  }
  if (!("rows" in message) || !Array.isArray(message.rows)) {
    throw new Error("Devin usage worker returned no rows.");
  }
  return { rows: message.rows.map(parseWorkerRow) };
}

function startDevinUsageWorker(input: {
  readonly databasePath: string;
  readonly cutoffMs: number;
}): DevinUsageWorkerHandle {
  const worker = new NodeWorkerThreads.Worker(scanWorkerSource, {
    eval: true,
    workerData: {
      databasePath: input.databasePath,
      cutoffMs: Math.max(0, Math.floor(input.cutoffMs)),
      sql: DEVIN_USAGE_SQL,
    },
  });
  let settled = false;
  const result = new Promise<DevinUsageWorkerResult>((resolve, reject) => {
    worker.once("message", (message) => {
      settled = true;
      try {
        resolve(parseWorkerResult(message));
      } catch (error) {
        reject(error);
      }
    });
    worker.once("error", (error) => {
      settled = true;
      reject(error);
    });
    worker.once("exit", (code) => {
      if (settled) return;
      settled = true;
      reject(new Error(`Devin usage scan worker exited with ${code}`));
    });
  });
  return { result, terminate: () => worker.terminate() };
}

/** Read one snapshot of Devin's local CLI database strictly read-only. */
export async function readDevinUsageDatabase(
  databasePath: string,
  cutoffMs = 0,
): Promise<readonly UsageRecord[]> {
  const cutoff = Math.max(0, Math.floor(cutoffMs));
  const worker = startDevinUsageWorker({ databasePath, cutoffMs: cutoff });
  const result = await worker.result;
  return devinUsageRowsToRecords(result.rows).filter((record) => record.timestampMs >= cutoff);
}

function asError(cause: unknown): Error {
  return cause instanceof Error ? cause : new Error(String(cause));
}

function databaseStamp(databasePath: string): string {
  const stat = NodeFS.statSync(databasePath);
  // Live Devin writes usually land in the WAL before the main database file changes.
  let walStamp = "none";
  try {
    const wal = NodeFS.statSync(`${databasePath}-wal`);
    walStamp = `${wal.mtimeMs}:${wal.ctimeMs}:${wal.size}`;
  } catch {}
  return `${stat.dev}:${stat.ino}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}:${walStamp}`;
}

interface CachedDevinUsageScan {
  readonly stamp: string;
  readonly scannedAtMs: number;
  readonly records: readonly UsageRecord[];
}

interface DevinUsageScanJob {
  waiters: number;
  readonly settled: () => boolean;
  readonly promise: Promise<CachedDevinUsageScan>;
  readonly terminateIfUnsettled: () => void;
}

interface DevinUsageCacheRead {
  readonly promise: Promise<readonly UsageRecord[]>;
  readonly cancel: () => void;
}

const DEFAULT_RESCAN_THROTTLE_MS = 5 * 60 * 1000;

export function makeDevinUsageScanCache(options?: {
  readonly now?: () => number;
  readonly rescanThrottleMs?: number;
  readonly startWorker?: StartDevinUsageWorker;
}) {
  const now = options?.now ?? Date.now;
  const rescanThrottleMs = options?.rescanThrottleMs ?? DEFAULT_RESCAN_THROTTLE_MS;
  const startWorker = options?.startWorker ?? startDevinUsageWorker;
  const databaseCache = new Map<string, CachedDevinUsageScan>();
  const inFlight = new Map<string, DevinUsageScanJob>();

  const releaseJob = (job: DevinUsageScanJob) => {
    job.waiters -= 1;
    if (job.waiters === 0) job.terminateIfUnsettled();
  };

  const acquireJob = (databasePath: string, stamp: string): DevinUsageScanJob => {
    const existing = inFlight.get(databasePath);
    if (existing !== undefined) {
      existing.waiters += 1;
      return existing;
    }

    const worker = startWorker({ databasePath, cutoffMs: 0 });
    let settled = false;
    const promise = worker.result
      .then((result) => {
        const scan: CachedDevinUsageScan = {
          stamp,
          scannedAtMs: now(),
          records: devinUsageRowsToRecords(result.rows),
        };
        databaseCache.set(databasePath, scan);
        return scan;
      })
      .then(
        (scan) => {
          settled = true;
          return scan;
        },
        (error) => {
          settled = true;
          throw error;
        },
      );
    const job: DevinUsageScanJob = {
      waiters: 1,
      settled: () => settled,
      promise,
      terminateIfUnsettled: () => {
        if (settled) return;
        // Termination waits for SQLite's current step, so the next reader must not join this job.
        if (inFlight.get(databasePath) === job) inFlight.delete(databasePath);
        void worker.terminate().catch(() => {});
      },
    };
    inFlight.set(databasePath, job);
    const remove = () => {
      if (inFlight.get(databasePath) === job) inFlight.delete(databasePath);
    };
    promise.then(remove, remove);
    return job;
  };

  const filterCutoff = (records: readonly UsageRecord[], cutoffMs: number) =>
    records.filter((record) => record.timestampMs >= cutoffMs);

  const startRead = (databasePath: string, cutoffMs = 0): DevinUsageCacheRead => {
    const cutoff = Math.max(0, Math.floor(cutoffMs));
    let job: DevinUsageScanJob;
    try {
      const stamp = databaseStamp(databasePath);
      const cached = databaseCache.get(databasePath);
      if (
        cached !== undefined &&
        (cached.stamp === stamp || now() - cached.scannedAtMs < rescanThrottleMs)
      ) {
        return {
          promise: Promise.resolve(filterCutoff(cached.records, cutoff)),
          cancel: () => {},
        };
      }
      job = acquireJob(databasePath, stamp);
    } catch (error) {
      return { promise: Promise.reject(asError(error)), cancel: () => {} };
    }

    let completed = false;
    const release = () => {
      if (completed) return;
      completed = true;
      releaseJob(job);
    };
    const promise = new Promise<readonly UsageRecord[]>((resolve, reject) => {
      job.promise.then(
        (scan) => {
          if (completed) return;
          release();
          resolve(filterCutoff(scan.records, cutoff));
        },
        (error) => {
          if (completed) return;
          release();
          reject(asError(error));
        },
      );
    });
    return { promise, cancel: release };
  };

  return {
    startRead,
    clear: () => databaseCache.clear(),
  };
}

const defaultScanCache = makeDevinUsageScanCache();

/** Test hook: database files are host-global, so cached entries must not leak between fixtures. */
export function clearDevinUsageDatabaseCache(): void {
  defaultScanCache.clear();
}

/** `sessions.db` under DEVIN_SESSIONS_DIR, else DEVIN_DATA_DIR/cli, else XDG_DATA_HOME/devin/cli. */
function devinUsageDatabasePath(environment: NodeJS.ProcessEnv, home: string): string {
  const dataHome = environment.XDG_DATA_HOME || NodePath.join(home, ".local", "share");
  const dataDir = environment.DEVIN_DATA_DIR || NodePath.join(dataHome, "devin");
  const sessionsDir = environment.DEVIN_SESSIONS_DIR || NodePath.join(dataDir, "cli");
  return NodePath.resolve(sessionsDir, "sessions.db");
}

function scanCachedDevinUsageDatabase(
  databasePath: string,
  cutoffMs: number,
): Effect.Effect<readonly UsageRecord[], Error> {
  return Effect.callback((resume) => {
    const read = defaultScanCache.startRead(databasePath, cutoffMs);
    read.promise.then(
      (records) => resume(Effect.succeed(records)),
      (error) => resume(Effect.fail(asError(error))),
    );
    return Effect.sync(() => read.cancel());
  });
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
    const scanned = yield* Effect.forEach(
      [...databases],
      ([databasePath, { home, configured }]) => {
        const databaseDir = NodePath.dirname(databasePath);
        // UsageService resolves every scan directory's volume even when the database is absent.
        const dir = NodeFS.existsSync(databaseDir)
          ? databaseDir
          : NodeFS.existsSync(home)
            ? home
            : NodePath.parse(home).root;
        return scanCachedDevinUsageDatabase(databasePath, cutoff).pipe(
          Effect.map((records): readonly ProviderUsageScan[] => [
            {
              dir,
              files: [
                {
                  path: databasePath,
                  records: records.filter((record) => record.timestampMs >= cutoff),
                },
              ],
            },
          ]),
          Effect.catch((error) => {
            const missing =
              typeof error === "object" &&
              error !== null &&
              "code" in error &&
              (error.code === "ENOENT" || error.code === "ENOTDIR");
            if (missing && !configured) return Effect.succeed([]);
            return Effect.succeed<readonly ProviderUsageScan[]>([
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
            ]);
          }),
        );
      },
    );
    return scanned.flat();
  }),
};
