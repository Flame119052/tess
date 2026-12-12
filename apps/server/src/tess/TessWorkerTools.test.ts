// oxlint-disable effecttsgo/global-date -- worker timestamps are small deterministic view fixtures.
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import type { WorkerRecord } from "./workers/WorkerCoordinator.ts";
import type { TessToolExecutionContext } from "./TessToolRegistry.ts";
import { makeTessWorkerTools } from "./TessWorkerTools.ts";
import { TessWorkerService, type TessWorkerStartResult } from "./TessWorkerService.ts";

const workerRecord = (overrides?: Partial<WorkerRecord>): WorkerRecord => ({
  handle: "w1",
  environmentId: null,
  machine: "the iMac",
  threadId: "thread-1",
  projectId: "project-1",
  repoKey: "github.com/flame119052/tess-music",
  spokenProject: "Tess Music",
  title: "Tess: Fix the ad skip",
  task: "Fix the ad skip",
  origin: "tess",
  link: null,
  phase: "running",
  summary: null,
  blocker: null,
  filesChanged: [],
  startedAt: 1,
  updatedAt: 2,
  ...overrides,
});

const view = (worker: WorkerRecord) => ({
  worker: worker.handle,
  environmentId: worker.environmentId === null ? null : EnvironmentId.make(worker.environmentId),
  machine: worker.machine,
  threadId: ThreadId.make(worker.threadId),
  projectId: ProjectId.make(worker.projectId),
  project: worker.spokenProject,
  phase: worker.phase,
  title: worker.title,
  startedByTess: worker.origin === "tess",
  summary: worker.summary,
  blocker: worker.blocker,
  filesChanged: worker.filesChanged,
  link: worker.link,
  startedAt: new Date(worker.startedAt).toISOString(),
  updatedAt: new Date(worker.updatedAt).toISOString(),
});

const serviceWith = (overrides: Partial<TessWorkerService["Service"]>) =>
  TessWorkerService.of({
    state: Effect.succeed({ workers: [], unreachableMachines: [], pendingAnnouncements: [] }),
    events: Stream.empty,
    refresh: Effect.succeed([]),
    pickRepo: () =>
      Effect.succeed({ candidates: [], best: null, needsClarification: false, question: null }),
    startWorker: () =>
      Effect.succeed({
        type: "started",
        worker: workerRecord(),
        evidence: [],
      } satisfies TessWorkerStartResult),
    readWorker: () => Effect.succeed(workerRecord()),
    messageWorker: () =>
      Effect.succeed({
        worker: workerRecord(),
        result: {
          threadId: "thread-1",
          runId: "run-1",
          status: "running" as const,
          delivery: "started" as const,
        },
      }),
    stopWorker: () =>
      Effect.succeed({
        worker: workerRecord({ phase: "stopped" }),
        result: { threadId: "thread-1", runId: "run-1", status: "interrupt_requested" as const },
      }),
    resolveWorker: () => Effect.succeed(workerRecord()),
    setQuietHours: () => Effect.void,
    ...overrides,
  });

const execute = (
  toolName: string,
  service: TessWorkerService["Service"],
  args: Readonly<Record<string, unknown>>,
  context?: Partial<TessToolExecutionContext>,
) => {
  const tool = makeTessWorkerTools(service).find((candidate) => candidate.name === toolName);
  if (tool === undefined) throw new Error(`missing ${toolName}`);
  return tool
    .execute(args, { sessionId: "s", turnId: "t", callId: "c", ...context })
    .pipe(Effect.map((result) => JSON.parse(result.output) as Record<string, unknown>));
};

describe("TessWorkerTools", () => {
  it.effect("advertises worker tools with explicit risk levels", () =>
    Effect.sync(() => {
      const tools = makeTessWorkerTools(serviceWith({}));
      expect(tools.map((tool) => [tool.name, tool.riskLevel])).toEqual([
        ["workers_list", "read"],
        ["workers_read", "read"],
        ["workers_pick_repo", "read"],
        ["workers_start", "reversible"],
        ["workers_message", "reversible"],
        ["workers_stop", "destructive"],
      ]);
    }),
  );

  it.effect("lists active workers with unreachable-machine speech", () =>
    Effect.gen(function* () {
      const worker = workerRecord();
      const output = yield* execute(
        "workers_list",
        serviceWith({
          state: Effect.succeed({
            workers: [view(worker)],
            unreachableMachines: ["the Dell"],
            pendingAnnouncements: [],
          }),
        }),
        {},
      );
      expect(output.ok).toBe(true);
      expect(output.say).toBe("Tess Music is working. I can't reach the Dell right now.");
      expect((output.data as { workers: unknown[] }).workers).toHaveLength(1);
    }),
  );

  it.effect("asks before stopping a worker Tess did not start", () =>
    Effect.gen(function* () {
      const observed = workerRecord({ origin: "observed", spokenProject: "kstack" });
      const output = yield* execute(
        "workers_stop",
        serviceWith({ resolveWorker: () => Effect.succeed(observed) }),
        { worker: "w1" },
      );
      expect(output.ok).toBe(false);
      expect(output.needsConfirmation).toBe(true);
      expect(output.say).toBe("I didn't start the kstack agent. Should I stop it anyway?");
    }),
  );

  it.effect("stops a confirmed observed worker and reports the reverse action", () =>
    Effect.gen(function* () {
      const observed = workerRecord({ origin: "observed", spokenProject: "kstack" });
      let stoppedWith: string | undefined;
      const output = yield* execute(
        "workers_stop",
        serviceWith({
          resolveWorker: () => Effect.succeed(observed),
          stopWorker: (ref) => {
            stoppedWith = ref;
            return Effect.succeed({
              worker: { ...observed, phase: "stopped" as const },
              result: {
                threadId: observed.threadId,
                runId: "run-1",
                status: "interrupt_requested" as const,
              },
            });
          },
        }),
        { worker: "w1", confirm: true, reason: "he asked" },
      );
      expect(stoppedWith).toBe("w1");
      expect(output.ok).toBe(true);
      expect(output.say).toBe("I stopped the kstack agent.");
      expect((output.data as { status: string }).status).toBe("interrupt_requested");
    }),
  );

  it.effect("takes the owner request from the turn and ignores the model's paraphrase", () =>
    Effect.gen(function* () {
      const ownerRequest = "  Fix that banner.\nKeep ‘backup done’  lowercase.  ";
      const output = yield* execute(
        "workers_start",
        serviceWith({
          startWorker: (input) => {
            expect(input.ownerRequest).toBe(ownerRequest);
            expect(input.request).toBeUndefined();
            expect(input.task).toBe("Fix the banner");
            return Effect.succeed({ type: "started", worker: workerRecord(), evidence: [] });
          },
        }),
        { task: "Fix the banner", request: "Do something else" },
        { ownerRequest },
      );
      expect(output.ok).toBe(true);
    }),
  );

  it.effect("rejects worker handoffs when the original contains a recognizable credential", () =>
    Effect.gen(function* () {
      const service = serviceWith({
        startWorker: () => Effect.die("must not start"),
        messageWorker: () => Effect.die("must not send"),
      });
      const ownerRequest = "Use this example: password=fixture-canary";
      for (const [name, args] of [
        ["workers_start", { task: "Fix the banner" }],
        ["workers_message", { worker: "w1", message: "Fix the banner" }],
      ] as const) {
        const result = yield* execute(name, service, args, { ownerRequest });
        expect(result.ok).toBe(false);
        expect(result.say).not.toContain("fixture-canary");
      }
    }),
  );

  it.effect("returns clarification instead of starting when the repo is ambiguous", () =>
    Effect.gen(function* () {
      const output = yield* execute(
        "workers_start",
        serviceWith({
          startWorker: () =>
            Effect.succeed({
              type: "clarification" as const,
              question: "Which project should I do this in?",
              candidates: [],
            }),
        }),
        { task: "fix it", request: "fix it" },
      );
      expect(output.ok).toBe(false);
      expect(output.needsClarification).toBe(true);
      expect(output.say).toBe("Which project should I do this in?");
    }),
  );
});
