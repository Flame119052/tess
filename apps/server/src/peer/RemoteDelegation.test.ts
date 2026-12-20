import * as DocumentText from "../provider/DocumentText.ts";
import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  ComputeOutboxAckInput,
  ComputeOutboxAckResult,
  ComputeOutboxPullInput,
  ComputeOutboxPullResult,
  ComputeOutboxRetryInput,
  ComputeOutboxRetryResult,
  EnvironmentId,
  EventId,
  MessageId,
  type ModelSelection,
  NodeId,
  OrchestratorMcpFailure,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  type OrchestratorMcpThreadReadInput,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  type Project,
  type RepositoryIdentity,
  RunId,
  RuntimeRequestId,
  type ServerProvider,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as HandoffTestkit from "./handoff/ThreadHandoff.testkit.ts";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Tracer from "effect/Tracer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as SqlClient from "effect/sql/SqlClient";
import { McpSchema, McpServer, Tool, Toolkit } from "effect/ai";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as ProjectHandlers from "../mcp/toolkits/project/handlers.ts";
import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as CloudBuildService from "./CloudBuildService.ts";
import * as ComputeService from "./ComputeService.ts";
import * as HandoffGit from "./handoff/HandoffGit.ts";
import * as PeerForwarding from "./PeerForwarding.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import * as PeerLinks from "./PeerLinks.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "./PeerLinks.testkit.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";
import * as RemoteDelegation from "./RemoteDelegation.ts";
import { remoteQuestionIds } from "./remoteQuestion.ts";
import { placementModelForProvider } from "../mcp/helperPlacement.ts";
import * as PeerLinkRequests from "./PeerLinkRequests.ts";
import * as ThreadImportService from "../orchestration-v2/ThreadImportService.ts";

// The laptop's agent delegates a task to the box through a link. The box is
// its real /mcp behind real OAuth, with one thread the test finishes; the
// laptop is its real orchestrator and toolkits. The parent here wakes as it
// would for a local child.

const laptop = descriptorOf("environment-laptop", "Laptop");
const box = descriptorOf("environment-box", "Box", { runScopedThreadWait: true });
/** The box on a version whose thread waits name the thread's latest answer, whoever sent it. */
const olderBox = descriptorOf("environment-box", "Box");
const boxProject = ProjectId.make("project:box");
const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };

type LaunchedWith = Pick<
  ThreadLaunch.ThreadLaunchInput,
  "modelSelection" | "runtimeMode" | "interactionMode"
>;

/** The thread the box launches for the task, which the test finishes. */
interface TimelineEntry {
  readonly id: TurnItemId;
  readonly runId: RunId;
  readonly text: string;
  readonly type: "assistant_message" | "error";
}

interface BoxThread {
  readonly timeline: Ref.Ref<ReadonlyArray<TimelineEntry> | null>;
  readonly pageSize: Ref.Ref<number>;
  readonly holdRefill: Ref.Ref<boolean>;
  readonly beforeTail: Ref.Ref<Effect.Effect<void>>;
  readonly launched: Ref.Ref<ThreadId | null>;
  /** The link session that launched it, as the box stamps it. */
  readonly linkOrigin: Ref.Ref<{ readonly sessionId: string; readonly label: string } | null>;
  /** The parent the launch names, so the thread there can link back to it. */
  readonly delegatedFrom: Ref.Ref<ThreadLaunch.ThreadLaunchInput["delegatedFrom"] | null>;
  /** Each bypass grant the delegating side mirrors here, in order. */
  readonly delegatedBypass: Queue.Queue<{
    readonly threadId: ThreadId;
    readonly enabled: boolean;
  }>;
  /** The model and modes it was launched with. */
  readonly launchedWith: Ref.Ref<LaunchedWith | null>;
  /** The job class the launch carried, so its reserve check sizes it right. */
  readonly jobClass: Ref.Ref<ThreadLaunch.ThreadLaunchInput["jobClass"] | null>;
  /** The first message the thread there was launched with. */
  readonly message: Ref.Ref<string | null>;
  readonly status: Ref.Ref<OrchestrationV2Run["status"]>;
  readonly reply: Ref.Ref<string | null>;
  readonly error: Ref.Ref<string | null>;
  readonly laterError: Ref.Ref<string | null>;
  /** A later run's reply, after the task's own, as a follow-up message would leave. */
  readonly laterReply: Ref.Ref<string | null>;
  /** The reply of the wake for the later run's delegated work. */
  readonly nestedReply: Ref.Ref<string | null>;
  /** The run the box names as that wake's answer, and the reply's run. */
  readonly nestedRunId: Ref.Ref<RunId>;
  /** A run there restarted, which its continuation finished with this reply. */
  readonly restart: Ref.Ref<{ readonly of: RunId; readonly reply: string } | null>;
  /** The model the provider there reported running the task's run. */
  readonly executedModel: Ref.Ref<string | null>;
  /** The run each wait asked for, in order. */
  readonly waitedFor: Ref.Ref<ReadonlyArray<RunId | undefined>>;
  /** The thread's run ends with a task of its own still running, whose result wakes it again. */
  readonly nested: Ref.Ref<boolean>;
  /** Completed once a wait there blocks on that task. */
  readonly nestedWaiting: Deferred.Deferred<void>;
  /** That task settled and the run it woke answered, with `laterReply`. */
  readonly nestedSettled: Deferred.Deferred<void>;
  /** Waiting there fails with this, as a thread deleted there does. */
  readonly gone: Ref.Ref<boolean>;
  readonly interrupted: Ref.Ref<number>;
  /** What each interrupt or stop there did, once per command id. */
  readonly stops: Ref.Ref<ReadonlyArray<"interrupt" | "thread.stop" | "delegated-tasks">>;
  /** The launch starts no run, as one recorded before its run was kept. */
  readonly runless: Ref.Ref<boolean>;
  /** Completed on the first interrupt there. */
  readonly interruptedOnce: Deferred.Deferred<void>;
  readonly finished: Deferred.Deferred<void>;
  /** Ends the later run a message sent there started, for a wait pinned to it. */
  readonly laterFinished: Deferred.Deferred<void>;
  /** While set, reading the thread there waits: completed once a read starts, released by `releaseRead`. */
  readonly holdRead: Ref.Ref<boolean>;
  readonly readStarted: Deferred.Deferred<void>;
  readonly releaseRead: Deferred.Deferred<void>;
  readonly holdFirstStop: Ref.Ref<boolean>;
  readonly stopStarted: Deferred.Deferred<void>;
  readonly releaseStop: Deferred.Deferred<void>;
  /** Messages sent to the thread there after its launch, each starting a later run. */
  readonly sent: Ref.Ref<ReadonlyArray<string>>;
  /** The queued run started there; one wait on it then ends without it, as a timed-out wait does. */
  readonly queuedStarted: Deferred.Deferred<void>;
  /** Runs as the launch there is answered, before the laptop hears back. */
  readonly afterLaunch: Ref.Ref<Effect.Effect<void>>;
  /** Once set, the box's thread calls go to this real orchestration. */
  readonly real: Ref.Ref<ThreadManagement.ThreadManagementService["Service"] | null>;
}

const makeBoxThread = Effect.gen(function* () {
  return {
    timeline: yield* Ref.make<ReadonlyArray<TimelineEntry> | null>(null),
    pageSize: yield* Ref.make(1),
    holdRefill: yield* Ref.make(false),
    beforeTail: yield* Ref.make<Effect.Effect<void>>(Effect.void),
    launched: yield* Ref.make<ThreadId | null>(null),
    linkOrigin: yield* Ref.make<{ readonly sessionId: string; readonly label: string } | null>(
      null,
    ),
    delegatedFrom: yield* Ref.make<ThreadLaunch.ThreadLaunchInput["delegatedFrom"] | null>(null),
    delegatedBypass: yield* Queue.unbounded<{
      readonly threadId: ThreadId;
      readonly enabled: boolean;
    }>(),
    launchedWith: yield* Ref.make<LaunchedWith | null>(null),
    jobClass: yield* Ref.make<ThreadLaunch.ThreadLaunchInput["jobClass"] | null>(null),
    message: yield* Ref.make<string | null>(null),
    status: yield* Ref.make<OrchestrationV2Run["status"]>("running"),
    reply: yield* Ref.make<string | null>("Working…"),
    error: yield* Ref.make<string | null>(null),
    laterError: yield* Ref.make<string | null>(null),
    laterReply: yield* Ref.make<string | null>(null),
    nestedReply: yield* Ref.make<string | null>(null),
    nestedRunId: yield* Ref.make(boxWakeRunId),
    restart: yield* Ref.make<{ readonly of: RunId; readonly reply: string } | null>(null),
    executedModel: yield* Ref.make<string | null>(null),
    waitedFor: yield* Ref.make<ReadonlyArray<RunId | undefined>>([]),
    nested: yield* Ref.make(false),
    nestedWaiting: yield* Deferred.make<void>(),
    nestedSettled: yield* Deferred.make<void>(),
    gone: yield* Ref.make(false),
    interrupted: yield* Ref.make(0),
    stops: yield* Ref.make<ReadonlyArray<"interrupt" | "thread.stop" | "delegated-tasks">>([]),
    runless: yield* Ref.make(false),
    interruptedOnce: yield* Deferred.make<void>(),
    finished: yield* Deferred.make<void>(),
    laterFinished: yield* Deferred.make<void>(),
    holdRead: yield* Ref.make(false),
    readStarted: yield* Deferred.make<void>(),
    releaseRead: yield* Deferred.make<void>(),
    holdFirstStop: yield* Ref.make(false),
    stopStarted: yield* Deferred.make<void>(),
    releaseStop: yield* Deferred.make<void>(),
    sent: yield* Ref.make<ReadonlyArray<string>>([]),
    queuedStarted: yield* Deferred.make<void>(),
    afterLaunch: yield* Ref.make<Effect.Effect<void>>(Effect.void),
    real: yield* Ref.make<ThreadManagement.ThreadManagementService["Service"] | null>(null),
  } satisfies BoxThread;
});

/** The box's projects: more than a page, with this repository's last. */
const boxProjects: ReadonlyArray<Project> = [
  ...Array.from({ length: 120 }, (_, index) => ({
    id: ProjectId.make(`project:box-other-${index}`),
    title: `other ${index}`,
    workspaceRoot: `/srv/other-${index}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    deletedAt: null,
  })),
  {
    id: boxProject,
    title: "app",
    workspaceRoot: "/srv/app",
    repositoryIdentity: {
      canonicalKey: "github.com/acme/app",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "git@github.com:acme/app.git",
      },
    },
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    deletedAt: null,
  },
];

const serveBox = (
  thread: BoxThread,
  helpersHere: "always" | "whenAsked" = "always",
  providers: ReadonlyArray<ServerProvider> = [boxClaude],
  computeOutbox?: ComputeService.ComputeService["Service"],
) => {
  return servePeer(box, boxToolkitLayer(thread, helpersHere, providers, computeOutbox));
};

const ComputeOutboxTestToolkit = Toolkit.make(
  Tool.make("t3_compute_outbox_pull", {
    parameters: ComputeOutboxPullInput,
    success: ComputeOutboxPullResult,
    failure: OrchestratorMcpFailure,
    failureMode: "return" as const,
    dependencies: [McpInvocationContext.McpInvocationContext],
  }),
  Tool.make("t3_compute_outbox_ack", {
    parameters: ComputeOutboxAckInput,
    success: ComputeOutboxAckResult,
    failure: OrchestratorMcpFailure,
    failureMode: "return" as const,
    dependencies: [McpInvocationContext.McpInvocationContext],
  }),
  Tool.make("t3_compute_outbox_retry", {
    parameters: ComputeOutboxRetryInput,
    success: ComputeOutboxRetryResult,
    failure: OrchestratorMcpFailure,
    failureMode: "return" as const,
    dependencies: [McpInvocationContext.McpInvocationContext],
  }),
);

const computeOutboxToolkitLayer = (compute: ComputeService.ComputeService["Service"]) =>
  McpHttpServer.toolkitRegistration(
    ComputeOutboxTestToolkit,
    McpToolAccess.toLayer(ComputeOutboxTestToolkit, {
      t3_compute_outbox_pull: McpToolAccess.reads((input) =>
        ProjectHandlers.computeOutboxPull(input).pipe(
          Effect.provideService(ComputeService.ComputeService, compute),
        ),
      ),
      t3_compute_outbox_ack: McpToolAccess.reads((input) =>
        ProjectHandlers.computeOutboxAck(input).pipe(
          Effect.provideService(ComputeService.ComputeService, compute),
        ),
      ),
      t3_compute_outbox_retry: McpToolAccess.reads((input) =>
        ProjectHandlers.computeOutboxRetry(input).pipe(
          Effect.provideService(ComputeService.ComputeService, compute),
        ),
      ),
    }),
  );

const boxRunId = RunId.make("run:box");
const boxLaterRunId = RunId.make("run:box-later");
const boxQueuedRunId = RunId.make("run:box-queued");
const boxWakeRunId = RunId.make("run:box-wake");
const continuationOf = (runId: RunId) => RunId.make(`${runId}:restarted`);

const boxToolkitLayer = (
  thread: BoxThread,
  helpersHere: "always" | "whenAsked",
  providers: ReadonlyArray<ServerProvider>,
  computeOutbox?: ComputeService.ComputeService["Service"],
) => {
  const runId = boxRunId;
  const interrupts = new Set<string>();
  const shellOf = (threadId: ThreadId) =>
    Effect.gen(function* () {
      if ((yield* Ref.get(thread.launched)) !== threadId) return null;
      const linkOrigin = yield* Ref.get(thread.linkOrigin);
      const delegatedFrom = yield* Ref.get(thread.delegatedFrom);
      return {
        ...liveThreadShell(threadId, { runtimeMode: "full-access" }),
        projectId: boxProject,
        ...(linkOrigin === null ? {} : { linkOrigin }),
        ...(delegatedFrom === null || delegatedFrom === undefined ? {} : { delegatedFrom }),
      };
    });
  const runOf = (status: OrchestrationV2Run["status"]) =>
    ({
      id: runId,
      threadId: ThreadId.make("thread:box"),
      ordinal: 1,
      status,
      modelSelection,
      activeAttemptId: "attempt:box",
      requestedAt: DateTime.makeUnsafe(0),
      startedAt: DateTime.makeUnsafe(0),
      completedAt: null,
    }) as unknown as OrchestrationV2Run;
  const projectionOf = (threadId: ThreadId) =>
    Effect.gen(function* () {
      const shell = yield* shellOf(threadId);
      const status = yield* Ref.get(thread.status);
      const runless = yield* Ref.get(thread.runless);
      const model = yield* Ref.get(thread.executedModel);
      const sent = yield* Ref.get(thread.sent);
      const laterEnded = yield* Deferred.isDone(thread.laterFinished);
      return shell === null
        ? (null as never)
        : {
            ...idleThreadProjection(shell),
            runs: runless
              ? []
              : [
                  runOf(status),
                  ...(sent.length === 0
                    ? []
                    : [
                        {
                          ...runOf(laterEnded ? "completed" : "running"),
                          id: boxLaterRunId,
                          ordinal: 2,
                        },
                      ]),
                ],
            providerTurns: (model === null
              ? []
              : [{ runAttemptId: "attempt:box", ordinal: 1, model }]) as never,
          };
    });
  // One record per command id, as its receipt replays a repeat.
  const recordStop = (commandId: string, kind: "interrupt" | "thread.stop" | "delegated-tasks") =>
    Effect.gen(function* () {
      if (interrupts.has(`${kind}:${commandId}`)) return;
      interrupts.add(`${kind}:${commandId}`);
      yield* Ref.update(thread.stops, (seen) => [...seen, kind]);
      if (kind !== "delegated-tasks") {
        yield* Ref.update(thread.interrupted, (count) => count + 1);
        yield* Deferred.succeed(thread.interruptedOnce, undefined);
      }
    });
  type Threads = ThreadManagement.ThreadManagementService["Service"];
  // Once `thread.real` is set, each call goes to that orchestration instead of the fakes below.
  const there = <A, E, B, F>(
    fake: Effect.Effect<A, E>,
    real: (threads: Threads) => Effect.Effect<B, F>,
  ) =>
    Ref.get(thread.real).pipe(
      Effect.flatMap((threads): Effect.Effect<A | B, E | F> =>
        threads === null ? fake : real(threads),
      ),
    );
  let queuedStartSeen = false;
  const mocked = {
    getThreadShell: shellOf,
    getProjectThreadRecords: (input) => projectionOf(input.threadId),
    getThreadRecords: (threadId) => projectionOf(threadId),
    getRunCount: (threadId) =>
      projectionOf(threadId).pipe(Effect.map((projection) => projection.runs.length)),
    waitForThread: (input) =>
      Effect.gen(function* () {
        yield* Ref.update(thread.waitedFor, (seen) => [...seen, input.runId]);
        // A thread with no run has nothing to wait for.
        if (yield* Ref.get(thread.runless)) {
          return { threadId: input.threadId, run: null, timedOut: false };
        }
        if (yield* Ref.get(thread.gone)) {
          return yield* new ThreadManagement.ThreadManagementThreadNotFoundError({
            projectId: boxProject,
            threadId: input.threadId,
          });
        }
        // The queued run's own task stays open while the follow-up ahead of it settles.
        if (input.runId === boxQueuedRunId) {
          yield* Deferred.await(thread.queuedStarted);
          if (queuedStartSeen) return yield* Effect.never;
          queuedStartSeen = true;
          return {
            threadId: input.threadId,
            run: { id: boxQueuedRunId, status: "running" } as OrchestrationV2Run,
            timedOut: true,
          };
        }
        if (input.runId === boxLaterRunId) {
          const laterDone = yield* Deferred.await(thread.laterFinished).pipe(
            Effect.timeoutOption(input.timeoutMs),
          );
          // As the box does, the run's own task holds the wait; a message queued behind does not.
          if (
            Option.isSome(laterDone) &&
            input.untilDelegatedWorkSettled === true &&
            (yield* Ref.get(thread.nested))
          ) {
            yield* Deferred.succeed(thread.nestedWaiting, undefined);
            yield* Deferred.await(thread.nestedSettled);
          }
          const woke =
            Option.isSome(laterDone) &&
            input.untilDelegatedWorkSettled === true &&
            (yield* Ref.get(thread.nestedReply)) !== null;
          // A restarted run is reported as its continuation, as the box follows the chain.
          const restarted = (yield* Ref.get(thread.restart))?.of;
          const latest = (runId: RunId) => (runId === restarted ? continuationOf(runId) : runId);
          return {
            threadId: input.threadId,
            run: {
              id: latest(boxLaterRunId),
              status: Option.isSome(laterDone) ? "completed" : "running",
            } as OrchestrationV2Run,
            timedOut: Option.isNone(laterDone),
            ...(woke
              ? {
                  resultRun: {
                    id: latest(yield* Ref.get(thread.nestedRunId)),
                    status: "completed",
                  } as OrchestrationV2Run,
                }
              : {}),
          };
        }
        const done = yield* Deferred.await(thread.finished).pipe(
          Effect.timeoutOption(input.timeoutMs),
        );
        // Only a waiter that asks waits past the run for the thread's own task.
        if (
          Option.isSome(done) &&
          input.untilDelegatedWorkSettled === true &&
          (yield* Ref.get(thread.nested))
        ) {
          yield* Deferred.succeed(thread.nestedWaiting, undefined);
          const settled = yield* Deferred.await(thread.nestedSettled).pipe(
            Effect.timeoutOption(input.timeoutMs),
          );
          return {
            threadId: input.threadId,
            run: { id: runId, status: yield* Ref.get(thread.status) } as OrchestrationV2Run,
            timedOut: Option.isNone(settled),
            ...(Option.isSome(settled)
              ? { resultRun: { id: boxLaterRunId, status: "completed" } as OrchestrationV2Run }
              : {}),
          };
        }
        // Unpinned, a wait reports the latest run: a later one once there is one.
        const later = input.runId === undefined && (yield* Ref.get(thread.laterReply)) !== null;
        return {
          threadId: input.threadId,
          run: {
            id: later ? boxLaterRunId : runId,
            status: later ? "completed" : yield* Ref.get(thread.status),
          } as OrchestrationV2Run,
          timedOut: Option.isNone(done),
        };
      }),
    getTimelinePage: (threadId, options) =>
      Effect.gen(function* () {
        if (options.afterPosition === 299 && options.itemId === undefined) {
          yield* Ref.getAndSet(thread.beforeTail, Effect.void).pipe(Effect.flatten);
        }
        if (
          (yield* Ref.get(thread.holdRead)) ||
          (options.itemId !== undefined && (yield* Ref.get(thread.holdRefill)))
        ) {
          yield* Deferred.succeed(thread.readStarted, undefined);
          yield* Deferred.await(thread.releaseRead);
        }
        const reply = yield* Ref.get(thread.reply);
        const later = yield* Ref.get(thread.laterReply);
        const wakeReply = yield* Ref.get(thread.nestedReply);
        const wakeRunId = yield* Ref.get(thread.nestedRunId);
        const error = yield* Ref.get(thread.error);
        const laterError = yield* Ref.get(thread.laterError);
        const restart = yield* Ref.get(thread.restart);
        // One item per page, with errors available only in the activity view.
        const replies = (
          (yield* Ref.get(thread.timeline)) ?? [
            ...(reply === null
              ? []
              : [
                  {
                    id: TurnItemId.make("item:reply"),
                    runId,
                    text: reply,
                    type: "assistant_message",
                  },
                ]),
            ...(error === null
              ? []
              : [{ id: TurnItemId.make("item:error"), runId, text: error, type: "error" }]),
            ...(later === null
              ? []
              : [
                  {
                    id: TurnItemId.make("item:later-reply"),
                    runId: boxLaterRunId,
                    text: later,
                    type: "assistant_message",
                  },
                ]),
            ...(laterError === null
              ? []
              : [
                  {
                    id: TurnItemId.make("item:later-error"),
                    runId: boxLaterRunId,
                    text: laterError,
                    type: "error",
                  },
                ]),
            ...(wakeReply === null
              ? []
              : [
                  {
                    id: TurnItemId.make("item:wake-reply"),
                    runId: wakeRunId,
                    text: wakeReply,
                    type: "assistant_message",
                  },
                ]),
            ...(restart === null
              ? []
              : [
                  {
                    id: TurnItemId.make("item:restarted-reply"),
                    runId: continuationOf(restart.of),
                    text: restart.reply,
                    type: "assistant_message",
                  },
                ]),
          ]
        )
          // Position 0 is the task's prompt, which the follower reads past.
          .map((entry, index) => ({ ...entry, position: index + 1 }));
        const visible =
          options.itemId === undefined
            ? replies.filter(
                (entry) => options.view === "activity" || entry.type === "assistant_message",
              )
            : replies.filter((entry) => entry.id === options.itemId);
        const matching = visible
          .filter((entry) => entry.position > (options.afterPosition ?? -1))
          .slice(0, yield* Ref.get(thread.pageSize));
        return {
          items: matching.map(({ id, runId: itemRunId, text, position, type }) => ({
            position,
            visibility: "local" as const,
            sourceThreadId: threadId,
            sourceItemId: id,
            item: {
              id,
              threadId,
              runId: itemRunId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "completed" as const,
              title: null,
              startedAt: DateTime.makeUnsafe(0),
              completedAt: DateTime.makeUnsafe(0),
              updatedAt: DateTime.makeUnsafe(0),
              ...(type === "error"
                ? { type, failure: { message: text } }
                : {
                    type: "assistant_message" as const,
                    messageId: MessageId.make(`message:${id}`),
                    text,
                    streaming: false,
                  }),
            } as never,
          })),
          totalItems: replies.length + 1,
          hasMore:
            options.itemId === undefined &&
            matching.length > 0 &&
            visible.some((entry) => entry.position > matching.at(-1)!.position),
          hasEarlier: false,
        };
      }),
    interruptThread: (input) =>
      recordStop(input.commandId, "interrupt").pipe(
        Effect.as({ type: "interrupt_requested", run: runOf("running") } as never),
      ),
    dispatch: (command) =>
      command.type === "thread.delegated-bypass.set"
        ? Queue.offer(thread.delegatedBypass, {
            threadId: command.threadId,
            enabled: command.enabled,
          }).pipe(Effect.as({ sequence: 0, storedEvents: [] } as never))
        : command.type === "thread.stop"
          ? recordStop(command.commandId, "thread.stop").pipe(
              Effect.tap(() =>
                Effect.gen(function* () {
                  if (!(yield* Ref.getAndSet(thread.holdFirstStop, false))) return;
                  yield* Deferred.succeed(thread.stopStarted, undefined);
                  yield* Deferred.await(thread.releaseStop);
                }),
              ),
              Effect.as({ sequence: 0, storedEvents: [] } as never),
            )
          : Effect.die(`The box does not expect ${command.type}`),
    stopDelegatedTasks: (input) => recordStop(input.commandId, "delegated-tasks"),
    sendToThread: (input) =>
      Ref.update(thread.sent, (seen) => [...seen, input.text]).pipe(
        Effect.as(
          (input.mode === "queue"
            ? { run: { id: boxQueuedRunId, status: "queued" }, delivery: "queued" }
            : { run: { id: boxLaterRunId, status: "running" }, delivery: "started" }) as never,
        ),
      ),
  } satisfies Partial<Threads>;
  const layerBoxThreads = Layer.mock(ThreadManagement.ThreadManagementService)({
    getThreadShell: (threadId) =>
      there(mocked.getThreadShell(threadId), (real) => real.getThreadShell(threadId)),
    getProjectThreadRecords: ((...args: Parameters<Threads["getProjectThreadRecords"]>) =>
      there(mocked.getProjectThreadRecords(args[0]), (real) =>
        real.getProjectThreadRecords(...args),
      )) as never,
    getThreadRecords: ((...args: Parameters<Threads["getThreadRecords"]>) =>
      there(mocked.getThreadRecords(args[0]), (real) => real.getThreadRecords(...args))) as never,
    getRunCount: (threadId) =>
      there(mocked.getRunCount(threadId), (real) => real.getRunCount(threadId)),
    waitForThread: (input) =>
      there(mocked.waitForThread(input), (real) => real.waitForThread(input)),
    getTimelinePage: (threadId, options) =>
      there(mocked.getTimelinePage(threadId, options), (real) =>
        real.getTimelinePage(threadId, options),
      ),
    getMessagesById: (threadId, ids) =>
      there(Effect.succeed(new Map()), (real) => real.getMessagesById(threadId, ids)),
    interruptThread: (input) =>
      there(mocked.interruptThread(input), (real) => real.interruptThread(input)),
    dispatch: (command) =>
      there(mocked.dispatch(command), (real) =>
        recordStop(command.commandId, "thread.stop").pipe(
          Effect.when(Effect.succeed(command.type === "thread.stop")),
          Effect.andThen(real.dispatch(command)),
        ),
      ),
    stopDelegatedTasks: (input) =>
      there(mocked.stopDelegatedTasks(input), (real) =>
        recordStop(input.commandId, "delegated-tasks").pipe(
          Effect.andThen(real.stopDelegatedTasks(input)),
        ),
      ),
    sendToThread: (input) => there(mocked.sendToThread(input), (real) => real.sendToThread(input)),
  });
  const layerBoxLaunches = Layer.mock(ThreadLaunch.ThreadLaunchService)({
    launch: (input) =>
      Ref.get(thread.runless).pipe(
        Effect.flatMap((runless) =>
          Ref.set(thread.launched, input.threadId!).pipe(
            Effect.andThen(Ref.set(thread.linkOrigin, input.linkOrigin ?? null)),
            Effect.andThen(Ref.set(thread.delegatedFrom, input.delegatedFrom ?? null)),
            Effect.andThen(Ref.set(thread.message, input.initialMessage?.text ?? null)),
            Effect.andThen(Ref.set(thread.jobClass, input.jobClass ?? null)),
            Effect.andThen(
              Ref.set(thread.launchedWith, {
                modelSelection: input.modelSelection,
                runtimeMode: input.runtimeMode,
                interactionMode: input.interactionMode,
              }),
            ),
            Effect.andThen(Effect.flatten(Ref.get(thread.afterLaunch))),
            Effect.as({
              threadId: input.threadId,
              projection: {
                thread: {
                  id: input.threadId,
                  projectId: input.projectId,
                  title: input.title,
                  modelSelection: input.modelSelection,
                },
                runs:
                  input.initialMessage?.messageId && !runless
                    ? [
                        {
                          id: runId,
                          status: "running",
                          userMessageId: input.initialMessage.messageId,
                        },
                      ]
                    : [],
              },
              resumed: false,
            } as unknown as ThreadLaunch.ThreadLaunchResult),
          ),
        ),
      ),
  });
  return Layer.mergeAll(
    McpHttpServer.layerOrchestratorToolkit,
    McpHttpServer.layerThreadToolkit,
    computeOutbox === undefined
      ? McpHttpServer.layerProjectRegistration
      : computeOutboxToolkitLayer(computeOutbox),
  ).pipe(
    Layer.provide(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
    Layer.provide(NodeCrypto.layer),
    Layer.provide(layerBoxThreads),
    Layer.provide(layerBoxLaunches),
    Layer.provide(
      Layer.mock(RemoteDelegation.RemoteDelegation)({ linkedMachines: () => Effect.succeed([]) }),
    ),
    Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
    Layer.provide(
      Layer.merge(
        Layer.mock(PeerLinkRequests.PeerLinkRequests)({}),
        Layer.merge(
          Layer.mock(ThreadImportService.ThreadImportService)({}),
          HandoffTestkit.layerUnused,
        ),
      ),
    ),
    Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
    Layer.provide(
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/p" }),
    ),
    Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
    Layer.provide(Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({})),
    Layer.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-remote-delegation-box-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    ),
    Layer.provide(
      Layer.mock(ProviderRegistry.ProviderRegistry)({
        getProviders: Effect.succeed([...providers]),
        refreshInstance: () => Effect.succeed([...providers]),
      }),
    ),
    Layer.provide(
      Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
        list: () => Effect.succeed(providers.map((provider) => provider.instanceId)),
      }),
    ),
    Layer.provide(
      Layer.merge(
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        Layer.mock(ThreadSearch.ThreadSearch)({}),
      ),
    ),
    Layer.provide(
      Layer.mock(ProjectService.ProjectService)({
        getById: (id) =>
          Effect.succeed(Option.fromNullishOr(boxProjects.find((project) => project.id === id))),
        // More than a page, so finding the project with this repository pages.
        listPage: ({ cursor, limit }) =>
          Effect.succeed({
            projects: boxProjects.slice(cursor, cursor + limit),
            nextCursor: cursor + limit < boxProjects.length ? cursor + limit : null,
          }),
      }),
    ),
    Layer.provide(
      Layer.merge(
        Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
      ),
    ),
    Layer.provide(
      Layer.mock(HostResources.HostResources)({
        read: Effect.map(Clock.currentTimeMillis, (sampledAt) => ({
          sampledAt,
          cpuUtilization: 0.15,
          cpuCount: 16,
          availableMemoryBytes: 12 * 1024 ** 3,
          totalMemoryBytes: 16 * 1024 ** 3,
          diskFreeBytes: 100e9,
          diskTotalBytes: 500e9,
        })),
      }),
    ),
    Layer.provide(ServerSettings.layerTest({ loadGuard: { helpersHere, enabled: true } })),
    Layer.provide(NodeServices.layer),
  );
};

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "remote-delegation", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "remote-delegation", version: "1" },
  },
  getClient: Effect.die("unused"),
});

/** The box's only provider: a Claude instance, under its own id. */
const boxClaude: ServerProvider = {
  instanceId: ProviderInstanceId.make("claude-box"),
  driver: ProviderDriverKind.make("claudeAgent"),
  enabled: true,
  installed: true,
  version: "test",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-09-13T00:00:00.000Z",
  models: [
    { slug: "claude-sonnet-4-6", name: "Claude Sonnet", isCustom: false, capabilities: null },
  ],
  slashCommands: [],
  skills: [],
};

/** A second Claude instance the box can advertise, with its own default model. */
const boxClaudeAlt: ServerProvider = {
  ...boxClaude,
  instanceId: ProviderInstanceId.make("claude-box-alt"),
  models: [{ slug: "claude-opus-4-7", name: "Claude Opus", isCustom: false, capabilities: null }],
};

const adapter = {
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed"),
} as ProviderAdapter.ProviderAdapterV2["Service"];

/**
 * The laptop: a real orchestrator (in-memory SQLite) whose parent thread has
 * a live run, the real orchestrator toolkit, and RemoteDelegation. Built in
 * its own scope so a test can tear it down and build it again on the same
 * database, as a restart does.
 */
interface LaptopCompute {
  readonly compute: ComputeService.ComputeService["Service"];
  readonly handoffGit: HandoffGit.HandoffGit["Service"];
  readonly projectWorkspaceRoot: string;
  readonly repositoryKey: string;
  /** The identity the project record reports; null reads as a cold enrichment cache. */
  readonly storedRepositoryIdentity?: RepositoryIdentity | null;
  /** Overrides the resolver used on the pull path when testing stale/refreshed behavior. */
  readonly resolveRepositoryIdentity?: RepositoryIdentityResolver.RepositoryIdentityResolver["Service"]["resolve"];
}

const makeLaptop = (
  database: Context.Context<SqlClient.SqlClient>,
  offers: SubscriptionRef.SubscriptionRef<
    ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
  >,
  /** The laptop's links from before a restart, which keep their sessions there. */
  kept?: Context.Context<Layer.Success<ReturnType<typeof layerLinkingEnvironment>>>,
  /** Runs as each follow attempt here starts, on its follower's fiber. */
  beforeFollow: Effect.Effect<void, Orchestrator.OrchestratorV2Error> = Effect.void,
  /** Optional cloud build service mock for cloud delegation tests. */
  cloud?: CloudBuildService.CloudBuildService["Service"],
  /** Optional compute services for compute delegation tests. */
  compute?: LaptopCompute,
  /** Runs before each thread record read on the follower's path, for failure injection. */
  beforeThreadRecords?: (
    threadId: ThreadId,
    fields: ReadonlyArray<string>,
    filter: unknown,
  ) => Effect.Effect<void, Orchestrator.OrchestratorV2Error>,
  /** Runs after each thread record read on the follower's path, with the returned records. */
  afterThreadRecords?: (
    threadId: ThreadId,
    fields: ReadonlyArray<string>,
    filter: unknown,
    records: unknown,
  ) => Effect.Effect<void, EventSink.EventSinkWriteError | EventSink.EventSinkStreamError>,
) =>
  Effect.gen(function* () {
    const linking = kept ?? (yield* layerLinkingEnvironment(laptop).pipe(Layer.build));
    const layerDatabase = Layer.succeedContext(database);
    const layerOrchestrator = Layer.mergeAll(
      layerDatabase,
      ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer), Layer.provide(layerDatabase)),
      ProviderReplayHarness.layerWithRegistry(
        { name: "remote-delegation-laptop" },
        ProviderAdapterRegistry.layerFromAdapters([adapter]),
        {
          databaseLayer: layerDatabase,
          runEffectWorker: false,
          continuationRequests: Layer.succeed(
            ProviderContinuationRequests.ProviderContinuationRequests,
            {
              offer: (request) => SubscriptionRef.update(offers, (seen) => [...seen, request]),
              take: Effect.never,
            },
          ),
        },
      ),
    );
    const layerThreads = ThreadManagement.layer.pipe(
      Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
      Layer.provideMerge(Layer.merge(layerOrchestrator, ServerSettings.layerTest())),
    );
    const layerHere = McpHttpServer.layerOrchestratorToolkit.pipe(
      Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      Layer.provideMerge(
        RemoteDelegation.layer.pipe(
          Layer.provide(
            Layer.effect(
              ThreadManagement.ThreadManagementService,
              Effect.gen(function* () {
                const threads = yield* ThreadManagement.ThreadManagementService;
                return {
                  ...threads,
                  getThreadEventSequence: (threadId: ThreadId) =>
                    beforeFollow.pipe(Effect.andThen(threads.getThreadEventSequence(threadId))),
                  ...(beforeThreadRecords === undefined && afterThreadRecords === undefined
                    ? {}
                    : {
                        getThreadRecords: ((
                          threadId: ThreadId,
                          fields: ReadonlyArray<string>,
                          filter: unknown,
                        ) =>
                          (beforeThreadRecords === undefined
                            ? Effect.void
                            : beforeThreadRecords(threadId, fields, filter)
                          ).pipe(
                            Effect.andThen(
                              threads.getThreadRecords(threadId, fields as never, filter as never),
                            ),
                            Effect.tap((records) =>
                              afterThreadRecords === undefined
                                ? Effect.void
                                : afterThreadRecords(threadId, fields, filter, records).pipe(
                                    Effect.orDie,
                                  ),
                            ),
                          )) as typeof threads.getThreadRecords,
                      }),
                };
              }),
            ),
          ),
          Layer.provideMerge(PeerForwarding.layer),
          Layer.provide(
            Layer.mock(ProjectService.ProjectService)({
              // A cold enrichment cache: the project itself reports no identity yet.
              getById: () =>
                Effect.succeedSome({
                  workspaceRoot: compute?.projectWorkspaceRoot ?? "/home/me/app",
                  repositoryIdentity: compute?.storedRepositoryIdentity ?? null,
                } as never),
            }),
          ),
          Layer.provide(
            Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({
              // A fork checkout: the identity names its upstream and the fork as its origin.
              resolve:
                compute?.resolveRepositoryIdentity ??
                ((cwd) =>
                  Effect.succeed(
                    cwd === (compute?.projectWorkspaceRoot ?? "/home/me/app")
                      ? ({
                          canonicalKey: "github.com/upstream/app",
                          locator: {
                            source: "git-remote",
                            remoteName: "upstream",
                            remoteUrl: "https://github.com/upstream/app.git",
                          },
                          origin: {
                            canonicalKey: compute?.repositoryKey ?? "github.com/acme/app",
                            remoteUrl: `https://${compute?.repositoryKey ?? "github.com/acme/app"}.git`,
                          },
                        } as RepositoryIdentity)
                      : null,
                  )),
            }),
          ),
          Layer.provide(
            cloud === undefined
              ? Layer.empty
              : Layer.succeed(CloudBuildService.CloudBuildService, cloud),
          ),
          Layer.provide(
            compute === undefined
              ? Layer.empty
              : Layer.mergeAll(
                  Layer.succeed(ComputeService.ComputeService, compute.compute),
                  Layer.succeed(HandoffGit.HandoffGit, compute.handoffGit),
                ),
          ),
        ),
      ),
      Layer.provide(Layer.succeedContext(linking)),
      Layer.provide(Layer.mock(PeerLinkRequests.PeerLinkRequests)({})),
      Layer.provide(
        Layer.merge(
          Layer.mock(ThreadImportService.ThreadImportService)({}),
          HandoffTestkit.layerUnused,
        ),
      ),
      Layer.provide(NodeCrypto.layer),
      Layer.provideMerge(layerThreads),
      Layer.provide(
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([
            {
              ...boxClaude,
              instanceId,
              driver,
              models: [{ slug: "gpt-5.4", name: "GPT", isCustom: false, capabilities: null }],
            },
          ]),
        }),
      ),
      Layer.provide(Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({})),
      Layer.provide(Layer.mock(ScheduledTaskService.ScheduledTaskService)({})),
      Layer.provide(Layer.mock(ProjectService.ProjectService)({})),
      Layer.provide(Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({})),
      Layer.provide(Layer.mock(SecretRequests.SecretRequests)({})),
      Layer.provide(Layer.mock(ThreadLaunch.ThreadLaunchService)({})),
      Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
      Layer.fresh,
    );
    const here = yield* Layer.build(layerHere);
    const server = Context.get(here, McpServer.McpServer);
    return {
      links: Context.get(linking, PeerLinks.PeerLinks),
      settings: Context.get(linking, ServerSettings.ServerSettingsService),
      orchestrator: Context.get(here, Orchestrator.OrchestratorV2),
      remote: Context.get(here, RemoteDelegation.RemoteDelegation),
      threads: Context.get(here, ThreadManagement.ThreadManagementService),
      projections: Context.get(here, ProjectionStore.ProjectionStoreV2),
      sink: Context.get(here, EventSink.EventSinkV2),
      call: (
        name: string,
        args: Record<string, unknown>,
        scope: McpInvocationContext.McpInvocationScope = parentScope,
      ) =>
        server
          .callTool({ name, arguments: args })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
            Effect.provideService(McpSchema.McpServerClient, mcpClient),
          ),
    };
  });

const parentThreadId = ThreadId.make("thread:laptop-parent");
const parentRunId = RunId.make("run:laptop-parent");
const parentRootNode = NodeId.make("node:laptop-parent:root");
const parentScope: McpInvocationContext.McpThreadInvocationScope = {
  environmentId: laptop.environmentId,
  requestNamespace: "provider-session:laptop-parent",
  thread: {
    threadId: parentThreadId,
    providerSessionId: "provider-session:laptop-parent",
    providerInstanceId: instanceId,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

const scopedAs = (
  providerInstanceId: ProviderInstanceId,
): McpInvocationContext.McpInvocationScope => ({
  ...parentScope,
  thread: {
    threadId: parentThreadId,
    providerSessionId: "provider-session:laptop-parent",
    providerInstanceId,
  },
});

/** The laptop's parent thread, mid-turn when its agent delegates. */
const seedParent = (
  laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>,
  parentModelSelection: ModelSelection = modelSelection,
) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const providerThreadId = ProviderThreadId.make("provider-thread:laptop-parent");
    yield* laptopEnv.orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make("command:create:laptop-parent"),
      threadId: parentThreadId,
      projectId: ProjectId.make("project:laptop"),
      title: "Laptop parent",
      modelSelection: parentModelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });
    yield* laptopEnv.sink.write({
      commandId: CommandId.make("command:seed:laptop-parent"),
      events: [
        {
          id: EventId.make("event:seed-provider-thread:laptop-parent"),
          type: "provider-thread.updated",
          threadId: parentThreadId,
          driver,
          providerInstanceId: parentModelSelection.instanceId,
          occurredAt: now,
          payload: {
            id: providerThreadId,
            driver,
            providerInstanceId: parentModelSelection.instanceId,
            providerSessionId: null,
            appThreadId: parentThreadId,
            ownerNodeId: parentRootNode,
            nativeThreadRef: { driver, nativeId: "native:laptop-parent", strength: "strong" },
            nativeConversationHeadRef: null,
            status: "active",
            firstRunOrdinal: 1,
            lastRunOrdinal: 1,
            handoffIds: [],
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
          },
        },
        {
          id: EventId.make("event:seed-node:laptop-parent"),
          type: "node.updated",
          threadId: parentThreadId,
          runId: parentRunId,
          nodeId: parentRootNode,
          driver,
          providerInstanceId: parentModelSelection.instanceId,
          occurredAt: now,
          payload: {
            id: parentRootNode,
            threadId: parentThreadId,
            runId: parentRunId,
            parentNodeId: null,
            rootNodeId: parentRootNode,
            kind: "root_turn",
            status: "running",
            countsForRun: true,
            providerThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: now,
            completedAt: null,
          },
        },
        {
          id: EventId.make("event:seed-run:laptop-parent"),
          type: "run.updated",
          threadId: parentThreadId,
          runId: parentRunId,
          nodeId: parentRootNode,
          providerInstanceId: parentModelSelection.instanceId,
          occurredAt: now,
          payload: {
            id: parentRunId,
            threadId: parentThreadId,
            ordinal: 1,
            providerInstanceId: parentModelSelection.instanceId,
            modelSelection: parentModelSelection,
            providerThreadId,
            userMessageId: MessageId.make("message:seed-user:laptop-parent"),
            rootNodeId: parentRootNode,
            activeAttemptId: null,
            status: "running",
            requestedAt: now,
            startedAt: now,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
      ],
    });
  });

const delegateToBox = (laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>) =>
  laptopEnv
    .call("delegate_task", {
      task: "Run the full suite on the box.",
      target: {
        environmentId: box.environmentId,
        providerInstanceId: instanceId,
        model: "gpt-5.4",
      },
      mode: "async",
      clientRequestId: "suite-on-box",
    })
    .pipe(
      Effect.map((result) => {
        expect(result.isError, JSON.stringify(result.content)).toBe(false);
        return result.structuredContent as {
          taskId: NodeId;
          status: string;
          childThreadId: null;
          remoteChild: { environmentId: string; threadId: ThreadId; label: string };
          link?: string;
        };
      }),
    );

/** Waits until the task here has the result its thread there ended with. */
const taskResult = (laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>, taskId: NodeId) =>
  laptopEnv.orchestrator
    .streamStoredEventsFrom({
      threadId: parentThreadId,
      afterSequence: 0,
      eventType: "subagent.updated",
    })
    .pipe(
      Stream.filter(
        (stored) =>
          stored.event.type === "subagent.updated" &&
          stored.event.payload.id === taskId &&
          stored.event.payload.result !== null,
      ),
      Stream.runHead,
      Effect.map((stored) =>
        Option.isSome(stored) && stored.value.event.type === "subagent.updated"
          ? stored.value.event.payload
          : undefined,
      ),
    );

const makeComputeEnv = (prefix: string, environmentId: EnvironmentId, label: string) =>
  Effect.gen(function* () {
    const configLayer = ServerConfig.layerTest(process.cwd(), { prefix }).pipe(
      Layer.provide(NodeServices.layer),
    );
    const base = Layer.mergeAll(
      configLayer,
      NodeServices.layer,
      NodeCrypto.layer,
      Layer.succeed(ServerEnvironment.ServerEnvironment, {
        getDescriptor: Effect.succeed(descriptorOf(environmentId, label)),
        getEnvironmentId: Effect.succeed(environmentId),
      }),
      Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
        resolve: () => Effect.succeed({ canonicalKey: "github.com/acme/app" }) as never,
      }),
    );
    const withVcs = Layer.mergeAll(base, VcsProcess.layer.pipe(Layer.provide(base)));
    const withGit = Layer.mergeAll(withVcs, HandoffGit.layer.pipe(Layer.provide(withVcs)));
    const withCompute = Layer.mergeAll(withGit, ComputeService.layer.pipe(Layer.provide(withGit)));
    const ctx = yield* Layer.build(withCompute);
    return {
      compute: Context.get(ctx, ComputeService.ComputeService),
      handoffGit: Context.get(ctx, HandoffGit.HandoffGit),
      vcs: Context.get(ctx, VcsProcess.VcsProcess),
    };
  });

type ComputeEnv = Effect.Success<ReturnType<typeof makeComputeEnv>>;

const computeGit = (env: ComputeEnv, cwd: string, args: ReadonlyArray<string>) =>
  env.vcs
    .run({
      operation: "RemoteDelegation.computeTest",
      command: "git",
      cwd,
      args,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
      },
    })
    .pipe(
      Effect.map((result) => result.stdout.trim()),
      Effect.orDie,
    );

const seedRemoteComputeTask = (
  laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>,
  input: {
    readonly threadId: ThreadId;
    readonly commandId: string;
    readonly computeId: string;
    readonly resultBranch: string;
  },
) =>
  laptopEnv.threads
    .dispatch({
      type: "delegated_task.remote.request",
      commandId: CommandId.make(input.commandId),
      parentThreadId,
      parentRunId,
      parentNodeId: parentRootNode,
      task: "Run compute work on the box.",
      driver: ProviderDriverKind.make("remote"),
      modelSelection,
      remoteChild: {
        environmentId: box.environmentId,
        threadId: input.threadId,
        label: "Box",
        title: "Compute task",
        runId: boxRunId,
        computeId: input.computeId,
        resultBranch: input.resultBranch,
      },
      completionWake: "always",
    })
    .pipe(
      Effect.map((recorded) => {
        const event = recorded.storedEvents.find(
          (stored) => stored.event.type === "subagent.updated",
        );
        return event?.event.type === "subagent.updated"
          ? event.event.payload.id
          : NodeId.make("missing");
      }),
    );

const captureThreadReads = (
  nativeFetch: typeof globalThis.fetch,
  dropRead?: (input: OrchestratorMcpThreadReadInput) => boolean,
) => {
  const reads: Array<OrchestratorMcpThreadReadInput> = [];
  const fetch: typeof globalThis.fetch = (input, init) => {
    const body = init?.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : null;
    if (body?.startsWith("{")) {
      const rpc: {
        method?: string;
        params?: { name?: string; arguments?: OrchestratorMcpThreadReadInput };
      } = JSON.parse(body);
      if (
        rpc.method === "tools/call" &&
        rpc.params?.name === "t3_thread_read" &&
        rpc.params.arguments !== undefined
      ) {
        reads.push(rpc.params.arguments);
        if (dropRead?.(rpc.params.arguments)) {
          return Promise.resolve(new Response(null, { status: 503 }));
        }
      }
    }
    return nativeFetch(input, init);
  };
  return { reads, fetch };
};

it.effect("a task delegated to the box wakes the laptop's parent when it ends there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const delegated = yield* delegateToBox(a);
      expect(delegated).toMatchObject({
        status: "running",
        childThreadId: null,
        remoteChild: { environmentId: box.environmentId, label: "Box" },
      });
      // The box launched it in the project with the same repository.
      expect(yield* Ref.get(thread.launched)).toBe(delegated.remoteChild.threadId);
      // Its link opens the thread there, so the parent can mention it like any other.
      expect(delegated.link).toBe(
        `[Laptop parent](t3-thread://v2/${box.environmentId}/${delegated.remoteChild.threadId})`,
      );
      // ...naming the parent here, so the thread there links back to it.
      expect(yield* Ref.get(thread.delegatedFrom)).toEqual({
        environmentId: laptop.environmentId,
        threadId: parentThreadId,
        title: "Laptop parent",
      });
      // A retry with the same key launches nothing new and records nothing new.
      const retried = yield* delegateToBox(a);
      expect(retried.taskId).toBe(delegated.taskId);
      expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toHaveLength(1);

      // Its provider there has not started the turn yet.
      yield* Ref.set(thread.status, "starting");
      const starting = yield* a.call("task_status", { taskId: delegated.taskId });
      expect(starting.structuredContent).toMatchObject({
        status: "starting",
        workState: "working",
      });
      yield* Ref.set(thread.status, "running");

      const historyReads: Array<string> = [];
      const historyTracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          const end = span.end.bind(span);
          span.end = (endTime, exit) => {
            end(endTime, exit);
            const query = span.attributes.get("db.query.text");
            if (
              typeof query === "string" &&
              /\bSELECT\s+payload_json\s+FROM orchestration_v2_projection_(?:runs|context_transfers)\b/i.test(
                query,
              )
            ) {
              historyReads.push(query);
            }
          };
          return span;
        },
      });
      const running = yield* a
        .call("task_status", { taskId: delegated.taskId })
        .pipe(Effect.withTracer(historyTracer));
      expect(running.structuredContent).toMatchObject({
        taskId: delegated.taskId,
        childThreadId: null,
        remoteChild: delegated.remoteChild,
        status: "running",
        workState: "working",
        summary: null,
        hasPendingQuestion: false,
        pendingApproval: null,
      });
      // A running task there needs its local row, not the parent's run or transfer history.
      expect(historyReads).toEqual([]);

      yield* Ref.set(thread.reply, "All 412 tests pass on the box.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      const task = yield* taskResult(a, delegated.taskId);
      expect(task).toMatchObject({ status: "completed", result: "All 412 tests pass on the box." });
      // The parent's live run claims the result, as for a child here.
      const parentRun = (yield* a.orchestrator.getThreadProjection(parentThreadId)).runs.find(
        (run) => run.id === parentRunId,
      );
      expect(parentRun?.delegatedCompletion?.delivery?.taskIds).toEqual([delegated.taskId]);
      // The wake is offered after the result commits, so the result can be seen first.
      const offered = yield* SubscriptionRef.changes(offers).pipe(
        Stream.filter((seen) => seen.some((offer) => offer.threadId === parentThreadId)),
        Stream.runHead,
      );
      expect(Option.isSome(offered)).toBe(true);

      const messageReads: Array<string> = [];
      const tracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          const end = span.end.bind(span);
          span.end = (endTime, exit) => {
            end(endTime, exit);
            const query = span.attributes.get("db.query.text");
            if (
              typeof query === "string" &&
              /SELECT[\s\S]*FROM orchestration_v2_projection_messages/i.test(query)
            ) {
              messageReads.push(query);
            }
          };
          return span;
        },
      });
      const status = yield* a
        .call("task_status", { taskId: delegated.taskId })
        .pipe(Effect.withTracer(tracer));
      expect(status.structuredContent).toMatchObject({
        status: "completed",
        summary: "All 412 tests pass on the box.",
        latestTerminalStatus: "completed",
        latestTerminalSummary: null,
      });
      // Delivery validation still reads messages; choosing the observer does not need another read.
      expect(messageReads).toHaveLength(2);
      expect(messageReads.filter((query) => !/\bmessage_id\s+IN\b/i.test(query))).toHaveLength(1);
      const acknowledged = yield* a.projections.getThreadRecords(parentThreadId, ["subagents"], {
        subagentIds: [delegated.taskId],
      });
      expect(acknowledged.subagents[0]?.completionDelivery).toEqual({
        state: "acknowledged",
        observedByRunId: parentRunId,
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("mirrors the parent's resource-queue bypass onto the thread it delegated there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      yield* a.remote.start();

      // Off at delegation: the grant there starts unset, and the sync says so once.
      const delegated = yield* delegateToBox(a);
      expect(yield* Queue.take(thread.delegatedBypass)).toEqual({
        threadId: delegated.remoteChild.threadId,
        enabled: false,
      });
      expect(yield* Ref.get(thread.delegatedFrom)).toMatchObject({
        environmentId: laptop.environmentId,
        threadId: parentThreadId,
      });
      expect(yield* Ref.get(thread.delegatedFrom)).not.toHaveProperty("resourceBypass");

      // Enabling on the parent here reaches the grant there on the bypass event.
      yield* a.orchestrator.dispatch({
        type: "thread.resource-bypass.set",
        commandId: CommandId.make("command:bypass:laptop-parent:on"),
        threadId: parentThreadId,
        enabled: true,
      });
      expect(yield* Queue.take(thread.delegatedBypass)).toEqual({
        threadId: delegated.remoteChild.threadId,
        enabled: true,
      });

      // Disabling mirrors back off, so unstarted work there queues again.
      yield* a.orchestrator.dispatch({
        type: "thread.resource-bypass.set",
        commandId: CommandId.make("command:bypass:laptop-parent:off"),
        threadId: parentThreadId,
        enabled: false,
      });
      expect(yield* Queue.take(thread.delegatedBypass)).toEqual({
        threadId: delegated.remoteChild.threadId,
        enabled: false,
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each(["no active parent run"] as const)(
  "preserves remote observation guards with %s",
  (observer) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const delegated = yield* delegateToBox(a);

        yield* Ref.set(thread.reply, "Remote result remains available.");
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        yield* taskResult(a, delegated.taskId);
        yield* SubscriptionRef.changes(offers).pipe(
          Stream.filter((seen) => seen.some((offer) => offer.threadId === parentThreadId)),
          Stream.runHead,
        );

        const parent = yield* a.projections.getThreadRecords(
          parentThreadId,
          ["runs", "subagents"],
          {
            subagentIds: [delegated.taskId],
          },
        );
        expect(parent.subagents[0]?.completionDelivery?.state).not.toBe("acknowledged");
        const parentRun = parent.runs.find((run) => run.id === parentRunId);
        if (parentRun === undefined) return yield* Effect.die("The parent run was not seeded.");
        const now = yield* DateTime.now;
        const otherInstanceId = ProviderInstanceId.make("codex-other");
        const observingRun: OrchestrationV2Run =
          observer === "no active parent run"
            ? { ...parentRun, status: "completed", completedAt: now }
            : {
                id: RunId.make("run:laptop-other-provider"),
                threadId: parentThreadId,
                ordinal: parentRun.ordinal + 1,
                providerInstanceId: otherInstanceId,
                modelSelection: { instanceId: otherInstanceId, model: "gpt-5.4" },
                providerThreadId: null,
                userMessageId: MessageId.make("message:laptop-other-provider"),
                rootNodeId: null,
                activeAttemptId: null,
                status: "preparing",
                requestedAt: now,
                startedAt: null,
                completedAt: null,
                checkpointId: null,
                contextHandoffId: null,
              };
        yield* a.sink.write({
          commandId: CommandId.make("command:change-remote-result-observer"),
          events: [
            {
              id: EventId.make("event:change-remote-result-observer"),
              type: "run.updated",
              threadId: parentThreadId,
              runId: observingRun.id,
              providerInstanceId: observingRun.providerInstanceId,
              occurredAt: now,
              payload: observingRun,
            },
          ],
        });

        const status = yield* a.call("task_status", { taskId: delegated.taskId });
        if (observer === "no active parent run") {
          expect(status.isError).toBe(true);
          expect(status.content).toEqual([
            {
              type: "text",
              text: JSON.stringify({
                _tag: "OrchestratorMcpFailure",
                code: "parent_not_active",
                message: "The calling provider no longer owns an active thread run.",
              }),
            },
          ]);
          const unacknowledged = yield* a.projections.getThreadRecords(
            parentThreadId,
            ["subagents"],
            { subagentIds: [delegated.taskId] },
          );
          expect(unacknowledged.subagents[0]?.result).toBe("Remote result remains available.");
          expect(unacknowledged.subagents[0]?.completionDelivery?.state).not.toBe("acknowledged");
          return;
        }
        expect(status.isError, JSON.stringify(status.content)).not.toBe(true);
        expect(status.structuredContent).toMatchObject({
          status: "completed",
          summary: "Remote result remains available.",
        });
        const acknowledged = yield* a.projections.getThreadRecords(parentThreadId, ["subagents"], {
          subagentIds: [delegated.taskId],
        });
        expect(acknowledged.subagents[0]?.completionDelivery).toEqual({
          state: "acknowledged",
          observedByRunId: parentRunId,
        });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "with the beta off here, a task already running there still ends, and no new one starts",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const delegated = yield* delegateToBox(a);

        yield* a.settings.updateSettings({ linkedEnvironmentsEnabled: false });
        const refused = yield* a.call("delegate_task", {
          task: "Run the linter on the box.",
          target: {
            environmentId: box.environmentId,
            providerInstanceId: instanceId,
            model: "gpt-5.4",
          },
          mode: "async",
          clientRequestId: "lint-on-box",
        });
        expect(refused.isError).toBe(true);
        expect(JSON.stringify(refused.content)).toContain(
          PeerForwarding.linkedEnvironmentsOff.message,
        );
        expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toHaveLength(
          1,
        );

        yield* Ref.set(thread.reply, "All 412 tests pass on the box.");
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
          status: "completed",
          result: "All 412 tests pass on the box.",
        });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task named only by environment inherits the parent's model, within the link", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      // The parent runs with full access; the link allows less.
      yield* linkTo(a.links, b, "auto-accept-edits");
      // An explicit Standard must survive, or a Daybreak default there would replace it.
      const parentModelSelection = {
        ...modelSelection,
        options: [
          { id: "reasoningEffort", value: "high" },
          { id: "cyberAccessProgram", value: "standard" },
        ],
      };
      yield* seedParent(a, parentModelSelection);

      const result = yield* a.call("delegate_task", {
        task: "Run the suite on the box.",
        target: { environmentId: box.environmentId },
      });
      expect(result.isError, JSON.stringify(result.content)).toBe(false);
      // The parent's model and options, and the link's modes rather than the parent's.
      expect(yield* Ref.get(thread.launchedWith)).toEqual({
        modelSelection: parentModelSelection,
        runtimeMode: "auto-accept-edits",
        interactionMode: "default",
      });

      // Asking for more than the link allows is still refused there.
      const broader = yield* a.call("delegate_task", {
        task: "Run the suite on the box.",
        target: { environmentId: box.environmentId },
        runtimeMode: "full-access",
        clientRequestId: "broader",
      });
      expect(broader.isError).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a delegated job's class reaches the machine it runs on", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const result = yield* a.call("delegate_task", {
        task: "Typecheck the whole repo on the box.",
        role: "implementation",
        target: {
          environmentId: box.environmentId,
          providerInstanceId: instanceId,
          model: "gpt-5.4",
          jobClass: "heavy",
        },
        mode: "async",
        clientRequestId: "heavy-on-box",
      });
      expect(result.isError, JSON.stringify(result.content)).toBe(false);
      expect(yield* Ref.get(thread.jobClass)).toBe("heavy");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([
  { access: "auto-accept-edits", keepsMode: false },
  { access: "full-access", keepsMode: true },
] as const)(
  "a task inheriting over a $access link carries the parent's agent mode: $keepsMode",
  ({ access, keepsMode }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, access);
        const effort = { id: "reasoningEffort", value: "high" };
        const mode = { id: "_t3/session-mode", value: "yolo" };
        yield* seedParent(a, { ...modelSelection, options: [effort, mode] });

        const result = yield* a.call("delegate_task", {
          task: "Run the suite on the box.",
          target: { environmentId: box.environmentId },
        });
        expect(result.isError, JSON.stringify(result.content)).toBe(false);
        expect((yield* Ref.get(thread.launchedWith))?.modelSelection.options).toEqual(
          keepsMode ? [effort, mode] : [effort],
        );
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task naming another driver there never runs its model on the parent's instance", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const result = yield* a.call("delegate_task", {
        task: "Run the suite on the box.",
        target: {
          environmentId: box.environmentId,
          driverKind: "claudeAgent",
          model: "claude-sonnet-4-6",
        },
      });
      expect(result.isError).toBe(false);
      expect((yield* Ref.get(thread.launchedWith))?.modelSelection.instanceId).toBe(
        boxClaude.instanceId,
      );
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task naming a driver there runs that instance's advertised default model", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const result = yield* a.call("delegate_task", {
        task: "Run the suite on the box.",
        target: { environmentId: box.environmentId, driverKind: "claudeAgent" },
      });
      expect(result.isError, JSON.stringify(result.content)).toBe(false);
      // The box's Claude instance advertises one model; it is the default,
      // not the parent's gpt-5.4 on an instance that is not the parent's.
      expect(yield* Ref.get(thread.launchedWith)).toMatchObject({
        modelSelection: { instanceId: boxClaude.instanceId, model: "claude-sonnet-4-6" },
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task naming another instance there runs its advertised default model", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const result = yield* a.call("delegate_task", {
        task: "Run the suite on the box.",
        target: { environmentId: box.environmentId, providerInstanceId: boxClaude.instanceId },
      });
      expect(result.isError, JSON.stringify(result.content)).toBe(false);
      expect(yield* Ref.get(thread.launchedWith)).toMatchObject({
        modelSelection: { instanceId: boxClaude.instanceId, model: "claude-sonnet-4-6" },
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "a task pinned to the parent's own instance there still inherits the parent's model",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);

        const result = yield* a.call("delegate_task", {
          task: "Run the suite on the box.",
          target: { environmentId: box.environmentId, providerInstanceId: instanceId },
        });
        expect(result.isError, JSON.stringify(result.content)).toBe(false);
        // The box does not advertise the laptop's codex instance; the pin names
        // it, so the parent's model inherits with no default resolved there.
        expect(yield* Ref.get(thread.launchedWith)).toMatchObject({
          modelSelection: { instanceId, model: "gpt-5.4" },
        });

        // Naming a driver too still honors the pin over the driver, inheriting.
        const pinnedDriver = yield* a.call("delegate_task", {
          task: "Run the suite on the box.",
          target: {
            environmentId: box.environmentId,
            driverKind: "claudeAgent",
            providerInstanceId: instanceId,
          },
          clientRequestId: "pinned-driver",
        });
        expect(pinnedDriver.isError, JSON.stringify(pinnedDriver.content)).toBe(false);
        expect(yield* Ref.get(thread.launchedWith)).toMatchObject({
          modelSelection: { instanceId, model: "gpt-5.4" },
        });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "a task pinned to an instance the environment does not advertise still needs a model",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);

        const result = yield* a.call("delegate_task", {
          task: "Run the suite on the box.",
          target: {
            environmentId: box.environmentId,
            providerInstanceId: ProviderInstanceId.make("not-advertised"),
          },
        });
        // No advertised provider means no honest default; nothing launches.
        expect(result.isError).toBe(true);
        expect(yield* Ref.get(thread.launched)).toBeNull();
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task naming a driver there falls to that driver's next capable instance", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread, "always", [{ ...boxClaude, enabled: false }, boxClaudeAlt]);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const result = yield* a.call("delegate_task", {
        task: "Run the suite on the box.",
        target: { environmentId: box.environmentId, driverKind: "claudeAgent" },
      });
      expect(result.isError, JSON.stringify(result.content)).toBe(false);
      // The disabled instance cannot run a child task, so the driver's other
      // instance runs it, on that instance's own advertised default.
      expect(yield* Ref.get(thread.launchedWith)).toMatchObject({
        modelSelection: { instanceId: boxClaudeAlt.instanceId, model: "claude-opus-4-7" },
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "a driver-only task there skips inherited and quota-blocked instances without a usable model",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const inheritedId = ProviderInstanceId.make("claude-inherited");
        const quotaId = ProviderInstanceId.make("claude-quota");
        const inheritedModelless: ServerProvider = {
          ...boxClaude,
          instanceId: inheritedId,
          models: [],
        };
        const quotaBlocked: ServerProvider = {
          ...boxClaude,
          instanceId: quotaId,
          usageLimits: {
            checkedAt: "2026-12-11T00:00:00.000Z",
            windows: [
              {
                id: "seven_day",
                kind: "weekly",
                label: "Weekly",
                usedPercent: 100,
                resetsAt: "2999-01-01T00:00:00.000Z",
              },
            ],
          },
        };
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread, "always", [
          inheritedModelless,
          quotaBlocked,
          boxClaudeAlt,
        ]);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a, { instanceId: inheritedId, model: "claude-parent" });

        const result = yield* a.call(
          "delegate_task",
          {
            task: "Run the suite on the box.",
            target: { environmentId: box.environmentId, driverKind: "claudeAgent" },
          },
          scopedAs(inheritedId),
        );
        expect(result.isError, JSON.stringify(result.content)).toBe(false);
        expect(yield* Ref.get(thread.launchedWith)).toMatchObject({
          modelSelection: { instanceId: boxClaudeAlt.instanceId, model: "claude-opus-4-7" },
        });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a driver-only task naming a model there tries instances until one can run it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread, "always", [boxClaude, boxClaudeAlt]);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const result = yield* a.call("delegate_task", {
        task: "Run the suite on the box.",
        target: {
          environmentId: box.environmentId,
          driverKind: "claudeAgent",
          model: "claude-opus-4-7",
        },
      });
      expect(result.isError, JSON.stringify(result.content)).toBe(false);
      expect(yield* Ref.get(thread.launchedWith)).toMatchObject({
        modelSelection: { instanceId: boxClaudeAlt.instanceId, model: "claude-opus-4-7" },
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([
  { name: "unrecognized search", code: "invalid_request", fallback: true },
  { name: "other invalid input", code: "invalid_request", fallback: false },
  { name: "unavailable", code: "provider_unavailable", fallback: false },
] as const)("legacy model lookup only retries an unrecognized search ($name)", (scenario) =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread, "always", [boxClaude]);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
      const client = Context.get(linking, PeerMcpClient.PeerMcpClient);
      const queries: Array<Record<string, unknown>> = [];
      const legacy = Context.add(linking, PeerMcpClient.PeerMcpClient, {
        checkReady: client.checkReady,
        call: (input) => {
          if (input.tool === "orchestrator_capabilities") {
            queries.push(input.arguments);
            if (input.arguments.search !== undefined)
              return Effect.fail(
                new OrchestratorMcpFailure({
                  code: scenario.code,
                  message:
                    scenario.name === "other invalid input"
                      ? "Invalid parameters for tool 'orchestrator_capabilities': Bad search."
                      : "Invalid parameters for tool 'orchestrator_capabilities': Unknown argument \"search\". Accepted arguments: none.",
                }),
              );
          }
          return client.call(input);
        },
      });
      const a = yield* makeLaptop(database, offers, legacy);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const model = boxClaude.models[0]!.slug;
      const result = yield* a.call("delegate_task", {
        task: "Run the suite on the box.",
        target: { environmentId: box.environmentId, driverKind: boxClaude.driver, model },
      });
      expect(queries).toEqual(scenario.fallback ? [{ search: model }, {}] : [{ search: model }]);
      expect(result.isError).toBe(!scenario.fallback);
      if (scenario.fallback)
        expect(yield* Ref.get(thread.launchedWith)).toMatchObject({
          modelSelection: { instanceId: boxClaude.instanceId, model },
        });
      else expect(yield* Ref.get(thread.launchedWith)).toBeNull();
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([
  { selection: "auto", model: "vendor/mini" },
  { selection: "named", model: "vendor/mini" },
  { selection: "auto", model: "MINI-FAST" },
  { selection: "named", model: "mini-fast" },
] as const)(
  "$selection placement skips a truncated instance and finds $model on its sibling",
  ({ selection, model }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const preview = Array.from({ length: 20 }, (_, index) => ({
          slug: `vendor/mini-${index}`,
          name: `Mini ${index}`,
          isCustom: false,
          capabilities: null,
        }));
        const first = {
          ...boxClaude,
          driver: ProviderDriverKind.make("opencode"),
          models: preview,
        };
        const second = {
          ...first,
          instanceId: boxClaudeAlt.instanceId,
          models: [
            ...preview,
            {
              slug: "vendor/mini",
              aliases: ["mini-fast"],
              name: "Mini",
              isCustom: false,
              capabilities: null,
            },
          ],
        };
        const b = yield* serveBox(thread, "always", [first, second]);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const result = yield* a.call("delegate_task", {
          task: "Run the suite on the box.",
          target: {
            ...(selection === "auto"
              ? { placement: "auto" }
              : { environmentId: box.environmentId }),
            driverKind: "opencode",
            model,
          },
        });
        expect(result.isError, JSON.stringify(result.content)).toBe(false);
        expect(yield* Ref.get(thread.launchedWith)).toMatchObject({
          modelSelection: { instanceId: second.instanceId, model },
        });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([
  { selection: "auto", alias: false },
  { selection: "named", alias: false },
  { selection: "auto", alias: true },
  { selection: "named", alias: true },
] as const)(
  "$selection driver confirms inherited models in large and aliased catalogs (alias=$alias)",
  ({ selection, alias }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const inheritedModel = alias ? "vendor-favorite" : "vendor/model-17";
        const inheritedId = ProviderInstanceId.make("opencode-parent");
        const first = { ...boxClaude, driver: ProviderDriverKind.make("opencode") };
        const own = {
          ...first,
          instanceId: inheritedId,
          models: Array.from({ length: alias ? 2 : 20 }, (_, i) => ({
            slug: `vendor/model-${i}`,
            name: `Model ${i}`,
            ...(alias && i === 1 ? { aliases: [inheritedModel] } : {}),
            isCustom: false,
            capabilities: null,
          })),
        };
        const b = yield* serveBox(thread, "always", [first, own]);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a, { instanceId: inheritedId, model: inheritedModel });
        const result = yield* a.call(
          "delegate_task",
          {
            task: "Use the same account if possible.",
            target: {
              ...(selection === "auto"
                ? { placement: "auto" }
                : { environmentId: box.environmentId }),
              driverKind: "opencode",
            },
          },
          scopedAs(inheritedId),
        );
        expect(result.isError, JSON.stringify(result.content)).toBe(false);
        expect(yield* Ref.get(thread.launchedWith)).toMatchObject({
          modelSelection: { instanceId: inheritedId, model: inheritedModel },
        });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("skips a read-only link before selecting a machine for a helper", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread, "always", [boxClaude]);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "read-only");
      yield* seedParent(a);
      const machines = yield* a.remote.linkedMachines(parentScope);
      expect(machines).toHaveLength(1);
      expect(machines[0]?.unreachable).toMatch(/read-only/);
      expect(machines[0]?.providers).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([
  {
    issue: "signed out",
    provider: { ...boxClaude, auth: { status: "unauthenticated" as const } },
    reason: /sign.in|not authenticated/i,
  },
  { issue: "no models", provider: { ...boxClaude, models: [] }, reason: /no (available )?models/i },
  { issue: "missing requested model", provider: boxClaude, reason: /claude-opus-4-7/ },
  { issue: "account disabled", provider: { ...boxClaude, enabled: false }, reason: /disabled/i },
])("automatic placement explains a refusal for $issue", ({ provider, reason }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread, "always", [provider]);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const refused = yield* a.call("delegate_task", {
        task: "Use the requested model.",
        target: { placement: "auto", driverKind: "claudeAgent", model: "claude-opus-4-7" },
      });
      expect(refused.isError).toBe(true);
      expect(JSON.stringify(refused.content)).toMatch(reason);
      expect(yield* Ref.get(thread.launched)).toBeNull();
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("automatic placement tries a driver's inherited instance before its peers", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const inheritedId = ProviderInstanceId.make("claude-inherited");
      const inherited: ServerProvider = {
        ...boxClaude,
        instanceId: inheritedId,
        models: [
          {
            slug: "claude-inherited-model",
            name: "Claude Inherited",
            isCustom: false,
            capabilities: null,
          },
        ],
      };
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread, "always", [boxClaudeAlt, inherited]);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a, { instanceId: inheritedId, model: "claude-inherited-model" });

      const result = yield* a.call(
        "delegate_task",
        {
          task: "Run the suite on the least loaded machine.",
          target: { placement: "auto", driverKind: "claudeAgent" },
        },
        scopedAs(inheritedId),
      );
      expect(result.isError, JSON.stringify(result.content)).toBe(false);
      expect(yield* Ref.get(thread.launchedWith)).toMatchObject({
        modelSelection: { instanceId: inheritedId, model: "claude-inherited-model" },
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("follows an open task again after the laptop restarts", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      // The laptop before the restart delegates, then goes away.
      const delegated = yield* Effect.scoped(
        Effect.gen(function* () {
          const before = yield* makeLaptop(database, offers);
          yield* linkTo(before.links, b, "full-access");
          yield* seedParent(before);
          return yield* delegateToBox(before);
        }),
      );
      // The task finishes on the box while the laptop is down.
      yield* Ref.set(thread.reply, "Finished while you were away.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);

      const after = yield* makeLaptop(database, offers);
      // The link lives in the laptop's own store, so it needs linking again here.
      yield* linkTo(after.links, b, "full-access");
      yield* after.remote.start();
      const task = yield* taskResult(after, delegated.taskId);
      expect(task).toMatchObject({ status: "completed", result: "Finished while you were away." });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("fails the task when the box revokes the link, and cancel interrupts it there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const cancelled = yield* delegateToBox(a);
      const cancel = yield* a.call("task_cancel", {
        taskId: cancelled.taskId,
        reason: "Not needed",
      });
      expect(cancel.structuredContent).toEqual({
        taskId: cancelled.taskId,
        status: "cancel_requested",
      });
      // Cancelling stops the thread there as Stop does: its queue and its own tasks too.
      expect(yield* Ref.get(thread.stops)).toEqual(["thread.stop", "delegated-tasks"]);
      expect(yield* taskResult(a, cancelled.taskId)).toMatchObject({ status: "cancelled" });

      // Cancelling again, once the result is in, still stops what came after it there.
      const again = yield* a.call("task_cancel", {
        taskId: cancelled.taskId,
        clientRequestId: "cancel-again",
      });
      expect(again.structuredContent).toEqual({ taskId: cancelled.taskId, status: "cancelled" });
      expect(yield* Ref.get(thread.interrupted)).toBe(2);
      // ...and a retry of that cancel stops nothing new.
      yield* a.call("task_cancel", { taskId: cancelled.taskId, clientRequestId: "cancel-again" });
      expect(yield* Ref.get(thread.interrupted)).toBe(2);

      // A second task, then the box revokes the link before it ends.
      const revoked = yield* a
        .call("delegate_task", {
          task: "Another one.",
          target: {
            environmentId: box.environmentId,
            providerInstanceId: instanceId,
            model: "gpt-5.4",
          },
          clientRequestId: "second",
        })
        .pipe(Effect.map((result) => result.structuredContent as { taskId: NodeId }));
      const [session] = yield* b.linkedSessions;
      yield* b.auth.revokeSession(session!.sessionId);
      yield* Deferred.succeed(thread.finished, undefined);
      const failed = yield* taskResult(a, revoked.taskId);
      expect(failed?.status).toBe("failed");
      expect(failed?.result).toBe(
        "The linked environment no longer accepts this link. It may have been revoked there; link it again.",
      );
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task's result is its own run's whole last reply, not a later run's", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const result = yield* a.call("delegate_task", {
        task: "Review the diff.",
        role: "review",
        target: { environmentId: box.environmentId },
        clientRequestId: "review-on-box",
      });
      expect(result.isError, JSON.stringify(result.content)).toBe(false);
      const { taskId } = result.structuredContent as { taskId: NodeId };
      expect((yield* Ref.get(thread.launchedWith))?.modelSelection).toMatchObject({
        instanceId: boxClaude.instanceId,
        model: "claude-sonnet-4-6",
      });
      // The role reaches the thread there, as it does a child here.
      expect(yield* Ref.get(thread.message)).toBe(
        "Act as the review sub-agent for this task.\n\nReview the diff.",
      );

      // A reply longer than one read, then a later run's reply on the same thread.
      const long = "x".repeat(45_000);
      yield* Ref.set(thread.reply, long);
      yield* Ref.set(thread.laterReply, "Someone else asked a follow-up.");
      yield* Ref.set(thread.executedModel, "gpt-5.4-mini");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      const task = yield* taskResult(a, taskId);
      expect(task?.status).toBe("completed");
      expect(task?.result).toBe(
        `Requested model gpt-5.4; the provider reported running gpt-5.4-mini.\n\n${long}`,
      );
      const status = yield* a.call("task_status", { taskId });
      expect(status.structuredContent).toMatchObject({
        status: "completed",
        executedModel: "gpt-5.4-mini",
      });
      // Every wait was for the run the launch started.
      const waits = yield* Ref.get(thread.waitedFor);
      expect(waits.length).toBeGreaterThan(0);
      expect(waits.every((runId) => runId === boxRunId)).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task whose thread there waits on its own task ends with the answer after it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const delegated = yield* delegateToBox(a);

      // The task's run there ends after delegating a review of its own.
      yield* Ref.set(thread.executedModel, "gpt-5.4-mini");
      yield* Ref.set(thread.nested, true);
      yield* Ref.set(thread.reply, "Started a review; I will answer when it reports.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      const first = yield* Effect.raceFirst(
        Deferred.await(thread.nestedWaiting).pipe(Effect.as("waiting there" as const)),
        taskResult(a, delegated.taskId).pipe(Effect.as("completed here" as const)),
      );
      expect(first).toBe("waiting there");

      // The review reports and wakes the thread there, whose next run answers.
      yield* Ref.set(thread.laterReply, "The review found two issues; both are fixed.");
      yield* Deferred.succeed(thread.nestedSettled, undefined);
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
        status: "completed",
        result: "The review found two issues; both are fixed.",
      });
      const status = yield* a.call("task_status", { taskId: delegated.taskId });
      expect(status.structuredContent).toMatchObject({
        status: "completed",
        executedModel: null,
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("the same key from another provider session is another task", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const first = yield* delegateToBox(a);
      const later = yield* a.call(
        "delegate_task",
        {
          task: "Run the full suite on the box.",
          target: { environmentId: box.environmentId },
          clientRequestId: "suite-on-box",
        },
        { ...parentScope, requestNamespace: "provider-session:laptop-parent-2" },
      );
      expect(later.isError, JSON.stringify(later.content)).toBe(false);
      const second = later.structuredContent as {
        taskId: NodeId;
        remoteChild: { threadId: ThreadId };
      };
      expect(second.taskId).not.toBe(first.taskId);
      expect(second.remoteChild.threadId).not.toBe(first.remoteChild.threadId);
      expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toHaveLength(2);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each(["Working before the provider failed."])(
  "reports the failed remote run's error instead of its earlier reply (%s)",
  (reply) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const delegated = yield* delegateToBox(a);
        yield* Ref.set(thread.reply, reply);
        const error = "Provider failed: authentication expired on the destination.";
        yield* Ref.set(thread.error, error);
        yield* Ref.set(thread.status, "failed");
        yield* Deferred.succeed(thread.finished, undefined);
        expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
          status: "failed",
          result: error,
        });
        const status = yield* a.call("task_status", { taskId: delegated.taskId });
        expect(status.structuredContent).toMatchObject({
          status: "failed",
          summary: error,
          latestTerminalStatus: "failed",
          latestTerminalSummary: null,
        });
        const offered = yield* SubscriptionRef.changes(offers).pipe(
          Stream.filter((seen) => seen.some((offer) => offer.threadId === parentThreadId)),
          Stream.runHead,
        );
        expect(Option.isSome(offered)).toBe(true);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each(["tail-error", "middle-error", "reply-fallback", "cancel-refill"] as const)(
  "reads a failed task through full activity pages (%s)",
  (scenario) =>
    Effect.gen(function* () {
      const { reads, fetch } = captureThreadReads(yield* FetchHttpClient.Fetch);
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const thread = yield* makeBoxThread;
          const b = yield* serveBox(thread);
          const offers = yield* SubscriptionRef.make<
            ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
          >([]);
          const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
          const a = yield* makeLaptop(database, offers);
          yield* linkTo(a.links, b, "full-access");
          yield* seedParent(a);
          const delegated = yield* delegateToBox(a);
          const result = `Provider details: ${"detail ".repeat(8_000)}end.`;
          const middle = scenario !== "tail-error";
          const ownType = scenario === "reply-fallback" ? "assistant_message" : "error";
          const history = (count: number, runId: RunId, prefix: string): Array<TimelineEntry> =>
            Array.from({ length: count }, (_, index) => ({
              id: TurnItemId.make(`${prefix}:${index}`),
              runId,
              text: "discarded history ".repeat(120),
              type: "assistant_message",
            }));
          const timeline: Array<TimelineEntry> = [
            ...history(middle ? 150 : 300, boxRunId, "before"),
            { id: TurnItemId.make("selected"), runId: boxRunId, text: result, type: ownType },
            ...(middle ? history(200, boxLaterRunId, "later") : []),
            {
              id: TurnItemId.make("other-error"),
              runId: boxLaterRunId,
              text: "Wrong run",
              type: "error",
            },
          ];
          yield* Ref.set(thread.timeline, timeline);
          yield* Ref.set(thread.pageSize, 100);
          yield* Ref.set(thread.status, "failed");
          if (scenario === "cancel-refill") yield* Ref.set(thread.holdRefill, true);
          yield* Deferred.succeed(thread.finished, undefined);
          if (scenario === "cancel-refill") {
            yield* Deferred.await(thread.readStarted);
            yield* a.threads.stopDelegatedTasks({
              threadId: parentThreadId,
              commandId: CommandId.make("command:stop:mid-refill"),
            });
            yield* Deferred.succeed(thread.releaseRead, undefined);
            expect(yield* taskResult(a, delegated.taskId)).toMatchObject({ status: "interrupted" });
            yield* Deferred.await(thread.interruptedOnce);
            expect(yield* Ref.get(thread.stops)).toContain("thread.stop");
          } else {
            expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
              status: "failed",
              result,
            });
          }
          const pages = reads.filter((read) => read.itemId === undefined && read.limit === 100);
          // A page moves on by however many items the response budget left it.
          const remaining = (read: OrchestratorMcpThreadReadInput) =>
            timeline.length - (read.afterPosition ?? 0);
          expect(pages[0]).toMatchObject({
            view: "activity",
            limit: 100,
            maxCharsPerItem: 20_000,
          });
          expect(pages.slice(1).some((read) => remaining(read) > 100)).toBe(true);
          for (const read of pages.slice(1))
            expect(read.maxCharsPerItem).toBe(remaining(read) > 100 ? 1 : 20_000);
          const forwards = pages.slice(1).map((read) => read.afterPosition ?? -1);
          expect(forwards).toEqual([...forwards].sort((left, right) => left - right));
          expect(new Set(forwards).size).toBe(forwards.length);
          const refills = reads.filter((read) => read.itemId !== undefined);
          expect(refills[0]).toMatchObject({ itemId: "selected", textOffset: middle ? 1 : 20_000 });
          if (scenario !== "cancel-refill") expect(refills).toHaveLength(middle ? 3 : 2);
        }),
      ).pipe(
        Effect.provide(NodeHttpServer.layerTest),
        Effect.provideService(FetchHttpClient.Fetch, fetch),
      );
    }),
);

it.effect.each([
  "terminal",
  "long",
  "later-run",
  "sparse",
  "growing",
  "shrinking",
  "cancel",
  "no-run",
  "cancelled",
  "interrupted",
] as const)("reads a successful task with an aligned tail probe (%s)", (scenario) =>
  Effect.gen(function* () {
    const { reads, fetch } = captureThreadReads(yield* FetchHttpClient.Fetch);
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const result =
          scenario === "long"
            ? `Complete ${"detail ".repeat(12_000)}end.`
            : "Authoritative result.";
        const middle = scenario === "later-run" || scenario === "shrinking";
        const history = (count: number, runId: RunId, prefix: string): Array<TimelineEntry> =>
          Array.from({ length: count }, (_, index) => ({
            id: TurnItemId.make(`${prefix}:${index}`),
            runId,
            text: "History",
            type: scenario === "sparse" && index % 2 === 0 ? "error" : "assistant_message",
          }));
        const timeline: Array<TimelineEntry> = [
          ...history(middle ? 150 : 300, boxRunId, "before"),
          {
            id: TurnItemId.make("selected"),
            runId: scenario === "no-run" ? boxLaterRunId : boxRunId,
            text: result,
            type: "assistant_message",
          },
          ...(middle ? history(200, boxLaterRunId, "later") : []),
        ];
        yield* Ref.set(thread.timeline, timeline);
        yield* Ref.set(thread.pageSize, 100);
        if (scenario === "growing") {
          yield* Ref.set(
            thread.beforeTail,
            Ref.set(thread.timeline, [...timeline, ...history(101, boxLaterRunId, "growth")]),
          );
        }
        if (scenario === "shrinking") {
          yield* Ref.set(thread.beforeTail, Ref.set(thread.timeline, timeline.slice(0, 151)));
        }
        if (scenario === "cancel") {
          yield* Ref.set(
            thread.beforeTail,
            Effect.gen(function* () {
              yield* Deferred.succeed(thread.readStarted, undefined);
              yield* Deferred.await(thread.releaseRead);
            }),
          );
        }
        if (scenario === "no-run") yield* Ref.set(thread.runless, true);
        const delegated = yield* delegateToBox(a);
        const status =
          scenario === "cancelled" || scenario === "interrupted" ? scenario : "completed";
        const modelNote = scenario === "terminal" || scenario === "long";
        if (modelNote) yield* Ref.set(thread.executedModel, "gpt-5.4-mini");
        yield* Ref.set(thread.status, status);
        yield* Deferred.succeed(thread.finished, undefined);
        if (scenario === "cancel") {
          yield* Deferred.await(thread.readStarted);
          yield* a.threads.stopDelegatedTasks({
            threadId: parentThreadId,
            commandId: CommandId.make("command:stop:tail-probe"),
          });
          yield* Deferred.succeed(thread.releaseRead, undefined);
          expect(yield* taskResult(a, delegated.taskId)).toMatchObject({ status: "interrupted" });
          yield* Deferred.await(thread.interruptedOnce);
          expect(yield* Ref.get(thread.stops)).toContain("thread.stop");
        } else {
          expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
            status,
            result: modelNote
              ? `Requested model gpt-5.4; the provider reported running gpt-5.4-mini.\n\n${result}`
              : result,
          });
        }
        const pages = reads.filter((read) => read.itemId === undefined && read.limit === 100);
        // The thread's final page starts at its canonical 100-item boundary.
        const tailPosition = Math.floor(timeline.length / 100) * 100 - 1;
        // Starts after the prompt, a cursor every peer accepts.
        expect(pages.at(0)?.afterPosition).toBe(0);
        expect(
          pages.every(
            (read) =>
              read.view === "messages" && read.limit === 100 && read.maxCharsPerItem === 20_000,
          ),
        ).toBe(true);
        if (scenario === "cancelled" || scenario === "interrupted") {
          // A run that did not complete keeps the established scan, without the probe.
          expect(pages.map((read) => read.afterPosition)).not.toContain(tailPosition);
          const forwards = pages.slice(1).map((read) => read.afterPosition ?? -1);
          expect(forwards.length).toBeGreaterThan(0);
          expect(forwards).toEqual([...forwards].sort((left, right) => left - right));
        } else {
          expect(pages.at(1)?.afterPosition).toBe(tailPosition);
          const rest = pages.slice(2);
          if (scenario === "later-run" || scenario === "shrinking" || scenario === "growing") {
            // An inconclusive tail falls back to scanning from where the first page ended.
            expect(rest.length).toBeGreaterThan(0);
            const resumed = rest.map((read) => read.afterPosition ?? -1);
            expect(resumed[0]).toBeLessThan(tailPosition);
            expect(resumed).toEqual([...resumed].sort((left, right) => left - right));
          } else {
            // A terminal page holding the run's last reply ends the read there.
            expect(rest).toHaveLength(0);
          }
        }
        const refills = reads.filter((read) => read.itemId !== undefined);
        expect(refills).toHaveLength(scenario === "long" ? 4 : 0);
        if (scenario === "long")
          expect(refills.map((read) => read.textOffset)).toEqual([20_000, 40_000, 60_000, 80_000]);
      }),
    ).pipe(
      Effect.provide(NodeHttpServer.layerTest),
      Effect.provideService(FetchHttpClient.Fetch, fetch),
    );
  }),
);

it.effect("fails the task when its thread there is gone, or the link here is", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      yield* Ref.set(thread.gone, true);
      const gone = yield* delegateToBox(a);
      const failed = yield* taskResult(a, gone.taskId);
      expect(failed?.status).toBe("failed");
      expect(failed?.result).toContain("was not found");

      // The link is forgotten here while the task runs there.
      yield* Ref.set(thread.gone, false);
      const forgotten = yield* a
        .call("delegate_task", {
          task: "Another one.",
          target: { environmentId: box.environmentId },
          clientRequestId: "forgotten",
        })
        .pipe(Effect.map((result) => result.structuredContent as { taskId: NodeId }));
      yield* a.links.unlink(box.environmentId);
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      const unlinked = yield* taskResult(a, forgotten.taskId);
      expect(unlinked?.status).toBe("failed");
      expect(unlinked?.result).toContain("not linked to");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("cancel ends the task here even when the link is gone", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const delegated = yield* delegateToBox(a);
      yield* a.links.unlink(box.environmentId);
      const cancel = yield* a.call("task_cancel", { taskId: delegated.taskId });
      expect(cancel.structuredContent).toEqual({
        taskId: delegated.taskId,
        status: "cancel_requested",
      });
      const task = yield* taskResult(a, delegated.taskId);
      expect(task?.status).toBe("cancelled");
      expect(task?.result).toContain("could not be stopped in Box");
      expect(yield* Ref.get(thread.interrupted)).toBe(0);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("stopping the parent stops its task there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const delegated = yield* delegateToBox(a);
      // What the delegated-tasks.stop effect runs once the parent's Stop commits.
      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:laptop-parent"),
        reason: "User stopped",
      });
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
        status: "interrupted",
        result: "Stopped with its parent: User stopped",
      });
      // The follower sees it ended here and stops it there.
      yield* Deferred.await(thread.interruptedOnce);
      expect(yield* Ref.get(thread.interrupted)).toBe(1);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("the parent's Stop queues stopping a task that runs only there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      yield* delegateToBox(a);
      yield* a.orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("command:thread-stop:remote-only"),
        threadId: parentThreadId,
        reason: "User stopped",
      });
      const sql = Context.get(database, SqlClient.SqlClient);
      const outbox = yield* sql<{ readonly effect_type: string }>`
        SELECT effect_type
        FROM orchestration_v2_effect_outbox
        WHERE thread_id = ${parentThreadId}
      `;
      expect(outbox.some((row) => row.effect_type === "delegated-tasks.stop")).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/** A follower retry schedule the test steps: each failed attempt is offered, then waits for `retry`. */
const steppedRetries = Effect.gen(function* () {
  const failed = yield* Queue.unbounded<void>();
  const retry = yield* Queue.unbounded<void>();
  const schedule = Schedule.forever.pipe(
    Schedule.tap(() => Queue.offer(failed, undefined).pipe(Effect.andThen(Queue.take(retry)))),
  );
  return { failed, retry, schedule };
});

it.effect("a follower that keeps hitting defects fails the task and wakes the parent", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const retries = yield* steppedRetries;
      const attempts = yield* Ref.make(0);
      // The defect carries internal detail that the task's result must not.
      const beforeFollow = Ref.update(attempts, (count) => count + 1).pipe(
        Effect.andThen(Effect.die(new Error("A follow attempt hit a bug: defect-detail-4f1c9e"))),
      );
      const a = yield* makeLaptop(database, offers, undefined, beforeFollow).pipe(
        Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule),
      );
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      yield* Queue.take(retries.failed).pipe(
        Effect.andThen(Queue.offer(retries.retry, undefined)),
        Effect.forever,
        Effect.forkScoped,
      );

      const delegated = yield* delegateToBox(a);
      const task = yield* taskResult(a, delegated.taskId);
      expect(yield* Ref.get(attempts)).toBe(3);
      expect(task?.status).toBe("failed");
      expect(task?.result).toContain(delegated.remoteChild.threadId);
      expect(task?.result).not.toContain("defect-detail-4f1c9e");
      const offered = yield* SubscriptionRef.changes(offers).pipe(
        Stream.filter((seen) => seen.some((offer) => offer.threadId === parentThreadId)),
        Stream.runHead,
      );
      expect(Option.isSome(offered)).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/** Waits until the task here records that the `stopCount`th Stop after its result reached there. */
const stoppedThere = (
  laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>,
  taskId: NodeId,
  // `null` for a cancel's stop, which carries no count.
  stopCount: number | null = 1,
) =>
  laptopEnv.orchestrator
    .streamStoredEventsFrom({
      threadId: parentThreadId,
      afterSequence: 0,
      eventType: "subagent.updated",
    })
    .pipe(
      Stream.filter(
        (stored) =>
          stored.event.type === "subagent.updated" &&
          stored.event.payload.id === taskId &&
          stored.event.payload.remoteChild?.stoppedThere === true &&
          stored.event.payload.remoteChild.stopCount === (stopCount ?? undefined),
      ),
      Stream.runHead,
      Effect.map((stored) =>
        Option.isSome(stored) && stored.value.event.type === "subagent.updated"
          ? stored.value.event.payload
          : undefined,
      ),
    );

it.effect("stopping the parent stops follow-up work on a task there that has its result", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* a.remote.start();
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const delegated = yield* delegateToBox(a);
      yield* Ref.set(thread.reply, "All green.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
        status: "completed",
        result: "All green.",
      });

      // The parent sends the thread there a follow-up, which starts a run there as a new task.
      const sent = yield* a.call("t3_thread_send", {
        environmentId: box.environmentId,
        threadId: delegated.remoteChild.threadId,
        message: "Now run the slow suite too.",
      });
      expect(sent.isError, JSON.stringify(sent.content)).toBe(false);
      const followUpId = (sent.structuredContent as { taskId: NodeId }).taskId;
      expect(yield* Ref.get(thread.sent)).toEqual(["Now run the slow suite too."]);
      expect(yield* Ref.get(thread.interrupted)).toBe(0);

      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:laptop-parent-after-result"),
      });
      // The thread there is stopped as Stop does, for each task, and the first keeps its result.
      const task = yield* stoppedThere(a, delegated.taskId);
      expect(yield* stoppedThere(a, followUpId, null)).toMatchObject({ status: "interrupted" });
      expect((yield* Ref.get(thread.stops)).toSorted()).toEqual([
        "delegated-tasks",
        "delegated-tasks",
        "thread.stop",
        "thread.stop",
      ]);
      expect(task).toMatchObject({ status: "completed", result: "All green." });
      expect(yield* a.projections.getOpenRemoteDelegatedTasks).toEqual([]);

      // A second Stop owes a second stop there, not a replay of the first.
      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:laptop-parent-again"),
      });
      expect(yield* stoppedThere(a, delegated.taskId, 2)).toMatchObject({ status: "completed" });
      expect(yield* stoppedThere(a, followUpId, 1)).toMatchObject({ status: "interrupted" });
      expect(yield* Ref.get(thread.interrupted)).toBe(4);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a follow-up sent after the parent's own run ended is still a task", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* a.remote.start();
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const delegated = yield* delegateToBox(a);
      yield* Ref.set(thread.reply, "All green.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      yield* taskResult(a, delegated.taskId);

      // The parent's turn ends, while a background agent of its own still holds its credential.
      const now = yield* DateTime.now;
      const projection = yield* a.orchestrator.getThreadProjection(parentThreadId);
      const run = projection.runs.find((candidate) => candidate.id === parentRunId)!;
      yield* a.sink.write({
        commandId: CommandId.make("command:seed:laptop-parent-ended"),
        events: [
          {
            id: EventId.make("event:seed-background-agent:laptop-parent"),
            type: "provider-thread.updated",
            threadId: parentThreadId,
            driver,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: {
              ...projection.providerThreads[0]!,
              pendingBackgroundTasks: [{ taskId: "native-agent", kind: "subagent" }],
              updatedAt: now,
            },
          },
          {
            id: EventId.make("event:seed-run-ended:laptop-parent"),
            type: "run.updated",
            threadId: parentThreadId,
            runId: parentRunId,
            nodeId: parentRootNode,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: { ...run, status: "completed", completedAt: now },
          },
        ],
      });

      const sent = yield* a.call("t3_thread_send", {
        environmentId: box.environmentId,
        threadId: delegated.remoteChild.threadId,
        message: "Now run the slow suite too.",
      });
      expect(sent.isError, JSON.stringify(sent.content)).toBe(false);
      const followUp = sent.structuredContent as { taskId?: NodeId };
      expect(followUp.taskId, JSON.stringify(followUp)).toBeDefined();
      const tasks = (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents;
      expect(tasks.find((task) => task.id === followUp.taskId)).toMatchObject({
        runId: parentRunId,
        status: "running",
      });

      // Its run there ends with its own reply, and the parent wakes for it.
      const wakes = (
        seen: ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>,
      ) => seen.filter((offer) => offer.threadId === parentThreadId).length;
      const wokenBefore = wakes(yield* SubscriptionRef.get(offers));
      yield* Ref.set(thread.laterReply, "The slow suite passes too.");
      yield* Deferred.succeed(thread.laterFinished, undefined);
      expect(yield* taskResult(a, followUp.taskId!)).toMatchObject({
        status: "completed",
        result: "The slow suite passes too.",
      });
      const offered = yield* SubscriptionRef.changes(offers).pipe(
        Stream.filter((seen) => wakes(seen) > wokenBefore),
        Stream.runHead,
      );
      expect(Option.isSome(offered)).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/** A finished task there, then one follow-up that starts its run and, unless told not to, one queued behind it. */
const followUpsBehindEachOther = Effect.fnUntraced(function* (
  queueBehind = true,
  realRuns = false,
) {
  const thread = yield* makeBoxThread;
  const b = yield* serveBox(thread);
  const offers = yield* SubscriptionRef.make<
    ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
  >([]);
  const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
  const a = yield* makeLaptop(database, offers);
  yield* a.remote.start();
  yield* linkTo(a.links, b, "full-access");
  yield* seedParent(a);
  const delegated = yield* delegateToBox(a);
  yield* Ref.set(thread.reply, "All green.");
  yield* Ref.set(thread.status, "completed");
  yield* Deferred.succeed(thread.finished, undefined);
  yield* taskResult(a, delegated.taskId);
  const remoteThreadId = delegated.remoteChild.threadId;
  if (realRuns) {
    yield* a.orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("command:create:box-follow-ups"),
      createdBy: "user",
      creationSource: "web",
      threadId: remoteThreadId,
      projectId: boxProject,
      title: "Suite on the box",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });
    yield* Ref.set(thread.real, a.threads);
  }
  const send = (message: string, mode?: "queue") =>
    a
      .call("t3_thread_send", {
        environmentId: box.environmentId,
        threadId: remoteThreadId,
        message,
        ...(mode === undefined ? {} : { mode }),
      })
      .pipe(
        Effect.map((sent) => {
          expect(sent.isError, JSON.stringify(sent.structuredContent)).toBe(false);
          return (sent.structuredContent as { taskId: NodeId }).taskId;
        }),
      );
  const started = yield* send("Now run the slow suite too.");
  const queued = queueBehind ? yield* send("Then the e2e suite.", "queue") : undefined;
  return { thread, a, b, started, queued, remoteThreadId, send };
});

it.effect("a linked question wakes its parent once, shows safely, and clears with its answer", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, started, remoteThreadId } = yield* followUpsBehindEachOther(false, true);
      const run = (yield* a.orchestrator.getThreadProjection(remoteThreadId)).runs[0]!;
      const now = yield* DateTime.now;
      const question = {
        id: RuntimeRequestId.make("request:node-version"),
        nodeId: run.rootNodeId!,
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "user_input",
        status: "pending",
        responseCapability: {
          type: "live",
          providerSessionId: ProviderSessionId.make("session:box"),
        },
        createdAt: now,
        resolvedAt: null,
        feedback: "question feedback secret",
      } as const;
      const eventOf = (id: string, payload: OrchestrationV2RuntimeRequest) =>
        ({
          id: EventId.make(id),
          type: "runtime-request.updated",
          threadId: remoteThreadId,
          runId: run.id,
          occurredAt: now,
          payload,
        }) as const;
      yield* a.sink.write({ events: [eventOf("event:question", question)] });
      const wake = yield* a.orchestrator
        .streamStoredEventsFrom({
          threadId: parentThreadId,
          afterSequence: 0,
          eventType: "message.updated",
        })
        .pipe(
          Stream.filterMap(({ event }) =>
            event.type === "message.updated" && event.payload.text.includes(question.id)
              ? Result.succeed(event.payload)
              : Result.failVoid,
          ),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
      expect(wake.text).toContain(box.environmentId);
      expect(wake.text).toContain(remoteThreadId);
      expect(wake.notification?.sourceRunId).toBe(parentRunId);
      expect(wake.notification?.source).toMatchObject({
        kind: "delegated_task",
        taskIds: [started],
        remoteChild: { environmentId: box.environmentId, threadId: remoteThreadId, label: "Box" },
      });
      expect(JSON.stringify(wake)).not.toContain("question feedback secret");
      const parentWithPending = yield* a.orchestrator.getThreadProjection(parentThreadId);
      const pendingTask = parentWithPending.subagents.find((task) => task.id === started);
      expect(pendingTask?.status).toBe("running");
      expect(pendingTask?.remoteChild?.pendingRuntimeRequest).toMatchObject({
        id: question.id,
        kind: "user_input",
        blocking: true,
        runId: run.id,
      });
      expect(JSON.stringify(pendingTask?.remoteChild?.pendingRuntimeRequest)).not.toContain(
        "question feedback secret",
      );
      expect(pendingTask?.remoteChild?.pendingRuntimeRequests).toEqual([
        expect.objectContaining({
          id: question.id,
          kind: "user_input",
          blocking: true,
          runId: run.id,
        }),
      ]);
      expect(JSON.stringify(pendingTask?.remoteChild?.pendingRuntimeRequests)).not.toContain(
        "question feedback secret",
      );
      expect(
        parentWithPending.turnItems.find(
          (item) => item.type === "subagent" && item.subagentId === started,
        ),
      ).toMatchObject({
        remoteChild: {
          pendingRuntimeRequest: { id: question.id },
          pendingRuntimeRequests: [{ id: question.id }],
        },
      });
      const statusWhileAsked = yield* a.call("task_status", { taskId: started });
      expect(statusWhileAsked.structuredContent).toMatchObject({
        hasPendingQuestion: true,
        pendingApproval: null,
      });
      expect(["starting", "running"]).toContain(
        (statusWhileAsked.structuredContent as { status: string }).status,
      );

      const beforeAnswer = yield* a.orchestrator.getThreadEventSequence(parentThreadId);
      yield* a.sink.write({
        events: [
          eventOf("event:answered", {
            ...question,
            status: "resolved",
            resolvedAt: now,
          }),
        ],
      });
      const cleared = yield* a.orchestrator
        .streamStoredEventsFrom({
          threadId: parentThreadId,
          afterSequence: beforeAnswer,
          eventType: "subagent.updated",
        })
        .pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "subagent.updated" &&
              event.payload.id === started &&
              event.payload.remoteChild?.pendingRuntimeRequest === undefined,
          ),
          Stream.runHead,
        );
      expect(Option.isSome(cleared)).toBe(true);
      const parentAfterAnswer = yield* a.orchestrator.getThreadProjection(parentThreadId);
      expect(
        parentAfterAnswer.messages.filter((message) => message.text.includes(question.id)),
      ).toHaveLength(1);
      expect(
        parentAfterAnswer.runs.find((candidate) => candidate.userMessageId === wake.id)?.status,
      ).toBe("cancelled");
      expect(parentAfterAnswer.subagents.find((task) => task.id === started)?.result).toBeNull();
      expect(
        parentAfterAnswer.turnItems.find(
          (item) => item.type === "subagent" && item.subagentId === started,
        ),
      ).toMatchObject({ remoteChild: {} });
      const clearedTurnItem = parentAfterAnswer.turnItems.find(
        (item) => item.type === "subagent" && item.subagentId === started,
      ) as
        | {
            remoteChild?: {
              pendingRuntimeRequest?: unknown;
              pendingRuntimeRequests?: unknown;
            };
          }
        | undefined;
      expect(clearedTurnItem?.remoteChild?.pendingRuntimeRequest).toBeUndefined();
      expect(clearedTurnItem?.remoteChild?.pendingRuntimeRequests).toBeUndefined();
      const clearedTask = parentAfterAnswer.subagents.find((task) => task.id === started);
      expect(clearedTask?.remoteChild?.pendingRuntimeRequest).toBeUndefined();
      expect(clearedTask?.remoteChild?.pendingRuntimeRequests).toBeUndefined();

      const beforeApproval = yield* a.orchestrator.getThreadEventSequence(parentThreadId);
      const approval = {
        ...question,
        id: RuntimeRequestId.make("request:run-command"),
        kind: "command",
        feedback: "approval feedback secret",
      } as const;
      yield* a.sink.write({ events: [eventOf("event:approval", approval)] });
      yield* a.orchestrator
        .streamStoredEventsFrom({
          threadId: parentThreadId,
          afterSequence: beforeApproval,
          eventType: "subagent.updated",
        })
        .pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "subagent.updated" &&
              event.payload.id === started &&
              event.payload.remoteChild?.pendingRuntimeRequest?.id === approval.id,
          ),
          Stream.runHead,
        );
      const parentWithApproval = yield* a.orchestrator.getThreadProjection(parentThreadId);
      expect(
        parentWithApproval.messages.filter((message) => message.text.includes(approval.id)),
      ).toHaveLength(0);
      expect(
        JSON.stringify(
          parentWithApproval.subagents.find((task) => task.id === started)?.remoteChild
            ?.pendingRuntimeRequest,
        ),
      ).not.toContain("approval feedback secret");
      expect(
        parentWithApproval.subagents.find((task) => task.id === started)?.remoteChild
          ?.pendingRuntimeRequests,
      ).toEqual([expect.objectContaining({ id: approval.id, kind: "command", runId: run.id })]);
      const statusWithApproval = yield* a.call("task_status", { taskId: started });
      expect(statusWithApproval.structuredContent).toMatchObject({
        hasPendingQuestion: false,
        pendingApproval: { requestId: approval.id, kind: "command", runId: run.id },
      });
      expect(["starting", "running"]).toContain(
        (statusWithApproval.structuredContent as { status: string }).status,
      );
      const beforeApprovalAnswer = yield* a.orchestrator.getThreadEventSequence(parentThreadId);
      yield* a.sink.write({
        events: [
          eventOf("event:approval-answered", {
            ...approval,
            status: "resolved",
            resolvedAt: now,
          }),
        ],
      });
      const approvalCleared = yield* a.orchestrator
        .streamStoredEventsFrom({
          threadId: parentThreadId,
          afterSequence: beforeApprovalAnswer,
          eventType: "subagent.updated",
        })
        .pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "subagent.updated" &&
              event.payload.id === started &&
              event.payload.remoteChild?.pendingRuntimeRequest === undefined,
          ),
          Stream.runHead,
        );
      expect(Option.isSome(approvalCleared)).toBe(true);
      const parentAfterApproval = yield* a.orchestrator.getThreadProjection(parentThreadId);
      const approvedTask = parentAfterApproval.subagents.find((task) => task.id === started);
      expect(approvedTask?.remoteChild?.pendingRuntimeRequest).toBeUndefined();
      expect(approvedTask?.remoteChild?.pendingRuntimeRequests).toBeUndefined();
      const approvedTurnItem = parentAfterApproval.turnItems.find(
        (item) => item.type === "subagent" && item.subagentId === started,
      ) as
        | {
            remoteChild?: {
              pendingRuntimeRequest?: unknown;
              pendingRuntimeRequests?: unknown;
            };
          }
        | undefined;
      expect(approvedTurnItem?.remoteChild?.pendingRuntimeRequest).toBeUndefined();
      expect(approvedTurnItem?.remoteChild?.pendingRuntimeRequests).toBeUndefined();

      const beforeMessageQuestion = yield* a.orchestrator.getThreadEventSequence(parentThreadId);
      const messageQuestion = {
        ...question,
        id: RuntimeRequestId.make("request:message-answerable"),
        responseCapability: { type: "message" as const },
        feedback: "message question feedback secret",
      } as const;
      yield* a.sink.write({
        events: [eventOf("event:message-question", messageQuestion)],
      });
      const messageWake = yield* a.orchestrator
        .streamStoredEventsFrom({
          threadId: parentThreadId,
          afterSequence: beforeMessageQuestion,
          eventType: "message.updated",
        })
        .pipe(
          Stream.filterMap(({ event }) =>
            event.type === "message.updated" && event.payload.text.includes(messageQuestion.id)
              ? Result.succeed(event.payload)
              : Result.failVoid,
          ),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
      expect(messageWake.text).toContain("asked a question and is still working");
      expect(messageWake.text).not.toContain("blocked on");
      expect(JSON.stringify(messageWake)).not.toContain("message question feedback secret");
      const parentWithMessageQuestion = yield* a.orchestrator.getThreadProjection(parentThreadId);
      const messageTask = parentWithMessageQuestion.subagents.find((task) => task.id === started);
      expect(messageTask?.remoteChild?.pendingRuntimeRequest).toMatchObject({
        id: messageQuestion.id,
        kind: "user_input",
        blocking: false,
      });
      expect(messageTask?.remoteChild?.pendingRuntimeRequests).toEqual([
        expect.objectContaining({
          id: messageQuestion.id,
          kind: "user_input",
          blocking: false,
        }),
      ]);
      expect(
        parentWithMessageQuestion.turnItems.find(
          (item) => item.type === "subagent" && item.subagentId === started,
        ),
      ).toMatchObject({
        remoteChild: {
          pendingRuntimeRequest: { id: messageQuestion.id, blocking: false },
          pendingRuntimeRequests: [{ id: messageQuestion.id, blocking: false }],
        },
      });
      const statusWithMessageQuestion = yield* a.call("task_status", { taskId: started });
      expect(statusWithMessageQuestion.structuredContent).toMatchObject({
        hasPendingQuestion: true,
        pendingApproval: null,
      });
      const beforeMessageAnswer = yield* a.orchestrator.getThreadEventSequence(parentThreadId);
      yield* a.sink.write({
        events: [
          eventOf("event:message-question-answered", {
            ...messageQuestion,
            status: "resolved",
            resolvedAt: now,
          }),
        ],
      });
      const messageCleared = yield* a.orchestrator
        .streamStoredEventsFrom({
          threadId: parentThreadId,
          afterSequence: beforeMessageAnswer,
          eventType: "subagent.updated",
        })
        .pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "subagent.updated" &&
              event.payload.id === started &&
              event.payload.remoteChild?.pendingRuntimeRequest === undefined,
          ),
          Stream.runHead,
        );
      expect(Option.isSome(messageCleared)).toBe(true);
      const parentAfterMessage = yield* a.orchestrator.getThreadProjection(parentThreadId);
      expect(
        parentAfterMessage.subagents.find((task) => task.id === started)?.remoteChild
          ?.pendingRuntimeRequests,
      ).toBeUndefined();
      expect(
        parentAfterMessage.messages.filter((message) => message.text.includes(messageQuestion.id)),
      ).toHaveLength(1);
      const statusAfterMessage = yield* a.call("task_status", { taskId: started });
      expect(statusAfterMessage.structuredContent).toMatchObject({
        hasPendingQuestion: false,
        pendingApproval: null,
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "a pending linked question alongside an approval stays visible, safe, and clears independently",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { a, started, remoteThreadId } = yield* followUpsBehindEachOther(false, true);
        const run = (yield* a.orchestrator.getThreadProjection(remoteThreadId)).runs[0]!;
        const now = yield* DateTime.now;
        const question = {
          id: RuntimeRequestId.make("request:alongside-approval"),
          nodeId: run.rootNodeId!,
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "user_input",
          status: "pending",
          responseCapability: {
            type: "live",
            providerSessionId: ProviderSessionId.make("session:box"),
          },
          createdAt: now,
          resolvedAt: null,
          feedback: "alongside question feedback secret",
          answers: { "secret question": "secret answer" },
        } as const;
        const approval = {
          ...question,
          id: RuntimeRequestId.make("request:alongside-command"),
          kind: "command",
          feedback: "alongside approval feedback secret",
          decision: "accept",
        } as const;
        const eventOf = (id: string, payload: OrchestrationV2RuntimeRequest) =>
          ({
            id: EventId.make(id),
            type: "runtime-request.updated",
            threadId: remoteThreadId,
            runId: run.id,
            occurredAt: now,
            payload,
          }) as const;
        yield* a.sink.write({
          events: [
            eventOf("event:alongside-approval", approval),
            eventOf("event:alongside-question", question),
          ],
        });

        const wake = yield* a.orchestrator
          .streamStoredEventsFrom({
            threadId: parentThreadId,
            afterSequence: 0,
            eventType: "message.updated",
          })
          .pipe(
            Stream.filterMap(({ event }) =>
              event.type === "message.updated" && event.payload.text.includes(question.id)
                ? Result.succeed(event.payload)
                : Result.failVoid,
            ),
            Stream.runHead,
            Effect.map(Option.getOrThrow),
          );
        expect(wake.text).toContain("is blocked on a question");
        const parent = yield* a.orchestrator.getThreadProjection(parentThreadId);
        const task = parent.subagents.find((candidate) => candidate.id === started);
        expect(task?.remoteChild?.pendingRuntimeRequests).toEqual([
          expect.objectContaining({ id: question.id, kind: "user_input", blocking: true }),
          expect.objectContaining({ id: approval.id, kind: "command", runId: run.id }),
        ]);
        expect(task?.remoteChild?.pendingRuntimeRequest?.id).toBe(approval.id);
        expect(
          parent.turnItems.find((item) => item.type === "subagent" && item.subagentId === started),
        ).toMatchObject({
          remoteChild: {
            pendingRuntimeRequest: { id: approval.id },
            pendingRuntimeRequests: [{ id: question.id }, { id: approval.id }],
          },
        });
        expect(JSON.stringify(task?.remoteChild)).not.toContain("secret");
        expect(
          parent.messages.filter((message) => message.text.includes(question.id)),
        ).toHaveLength(1);
        expect(
          parent.messages.filter((message) => message.text.includes(approval.id)),
        ).toHaveLength(0);
        const statusBoth = yield* a.call("task_status", { taskId: started });
        expect(statusBoth.structuredContent).toMatchObject({
          hasPendingQuestion: true,
          pendingApproval: { requestId: approval.id, kind: "command", runId: run.id },
        });
        expect(JSON.stringify(statusBoth.structuredContent)).not.toContain("secret");

        const beforeApprovalCleared = yield* a.orchestrator.getThreadEventSequence(parentThreadId);
        yield* a.sink.write({
          events: [
            eventOf("event:alongside-approval-answered", {
              ...approval,
              status: "resolved",
              resolvedAt: now,
            }),
          ],
        });
        yield* a.orchestrator
          .streamStoredEventsFrom({
            threadId: parentThreadId,
            afterSequence: beforeApprovalCleared,
            eventType: "subagent.updated",
          })
          .pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "subagent.updated" &&
                event.payload.id === started &&
                event.payload.remoteChild?.pendingRuntimeRequests?.length === 1 &&
                event.payload.remoteChild.pendingRuntimeRequests[0]?.id === question.id,
            ),
            Stream.runHead,
          );
        const parentQuestionOnly = yield* a.orchestrator.getThreadProjection(parentThreadId);
        const questionOnlyTask = parentQuestionOnly.subagents.find(
          (candidate) => candidate.id === started,
        );
        expect(questionOnlyTask?.remoteChild?.pendingRuntimeRequest?.id).toBe(question.id);
        expect(questionOnlyTask?.remoteChild?.pendingRuntimeRequests).toEqual([
          expect.objectContaining({ id: question.id, kind: "user_input", blocking: true }),
        ]);
        const statusQuestionOnly = yield* a.call("task_status", { taskId: started });
        expect(statusQuestionOnly.structuredContent).toMatchObject({
          hasPendingQuestion: true,
          pendingApproval: null,
        });

        const beforeQuestionCleared = yield* a.orchestrator.getThreadEventSequence(parentThreadId);
        yield* a.sink.write({
          events: [
            eventOf("event:alongside-question-answered", {
              ...question,
              status: "resolved",
              resolvedAt: now,
            }),
          ],
        });
        yield* a.orchestrator
          .streamStoredEventsFrom({
            threadId: parentThreadId,
            afterSequence: beforeQuestionCleared,
            eventType: "subagent.updated",
          })
          .pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "subagent.updated" &&
                event.payload.id === started &&
                event.payload.remoteChild?.pendingRuntimeRequest === undefined,
            ),
            Stream.runHead,
          );
        const parentCleared = yield* a.orchestrator.getThreadProjection(parentThreadId);
        const clearedTask = parentCleared.subagents.find((candidate) => candidate.id === started);
        expect(clearedTask?.remoteChild?.pendingRuntimeRequest).toBeUndefined();
        expect(clearedTask?.remoteChild?.pendingRuntimeRequests).toBeUndefined();
        const clearedItem = parentCleared.turnItems.find(
          (item) => item.type === "subagent" && item.subagentId === started,
        ) as
          | {
              remoteChild?: {
                pendingRuntimeRequest?: unknown;
                pendingRuntimeRequests?: unknown;
              };
            }
          | undefined;
        expect(clearedItem?.remoteChild?.pendingRuntimeRequest).toBeUndefined();
        expect(clearedItem?.remoteChild?.pendingRuntimeRequests).toBeUndefined();
        expect(
          parentCleared.messages.filter((message) => message.text.includes(question.id)),
        ).toHaveLength(1);
        expect(
          parentCleared.messages.filter((message) => message.text.includes(approval.id)),
        ).toHaveLength(0);
        const statusCleared = yield* a.call("task_status", { taskId: started });
        expect(statusCleared.structuredContent).toMatchObject({
          hasPendingQuestion: false,
          pendingApproval: null,
        });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "a transient parent run projection failure retries before advancing pending state or waking",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const retries = yield* steppedRetries;
        const runReads = yield* Ref.make<
          Array<{
            readonly threadId: ThreadId;
            readonly fields: ReadonlyArray<string>;
            readonly filter: unknown;
          }>
        >([]);
        const projectedFailures = yield* Ref.make(0);
        const beforeThreadRecords = (
          readThreadId: ThreadId,
          fields: ReadonlyArray<string>,
          filter: unknown,
        ) =>
          Effect.gen(function* () {
            const runIds =
              filter !== null && typeof filter === "object"
                ? (filter as { readonly runIds?: unknown }).runIds
                : undefined;
            if (
              readThreadId !== parentThreadId ||
              !fields.includes("runs") ||
              !Array.isArray(runIds)
            ) {
              return;
            }
            yield* Ref.update(runReads, (reads) => [
              ...reads,
              { threadId: readThreadId, fields, filter },
            ]);
            const shouldFail = yield* Ref.modify(projectedFailures, (count) => [
              count === 0,
              count + 1,
            ]);
            if (shouldFail) {
              return yield* new Orchestrator.OrchestratorProjectionError({
                threadId: parentThreadId,
                cause: new Error("transient run projection read"),
              });
            }
          });
        const a = yield* makeLaptop(
          database,
          offers,
          undefined,
          undefined,
          undefined,
          undefined,
          beforeThreadRecords,
        ).pipe(Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule));
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        yield* Ref.set(thread.real, a.threads);
        const now = yield* DateTime.now;
        const remoteThreadId = ThreadId.make("thread:box-settled");
        yield* a.orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("command:create:settled-box"),
          createdBy: "user",
          creationSource: "web",
          threadId: remoteThreadId,
          projectId: boxProject,
          title: "Settled suite on the box",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
        const runId = RunId.make("run:box-settled");
        const rootNodeId = NodeId.make("node:box-settled:root");
        const providerThreadId = ProviderThreadId.make("provider-thread:box-settled");
        yield* a.sink.write({
          events: [
            {
              id: EventId.make("event:settled-provider-thread"),
              type: "provider-thread.updated",
              threadId: remoteThreadId,
              driver,
              providerInstanceId: modelSelection.instanceId,
              occurredAt: now,
              payload: {
                id: providerThreadId,
                driver,
                providerInstanceId: modelSelection.instanceId,
                providerSessionId: null,
                appThreadId: remoteThreadId,
                ownerNodeId: rootNodeId,
                nativeThreadRef: { driver, nativeId: "native:box-settled", strength: "strong" },
                nativeConversationHeadRef: null,
                status: "active",
                firstRunOrdinal: 1,
                lastRunOrdinal: 1,
                handoffIds: [],
                forkedFrom: null,
                createdAt: now,
                updatedAt: now,
              },
            },
            {
              id: EventId.make("event:settled-node"),
              type: "node.updated",
              threadId: remoteThreadId,
              runId,
              nodeId: rootNodeId,
              driver,
              providerInstanceId: modelSelection.instanceId,
              occurredAt: now,
              payload: {
                id: rootNodeId,
                threadId: remoteThreadId,
                runId,
                parentNodeId: null,
                rootNodeId,
                kind: "root_turn",
                status: "running",
                countsForRun: true,
                providerThreadId,
                providerTurnId: null,
                nativeItemRef: null,
                runtimeRequestId: null,
                checkpointScopeId: null,
                startedAt: now,
                completedAt: null,
              },
            },
            {
              id: EventId.make("event:settled-run"),
              type: "run.updated",
              threadId: remoteThreadId,
              runId,
              nodeId: rootNodeId,
              providerInstanceId: modelSelection.instanceId,
              occurredAt: now,
              payload: {
                id: runId,
                threadId: remoteThreadId,
                ordinal: 1,
                providerInstanceId: modelSelection.instanceId,
                modelSelection,
                providerThreadId,
                userMessageId: MessageId.make("message:seed-user:box-settled"),
                rootNodeId,
                activeAttemptId: null,
                status: "running",
                requestedAt: now,
                startedAt: now,
                completedAt: null,
                checkpointId: null,
                contextHandoffId: null,
              },
            },
          ],
        });
        const recorded = yield* a.threads.dispatch({
          type: "delegated_task.remote.request",
          commandId: CommandId.make("command:remote:settled-box"),
          parentThreadId,
          parentRunId,
          parentNodeId: parentRootNode,
          task: "Run the full suite on the box.",
          driver: ProviderDriverKind.make("remote"),
          modelSelection,
          remoteChild: {
            environmentId: box.environmentId,
            threadId: remoteThreadId,
            label: "Box",
            title: "Settled suite on the box",
            runId,
          },
          completionWake: "settled_only",
        });
        const recordedTask = recorded.storedEvents.find(
          (stored) => stored.event.type === "subagent.updated",
        );
        if (recordedTask?.event.type !== "subagent.updated") {
          return yield* Effect.die("expected subagent.updated");
        }
        const delegated = { taskId: recordedTask.event.payload.id };
        yield* a.remote.start();
        const run = (yield* a.orchestrator.getThreadProjection(remoteThreadId)).runs[0]!;
        const question = {
          id: RuntimeRequestId.make("request:transient-parent-read"),
          nodeId: run.rootNodeId!,
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "user_input",
          status: "pending",
          responseCapability: {
            type: "live",
            providerSessionId: ProviderSessionId.make("session:box"),
          },
          createdAt: now,
          resolvedAt: null,
          feedback: "private question feedback",
        } as const;
        yield* a.sink.write({
          events: [
            {
              id: EventId.make("event:transient-question"),
              type: "runtime-request.updated",
              threadId: remoteThreadId,
              runId: run.id,
              occurredAt: now,
              payload: question,
            },
          ],
        });

        yield* Queue.take(retries.failed);
        const parentWhileFailed = yield* a.orchestrator.getThreadProjection(parentThreadId);
        const taskWhileFailed = parentWhileFailed.subagents.find(
          (task) => task.id === delegated.taskId,
        );
        expect(taskWhileFailed?.status).toBe("running");
        expect(taskWhileFailed?.remoteChild?.pendingRuntimeRequest).toBeUndefined();
        expect(taskWhileFailed?.remoteChild?.pendingRuntimeRequests).toBeUndefined();
        expect(
          parentWhileFailed.messages.filter((message) => message.text.includes(question.id)),
        ).toHaveLength(0);
        const readsWhileFailed = yield* Ref.get(runReads);
        expect(readsWhileFailed).toEqual([
          { threadId: parentThreadId, fields: ["runs"], filter: { runIds: [parentRunId] } },
        ]);

        yield* Queue.offer(retries.retry, undefined);
        const projected = yield* a.orchestrator
          .streamStoredEventsFrom({
            threadId: parentThreadId,
            afterSequence: 0,
            eventType: "subagent.updated",
          })
          .pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "subagent.updated" &&
                event.payload.id === delegated.taskId &&
                event.payload.remoteChild?.pendingRuntimeRequest?.id === question.id,
            ),
            Stream.runHead,
          );
        expect(Option.isSome(projected)).toBe(true);
        const readsAfterRetry = yield* Ref.get(runReads);
        expect(readsAfterRetry.length).toBeGreaterThanOrEqual(2);
        for (const read of readsAfterRetry) {
          expect(read).toEqual({
            threadId: parentThreadId,
            fields: ["runs"],
            filter: { runIds: [parentRunId] },
          });
        }
        const parentAfter = yield* a.orchestrator.getThreadProjection(parentThreadId);
        expect(
          parentAfter.subagents.find((task) => task.id === delegated.taskId)?.remoteChild
            ?.pendingRuntimeRequest,
        ).toMatchObject({ id: question.id, kind: "user_input", blocking: true });
        expect(
          parentAfter.messages.filter((message) => message.text.includes(question.id)),
        ).toHaveLength(0);
        const status = yield* a.call("task_status", { taskId: delegated.taskId });
        expect(status.structuredContent).toMatchObject({
          hasPendingQuestion: true,
          pendingApproval: null,
        });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

type LaptopEnv = Effect.Success<ReturnType<typeof makeLaptop>>;

const runIdsInFilter = (filter: unknown): ReadonlyArray<string> => {
  const value =
    filter !== null && typeof filter === "object"
      ? (filter as { readonly runIds?: unknown }).runIds
      : undefined;
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];
};

const seedSettledOnlyTask = Effect.fn("test.seedSettledOnlyTask")(function* (
  laptopEnv: LaptopEnv,
  remoteThreadId: ThreadId,
  runId: RunId,
  key: string,
) {
  const now = yield* DateTime.now;
  yield* laptopEnv.orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`command:create:${key}`),
    createdBy: "user",
    creationSource: "web",
    threadId: remoteThreadId,
    projectId: boxProject,
    title: `Task ${key}`,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
  });
  const rootNodeId = NodeId.make(`node:${key}:root`);
  const providerThreadId = ProviderThreadId.make(`provider-thread:${key}`);
  yield* laptopEnv.sink.write({
    events: [
      {
        id: EventId.make(`event:provider-thread:${key}`),
        type: "provider-thread.updated",
        threadId: remoteThreadId,
        driver,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: {
          id: providerThreadId,
          driver,
          providerInstanceId: modelSelection.instanceId,
          providerSessionId: null,
          appThreadId: remoteThreadId,
          ownerNodeId: rootNodeId,
          nativeThreadRef: { driver, nativeId: `native:${key}`, strength: "strong" },
          nativeConversationHeadRef: null,
          status: "active",
          firstRunOrdinal: 1,
          lastRunOrdinal: 1,
          handoffIds: [],
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
        },
      },
      {
        id: EventId.make(`event:node:${key}`),
        type: "node.updated",
        threadId: remoteThreadId,
        runId,
        nodeId: rootNodeId,
        driver,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: {
          id: rootNodeId,
          threadId: remoteThreadId,
          runId,
          parentNodeId: null,
          rootNodeId,
          kind: "root_turn",
          status: "running",
          countsForRun: true,
          providerThreadId,
          providerTurnId: null,
          nativeItemRef: null,
          runtimeRequestId: null,
          checkpointScopeId: null,
          startedAt: now,
          completedAt: null,
        },
      },
      {
        id: EventId.make(`event:run:${key}`),
        type: "run.updated",
        threadId: remoteThreadId,
        runId,
        nodeId: rootNodeId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: {
          id: runId,
          threadId: remoteThreadId,
          ordinal: 1,
          providerInstanceId: modelSelection.instanceId,
          modelSelection,
          providerThreadId,
          userMessageId: MessageId.make(`message:seed-user:${key}`),
          rootNodeId,
          activeAttemptId: null,
          status: "running",
          requestedAt: now,
          startedAt: now,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      },
    ],
  });
  const recorded = yield* laptopEnv.threads.dispatch({
    type: "delegated_task.remote.request",
    commandId: CommandId.make(`command:remote:${key}`),
    parentThreadId,
    parentRunId,
    parentNodeId: parentRootNode,
    task: `Run task ${key} on the box.`,
    driver: ProviderDriverKind.make("remote"),
    modelSelection,
    remoteChild: {
      environmentId: box.environmentId,
      threadId: remoteThreadId,
      label: "Box",
      title: `Task ${key}`,
      runId,
    },
    completionWake: "settled_only",
  });
  const taskEvent = recorded.storedEvents.find(
    (stored) => stored.event.type === "subagent.updated",
  );
  if (taskEvent?.event.type !== "subagent.updated") {
    return yield* Effect.die("expected subagent.updated");
  }
  const run = (yield* laptopEnv.orchestrator.getThreadProjection(remoteThreadId)).runs.find(
    (candidate) => candidate.id === runId,
  );
  if (run === undefined) return yield* Effect.die("expected seeded remote run");
  return { taskId: taskEvent.event.payload.id, remoteThreadId, runId, run };
});

const questionRequest = (
  run: OrchestrationV2Run,
  id: RuntimeRequestId,
  createdAt: DateTime.Utc,
  feedback = "private question feedback",
): OrchestrationV2RuntimeRequest => ({
  id,
  nodeId: run.rootNodeId!,
  providerTurnId: null,
  nativeRequestRef: null,
  kind: "user_input",
  status: "pending",
  responseCapability: {
    type: "live",
    providerSessionId: ProviderSessionId.make("session:box"),
  },
  createdAt,
  resolvedAt: null,
  feedback,
});

const runtimeRequestEvent = (
  remoteThreadId: ThreadId,
  runId: RunId,
  key: string,
  request: OrchestrationV2RuntimeRequest,
) => ({
  id: EventId.make(`event:${key}`),
  type: "runtime-request.updated" as const,
  threadId: remoteThreadId,
  runId,
  occurredAt: request.createdAt,
  payload: request,
});

const readParentRun = (laptopEnv: LaptopEnv) =>
  laptopEnv.orchestrator
    .getThreadProjection(parentThreadId)
    .pipe(Effect.map((projection) => projection.runs.find((run) => run.id === parentRunId)));

const settleParentRun = Effect.fn("test.settleParentRun")(function* (
  laptopEnv: LaptopEnv,
  run: OrchestrationV2Run,
  key: string,
) {
  const now = yield* DateTime.now;
  yield* laptopEnv.sink.write({
    events: [
      {
        id: EventId.make(`event:settle-parent:${key}`),
        type: "run.updated",
        threadId: parentThreadId,
        runId: parentRunId,
        nodeId: parentRootNode,
        providerInstanceId: instanceId,
        occurredAt: now,
        payload: { ...run, status: "completed", completedAt: now },
      },
    ],
  });
});

const withWaitSignal = (
  service: ThreadManagement.ThreadManagementService["Service"],
  normalWait: Deferred.Deferred<void>,
  signalOnCall = 1,
): ThreadManagement.ThreadManagementService["Service"] => {
  let calls = 0;
  return {
    ...service,
    waitForThread: (input) =>
      Effect.gen(function* () {
        if ((input.timeoutMs ?? 0) > 1) {
          calls += 1;
          if (calls === signalOnCall) yield* Deferred.succeed(normalWait, undefined);
        }
        return yield* service.waitForThread(input);
      }),
  };
};

it.effect(
  "a settled_only parent settling between the active read and pending commit still wakes once",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const laptopRef = yield* Ref.make<LaptopEnv | undefined>(undefined);
        const parentRunRef = yield* Ref.make<OrchestrationV2Run | null>(null);
        const settled = yield* Ref.make(false);
        const afterThreadRecords = Effect.fnUntraced(function* (
          readThreadId: ThreadId,
          fields: ReadonlyArray<string>,
          filter: unknown,
        ) {
          if (
            readThreadId !== parentThreadId ||
            !fields.includes("runs") ||
            !runIdsInFilter(filter).includes(parentRunId)
          ) {
            return;
          }
          const firstRead = yield* Ref.modify(settled, (already) => [!already, true] as const);
          if (!firstRead) return;
          const laptopEnv = yield* Ref.get(laptopRef);
          const run = yield* Ref.get(parentRunRef);
          if (laptopEnv === undefined || run === null) return;
          yield* settleParentRun(laptopEnv, run, "race");
        });
        const a = yield* makeLaptop(
          database,
          offers,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          afterThreadRecords,
        );
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        yield* Ref.set(laptopRef, a);
        const initialParentRun = yield* readParentRun(a);
        if (initialParentRun === undefined) return yield* Effect.die("expected parent run");
        yield* Ref.set(parentRunRef, initialParentRun);
        const remoteThreadId = ThreadId.make("thread:box-race-settle");
        const remoteRunId = RunId.make("run:box-race-settle");
        const seeded = yield* seedSettledOnlyTask(a, remoteThreadId, remoteRunId, "race-settle");
        const now = yield* DateTime.now;
        const question = questionRequest(
          seeded.run,
          RuntimeRequestId.make("request:race-settle"),
          now,
        );
        yield* a.sink.write({
          events: [
            runtimeRequestEvent(remoteThreadId, remoteRunId, "race-settle:question", question),
          ],
        });
        const normalWait = yield* Deferred.make<void>();
        yield* Ref.set(thread.real, withWaitSignal(a.threads, normalWait, 2));
        yield* a.remote.start();
        yield* Deferred.await(normalWait);

        const parent = yield* a.orchestrator.getThreadProjection(parentThreadId);
        const wakes = parent.messages.filter((message) => message.text.includes(question.id));
        expect(wakes).toHaveLength(1);
        expect(JSON.stringify(wakes[0])).not.toContain("private question feedback");
        expect(parent.runs.find((run) => run.id === parentRunId)?.status).toBe("completed");
        const task = parent.subagents.find((candidate) => candidate.id === seeded.taskId);
        expect(task?.status).toBe("running");
        expect(task?.remoteChild?.pendingRuntimeRequest).toMatchObject({
          id: question.id,
          kind: "user_input",
          blocking: true,
        });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.live.each(["none", "queued", "delivered"] as const)(
  "restarting a settled_only parent with a pending question wakes once with %s prior wake",
  (prior) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const remoteThreadId = ThreadId.make(`thread:box-restart-${prior}`);
        const remoteRunId = RunId.make(`run:box-restart-${prior}`);
        const beforeResult = yield* Effect.scoped(
          Effect.gen(function* () {
            const before = yield* makeLaptop(database, offers);
            yield* linkTo(before.links, b, "full-access");
            yield* seedParent(before);
            const parentRun = yield* readParentRun(before);
            if (parentRun === undefined) return yield* Effect.die("expected parent run");
            const seeded = yield* seedSettledOnlyTask(
              before,
              remoteThreadId,
              remoteRunId,
              `restart-${prior}`,
            );
            const now = yield* DateTime.now;
            const question = questionRequest(
              seeded.run,
              RuntimeRequestId.make(`request:restart-${prior}`),
              now,
            );
            yield* before.sink.write({
              events: [
                runtimeRequestEvent(
                  remoteThreadId,
                  remoteRunId,
                  `restart-${prior}:question`,
                  question,
                ),
              ],
            });
            yield* Ref.set(thread.real, before.threads);
            yield* before.remote.start();
            yield* before.orchestrator
              .streamStoredEventsFrom({
                threadId: parentThreadId,
                afterSequence: 0,
                eventType: "subagent.updated",
              })
              .pipe(
                Stream.filter(
                  ({ event }) =>
                    event.type === "subagent.updated" &&
                    event.payload.id === seeded.taskId &&
                    event.payload.remoteChild?.pendingRuntimeRequest?.id === question.id,
                ),
                Stream.runHead,
              );
            const whileActive = yield* before.orchestrator.getThreadProjection(parentThreadId);
            expect(
              whileActive.messages.filter((message) => message.text.includes(question.id)),
            ).toHaveLength(0);

            const ids = remoteQuestionIds({
              parentThreadId,
              environmentId: box.environmentId,
              threadId: remoteThreadId,
              taskId: seeded.taskId,
              requestId: question.id,
            });
            const messageId = MessageId.make(ids.messageId);
            if (prior !== "none") {
              yield* before.orchestrator.dispatch({
                type: "message.dispatch",
                commandId: CommandId.make(`command:prior-wake:${prior}`),
                threadId: parentThreadId,
                messageId,
                text: `Prior wake for ${question.id}`,
                attachments: [],
                dispatchMode: { type: "queue_after_active" },
                createdBy: "agent",
                creationSource: "server",
              });
              if (prior === "delivered") {
                const delivered = yield* before.orchestrator.getThreadProjection(parentThreadId);
                const wakeRun = delivered.runs.find((run) => run.userMessageId === messageId);
                if (wakeRun === undefined) return yield* Effect.die("expected prior wake run");
                yield* before.sink.write({
                  events: [
                    {
                      id: EventId.make(`event:prior-wake-delivered:${prior}`),
                      type: "run.updated",
                      threadId: parentThreadId,
                      runId: wakeRun.id,
                      nodeId: wakeRun.rootNodeId ?? parentRootNode,
                      providerInstanceId: wakeRun.providerInstanceId ?? instanceId,
                      occurredAt: now,
                      payload: {
                        ...wakeRun,
                        status: "completed",
                        startedAt: wakeRun.startedAt ?? now,
                        completedAt: now,
                      },
                    },
                  ],
                });
              }
            }
            yield* settleParentRun(before, parentRun, `restart-${prior}`);
            return { taskId: seeded.taskId, question, ids };
          }),
        );

        const after = yield* makeLaptop(database, offers);
        yield* linkTo(after.links, b, "full-access");
        const normalWait = yield* Deferred.make<void>();
        yield* Ref.set(thread.real, withWaitSignal(after.threads, normalWait));
        yield* after.remote.start();
        yield* Deferred.await(normalWait);

        const parent = yield* after.orchestrator.getThreadProjection(parentThreadId);
        const messageId = MessageId.make(beforeResult.ids.messageId);
        const wakes = parent.messages.filter((message) =>
          message.text.includes(beforeResult.question.id),
        );
        expect(wakes).toHaveLength(1);
        expect(parent.messages.filter((message) => message.id === messageId)).toHaveLength(1);
        expect(parent.runs.filter((run) => run.userMessageId === messageId)).toHaveLength(1);
        if (prior === "none") {
          expect(wakes[0]?.text).toContain("blocked on a question");
        } else {
          expect(wakes[0]?.text).toBe(`Prior wake for ${beforeResult.question.id}`);
        }
        const task = parent.subagents.find((candidate) => candidate.id === beforeResult.taskId);
        expect(task?.status).toBe("running");
        expect(task?.remoteChild?.pendingRuntimeRequest).toMatchObject({
          id: beforeResult.question.id,
          kind: "user_input",
          blocking: true,
        });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "two concurrent blocking questions settling during the pending write wake once each without approving anything",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const laptopRef = yield* Ref.make<LaptopEnv | undefined>(undefined);
        const parentRunRef = yield* Ref.make<OrchestrationV2Run | null>(null);
        const settled = yield* Ref.make(false);
        const afterThreadRecords = Effect.fnUntraced(function* (
          readThreadId: ThreadId,
          fields: ReadonlyArray<string>,
          filter: unknown,
        ) {
          if (
            readThreadId !== parentThreadId ||
            !fields.includes("runs") ||
            !runIdsInFilter(filter).includes(parentRunId)
          ) {
            return;
          }
          const firstRead = yield* Ref.modify(settled, (already) => [!already, true] as const);
          if (!firstRead) return;
          const laptopEnv = yield* Ref.get(laptopRef);
          const run = yield* Ref.get(parentRunRef);
          if (laptopEnv === undefined || run === null) return;
          yield* settleParentRun(laptopEnv, run, "two-questions");
        });
        const a = yield* makeLaptop(
          database,
          offers,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          afterThreadRecords,
        );
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        yield* Ref.set(laptopRef, a);
        const initialParentRun = yield* readParentRun(a);
        if (initialParentRun === undefined) return yield* Effect.die("expected parent run");
        yield* Ref.set(parentRunRef, initialParentRun);
        const remoteThreadId = ThreadId.make("thread:box-two-questions");
        const remoteRunId = RunId.make("run:box-two-questions");
        const seeded = yield* seedSettledOnlyTask(a, remoteThreadId, remoteRunId, "two-questions");
        const now = yield* DateTime.now;
        const first = questionRequest(
          seeded.run,
          RuntimeRequestId.make("request:two-questions:first"),
          now,
        );
        const second = questionRequest(
          seeded.run,
          RuntimeRequestId.make("request:two-questions:second"),
          now,
        );
        const approval: OrchestrationV2RuntimeRequest = {
          ...questionRequest(
            seeded.run,
            RuntimeRequestId.make("request:two-questions:approval"),
            now,
            "private approval feedback",
          ),
          kind: "command",
        };
        yield* a.sink.write({
          events: [
            runtimeRequestEvent(remoteThreadId, remoteRunId, "two-questions:first", first),
            runtimeRequestEvent(remoteThreadId, remoteRunId, "two-questions:second", second),
            runtimeRequestEvent(remoteThreadId, remoteRunId, "two-questions:approval", approval),
          ],
        });
        const normalWait = yield* Deferred.make<void>();
        yield* Ref.set(thread.real, withWaitSignal(a.threads, normalWait, 2));
        yield* a.remote.start();
        yield* Deferred.await(normalWait);

        const parent = yield* a.orchestrator.getThreadProjection(parentThreadId);
        expect(parent.messages.filter((message) => message.text.includes(first.id))).toHaveLength(
          1,
        );
        expect(parent.messages.filter((message) => message.text.includes(second.id))).toHaveLength(
          1,
        );
        expect(
          parent.messages.filter((message) => message.text.includes(approval.id)),
        ).toHaveLength(0);
        const task = parent.subagents.find((candidate) => candidate.id === seeded.taskId);
        expect(task?.status).toBe("running");
        expect(
          (task?.remoteChild?.pendingRuntimeRequests ?? []).map((request) => request.id).toSorted(),
        ).toEqual([approval.id, first.id, second.id].toSorted());

        const remote = yield* a.orchestrator.getThreadProjection(remoteThreadId);
        expect(remote.runtimeRequests.find((request) => request.id === first.id)?.status).toBe(
          "pending",
        );
        expect(remote.runtimeRequests.find((request) => request.id === second.id)?.status).toBe(
          "pending",
        );
        expect(remote.runtimeRequests.find((request) => request.id === approval.id)?.status).toBe(
          "pending",
        );
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "cancelling a queued remote task leaves the rest of the queue unheld after a failed read",
  () =>
    Effect.gen(function* () {
      let statusUnavailable = false;
      const { fetch } = captureThreadReads(
        yield* FetchHttpClient.Fetch,
        (input) => statusUnavailable && input.limit === 1 && input.runLimit === 50,
      );
      yield* Effect.scoped(
        Effect.gen(function* () {
          const { a, queued, remoteThreadId } = yield* followUpsBehindEachOther(true, true);
          const localMessageId = MessageId.make("message:box-local");
          yield* a.orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("command:send:box-local"),
            createdBy: "user",
            creationSource: "web",
            threadId: remoteThreadId,
            messageId: localMessageId,
            text: "Summarize the suite results afterward.",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
          });
          const before = yield* a.orchestrator.getThreadProjection(remoteThreadId);
          const parent = yield* a.orchestrator.getThreadProjection(parentThreadId);
          const targetRunId = parent.subagents.find((task) => task.id === queued)?.remoteChild
            ?.runId;
          expect(before.runs.find((run) => run.id === targetRunId)?.status).toBe("queued");
          const localRun = before.runs.find((run) => run.userMessageId === localMessageId);
          expect(localRun?.status).toBe("queued");
          expect(localRun?.queueHeld ?? false).toBe(false);
          statusUnavailable = true;
          const cancel = yield* a.call("task_cancel", { taskId: queued });
          expect(cancel.structuredContent).toEqual({ taskId: queued, status: "cancel_requested" });

          const after = yield* a.orchestrator.getThreadProjection(remoteThreadId);
          expect(after.runs.find((run) => run.id === localRun?.id)?.queueHeld ?? false).toBe(false);
        }),
      ).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("cancels a queued remote follow-up beyond the recent runs page", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, queued, remoteThreadId } = yield* followUpsBehindEachOther(true, true);
      const parent = yield* a.orchestrator.getThreadProjection(parentThreadId);
      const targetId = parent.subagents.find((task) => task.id === queued)?.remoteChild?.runId;
      for (let i = 0; i < 50; i++) {
        yield* a.orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`command:newer:${i}`),
          messageId: MessageId.make(`message:newer:${i}`),
          createdBy: "user",
          creationSource: "web",
          threadId: remoteThreadId,
          text: "Newer work",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
        });
      }
      const before = yield* a.orchestrator.getThreadProjection(remoteThreadId);
      const target = before.runs.find((run) => run.id === targetId)!;
      const active = before.runs.find((run) => run.status === "starting")!;
      expect(target.status).toBe("queued");
      expect(before.runs.filter((run) => run.ordinal > target.ordinal)).toHaveLength(50);

      yield* a.call("task_cancel", { taskId: queued });

      const { runs } = yield* a.orchestrator.getThreadProjection(remoteThreadId);
      expect({
        target: runs.find((run) => run.id === targetId)?.status,
        active: runs.find((run) => run.id === active.id)?.status,
        newerHeld: runs.filter((run) => run.ordinal > target.ordinal && run.queueHeld).length,
      }).toEqual({ target: "cancelled", active: "starting", newerHeld: 0 });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "cancelling an active remote follow-up beyond the recent runs page stops its thread",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { a, started, remoteThreadId } = yield* followUpsBehindEachOther(false, true);
        const parent = yield* a.orchestrator.getThreadProjection(parentThreadId);
        const activeId = parent.subagents.find((task) => task.id === started)?.remoteChild?.runId;
        for (let i = 0; i < 50; i++) {
          yield* a.orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`command:newer:${i}`),
            messageId: MessageId.make(`message:newer:${i}`),
            createdBy: "user",
            creationSource: "web",
            threadId: remoteThreadId,
            text: "Newer work",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
          });
        }
        const before = yield* a.orchestrator.getThreadProjection(remoteThreadId);
        const active = before.runs.find((run) => run.id === activeId)!;
        expect(active.status).toBe("starting");
        expect(before.runs.filter((run) => run.ordinal > active.ordinal)).toHaveLength(50);

        yield* a.call("task_cancel", { taskId: started });

        const { runs } = yield* a.orchestrator.getThreadProjection(remoteThreadId);
        expect({
          active: runs.find((run) => run.id === activeId)?.status,
          newerHeld: runs.filter((run) => run.ordinal > active.ordinal && run.queueHeld).length,
        }).toEqual({ active: "interrupted", newerHeld: 50 });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a follow-up queued there is pending here until its run starts there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, queued } = yield* followUpsBehindEachOther();
      const tasks = (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents;
      expect(tasks.find((task) => task.id === queued)?.status).toBe("pending");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a follow-up queued there runs here once its run starts there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, a, queued } = yield* followUpsBehindEachOther();
      yield* Deferred.succeed(thread.queuedStarted, undefined);
      const started = yield* a.orchestrator
        .streamStoredEventsFrom({
          threadId: parentThreadId,
          afterSequence: 0,
          eventType: "subagent.updated",
        })
        .pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "subagent.updated" &&
              stored.event.payload.id === queued &&
              stored.event.payload.status === "running",
          ),
          Stream.runHead,
        );
      expect(Option.isSome(started)).toBe(true);
      const projection = yield* a.orchestrator.getThreadProjection(parentThreadId);
      expect(projection.nodes.find((node) => node.id === queued)?.status).toBe("running");
      expect(
        projection.turnItems.find((item) => item.type === "subagent" && item.subagentId === queued)
          ?.status,
      ).toBe("running");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a follow-up ends here when its own run ends there, with another queued behind it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, a, started } = yield* followUpsBehindEachOther();
      yield* Ref.set(thread.laterReply, "The slow suite passes too.");
      yield* Deferred.succeed(thread.laterFinished, undefined);
      expect(yield* taskResult(a, started)).toMatchObject({
        status: "completed",
        result: "The slow suite passes too.",
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a follow-up whose run there waits on its own task ends with the answer after it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, a, started, send } = yield* followUpsBehindEachOther(false);
      // The follow-up's run there ends after delegating a review of its own.
      yield* Ref.set(thread.nested, true);
      yield* Ref.set(thread.laterReply, "Started the review.");
      yield* Deferred.succeed(thread.laterFinished, undefined);
      const first = yield* Effect.raceFirst(
        Deferred.await(thread.nestedWaiting).pipe(Effect.as("waiting there" as const)),
        taskResult(a, started).pipe(Effect.as("completed here" as const)),
      );
      expect(first).toBe("waiting there");

      // The next send queues while the thread there is answering the review's result.
      yield* send("Then the e2e suite.", "queue");
      yield* Ref.set(thread.nestedReply, "The review found nothing.");
      yield* Deferred.succeed(thread.nestedSettled, undefined);
      expect(yield* taskResult(a, started)).toMatchObject({
        status: "completed",
        result: "The review found nothing.",
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a follow-up keeps its own answer when an older box names another's restarted run", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, a, b, started, send } = yield* followUpsBehindEachOther(false);
      yield* Ref.set(b.descriptor, olderBox);
      yield* Ref.set(thread.nested, true);
      yield* Ref.set(thread.laterReply, "The slow suite passes too.");
      yield* Deferred.succeed(thread.laterFinished, undefined);
      yield* Deferred.await(thread.nestedWaiting);

      // The send queued behind it runs and restarts there, and the box names that as the answer.
      yield* send("Then the e2e suite.", "queue");
      yield* Ref.set(thread.nestedRunId, continuationOf(boxQueuedRunId));
      yield* Ref.set(thread.nestedReply, "The e2e suite passes.");
      yield* Deferred.succeed(thread.nestedSettled, undefined);
      expect(yield* taskResult(a, started)).toMatchObject({
        status: "completed",
        result: "The slow suite passes too.",
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a parent stopped while the box is unreachable still stops its task there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const retries = yield* steppedRetries;
      const a = yield* makeLaptop(database, offers).pipe(
        Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule),
      );
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      // The box sleeps as soon as the task is there, so its follower's first attempt fails.
      yield* Ref.set(
        thread.afterLaunch,
        Ref.set(b.descriptor, descriptorOf("environment-elsewhere", "Elsewhere")),
      );
      const delegated = yield* delegateToBox(a);
      yield* Queue.take(retries.failed);
      // The parent is stopped meanwhile.
      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:laptop-parent-offline"),
      });
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({ status: "interrupted" });

      // Once the box is back, the follower's next attempt stops the task there.
      yield* Ref.set(b.descriptor, box);
      yield* Queue.offer(retries.retry, undefined);
      yield* Deferred.await(thread.interruptedOnce);
      expect(yield* Ref.get(thread.interrupted)).toBe(1);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task cancelled while the box is unreachable is stopped there after a restart", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      // Its links outlive the restart, so the box knows it as the same link session.
      const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
      // The laptop cancels while the box sleeps, then restarts before it wakes.
      const delegated = yield* Effect.scoped(
        Effect.gen(function* () {
          const before = yield* makeLaptop(database, offers, linking);
          yield* linkTo(before.links, b, "full-access");
          yield* seedParent(before);
          const task = yield* delegateToBox(before);
          yield* Ref.set(b.descriptor, descriptorOf("environment-elsewhere", "Elsewhere"));
          yield* before.call("task_cancel", { taskId: task.taskId });
          expect(yield* taskResult(before, task.taskId)).toMatchObject({ status: "cancelled" });
          return task;
        }),
      );
      expect(yield* Ref.get(thread.interrupted)).toBe(0);

      yield* Ref.set(b.descriptor, box);
      const after = yield* makeLaptop(database, offers, linking);
      yield* after.remote.start();
      yield* Deferred.await(thread.interruptedOnce);
      // Once the stop is recorded, nothing is owed there any more.
      yield* stoppedThere(after, delegated.taskId, null);
      expect(yield* after.projections.getOpenRemoteDelegatedTasks).toEqual([]);
      expect(yield* Ref.get(thread.stops)).toEqual(["thread.stop", "delegated-tasks"]);
      // The result here is still the cancel's.
      expect(yield* taskResult(after, delegated.taskId)).toMatchObject({ status: "cancelled" });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("placement auto delegates to the linked machine that can run it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const result = yield* a.call("delegate_task", {
        task: "Run the suite on the least loaded machine.",
        target: { placement: "auto", driverKind: "claudeAgent", model: "claude-sonnet-4-6" },
      });
      expect(result.isError, JSON.stringify(result.content)).toBe(false);
      expect(yield* Ref.get(thread.launched)).not.toBeNull();
      expect(JSON.stringify(result.content)).toContain(box.environmentId);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("automatic placement respects a machine that accepts only named tasks", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread, "whenAsked");
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const target = { driverKind: "claudeAgent", model: "claude-sonnet-4-6" };
      const refused = yield* a.call("delegate_task", {
        task: "Pick a machine.",
        target: { ...target, placement: "auto" },
      });
      expect(refused.isError).toBe(true);
      expect(yield* Ref.get(thread.launched)).toBeNull();
      const named = yield* a.call("delegate_task", {
        task: "Run on this machine.",
        target: { ...target, environmentId: box.environmentId },
      });
      expect(named.isError).toBe(false);
      expect(yield* Ref.get(thread.launched)).not.toBeNull();
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("cloud run metadata round-trips and rejects anything else", () =>
  Effect.sync(() => {
    const commit = "a".repeat(40);
    const requestId = "b".repeat(32);
    const computeId = RemoteDelegation.cloudComputeId(42, commit, "tests", requestId);
    expect(RemoteDelegation.parseCloudComputeId(computeId)).toEqual({
      runId: 42,
      commit,
      profile: "tests",
      requestId,
    });
    // Tasks recorded before the metadata grew still parse by run id alone.
    expect(RemoteDelegation.parseCloudComputeId("cloud:42")).toEqual({ runId: 42 });
    expect(RemoteDelegation.parseCloudComputeId(undefined)).toBeNull();
    expect(RemoteDelegation.parseCloudComputeId("cloud:0")).toBeNull();
    expect(RemoteDelegation.parseCloudComputeId("cloud:-1")).toBeNull();
    expect(RemoteDelegation.parseCloudComputeId("cloud:1.5")).toBeNull();
    expect(
      RemoteDelegation.parseCloudComputeId(`cloud:42:not-a-sha:tests:${requestId}`),
    ).toBeNull();
    expect(
      RemoteDelegation.parseCloudComputeId(`cloud:42:${commit}:deploy:${requestId}`),
    ).toBeNull();
    // A prompt, a key, or any free text is never valid cloud metadata.
    expect(RemoteDelegation.parseCloudComputeId("cloud:run the tests please")).toBeNull();
    expect(RemoteDelegation.parseCloudComputeId(`cloud:42:${commit}:tests`)).toBeNull();
  }),
);

it.effect("the cloud request id is a short deterministic hash fragment", () =>
  Effect.sync(() => {
    const digest = "c".repeat(64);
    const requestId = RemoteDelegation.cloudRequestIdFromDigest(digest);
    expect(requestId).toBe("c".repeat(32));
    expect(requestId).toMatch(/^[0-9a-f]{32}$/);
    // Same logical request, same id; a different digest, a different id.
    expect(RemoteDelegation.cloudRequestIdFromDigest(digest)).toBe(requestId);
    expect(RemoteDelegation.cloudRequestIdFromDigest("d".repeat(64))).not.toBe(requestId);
    expect(RemoteDelegation.cloudRequestIdFromDigest("not hex")).toBeNull();
    expect(RemoteDelegation.cloudRequestIdFromDigest("c".repeat(63))).toBeNull();
  }),
);

it.effect("a recorded cloud ref is reused only for the same commit and profile", () =>
  Effect.sync(() => {
    const commit = "a".repeat(40);
    const ref = RemoteDelegation.parseCloudComputeId(
      RemoteDelegation.cloudComputeId(42, commit, "tests", "b".repeat(32)),
    );
    expect(RemoteDelegation.cloudRefMatchesInputs(ref, commit, "tests")).toBe(true);
    // A stale retry under the same key with different work is refused.
    expect(RemoteDelegation.cloudRefMatchesInputs(ref, "d".repeat(40), "tests")).toBe(false);
    expect(RemoteDelegation.cloudRefMatchesInputs(ref, commit, "build")).toBe(false);
    expect(RemoteDelegation.cloudRefMatchesInputs(ref, "d".repeat(40), "build")).toBe(false);
    // Legacy refs recorded before commit/profile were stored cannot be
    // checked against the inputs, and a missing ref never matches.
    expect(RemoteDelegation.cloudRefMatchesInputs({ runId: 42 }, "d".repeat(40), "build")).toBe(
      true,
    );
    expect(RemoteDelegation.cloudRefMatchesInputs(null, commit, "tests")).toBe(false);
  }),
);

it.effect(
  "placement resolves a model per provider instance, never forcing the parent's elsewhere",
  () =>
    Effect.sync(() => {
      const parent = ProviderInstanceId.make("parent-instance");
      const other = ProviderInstanceId.make("other-instance");
      const wanted = (model: string | undefined) => ({
        model,
        inheritedInstanceId: parent,
        inheritedModel: "parent-model",
      });
      const provider = (
        providerInstanceId: ProviderInstanceId,
        models: ReadonlyArray<{ id: string; outOfQuotaUntil?: string; favorite?: boolean }>,
        omittedModels?: number,
      ) => ({
        providerInstanceId,
        models,
        ...(omittedModels === undefined ? {} : { omittedModels }),
      });
      const quota = "2027-01-01T00:00:00.000Z";

      // An explicit model is honored on any instance, quota permitting.
      expect(placementModelForProvider(provider(other, [{ id: "asked" }]), wanted("asked"))).toBe(
        "asked",
      );
      expect(
        placementModelForProvider(
          provider(other, [{ id: "asked", outOfQuotaUntil: quota }]),
          wanted("asked"),
        ),
      ).toBeUndefined();
      expect(placementModelForProvider(provider(other, [], 3), wanted("asked"))).toBeUndefined();
      expect(placementModelForProvider(provider(other, [], 0), wanted("asked"))).toBeUndefined();

      // Without an explicit model, the parent's model applies on its own
      // instance only — and is not silently swapped for a default there.
      expect(
        placementModelForProvider(provider(parent, [{ id: "parent-model" }]), wanted(undefined)),
      ).toBe("parent-model");
      expect(
        placementModelForProvider(
          provider(parent, [
            { id: "parent-model", outOfQuotaUntil: quota },
            { id: "shiny-default" },
          ]),
          wanted(undefined),
        ),
      ).toBeUndefined();

      // On a different instance the caller asked for, the provider's own
      // advertised default wins: a usable favorite, else its first usable
      // listed model — never a quota-blocked one, never an invented one.
      expect(
        placementModelForProvider(
          provider(other, [{ id: "first" }, { id: "fav", favorite: true }]),
          wanted(undefined),
        ),
      ).toBe("fav");
      expect(
        placementModelForProvider(
          provider(other, [{ id: "fav", favorite: true, outOfQuotaUntil: quota }, { id: "first" }]),
          wanted(undefined),
        ),
      ).toBe("first");
      expect(
        placementModelForProvider(
          provider(other, [{ id: "blocked", outOfQuotaUntil: quota }]),
          wanted(undefined),
        ),
      ).toBeUndefined();
      expect(placementModelForProvider(provider(other, [], 5), wanted(undefined))).toBeUndefined();
    }),
);

it.effect(
  "the fork bundle stays readable through upload and its temp dir goes away on every exit",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tip = "a".repeat(40);
        const packWritingBundle = (seenDir: Ref.Ref<string>) => (tmpDir: string) =>
          Effect.gen(function* () {
            yield* Ref.set(seenDir, tmpDir);
            const bundlePath = `${tmpDir}/fork.bundle`;
            yield* fs.writeFileString(bundlePath, "bundle-bytes");
            return {
              bundlePath,
              bundleBytes: 12,
              branch: "main",
              tip,
              baseRemoteUrl: null,
            };
          }).pipe(
            Effect.mapError(
              (error) =>
                new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: `pack failed: ${error.message}`,
                }),
            ),
          );

        // Success: the bundle is readable while the upload runs, and the
        // temp directory is gone once the upload settles.
        const successDir = yield* Ref.make("");
        const duringUpload = yield* Ref.make("");
        const uploaded = yield* RemoteDelegation.packAndUploadComputeFork({
          fs,
          pack: packWritingBundle(successDir),
          upload: (packed) =>
            Effect.gen(function* () {
              yield* Ref.set(duringUpload, yield* fs.readFileString(packed.bundlePath));
              return "attachment-1";
            }).pipe(
              Effect.mapError(
                (error) =>
                  new OrchestratorMcpFailure({
                    code: "orchestration_error",
                    message: `upload failed: ${error.message}`,
                  }),
              ),
            ),
        });
        expect(uploaded?.attachmentId).toBe("attachment-1");
        expect(uploaded?.tip).toBe(tip);
        expect(yield* Ref.get(duringUpload)).toBe("bundle-bytes");
        expect(yield* fs.exists(yield* Ref.get(successDir))).toBe(false);

        // Fallback: not a repository — no upload is attempted, and the temp
        // directory is still removed.
        const fallbackDir = yield* Ref.make("");
        const fallbackUploaded = yield* Ref.make(false);
        const fallback = yield* RemoteDelegation.packAndUploadComputeFork({
          fs,
          pack: (tmpDir) =>
            Effect.gen(function* () {
              yield* Ref.set(fallbackDir, tmpDir);
              return null;
            }),
          upload: () =>
            Effect.gen(function* () {
              yield* Ref.set(fallbackUploaded, true);
              return "attachment-never";
            }),
        });
        expect(fallback).toBeUndefined();
        expect(yield* Ref.get(fallbackUploaded)).toBe(false);
        expect(yield* fs.exists(yield* Ref.get(fallbackDir))).toBe(false);

        // Failure: an upload refusal propagates, and the temp directory is
        // still removed.
        const failureDir = yield* Ref.make("");
        const failure = yield* Effect.flip(
          RemoteDelegation.packAndUploadComputeFork({
            fs,
            pack: packWritingBundle(failureDir),
            upload: () =>
              Effect.fail(
                new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: "refused",
                }),
              ),
          }),
        );
        expect(failure.message).toBe("refused");
        expect(yield* fs.exists(yield* Ref.get(failureDir))).toBe(false);

        // Interruption: stopping mid-upload still releases the temp dir.
        const interruptedDir = yield* Ref.make("");
        const uploadStarted = yield* Deferred.make<void>();
        const fiber = yield* Effect.forkChild(
          RemoteDelegation.packAndUploadComputeFork({
            fs,
            pack: packWritingBundle(interruptedDir),
            upload: () =>
              Effect.gen(function* () {
                yield* Deferred.succeed(uploadStarted, undefined);
                return yield* Effect.never;
              }),
          }),
        );
        yield* Deferred.await(uploadStarted);
        yield* Fiber.interrupt(fiber);
        expect(yield* fs.exists(yield* Ref.get(interruptedDir))).toBe(false);
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
);

it.effect(
  "resolves the current volume before packing and refuses a different disk at the stored path",
  () =>
    Effect.gen(function* () {
      const storedPath = "/Volumes/External/project";
      const path = "/Volumes/External 2/project";
      expect(
        yield* RemoteDelegation.delegationCwd(storedPath, () => ({
          status: "relocated",
          storedPath,
          path,
        })),
      ).toBe(path);
      const blocked = yield* RemoteDelegation.delegationCwd(storedPath, () => ({
        status: "blocked",
        path: storedPath,
        reason: "wrong-volume",
      })).pipe(Effect.flip);
      expect(blocked.code).toBe("invalid_request");
    }),
);

it.effect(
  "a cloud task whose cancel fails stays unconfirmed and retries after restart until acknowledged",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const cancelAttempts = yield* Ref.make(0);
        const cloudMock = (succeedAfter: number): CloudBuildService.CloudBuildService["Service"] =>
          ({
            cancel: () =>
              Effect.gen(function* () {
                const attempt = yield* Ref.updateAndGet(cancelAttempts, (n) => n + 1);
                if (attempt <= succeedAfter) {
                  return yield* new CloudBuildService.CloudBuildError({
                    message: "network offline",
                  });
                }
              }),
          }) as unknown as CloudBuildService.CloudBuildService["Service"];

        const cloudCompute = RemoteDelegation.cloudComputeId(
          4242,
          "a".repeat(40),
          "tests",
          "b".repeat(32),
        );

        // Before restart: cloud cancel fails during task_cancel; stop must stay unconfirmed.
        const cloudTaskId = yield* Effect.scoped(
          Effect.gen(function* () {
            const before = yield* makeLaptop(
              database,
              offers,
              undefined,
              Effect.void,
              cloudMock(10),
            );
            yield* seedParent(before);
            const parent = yield* before.threads.getThreadRecords(parentThreadId, []);
            const recorded = yield* before.threads.dispatch({
              type: "delegated_task.remote.request",
              commandId: CommandId.make("command:seed-cloud-task"),
              parentThreadId,
              parentRunId,
              parentNodeId: parentRootNode,
              task: "Run cloud tests",
              driver: ProviderDriverKind.make("remote"),
              modelSelection: parent.thread.modelSelection,
              remoteChild: {
                environmentId: EnvironmentId.make("environment-cloud"),
                threadId: parentThreadId,
                label: "GitHub Actions",
                title: "Cloud tests",
                computeId: cloudCompute,
              },
              completionWake: "always",
            });
            const taskEvent = recorded.storedEvents.find(
              (stored) => stored.event.type === "subagent.updated",
            );
            const taskId =
              taskEvent?.event.type === "subagent.updated"
                ? taskEvent.event.payload.id
                : NodeId.make("missing");

            const cancel = yield* before.call("task_cancel", { taskId });
            expect(cancel.structuredContent).toEqual({
              taskId,
              status: "cancel_requested",
            });
            const afterCancel = yield* taskResult(before, taskId);
            expect(afterCancel?.status).toBe("cancelled");
            expect(afterCancel?.result).toContain("could not be sent");
            expect(afterCancel?.remoteChild?.stoppedThere).not.toBe(true);
            const open = yield* before.projections.getOpenRemoteDelegatedTasks;
            expect(open.some((entry) => entry.taskId === taskId)).toBe(true);
            return taskId;
          }),
        );

        // After restart: cloud comes back online; recovery retries cancel and confirms stoppedThere.
        const attemptsBeforeRestart = yield* Ref.get(cancelAttempts);
        const after = yield* makeLaptop(
          database,
          offers,
          undefined,
          Effect.void,
          cloudMock(attemptsBeforeRestart),
        );
        yield* after.remote.start();
        yield* stoppedThere(after, cloudTaskId, null);
        expect(yield* Ref.get(cancelAttempts)).toBeGreaterThan(attemptsBeforeRestart);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "a compute result on a box that cannot reach the laptop is pulled over the laptop's link and lands",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-remote-compute-" });
        const origin = path.join(root, "origin.git");
        const seed = path.join(root, "seed");
        const hostRepo = path.join(root, "host");
        const boxRepo = path.join(root, "box");
        const outDir = path.join(root, "out");
        yield* fileSystem.makeDirectory(seed);
        yield* fileSystem.makeDirectory(outDir);
        const hostEnv = yield* makeComputeEnv("t3-laptop-compute-", laptop.environmentId, "Laptop");
        const workerEnv = yield* makeComputeEnv("t3-box-compute-", box.environmentId, "Box");
        yield* computeGit(hostEnv, root, [
          "init",
          "--quiet",
          "--bare",
          "--initial-branch=main",
          origin,
        ]);
        yield* computeGit(hostEnv, seed, ["init", "--quiet", "--initial-branch=main"]);
        yield* fileSystem.writeFileString(path.join(seed, "app.ts"), "export const v = 1;\n");
        yield* computeGit(hostEnv, seed, ["add", "."]);
        yield* computeGit(hostEnv, seed, ["commit", "--quiet", "-m", "base"]);
        yield* computeGit(hostEnv, seed, ["remote", "add", "origin", origin]);
        yield* computeGit(hostEnv, seed, ["push", "--quiet", "origin", "main"]);
        yield* computeGit(hostEnv, root, ["clone", "--quiet", origin, hostRepo]);
        yield* computeGit(hostEnv, root, ["clone", "--quiet", origin, boxRepo]);
        yield* fileSystem.writeFileString(path.join(hostRepo, "app.ts"), "export const v = 2;\n");
        yield* computeGit(hostEnv, hostRepo, ["commit", "--quiet", "-am", "host base v2"]);
        const basePacked = yield* hostEnv.handoffGit.pack({
          cwd: hostRepo,
          handoffId: "compute-base",
          outDir,
        });
        const computeId = "computed-1";
        const resultBranch = "remote/box/computed-1";
        const taskThreadId = ThreadId.make("thread:box-compute-task");
        const worktreePath = path.join(root, "box-compute-worktree");
        yield* workerEnv.handoffGit.applyCommit({
          repoRoot: boxRepo,
          worktreePath,
          branch: `compute/${computeId}`,
          bundlePath: basePacked.bundlePath,
          tip: basePacked.tip,
        });
        yield* fileSystem.writeFileString(
          path.join(worktreePath, ".tess-compute-worktree"),
          `${computeId}\n`,
        );
        yield* fileSystem.writeFileString(
          path.join(worktreePath, "app.ts"),
          "export const v = 3;\n",
        );
        yield* computeGit(workerEnv, worktreePath, ["commit", "--quiet", "-am", "worker v3"]);
        const record: ComputeService.ComputeForkRecord = {
          computeId,
          threadId: taskThreadId,
          projectId: boxProject,
          repoRoot: boxRepo,
          worktreePath,
          branch: `compute/${computeId}`,
          baseCommit: basePacked.tip,
          baseBranch: "main",
          hostEnvironmentId: laptop.environmentId,
          hostThreadId: parentThreadId,
          resultBranch,
          createdAt: "2026-01-01T00:00:00.000Z",
        };
        yield* workerEnv.compute.registerFork(record);
        const prepared = yield* workerEnv.compute.prepareResult(
          record,
          "completed",
          "worker summary",
        );
        yield* hostEnv.compute.registerDelegation({
          computeId,
          environmentId: box.environmentId,
          resultBranch,
        });
        const thread = yield* makeBoxThread;
        // The branch landed, but the worker turns down the first receipt.
        // Follow through to a fresh pull even if Git already has this snapshot.
        const receiptAttempts = yield* Ref.make(0);
        const b = yield* serveBox(thread, "always", [boxClaude], {
          ...workerEnv.compute,
          ackOutboxEntry: (input) =>
            Effect.gen(function* () {
              const attempt = yield* Ref.updateAndGet(receiptAttempts, (n) => n + 1);
              if (attempt === 1)
                return yield* Effect.fail(
                  `Compute result ${input.resultId} changed after it was pulled; pull it again before acknowledging.`,
                );
              return yield* workerEnv.compute.ackOutboxEntry(input);
            }),
        });
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers, undefined, Effect.void, undefined, {
          compute: hostEnv.compute,
          handoffGit: hostEnv.handoffGit,
          projectWorkspaceRoot: hostRepo,
          repositoryKey: "github.com/acme/app",
        }).pipe(Effect.provideService(RemoteDelegation.FollowRetrySchedule, Schedule.forever));
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        yield* Ref.set(thread.launched, taskThreadId);
        yield* Ref.set(thread.reply, "Worker done.");
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        const taskId = yield* seedRemoteComputeTask(a, {
          threadId: taskThreadId,
          commandId: "command:seed-compute-task",
          computeId,
          resultBranch,
        });
        yield* a.remote.start();
        const task = yield* taskResult(a, taskId);
        expect(task?.status).toBe("completed");
        expect(task?.result).toContain(`Landed on this machine as ${resultBranch} (from Box).`);
        expect(
          yield* computeGit(hostEnv, hostRepo, ["rev-parse", `refs/heads/${resultBranch}`]),
        ).toBe(prepared.snapshot);
        expect(yield* computeGit(hostEnv, hostRepo, ["show", `${resultBranch}:app.ts`])).toBe(
          "export const v = 3;",
        );
        expect(yield* Ref.get(receiptAttempts)).toBe(2);
        expect(yield* workerEnv.compute.listOutbox()).toEqual([]);
        expect(yield* fileSystem.exists(worktreePath)).toBe(false);
        expect(Option.isNone(yield* workerEnv.compute.forkById(computeId))).toBe(true);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "a compute result keyed by the fork lands when the project record's stale identity names only the upstream",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-remote-compute-fork-",
        });
        const origin = path.join(root, "origin.git");
        const seed = path.join(root, "seed");
        const hostRepo = path.join(root, "host");
        const boxRepo = path.join(root, "box");
        const outDir = path.join(root, "out");
        yield* fileSystem.makeDirectory(seed);
        yield* fileSystem.makeDirectory(outDir);
        const hostEnv = yield* makeComputeEnv(
          "t3-laptop-compute-fork-",
          laptop.environmentId,
          "Laptop",
        );
        const workerEnv = yield* makeComputeEnv("t3-box-compute-fork-", box.environmentId, "Box");
        yield* computeGit(hostEnv, root, [
          "init",
          "--quiet",
          "--bare",
          "--initial-branch=main",
          origin,
        ]);
        yield* computeGit(hostEnv, seed, ["init", "--quiet", "--initial-branch=main"]);
        yield* fileSystem.writeFileString(path.join(seed, "app.ts"), "export const v = 1;\n");
        yield* computeGit(hostEnv, seed, ["add", "."]);
        yield* computeGit(hostEnv, seed, ["commit", "--quiet", "-m", "base"]);
        yield* computeGit(hostEnv, seed, ["remote", "add", "origin", origin]);
        yield* computeGit(hostEnv, seed, ["push", "--quiet", "origin", "main"]);
        yield* computeGit(hostEnv, root, ["clone", "--quiet", origin, hostRepo]);
        yield* computeGit(hostEnv, root, ["clone", "--quiet", origin, boxRepo]);
        const basePacked = yield* hostEnv.handoffGit.pack({
          cwd: hostRepo,
          handoffId: "compute-base-fork",
          outDir,
        });
        const computeId = "computed-fork";
        const resultBranch = "remote/box/computed-fork";
        const taskThreadId = ThreadId.make("thread:box-compute-fork-task");
        const worktreePath = path.join(root, "box-compute-fork-worktree");
        yield* workerEnv.handoffGit.applyCommit({
          repoRoot: boxRepo,
          worktreePath,
          branch: `compute/${computeId}`,
          bundlePath: basePacked.bundlePath,
          tip: basePacked.tip,
        });
        yield* fileSystem.writeFileString(
          path.join(worktreePath, ".tess-compute-worktree"),
          `${computeId}\n`,
        );
        yield* fileSystem.writeFileString(
          path.join(worktreePath, "app.ts"),
          "export const v = 3;\n",
        );
        yield* computeGit(workerEnv, worktreePath, ["commit", "--quiet", "-am", "worker v3"]);
        const record: ComputeService.ComputeForkRecord = {
          computeId,
          threadId: taskThreadId,
          projectId: boxProject,
          repoRoot: boxRepo,
          worktreePath,
          branch: `compute/${computeId}`,
          baseCommit: basePacked.tip,
          baseBranch: "main",
          hostEnvironmentId: laptop.environmentId,
          hostThreadId: parentThreadId,
          resultBranch,
          createdAt: "2026-01-01T00:00:00.000Z",
        };
        yield* workerEnv.compute.registerFork(record);
        const prepared = yield* workerEnv.compute.prepareResult(
          record,
          "completed",
          "worker summary",
        );
        yield* hostEnv.compute.registerDelegation({
          computeId,
          environmentId: box.environmentId,
          resultBranch,
        });
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread, "always", [boxClaude], workerEnv.compute);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers, undefined, Effect.void, undefined, {
          compute: hostEnv.compute,
          handoffGit: hostEnv.handoffGit,
          projectWorkspaceRoot: hostRepo,
          repositoryKey: "github.com/acme/app",
          // The project record's cached identity predates the fork's origin
          // remote: it names only the upstream, never the fork the worker keys by.
          storedRepositoryIdentity: {
            canonicalKey: "github.com/upstream/app",
            locator: {
              source: "git-remote",
              remoteName: "upstream",
              remoteUrl: "https://github.com/upstream/app.git",
            },
          },
        });
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        yield* Ref.set(thread.launched, taskThreadId);
        yield* Ref.set(thread.reply, "Worker done.");
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        const taskId = yield* seedRemoteComputeTask(a, {
          threadId: taskThreadId,
          commandId: "command:seed-compute-task-fork",
          computeId,
          resultBranch,
        });
        yield* a.remote.start();
        const task = yield* taskResult(a, taskId);
        expect(task?.status).toBe("completed");
        expect(task?.result).toContain(`Landed on this machine as ${resultBranch} (from Box).`);
        expect(task?.remoteChild?.resultNotDelivered).toBeUndefined();
        expect(
          yield* computeGit(hostEnv, hostRepo, ["rev-parse", `refs/heads/${resultBranch}`]),
        ).toBe(prepared.snapshot);
        expect(yield* workerEnv.compute.listOutbox()).toEqual([]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "a finished run whose compute result cannot be pulled stays completed, with the delivery failure recorded",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-remote-compute-fail-",
        });
        const hostRepo = path.join(root, "host");
        yield* fileSystem.makeDirectory(hostRepo);
        const hostEnv = yield* makeComputeEnv(
          "t3-laptop-compute-fail-",
          laptop.environmentId,
          "Laptop",
        );
        yield* computeGit(hostEnv, hostRepo, ["init", "--quiet", "--initial-branch=main"]);
        yield* fileSystem.writeFileString(path.join(hostRepo, "app.ts"), "export const v = 1;\n");
        yield* computeGit(hostEnv, hostRepo, ["add", "."]);
        yield* computeGit(hostEnv, hostRepo, ["commit", "--quiet", "-m", "base"]);
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers, undefined, Effect.void, undefined, {
          compute: hostEnv.compute,
          handoffGit: hostEnv.handoffGit,
          projectWorkspaceRoot: hostRepo,
          repositoryKey: "github.com/acme/app",
        });
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const taskThreadId = ThreadId.make("thread:box-compute-unlanded");
        yield* Ref.set(thread.launched, taskThreadId);
        yield* Ref.set(thread.reply, "Worker done.");
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        const taskId = yield* seedRemoteComputeTask(a, {
          threadId: taskThreadId,
          commandId: "command:seed-compute-task-no-delegation",
          computeId: "missing-compute",
          resultBranch: "remote/box/missing-compute",
        });
        yield* a.remote.start();
        const task = yield* taskResult(a, taskId);
        expect(task?.status).toBe("completed");
        expect(task?.result).toContain("no delegation record for compute result missing-compute");
        expect(task?.remoteChild?.resultNotDelivered).toContain(
          "no delegation record for compute result missing-compute",
        );
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "an advice-only compute result with no changes is delivered, not failed, when no project here matches it",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-remote-compute-empty-",
        });
        const origin = path.join(root, "origin.git");
        const seed = path.join(root, "seed");
        const hostRepo = path.join(root, "host");
        const boxRepo = path.join(root, "box");
        const outDir = path.join(root, "out");
        yield* fileSystem.makeDirectory(seed);
        yield* fileSystem.makeDirectory(outDir);
        const hostEnv = yield* makeComputeEnv(
          "t3-laptop-compute-empty-",
          laptop.environmentId,
          "Laptop",
        );
        const workerEnv = yield* makeComputeEnv("t3-box-compute-empty-", box.environmentId, "Box");
        yield* computeGit(hostEnv, root, [
          "init",
          "--quiet",
          "--bare",
          "--initial-branch=main",
          origin,
        ]);
        yield* computeGit(hostEnv, seed, ["init", "--quiet", "--initial-branch=main"]);
        yield* fileSystem.writeFileString(path.join(seed, "app.ts"), "export const v = 1;\n");
        yield* computeGit(hostEnv, seed, ["add", "."]);
        yield* computeGit(hostEnv, seed, ["commit", "--quiet", "-m", "base"]);
        yield* computeGit(hostEnv, seed, ["remote", "add", "origin", origin]);
        yield* computeGit(hostEnv, seed, ["push", "--quiet", "origin", "main"]);
        yield* computeGit(hostEnv, root, ["clone", "--quiet", origin, hostRepo]);
        yield* computeGit(hostEnv, root, ["clone", "--quiet", origin, boxRepo]);
        const basePacked = yield* hostEnv.handoffGit.pack({
          cwd: hostRepo,
          handoffId: "compute-base-empty",
          outDir,
        });
        const computeId = "computed-empty";
        const resultBranch = "remote/box/computed-empty";
        const taskThreadId = ThreadId.make("thread:box-compute-empty-task");
        const worktreePath = path.join(root, "box-compute-empty-worktree");
        yield* workerEnv.handoffGit.applyCommit({
          repoRoot: boxRepo,
          worktreePath,
          branch: `compute/${computeId}`,
          bundlePath: basePacked.bundlePath,
          tip: basePacked.tip,
        });
        yield* fileSystem.writeFileString(
          path.join(worktreePath, ".tess-compute-worktree"),
          `${computeId}\n`,
        );
        const record: ComputeService.ComputeForkRecord = {
          computeId,
          threadId: taskThreadId,
          projectId: boxProject,
          repoRoot: boxRepo,
          worktreePath,
          branch: `compute/${computeId}`,
          baseCommit: basePacked.tip,
          baseBranch: "main",
          hostEnvironmentId: laptop.environmentId,
          hostThreadId: parentThreadId,
          resultBranch,
          createdAt: "2026-01-01T00:00:00.000Z",
        };
        yield* workerEnv.compute.registerFork(record);
        // The worker changed nothing: there is no code to bring back.
        yield* workerEnv.compute.prepareResult(record, "completed", "advice only");
        yield* hostEnv.compute.registerDelegation({
          computeId,
          environmentId: box.environmentId,
          resultBranch,
        });
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread, "always", [boxClaude], workerEnv.compute);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers, undefined, Effect.void, undefined, {
          compute: hostEnv.compute,
          handoffGit: hostEnv.handoffGit,
          projectWorkspaceRoot: hostRepo,
          // No project here has the worker's repository.
          repositoryKey: "github.com/acme/other",
        });
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        yield* Ref.set(thread.launched, taskThreadId);
        yield* Ref.set(thread.reply, "Advice given.");
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        const taskId = yield* seedRemoteComputeTask(a, {
          threadId: taskThreadId,
          commandId: "command:seed-compute-task-empty",
          computeId,
          resultBranch,
        });
        yield* a.remote.start();
        const task = yield* taskResult(a, taskId);
        expect(task?.status).toBe("completed");
        expect(task?.result).toContain("no changes to bring back");
        expect(task?.remoteChild?.resultNotDelivered).toBeUndefined();
        expect(yield* workerEnv.compute.listOutbox()).toEqual([]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("pull rescues a stale resolver only when refresh runs for the originating root", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-remote-compute-pull-refresh-",
      });
      const origin = path.join(root, "origin.git");
      const seed = path.join(root, "seed");
      const hostRepo = path.join(root, "host");
      const boxRepo = path.join(root, "box");
      const outDir = path.join(root, "out");
      yield* fileSystem.makeDirectory(seed);
      yield* fileSystem.makeDirectory(outDir);
      const hostEnv = yield* makeComputeEnv(
        "t3-laptop-compute-pull-refresh-",
        laptop.environmentId,
        "Laptop",
      );
      const workerEnv = yield* makeComputeEnv(
        "t3-box-compute-pull-refresh-",
        box.environmentId,
        "Box",
      );
      yield* computeGit(hostEnv, root, [
        "init",
        "--quiet",
        "--bare",
        "--initial-branch=main",
        origin,
      ]);
      yield* computeGit(hostEnv, seed, ["init", "--quiet", "--initial-branch=main"]);
      yield* fileSystem.writeFileString(path.join(seed, "app.ts"), "export const v = 1;\n");
      yield* computeGit(hostEnv, seed, ["add", "."]);
      yield* computeGit(hostEnv, seed, ["commit", "--quiet", "-m", "base"]);
      yield* computeGit(hostEnv, seed, ["remote", "add", "origin", origin]);
      yield* computeGit(hostEnv, seed, ["push", "--quiet", "origin", "main"]);
      yield* computeGit(hostEnv, root, ["clone", "--quiet", origin, hostRepo]);
      yield* computeGit(hostEnv, root, ["clone", "--quiet", origin, boxRepo]);
      const basePacked = yield* hostEnv.handoffGit.pack({
        cwd: hostRepo,
        handoffId: "compute-base-pull-refresh",
        outDir,
      });
      const computeId = "computed-pull-refresh";
      const resultBranch = "remote/box/computed-pull-refresh";
      const taskThreadId = ThreadId.make("thread:box-compute-pull-refresh-task");
      const worktreePath = path.join(root, "box-compute-pull-refresh-worktree");
      yield* workerEnv.handoffGit.applyCommit({
        repoRoot: boxRepo,
        worktreePath,
        branch: `compute/${computeId}`,
        bundlePath: basePacked.bundlePath,
        tip: basePacked.tip,
      });
      yield* fileSystem.writeFileString(
        path.join(worktreePath, ".tess-compute-worktree"),
        `${computeId}\n`,
      );
      yield* fileSystem.writeFileString(path.join(worktreePath, "app.ts"), "export const v = 4;\n");
      yield* computeGit(workerEnv, worktreePath, ["commit", "--quiet", "-am", "worker v4"]);
      const record: ComputeService.ComputeForkRecord = {
        computeId,
        threadId: taskThreadId,
        projectId: boxProject,
        repoRoot: boxRepo,
        worktreePath,
        branch: `compute/${computeId}`,
        baseCommit: basePacked.tip,
        baseBranch: "main",
        hostEnvironmentId: laptop.environmentId,
        hostThreadId: parentThreadId,
        resultBranch,
        createdAt: "2026-01-01T00:00:00.000Z",
      };
      yield* workerEnv.compute.registerFork(record);
      const prepared = yield* workerEnv.compute.prepareResult(
        record,
        "completed",
        "worker summary",
      );
      yield* hostEnv.compute.registerDelegation({
        computeId,
        environmentId: box.environmentId,
        resultBranch,
      });
      const staleIdentity: RepositoryIdentity = {
        canonicalKey: "github.com/upstream/app",
        locator: {
          source: "git-remote",
          remoteName: "upstream",
          remoteUrl: "https://github.com/upstream/app.git",
        },
      };
      const freshIdentity: RepositoryIdentity = {
        ...staleIdentity,
        origin: {
          canonicalKey: "github.com/acme/app",
          remoteUrl: "https://github.com/acme/app.git",
        },
      };
      const calls: Array<{ readonly cwd: string; readonly refresh: boolean }> = [];
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread, "always", [boxClaude], workerEnv.compute);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers, undefined, Effect.void, undefined, {
        compute: hostEnv.compute,
        handoffGit: hostEnv.handoffGit,
        projectWorkspaceRoot: hostRepo,
        repositoryKey: "github.com/acme/app",
        storedRepositoryIdentity: staleIdentity,
        resolveRepositoryIdentity: (cwd, opts) => {
          calls.push({ cwd, refresh: opts?.refresh === true });
          return Effect.succeed(opts?.refresh === true ? freshIdentity : staleIdentity);
        },
      });
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      yield* Ref.set(thread.launched, taskThreadId);
      yield* Ref.set(thread.reply, "Worker done.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      const taskId = yield* seedRemoteComputeTask(a, {
        threadId: taskThreadId,
        commandId: "command:seed-compute-task-pull-refresh",
        computeId,
        resultBranch,
      });
      yield* a.remote.start();
      const task = yield* taskResult(a, taskId);
      expect(task?.status).toBe("completed");
      expect(task?.result).toContain(`Landed on this machine as ${resultBranch} (from Box).`);
      expect(calls.some((call) => call.cwd === hostRepo && call.refresh)).toBe(true);
      expect(
        yield* computeGit(hostEnv, hostRepo, ["rev-parse", `refs/heads/${resultBranch}`]),
      ).toBe(prepared.snapshot);
      expect(yield* workerEnv.compute.listOutbox()).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("pull rejects a sibling fork without acknowledging the worker outbox", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-remote-compute-sibling-",
      });
      const origin = path.join(root, "origin.git");
      const seed = path.join(root, "seed");
      const hostRepo = path.join(root, "host");
      const boxRepo = path.join(root, "box");
      const outDir = path.join(root, "out");
      yield* fileSystem.makeDirectory(seed);
      yield* fileSystem.makeDirectory(outDir);
      const hostEnv = yield* makeComputeEnv(
        "t3-laptop-compute-sibling-",
        laptop.environmentId,
        "Laptop",
      );
      const workerEnv = yield* makeComputeEnv("t3-box-compute-sibling-", box.environmentId, "Box");
      yield* computeGit(hostEnv, root, [
        "init",
        "--quiet",
        "--bare",
        "--initial-branch=main",
        origin,
      ]);
      yield* computeGit(hostEnv, seed, ["init", "--quiet", "--initial-branch=main"]);
      yield* fileSystem.writeFileString(path.join(seed, "app.ts"), "export const v = 1;\n");
      yield* computeGit(hostEnv, seed, ["add", "."]);
      yield* computeGit(hostEnv, seed, ["commit", "--quiet", "-m", "base"]);
      yield* computeGit(hostEnv, seed, ["remote", "add", "origin", origin]);
      yield* computeGit(hostEnv, seed, ["push", "--quiet", "origin", "main"]);
      yield* computeGit(hostEnv, root, ["clone", "--quiet", origin, hostRepo]);
      yield* computeGit(hostEnv, root, ["clone", "--quiet", origin, boxRepo]);
      const basePacked = yield* hostEnv.handoffGit.pack({
        cwd: hostRepo,
        handoffId: "compute-base-sibling",
        outDir,
      });
      const computeId = "computed-sibling";
      const resultBranch = "remote/box/computed-sibling";
      const taskThreadId = ThreadId.make("thread:box-compute-sibling-task");
      const worktreePath = path.join(root, "box-compute-sibling-worktree");
      yield* workerEnv.handoffGit.applyCommit({
        repoRoot: boxRepo,
        worktreePath,
        branch: `compute/${computeId}`,
        bundlePath: basePacked.bundlePath,
        tip: basePacked.tip,
      });
      yield* fileSystem.writeFileString(
        path.join(worktreePath, ".tess-compute-worktree"),
        `${computeId}\n`,
      );
      yield* fileSystem.writeFileString(path.join(worktreePath, "app.ts"), "export const v = 9;\n");
      yield* computeGit(workerEnv, worktreePath, ["commit", "--quiet", "-am", "sibling v9"]);
      const record: ComputeService.ComputeForkRecord = {
        computeId,
        threadId: taskThreadId,
        projectId: boxProject,
        repoRoot: boxRepo,
        worktreePath,
        branch: `compute/${computeId}`,
        baseCommit: basePacked.tip,
        baseBranch: "main",
        hostEnvironmentId: laptop.environmentId,
        hostThreadId: parentThreadId,
        resultBranch,
        createdAt: "2026-01-01T00:00:00.000Z",
      };
      yield* workerEnv.compute.registerFork(record);
      yield* workerEnv.compute.prepareResult(record, "completed", "sibling summary");
      yield* hostEnv.compute.registerDelegation({
        computeId,
        environmentId: box.environmentId,
        resultBranch,
      });
      const stalePositive: RepositoryIdentity = {
        canonicalKey: "github.com/upstream/app",
        locator: {
          source: "git-remote",
          remoteName: "upstream",
          remoteUrl: "https://github.com/upstream/app.git",
        },
        origin: {
          canonicalKey: "github.com/acme/app",
          remoteUrl: "https://github.com/acme/app.git",
        },
      };
      const siblingCurrent: RepositoryIdentity = {
        ...stalePositive,
        origin: {
          canonicalKey: "github.com/sibling/app",
          remoteUrl: "https://github.com/sibling/app.git",
        },
      };
      const ackAttempts = yield* Ref.make(0);
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread, "always", [boxClaude], {
        ...workerEnv.compute,
        ackOutboxEntry: (input) =>
          Ref.update(ackAttempts, (n) => n + 1).pipe(
            Effect.andThen(workerEnv.compute.ackOutboxEntry(input)),
          ),
      });
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers, undefined, Effect.void, undefined, {
        compute: hostEnv.compute,
        handoffGit: hostEnv.handoffGit,
        projectWorkspaceRoot: hostRepo,
        repositoryKey: "github.com/acme/app",
        storedRepositoryIdentity: stalePositive,
        resolveRepositoryIdentity: (_cwd, opts) =>
          Effect.succeed(opts?.localOnly ? siblingCurrent : stalePositive),
      });
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      yield* Ref.set(thread.launched, taskThreadId);
      yield* Ref.set(thread.reply, "Worker done.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      const taskId = yield* seedRemoteComputeTask(a, {
        threadId: taskThreadId,
        commandId: "command:seed-compute-task-sibling",
        computeId,
        resultBranch,
      });
      yield* a.remote.start();
      const task = yield* taskResult(a, taskId);
      expect(task?.status).toBe("completed");
      expect(task?.remoteChild?.resultNotDelivered).toContain(
        "No project here has this repository (github.com/acme/app)",
      );
      expect(yield* Ref.get(ackAttempts)).toBe(0);
      expect((yield* workerEnv.compute.listOutbox()).map((entry) => entry.resultId)).toEqual([
        computeId,
      ]);
      expect(yield* computeGit(hostEnv, hostRepo, ["branch", "--list", resultBranch])).toBe("");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "an empty advice-only result is still delivered and acked away under a stale repository mismatch",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-remote-compute-empty-stale-",
        });
        const origin = path.join(root, "origin.git");
        const seed = path.join(root, "seed");
        const hostRepo = path.join(root, "host");
        const boxRepo = path.join(root, "box");
        const outDir = path.join(root, "out");
        yield* fileSystem.makeDirectory(seed);
        yield* fileSystem.makeDirectory(outDir);
        const hostEnv = yield* makeComputeEnv(
          "t3-laptop-compute-empty-stale-",
          laptop.environmentId,
          "Laptop",
        );
        const workerEnv = yield* makeComputeEnv(
          "t3-box-compute-empty-stale-",
          box.environmentId,
          "Box",
        );
        yield* computeGit(hostEnv, root, [
          "init",
          "--quiet",
          "--bare",
          "--initial-branch=main",
          origin,
        ]);
        yield* computeGit(hostEnv, seed, ["init", "--quiet", "--initial-branch=main"]);
        yield* fileSystem.writeFileString(path.join(seed, "app.ts"), "export const v = 1;\n");
        yield* computeGit(hostEnv, seed, ["add", "."]);
        yield* computeGit(hostEnv, seed, ["commit", "--quiet", "-m", "base"]);
        yield* computeGit(hostEnv, seed, ["remote", "add", "origin", origin]);
        yield* computeGit(hostEnv, seed, ["push", "--quiet", "origin", "main"]);
        yield* computeGit(hostEnv, root, ["clone", "--quiet", origin, hostRepo]);
        yield* computeGit(hostEnv, root, ["clone", "--quiet", origin, boxRepo]);
        const basePacked = yield* hostEnv.handoffGit.pack({
          cwd: hostRepo,
          handoffId: "compute-base-empty-stale",
          outDir,
        });
        const computeId = "computed-empty-stale";
        const resultBranch = "remote/box/computed-empty-stale";
        const taskThreadId = ThreadId.make("thread:box-compute-empty-stale-task");
        const worktreePath = path.join(root, "box-compute-empty-stale-worktree");
        yield* workerEnv.handoffGit.applyCommit({
          repoRoot: boxRepo,
          worktreePath,
          branch: `compute/${computeId}`,
          bundlePath: basePacked.bundlePath,
          tip: basePacked.tip,
        });
        yield* fileSystem.writeFileString(
          path.join(worktreePath, ".tess-compute-worktree"),
          `${computeId}\n`,
        );
        const record: ComputeService.ComputeForkRecord = {
          computeId,
          threadId: taskThreadId,
          projectId: boxProject,
          repoRoot: boxRepo,
          worktreePath,
          branch: `compute/${computeId}`,
          baseCommit: basePacked.tip,
          baseBranch: "main",
          hostEnvironmentId: laptop.environmentId,
          hostThreadId: parentThreadId,
          resultBranch,
          createdAt: "2026-01-01T00:00:00.000Z",
        };
        yield* workerEnv.compute.registerFork(record);
        yield* workerEnv.compute.prepareResult(record, "completed", "advice only");
        yield* hostEnv.compute.registerDelegation({
          computeId,
          environmentId: box.environmentId,
          resultBranch,
        });
        const staleIdentity: RepositoryIdentity = {
          canonicalKey: "github.com/upstream/app",
          locator: {
            source: "git-remote",
            remoteName: "upstream",
            remoteUrl: "https://github.com/upstream/app.git",
          },
        };
        const otherIdentity: RepositoryIdentity = {
          canonicalKey: "github.com/other/repo",
          locator: {
            source: "git-remote",
            remoteName: "origin",
            remoteUrl: "https://github.com/other/repo.git",
          },
        };
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread, "always", [boxClaude], workerEnv.compute);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers, undefined, Effect.void, undefined, {
          compute: hostEnv.compute,
          handoffGit: hostEnv.handoffGit,
          projectWorkspaceRoot: hostRepo,
          repositoryKey: "github.com/acme/app",
          storedRepositoryIdentity: staleIdentity,
          resolveRepositoryIdentity: () => Effect.succeed(otherIdentity),
        });
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        yield* Ref.set(thread.launched, taskThreadId);
        yield* Ref.set(thread.reply, "Advice given.");
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        const taskId = yield* seedRemoteComputeTask(a, {
          threadId: taskThreadId,
          commandId: "command:seed-compute-task-empty-stale",
          computeId,
          resultBranch,
        });
        yield* a.remote.start();
        const task = yield* taskResult(a, taskId);
        expect(task?.status).toBe("completed");
        expect(task?.result).toContain("no changes to bring back");
        expect(task?.remoteChild?.resultNotDelivered).toBeUndefined();
        expect(yield* workerEnv.compute.listOutbox()).toEqual([]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "an empty result whose acknowledgement is rejected as changed is re-pulled, not reported delivered",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-remote-compute-empty-ack-",
        });
        const origin = path.join(root, "origin.git");
        const seed = path.join(root, "seed");
        const hostRepo = path.join(root, "host");
        const boxRepo = path.join(root, "box");
        const outDir = path.join(root, "out");
        yield* fileSystem.makeDirectory(seed);
        yield* fileSystem.makeDirectory(outDir);
        const hostEnv = yield* makeComputeEnv(
          "t3-laptop-compute-empty-ack-",
          laptop.environmentId,
          "Laptop",
        );
        const workerEnv = yield* makeComputeEnv(
          "t3-box-compute-empty-ack-",
          box.environmentId,
          "Box",
        );
        yield* computeGit(hostEnv, root, [
          "init",
          "--quiet",
          "--bare",
          "--initial-branch=main",
          origin,
        ]);
        yield* computeGit(hostEnv, seed, ["init", "--quiet", "--initial-branch=main"]);
        yield* fileSystem.writeFileString(path.join(seed, "app.ts"), "export const v = 1;\n");
        yield* computeGit(hostEnv, seed, ["add", "."]);
        yield* computeGit(hostEnv, seed, ["commit", "--quiet", "-m", "base"]);
        yield* computeGit(hostEnv, seed, ["remote", "add", "origin", origin]);
        yield* computeGit(hostEnv, seed, ["push", "--quiet", "origin", "main"]);
        yield* computeGit(hostEnv, root, ["clone", "--quiet", origin, hostRepo]);
        yield* computeGit(hostEnv, root, ["clone", "--quiet", origin, boxRepo]);
        const basePacked = yield* hostEnv.handoffGit.pack({
          cwd: hostRepo,
          handoffId: "compute-base-empty-ack",
          outDir,
        });
        const computeId = "computed-empty-ack";
        const resultBranch = "remote/box/computed-empty-ack";
        const taskThreadId = ThreadId.make("thread:box-compute-empty-ack-task");
        const worktreePath = path.join(root, "box-compute-empty-ack-worktree");
        yield* workerEnv.handoffGit.applyCommit({
          repoRoot: boxRepo,
          worktreePath,
          branch: `compute/${computeId}`,
          bundlePath: basePacked.bundlePath,
          tip: basePacked.tip,
        });
        yield* fileSystem.writeFileString(
          path.join(worktreePath, ".tess-compute-worktree"),
          `${computeId}\n`,
        );
        const record: ComputeService.ComputeForkRecord = {
          computeId,
          threadId: taskThreadId,
          projectId: boxProject,
          repoRoot: boxRepo,
          worktreePath,
          branch: `compute/${computeId}`,
          baseCommit: basePacked.tip,
          baseBranch: "main",
          hostEnvironmentId: laptop.environmentId,
          hostThreadId: parentThreadId,
          resultBranch,
          createdAt: "2026-01-01T00:00:00.000Z",
        };
        yield* workerEnv.compute.registerFork(record);
        yield* workerEnv.compute.prepareResult(record, "completed", "advice only");
        yield* hostEnv.compute.registerDelegation({
          computeId,
          environmentId: box.environmentId,
          resultBranch,
        });
        const thread = yield* makeBoxThread;
        // The first acknowledgement is rejected as if a newer revision had
        // replaced the pulled one; the follower must pull again, not deliver.
        const ackAttempts = yield* Ref.make(0);
        const b = yield* serveBox(thread, "always", [boxClaude], {
          ...workerEnv.compute,
          ackOutboxEntry: (input) =>
            Effect.gen(function* () {
              const attempt = yield* Ref.updateAndGet(ackAttempts, (n) => n + 1);
              if (attempt === 1)
                return yield* Effect.fail(ComputeService.changedResultMessage(input.resultId));
              return yield* workerEnv.compute.ackOutboxEntry(input);
            }),
        });
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers, undefined, Effect.void, undefined, {
          compute: hostEnv.compute,
          handoffGit: hostEnv.handoffGit,
          projectWorkspaceRoot: hostRepo,
          repositoryKey: "github.com/acme/other",
        }).pipe(Effect.provideService(RemoteDelegation.FollowRetrySchedule, Schedule.forever));
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        yield* Ref.set(thread.launched, taskThreadId);
        yield* Ref.set(thread.reply, "Advice given.");
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        const taskId = yield* seedRemoteComputeTask(a, {
          threadId: taskThreadId,
          commandId: "command:seed-compute-task-empty-ack",
          computeId,
          resultBranch,
        });
        yield* a.remote.start();
        const task = yield* taskResult(a, taskId);
        expect(task?.status).toBe("completed");
        expect(task?.result).toContain("no changes to bring back");
        expect(task?.remoteChild?.resultNotDelivered).toBeUndefined();
        expect(yield* Ref.get(ackAttempts)).toBe(2);
        expect(yield* workerEnv.compute.listOutbox()).toEqual([]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

// A user start from the app on an idle parent: the parent's latest run is settled history
// (its provider may not be the composer's current one), and may carry a past Stop.
const userSwitchedInstanceId = ProviderInstanceId.make("claude");
const userScopeSwitched: McpInvocationContext.McpThreadInvocationScope = {
  ...parentScope,
  userInitiated: true,
  thread: { ...parentScope.thread, providerInstanceId: userSwitchedInstanceId },
};
const delegateUserToBox = (
  laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>,
  scope: McpInvocationContext.McpThreadInvocationScope,
  clientRequestId: string,
) =>
  laptopEnv.remote.delegate(scope, {
    task: "Run the full suite on the box.",
    mode: "async",
    clientRequestId,
    target: { environmentId: box.environmentId, providerInstanceId: instanceId, model: "gpt-5.4" },
  });

/** Writes the parent run's later events as the sink saw them: a stop item, then its end. */
const setLaunchParentState = (
  laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>,
  input: { readonly status: "completed" | "interrupted"; readonly stopped?: boolean },
) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const providerThreadId = ProviderThreadId.make("provider-thread:laptop-parent");
    yield* laptopEnv.sink
      .write({
        commandId: CommandId.make(`command:settle-parent:${input.status}`),
        events: [
          ...(input.stopped === true
            ? [
                {
                  id: EventId.make("event:settle-parent-stop"),
                  type: "turn-item.updated" as const,
                  threadId: parentThreadId,
                  runId: parentRunId,
                  nodeId: parentRootNode,
                  providerInstanceId: instanceId,
                  occurredAt: now,
                  payload: {
                    id: TurnItemId.make("turn-item:laptop-parent-stop"),
                    threadId: parentThreadId,
                    runId: parentRunId,
                    nodeId: parentRootNode,
                    providerThreadId,
                    providerTurnId: null,
                    nativeItemRef: null,
                    parentItemId: null,
                    ordinal: 99,
                    status: "completed" as const,
                    title: "Interrupt requested",
                    startedAt: now,
                    completedAt: now,
                    updatedAt: now,
                    type: "run_interrupt_request" as const,
                    message: "Stopped by the user.",
                  },
                },
              ]
            : []),
          {
            id: EventId.make(`event:settle-parent-run:${input.status}`),
            type: "run.updated" as const,
            threadId: parentThreadId,
            runId: parentRunId,
            nodeId: parentRootNode,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: {
              id: parentRunId,
              threadId: parentThreadId,
              ordinal: 1,
              providerInstanceId: instanceId,
              modelSelection,
              providerThreadId,
              userMessageId: MessageId.make("message:seed-user:laptop-parent"),
              rootNodeId: parentRootNode,
              activeAttemptId: null,
              status: input.status,
              requestedAt: now,
              startedAt: now,
              completedAt: now,
              checkpointId: null,
              contextHandoffId: null,
            },
          },
        ],
      })
      .pipe(Effect.orDie);
  });

/** The composer was switched to another provider since the parent's last turn. */
const switchParentComposer = (laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const { thread } = yield* laptopEnv.orchestrator.getThreadProjection(parentThreadId);
    yield* laptopEnv.sink.write({
      commandId: CommandId.make("command:switch-parent-composer"),
      events: [
        {
          id: EventId.make("event:switch-parent-composer"),
          type: "thread.model-selection-updated" as const,
          threadId: parentThreadId,
          providerInstanceId: userSwitchedInstanceId,
          occurredAt: now,
          payload: {
            ...thread,
            providerInstanceId: userSwitchedInstanceId,
            modelSelection: { instanceId: userSwitchedInstanceId, model: "claude-opus" },
          },
        },
      ],
    });
  });

it.effect("a user-started linked task attaches to an idle parent after a provider switch", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      yield* setLaunchParentState(a, { status: "completed" });
      yield* switchParentComposer(a);

      // An agent scope on the switched provider still needs a live run of its own.
      const agentError = yield* delegateUserToBox(
        a,
        {
          ...parentScope,
          thread: { ...parentScope.thread, providerInstanceId: userSwitchedInstanceId },
        },
        "user-suite-on-box",
      ).pipe(Effect.flip);
      expect(agentError.code).toBe("parent_not_active");

      const delegated = yield* delegateUserToBox(a, userScopeSwitched, "user-suite-on-box");
      const recorded = (yield* a.projections.getThreadRecords(parentThreadId, ["subagents"], {
        subagentIds: [delegated.taskId],
      })).subagents[0];
      expect(recorded).toMatchObject({
        createdBy: "user",
        completionWake: "always",
        status: "running",
      });
      expect(recorded?.remoteChild?.environmentId).toBe(box.environmentId);

      // A retry with the same key records nothing new.
      const retried = yield* delegateUserToBox(a, userScopeSwitched, "user-suite-on-box");
      expect(retried.taskId).toBe(delegated.taskId);
      expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toHaveLength(1);

      yield* Ref.set(thread.reply, "All 412 tests pass on the box.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
        status: "completed",
        result: "All 412 tests pass on the box.",
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a user-started linked task attaches after the parent's last turn was stopped", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      // The last turn was stopped by the user: its interrupt request is history, not a
      // stop still in flight, so the user's next start must not be refused for it.
      yield* setLaunchParentState(a, { status: "interrupted", stopped: true });
      yield* switchParentComposer(a);

      const delegated = yield* delegateUserToBox(a, userScopeSwitched, "user-suite-after-stop");
      const recorded = (yield* a.projections.getThreadRecords(parentThreadId, ["subagents"], {
        subagentIds: [delegated.taskId],
      })).subagents[0];
      expect(recorded).toMatchObject({ createdBy: "user", status: "running" });
      expect(yield* Ref.get(thread.interrupted)).toBe(0);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a stop landing while a linked launch is in flight stops the untracked child", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      // The parent is stopped after the box launched the child but before the laptop
      // records the task: recording must refuse, and the child must be stopped there.
      yield* Ref.set(
        thread.afterLaunch,
        setLaunchParentState(a, { status: "running" as never, stopped: true }),
      );
      const error = yield* delegateUserToBox(a, parentScope, "suite-stopped-inflight").pipe(
        Effect.flip,
      );
      expect(error.code).toBe("orchestration_error");
      expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toEqual([]);
      expect(yield* Ref.get(thread.interrupted)).toBe(1);
      // The stop itself is untouched: the parent run was not settled by the compensation.
      const parentRun = (yield* a.orchestrator.getThreadProjection(parentThreadId)).runs.find(
        (run) => run.id === parentRunId,
      );
      expect(parentRun?.status).toBe("running");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "the parent turn ending while a linked launch is in flight stops the untracked child",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        // The old turn settles before the laptop records the task.
        yield* Ref.set(thread.afterLaunch, setLaunchParentState(a, { status: "completed" }));
        const error = yield* delegateUserToBox(a, parentScope, "suite-new-turn-inflight").pipe(
          Effect.flip,
        );
        expect(error.code).toBe("orchestration_error");
        expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toEqual([]);
        expect(yield* Ref.get(thread.interrupted)).toBe(1);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
