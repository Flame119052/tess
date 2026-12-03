import { describe, expect, it } from "@effect/vitest";
import {
  type OrchestrationV2ShellThreadStatus,
  type OrchestrationV2ThreadShell,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import type { ActiveThreadListEntry } from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as TessToolRegistry from "./TessToolRegistry.ts";

const NOW = Date.UTC(2026, 4, 1, 15, 30);

const shell = (input: {
  readonly id: string;
  readonly projectId: string;
  readonly title: string;
  readonly status: OrchestrationV2ShellThreadStatus;
  readonly activeRunId?: string | null;
  readonly branch?: string | null;
  readonly lastError?: string | null;
  readonly latestMessage?: { readonly role: "user" | "assistant"; readonly text: string };
}) =>
  ({
    id: ThreadId.make(input.id),
    projectId: ProjectId.make(input.projectId),
    title: input.title,
    status: input.status,
    activeRunId: input.activeRunId == null ? null : RunId.make(input.activeRunId),
    branch: input.branch ?? null,
    worktreePath: null,
    updatedAt: DateTime.makeUnsafe(NOW),
    lastError: input.lastError ?? null,
    archivedAt: null,
    ...(input.latestMessage === undefined
      ? {}
      : {
          latestVisibleMessage: {
            id: `message-${input.id}`,
            role: input.latestMessage.role,
            text: input.latestMessage.text,
          },
        }),
  }) as unknown as OrchestrationV2ThreadShell;

const entries: ReadonlyArray<ActiveThreadListEntry> = [
  { id: ThreadId.make("thread-run"), projectId: ProjectId.make("project-1"), title: "Ship it" },
  { id: ThreadId.make("thread-idle"), projectId: ProjectId.make("project-2"), title: "Quiet one" },
] as unknown as ReadonlyArray<ActiveThreadListEntry>;

const shells = [
  shell({
    id: "thread-run",
    projectId: "project-1",
    title: "Ship it",
    status: "running",
    activeRunId: "run-1",
    branch: "feat/tess-agent-runtime",
    latestMessage: { role: "assistant", text: "Running the tests now." },
  }),
  shell({
    id: "thread-idle",
    projectId: "project-2",
    title: "Quiet one",
    status: "idle",
    lastError: "Build failed",
  }),
];

const layerRegistry = TessToolRegistry.layer.pipe(
  Layer.provide(
    Layer.mock(ThreadManagementService.ThreadManagementService)({
      listProjectThreads: () => Effect.succeed(entries),
      getShellSnapshot: () =>
        Effect.succeed({
          schemaVersion: 1,
          snapshotSequence: 1,
          threads: shells,
          archivedThreads: [],
        }),
      getThreadShell: (threadId) =>
        Effect.succeed(shells.find((candidate) => candidate.id === threadId) ?? null),
      getTimelinePage: () =>
        Effect.succeed({
          items: [
            { position: 1, item: { type: "user_message", messageId: "message-1" } },
            { position: 2, item: { type: "assistant_message", messageId: "message-2" } },
          ],
          totalItems: 2,
          hasMore: false,
          hasEarlier: false,
        } as never),
      getThreadRecords: () =>
        Effect.succeed({
          messages: [
            { id: "message-1", role: "user", text: "Can you check the build?" },
            { id: "message-2", role: "assistant", text: "Running the tests now." },
          ],
        } as never),
    }),
  ),
  Layer.provide(
    Layer.mock(ProjectService.ProjectService)({
      listShells: () =>
        Effect.succeed([
          { id: ProjectId.make("project-1"), title: "Tess runtime" },
          { id: ProjectId.make("project-2"), title: "Fork" },
        ] as never),
    }),
  ),
);

describe("TessToolRegistry", () => {
  it.effect("advertises the read tools Tess may call on her own", () =>
    Effect.gen(function* () {
      const registry = yield* TessToolRegistry.TessToolRegistry;
      const descriptors = yield* registry.descriptors;
      expect(descriptors.map((descriptor) => descriptor.name).toSorted()).toEqual([
        "get_current_time",
        "list_active_threads",
        "read_thread_summary",
      ]);
      for (const descriptor of descriptors) {
        expect(descriptor.riskLevel).toBe("read");
        expect(descriptor.parameters).toMatchObject({ type: "object" });
      }
    }).pipe(Effect.provide(layerRegistry)),
  );

  it.effect("answers the time from the server's clock in the local zone", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const registry = yield* TessToolRegistry.TessToolRegistry;
      const result = yield* registry.execute(
        "get_current_time",
        {},
        { sessionId: "default", turnId: "turn-1", callId: "call-1" },
      );
      expect(result.isError).toBeUndefined();
      const output = JSON.parse(result.output) as Record<string, unknown>;
      expect(output.iso).toBe(DateTime.formatIso(DateTime.makeUnsafe(NOW)));
      expect(output.localDate).toContain("2026");
      expect(output.timeZone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC");
    }).pipe(Effect.provide(layerRegistry)),
  );

  it.effect("lists live threads with their project and latest message", () =>
    Effect.gen(function* () {
      const registry = yield* TessToolRegistry.TessToolRegistry;
      const result = yield* registry.execute(
        "list_active_threads",
        {},
        { sessionId: "default", turnId: "turn-1", callId: "call-1" },
      );
      const output = JSON.parse(result.output) as {
        readonly total: number;
        readonly runningCount: number;
        readonly threads: ReadonlyArray<Record<string, unknown>>;
      };
      expect(output.total).toBe(2);
      expect(output.runningCount).toBe(1);
      expect(output.threads[0]).toMatchObject({
        threadId: "thread-run",
        title: "Ship it",
        projectTitle: "Tess runtime",
        running: true,
        latestMessagePreview: "Running the tests now.",
      });
      expect(output.threads[1]).toMatchObject({ threadId: "thread-idle", running: false });
    }).pipe(Effect.provide(layerRegistry)),
  );

  it.effect("filters to running threads and by project, and caps the page", () =>
    Effect.gen(function* () {
      const registry = yield* TessToolRegistry.TessToolRegistry;
      const running = yield* registry.execute(
        "list_active_threads",
        { onlyRunning: true, limit: 1 },
        { sessionId: "default", turnId: "turn-1", callId: "call-1" },
      );
      const runningOutput = JSON.parse(running.output) as {
        readonly total: number;
        readonly threads: ReadonlyArray<{ readonly threadId: string }>;
      };
      expect(runningOutput.threads.map((thread) => thread.threadId)).toEqual(["thread-run"]);

      const filtered = yield* registry.execute(
        "list_active_threads",
        { projectContains: "fork" },
        { sessionId: "default", turnId: "turn-1", callId: "call-1" },
      );
      const filteredOutput = JSON.parse(filtered.output) as {
        readonly threads: ReadonlyArray<{ readonly threadId: string }>;
      };
      expect(filteredOutput.threads.map((thread) => thread.threadId)).toEqual(["thread-idle"]);

      const capped = yield* registry.execute(
        "list_active_threads",
        { limit: 1 },
        { sessionId: "default", turnId: "turn-1", callId: "call-1" },
      );
      expect(
        (JSON.parse(capped.output) as { readonly threads: ReadonlyArray<unknown> }).threads,
      ).toHaveLength(1);
    }).pipe(Effect.provide(layerRegistry)),
  );

  it.effect("reads a thread summary with its recent messages", () =>
    Effect.gen(function* () {
      const registry = yield* TessToolRegistry.TessToolRegistry;
      const result = yield* registry.execute(
        "read_thread_summary",
        { threadId: "thread-run", messageLimit: 2 },
        { sessionId: "default", turnId: "turn-1", callId: "call-1" },
      );
      expect(result.isError).toBeUndefined();
      const output = JSON.parse(result.output) as {
        readonly running: boolean;
        readonly recentMessages: ReadonlyArray<{ readonly role: string; readonly text: string }>;
      };
      expect(output).toMatchObject({
        threadId: "thread-run",
        title: "Ship it",
        status: "running",
        running: true,
        branch: "feat/tess-agent-runtime",
      });
      expect(output.recentMessages).toEqual([
        { role: "user", text: "Can you check the build?" },
        { role: "assistant", text: "Running the tests now." },
      ]);
    }).pipe(Effect.provide(layerRegistry)),
  );

  it.effect("reports an unregistered tool instead of running something else", () =>
    Effect.gen(function* () {
      const registry = yield* TessToolRegistry.TessToolRegistry;
      expect(yield* registry.get("delete_everything")).toEqual(Option.none());
      const failure = yield* Effect.flip(
        registry.execute(
          "delete_everything",
          {},
          {
            sessionId: "default",
            turnId: "turn-1",
            callId: "call-1",
          },
        ),
      );
      expect(failure._tag).toBe("TessToolNotFoundError");
    }).pipe(Effect.provide(layerRegistry)),
  );
});
