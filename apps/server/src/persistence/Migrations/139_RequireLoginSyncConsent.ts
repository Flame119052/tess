import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Preview builds of migration 136 cannot distinguish inherited sharing from explicit consent.
  yield* sql`UPDATE peer_environment_links SET provider_login_sync = 0 WHERE provider_login_sync <> 0`;
});
