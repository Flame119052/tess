import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`
    PRAGMA table_info(peer_environment_links)
  `;

  // Whether provider sign-ins may be sent to this linked machine. Off still
  // allows install tells; the per-provider opt-out lives in settings instead.
  // A link another machine introduced starts off: the owner never chose to
  // send it sign-ins, and the machine that introduced it may withhold them.
  if (!columns.some((column) => column.name === "provider_login_sync")) {
    yield* sql`
      ALTER TABLE peer_environment_links ADD COLUMN provider_login_sync INTEGER NOT NULL DEFAULT 1
    `;
    yield* sql`
      UPDATE peer_environment_links SET provider_login_sync = 0
      WHERE auto_via_environment_id IS NOT NULL
    `;
  }
});
