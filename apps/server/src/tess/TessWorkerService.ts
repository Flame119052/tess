// oxlint-disable effecttsgo/effect-fn-opportunity, effecttsgo/global-date, effecttsgo/global-error-in-effect-failure, effecttsgo/run-effect-inside-effect -- Worker callbacks run outside Effect and share wall-clock deadlines and errors with the coordinator.
import * as NodeOS from "node:os";

import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type ModelSelection,
  type OrchestratorMcpThreadDetail,
  type OrchestratorMcpThreadListItem,
  type OrchestratorMcpThreadRun,
  type OrchestratorMcpThreadTimelineItem,
  type Project,
  type TessWorkerEvent,
  type TessWorkerView,
} from "@t3tools/contracts";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as HostProcess from "@t3tools/shared/HostProcess";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { forkParked } from "../serverActivation.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as OrchestratorMcpService from "../mcp/OrchestratorMcpService.ts";
import { resolveRuntimeMode } from "../mcp/delegatedTaskModes.ts";
import { OrchestratorToolkit } from "../mcp/toolkits/orchestrator/tools.ts";
import { ProjectToolkit } from "../mcp/toolkits/project/tools.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { ProactiveProgressTracker } from "./workers/ProactiveProgressTracker.ts";
import type { QuietHours } from "./workers/ProactiveProgressTracker.ts";
import type { RepoMatch, ScreenContext } from "./workers/RepoMatcher.ts";
import type {
  T3LaunchInput,
  T3LaunchResult,
  T3Project,
  T3SendInput,
  T3SendResult,
  T3StopResult,
  T3ThreadReadResult,
} from "./workers/T3Contracts.ts";
import {
  WorkerCoordinator,
  WorkerError as WorkerSpeechError,
  type EnvironmentConfig,
  type T3WorkerBackend,
  type WorkerRecord,
  type WorkerTransition,
} from "./workers/WorkerCoordinator.ts";

export class TessWorkerError extends Schema.TaggedError<TessWorkerError>()("TessWorkerError", {
  operation: Schema.String,
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.detail;
  }
}

export interface TessWorkerStartInput {
  readonly task: string;
  readonly request?: string | undefined;
  readonly ownerRequest?: string | undefined;
  readonly repo?: string | undefined;
  readonly machine?: "imac" | "dell" | undefined;
  readonly provider?: string | undefined;
  readonly model?: string | undefined;
  readonly worktree?: boolean | undefined;
  readonly baseRef?: string | undefined;
  readonly screen?: ScreenContext | undefined;
}

export type TessWorkerStartResult =
  | {
      readonly type: "started";
      readonly worker: WorkerRecord;
      readonly evidence: ReadonlyArray<string>;
    }
  | {
      readonly type: "clarification";
      readonly question: string;
      readonly candidates: RepoMatch["candidates"];
    };

const workerError = (operation: string, error: unknown, detail?: string) =>
  new TessWorkerError({
    operation,
    detail:
      detail ??
      (error instanceof WorkerSpeechError
        ? error.message
        : error instanceof Error
          ? error.message
          : "T3 could not complete the worker operation."),
    cause: error,
  });

const iso = (ms: number) => new Date(ms).toISOString();

const projectView = (project: Project): T3Project => ({
  id: project.id,
  title: project.title,
  workspaceRoot: project.workspaceRoot,
  ...(project.repositoryIdentity === undefined
    ? {}
    : { repositoryIdentity: project.repositoryIdentity as T3Project["repositoryIdentity"] }),
  ...(project.archivedAt === undefined ? {} : { archivedAt: project.archivedAt }),
  deletedAt: project.deletedAt,
});

const threadListItemView = (thread: OrchestratorMcpThreadListItem) => ({
  threadId: thread.threadId,
  projectId: thread.projectId,
  title: thread.title,
  ...(thread.link === undefined ? {} : { link: thread.link }),
  status: thread.status,
  latestRunId: thread.latestRunId,
  providerInstanceId: thread.providerInstanceId,
  model: thread.model,
  parentThreadId: thread.parentThreadId,
  relationshipToParent: thread.relationshipToParent,
  createdAt: thread.createdAt,
  updatedAt: thread.updatedAt,
});

const threadDetailView = (thread: OrchestratorMcpThreadDetail) => ({
  threadId: thread.threadId,
  projectId: thread.projectId,
  title: thread.title,
  ...(thread.link === undefined ? {} : { link: thread.link }),
  status: thread.status,
  latestRunId: thread.latestRunId,
  activeRunId: thread.activeRunId,
  providerInstanceId: thread.providerInstanceId,
  model: thread.model,
  branch: thread.branch,
  worktreePath: thread.worktreePath,
  pendingRequestCount: thread.pendingRequestCount,
  updatedAt: thread.updatedAt,
});

const threadRunView = (run: OrchestratorMcpThreadRun) => ({
  runId: run.runId,
  status: run.status,
  ...(run.foldedIntoRunId === undefined ? {} : { foldedIntoRunId: run.foldedIntoRunId }),
  completedAt: run.completedAt,
});

const timelineItemView = (item: OrchestratorMcpThreadTimelineItem) => ({
  position: item.position,
  itemId: item.itemId,
  runId: item.runId,
  type: item.type,
  status: item.status,
  title: item.title,
  text: item.text,
  updatedAt: item.updatedAt,
});

export const toTessWorkerView = (worker: WorkerRecord): TessWorkerView => ({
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
  startedAt: iso(worker.startedAt),
  updatedAt: iso(worker.updatedAt),
});

const transitionEvent = (transition: WorkerTransition): TessWorkerEvent => ({
  type: "worker_transition",
  worker: toTessWorkerView(transition.worker),
  from: transition.from,
  to: transition.to,
  at: new Date().toISOString(),
});

const errorMessage = (error: unknown) => {
  if (error instanceof WorkerSpeechError) return error.message;
  if (typeof error === "object" && error !== null && "message" in error) {
    const message = (error as { readonly message?: unknown }).message;
    if (typeof message === "string" && message.length > 0) return message;
  }
  return "T3 could not complete the worker operation.";
};

const asWorkerPromise = <A, E>(operation: string, effect: Effect.Effect<A, E>): Promise<A> =>
  Effect.runPromise(effect).catch((error) => {
    throw new WorkerSpeechError(errorMessage(error) || `T3 could not ${operation}.`);
  });

const normalizeMachineLabel = (label: string) => {
  const normalized = label.trim().toLowerCase();
  if (/dell|omarchy/.test(normalized)) return "omarchy";
  if (/imac|mac/.test(normalized)) return "imac";
  return normalized.replace(/[^a-z0-9]+/g, "-") || "remote";
};

const spokenMachineName = (label: string, key: string) => {
  if (key === "omarchy") return "the Dell";
  if (key === "imac") return "the iMac";
  return label.trim().length > 0 ? `the ${label}` : "the other machine";
};

export class TessWorkerService extends Context.Service<
  TessWorkerService,
  {
    readonly state: Effect.Effect<{
      readonly workers: ReadonlyArray<TessWorkerView>;
      readonly unreachableMachines: ReadonlyArray<string>;
      readonly pendingAnnouncements: ReadonlyArray<TessWorkerView>;
    }>;
    readonly events: Stream.Stream<TessWorkerEvent>;
    readonly refresh: Effect.Effect<ReadonlyArray<WorkerTransition>, TessWorkerError>;
    readonly pickRepo: (
      request: string,
      screen?: ScreenContext,
    ) => Effect.Effect<RepoMatch, TessWorkerError>;
    readonly startWorker: (
      input: TessWorkerStartInput,
    ) => Effect.Effect<TessWorkerStartResult, TessWorkerError>;
    readonly readWorker: (ref: string) => Effect.Effect<WorkerRecord, TessWorkerError>;
    readonly messageWorker: (
      ref: string,
      message: string,
      mode?: T3SendInput["mode"],
    ) => Effect.Effect<
      { readonly worker: WorkerRecord; readonly result: T3SendResult },
      TessWorkerError
    >;
    readonly stopWorker: (
      ref: string,
      reason?: string,
    ) => Effect.Effect<
      { readonly worker: WorkerRecord; readonly result: T3StopResult },
      TessWorkerError
    >;
    readonly resolveWorker: (ref: string) => Effect.Effect<WorkerRecord, TessWorkerError>;
    readonly setQuietHours: (quietHours: QuietHours | null) => Effect.Effect<void>;
  }
>()("t3/tess/TessWorkerService") {}

const make = Effect.fn("TessWorkerService.make")(function* (options?: {
  readonly poll?: boolean;
  readonly intervalMs?: number;
}) {
  const orchestrator = yield* OrchestratorMcpService.OrchestratorMcpService;
  const projects = yield* ProjectService.ProjectService;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const forwarding = yield* PeerForwarding.PeerForwarding;
  const launches = yield* ThreadLaunchService.ThreadLaunchService;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
  const events = yield* PubSub.unbounded<TessWorkerEvent>();
  yield* Effect.addFinalizer(() => PubSub.shutdown(events));

  const localEnvironmentId = yield* serverEnvironment.getEnvironmentId;
  const ceiling = serverSettings.managedPolicy?.limits?.maxRuntimeMode;
  const scope = (): McpInvocationContext.McpInvocationScope => ({
    environmentId: localEnvironmentId,
    capabilities: new Set(["orchestration"]),
    issuedAt: Date.now(),
    requestNamespace: "tess-worker",
    thread: undefined,
    client: {
      sessionId: "tess-worker",
      label: "Tess",
      access: "full-access",
      ...(ceiling === undefined
        ? {}
        : { narrowedTo: { runtimeMode: ceiling, interactionMode: "default" as const } }),
    },
    linkedEnvironments: true,
    ...(ceiling === undefined ? {} : { runtimeModeCeiling: ceiling }),
  });

  const targetFor = (environmentId: string | null | undefined) =>
    PeerForwarding.remoteTarget(
      scope(),
      environmentId === null || environmentId === undefined
        ? undefined
        : EnvironmentId.make(environmentId),
    );

  const listProjects = Effect.fn("TessWorkerService.listProjects")(
    (input: { readonly environmentId?: string | undefined }) =>
      Effect.gen(function* () {
        const target = targetFor(input.environmentId);
        const listed: T3Project[] = [];
        let cursor: number | null = 0;
        while (cursor !== null) {
          if (target === undefined) {
            const page: {
              readonly projects: ReadonlyArray<Project>;
              readonly nextCursor: number | null;
            } = yield* projects.listPage({ cursor, limit: 100 });
            listed.push(...page.projects.map(projectView));
            cursor = page.nextCursor;
          } else {
            const page: {
              readonly projects: ReadonlyArray<Project>;
              readonly nextCursor: number | null;
            } = yield* forwarding.call(scope(), ProjectToolkit.tools.t3_project_list, target, {
              cursor,
              limit: 100,
            });
            listed.push(...page.projects.map(projectView));
            cursor = page.nextCursor;
          }
        }
        return { projects: listed };
      }),
  );

  const listThreads: T3WorkerBackend["listThreads"] = (input) =>
    asWorkerPromise(
      "list threads",
      Effect.gen(function* () {
        const environmentId =
          input.environmentId === undefined ? undefined : EnvironmentId.make(input.environmentId);
        const target = targetFor(input.environmentId);
        const params = {
          ...(environmentId === undefined ? {} : { environmentId }),
          allProjects: input.allProjects,
          ...(input.statuses === undefined ? {} : { statuses: input.statuses }),
          ...(input.includeSubagents === undefined
            ? {}
            : { includeSubagents: input.includeSubagents }),
          ...(input.limit === undefined ? {} : { limit: input.limit }),
        };
        const result =
          target !== undefined
            ? yield* forwarding.call(
                scope(),
                OrchestratorToolkit.tools.t3_thread_list,
                target,
                params,
              )
            : yield* orchestrator.listThreads(scope(), params);
        return { threads: result.threads.map(threadListItemView) };
      }),
    );

  const readThread: T3WorkerBackend["readThread"] = (input) =>
    asWorkerPromise(
      "read the thread",
      Effect.gen(function* () {
        const environmentId =
          input.environmentId === undefined ? undefined : EnvironmentId.make(input.environmentId);
        const target = targetFor(input.environmentId);
        const params = {
          ...(environmentId === undefined ? {} : { environmentId }),
          threadId: ThreadId.make(input.threadId),
          view: input.view,
          ...(input.limit === undefined ? {} : { limit: input.limit }),
          ...(input.maxCharsPerItem === undefined
            ? {}
            : { maxCharsPerItem: input.maxCharsPerItem }),
        };
        const result =
          target !== undefined
            ? yield* forwarding.call(
                scope(),
                OrchestratorToolkit.tools.t3_thread_read,
                target,
                params,
              )
            : yield* orchestrator.readThread(scope(), params);
        return {
          thread: threadDetailView(result.thread),
          recentRuns: result.recentRuns.map(threadRunView),
          items: result.items.map(timelineItemView),
        } satisfies T3ThreadReadResult;
      }),
    );

  const launchLocal = Effect.fn("TessWorkerService.launchLocal")((input: T3LaunchInput) =>
    Effect.gen(function* () {
      const projectId = ProjectId.make(input.projectId);
      const project = yield* projects.getById(projectId).pipe(
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.fail(new Error("The project was not found.")),
            onSome: Effect.succeed,
          }),
        ),
      );
      const settings = yield* serverSettings.getSettings;
      const projectSettings = resolveProjectSettings(settings, projectId, project).settings;
      const providerList = yield* providers.getProviders;
      let modelSelection: ModelSelection | undefined;
      if (input.modelSelection !== undefined) {
        const requested = input.modelSelection;
        const provider = OrchestratorMcpService.withWorkspaceModels(
          providerList,
          project.workspaceRoot,
        ).find((candidate) => candidate.instanceId === requested.instanceId);
        if (provider !== undefined) {
          yield* OrchestratorMcpService.requireAdvertisedModel(provider, requested.model);
          const options = yield* OrchestratorMcpService.validateModelOptions(
            provider,
            requested.model,
            undefined,
          );
          modelSelection = {
            instanceId: ProviderInstanceId.make(requested.instanceId),
            model: requested.model,
            ...(options === undefined ? {} : { options }),
          } as ModelSelection;
        } else {
          modelSelection = {
            instanceId: ProviderInstanceId.make(requested.instanceId),
            model: requested.model,
          } as ModelSelection;
        }
      } else {
        modelSelection =
          resolveNewThreadModelSelection({
            defaultSelection: projectSettings.defaultModelSelection,
            fallbackSelection: projectSettings.fallbackModelSelection,
            providers: providerList,
            settings: projectSettings,
            projectId,
            now: DateTime.toEpochMillis(yield* DateTime.now),
          }).selection ?? undefined;
      }
      if (modelSelection === undefined) {
        return yield* Effect.fail(
          new Error("The project has no default model. Choose a provider and model in T3 first."),
        );
      }
      const parentRuntimeMode = ceiling ?? "full-access";
      let runtimeMode = yield* resolveRuntimeMode(
        parentRuntimeMode,
        projectSettings.defaultRuntimeMode,
      ).pipe(Effect.orElseSucceed(() => parentRuntimeMode));
      runtimeMode = yield* resolveRuntimeMode(runtimeMode, undefined, {
        modelSelection,
        supportedRuntimeModes: providerList.find(
          (provider) => provider.instanceId === modelSelection.instanceId,
        )?.supportedRuntimeModes,
      });
      const workspaceStrategy = input.workspaceStrategy ?? { type: "root" as const };
      if (workspaceStrategy.type === "worktree") {
        yield* launches.checkWorktreeBase({ projectId, workspaceStrategy });
      }
      const commandId = CommandId.make(`tess:launch:${input.clientRequestId}`);
      const threadId = ThreadId.make(commandId);
      const messageId = MessageId.make(commandId);
      const result = yield* launches.launch({
        commandId,
        threadId,
        projectId,
        title: input.title,
        titleRenamed: true,
        modelSelection,
        runtimeMode,
        interactionMode: "default",
        workspaceStrategy,
        initialMessage: {
          messageId,
          text: input.message,
          attachments: [],
        },
        createdBy: "agent",
        creationSource: "mcp",
      });
      const thread = result.projection.thread;
      const run = result.projection.runs.find((run) => run.userMessageId === messageId);
      return {
        threadId: thread.id,
        link: McpInvocationContext.threadLinkFor(scope(), thread.id, thread.title),
        projectId: thread.projectId,
        runId: run?.id ?? null,
        status: run?.status ?? null,
      } satisfies T3LaunchResult;
    }),
  );

  const launchWorker: T3WorkerBackend["launchWorker"] = (input) =>
    asWorkerPromise(
      "start the worker",
      Effect.gen(function* () {
        const target = targetFor(input.environmentId);
        if (target === undefined) return yield* launchLocal(input);
        const environmentId = EnvironmentId.make(input.environmentId!);
        const launched = yield* forwarding.call(
          scope(),
          ProjectToolkit.tools.t3_thread_launch,
          target,
          {
            environmentId,
            projectId: ProjectId.make(input.projectId),
            title: input.title,
            ...(input.modelSelection === undefined
              ? {}
              : {
                  modelSelection: {
                    instanceId: ProviderInstanceId.make(input.modelSelection.instanceId),
                    model: input.modelSelection.model,
                  },
                }),
            ...(input.workspaceStrategy === undefined
              ? {}
              : { workspaceStrategy: input.workspaceStrategy }),
            message: input.message,
            clientRequestId: input.clientRequestId,
          },
        );
        return {
          threadId: launched.threadId,
          ...(launched.link === undefined ? {} : { link: launched.link }),
          projectId: launched.projectId,
          runId: launched.runId,
          status: launched.status,
        } satisfies T3LaunchResult;
      }),
    );

  const sendToWorker: T3WorkerBackend["sendToWorker"] = (input) =>
    asWorkerPromise(
      "message the worker",
      Effect.gen(function* () {
        const target = targetFor(input.environmentId);
        const environmentId =
          input.environmentId === undefined ? undefined : EnvironmentId.make(input.environmentId);
        const params = {
          ...(environmentId === undefined ? {} : { environmentId }),
          threadId: ThreadId.make(input.threadId),
          message: input.message,
          ...(input.mode === undefined ? {} : { mode: input.mode }),
          clientRequestId: input.clientRequestId,
        };
        const sent =
          target !== undefined
            ? yield* forwarding.call(
                scope(),
                OrchestratorToolkit.tools.t3_thread_send,
                target,
                params,
              )
            : yield* orchestrator.sendToThread(scope(), params);
        return {
          threadId: sent.threadId,
          ...(sent.link === undefined ? {} : { link: sent.link }),
          runId: sent.runId,
          status: sent.status,
          delivery: sent.delivery,
        } satisfies T3SendResult;
      }),
    );

  const stopWorkerBackend: T3WorkerBackend["stopWorker"] = (input) =>
    asWorkerPromise(
      "stop the worker",
      Effect.gen(function* () {
        const target = targetFor(input.environmentId);
        const environmentId =
          input.environmentId === undefined ? undefined : EnvironmentId.make(input.environmentId);
        const params = {
          ...(environmentId === undefined ? {} : { environmentId }),
          threadId: ThreadId.make(input.threadId),
          stop: input.stop,
          ...(input.reason === undefined ? {} : { reason: input.reason }),
          clientRequestId: input.clientRequestId,
        };
        if (target !== undefined) {
          return yield* forwarding.call(
            scope(),
            OrchestratorToolkit.tools.t3_thread_interrupt,
            target,
            params,
          );
        }
        return yield* orchestrator.interruptThread(scope(), params);
      }),
    );

  const localCores = Math.max(1, NodeOS.availableParallelism());
  const localIsMac = (yield* HostProcess.Platform) === "darwin";
  const localEnvironment: EnvironmentConfig = {
    environmentId: null,
    label: localIsMac ? "imac" : "local",
    spokenName: localIsMac ? "the iMac" : "this machine",
    cores: localCores,
    worktreeStrategy: true,
  };

  const backend: T3WorkerBackend = {
    listProjects: (input) => asWorkerPromise("list projects", listProjects(input)),
    listThreads,
    readThread,
    launchWorker,
    sendToWorker,
    stopWorker: stopWorkerBackend,
    readLoad: async (environmentId) => {
      if (environmentId !== null) return null;
      return {
        loadAvg1: NodeOS.loadavg()[0] ?? 0,
        ...(NodeOS.totalmem() === 0
          ? {}
          : { memAvailableFraction: NodeOS.freemem() / NodeOS.totalmem() }),
      };
    },
  };

  const coordinator = new WorkerCoordinator({
    backend,
    environments: [localEnvironment],
  });

  const tracker = new ProactiveProgressTracker({
    speak: (announcement) => {
      void Effect.runPromise(
        PubSub.publish(events, {
          type: "worker_announcement",
          text: announcement.text,
          urgent: announcement.urgent,
          workers: announcement.handles,
          at: iso(announcement.at),
        } satisfies TessWorkerEvent),
      );
    },
  });

  const publishTransition = (transition: WorkerTransition) =>
    PubSub.publish(events, transitionEvent(transition));

  coordinator.onTransition((transition) => {
    void Effect.runPromise(publishTransition(transition));
    tracker.handle(transition);
  });

  const discoverEnvironments = Effect.fn("TessWorkerService.discoverEnvironments")(function* () {
    const linked = yield* forwarding.links(scope()).pipe(
      Effect.map((result) => result.links),
      Effect.orElseSucceed(() => []),
    );
    const remote = linked.map((link) => {
      const key = normalizeMachineLabel(link.label);
      return {
        environmentId: link.environmentId,
        label: key,
        spokenName: spokenMachineName(link.label, key),
        cores: 4,
        worktreeStrategy: key !== "omarchy",
      } satisfies EnvironmentConfig;
    });
    coordinator.updateEnvironments([localEnvironment, ...remote]);
  });

  const promise = <A>(operation: string, run: () => Promise<A>) =>
    Effect.tryPromise({
      try: run,
      catch: (error) => workerError(operation, error),
    });

  const state = Effect.sync(() => ({
    workers: coordinator.list().map(toTessWorkerView),
    unreachableMachines: coordinator.unreachableMachines(),
    pendingAnnouncements: tracker.pending().map(toTessWorkerView),
  }));

  const publishSnapshot = state.pipe(
    Effect.flatMap((current) =>
      PubSub.publish(events, {
        type: "workers_snapshot",
        workers: current.workers,
        unreachableMachines: current.unreachableMachines,
        at: new Date().toISOString(),
      } satisfies TessWorkerEvent),
    ),
  );

  const publishOperationError = (operation: string, error: unknown) =>
    PubSub.publish(events, {
      type: "worker_error",
      operation,
      message: errorMessage(error),
      at: new Date().toISOString(),
    } satisfies TessWorkerEvent);

  const refreshOnce = Effect.gen(function* () {
    yield* discoverEnvironments();
    const transitions = yield* promise("refresh workers", () => coordinator.refresh());
    tracker.flush();
    yield* publishSnapshot;
    return transitions;
  });

  const refresh = refreshOnce.pipe(
    Effect.tapError((error) => publishOperationError("refresh", error)),
  );

  if (options?.poll === true) {
    const interval = Math.max(1_000, options.intervalMs ?? 15_000);
    yield* Effect.gen(function* () {
      for (;;) {
        yield* refresh.pipe(Effect.catch(() => Effect.void));
        yield* Effect.sleep(`${interval} millis`);
      }
    }).pipe(forkParked);
  }

  const pickRepo: TessWorkerService["Service"]["pickRepo"] = (request, screen) =>
    promise("match the project", () => coordinator.pickRepo(request, screen));

  const startWorker: TessWorkerService["Service"]["startWorker"] = Effect.fn(
    "TessWorkerService.startWorker",
  )((input: TessWorkerStartInput) =>
    Effect.gen(function* () {
      if ((input.provider === undefined) !== (input.model === undefined)) {
        return yield* workerError(
          "start worker",
          undefined,
          "I need both a provider and a model, or neither.",
        );
      }
      yield* discoverEnvironments();
      const request = input.ownerRequest ?? input.request ?? input.task;
      const match = yield* promise("match the project", () =>
        input.repo === undefined
          ? coordinator.pickRepo(request, input.screen)
          : coordinator.pickRepo(input.repo!),
      );
      if (match.needsClarification) {
        return {
          type: "clarification" as const,
          question: match.question ?? "Which project do you mean?",
          candidates: match.candidates,
        };
      }
      const placementWords =
        input.machine === undefined
          ? request
          : `on the ${input.machine === "dell" ? "dell" : "imac"}`;
      const project = yield* promise("choose the machine", () =>
        coordinator.choosePlacement(match.best!, placementWords),
      );
      const worker = yield* promise("start worker", () =>
        coordinator.launch({
          project,
          task: input.task,
          ...(input.ownerRequest === undefined ? {} : { ownerRequest: input.ownerRequest }),
          ...(input.screen === undefined ? {} : { screen: input.screen }),
          ...(input.provider === undefined || input.model === undefined
            ? {}
            : { modelSelection: { instanceId: input.provider, model: input.model } }),
          ...(input.worktree === true ? { workspace: "worktree" as const } : {}),
          ...(input.baseRef === undefined ? {} : { baseRef: input.baseRef }),
        }),
      );
      return {
        type: "started" as const,
        worker,
        evidence: match.best!.evidence.map((item) => item.detail),
      };
    }),
  );

  const readWorker: TessWorkerService["Service"]["readWorker"] = (ref) =>
    promise("read worker", () => coordinator.read(ref));

  const resolveWorker: TessWorkerService["Service"]["resolveWorker"] = (ref) =>
    Effect.try({
      try: () => coordinator.resolve(ref),
      catch: (error) => workerError("resolve worker", error),
    });

  const messageWorker: TessWorkerService["Service"]["messageWorker"] = (ref, message, mode) =>
    promise("message worker", () => coordinator.message(ref, message, mode ?? "auto"));

  const stopWorker: TessWorkerService["Service"]["stopWorker"] = (ref, reason) =>
    promise("stop worker", () => coordinator.stop(ref, reason));

  return TessWorkerService.of({
    state,
    events: Stream.fromPubSub(events),
    refresh,
    pickRepo,
    startWorker,
    readWorker,
    messageWorker,
    stopWorker,
    resolveWorker,
    setQuietHours: (quietHours) => Effect.sync(() => tracker.setQuietHours(quietHours)),
  });
});

export const layer = Layer.effect(TessWorkerService, make({ poll: true }));
