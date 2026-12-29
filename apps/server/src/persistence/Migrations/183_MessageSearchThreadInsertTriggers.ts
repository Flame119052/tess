import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import {
  rebuildMessageSearch,
  recreateMessageSearchTriggers,
} from "../../orchestration-v2/messageSearchIndex.ts";

// Earlier versions could leave stale hidden rows or miss visible rows after a message's
// thread_id changed, so replace the triggers and rebuild both indexes once from the messages.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* recreateMessageSearchTriggers(sql);
  yield* rebuildMessageSearch(sql);
});
