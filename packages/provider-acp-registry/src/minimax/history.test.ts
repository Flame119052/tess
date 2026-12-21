// oxlint-disable effecttsgo/node-builtin-import -- Fixture SQLite files need synchronous host paths.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, describe, expect, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS, ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import {
  makeMiniMaxUsageReader,
  miniMaxUsageReader,
  parseMiniMaxUsageRow as parseRow,
} from "./history.ts";

// Exact DDL mcode 0.8.9 runs (migration version 10) for its usage facts.
const TABLE_DDL = `
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS local_runtime_token_usage (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    agent_name TEXT NOT NULL,
    framework_type TEXT NOT NULL,
    turn_id TEXT,
    model TEXT,
    ts INTEGER NOT NULL,
    input_tokens INTEGER NOT NULL,
    output_tokens INTEGER NOT NULL,
    reasoning_tokens INTEGER NOT NULL,
    cache_read_tokens INTEGER NOT NULL,
    cache_write_tokens INTEGER NOT NULL,
    cost_usd REAL,
    raw TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_local_runtime_token_usage_ts
    ON local_runtime_token_usage(ts, id);
`;

const parseMiniMaxUsageRow = (row: Parameters<typeof parseRow>[0]) => parseRow(row, "fixture");
const temporaryDirs: string[] = [];
afterEach(() => {
  for (const dir of temporaryDirs.splice(0)) NodeFS.rmSync(dir, { recursive: true, force: true });
});

function fixtureHome() {
  const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "minimax-usage-test-"));
  temporaryDirs.push(home);
  const sqliteDir = NodePath.join(home, "v2", "sqlite");
  NodeFS.mkdirSync(sqliteDir, { recursive: true });
  const databasePath = NodePath.join(sqliteDir, "runtime-state.sqlite");
  const database = new NodeSqlite.DatabaseSync(databasePath);
  database.exec(TABLE_DDL);
  const insert = database.prepare(`
    INSERT INTO local_runtime_token_usage
      (session_id, agent_name, framework_type, turn_id, model, ts,
       input_tokens, output_tokens, reasoning_tokens,
       cache_read_tokens, cache_write_tokens, cost_usd, raw)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const addFact = (overrides: Record<string, unknown> = {}) => {
    const fact = {
      sessionId: "session-1",
      agentName: "agent",
      frameworkType: "pi-agent",
      turnId: "turn-1",
      model: "minimax-m2.7",
      ts: Date.parse("2026-01-10T00:00:00.000Z"),
      inputTokens: 100,
      outputTokens: 40,
      reasoningTokens: 10,
      cacheReadTokens: 7,
      cacheWriteTokens: 3,
      costUsd: 0.25,
      raw: null,
      ...overrides,
    };
    insert.run(
      fact.sessionId,
      fact.agentName,
      fact.frameworkType,
      fact.turnId,
      fact.model,
      fact.ts,
      fact.inputTokens,
      fact.outputTokens,
      fact.reasoningTokens,
      fact.cacheReadTokens,
      fact.cacheWriteTokens,
      fact.costUsd,
      fact.raw,
    );
  };
  return { home, databasePath, database, addFact };
}

function scanWith(home: string, overrides: Record<string, unknown> = {}) {
  const reader = makeMiniMaxUsageReader(home);
  if (reader.kind !== "scan") throw new Error("MiniMax usage reader must be a scan reader");
  return reader.scan({
    instances: [],
    settings: DEFAULT_SERVER_SETTINGS,
    windowStartMs: 0,
    retentionCutoffMs: 0,
    awaitRefresh: true,
    ...overrides,
  });
}

describe("parseMiniMaxUsageRow", () => {
  const row = {
    id: 9,
    session_id: "session-1",
    model: " minimax-m2.7 ",
    ts: Date.parse("2026-01-10T00:00:00.000Z"),
    input_tokens: 100,
    output_tokens: 40,
    reasoning_tokens: 10,
    cache_read_tokens: 7,
    cache_write_tokens: 3,
    cost_usd: 0.25,
  };

  it("maps stored columns without adding reasoning twice", () => {
    const record = parseMiniMaxUsageRow(row);
    expect(record).toEqual({
      provider: "minimax",
      timestampMs: row.ts,
      model: "minimax-m2.7",
      sessionId: "session-1",
      totals: {
        uncachedInputTokens: 100,
        cachedInputTokens: 7,
        cacheCreationTokens: 3,
        outputTokens: 40,
        reasoningTokens: 10,
      },
      reportedCostUsd: 0.25,
      speed: "standard",
      dedupeKey: "minimax:fixture:9",
    });
    // mcode's own total is input + output + cache read + cache write.
    const totals = record?.totals;
    expect(
      (totals?.uncachedInputTokens ?? 0) +
        (totals?.outputTokens ?? 0) +
        (totals?.cachedInputTokens ?? 0) +
        (totals?.cacheCreationTokens ?? 0),
    ).toBe(150);
  });

  it("skips facts without a model, timestamp, or tokens and drops zero cost", () => {
    expect(parseMiniMaxUsageRow({ ...row, model: null })).toBeNull();
    expect(parseMiniMaxUsageRow({ ...row, model: "  " })).toBeNull();
    expect(parseMiniMaxUsageRow({ ...row, ts: 0 })).toBeNull();
    expect(
      parseMiniMaxUsageRow({
        ...row,
        input_tokens: 0,
        output_tokens: 0,
        reasoning_tokens: 0,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
      }),
    ).toBeNull();
    expect(parseMiniMaxUsageRow({ ...row, cost_usd: 0 })?.reportedCostUsd).toBeNull();
    expect(parseMiniMaxUsageRow({ ...row, cost_usd: null })?.reportedCostUsd).toBeNull();
    expect(parseMiniMaxUsageRow({ ...row, id: "x" })?.dedupeKey).toBeNull();
  });
});

it.layer(NodeServices.layer)("MiniMax usage history reader", (it) => {
  it.effect("reads stored facts in the window and re-reads after the database changes", () =>
    Effect.gen(function* () {
      const { home, databasePath, database, addFact } = fixtureHome();
      addFact();
      addFact({
        turnId: "turn-2",
        model: "minimax-m3",
        ts: Date.parse("2026-01-01T00:00:00.000Z"),
        costUsd: null,
      });
      addFact({
        turnId: "turn-zero",
        inputTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      });
      addFact({ turnId: "turn-nomodel", model: null });
      database.close();

      const reader = makeMiniMaxUsageReader(home);
      if (reader.kind !== "scan") throw new Error("scan reader expected");
      const input = {
        instances: [],
        settings: DEFAULT_SERVER_SETTINGS,
        windowStartMs: Date.parse("2026-01-05T00:00:00.000Z"),
        retentionCutoffMs: 0,
        awaitRefresh: true,
      };
      const first = yield* reader.scan(input);
      expect(first).toHaveLength(1);
      expect(first[0]?.status).toBe("ok");
      expect(first[0]?.dir).toBe(NodePath.join(home, "v2", "sqlite"));
      expect(first[0]?.files?.[0]?.path).toBe(databasePath);
      expect(first[0]?.files?.[0]?.records).toEqual([
        expect.objectContaining({
          model: "minimax-m2.7",
          sessionId: "session-1",
          dedupeKey: `minimax:${databasePath}:1`,
        }),
      ]);

      // Unchanged database: the same reading is served again.
      const second = yield* reader.scan(input);
      expect(second[0]?.files?.[0]?.records).toEqual(first[0]?.files?.[0]?.records);

      // A changed database is re-read and picks up the new fact exactly once.
      const writer = new NodeSqlite.DatabaseSync(databasePath);
      writer
        .prepare(
          `INSERT INTO local_runtime_token_usage
             (session_id, agent_name, framework_type, turn_id, model, ts,
              input_tokens, output_tokens, reasoning_tokens,
              cache_read_tokens, cache_write_tokens, cost_usd)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          "session-1",
          "agent",
          "pi-agent",
          "turn-3",
          "minimax-m2.7",
          Date.parse("2026-01-11T00:00:00.000Z"),
          5,
          6,
          0,
          0,
          0,
          null,
        );
      writer.close();
      const bumped = 1_893_456_000;
      NodeFS.utimesSync(databasePath, bumped, bumped);
      const third = yield* reader.scan(input);
      expect(third[0]?.files?.[0]?.records.map((record) => record.dedupeKey)).toEqual([
        `minimax:${databasePath}:1`,
        `minimax:${databasePath}:5`,
      ]);
    }),
  );

  it.effect("answers from memory only when asked, after one real read", () =>
    Effect.gen(function* () {
      const { home, databasePath, database, addFact } = fixtureHome();
      addFact();
      database.close();
      const reader = makeMiniMaxUsageReader(home);
      if (reader.kind !== "scan") throw new Error("scan reader expected");
      const input = {
        instances: [],
        settings: DEFAULT_SERVER_SETTINGS,
        windowStartMs: 0,
        retentionCutoffMs: 0,
        awaitRefresh: true,
      };
      const first = yield* reader.scan(input);
      expect(first[0]?.files?.[0]?.records).toHaveLength(1);

      NodeFS.rmSync(databasePath);
      const fromMemory = yield* reader.scan({ ...input, fromMemory: true });
      expect(fromMemory[0]?.files?.[0]?.records).toHaveLength(1);
      const cold = yield* reader.scan(input);
      expect(cold[0]?.files).toBeNull();
      expect(cold[0]?.status).toBe("missing");
    }),
  );

  it.effect("reports a missing database without fabricating records", () =>
    Effect.gen(function* () {
      const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "minimax-usage-missing-"));
      temporaryDirs.push(home);
      const sources = yield* scanWith(home);
      expect(sources).toHaveLength(1);
      expect(sources[0]?.files).toBeNull();
      expect(sources[0]?.status).toBe("missing");
    }),
  );
});

it.layer(NodeServices.layer)("MiniMax account boundaries", (it) => {
  it.effect("keeps equal row IDs in separate profiles and deduplicates aliases", () =>
    Effect.gen(function* () {
      const first = fixtureHome();
      const second = fixtureHome();
      first.addFact({});
      second.addFact({});
      first.database.close();
      second.database.close();
      const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "minimax-test-profile-"));
      temporaryDirs.push(home);
      const profile = NodePath.join(home, ".minimax-work");
      NodeFS.renameSync(first.home, profile);
      const environments = [
        { HOME: home, MINIMAX_PROFILE: "work" },
        { MAVIS_DATA_DIR: second.home },
        { MINIMAX_DATA_DIR: second.home },
      ];
      if (miniMaxUsageReader.kind !== "scan") throw new Error("scan expected");
      const scans = yield* miniMaxUsageReader.scan({
        instances: environments.map((environment, index) => ({
          environment,
          instanceId: ProviderInstanceId.make("test-" + index),
          configured: true,
          config: undefined,
        })),
        windowStartMs: 0,
        retentionCutoffMs: 0,
        awaitRefresh: true,
        settings: DEFAULT_SERVER_SETTINGS,
      });
      expect(scans).toHaveLength(2);
      const keys = scans.flatMap(
        (scan) => scan.files?.flatMap((file) => file.records.map((row) => row.dedupeKey)) ?? [],
      );
      expect(keys).toHaveLength(2);
      expect(new Set(keys).size).toBe(2);
    }),
  );
});
