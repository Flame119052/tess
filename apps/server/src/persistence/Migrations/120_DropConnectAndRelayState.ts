import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const pairingLinkColumns = yield* sql<{ readonly name: string }>`
    PRAGMA table_info(auth_pairing_links)
  `;
  const hasColumn = (name: string) => pairingLinkColumns.some((column) => column.name === name);
  if (hasColumn("requires_connect_approval")) {
    yield* sql`
      UPDATE auth_pairing_links
      SET revoked_at = ${DateTime.formatIso(yield* DateTime.now)}
      WHERE requires_connect_approval = 1
        AND consumed_at IS NULL
        AND revoked_at IS NULL
    `;
    yield* sql`ALTER TABLE auth_pairing_links DROP COLUMN requires_connect_approval`;
  }
  if (hasColumn("requested_client_json")) {
    yield* sql`ALTER TABLE auth_pairing_links DROP COLUMN requested_client_json`;
  }
  if (hasColumn("connect_denied")) {
    yield* sql`ALTER TABLE auth_pairing_links DROP COLUMN connect_denied`;
  }

  yield* sql`DROP TABLE IF EXISTS auth_connect_devices`;
  yield* sql`DROP TABLE IF EXISTS scheduled_task_webhook_relay_deliveries`;
});
