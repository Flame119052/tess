import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import migration from "./138_PeerLinkLoginSync.ts";
import requireConsent from "./139_RequireLoginSyncConsent.ts";

it.effect("requires opt-in for both existing and introduced links", () =>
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
        ["environment-by-hand", 0],
        ["environment-introduced", 0],
      ],
    );
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("clears inherited consent when a preview already ran migration 136", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE peer_environment_links (
      environment_id TEXT PRIMARY KEY, provider_login_sync INTEGER NOT NULL DEFAULT 1
    )`;
    yield* sql`INSERT INTO peer_environment_links (environment_id) VALUES ('manual')`;
    yield* requireConsent;
    const rows = yield* sql<{ readonly provider_login_sync: number }>`
      SELECT provider_login_sync FROM peer_environment_links
    `;
    assert.deepStrictEqual(
      rows.map((row) => row.provider_login_sync),
      [0],
    );
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
