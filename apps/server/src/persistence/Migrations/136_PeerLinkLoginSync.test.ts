import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import migration from "./136_PeerLinkLoginSync.ts";

it.effect("turns provider sign-ins off for links another machine introduced", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      CREATE TABLE peer_environment_links (
        environment_id TEXT PRIMARY KEY,
        auto_via_environment_id TEXT
      )
    `;
    yield* sql`
      INSERT INTO peer_environment_links (environment_id, auto_via_environment_id)
      VALUES ('environment-by-hand', NULL), ('environment-introduced', 'environment-mac')
    `;
    yield* migration;
    yield* migration;
    const rows = yield* sql<{
      readonly environment_id: string;
      readonly provider_login_sync: number;
    }>`
      SELECT environment_id, provider_login_sync FROM peer_environment_links
      ORDER BY environment_id
    `;
    assert.deepStrictEqual(
      rows.map((row) => [row.environment_id, row.provider_login_sync]),
      [
        ["environment-by-hand", 1],
        ["environment-introduced", 0],
      ],
    );
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
