import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  EventId,
  type ModelSelection,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Tracer from "effect/Tracer";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const layerTest = ProjectionStore.layer.pipe(
  Layer.provide(NodeCrypto.layerDigest),
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;

const traceProjectionReads = () => {
  const statements: Array<string> = [];
  const tracer = Tracer.make({
    span(options) {
      const span = new Tracer.NativeSpan(options);
      const end = span.end.bind(span);
      span.end = (endTime, exit) => {
        end(endTime, exit);
        const query = span.attributes.get("db.query.text");
        if (typeof query === "string") statements.push(query);
      };
      return span;
    },
  });
  return { statements, tracer };
};

const projectionReadCount = (statements: ReadonlyArray<string>) =>
  statements.filter((statement) => /\borchestration_v2_projection_threads\b/i.test(statement))
    .length;

const createThread = (
  store: ProjectionStore.ProjectionStoreV2["Service"],
  threadId: ThreadId,
  title: string,
  sequence: number,
) => {
  const now = DateTime.makeUnsafe("2026-07-28T00:00:00.000Z");
  return store.apply({
    id: EventId.make(`event:cache:${sequence}:thread-created`),
    type: "thread.created",
    threadId,
    occurredAt: now,
    payload: {
      createdBy: "user",
      creationSource: "web",
      id: threadId,
      projectId: ProjectId.make(`project:cache:${sequence}`),
      title,
      providerInstanceId: modelSelection.instanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: threadId,
      },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
  });
};

it.layer(layerTest)("ProjectionStore hot caches", (it) => {
  it.effect(
    "serves thread reads from memory, invalidates only written threads, and notices raw SQL writes",
    () =>
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const first = ThreadId.make("thread:cache:first");
        const second = ThreadId.make("thread:cache:second");
        yield* createThread(store, first, "First", 1);
        yield* createThread(store, second, "Second", 2);

        const firstBefore = yield* store.getThread(first);
        yield* store.getThread(second);
        yield* store.getThreadShell(second);
        yield* store.getThreadShell(first);
        // Migration backfills can finish while the first shell read is in flight; the second read is the steady-state prime.
        yield* store.getThreadShell(second);
        yield* store.getThreadShell(first);
        {
          const { statements, tracer } = traceProjectionReads();
          assert.deepEqual(
            (yield* store.getThread(first).pipe(Effect.withTracer(tracer))).title,
            "First",
          );
          assert.equal(projectionReadCount(statements), 0);
        }
        {
          const { statements, tracer } = traceProjectionReads();
          assert.equal(
            (yield* store.getThreadShell(second).pipe(Effect.withTracer(tracer)))?.title,
            "Second",
          );
          assert.equal(projectionReadCount(statements), 0);
        }
        {
          const { statements, tracer } = traceProjectionReads();
          assert.equal(
            (yield* store.findThread(first).pipe(Effect.withTracer(tracer)))?.title,
            "First",
          );
          assert.equal(projectionReadCount(statements), 0);
        }

        const now = DateTime.makeUnsafe("2026-07-28T00:01:00.000Z");
        yield* store.apply({
          id: EventId.make("event:cache:first-renamed"),
          type: "thread.metadata-updated",
          threadId: first,
          occurredAt: now,
          payload: { ...firstBefore, title: "First renamed", updatedAt: now },
        });
        {
          const { statements, tracer } = traceProjectionReads();
          assert.equal(
            (yield* store.getThread(first).pipe(Effect.withTracer(tracer))).title,
            "First renamed",
          );
          assert.isAbove(projectionReadCount(statements), 0);
        }
        {
          const { statements, tracer } = traceProjectionReads();
          assert.equal(
            (yield* store.getThread(second).pipe(Effect.withTracer(tracer))).title,
            "Second",
          );
          assert.equal(projectionReadCount(statements), 0);
        }

        yield* sql`
          UPDATE orchestration_v2_projection_threads
          SET title = 'External write', payload_json = json_set(payload_json, '$.title', 'External write')
          WHERE thread_id = ${first}
        `;
        {
          const { statements, tracer } = traceProjectionReads();
          assert.equal(
            (yield* store.getThread(first).pipe(Effect.withTracer(tracer))).title,
            "External write",
          );
          assert.isAbove(projectionReadCount(statements), 0);
        }
      }),
  );
});
