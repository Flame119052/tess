import type { TessDatabase } from "../storage/TessDatabase.ts";

// Mind tables live in the same tess.sqlite as memory so one transaction can cover a memory write
// and its event, review entry, graph edge, or skill evidence. All of them are portable state.
const mindSchema = `
  CREATE TABLE IF NOT EXISTS mind_log (
    seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, at INTEGER NOT NULL, kind TEXT NOT NULL,
    subject TEXT NOT NULL, source TEXT NOT NULL, session_id TEXT, message_id TEXT,
    payload_hash TEXT NOT NULL, previous TEXT NOT NULL, hash TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS mind_log_kind ON mind_log(kind, at);
  CREATE INDEX IF NOT EXISTS mind_log_session ON mind_log(session_id);
  CREATE TRIGGER IF NOT EXISTS mind_log_no_update BEFORE UPDATE ON mind_log BEGIN SELECT RAISE(ABORT,'append only'); END;
  CREATE TRIGGER IF NOT EXISTS mind_log_no_delete BEFORE DELETE ON mind_log BEGIN SELECT RAISE(ABORT,'append only'); END;
  -- Content lives beside the chain so erasure deletes it without breaking the chain; the nonce
  -- goes with it, so a leftover payload hash cannot confirm a guessed text.
  CREATE TABLE IF NOT EXISTS mind_log_bodies (
    event_id TEXT PRIMARY KEY, nonce TEXT NOT NULL, payload TEXT NOT NULL
  ) STRICT;

  CREATE TABLE IF NOT EXISTS mind_memory_meta (
    memory_id TEXT PRIMARY KEY, event_at INTEGER, valid_from INTEGER, valid_to INTEGER,
    last_confirmed INTEGER, session_id TEXT, message_id TEXT, source TEXT NOT NULL DEFAULT 'unknown'
  ) STRICT;

  CREATE TABLE IF NOT EXISTS mind_reviews (
    id TEXT PRIMARY KEY, created INTEGER NOT NULL, system TEXT NOT NULL, ref_id TEXT NOT NULL,
    summary TEXT NOT NULL, before TEXT, after TEXT, evidence TEXT NOT NULL, actor TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('pending','applied','accepted','rejected','rolled_back')),
    decided INTEGER, reason TEXT, revision INTEGER NOT NULL DEFAULT 1
  ) STRICT;
  CREATE INDEX IF NOT EXISTS mind_reviews_status ON mind_reviews(status, created);

  CREATE TABLE IF NOT EXISTS mind_entities (
    id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, subject TEXT NOT NULL,
    summary TEXT NOT NULL DEFAULT '', created INTEGER NOT NULL, updated INTEGER NOT NULL,
    archived INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  CREATE INDEX IF NOT EXISTS mind_entities_name ON mind_entities(subject, name);
  CREATE TABLE IF NOT EXISTS mind_edges (
    id TEXT PRIMARY KEY, src TEXT NOT NULL, rel TEXT NOT NULL, dst TEXT NOT NULL,
    subject TEXT NOT NULL, fact TEXT NOT NULL, valid_from INTEGER, valid_to INTEGER,
    recorded INTEGER NOT NULL, invalidated INTEGER, invalidated_by TEXT,
    sources TEXT NOT NULL, confidence REAL NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS mind_edges_src ON mind_edges(src, rel);
  CREATE INDEX IF NOT EXISTS mind_edges_dst ON mind_edges(dst, rel);

  CREATE TABLE IF NOT EXISTS mind_skills (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, subject TEXT NOT NULL, trigger TEXT NOT NULL,
    steps TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('candidate','active','retired')),
    version INTEGER NOT NULL DEFAULT 1, created INTEGER NOT NULL, updated INTEGER NOT NULL,
    UNIQUE(subject, name)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS mind_skill_evidence (
    id TEXT PRIMARY KEY, skill_id TEXT NOT NULL, outcome TEXT NOT NULL CHECK(outcome IN ('success','failure')),
    note TEXT NOT NULL, source TEXT NOT NULL, at INTEGER NOT NULL
  ) STRICT;

  CREATE TABLE IF NOT EXISTS mind_traits (
    id TEXT PRIMARY KEY, facet TEXT NOT NULL, key TEXT NOT NULL, statement TEXT NOT NULL,
    subject TEXT NOT NULL, confidence REAL NOT NULL, evidence TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('inferred','confirmed','rejected','superseded')),
    first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
    supersedes TEXT
  ) STRICT;
  CREATE UNIQUE INDEX IF NOT EXISTS mind_traits_live ON mind_traits(subject, facet, key)
    WHERE status IN ('inferred','confirmed');

  CREATE TABLE IF NOT EXISTS mind_mood_baseline (
    subject TEXT NOT NULL, feature TEXT NOT NULL, n INTEGER NOT NULL, mean REAL NOT NULL,
    m2 REAL NOT NULL, updated INTEGER NOT NULL, PRIMARY KEY(subject, feature)
  ) STRICT;

  -- How the mind's own injections went. Ids and signal names only: no memory text lives here.
  CREATE TABLE IF NOT EXISTS mind_injection (
    id TEXT PRIMARY KEY, at INTEGER NOT NULL, subject TEXT NOT NULL, memory_id TEXT NOT NULL,
    signal TEXT NOT NULL CHECK(signal IN ('used','unused','missed','corrected'))
  ) STRICT;
  CREATE INDEX IF NOT EXISTS mind_injection_memory ON mind_injection(memory_id, signal);
  CREATE INDEX IF NOT EXISTS mind_injection_at ON mind_injection(at);

  CREATE TABLE IF NOT EXISTS mind_kv (
    key TEXT PRIMARY KEY, value TEXT NOT NULL, revision INTEGER NOT NULL, updated INTEGER NOT NULL
  ) STRICT;

  -- What a future name-head retrain should listen to. Ids and labels only: audio is not kept here.
  CREATE TABLE IF NOT EXISTS mind_clips (
    id TEXT PRIMARY KEY, moment_id TEXT NOT NULL, kind TEXT NOT NULL,
    scene_state TEXT NOT NULL, value REAL NOT NULL, at INTEGER NOT NULL
  ) STRICT;
  CREATE UNIQUE INDEX IF NOT EXISTS mind_clips_moment ON mind_clips(moment_id);
  CREATE INDEX IF NOT EXISTS mind_clips_value ON mind_clips(value, at);
`;

const ready = new WeakSet<TessDatabase>();

export function ensureMindSchema(db: TessDatabase) {
  if (ready.has(db)) return;
  db.sql.exec(mindSchema);
  // Typed preferences carry their scope and embedding on the trait row, so erasing it takes both.
  const traitColumns = new Set(
    db.sql
      .prepare("PRAGMA table_info(mind_traits)")
      .all()
      .map((c) => String(c.name)),
  );
  if (!traitColumns.has("scope")) db.sql.exec("ALTER TABLE mind_traits ADD COLUMN scope TEXT");
  if (!traitColumns.has("embedding"))
    db.sql.exec("ALTER TABLE mind_traits ADD COLUMN embedding BLOB");
  ready.add(db);
}

export const isSubject = (value: string) =>
  value === "owner" || value === "unknown" || /^guest:[^\s:]+$/.test(value);
