// oxlint-disable effecttsgo/node-builtin-import -- this standalone node:sqlite package has no Effect runtime.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

const schema = `
  CREATE TABLE IF NOT EXISTS memories (
    id TEXT NOT NULL UNIQUE, kind TEXT NOT NULL CHECK(kind IN ('episodic','semantic')),
    text TEXT NOT NULL, scope TEXT NOT NULL, provenance TEXT NOT NULL,
    confidence REAL NOT NULL CHECK(confidence BETWEEN 0 AND 1), pinned INTEGER NOT NULL DEFAULT 0,
    created INTEGER NOT NULL, revision INTEGER NOT NULL DEFAULT 1, supersededBy TEXT, embedding BLOB,
    subject TEXT NOT NULL DEFAULT 'unknown', layer TEXT NOT NULL DEFAULT 'semantic',
    archived INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  CREATE INDEX IF NOT EXISTS memory_scope ON memories(scope, supersededBy);
  CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(text, content='memories', content_rowid='rowid');
  INSERT INTO memory_fts(memory_fts, rank) VALUES('secure-delete',1);
  CREATE TRIGGER IF NOT EXISTS memory_insert AFTER INSERT ON memories BEGIN
    INSERT INTO memory_fts(rowid,text) VALUES(new.rowid,new.text);
  END;
  CREATE TRIGGER IF NOT EXISTS memory_delete AFTER DELETE ON memories BEGIN
    INSERT INTO memory_fts(memory_fts,rowid,text) VALUES('delete',old.rowid,old.text);
  END;
  CREATE TRIGGER IF NOT EXISTS memory_edit AFTER UPDATE OF text ON memories BEGIN
    INSERT INTO memory_fts(memory_fts,rowid,text) VALUES('delete',old.rowid,old.text);
    INSERT INTO memory_fts(rowid,text) VALUES(new.rowid,new.text);
  END;
  CREATE TABLE IF NOT EXISTS observations (
    id TEXT PRIMARY KEY, scope TEXT NOT NULL, preference TEXT NOT NULL, thread TEXT NOT NULL, created INTEGER NOT NULL, consumed INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  CREATE INDEX IF NOT EXISTS observation_candidate ON observations(scope, preference);
  CREATE TABLE IF NOT EXISTS proposals (
    id TEXT PRIMARY KEY, scope TEXT NOT NULL, preference TEXT NOT NULL, expires INTEGER NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('open','expired','ratified','dismissed'))
  ) STRICT;
  CREATE UNIQUE INDEX IF NOT EXISTS one_candidate ON proposals(scope, preference) WHERE status='open';
  CREATE TABLE IF NOT EXISTS owner_profile (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1), body TEXT NOT NULL,
    revision INTEGER NOT NULL, updated INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS dream_runs (
    id TEXT PRIMARY KEY, created INTEGER NOT NULL, model TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('ready','rolled_back'))
  ) STRICT;
  CREATE TABLE IF NOT EXISTS dream_settings (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1), enabled INTEGER NOT NULL DEFAULT 0,
    allow_remote INTEGER NOT NULL DEFAULT 1, idle_ms INTEGER NOT NULL DEFAULT 900000,
    interval_ms INTEGER NOT NULL DEFAULT 3600000, daily_input_bytes INTEGER NOT NULL DEFAULT 200000,
    output_tokens INTEGER NOT NULL DEFAULT 1000, last_started INTEGER, budget_day INTEGER,
    used_input_bytes INTEGER NOT NULL DEFAULT 0, active_id TEXT, lease_until INTEGER,
    last_status TEXT NOT NULL DEFAULT 'idle', last_model TEXT
  ) STRICT;
  INSERT OR IGNORE INTO dream_settings(singleton) VALUES(1);
  CREATE TABLE IF NOT EXISTS dream_changes (
    id TEXT PRIMARY KEY, dream_id TEXT NOT NULL REFERENCES dream_runs(id),
    subject TEXT NOT NULL, scope TEXT NOT NULL, text TEXT NOT NULL, reason TEXT NOT NULL,
    sources TEXT NOT NULL, target_id TEXT, target_revision INTEGER,
    status TEXT NOT NULL CHECK(status IN ('pending','accepted','rejected','rolled_back')),
    result_id TEXT, result_revision INTEGER, previous_text TEXT, layer TEXT NOT NULL DEFAULT 'semantic',
    operation TEXT NOT NULL DEFAULT 'upsert_memory'
  ) STRICT;
  CREATE TABLE IF NOT EXISTS memory_context_cache (
    id TEXT PRIMARY KEY, subject TEXT NOT NULL, scope TEXT NOT NULL, text TEXT NOT NULL,
    sources TEXT NOT NULL, dream_id TEXT, change_id TEXT, created INTEGER NOT NULL,
    valid_until INTEGER NOT NULL, UNIQUE(subject,scope)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS memory_aliases (
    id TEXT PRIMARY KEY, phrase TEXT NOT NULL, entity_id TEXT NOT NULL, scope TEXT NOT NULL,
    subject TEXT NOT NULL, source_id TEXT NOT NULL, created INTEGER NOT NULL,
    UNIQUE(phrase,entity_id,scope,subject)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS memory_never_say (
    id TEXT PRIMARY KEY, phrase TEXT NOT NULL, source_id TEXT NOT NULL, created INTEGER NOT NULL,
    UNIQUE(phrase)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS genomes (hash TEXT PRIMARY KEY, body TEXT NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS genome_head (singleton INTEGER PRIMARY KEY CHECK(singleton=1), hash TEXT NOT NULL REFERENCES genomes(hash)) STRICT;
  CREATE TABLE IF NOT EXISTS audit_ledger (
    seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, at INTEGER NOT NULL, action TEXT NOT NULL,
    subjectHash TEXT NOT NULL, count INTEGER NOT NULL, previous TEXT NOT NULL, hash TEXT NOT NULL
  ) STRICT;
  CREATE TRIGGER IF NOT EXISTS audit_no_update BEFORE UPDATE ON audit_ledger BEGIN SELECT RAISE(ABORT,'append only'); END;
  CREATE TRIGGER IF NOT EXISTS audit_no_delete BEFORE DELETE ON audit_ledger BEGIN SELECT RAISE(ABORT,'append only'); END;
`;

export class TessDatabase {
  readonly sql: NodeSqlite.DatabaseSync;
  readonly path: string;
  readonly now: () => number;

  constructor(stateDir: string, now = Date.now) {
    this.now = now;
    const directory = NodePath.join(stateDir, "tess");
    NodeFS.mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.path = NodePath.join(directory, "tess.sqlite");
    this.sql = new NodeSqlite.DatabaseSync(this.path);
    try {
      this.sql.exec("PRAGMA busy_timeout=3000; PRAGMA journal_mode=WAL; PRAGMA secure_delete=ON;");
      this.transaction(() => {
        this.sql.exec(schema);
        const columns = this.sql.prepare("PRAGMA table_info(memories)").all();
        if (!columns.some((column) => column.name === "subject")) {
          this.sql.exec("ALTER TABLE memories ADD COLUMN subject TEXT NOT NULL DEFAULT 'unknown'");
        }
        if (!columns.some((column) => column.name === "layer")) {
          this.sql.exec(
            "ALTER TABLE memories ADD COLUMN layer TEXT NOT NULL DEFAULT 'semantic'; UPDATE memories SET layer=kind;",
          );
        }
        if (!columns.some((column) => column.name === "archived")) {
          this.sql.exec("ALTER TABLE memories ADD COLUMN archived INTEGER NOT NULL DEFAULT 0");
        }
        const dreamColumns = this.sql.prepare("PRAGMA table_info(dream_changes)").all();
        if (!dreamColumns.some((column) => column.name === "layer")) {
          this.sql.exec(
            "ALTER TABLE dream_changes ADD COLUMN layer TEXT NOT NULL DEFAULT 'semantic'",
          );
        }
        if (!dreamColumns.some((column) => column.name === "operation")) {
          this.sql.exec(
            "ALTER TABLE dream_changes ADD COLUMN operation TEXT NOT NULL DEFAULT 'upsert_memory'",
          );
        }
        // Pre-split Tess databases carried raw model events in mind_events. That table is not
        // part of the current schema, so opening the database scrubs and removes it rather than
        // waiting for an incident erase.
        this.sql.exec("DROP TABLE IF EXISTS mind_events");
      });
    } catch (error) {
      this.close();
      throw error;
    }
  }

  transaction<T>(operation: () => T): T {
    this.sql.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.sql.exec("COMMIT");
      return result;
    } catch (error) {
      this.sql.exec("ROLLBACK");
      throw error;
    }
  }

  checkpoint() {
    if (this.sql.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get()?.busy !== 0) {
      throw new Error("Tess checkpoint blocked by another reader.");
    }
  }

  close() {
    this.sql.close();
  }
}
