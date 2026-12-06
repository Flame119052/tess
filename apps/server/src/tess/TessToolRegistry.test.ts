import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  type OrchestrationV2ShellThreadStatus,
  type OrchestrationV2ThreadShell,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import type { ActiveThreadListEntry } from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as TessActivityAwarenessService from "./TessActivityAwarenessService.ts";
import * as TessKernel from "./TessKernelService.ts";
import * as TessMindService from "./mind/TessMindService.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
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

const sentMessages: Array<Record<string, unknown>> = [];
const interruptions: Array<Record<string, unknown>> = [];

const layerPullRequests = Layer.mock(PullRequestService.PullRequestService)({
  list: () =>
    Effect.succeed({
      entries: [
        {
          projectId: ProjectId.make("project-1"),
          host: "github.com",
          repository: "Flame119052/t3code",
          number: 12,
          title: "Add Tess tools",
          url: "https://github.com/Flame119052/t3code/pull/12",
          state: "open",
        },
      ],
    } as never),
  checks: () =>
    Effect.succeed({
      state: "open",
      checks: [
        { name: "typecheck", status: "success", description: null, url: null },
        { name: "test", status: "failure", description: "worker test failed", url: null },
      ],
    } as never),
});

const layerRegistry = TessToolRegistry.layer.pipe(
  Layer.provide(
    Layer.mock(ThreadManagementService.ThreadManagementService)({
      listProjectThreads: () => Effect.succeed(entries),
      getThreadShell: (threadId) =>
        Effect.succeed(shells.find((shell) => shell.id === threadId) ?? null),
      getShellSnapshot: () =>
        Effect.succeed({
          schemaVersion: 1,
          snapshotSequence: 1,
          threads: shells,
          archivedThreads: [],
        }),
      sendToThread: (input) => {
        sentMessages.push({ ...input });
        return Effect.succeed({
          run: { id: "run-sent", status: "running" },
          delivery: "started",
        } as never);
      },
      interruptThread: (input) => {
        interruptions.push({ ...input });
        return Effect.succeed({ type: "interrupt_requested" } as never);
      },
    }),
  ),
  Layer.provide(layerPullRequests),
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
        "check_project_ci",
        "get_current_time",
        "interrupt_thread",
        "list_active_threads",
        "open_thread",
        "read_thread_summary",
        "send_thread_message",
      ]);
      for (const descriptor of descriptors) {
        expect(descriptor.parameters).toMatchObject({ type: "object" });
      }
      expect(
        descriptors.find((descriptor) => descriptor.name === "send_thread_message")?.riskLevel,
      ).toBe("destructive");
      expect(
        descriptors.find((descriptor) => descriptor.name === "interrupt_thread")?.riskLevel,
      ).toBe("destructive");
      expect(descriptors.find((descriptor) => descriptor.name === "open_thread")?.riskLevel).toBe(
        "reversible",
      );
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

  it.effect("opens a thread through a typed client action", () =>
    Effect.gen(function* () {
      const registry = yield* TessToolRegistry.TessToolRegistry;
      const result = yield* registry.execute(
        "open_thread",
        { threadId: "thread-run" },
        { sessionId: "default", turnId: "turn-1", callId: "call-open" },
      );
      expect(result.isError).toBeUndefined();
      expect(JSON.parse(result.output)).toMatchObject({
        ok: true,
        clientAction: {
          type: "open_thread",
          threadId: "thread-run",
          projectId: "project-1",
          title: "Ship it",
        },
      });
    }).pipe(Effect.provide(layerRegistry)),
  );

  it.effect("sends a thread message and names its interrupt reverse action", () =>
    Effect.gen(function* () {
      const registry = yield* TessToolRegistry.TessToolRegistry;
      const result = yield* registry.execute(
        "send_thread_message",
        { threadId: "thread-run", message: "Please finish the fix" },
        {
          sessionId: "default",
          turnId: "turn-1",
          callId: "call-send",
          ownerRequest: "  Tell them to finish it.\nDon't push.  ",
        },
      );
      expect(result.isError).toBeUndefined();
      expect(JSON.parse(result.output)).toMatchObject({
        ok: true,
        threadId: "thread-run",
        runId: "run-sent",
        delivery: "started",
        reverseAction: { tool: "interrupt_thread", threadId: "thread-run", runId: "run-sent" },
      });
      expect(sentMessages.at(-1)).toMatchObject({
        threadId: "thread-run",
        projectId: "project-1",
        text: "Tess's summary:\nPlease finish the fix\n\nOwner's request (verbatim):\n  Tell them to finish it.\nDon't push.  ",
        mode: "auto",
      });
    }).pipe(Effect.provide(layerRegistry)),
  );

  it.effect("interrupts a thread as the reverse action", () =>
    Effect.gen(function* () {
      const registry = yield* TessToolRegistry.TessToolRegistry;
      const result = yield* registry.execute(
        "interrupt_thread",
        { threadId: "thread-run", runId: "run-sent", reason: "Krish stopped it" },
        { sessionId: "default", turnId: "turn-1", callId: "call-stop" },
      );
      expect(JSON.parse(result.output)).toMatchObject({ ok: true, status: "interrupt_requested" });
      expect(interruptions.at(-1)).toMatchObject({
        threadId: "thread-run",
        runId: "run-sent",
        reason: "Krish stopped it",
      });
    }).pipe(Effect.provide(layerRegistry)),
  );

  it.effect("reports failing CI checks for a project pull request", () =>
    Effect.gen(function* () {
      const registry = yield* TessToolRegistry.TessToolRegistry;
      const result = yield* registry.execute(
        "check_project_ci",
        { projectContains: "tess" },
        { sessionId: "default", turnId: "turn-1", callId: "call-ci" },
      );
      expect(result.isError).toBeUndefined();
      expect(JSON.parse(result.output)).toMatchObject({
        ok: true,
        status: "failing",
        pullRequest: { number: 12, title: "Add Tess tools" },
        summary: { total: 2, pending: 0, failing: 1 },
      });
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

  it.effect(
    "registers deep-recall and proactivity tools with strict speaker privacy when mind services are provided",
    () =>
      Effect.gen(function* () {
        const kernel = yield* TessKernel.TessKernelService;
        yield* kernel.run((stores) => {
          stores.memory.remember({
            text: "Krish moved the quarterly demo to Porto on 14 May.",
            kind: "semantic",
            scope: "tess/owner",
            provenance: "test",
            subject: "owner",
          });
          stores.memory.remember({
            text: "Project rule: tickets must be verified in the nightly app.",
            kind: "semantic",
            scope: ProjectId.make("project-1"),
            provenance: "test",
            subject: "owner",
          });
          const maya = stores.mind.graph.upsertEntity({
            kind: "person",
            name: "Maya",
            subject: "owner",
          }).entity;
          const lisbon = stores.mind.graph.upsertEntity({
            kind: "place",
            name: "Lisbon",
            subject: "owner",
          }).entity;
          const porto = stores.mind.graph.upsertEntity({
            kind: "place",
            name: "Porto",
            subject: "owner",
          }).entity;
          stores.mind.graph.addFact({
            src: maya.id,
            rel: "lives in",
            dst: lisbon.id,
            fact: "Maya lived in Lisbon",
            subject: "owner",
            validFrom: Date.UTC(2025, 0, 1),
            exclusive: true,
            sources: ["m1"],
          });
          stores.mind.graph.addFact({
            src: maya.id,
            rel: "lives in",
            dst: porto.id,
            fact: "Maya lives in Porto",
            subject: "owner",
            validFrom: Date.UTC(2026, 0, 1),
            exclusive: true,
            sources: ["m2"],
          });
        });

        const registry = yield* TessToolRegistry.TessToolRegistry;
        const ownerCtx = {
          sessionId: "default",
          turnId: "t1",
          callId: "c1",
          speakerSubject: "owner" as const,
        };
        const guestCtx = {
          sessionId: "default",
          turnId: "t2",
          callId: "c2",
          speakerSubject: "guest:sam" as const,
        };
        const unknownCtx = {
          sessionId: "default",
          turnId: "t3",
          callId: "c3",
          speakerSubject: "unknown" as const,
        };

        const searchOwner = yield* registry.execute(
          "search_memory",
          { query: "Porto demo" },
          ownerCtx,
        );
        expect(searchOwner.output).toContain("Porto");

        const searchUnknown = yield* registry.execute(
          "search_memory",
          { query: "Porto demo" },
          unknownCtx,
        );
        expect(searchUnknown.output).not.toContain("quarterly demo");

        const timelineOwner = yield* registry.execute("lookup_timeline", { limit: 5 }, ownerCtx);
        expect(timelineOwner.output).toContain("T3 Code");

        const timelineGuest = yield* registry.execute("lookup_timeline", { limit: 5 }, guestCtx);
        expect(timelineGuest.output).not.toContain("T3 Code");
        expect(timelineGuest.output).toContain("private to the owner");

        const graphHistory = yield* registry.execute(
          "lookup_knowledge_graph",
          { entity: "Maya", includeHistory: true },
          ownerCtx,
        );
        expect(graphHistory.output).toContain("Porto");
        expect(graphHistory.output).toContain("Lisbon");

        const projectMem = yield* registry.execute(
          "lookup_project_memory",
          { project: "Tess runtime", query: "tickets" },
          ownerCtx,
        );
        expect(projectMem.output).toContain("nightly app");

        const nudged = yield* registry.execute(
          "proactivity_meter",
          { action: "nudge", delta: 0.2, topic: "ci" },
          ownerCtx,
        );
        expect(nudged.output).toContain("0.7");

        const guestMeter = yield* registry.execute(
          "proactivity_meter",
          { action: "read" },
          guestCtx,
        );
        expect(guestMeter.isError).toBe(true);
      }).pipe(
        Effect.provide(
          (() => {
            const layerKernel = TessKernel.layer.pipe(
              Layer.provide(
                ConfigProvider.layer(
                  ConfigProvider.fromUnknown({ T3_TESS_RETENTION_OK: '[["codex","gpt-5"]]' }),
                ),
              ),
              Layer.provide(ServerConfig.layerTest(".", { prefix: "t3-tess-tools-" })),
              Layer.provide(NodeServices.layer),
            );
            const layerMind = TessMindService.layer.pipe(
              Layer.provide(layerKernel),
              Layer.provide(ServerConfig.layerTest(".", { prefix: "t3-tess-tools-mind-" })),
              Layer.provide(NodeServices.layer),
            );
            const layerActivity = Layer.mock(
              TessActivityAwarenessService.TessActivityAwarenessService,
            )({
              list: () =>
                Effect.succeed({
                  entries: [
                    {
                      id: "a1",
                      appName: "T3 Code",
                      windowTitle: "Tess runtime",
                      startedAt: "2026-12-05T09:00:00.000Z",
                      endedAt: "2026-12-05T09:15:00.000Z",
                      durationMs: 900_000,
                      url: null,
                    },
                  ],
                } as never),
            });
            const fullRegistry = TessToolRegistry.layer.pipe(
              Layer.provide(layerPullRequests),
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
                }),
              ),
              Layer.provide(
                Layer.mock(ProjectService.ProjectService)({
                  listShells: () =>
                    Effect.succeed([
                      {
                        id: ProjectId.make("project-1"),
                        title: "Tess runtime",
                        workspaceRoot: "/nonexistent/project-1",
                        archivedAt: null,
                      },
                      {
                        id: ProjectId.make("project-2"),
                        title: "Fork",
                        workspaceRoot: "/nonexistent/project-2",
                        archivedAt: null,
                      },
                    ] as never),
                }),
              ),
              Layer.provide(layerKernel),
              Layer.provide(layerMind),
              Layer.provide(layerActivity),
            );
            return Layer.mergeAll(fullRegistry, layerKernel);
          })(),
        ),
        Effect.scoped,
      ),
  );
});
