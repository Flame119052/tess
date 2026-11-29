// @effect-diagnostics nodeBuiltinImport:off -- Fixture SQLite files need synchronous host paths and WAL mtimes.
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
  readDevinUsageDatabase,
  readDevinUsageDatabaseCached,
} from "./devinUsageScan.ts";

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
  it("reads assistant token metrics with session model fallback", () => {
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

    expect(readDevinUsageDatabase(databasePath)).toEqual([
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

  it("retains input-only and cost-only records and classifies cache and reasoning tokens", () => {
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
    expect(readDevinUsageDatabase(databasePath)).toMatchObject([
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

  it("dedupes repeated message ids and skips zero-token records", () => {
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

    const records = readDevinUsageDatabase(databasePath);
    expect(records).toHaveLength(1);
    expect(records[0]?.dedupeKey).toBe('devin:["session-1","message","same"]');
  });

  it("counts replayed requests once per session even when their message IDs change", () => {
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
        "gpt-6-2-astra-high",
        { cache_read_tokens: 5 },
        "request",
      ),
    );
    database.close();

    expect(readDevinUsageDatabase(databasePath)).toMatchObject([
      { sessionId: "one", rateModel: "gpt-6.2-astra", totals: { outputTokens: 3 } },
      { sessionId: "two", rateModel: "gpt-6.2-astra", totals: { cachedInputTokens: 5 } },
    ]);
    expect(devinRateModel("swe-2-max-lightning")).toBe("swe-2");
    expect(devinRateModel("claude-fable-5-2-xhigh")).toBe("claude-fable-5-2");
    expect(devinRateModel("gemini-4-neon-xhigh")).toBe("gemini-4-neon");
  });

  it("uses the node creation time when message metadata has no creation time", () => {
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

    expect(readDevinUsageDatabase(databasePath)[0]?.timestampMs).toBe(1_767_000_000_000);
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

  it("reuses an unchanged database snapshot and re-reads it after it changes", () => {
    const { database, databasePath } = fixtureDatabase();
    database
      .prepare("INSERT INTO sessions (id, model, last_activity_at) VALUES (?, ?, ?)")
      .run("session-1", "swe-2", 1);
    database.close();

    expect(readDevinUsageDatabaseCached(databasePath)).toEqual([]);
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

    expect(readDevinUsageDatabaseCached(databasePath)).toHaveLength(1);
  });

  it("re-reads rows that arrive only in the SQLite WAL", () => {
    const { database, databasePath } = fixtureDatabase();
    database.exec("PRAGMA journal_mode = WAL");
    database
      .prepare("INSERT INTO sessions (id, model, last_activity_at) VALUES (?, ?, ?)")
      .run("session-1", "swe-2", 1);
    database.close();

    expect(readDevinUsageDatabaseCached(databasePath)).toEqual([]);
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
    expect(readDevinUsageDatabaseCached(databasePath)).toHaveLength(1);
    writer.close();
  });
});
