// oxlint-disable effecttsgo/node-builtin-import -- this standalone node:sqlite package has no Effect runtime.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import type { TessDatabase } from "./TessDatabase.ts";

export interface TessKernelDatabaseSnapshot {
  /** sha256 over the user-schema rows in sqlite_master; a move refuses unlike kernel schemas. */
  readonly schemaVersion: string;
  /** One consistent VACUUM INTO copy of tess.sqlite, including every present and future table. */
  readonly bytesBase64: string;
}

type SqlRow = Readonly<Record<string, unknown>>;

const quoteIdentifier = (value: string) => `"${value.replaceAll('"', '""')}"`;

const schemaRows = (sql: NodeSqlite.DatabaseSync) =>
  sql
    .prepare(
      `SELECT type,name,tbl_name,sql FROM sqlite_master
       WHERE name NOT LIKE 'sqlite_%' AND sql IS NOT NULL
       ORDER BY type,name,tbl_name`,
    )
    .all()
    .map((row) => ({
      type: String(row.type),
      name: String(row.name),
      table: String(row.tbl_name),
      sql: String(row.sql).replace(/\s+/gu, " ").trim(),
    }));

export const tessDatabaseSchemaVersion = (sql: NodeSqlite.DatabaseSync) =>
  NodeCrypto.createHash("sha256")
    .update(JSON.stringify(schemaRows(sql)))
    .digest("hex");

/** Capture tess.sqlite as one SQLite-consistent file. VACUUM INTO is the consistency boundary:
 * every table present in the schema travels without naming tables in this migration layer. */
export const captureTessDatabaseSnapshot = (database: TessDatabase): TessKernelDatabaseSnapshot => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "tess-kernel-snapshot-"));
  const snapshotPath = NodePath.join(directory, "snapshot.sqlite");
  try {
    database.sql.prepare("VACUUM INTO ?").run(snapshotPath);
    return {
      schemaVersion: tessDatabaseSchemaVersion(database.sql),
      bytesBase64: NodeFS.readFileSync(snapshotPath).toString("base64"),
    };
  } finally {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
};

const tableObjects = (sql: NodeSqlite.DatabaseSync) =>
  sql
    .prepare(
      `SELECT name,sql FROM sqlite_master
       WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name`,
    )
    .all()
    .map((row) => ({ name: String(row.name), sql: String(row.sql ?? "") }));

const triggers = (sql: NodeSqlite.DatabaseSync) =>
  sql
    .prepare("SELECT name,sql FROM sqlite_master WHERE type='trigger' ORDER BY name")
    .all()
    .map((row) => ({ name: String(row.name), sql: String(row.sql ?? "") }));

const referencedTables = (sql: NodeSqlite.DatabaseSync, table: string) =>
  sql
    .prepare(`PRAGMA foreign_key_list(${quoteIdentifier(table)})`)
    .all()
    .map((row) => String(row.table));

const dependencyOrderedTables = (sql: NodeSqlite.DatabaseSync, tables: ReadonlyArray<string>) => {
  const included = new Set(tables);
  const state = new Map<string, "visiting" | "done">();
  const ordered: string[] = [];
  const visit = (table: string) => {
    if (state.get(table) === "done") return;
    if (state.get(table) === "visiting") return;
    state.set(table, "visiting");
    for (const parent of referencedTables(sql, table)) {
      if (parent !== table && included.has(parent)) visit(parent);
    }
    state.set(table, "done");
    ordered.push(table);
  };
  for (const table of tables) visit(table);
  return ordered;
};

const columnNames = (sql: NodeSqlite.DatabaseSync, table: string) =>
  sql
    .prepare(`PRAGMA table_xinfo(${quoteIdentifier(table)})`)
    .all()
    .filter((column) => Number(column.hidden) === 0)
    .map((column) => String(column.name));

/** Restore the snapshot into an already-open kernel database. The schema hash is checked before
 * any write. Data tables are copied generically; FTS/shadow tables are rebuilt rather than copied,
 * and append-only triggers are dropped inside one transaction and recreated before commit. */
export const restoreTessDatabaseSnapshot = (
  database: TessDatabase,
  snapshot: TessKernelDatabaseSnapshot,
): void => {
  const bytes = Buffer.from(snapshot.bytesBase64, "base64");
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "tess-kernel-restore-"));
  const snapshotPath = NodePath.join(directory, "source.sqlite");
  try {
    NodeFS.writeFileSync(snapshotPath, bytes, { mode: 0o600 });
    const source = new NodeSqlite.DatabaseSync(snapshotPath);
    try {
      const sourceSchemaVersion = tessDatabaseSchemaVersion(source);
      if (sourceSchemaVersion !== snapshot.schemaVersion) {
        throw new Error("The kernel snapshot does not match its schema version.");
      }
      const targetSchemaVersion = tessDatabaseSchemaVersion(database.sql);
      if (targetSchemaVersion !== snapshot.schemaVersion) {
        throw new Error(
          `Tess kernel schema mismatch: source ${snapshot.schemaVersion.slice(0, 12)}, target ${targetSchemaVersion.slice(0, 12)}.`,
        );
      }

      const virtualTables = new Set(
        tableObjects(source)
          .filter((table) => /^\s*CREATE\s+VIRTUAL\s+TABLE\b/i.test(table.sql))
          .map((table) => table.name),
      );
      const shadowTables = new Set<string>();
      for (const table of tableObjects(source)) {
        for (const virtual of virtualTables) {
          if (table.name.startsWith(`${virtual}_`)) shadowTables.add(table.name);
        }
      }
      const dataTables = dependencyOrderedTables(
        source,
        tableObjects(source)
          .map((table) => table.name)
          .filter((name) => !virtualTables.has(name) && !shadowTables.has(name)),
      );
      const targetTriggers = triggers(database.sql);
      const sourceTriggers = triggers(source);

      database.transaction(() => {
        for (const trigger of targetTriggers) {
          database.sql.exec(`DROP TRIGGER IF EXISTS ${quoteIdentifier(trigger.name)}`);
        }
        for (const table of dataTables.toReversed()) {
          database.sql.prepare(`DELETE FROM ${quoteIdentifier(table)}`).run();
        }
        for (const table of dataTables) {
          const columns = columnNames(source, table);
          if (columns.length === 0) continue;
          const columnList = columns.map(quoteIdentifier).join(",");
          const insert = database.sql.prepare(
            `INSERT INTO ${quoteIdentifier(table)} (${columnList}) VALUES (${columns.map(() => "?").join(",")})`,
          );
          const rows = source
            .prepare(`SELECT ${columnList} FROM ${quoteIdentifier(table)} ORDER BY rowid`)
            .all() as SqlRow[];
          for (const row of rows) {
            insert.run(
              ...columns.map((column) => (row[column] ?? null) as NodeSqlite.SQLInputValue),
            );
          }
        }
        for (const virtual of virtualTables) {
          const object = tableObjects(source).find((table) => table.name === virtual);
          if (object && /\bUSING\s+fts5\b/i.test(object.sql)) {
            database.sql
              .prepare(
                `INSERT INTO ${quoteIdentifier(virtual)} (${quoteIdentifier(virtual)}) VALUES ('rebuild')`,
              )
              .run();
          }
        }
        for (const trigger of sourceTriggers) {
          if (trigger.sql.length > 0) database.sql.exec(trigger.sql);
        }
      });
    } finally {
      source.close();
    }
  } finally {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
};
