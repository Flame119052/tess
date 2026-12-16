import { assert, it } from "@effect/vitest";
import { EventId, ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Tracer from "effect/Tracer";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectStore from "./ProjectStore.ts";

const layerTest = ProjectStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory));

const traceProjectReads = () => {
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

const projectReadCount = (statements: ReadonlyArray<string>) =>
  statements.filter((statement) => /\bprojection_projects\b/i.test(statement)).length;

const createProject = (
  projects: ProjectStore.ProjectStoreV2["Service"],
  projectId: ProjectId,
  title: string,
  sequence: number,
) => {
  const at = "2026-03-24T00:00:00.000Z";
  return projects.apply({
    sequence,
    eventId: EventId.make(`event:project-cache:${sequence}`),
    aggregateKind: "project",
    aggregateId: projectId,
    occurredAt: at,
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    type: "project.created",
    payload: {
      projectId,
      title,
      workspaceRoot: `/tmp/${title}`,
      defaultModelSelection: null,
      scripts: [],
      createdAt: at,
      updatedAt: at,
    },
  });
};

it.layer(layerTest)("ProjectStore hot caches", (it) => {
  it.effect(
    "serves project reads from memory, invalidates written projects, and notices raw SQL writes",
    () =>
      Effect.gen(function* () {
        const projects = yield* ProjectStore.ProjectStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const first = ProjectId.make("project-cache-first");
        const second = ProjectId.make("project-cache-second");
        yield* createProject(projects, first, "First", 1);
        yield* createProject(projects, second, "Second", 2);
        yield* projects.get(first);
        yield* projects.get(second);
        yield* projects.getShell(first);
        yield* projects.getShell(second);

        {
          const { statements, tracer } = traceProjectReads();
          assert.equal(
            Option.getOrNull(yield* projects.get(first).pipe(Effect.withTracer(tracer)))?.title,
            "First",
          );
          assert.equal(projectReadCount(statements), 0);
        }
        {
          const { statements, tracer } = traceProjectReads();
          assert.equal(
            Option.getOrNull(yield* projects.getShell(second).pipe(Effect.withTracer(tracer)))
              ?.title,
            "Second",
          );
          assert.equal(projectReadCount(statements), 0);
        }

        const at = "2026-03-24T00:01:00.000Z";
        yield* projects.apply({
          sequence: 3,
          eventId: EventId.make("event:project-cache:first-renamed"),
          aggregateKind: "project",
          aggregateId: first,
          occurredAt: at,
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          type: "project.meta-updated",
          payload: { projectId: first, title: "First renamed", updatedAt: at },
        });
        {
          const { statements, tracer } = traceProjectReads();
          assert.equal(
            Option.getOrNull(yield* projects.get(first).pipe(Effect.withTracer(tracer)))?.title,
            "First renamed",
          );
          assert.isAbove(projectReadCount(statements), 0);
        }
        {
          const { statements, tracer } = traceProjectReads();
          assert.equal(
            Option.getOrNull(yield* projects.get(second).pipe(Effect.withTracer(tracer)))?.title,
            "Second",
          );
          assert.equal(projectReadCount(statements), 0);
        }

        yield* sql`
          UPDATE projection_projects SET title = 'External write' WHERE project_id = ${first}
        `;
        {
          const { statements, tracer } = traceProjectReads();
          assert.equal(
            Option.getOrNull(yield* projects.get(first).pipe(Effect.withTracer(tracer)))?.title,
            "External write",
          );
          assert.isAbove(projectReadCount(statements), 0);
        }
      }),
  );
});
