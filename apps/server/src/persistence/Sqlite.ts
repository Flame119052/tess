import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

import {
  BUILD_MIGRATION_HEAD,
  checkMigrations,
  checkDatabaseFile,
  isDatabaseBusy,
  runMigrations,
} from "./Migrations.ts";
import { missingDatabaseError } from "./databaseMigrationHead.ts";
import { initializeV2Database } from "./initializeV2Database.ts";
import * as ServerConfig from "../config.ts";
import * as ServerOwnership from "../serverOwnership.ts";

const WAL_SIZE_LIMIT_BYTES = 128 * 1024 * 1024;

export class ServerOwnsDatabaseError extends Schema.TaggedError<ServerOwnsDatabaseError>()(
  "ServerOwnsDatabaseError",
  { stateDir: Schema.String },
) {
  override get message(): string {
    return `Another Tess process, usually a running server, owns ${this.stateDir}, and this CLI would change its database schema. Use the \`t3\` that matches the running server, or stop that server, then retry. The database was not changed.`;
  }
}

// SQLITE_CORRUPT and SQLITE_NOTADB; node:sqlite reports extended codes whose low byte is the primary code.
const DAMAGED_SQLITE_CODES = new Set([11, 26]);

const isDamagedDatabase = (error: SqlError.SqlError): boolean => {
  const seen = new Set<unknown>();
  let cause: unknown = error.cause;
  while (Predicate.isObject(cause) && !seen.has(cause)) {
    seen.add(cause);
    if (typeof cause.errcode === "number" && DAMAGED_SQLITE_CODES.has(cause.errcode & 0xff)) {
      return true;
    }
    cause = cause.cause;
  }
  return false;
};

// Keeps the SqlError type so callers' error channels do not change; the original stays as the cause.
const damagedDatabaseError = (dbPath: string, cause: SqlError.SqlError) =>
  new SqlError.SqlError({
    reason: new SqlError.UnknownError({
      cause,
      operation: "open",
      message: `The Tess database at ${dbPath} is damaged or is not a SQLite database, so Tess cannot start. To recover, quit Tess, then move that file and any -wal and -shm files next to it out of the folder, or replace them with a backup. Tess creates a new database on the next start.`,
    }),
  });

// CLI commands open the server's database from another process; migrating behind its owner changes the schema it runs on.
const runMigrationsAsOwner = Effect.fn("SqlitePersistence.runMigrationsAsOwner")(function* () {
  const { serverRuntimeStatePath } = yield* ServerConfig.ServerConfig;
  yield* ServerOwnership.holdServerOwnershipLock(serverRuntimeStatePath).pipe(
    Effect.catchTags({
      ServerAlreadyRunningError: ({ stateDir }) =>
        Effect.fail(new ServerOwnsDatabaseError({ stateDir })),
    }),
  );
  yield* runMigrations();
}, Effect.scoped);

const makeLayerSetup = <E, R>(migrate: Effect.Effect<unknown, E, R>) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      // CLI and server write from separate processes; wait rather than fail with SQLITE_BUSY.
      yield* sql`PRAGMA busy_timeout = 5000;`;
      const { latest } = yield* checkMigrations();
      yield* sql`PRAGMA foreign_keys = ON;`;
      // Existing databases need doctor's offline VACUUM to add pointer maps for this mode.
      if (latest === 0) {
        const existingTables = yield* sql`SELECT 1 FROM sqlite_schema WHERE type = 'table' LIMIT 1`;
        if (existingTables.length === 0) yield* sql`PRAGMA auto_vacuum = INCREMENTAL;`;
      }
      yield* sql`PRAGMA journal_mode = WAL;`;
      // FULL fsyncs every event commit; NORMAL syncs only at WAL checkpoints.
      // App crashes lose nothing; OS crashes or power loss can roll back post-checkpoint commits without corruption.
      yield* sql`PRAGMA synchronous = NORMAL;`;
      // macOS fsync misses drive caches; F_FULLFSYNC flushes them at checkpoints and is ignored elsewhere.
      yield* sql`PRAGMA checkpoint_fullfsync = ON;`;
      // Keep statement journals and sort spills off the disk.
      // Large statements and open savepoints can increase peak memory use.
      yield* sql`PRAGMA temp_store = MEMORY;`;
      // 64 MiB of cached pages keeps hot projection reads out of disk I/O.
      yield* sql`PRAGMA cache_size = -65536;`;
      // Large reads can share operating-system pages instead of copying them into heap.
      yield* sql`PRAGMA mmap_size = 268435456;`;
      // PASSIVE checkpoints retain peak WAL size until the last connection closes.
      yield* sql.unsafe(`PRAGMA journal_size_limit = ${WAL_SIZE_LIMIT_BYTES};`);
      if (latest < BUILD_MIGRATION_HEAD) yield* migrate;
      // Collecting stats scans every page, and stale small-table stats cause scans after growth; use indexes by default.
      // Check before deleting: an empty DELETE still takes a write lock and dirties the WAL.
      const statTables = yield* sql`SELECT 1 FROM sqlite_schema WHERE name = 'sqlite_stat1'`;
      if (statTables.length > 0) {
        const statRows = yield* sql`SELECT 1 FROM sqlite_stat1 LIMIT 1`;
        if (statRows.length > 0) {
          yield* sql`DELETE FROM sqlite_stat1;`;
          yield* sql`ANALYZE sqlite_schema;`;
        }
      }
    }).pipe(Effect.withSpan("Sqlite.setup")),
  );

const layerSetup = makeLayerSetup(runMigrations());

const makeLayerFromPath = <E, R>(makeSetup: (dbPath: string) => Layer.Layer<never, E, R>) =>
  Effect.fn("makeSqlitePersistenceLive")(function* (dbPath: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fs.makeDirectory(path.dirname(dbPath), { recursive: true });

    const openError = <A>(error: A) =>
      SqlError.isSqlError(error) && isDamagedDatabase(error)
        ? damagedDatabaseError(dbPath, error)
        : error;
    const resolved = yield* fs.realPath(dbPath).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.undefined,
      ),
    );
    if (resolved === undefined) {
      const error = missingDatabaseError(dbPath);
      if (error) return yield* error;
    } else if (yield* fs.exists(`${resolved}-wal`)) {
      yield* checkDatabaseFile(dbPath).pipe(
        // On contention the worker waits up to five seconds without blocking the event loop.
        Effect.catchIf(isDatabaseBusy, () => checkDatabaseFile(dbPath, { writerWorker: true })),
        Effect.mapError(openError),
      );
    }
    return Layer.provideMerge(
      makeSetup(dbPath),
      NodeSqliteClient.layer({
        filename: dbPath,
        readerWorker: true,
        // A slow disk then delays writes instead of freezing every client.
        writerWorker: true,
        spanAttributes: {
          "db.name": path.basename(dbPath),
          "service.name": "t3code-server",
        },
      }),
    ).pipe(
      Layer.catchTag("SqlError", (error) =>
        Layer.effect(SqlClient.SqlClient, Effect.fail(openError(error))),
      ),
    );
  }, Layer.unwrap);

export const layerFromPath = makeLayerFromPath(() => layerSetup);

interface SeedTableRows {
  readonly insertSql: string;
  readonly rows: ReadonlyArray<ReadonlyArray<unknown>>;
}

interface MemorySchemaSnapshot {
  readonly tableStatements: ReadonlyArray<string>;
  readonly postTableStatements: ReadonlyArray<string>;
  readonly seedTables: ReadonlyArray<SeedTableRows>;
}

const MAX_CACHED_SEED_ROWS_PER_TABLE = 500;

let cachedMemorySchema: MemorySchemaSnapshot | undefined;

const quoteSqliteIdentifier = (identifier: string) => `"${identifier.replaceAll('"', '""')}"`;

const captureMemorySchema = Effect.fn("SqlitePersistence.captureMemorySchema")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const entries = yield* sql<{
    readonly type: string;
    readonly name: string;
    readonly sql: string | null;
  }>`
    SELECT type, name, sql
    FROM sqlite_schema
    WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'
    ORDER BY
      CASE type
        WHEN 'table' THEN 0
        WHEN 'view' THEN 1
        WHEN 'index' THEN 2
        WHEN 'trigger' THEN 3
        ELSE 4
      END,
      rowid
  `;
  const virtualTables = entries.flatMap((entry) =>
    entry.type === "table" && entry.sql !== null && /^CREATE\s+VIRTUAL\s+TABLE\b/i.test(entry.sql)
      ? [entry.name]
      : [],
  );
  const isShadowTable = (name: string) =>
    virtualTables.some((vtable) => name.startsWith(`${vtable}_`));

  const tableStatements: Array<string> = [];
  const postTableStatements: Array<string> = [];
  const seedTableNames: Array<string> = [];

  for (const entry of entries) {
    if (entry.sql === null) continue;
    if (entry.type === "table") {
      if (isShadowTable(entry.name)) continue;
      tableStatements.push(entry.sql);
      if (!virtualTables.includes(entry.name)) {
        seedTableNames.push(entry.name);
      }
    } else {
      postTableStatements.push(entry.sql);
    }
  }

  // Capture seed rows written by migrations (e.g. effect_sql_migrations, orchestration_v2_projection_metadata).
  const seedTables: Array<SeedTableRows> = [];
  for (const tableName of seedTableNames) {
    const quotedTable = quoteSqliteIdentifier(tableName);
    const rows = yield* sql.unsafe<Record<string, unknown>>(`SELECT * FROM ${quotedTable}`);
    if (rows.length === 0) continue;
    if (rows.length > MAX_CACHED_SEED_ROWS_PER_TABLE) return undefined;
    const firstRow = rows[0];
    if (firstRow === undefined) continue;
    const columns = Object.keys(firstRow);
    if (columns.length === 0) continue;
    const insertSql = `INSERT INTO ${quotedTable} (${columns.map(quoteSqliteIdentifier).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`;
    seedTables.push({
      insertSql,
      rows: rows.map((row) => columns.map((column) => row[column])),
    });
  }

  return { tableStatements, postTableStatements, seedTables } satisfies MemorySchemaSnapshot;
});

const applyMemorySchema = Effect.fn("SqlitePersistence.applyMemorySchema")(function* (
  snapshot: MemorySchemaSnapshot,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      for (const statement of snapshot.tableStatements) {
        yield* sql.unsafe(statement);
      }
      yield* sql`PRAGMA defer_foreign_keys = ON;`;
      for (const seed of snapshot.seedTables) {
        for (const values of seed.rows) {
          yield* sql.unsafe(seed.insertSql, values);
        }
      }
      for (const statement of snapshot.postTableStatements) {
        yield* sql.unsafe(statement);
      }
    }),
  );
});

const layerMemorySetup = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`PRAGMA busy_timeout = 5000;`;
    yield* sql`PRAGMA foreign_keys = ON;`;
    yield* sql`PRAGMA auto_vacuum = INCREMENTAL;`;
    yield* sql`PRAGMA temp_store = MEMORY;`;
    if (cachedMemorySchema !== undefined) {
      yield* applyMemorySchema(cachedMemorySchema);
      return;
    }
    yield* runMigrations();
    cachedMemorySchema = yield* captureMemorySchema();
  }).pipe(Effect.withSpan("Sqlite.setup")),
);

export const layerMemory = Layer.provideMerge(
  layerMemorySetup,
  NodeSqliteClient.layer({ filename: ":memory:" }),
);

const makeLayerConfig = <E, R>(
  fromPath: (dbPath: string) => Layer.Layer<SqlClient.SqlClient, E, R>,
) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const { dbPath } = yield* ServerConfig.ServerConfig;
      yield* initializeV2Database(dbPath);
      return fromPath(dbPath);
    }),
  );

export const layerConfig = makeLayerConfig(layerFromPath);

/** For CLI commands: pending migrations run only while no server owns the T3 home. */
export const layerCliConfig = makeLayerConfig(
  makeLayerFromPath(() => makeLayerSetup(runMigrationsAsOwner())),
);
