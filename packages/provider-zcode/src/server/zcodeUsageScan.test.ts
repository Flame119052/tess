// @effect-diagnostics nodeBuiltinImport:off -- fixtures exercise the native read-only scanner.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { assert, describe, it } from "@effect/vitest";
import {
  clearZCodeUsageDatabaseCache,
  readZCodeUsageDatabase,
  zcodeRateModel,
  zcodeUsageDatabasePath,
  zcodeUsageRowToRecord,
  readZCodeUsageDatabaseCached,
} from "./zcodeUsageScan.ts";

describe("zcodeUsageScan", () => {
  it("normalizes only known Start Plan rate models", () => {
    assert.equal(zcodeRateModel("GLM-5.4"), "glm-5.4");
    assert.equal(zcodeRateModel("builtin:zai-start-plan\\GLM-5.3-Flash"), "glm-5.3-flash");
    assert.equal(zcodeRateModel("unlisted-model"), "unlisted-model");
  });

  it("applies the verified ZCode token math", () => {
    const record = zcodeUsageRowToRecord({
      id: "row-1",
      session_id: "session-1",
      model_id: "GLM-5.3",
      started_at: 1_700_000_000_000,
      completed_at: 1_700_000_001_000,
      input_tokens: 77_777,
      cache_read_input_tokens: 75_136,
      cache_creation_input_tokens: 100,
      output_tokens: 136,
      reasoning_tokens: 140,
    });
    assert.equal(record?.totals.cachedInputTokens, 75_136);
    assert.equal(record?.totals.cacheCreationTokens, 100);
    assert.equal(record?.totals.uncachedInputTokens, 2_541);
    assert.equal(record?.totals.outputTokens, 140);
    assert.equal(record?.dedupeKey, "zcode:row-1");
  });

  it("reads positive-token rows and skips zero-token rows from SQLite", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zcode-usage-test-"));
    const databasePath = NodePath.join(dir, "db.sqlite");
    const database = new NodeSqlite.DatabaseSync(databasePath);
    database.exec(`CREATE TABLE model_usage (
      id text primary key, session_id text not null, model_id text not null,
      started_at integer not null, completed_at integer,
      input_tokens integer not null default 0, output_tokens integer not null default 0,
      reasoning_tokens integer not null default 0,
      cache_creation_input_tokens integer not null default 0,
      cache_read_input_tokens integer not null default 0
    )`);
    database
      .prepare(`INSERT INTO model_usage VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run("positive", "session", "GLM-5.4", 1_700_000_000_000, 1_700_000_001_000, 10, 4, 1, 2, 3);
    database
      .prepare(`INSERT INTO model_usage VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run("zero", "session", "GLM-5.4", 1_700_000_000_000, 1_700_000_001_000, 0, 0, 0, 0, 0);
    database.close();
    clearZCodeUsageDatabaseCache();
    const records = readZCodeUsageDatabase(databasePath, 0);
    assert.lengthOf(records, 1);
    assert.equal(records[0]?.dedupeKey, "zcode:positive");
    assert.equal(records[0]?.timestampMs, 1_700_000_001_000);
  });

  it("sees rows held in the WAL and honors a later cutoff", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "zcode-usage-wal-test-"));
    const databasePath = NodePath.join(dir, "db.sqlite");
    const database = new NodeSqlite.DatabaseSync(databasePath);
    database.exec("PRAGMA journal_mode = WAL");
    database.exec(`CREATE TABLE model_usage (
      id text primary key, session_id text not null, model_id text not null,
      started_at integer not null, completed_at integer,
      input_tokens integer not null default 0, output_tokens integer not null default 0,
      reasoning_tokens integer not null default 0,
      cache_creation_input_tokens integer not null default 0,
      cache_read_input_tokens integer not null default 0
    )`);
    const insert = database.prepare(
      `INSERT INTO model_usage VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insert.run("first", "session", "GLM-5.4", 1_700_000_000_000, 1_700_000_001_000, 10, 4, 0, 0, 0);
    clearZCodeUsageDatabaseCache();
    assert.lengthOf(readZCodeUsageDatabaseCached(databasePath, 0), 1);
    insert.run(
      "second",
      "session",
      "GLM-5.4",
      1_700_000_002_000,
      1_700_000_003_000,
      10,
      4,
      0,
      0,
      0,
    );
    const records = readZCodeUsageDatabaseCached(databasePath, 1_700_000_002_500);
    assert.deepEqual(
      records.map((record) => record.dedupeKey),
      ["zcode:second"],
    );
    database.close();
  });

  it("uses ZCODE_HOME or the default home for the usage database", () => {
    assert.equal(
      zcodeUsageDatabasePath({ ZCODE_HOME: "/custom-zcode" }, "/home/me"),
      NodePath.resolve("/custom-zcode", "cli", "db", "db.sqlite"),
    );
    assert.equal(
      zcodeUsageDatabasePath({}, "/home/me"),
      NodePath.resolve("/home/me", ".zcode", "cli", "db", "db.sqlite"),
    );
  });
});
