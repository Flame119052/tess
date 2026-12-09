import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Where an automatically introduced link came from, when it was not made
  // by hand here. NULL on manual links.
  yield* sql`
    ALTER TABLE peer_environment_links ADD COLUMN auto_via_environment_id TEXT
  `;
  yield* sql`
    ALTER TABLE peer_environment_links ADD COLUMN auto_via_label TEXT
  `;

  // A machine the owner unlinked here. Automatic introductions never link
  // it again; only linking it by hand clears the row.
  yield* sql`
    CREATE TABLE IF NOT EXISTS peer_link_tombstones (
      environment_id TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      removed_at TEXT NOT NULL
    )
  `;

  // Introductions still owed to a member that could not be reached, or that
  // has automatic linking off for now. Retried until the member answers
  // linked, already linked, or removed. Holds no pairing codes: a fresh one
  // is fetched from the new machine for every attempt.
  yield* sql`
    CREATE TABLE IF NOT EXISTS peer_auto_link_outbox (
      member_environment_id TEXT NOT NULL,
      new_environment_id TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (member_environment_id, new_environment_id)
    )
  `;
});
