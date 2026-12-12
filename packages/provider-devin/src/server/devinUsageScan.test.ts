// oxlint-disable effecttsgo/node-builtin-import -- Fixture SQLite files need synchronous host paths and WAL mtimes.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { afterEach, describe, expect, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS, ProviderInstanceId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import * as Effect from "effect/Effect";

import { DevinSettings } from "../settings.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  clearDevinUsageDatabaseCache,
  devinRateModel,
  devinUsageReader,
  makeDevinUsageScanCache,
  readDevinUsageDatabase,
} from "./devinUsageScan.ts";
import type { DevinUsageWorkerResult } from "./devinUsageScan.ts";

const scanReader = () =>
  devinUsageReader as Extract<typeof devinUsageReader, { readonly kind: "scan" }>;
const decodeDevinSettings = Schema.decodeSync(DevinSettings);
const devinTestConfig = () => decodeDevinSettings({});

const temporaryDirs: string[] = [];

function fixtureDatabase() {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "devin-usage-test-"));
  temporaryDirs.push(dir);
  const databasePath = NodePath.join(dir, "sessions.db");
  const database = new NodeSqlite.DatabaseSync(databasePath);
  database.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, model TEXT, last_activity_at INTEGER);
    CREATE TABLE message_nodes (
      row_id INTEGER PRIMARY KEY,
      session_id TEXT,
      created_at REAL,
      chat_message TEXT
    );
  `);
  return { database, databasePath };
}

function message(
  id: string,
  createdAt: string,
  model: string | null,
  metrics: Record<string, number>,
  requestId?: string,
) {
  return JSON.stringify({
    message_id: id,
    metadata: {
      created_at: createdAt,
      ...(requestId ? { request_id: requestId } : {}),
      ...(model === null ? {} : { generation_model: model }),
      metrics,
    },
  });
}

afterEach(() => {
  clearDevinUsageDatabaseCache();
  for (const dir of temporaryDirs.splice(0)) NodeFS.rmSync(dir, { recursive: true, force: true });
});

describe("readDevinUsageDatabase", () => {
  it("reads assistant token metrics with session model fallback", async () => {
    const { database, databasePath } = fixtureDatabase();
    database
      .prepare("INSERT INTO sessions (id, model, last_activity_at) VALUES (?, ?, ?)")
      .run("session-1", "swe-2.1-medium", 1);
    database
      .prepare("INSERT INTO message_nodes (session_id, created_at, chat_message) VALUES (?, ?, ?)")
      .run(
        "session-1",
        1_767_000_000,
        message("message-1", "2026-01-10T12:00:00.000Z", null, {
          input_tokens: 10,
          output_tokens: 20,
          cache_read_tokens: 30,
          cache_creation_tokens: 40,
        }),
      );
    database.close();

    expect(await readDevinUsageDatabase(databasePath)).toEqual([
      {
        provider: "devin",
        timestampMs: Date.parse("2026-01-10T12:00:00.000Z"),
        model: "swe-2.1-medium",
        rateModel: "swe-2.1",
        sessionId: "session-1",
        totals: {
          uncachedInputTokens: 10,
          cachedInputTokens: 30,
          cacheCreationTokens: 40,
          outputTokens: 20,
          reasoningTokens: 0,
        },
        reportedCostUsd: null,
        speed: "standard",
        dedupeKey: 'devin:["session-1","message","message-1"]',
      },
    ]);
  });

  it("retains input-only and cost-only records and classifies cache and reasoning tokens", async () => {
    const { database, databasePath } = fixtureDatabase();
    database.prepare("INSERT INTO sessions (id) VALUES (?)").run("session-1");
    const insert = database.prepare(
      "INSERT INTO message_nodes (session_id, created_at, chat_message) VALUES (?, ?, ?)",
    );
    insert.run(
      "session-1",
      1,
      message("input-only", "2026-01-10T12:00:00Z", null, {
        input_tokens: 12,
        cache_creation_5m_tokens: 2,
        cache_creation_1h_tokens: 3,
        cache_read_tokens: 7,
        context_input_tokens: 24,
      }),
    );
    insert.run(
      "session-1",
      2,
      message("reasoned", "2026-01-10T12:01:00Z", "example-model", {
        output_tokens: 20,
        reasoning_tokens: 8,
      }),
    );
    insert.run(
      "session-1",
      3,
      message("paid", "2026-01-10T12:02:00Z", "example-model", {
        cost_usd: 0.01,
      }),
    );
    database.close();
    expect(await readDevinUsageDatabase(databasePath)).toMatchObject([
      {
        model: "unknown",
        cacheCreation1hTokens: 3,
        totals: {
          uncachedInputTokens: 12,
          cachedInputTokens: 7,
          cacheCreationTokens: 5,
          outputTokens: 0,
          reasoningTokens: 0,
        },
      },
      { totals: { outputTokens: 20, reasoningTokens: 8 } },
      { reportedCostUsd: 0.01 },
    ]);
  });

  it("dedupes repeated message ids and skips zero-token records", async () => {
    const { database, databasePath } = fixtureDatabase();
    database
      .prepare("INSERT INTO sessions (id, model, last_activity_at) VALUES (?, ?, ?)")
      .run("session-1", "swe-2", 1);
    const insert = database.prepare(
      "INSERT INTO message_nodes (session_id, created_at, chat_message) VALUES (?, ?, ?)",
    );
    const metrics = {
      input_tokens: 1,
      output_tokens: 2,
      cache_read_tokens: 0,
      cache_creation_tokens: 0,
    };
    insert.run("session-1", 1, message("same", "2026-01-10T12:00:00.000Z", "swe-2", metrics));
    insert.run("session-1", 2, message("same", "2026-01-10T12:01:00.000Z", "swe-2", metrics));
    insert.run(
      "session-1",
      3,
      message("zero", "2026-01-10T12:02:00.000Z", "swe-2", {
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_creation_tokens: 0,
      }),
    );
    database.close();

    const records = await readDevinUsageDatabase(databasePath);
    expect(records).toHaveLength(1);
    expect(records[0]?.dedupeKey).toBe('devin:["session-1","message","same"]');
  });

  it("counts replayed requests once per session even when their message IDs change", async () => {
    const { database, databasePath } = fixtureDatabase();
    const insert = database.prepare(
      "INSERT INTO message_nodes (session_id, created_at, chat_message) VALUES (?, ?, ?)",
    );
    insert.run(
      "one",
      1,
      message("old", "2026-01-10T12:00:00Z", "gpt-6-2-astra-high", { input_tokens: 2 }, "request"),
    );
    insert.run(
      "one",
      2,
      message(
        "new",
        "2026-01-10T12:00:00Z",
        "gpt-6-2-astra-high",
        { input_tokens: 2, output_tokens: 3 },
        "request",
      ),
    );
    insert.run(
      "two",
      3,
      message(
        "new",
        "2026-01-10T12:00:00Z",
        "swe-2-1-max-lightning",
        { cache_read_tokens: 5 },
        "request",
      ),
    );
    database.close();

    expect(await readDevinUsageDatabase(databasePath)).toMatchObject([
      { sessionId: "one", rateModel: "gpt-6.2-astra", totals: { outputTokens: 3 } },
      {
        sessionId: "two",
        rateModel: "swe-2-1",
        speed: "ultrafast",
        totals: { cachedInputTokens: 5 },
      },
    ]);
    expect(devinRateModel("swe-2-max-lightning")).toBe("swe-2");
    expect(devinRateModel("claude-fable-5-2-xhigh")).toBe("claude-fable-5-2");
    expect(devinRateModel("gemini-4-neon-xhigh")).toBe("gemini-4-neon");
  });

  it("keeps richer usage when a later replay of the same request is thinner", async () => {
    const { database, databasePath } = fixtureDatabase();
    const insert = database.prepare(
      "INSERT INTO message_nodes (session_id, created_at, chat_message) VALUES (?, ?, ?)",
    );
    insert.run(
      "one",
      1,
      message(
        "rich",
        "2026-01-10T12:00:00Z",
        "swe-2",
        { input_tokens: 10, output_tokens: 20 },
        "request",
      ),
    );
    insert.run(
      "one",
      2,
      message("thin", "2026-01-10T12:00:00Z", "swe-2", { input_tokens: 10 }, "request"),
    );
    database.close();

    const records = await readDevinUsageDatabase(databasePath);
    expect(records).toHaveLength(1);
    expect(records[0]?.totals).toMatchObject({ uncachedInputTokens: 10, outputTokens: 20 });
  });

  it("uses the node creation time when message metadata has no creation time", async () => {
    const { database, databasePath } = fixtureDatabase();
    database
      .prepare("INSERT INTO sessions (id, model, last_activity_at) VALUES (?, ?, ?)")
      .run("session-1", "swe-2", 1);
    const body = JSON.stringify({
      message_id: "message-1",
      metadata: {
        generation_model: "swe-2",
        metrics: { input_tokens: 1, output_tokens: 2 },
      },
    });
    database
      .prepare("INSERT INTO message_nodes (session_id, created_at, chat_message) VALUES (?, ?, ?)")
      .run("session-1", 1_767_000_000, body);
    database.close();

    expect((await readDevinUsageDatabase(databasePath))[0]?.timestampMs).toBe(1_767_000_000_000);
  });

  it.effect("filters records by the scan window and retention cutoff", () =>
    Effect.gen(function* () {
      const { database, databasePath } = fixtureDatabase();
      database
        .prepare("INSERT INTO sessions (id, model, last_activity_at) VALUES (?, ?, ?)")
        .run("session-1", "swe-2", 1);
      const insert = database.prepare(
        "INSERT INTO message_nodes (session_id, created_at, chat_message) VALUES (?, ?, ?)",
      );
      const metrics = { input_tokens: 1, output_tokens: 1 };
      insert.run(
        "session-1",
        Date.parse("2026-01-01T00:00:00.000Z") / 1000,
        message("old", "2026-01-01T00:00:00.000Z", "swe-2", metrics),
      );
      insert.run(
        "session-1",
        Date.parse("2026-01-10T00:00:00.000Z") / 1000,
        message("new", "2026-01-10T00:00:00.000Z", "swe-2", metrics),
      );
      database.close();
      const home = NodePath.dirname(databasePath);
      const cliDir = NodePath.join(home, ".local", "share", "devin", "cli");
      NodeFS.mkdirSync(cliDir, { recursive: true });
      NodeFS.renameSync(databasePath, NodePath.join(cliDir, "sessions.db"));

      const input = {
        instances: [
          {
            instanceId: ProviderInstanceId.make("devin-instance"),
            config: devinTestConfig(),
            environment: { HOME: home },
            configured: true,
          },
        ],
        settings: DEFAULT_SERVER_SETTINGS,
        windowStartMs: Date.parse("2026-01-05T00:00:00.000Z"),
        retentionCutoffMs: Date.parse("2026-01-06T00:00:00.000Z"),
        awaitRefresh: false,
      };
      const sources = yield* scanReader()
        .scan(input)
        .pipe(
          Effect.provideService(HostProcess.HomeDirectory, home),
          Effect.provideService(HostProcess.Environment, { HOME: home }),
        );

      expect(sources).toHaveLength(1);
      expect(sources[0]?.files?.[0]?.records.map((record) => record.dedupeKey)).toEqual([
        'devin:["session-1","message","new"]',
      ]);
    }),
  );

  it.effect("reports a missing database without fabricating records", () =>
    Effect.gen(function* () {
      const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "devin-usage-missing-"));
      temporaryDirs.push(home);
      const input = {
        instances: [
          {
            instanceId: ProviderInstanceId.make("devin-instance"),
            config: devinTestConfig(),
            environment: { HOME: home },
            configured: true,
          },
        ],
        settings: DEFAULT_SERVER_SETTINGS,
        windowStartMs: 0,
        retentionCutoffMs: 0,
        awaitRefresh: false,
      };
      const sources = yield* scanReader()
        .scan(input)
        .pipe(
          Effect.provideService(HostProcess.HomeDirectory, home),
          Effect.provideService(HostProcess.Environment, { HOME: home }),
        );

      expect(sources).toHaveLength(1);
      expect(sources[0]?.files).toBeNull();
      expect(sources[0]?.status).toBeUndefined();
    }),
  );

  it("reuses an unchanged database snapshot and re-reads it after it changes", async () => {
    const { database, databasePath } = fixtureDatabase();
    database
      .prepare("INSERT INTO sessions (id, model, last_activity_at) VALUES (?, ?, ?)")
      .run("session-1", "swe-2", 1);
    database.close();

    const noThrottleCache = makeDevinUsageScanCache({ rescanThrottleMs: 0 });
    expect(await noThrottleCache.startRead(databasePath).promise).toEqual([]);
    const writer = new NodeSqlite.DatabaseSync(databasePath);
    writer
      .prepare("INSERT INTO message_nodes (session_id, created_at, chat_message) VALUES (?, ?, ?)")
      .run(
        "session-1",
        1_767_000_000,
        message("message-1", "2026-01-10T12:00:00.000Z", "swe-2", {
          input_tokens: 1,
          output_tokens: 2,
        }),
      );
    writer.close();
    const future = Date.parse("2099-01-01T00:00:00Z") / 1000;
    NodeFS.utimesSync(databasePath, future, future);

    expect(await noThrottleCache.startRead(databasePath).promise).toHaveLength(1);
  });

  it("re-reads rows that arrive only in the SQLite WAL", async () => {
    const { database, databasePath } = fixtureDatabase();
    database.exec("PRAGMA journal_mode = WAL");
    database
      .prepare("INSERT INTO sessions (id, model, last_activity_at) VALUES (?, ?, ?)")
      .run("session-1", "swe-2", 1);
    database.close();

    const noThrottleCache = makeDevinUsageScanCache({ rescanThrottleMs: 0 });
    expect(await noThrottleCache.startRead(databasePath).promise).toEqual([]);
    const writer = new NodeSqlite.DatabaseSync(databasePath);
    writer
      .prepare("INSERT INTO message_nodes (session_id, created_at, chat_message) VALUES (?, ?, ?)")
      .run(
        "session-1",
        1_767_000_000,
        message("wal-row", "2026-01-10T12:00:00.000Z", "swe-2", {
          input_tokens: 4,
          output_tokens: 5,
        }),
      );
    expect(NodeFS.existsSync(`${databasePath}-wal`)).toBe(true);
    expect(await noThrottleCache.startRead(databasePath).promise).toHaveLength(1);
    writer.close();
  });
  it("serves cached records while a changing database is inside the rescan throttle", async () => {
    const { database, databasePath } = fixtureDatabase();
    database.close();
    let now = 1_000_000;
    const starts: { databasePath: string; cutoffMs: number }[] = [];
    let scanResult: DevinUsageWorkerResult = { rows: [] };
    const cache = makeDevinUsageScanCache({
      now: () => now,
      startWorker: (input) => {
        starts.push(input);
        return { result: Promise.resolve(scanResult), terminate: () => Promise.resolve(0) };
      },
    });

    expect(await cache.startRead(databasePath).promise).toEqual([]);
    const future = Date.parse("2099-01-01T00:00:00Z") / 1000;
    NodeFS.utimesSync(databasePath, future, future);
    scanResult = {
      rows: [
        {
          sessionId: "session-1",
          sessionModel: "swe-2",
          rowId: 1,
          id: "message-1",
          createdAt: "2026-01-10T12:00:00.000Z",
          model: "swe-2",
          input: 1,
          output: 2,
        },
      ],
    };

    expect(await cache.startRead(databasePath).promise).toEqual([]);
    expect(starts).toHaveLength(1);

    now += 5 * 60 * 1000 + 1;
    expect(await cache.startRead(databasePath).promise).toHaveLength(1);
    expect(starts).toHaveLength(2);
  });

  it("shares one in-flight scan between concurrent readers of the same database", async () => {
    const { database, databasePath } = fixtureDatabase();
    database.close();
    const starts: { databasePath: string; cutoffMs: number }[] = [];
    let resolveScan: ((result: DevinUsageWorkerResult) => void) | undefined;
    const scanResult = new Promise<DevinUsageWorkerResult>((resolve) => {
      resolveScan = resolve;
    });
    const cache = makeDevinUsageScanCache({
      startWorker: (input) => {
        starts.push(input);
        return { result: scanResult, terminate: () => Promise.resolve(0) };
      },
    });

    const first = cache.startRead(databasePath).promise;
    const second = cache.startRead(databasePath).promise;
    expect(starts).toHaveLength(1);
    if (resolveScan === undefined) throw new Error("scan did not start");
    resolveScan({ rows: [] });

    expect(await Promise.all([first, second])).toEqual([[], []]);
    expect(starts).toHaveLength(1);
  });

  it("terminates an in-flight scan only after every concurrent reader cancels", async () => {
    const { database, databasePath } = fixtureDatabase();
    database.close();
    let terminations = 0;
    const scanResult = new Promise<DevinUsageWorkerResult>(() => {});
    const cache = makeDevinUsageScanCache({
      startWorker: () => ({
        result: scanResult,
        terminate: () => {
          terminations += 1;
          return Promise.resolve(1);
        },
      }),
    });

    const first = cache.startRead(databasePath);
    const second = cache.startRead(databasePath);
    first.cancel();
    expect(terminations).toBe(0);
    second.cancel();
    expect(terminations).toBe(1);
  });

  it("starts a fresh scan for a reader that arrives while a cancelled scan is still stopping", () => {
    const { database, databasePath } = fixtureDatabase();
    database.close();
    let started = 0;
    const cache = makeDevinUsageScanCache({
      startWorker: () => {
        started += 1;
        return {
          // A terminated worker only settles once SQLite returns from its current step.
          result: new Promise<DevinUsageWorkerResult>(() => {}),
          terminate: () => Promise.resolve(1),
        };
      },
    });

    cache.startRead(databasePath).cancel();
    cache.startRead(databasePath);
    expect(started).toBe(2);
  });
});
