import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Startup subagent-results recovery checks whether each subagent child has a pending
  // app-owned task result or is missing its cross-thread subagent_result transfer.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_subagents_pending_result_idx
    ON orchestration_v2_projection_subagents(child_thread_id, subagent_id)
    WHERE child_thread_id IS NOT NULL
      AND CASE WHEN json_valid(payload_json) THEN
        json_extract(payload_json, '$.origin') = 'app_owned'
        AND json_extract(payload_json, '$.result') IS NULL
        ELSE 0 END
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_context_transfers_subagent_result_idx
    ON orchestration_v2_projection_context_transfers(source_thread_id, target_thread_id)
    WHERE type = 'subagent_result'
  `;
});
