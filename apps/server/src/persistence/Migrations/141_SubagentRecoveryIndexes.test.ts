import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";

import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { runMigrations } from "../Migrations.ts";

const sqliteLayer = NodeSqliteClient.layer({ filename: ":memory:" });
const layer = it.layer(
  Layer.mergeAll(
    sqliteLayer,
    ProjectionStore.layer.pipe(
      Layer.provide(sqliteLayer),
      Layer.provide(NodeCrypto.layerDigest),
      Layer.provide(NodeServices.layer),
    ),
  ),
);

const updatedAt = "2026-12-18T00:00:00.000Z";

layer("141_SubagentRecoveryIndexes", (it) => {
  it.effect(
    "upgrades from 140 to 141, stays no-op on repeat launch, and indexes subagent-results recovery",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const projections = yield* ProjectionStore.ProjectionStoreV2;

        // Post-upgrade path: start at migration 140 with settled and unsettled subagents.
        yield* runMigrations({ toMigrationInclusive: 140 });
        const parentId = ThreadId.make("thread:parent:141");
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            created_at, updated_at, payload_json
          ) VALUES (
            ${parentId}, 'project:141', 'Parent', 'codex', 'full-access', 'default',
            ${updatedAt}, ${updatedAt},
            ${JSON.stringify({ id: parentId, projectId: "project:141" })}
          )
        `;
        for (let index = 0; index < 20; index += 1) {
          const childId = ThreadId.make(`thread:subagent:settled:${index}`);
          yield* sql`
            INSERT INTO orchestration_v2_projection_threads (
              thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
              created_at, updated_at, payload_json
            ) VALUES (
              ${childId}, 'project:141', ${`Settled ${index}`}, 'codex', 'full-access', 'default',
              ${updatedAt}, ${updatedAt},
              ${JSON.stringify({
                id: childId,
                lineage: {
                  parentThreadId: parentId,
                  relationshipToParent: "subagent",
                  rootThreadId: parentId,
                },
                forkedFrom: { type: "node", nodeId: `node:settled:${index}` },
              })}
            )
          `;
          yield* sql`
            INSERT INTO orchestration_v2_projection_runs (
              run_id, thread_id, ordinal, provider, status, requested_at, payload_json
            ) VALUES (
              ${`run:settled:${index}`}, ${childId}, 1, 'codex', 'completed', ${updatedAt},
              ${JSON.stringify({ id: `run:settled:${index}`, delegatedTaskId: `subagent:settled:${index}` })}
            )
          `;
          yield* sql`
            INSERT INTO orchestration_v2_projection_subagents (
              subagent_id, thread_id, parent_node_id, provider, child_thread_id, origin, status,
              updated_at, payload_json
            ) VALUES (
              ${`subagent:settled:${index}`}, ${parentId}, ${`node:settled:${index}`}, 'codex',
              ${childId}, 'app_owned', 'completed', ${updatedAt},
              ${JSON.stringify({ origin: "app_owned", result: { summary: "done" } })}
            )
          `;
          yield* sql`
            INSERT INTO orchestration_v2_projection_context_transfers (
              context_transfer_id, source_thread_id, target_thread_id, type, status, updated_at,
              payload_json
            ) VALUES (
              ${`transfer:settled:${index}`}, ${childId}, ${parentId}, 'subagent_result',
              'consumed', ${updatedAt}, '{}'
            )
          `;
        }
        const unsettledId = ThreadId.make("thread:subagent:unsettled");
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            created_at, updated_at, payload_json
          ) VALUES (
            ${unsettledId}, 'project:141', 'Unsettled', 'codex', 'full-access', 'default',
            ${updatedAt}, ${updatedAt},
            ${JSON.stringify({
              id: unsettledId,
              lineage: {
                parentThreadId: parentId,
                relationshipToParent: "subagent",
                rootThreadId: parentId,
              },
              forkedFrom: { type: "node", nodeId: "node:unsettled" },
            })}
          )
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_runs (
            run_id, thread_id, ordinal, provider, status, requested_at, payload_json
          ) VALUES (
            'run:unsettled', ${unsettledId}, 1, 'codex', 'completed', ${updatedAt},
            ${JSON.stringify({ id: "run:unsettled", delegatedTaskId: "subagent:unsettled" })}
          )
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_subagents (
            subagent_id, thread_id, parent_node_id, provider, child_thread_id, origin, status,
            updated_at, payload_json
          ) VALUES (
            'subagent:unsettled', ${parentId}, 'node:unsettled', 'codex',
            ${unsettledId}, 'app_owned', 'completed', ${updatedAt},
            ${JSON.stringify({ origin: "app_owned", result: null })}
          )
        `;

        const upgraded = yield* runMigrations();
        assert.deepStrictEqual(upgraded, [[141, "SubagentRecoveryIndexes"]]);

        // Repeat launch: schema is current and migrations do not re-run.
        assert.deepStrictEqual(yield* runMigrations(), []);

        const statements: Array<ReturnType<Statement.Statement<unknown>["compile"]>> = [];
        const observe: Statement.Transformer = (statement) => {
          statements.push(statement.compile());
          return Effect.succeed(statement);
        };
        const recovered = yield* projections
          .getRecoveryThreadIds("subagent-results")
          .pipe(Effect.provideService(Statement.CurrentTransformer, observe));
        assert.deepStrictEqual(recovered, [unsettledId]);

        const [query, params] = statements[0]!;
        const plan = yield* sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, params);
        assert.isTrue(
          plan.some((row) =>
            row.detail.includes("orchestration_v2_projection_subagents_pending_result_idx"),
          ),
        );
        assert.isTrue(
          plan.some((row) =>
            row.detail.includes(
              "orchestration_v2_projection_context_transfers_subagent_result_idx",
            ),
          ),
        );
      }),
  );
});
