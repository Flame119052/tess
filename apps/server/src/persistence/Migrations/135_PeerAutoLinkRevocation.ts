import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Which environment a peer-link session was minted for, so unlinking that
  // environment revokes the session here too. NULL on every other session,
  // and on peer sessions from before this column.
  yield* sql`
    ALTER TABLE auth_sessions ADD COLUMN peer_environment_id TEXT
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS auth_sessions_peer_environment_idx
    ON auth_sessions(peer_environment_id)
  `;

  // Whether an owed introduction is still being retried, and when it is next
  // due. A skipped row is kept visible and never retried again.
  yield* sql`
    ALTER TABLE peer_auto_link_outbox ADD COLUMN status TEXT NOT NULL DEFAULT 'pending'
  `;
  yield* sql`
    ALTER TABLE peer_auto_link_outbox ADD COLUMN next_attempt_at TEXT
  `;
});
