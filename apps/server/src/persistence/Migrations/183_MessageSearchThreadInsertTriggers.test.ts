import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import * as ThreadSearch from "../../orchestration-v2/ThreadSearch.ts";

const createdAt = "2026-12-01T00:00:00.000Z";
const q = (value: string) => "'" + value.replaceAll("'", "''") + "'";

const messageRequest = (input: {
  readonly match: string | null;
  readonly cjkMatch: string | null;
}) => ({
  ...input,
  substrings: "[]",
  shortSpellings: "[]",
  hitLimit: 50,
  projectIds: null,
  excludedThreadIds: "[]",
});

const seedProject = (sql: SqlClient.SqlClient, projectId: string) => sql`
  INSERT INTO projection_projects (
    project_id, title, workspace_root, scripts_json, created_at, updated_at
  ) VALUES (
    ${projectId}, 'Project', '/work/project', '[]', ${createdAt}, ${createdAt}
  )
`;

const seedThread = (
  sql: SqlClient.SqlClient,
  input: {
    readonly id: string;
    readonly projectId: string;
    readonly hiddenParentId?: string;
  },
) => {
  const payload = JSON.stringify({
    id: input.id,
    projectId: input.projectId,
    title: input.id,
    createdAt,
    createdBy: "user",
    lineage:
      input.hiddenParentId === undefined
        ? { parentThreadId: null, relationshipToParent: null, rootThreadId: input.id }
        : {
            parentThreadId: input.hiddenParentId,
            relationshipToParent: "subagent",
            rootThreadId: input.hiddenParentId,
          },
    updatedAt: createdAt,
  });
  return sql`
    INSERT INTO orchestration_v2_projection_threads (
      thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
      created_at, updated_at, payload_json
    ) VALUES (
      ${input.id}, ${input.projectId}, ${input.id}, 'codex', 'full-access', 'default',
      ${createdAt}, ${createdAt}, ${payload}
    )
  `;
};

const seedMessage = (
  sql: SqlClient.SqlClient,
  input: {
    readonly id: string;
    readonly threadId: string;
    readonly text: string;
    readonly cjkBigrams: string | null;
  },
) => {
  const payload = JSON.stringify({
    id: input.id,
    threadId: input.threadId,
    runId: null,
    nodeId: null,
    role: "user",
    text: input.text,
    attachments: [],
    streaming: false,
    createdAt,
    updatedAt: createdAt,
    createdBy: "user",
    creationSource: "web",
  });
  return sql`
    INSERT INTO orchestration_v2_projection_messages (
      message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at,
      payload_json, search_text, cjk_bigrams
    ) VALUES (
      ${input.id}, ${input.threadId}, NULL, NULL, 'user', 0, ${createdAt}, ${createdAt},
      ${payload}, NULL, ${input.cjkBigrams}
    )
  `;
};

const indexCounts = (sql: SqlClient.SqlClient) =>
  sql<{ readonly trigram: number; readonly cjk: number }>`
    SELECT
      (SELECT count(*) FROM orchestration_v2_message_search) AS trigram,
      (SELECT count(*) FROM orchestration_v2_message_cjk_search) AS cjk
  `.pipe(Effect.map((rows) => rows[0]!));

const resultIds = (
  sql: SqlClient.SqlClient,
  input: { readonly match: string | null; readonly cjkMatch: string | null },
) =>
  ThreadSearch.messageHitsQuery(sql, messageRequest(input)).pipe(
    Effect.map((rows) => rows.map((row) => row.messageId)),
  );

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))(
  "183_MessageSearchThreadInsertTriggers",
  (it) => {
    it.effect("repairs stale hidden candidates so they cannot exhaust the trigram cap", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 182 });
        const projectId = "project:migration-183-cap";
        const visibleThread = "thread:migration-183-visible";
        const hiddenThread = "thread:migration-183-hidden";
        yield* seedProject(sql, projectId);
        yield* seedThread(sql, { id: visibleThread, projectId });
        yield* seedThread(sql, {
          id: hiddenThread,
          projectId,
          hiddenParentId: visibleThread,
        });
        // The visible match is older than the stale hidden candidates.
        yield* seedMessage(sql, {
          id: "visible-old",
          threadId: visibleThread,
          text: "older capterm visible 队列",
          cjkBigrams: "队列",
        });
        const hiddenCount = 10_000;
        const rows: string[] = [];
        for (let index = 0; index < hiddenCount; index++) {
          const messageId = `stale-${index}`;
          const payload = JSON.stringify({
            id: messageId,
            threadId: hiddenThread,
            role: "user",
            text: "stale capterm hidden 隐藏",
            streaming: false,
            createdBy: "user",
          });
          rows.push(
            `(${q(messageId)},${q(hiddenThread)},NULL,NULL,'user',0,${q(createdAt)},${q(createdAt)},${q(payload)},NULL,${q("隐藏")})`,
          );
        }
        for (let offset = 0; offset < rows.length; offset += 500) {
          yield* sql.unsafe(
            `INSERT INTO orchestration_v2_projection_messages (
              message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at,
              payload_json, search_text, cjk_bigrams
            ) VALUES ${rows.slice(offset, offset + 500).join(",")}`,
          );
        }
        // Older databases can retain these hidden rows in both indexes.
        yield* sql`
          INSERT INTO orchestration_v2_message_search (rowid, text)
          SELECT rowid, json_extract(payload_json, '$.text')
          FROM orchestration_v2_projection_messages
          WHERE thread_id = ${hiddenThread}
        `;
        yield* sql`
          INSERT INTO orchestration_v2_message_cjk_search (rowid, text)
          SELECT rowid, cjk_bigrams
          FROM orchestration_v2_projection_messages
          WHERE thread_id = ${hiddenThread} AND cjk_bigrams IS NOT NULL
        `;
        assert.deepEqual(yield* indexCounts(sql), {
          trigram: hiddenCount + 1,
          cjk: hiddenCount + 1,
        });
        // 10,000 newer hidden hits fill the trigram candidate cap before the older visible hit.
        assert.deepEqual(yield* resultIds(sql, { match: '"capterm"', cjkMatch: null }), []);
        assert.deepEqual(yield* resultIds(sql, { match: null, cjkMatch: '"队列"' }), [
          "visible-old",
        ]);

        yield* runMigrations({ toMigrationInclusive: 183 });

        assert.deepEqual(yield* indexCounts(sql), { trigram: 1, cjk: 1 });
        assert.deepEqual(yield* resultIds(sql, { match: '"capterm"', cjkMatch: null }), [
          "visible-old",
        ]);
        assert.deepEqual(yield* resultIds(sql, { match: null, cjkMatch: '"队列"' }), [
          "visible-old",
        ]);
      }),
    );
  },
);

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))(
  "183_MessageSearchThreadInsertTriggers missing",
  (it) => {
    it.effect("reindexes rows left missing by pre-183 thread_id visibility moves", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 182 });
        const projectId = "project:migration-183-missing";
        const visibleThread = "thread:migration-183-missing-visible";
        yield* seedProject(sql, projectId);
        yield* seedThread(sql, { id: visibleThread, projectId });
        yield* seedMessage(sql, {
          id: "moved-visible",
          threadId: visibleThread,
          text: "movedvisible 编译",
          cjkBigrams: "编译",
        });
        const [target] = yield* sql<{ readonly rowid: number }>`
          SELECT rowid FROM orchestration_v2_projection_messages WHERE message_id = 'moved-visible'
        `;
        // A hidden-to-visible thread_id-only move before the update trigger watched thread_id
        // leaves the visible message absent from both indexes.
        yield* sql`DELETE FROM orchestration_v2_message_search WHERE rowid = ${target!.rowid}`;
        yield* sql`DELETE FROM orchestration_v2_message_cjk_search WHERE rowid = ${target!.rowid}`;
        assert.deepEqual(yield* indexCounts(sql), { trigram: 0, cjk: 0 });
        assert.deepEqual(yield* resultIds(sql, { match: '"movedvisible"', cjkMatch: null }), []);
        assert.deepEqual(yield* resultIds(sql, { match: null, cjkMatch: '"编译"' }), []);

        yield* runMigrations({ toMigrationInclusive: 183 });

        assert.deepEqual(yield* indexCounts(sql), { trigram: 1, cjk: 1 });
        assert.deepEqual(yield* resultIds(sql, { match: '"movedvisible"', cjkMatch: null }), [
          "moved-visible",
        ]);
        assert.deepEqual(yield* resultIds(sql, { match: null, cjkMatch: '"编译"' }), [
          "moved-visible",
        ]);
      }),
    );
  },
);
