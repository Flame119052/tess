import {
  canonicalJsonDigest,
  CommandId,
  EnvironmentId,
  MessageId,
  NodeId,
  RuntimeRequestId,
  OrchestratorMcpCapabilitiesInput,
  OrchestratorMcpCapabilitiesResult,
  OrchestratorMcpFailure,
  type OrchestratorMcpDelegateTaskInput,
  type OrchestratorMcpTaskCancelResult,
  type OrchestratorMcpThreadRun,
  type OrchestratorMcpThreadSendInput,
  type OrchestratorMcpThreadSendResult,
  type OrchestratorMcpThreadTimelineItem,
  type OrchestrationV2DelegationTarget,
  type OrchestrationV2PendingRuntimeRequestSummary,
  type OrchestrationV2RemoteTaskChild,
  type ComputeFork,
  type ComputeLandedResult,
  type ComputeOutboxEntry,
  type OrchestrationV2Subagent,
  type ProjectId,
  type ProviderInstanceId,
  ProviderDriverKind,
  jobClassForRole,
  type JobClass,
  repositoryIdentityKeysOf,
  repositoryIdentityNamesKey,
  selectRepositoryIdentityMatches,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Tool from "effect/ai/Tool";
import { withExecutedModelNote } from "@t3tools/provider-core/server/subagentProjection";

import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { ProjectToolkit } from "../mcp/toolkits/project/tools.ts";
import {
  providerOptionDescriptors,
  resolveInteractionMode,
  resolveRuntimeMode,
  taskPrompt,
  withoutAgentModePicks,
} from "../mcp/delegatedTaskModes.ts";
import { followUpOwnerRun } from "../orchestration-v2/CommandPolicy.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { threadBypassesResourceQueue } from "../orchestration-v2/resourceBypass.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectService from "../project/ProjectService.ts";
import {
  resolveStoredPathSync,
  volumeRelocationBlockMessage,
} from "../workspace/volumeRelocation.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import {
  type PlacementMachine,
  type PlacementPreferences,
  type RequestedProvider,
  placementModelForProvider,
  selectPlacementProvider,
  machineWeight,
  placementMachine,
  placementModelQuery,
  unreachableMachine,
} from "../mcp/helperPlacement.ts";
import { reviewerChoices } from "../mcp/modelFamily.ts";
import { forkParked } from "../serverActivation.ts";
import * as PeerForwarding from "./PeerForwarding.ts";
import * as ComputeService from "./ComputeService.ts";
import * as CloudBuildService from "./CloudBuildService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as Base64 from "effect/encoding/Base64";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";
import { decideComputeEnvironment, type ComputeCandidate } from "./ComputePlacement.ts";
import { EnvironmentToolkit } from "../mcp/toolkits/environment/tools.ts";
import * as HandoffGit from "./handoff/HandoffGit.ts";
import { AttachmentToolkit } from "../mcp/toolkits/attachment/tools.ts";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as PeerLinks from "./PeerLinks.ts";
import {
  remoteQuestionIds,
  remoteQuestionNotice,
  remoteQuestionPrefix,
  remoteQuestionSummary,
} from "./remoteQuestion.ts";
import {
  deliveredPendingIdsAfterSync,
  emptyFollowQuestionState,
  type FollowQuestionState,
  pendingRequestIdsCursorOf,
  pendingRequestSummary,
  pendingRequestsCursorOf,
  pendingRequestsNeedParentRead,
  pendingRequestsOf,
  pendingRequestsOfSnapshot,
  type PendingRequestSnapshot,
  primaryPendingRequest,
  recoverFollowQuestionState,
  remoteChildWithoutPendingRequests,
  samePendingRequestSummary,
  samePendingRequests,
  validQuestionCursor,
  wakeablePendingQuestions,
} from "../orchestration-v2/remotePending.ts";

/** How long one follow of a remote task waits on its thread there before checking again. */
const FOLLOW_WAIT_MS = 10 * 60 * 1_000;
const PENDING_WAIT_MS = 15 * 1_000;
/** A linked environment that stops answering is retried, backing off to this. */
const FOLLOW_MAX_BACKOFF = Duration.minutes(5);
/** A follower that hits this many defects in a row fails its task instead of retrying. */
const FOLLOW_MAX_DEFECTS = 3;
/** How a follower retries; tests step it by hand. */
export const FollowRetrySchedule = Context.Reference<Schedule.Schedule<unknown>>(
  "t3/peer/RemoteDelegation/FollowRetrySchedule",
  {
    defaultValue: () =>
      Schedule.exponential(Duration.seconds(2)).pipe(
        Schedule.modifyDelay(({ duration }) =>
          Effect.succeed(Duration.min(duration, FOLLOW_MAX_BACKOFF)),
        ),
      ),
  },
);

type ThreadScope = McpInvocationContext.McpThreadInvocationScope;

const LINKED_MACHINE_ANSWER_TIMEOUT = "4 seconds";

/** `orchestrator_capabilities` there. Its toolkit imports this module, so it is described here. */
const RemoteCapabilitiesTool = Tool.make("orchestrator_capabilities", {
  parameters: OrchestratorMcpCapabilitiesInput,
  success: OrchestratorMcpCapabilitiesResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
});

/**
 * `delegate_task` to a linked environment. The task's child is an ordinary
 * thread there, launched through the link; the parent here records the task
 * like a local one, without a child thread, and a follower completes it when
 * the thread there ends, so the parent wakes as it would for a local child.
 */
/** Older tasks only recorded a run number. New ones carry the inputs needed after restart. */
export interface CloudRunRef {
  readonly runId: number;
  readonly commit?: string | undefined;
  readonly profile?: CloudBuildService.CloudProfile | undefined;
  readonly requestId?: string | undefined;
}

export const cloudComputeId = (
  runId: number,
  commit: string,
  profile: CloudBuildService.CloudProfile,
  requestId: string,
): string => `cloud:${runId}:${commit}:${profile}:${requestId}`;

export const parseCloudComputeId = (computeId: string | undefined): CloudRunRef | null => {
  if (computeId === undefined) return null;
  const parts = computeId.split(":");
  if (parts[0] !== "cloud" || (parts.length !== 2 && parts.length !== 5)) return null;
  const runId = Number(parts[1]);
  if (!Number.isInteger(runId) || runId <= 0) return null;
  if (parts.length === 2) return { runId };
  const [, , commit, profile, requestId] = parts;
  if (!/^[0-9a-f]{40}$/.test(commit ?? "")) return null;
  if (profile !== "check" && profile !== "tests" && profile !== "build") return null;
  if (!/^[0-9a-f]{32}$/.test(requestId ?? "")) return null;
  return {
    runId,
    commit,
    profile: profile as CloudBuildService.CloudProfile,
    requestId,
  };
};

/**
 * The deterministic request id for one logical cloud request: the first 32
 * hex chars of a sha256 of the caller's namespaced idempotency key. Short,
 * fixed-shape, and carries none of the key's text to GitHub.
 */
export const cloudRequestIdFromDigest = (digestHex: string): string | null =>
  /^[0-9a-f]{64}$/.test(digestHex) ? digestHex.slice(0, 32) : null;

/**
 * Whether a recorded cloud ref may be reused for these inputs. A ref that
 * carries a commit/profile must match them exactly — a stale retry that
 * reused the idempotency key for different work is refused, never silently
 * handed the earlier task. Legacy refs without them match anything.
 */
export const cloudRefMatchesInputs = (
  ref: CloudRunRef | null,
  commit: string,
  profile: CloudBuildService.CloudProfile,
): boolean =>
  ref !== null &&
  (ref.commit === undefined || ref.commit === commit) &&
  (ref.profile === undefined || ref.profile === profile);

/** The bundle `packCommit` wrote, as the fork upload consumes it. */
export interface PackedComputeCommit {
  readonly bundlePath: string;
  readonly bundleBytes: number;
  readonly branch: string | null;
  readonly tip: string;
  readonly baseRemoteUrl: string | null;
}

/**
 * Packs and uploads the fork inside one temp-directory bracket. The
 * directory is released exactly once on success, the not-a-repository
 * fallback, upload failure, or interruption.
 */
export const packAndUploadComputeFork = Effect.fn("RemoteDelegation.packAndUploadComputeFork")(
  function* (input: {
    readonly fs: FileSystem.FileSystem;
    readonly pack: (
      tmpDir: string,
    ) => Effect.Effect<PackedComputeCommit | null, OrchestratorMcpFailure>;
    readonly upload: (packed: PackedComputeCommit) => Effect.Effect<string, OrchestratorMcpFailure>;
  }) {
    const fs = input.fs;
    const tmpDir = yield* fs.makeTempDirectory({ prefix: "t3-compute-fork-" }).pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("Unable to create the compute fork temp directory", { cause }),
      ),
      Effect.mapError(
        () =>
          new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: "No temp space to fork the task into the linked environment.",
          }),
      ),
    );
    return yield* Effect.acquireUseRelease(
      Effect.succeed(tmpDir),
      (dir) =>
        Effect.gen(function* () {
          const packed = yield* input.pack(dir);
          if (packed === null) return undefined;
          const attachmentId = yield* input.upload(packed);
          return { ...packed, attachmentId };
        }),
      (dir) => fs.remove(dir, { recursive: true, force: true }).pipe(Effect.ignore),
    );
  },
);

/** The command that records a task started on a linked machine; a retry with its key finds it. */
export const remoteDelegateCommandId = (requestNamespace: string, key: string) =>
  CommandId.make(
    `command:mcp:${encodeURIComponent(requestNamespace)}:remote-delegate:${encodeURIComponent(key)}`,
  );

export class RemoteDelegation extends Context.Service<
  RemoteDelegation,
  {
    readonly delegate: (
      scope: ThreadScope,
      input: OrchestratorMcpDelegateTaskInput & {
        readonly target: NonNullable<OrchestratorMcpDelegateTaskInput["target"]> & {
          readonly environmentId: EnvironmentId;
        };
      },
    ) => Effect.Effect<{ readonly taskId: NodeId }, OrchestratorMcpFailure>;
    /**
     * Picks a linked environment for a task that asked for automatic
     * placement: reachable, with a usable provider, scored by free CPU,
     * RAM and disk and by tasks already open there.
     */
    readonly place: (
      scope: ThreadScope,
      input: OrchestratorMcpDelegateTaskInput,
      preferences?: PlacementPreferences,
    ) => Effect.Effect<
      {
        readonly environmentId: EnvironmentId;
        readonly providerInstanceId?: ProviderInstanceId;
        /** The model placement resolved for that provider, when it resolved one. */
        readonly model?: string;
      },
      OrchestratorMcpFailure
    >;
    /** Cloud builds use the default branch workflow and check out the requested commit. */
    readonly delegateCloud: (
      scope: ThreadScope,
      input: OrchestratorMcpDelegateTaskInput,
    ) => Effect.Effect<{ readonly taskId: NodeId }, OrchestratorMcpFailure>;
    /**
     * A `t3_thread_send` there that started or queued a run on the thread of
     * one of this thread's tasks that has its result: like a follow-up to a
     * finished child here, that run is a new task, whose id the send returns.
     * Any other send is returned as it came.
     */
    readonly followUp: (
      scope: McpInvocationContext.McpInvocationScope,
      environmentId: EnvironmentId,
      request: Pick<OrchestratorMcpThreadSendInput, "message" | "mode" | "clientRequestId">,
      sent: OrchestratorMcpThreadSendResult,
    ) => Effect.Effect<OrchestratorMcpThreadSendResult, OrchestratorMcpFailure>;
    /**
     * Stops the task's thread there, then completes it here as cancelled. A
     * task that already has its result keeps it; its thread there is still
     * stopped, as cancelling a local task stops follow-up work on its child.
     */
    readonly cancel: (
      scope: ThreadScope,
      task: OrchestrationV2Subagent,
      input: {
        readonly reason?: string | undefined;
        readonly clientRequestId?: string | undefined;
      },
    ) => Effect.Effect<OrchestratorMcpTaskCancelResult, OrchestratorMcpFailure>;
    /**
     * The status of the task's run there, or null when it cannot be read: an
     * unreachable machine reads as no news rather than failing the read here.
     */
    readonly runStatus: (
      scope: ThreadScope,
      task: OrchestrationV2Subagent,
    ) => Effect.Effect<OrchestratorMcpThreadRun["status"] | null>;
    /**
     * Follows every open remote task until it ends, including after a
     * restart, and a finished one again when a Stop here owes it a stop there.
     */
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    /**
     * Every linked machine, as its own capabilities describe it, for placing a helper. One that
     * does not answer in a few seconds is listed as unreachable rather than failing the list.
     */
    readonly linkedMachines: (
      scope: ThreadScope,
      requested?: RequestedProvider,
    ) => Effect.Effect<ReadonlyArray<PlacementMachine>>;
    /**
     * Every linked machine as a delegation destination for `parentProjectId`'s thread:
     * its usable providers and projects, with a safe reason when it cannot take work.
     * Busy machines stay eligible (reason null, busy set) and queue normally.
     */
    readonly delegationTargets: (
      scope: ThreadScope,
      parentProjectId: ProjectId,
    ) => Effect.Effect<ReadonlyArray<OrchestrationV2DelegationTarget>>;
  }
>()("t3/peer/RemoteDelegation") {}

export const delegationCwd = Effect.fn("RemoteDelegation.delegationCwd")(function* (
  stored: string,
  resolve: typeof resolveStoredPathSync = resolveStoredPathSync,
) {
  const location = resolve(stored);
  if (location.status === "blocked") {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: volumeRelocationBlockMessage(location),
    });
  }
  return location.path;
});

/** The other side refused because the thread there runs above this caller's modes. */
const isModeRefusal = (error: OrchestratorMcpFailure) =>
  error.code === "runtime_mode_escalation_denied" ||
  error.code === "interaction_mode_escalation_denied";

/**
 * Refusals that following again cannot change: the link was revoked, expired
 * or forgotten, or the thread or run there is gone. Anything else (the other
 * machine asleep, a dropped route) is worth retrying.
 */
const isFinal = (error: OrchestratorMcpFailure) =>
  error.code === "capability_denied" ||
  error.code === "thread_not_found" ||
  error.code === "run_not_found";

const make = Effect.gen(function* () {
  const followRetry = yield* FollowRetrySchedule;
  const forwarding = yield* PeerForwarding.PeerForwarding;
  const links = yield* PeerLinks.PeerLinks;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectService.ProjectService;
  const repositoryIdentities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const random = yield* SecureRandom.SecureRandom;
  // Optional so a composition without the compute pieces keeps the shared
  // checkout for a task (and its tests); the server layer provides all three.
  const handoffGit = yield* Effect.serviceOption(HandoffGit.HandoffGit);
  const computeHttp = yield* Effect.serviceOption(HttpClient.HttpClient);
  const computeFs = yield* Effect.serviceOption(FileSystem.FileSystem);
  const computeSvc = yield* Effect.serviceOption(ComputeService.ComputeService);
  const cloudSvc = yield* Effect.serviceOption(CloudBuildService.CloudBuildService);
  const gitDriverSvc = yield* Effect.serviceOption(GitVcsDriver.GitVcsDriver);
  const digestSvc = yield* Effect.serviceOption(Digest.Digest);
  const hereId = yield* ServerEnvironment.ServerEnvironment.pipe(
    Effect.flatMap((environment) => environment.getEnvironmentId),
  );
  // Followers live as long as this service, so shutting down stops them.
  const followers = yield* Scope.Scope;
  // taskId -> the one waiter following its recorded run. The entry object
  // is reserved synchronously before the waiter forks, so a second attach
  // for the same task can never slip in and later delete the wrong entry;
  // a waiter only ever waits on (and on timeout cancels) its own task's run.
  const cloudWaiters = new Map<NodeId, { interrupt: Effect.Effect<void> }>();
  // requestId -> the in-flight delegateCloud producing its task. Bounded by
  // the number of concurrent cloud requests; entries die with their flight.
  const cloudFlights = new Map<string, Deferred.Deferred<NodeId, OrchestratorMcpFailure>>();
  // A pending result may not be packed yet just as its thread's run ends; give
  // that race a couple of retries before treating a missing entry as final.
  const computePullMisses = new Map<string, number>();

  // One follower runs per open task and holds what it read across a wait of
  // up to FOLLOW_WAIT_MS, so it reads its own task, never the parent's whole
  // task list: a parent with thousands of tasks made every restart decode
  // that list once per open task at the same time and ran out of heap.
  const readTask = (parentThreadId: ThreadId, taskId: NodeId) =>
    threads
      .getThreadRecords(parentThreadId, ["subagents"], { subagentIds: [taskId] })
      .pipe(Effect.map(({ thread, subagents }) => ({ thread, task: subagents[0] })));

  /** The peer's project with this thread's repository, or the one the caller named. */
  const resolveRemoteProject = Effect.fn("RemoteDelegation.resolveRemoteProject")(function* (
    scope: ThreadScope,
    environmentId: EnvironmentId,
    parentProjectId: ProjectId,
    requested: ProjectId | undefined,
  ) {
    if (requested !== undefined) return requested;
    const here = yield* projects.getById(parentProjectId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    );
    // The project's own identity is a one-minute cache that reads blank when
    // cold, so resolve it here, as the other side's t3_project_list does.
    const identity =
      here === undefined
        ? null
        : yield* repositoryIdentities.resolve(yield* delegationCwd(here.workspaceRoot));
    if (identity === null) {
      return yield* new OrchestratorMcpFailure({
        code: "target_required",
        message: "Pass target.projectId: this thread's project has no repository to match there.",
      });
    }
    const candidates: Array<
      Tool.Success<typeof ProjectToolkit.tools.t3_project_list>["projects"][number]
    > = [];
    let cursor: number | null = 0;
    while (cursor !== null) {
      const listed: Tool.Success<typeof ProjectToolkit.tools.t3_project_list> =
        yield* forwarding.call(scope, ProjectToolkit.tools.t3_project_list, environmentId, {
          cursor,
          limit: 100,
        });
      candidates.push(...listed.projects);
      cursor = listed.nextCursor;
    }
    // A checkout of the repository wins over a fork that only names it as its origin.
    const matches = selectRepositoryIdentityMatches(
      candidates,
      (project) => project.repositoryIdentity,
      repositoryIdentityKeysOf(identity),
    );
    if (matches.length === 1) return matches[0]!.id;
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message:
        matches.length === 0
          ? `No project there has this repository (${identity.canonicalKey}). Pass target.projectId; t3_project_list with this environmentId lists them. To bring the repository there, use t3_project_clone and then t3_project_create with this environmentId.`
          : `Several projects there have this repository: ${matches.map((project) => `${project.title} (${project.id})`).join(", ")}. Pass target.projectId.`,
    });
  });

  const lookupCapabilities = Effect.fn("RemoteDelegation.lookupCapabilities")(function* (
    scope: ThreadScope,
    environmentId: EnvironmentId,
    query: ReturnType<typeof placementModelQuery>,
  ) {
    const read = (params: typeof query) =>
      forwarding.call(scope, RemoteCapabilitiesTool, environmentId, params);
    if (!query.search) return yield* read(query);
    // Older peers validate arguments before calling the tool and return the entire catalog.
    return yield* read(query).pipe(
      Effect.catchIf(
        (error) =>
          error.code === "invalid_request" &&
          error.message.startsWith(
            `Invalid parameters for tool 'orchestrator_capabilities': Unknown argument "search". Accepted arguments: `,
          ),
        () => read({}),
      ),
    );
  });

  const capabilitiesForSelection = Effect.fn("RemoteDelegation.capabilitiesForSelection")(
    function* (scope: ThreadScope, environmentId: EnvironmentId, requested: RequestedProvider) {
      const { driverKind, providerInstanceId, inheritedInstanceId, inheritedModel } = requested;
      const model =
        requested.model ??
        (providerInstanceId === inheritedInstanceId ? inheritedModel : undefined);
      const list = yield* lookupCapabilities(scope, environmentId, placementModelQuery(model));
      if (model !== undefined || providerInstanceId !== undefined || driverKind === undefined)
        return list;

      // A driver-only choice needs the other accounts' defaults as well as a
      // confirmed match on the parent's account. Even a full list omits aliases.
      const own = list.providers.find(
        (provider) =>
          provider.providerInstanceId === inheritedInstanceId && provider.driverKind === driverKind,
      );
      if (!own?.canRunChildTask || own.models.some((item) => item.id === inheritedModel))
        return list;
      const query = placementModelQuery(inheritedModel);
      if (!query.search) return list;
      const exact = yield* lookupCapabilities(scope, environmentId, query).pipe(
        Effect.map((response) =>
          response.providers.find(
            (provider) =>
              provider.providerInstanceId === inheritedInstanceId &&
              provider.driverKind === driverKind,
          ),
        ),
        Effect.orElseSucceed(() => undefined),
      );
      return !exact
        ? list
        : {
            ...list,
            providers: list.providers.map((provider) => (provider === own ? exact : provider)),
          };
    },
  );

  const resolveRemoteSelection = Effect.fn("RemoteDelegation.resolveRemoteSelection")(function* (
    scope: ThreadScope,
    environmentId: EnvironmentId,
    requested: RequestedProvider,
  ) {
    const { providers } = yield* capabilitiesForSelection(scope, environmentId, requested);
    let provider: (typeof providers)[number] | undefined;
    let instanceId: ProviderInstanceId;
    if (requested.providerInstanceId !== undefined) {
      provider = providers.find(
        (candidate) => candidate.providerInstanceId === requested.providerInstanceId,
      );
      if (
        provider !== undefined &&
        requested.driverKind !== undefined &&
        provider.driverKind !== requested.driverKind
      ) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `Provider instance ${provider.providerInstanceId} there uses driver ${provider.driverKind}, not ${requested.driverKind}.`,
        });
      }
      instanceId = requested.providerInstanceId;
    } else {
      const selected = selectPlacementProvider(providers, requested);
      if ("instanceId" in selected)
        return { instanceId: selected.instanceId, model: selected.choice.model };
      if (!selected.hasRunnableAccount || requested.model !== undefined) {
        return yield* new OrchestratorMcpFailure({
          code: selected.hasRunnableAccount ? "model_unavailable" : "provider_unavailable",
          message: `Cannot run this task there. ${selected.problem}. orchestrator_capabilities with this environmentId lists its providers and models.`,
        });
      }
      return yield* new OrchestratorMcpFailure({
        code: "target_required",
        message: "Pass target.model from orchestrator_capabilities with this environmentId.",
      });
    }
    // An unadvertised pinned instance still inherits when it is the
    // parent's own, as a plain inherit does; anything else unadvertised
    // has no honest default.
    const model =
      requested.model ??
      (provider !== undefined
        ? placementModelForProvider(provider, {
            model: undefined,
            inheritedInstanceId: requested.inheritedInstanceId,
            inheritedModel: requested.inheritedModel,
          })
        : instanceId === requested.inheritedInstanceId
          ? requested.inheritedModel
          : undefined);
    if (model === undefined) {
      return yield* new OrchestratorMcpFailure({
        code: "target_required",
        message: "Pass target.model from orchestrator_capabilities with this environmentId.",
      });
    }
    return { instanceId, model };
  });

  const place: RemoteDelegation["Service"]["place"] = Effect.fn("RemoteDelegation.place")(
    function* (scope, input, preferences) {
      const parent = yield* threads.getThreadRecords(scope.thread.threadId, []).pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("Unable to read the delegating thread for placement", { cause }),
        ),
        Effect.mapError(
          () =>
            new OrchestratorMcpFailure({
              code: "thread_not_found",
              message: "The calling thread was not found.",
            }),
        ),
      );
      const target = input.target ?? {};
      const inherited = parent.thread.modelSelection;
      const autoReview =
        input.role === "review" &&
        target.providerInstanceId === undefined &&
        target.driverKind === undefined &&
        target.model === undefined;
      const requestedInstance =
        target.providerInstanceId ??
        (target.driverKind === undefined && !autoReview ? inherited.instanceId : undefined);
      const authorDriver = autoReview
        ? (yield* providerRegistry.getProviders).find(
            (provider) => provider.instanceId === inherited.instanceId,
          )?.driver
        : undefined;
      const request = {
        providerInstanceId: requestedInstance,
        driverKind: target.driverKind,
        model: target.model,
        inheritedInstanceId: inherited.instanceId,
        inheritedModel: inherited.model,
      };
      const selected = new Map<
        EnvironmentId,
        { providerInstanceId: ProviderInstanceId; model: string }
      >();
      const reasons: string[] = [];
      let sawProviderWithoutUsableModel = false;
      const listed = yield* links.list.pipe(
        Effect.mapError(
          (error) =>
            new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: error.message,
            }),
        ),
      );
      const open = yield* projections.getOpenRemoteDelegatedTasks.pipe(
        Effect.orElseSucceed(() => []),
      );
      const openByEnvironment = new Map<string, number>();
      for (const task of open.slice(0, 200)) {
        const { task: read } = yield* readTask(task.parentThreadId, task.taskId).pipe(
          Effect.orElseSucceed(() => ({ task: undefined })),
        );
        const env = read?.remoteChild?.environmentId;
        if (env !== undefined) openByEnvironment.set(env, (openByEnvironment.get(env) ?? 0) + 1);
      }
      const candidates: Array<ComputeCandidate> = [];
      const eligible = listed.filter((link) => {
        if (link.environmentId === hereId) return false;
        const reason =
          machineWeight(preferences, link.environmentId) === 0
            ? "manual only"
            : link.status === "expired"
              ? "link expired"
              : link.status !== "reachable"
                ? "not answering"
                : link.access === "read-only"
                  ? "read-only link"
                  : undefined;
        if (reason) reasons.push(`${link.label} (${reason})`);
        return reason === undefined;
      });
      const reports = yield* Effect.forEach(
        eligible,
        (link) =>
          Effect.all(
            {
              machine: forwarding
                .call(scope, EnvironmentToolkit.tools.t3_environment_read, link.environmentId, {})
                .pipe(
                  Effect.timeout(LINKED_MACHINE_ANSWER_TIMEOUT),
                  Effect.option,
                  Effect.zipWith(Clock.currentTimeMillis, (value, receivedAtMs) => ({
                    value,
                    receivedAtMs,
                  })),
                ),
              capabilities: capabilitiesForSelection(scope, link.environmentId, request).pipe(
                Effect.timeout(LINKED_MACHINE_ANSWER_TIMEOUT),
                Effect.option,
              ),
            },
            { concurrency: 2 },
          ),
        { concurrency: 4 },
      );
      for (const [
        index,
        {
          machine: { value: machine, receivedAtMs },
          capabilities,
        },
      ] of reports.entries()) {
        const link = eligible[index]!;
        const environmentId = link.environmentId;
        const weight = machineWeight(preferences, environmentId);
        const openTasks = openByEnvironment.get(environmentId) ?? 0;
        const reported = Option.getOrUndefined(capabilities);
        if (!reported || reported.machine?.helpersHere !== "always") {
          reasons.push(`${link.label} (${reported ? "manual only" : "no provider response"})`);
          continue;
        }
        const policy = reported.machine;
        if (autoReview) {
          const offered = placementMachine(environmentId, link.label, reported);
          if (
            authorDriver === undefined ||
            !reviewerChoices(inherited.model, authorDriver, [offered]).some(
              (choice) => "instanceId" in selectPlacementProvider(reported.providers, choice),
            )
          ) {
            reasons.push(`${link.label} (no available reviewer from another model family)`);
            continue;
          }
        } else {
          const answer = selectPlacementProvider(reported.providers, request);
          if ("problem" in answer) {
            if (answer.hasRunnableAccount) sawProviderWithoutUsableModel = true;
            reasons.push(`${link.label} (${answer.problem})`);
            continue;
          }
          selected.set(environmentId, {
            providerInstanceId: answer.instanceId,
            model: answer.choice.model,
          });
        }
        const atCapacity = policy?.maxHelpers != null && policy.runningHelpers >= policy.maxHelpers;
        const read = Option.isSome(machine) ? machine.value.machine : undefined;
        candidates.push({
          environmentId,
          label: link.label,
          reachable: link.status === "reachable",
          cpuUsedPercent: read?.cpuUsedPercent ?? null,
          // Unknown machine load (an older peer) excludes nothing by itself;
          // the fleet decision treats a missing reading as stale/unknown.
          memoryAvailableGb: read?.memoryAvailableGb ?? null,
          memoryTotalGb: read?.memoryTotalGb ?? null,
          diskFreeGb: read?.diskFreeGb ?? null,
          sampleAgeMs: read?.sampleAgeMs ?? null,
          receivedAtMs,
          reserve: read?.reserve ?? null,
          cpuCount: read?.cpuCount ?? null,
          severePressure:
            policy?.load === "severe" ||
            read?.pressure.memory === "severe" ||
            read?.pressure.cpu === "severe" ||
            read?.pressure.io === "severe" ||
            read?.pressure.disk === "severe",
          weight,
          openTasks: Math.max(openTasks, policy?.runningHelpers ?? 0),
          hasProvider: true,
          enforcesJobClass: policy?.enforcesJobClass === true,
          loadGuardState: atCapacity ? "queueing" : read?.loadGuard?.state,
          queuedCount: read?.loadGuard?.queuedCount,
        });
      }
      const bypassResourceQueue = yield* threadBypassesResourceQueue(
        projections,
        scope.thread.threadId,
      );
      const decision = decideComputeEnvironment(candidates, {
        jobClass: target.jobClass ?? jobClassForRole(input.role),
        nowMs: yield* Clock.currentTimeMillis,
        bypassResourceQueue,
      });
      if (decision.type === "wait") {
        const needsModel =
          candidates.length === 0 && target.model === undefined && sawProviderWithoutUsableModel;
        return yield* new OrchestratorMcpFailure({
          code: needsModel ? "target_required" : "invalid_request",
          message: `No linked machine can take this task now. ${decision.reason}${reasons.length > 0 ? ` ${reasons.join(", ")}.` : ""} ${needsModel ? "Pass target.model from orchestrator_capabilities." : "Name target.environmentId to pin a machine yourself, or check the linked machines and their available models."}`,
        });
      }
      const picked = decision.candidate;
      return { environmentId: picked.environmentId, ...selected.get(picked.environmentId) };
    },
  );

  const CLOUD_ENVIRONMENT_ID = EnvironmentId.make("environment-cloud");
  /** How long one waiter (initial, retry, or post-restart recovery) follows a cloud run. */
  const CLOUD_WAIT_TIMEOUT_MS = 30 * 60_000;

  /**
   * One bounded waiter for a recorded cloud task: awaits its run (binding
   * the artifact to the recorded commit/profile when known) and completes
   * the task here. At most one waiter per task in this process; on timeout
   * the service cancels the run, so no waiter means no burning runner time.
   */
  const startCloudWaiter = Effect.fn("RemoteDelegation.startCloudWaiter")(function* (
    parentThreadId: ThreadId,
    taskId: NodeId,
    ref: CloudRunRef,
    repoDir: string,
    runUrl: string,
  ) {
    if (cloudWaiters.has(taskId) || Option.isNone(cloudSvc)) return;
    const cloud = cloudSvc.value;
    // Reserve this task's entry before forking, synchronously, so no second
    // attach can race in; the waiter below removes only its own entry.
    const entry: { interrupt: Effect.Effect<void> } = { interrupt: Effect.void };
    cloudWaiters.set(taskId, entry);
    const waiter = Effect.gen(function* () {
      const result = yield* cloud
        .awaitResult(ref.runId, {
          timeoutMs: CLOUD_WAIT_TIMEOUT_MS,
          repoDir,
          ...(ref.commit === undefined ? {} : { expectedCommit: ref.commit }),
          ...(ref.profile === undefined ? {} : { expectedProfile: ref.profile }),
        })
        .pipe(Effect.orElseSucceed(() => null));
      const text =
        result === null
          ? `Cloud run ${ref.runId} failed to report${runUrl === "" ? "" : ` (${runUrl})`}.`
          : `${result.summary}\nRun: ${result.url}`;
      yield* complete(
        parentThreadId,
        taskId,
        result?.conclusion === "success" ? "completed" : "failed",
        text,
        "ran-out",
      );
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (cloudWaiters.get(taskId) === entry) cloudWaiters.delete(taskId);
        }),
      ),
    );
    const fiber = yield* waiter.pipe(Effect.forkIn(followers));
    entry.interrupt = Fiber.interrupt(fiber).pipe(Effect.asVoid);
  });

  const delegateCloudImpl: RemoteDelegation["Service"]["delegateCloud"] = Effect.fn(
    "RemoteDelegation.delegateCloudImpl",
  )(function* (scope, input) {
    const fail = (message: string) =>
      new OrchestratorMcpFailure({ code: "orchestration_error", message });
    if (Option.isNone(cloudSvc) || Option.isNone(gitDriverSvc) || Option.isNone(digestSvc)) {
      return yield* fail("The cloud lane is not wired on this machine.");
    }
    const digest = digestSvc.value;
    const cloud = cloudSvc.value;
    const parent = yield* threads.getThreadRecords(scope.thread.threadId, ["runs"]).pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("Unable to read the delegating thread for a cloud run", { cause }),
      ),
      Effect.mapError(
        () =>
          new OrchestratorMcpFailure({
            code: "thread_not_found",
            message: "The calling thread was not found.",
          }),
      ),
    );
    const parentRun = parent.runs
      .filter(ThreadManagement.isActiveRun)
      .toSorted((left, right) => right.ordinal - left.ordinal)[0];
    if (
      parentRun === undefined ||
      parentRun.rootNodeId === null ||
      parentRun.providerInstanceId !== scope.thread.providerInstanceId
    ) {
      return yield* new OrchestratorMcpFailure({
        code: "parent_not_active",
        message: "Delegated tasks require an active run owned by this MCP provider session.",
      });
    }
    const localProject = yield* projects.getById(parent.thread.projectId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    );
    if (localProject === undefined) {
      return yield* fail("This thread's project was not found for a cloud run.");
    }
    const repoDir = yield* delegationCwd(localProject.workspaceRoot);
    const cwd =
      parent.thread.worktreePath === null
        ? repoDir
        : yield* delegationCwd(parent.thread.worktreePath);
    const base = yield* gitDriverSvc.value.resolveCommit({ cwd, revision: "HEAD" }).pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("Unable to resolve HEAD for a cloud run", { cause }),
      ),
      Effect.mapError(
        () =>
          new OrchestratorMcpFailure({
            code: "invalid_request",
            message:
              "A cloud run needs a committed base: this checkout has no commit to build. Commit first, then delegate with placement 'cloud'.",
          }),
      ),
    );
    const task = taskPrompt(input);
    const profile = CloudBuildService.cloudProfileForTask(task);
    // The logical request is named before anything reaches GitHub: a retry
    // with the same clientRequestId derives the same hashed request id
    // (no caller text leaves this machine) and finds the recorded task.
    const key = input.clientRequestId ?? (yield* random.uuidV4());
    const commandId = CommandId.make(
      `command:mcp:${encodeURIComponent(scope.requestNamespace)}:cloud-delegate:${encodeURIComponent(key)}`,
    );
    const requestId = cloudRequestIdFromDigest(
      yield* digest
        .digest(
          Digest.sha256,
          new TextEncoder().encode(`${scope.requestNamespace}\ncloud-delegate\n${key}`),
        )
        .pipe(
          Effect.map((bytes) => Hex.encode(bytes)),
          Effect.orElseSucceed(() => ""),
        ),
    );
    if (requestId === null) {
      return yield* fail("The cloud request id could not be computed here.");
    }
    const recordedTasks = yield* threads
      .getThreadRecords(scope.thread.threadId, ["subagents"])
      .pipe(Effect.orElseSucceed(() => null));
    const existing = recordedTasks?.subagents.find(
      (candidate) =>
        candidate.remoteChild?.environmentId === CLOUD_ENVIRONMENT_ID &&
        parseCloudComputeId(candidate.remoteChild.computeId)?.requestId === requestId,
    );
    if (existing !== undefined) {
      const ref = parseCloudComputeId(existing.remoteChild?.computeId);
      if (!cloudRefMatchesInputs(ref, base.commitSha, profile)) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message:
            "This clientRequestId was already used for a cloud run of a different commit or profile; use a new clientRequestId for different work.",
        });
      }
      if (existing.result === null && ref !== null) {
        yield* startCloudWaiter(scope.thread.threadId, existing.id, ref, repoDir, "");
      }
      return { taskId: existing.id };
    }
    // Fail closed before dispatch: the commit must already be pushed, and
    // the workflow at that commit must match the trusted default branch's
    // copy — that copy's digest is the pin the run verifies against.
    const prepared = yield* cloud
      .prepare({ repoDir, commit: base.commitSha })
      .pipe(
        Effect.mapError(
          (error) =>
            new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }),
        ),
      );
    const dispatched = yield* cloud
      .dispatch({
        repoDir,
        commit: base.commitSha,
        profile,
        workflowSha256: prepared.workflowSha256,
        requestId,
      })
      .pipe(
        Effect.mapError(
          (error) =>
            new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message }),
        ),
      );
    const recorded = yield* threads
      .dispatch({
        type: "delegated_task.remote.request",
        commandId,
        parentThreadId: scope.thread.threadId,
        parentRunId: parentRun.id,
        parentNodeId: parentRun.rootNodeId,
        task,
        ...(input.title === undefined ? {} : { title: input.title }),
        driver: ProviderDriverKind.make("remote"),
        modelSelection: parent.thread.modelSelection,
        remoteChild: {
          environmentId: CLOUD_ENVIRONMENT_ID,
          threadId: parent.thread.id,
          label: CloudBuildService.CLOUD_ENVIRONMENT_LABEL,
          title: input.title ?? parent.thread.title,
          computeId: cloudComputeId(dispatched.runId, base.commitSha, profile, requestId),
        },
        completionWake: input.mode === "wait" ? "settled_only" : "always",
      })
      .pipe(
        // A run nobody recorded is an orphan: cancel it, never leave it
        // burning runner time with no waiter.
        Effect.tapError(() => cloud.cancel(dispatched.runId, repoDir).pipe(Effect.ignore)),
        Effect.mapError(
          () =>
            new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: "Unable to record the cloud task.",
            }),
        ),
      );
    const taskEvent = recorded.storedEvents.find(
      (stored) => stored.event.type === "subagent.updated",
    );
    const taskId =
      taskEvent?.event.type === "subagent.updated"
        ? taskEvent.event.payload.id
        : yield* threads.getThreadRecords(scope.thread.threadId, ["subagents"]).pipe(
            Effect.map(
              ({ subagents }) =>
                subagents.find(
                  (candidate) =>
                    candidate.remoteChild?.environmentId === CLOUD_ENVIRONMENT_ID &&
                    parseCloudComputeId(candidate.remoteChild.computeId)?.runId ===
                      dispatched.runId,
                )?.id,
            ),
            Effect.orElseSucceed(() => undefined),
          );
    if (taskId === undefined) {
      yield* cloud.cancel(dispatched.runId, repoDir).pipe(Effect.ignore);
      return yield* fail("The cloud task was not recorded.");
    }
    yield* startCloudWaiter(
      scope.thread.threadId,
      taskId,
      {
        runId: dispatched.runId,
        commit: base.commitSha,
        profile,
        requestId,
      },
      repoDir,
      dispatched.url,
    );
    return { taskId };
  });

  // Serialize identical requests until their run is recorded. Followers must still validate their inputs.
  const delegateCloud: RemoteDelegation["Service"]["delegateCloud"] = Effect.fn(
    "RemoteDelegation.delegateCloud",
  )(function* (scope, input) {
    if (input.clientRequestId === undefined || Option.isNone(digestSvc)) {
      return yield* delegateCloudImpl(scope, input);
    }
    const digestHex = yield* digestSvc.value
      .digest(
        Digest.sha256,
        new TextEncoder().encode(
          `${scope.requestNamespace}\ncloud-delegate\n${input.clientRequestId}`,
        ),
      )
      .pipe(
        Effect.map((bytes) => Hex.encode(bytes)),
        Effect.orElseSucceed(() => ""),
      );
    const requestId = cloudRequestIdFromDigest(digestHex);
    if (requestId === null) return yield* delegateCloudImpl(scope, input);
    const running = cloudFlights.get(requestId);
    if (running !== undefined) {
      // Wait (bounded) for the leader to settle, then take the normal path:
      // its recorded-task check revalidates these inputs against the
      // recorded run, so a stale retry with different work is refused
      // there rather than handed the leader's task.
      yield* Deferred.await(running).pipe(
        Effect.asVoid,
        Effect.timeout("5 minutes"),
        Effect.tapError((cause) =>
          Effect.logWarning("The identical cloud request did not settle in time", { cause }),
        ),
        Effect.mapError(
          () =>
            new OrchestratorMcpFailure({
              code: "orchestration_error",
              message:
                "An identical cloud request did not produce a task; retry with the same clientRequestId.",
            }),
        ),
      );
      return yield* delegateCloudImpl(scope, input);
    }
    const flight = yield* Deferred.make<NodeId, OrchestratorMcpFailure>();
    cloudFlights.set(requestId, flight);
    return yield* delegateCloudImpl(scope, input).pipe(
      Effect.tap(({ taskId }) => Deferred.succeed(flight, taskId)),
      Effect.tapError((error) => Deferred.fail(flight, error)),
      Effect.ensuring(
        Effect.gen(function* () {
          if (cloudFlights.get(requestId) === flight) cloudFlights.delete(requestId);
          if (!(yield* Deferred.isDone(flight))) {
            yield* Deferred.fail(
              flight,
              new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: "The identical cloud request was interrupted before it recorded its task.",
              }),
            ).pipe(Effect.ignore);
          }
        }),
      ),
    );
  });

  const delegate: RemoteDelegation["Service"]["delegate"] = Effect.fn("RemoteDelegation.delegate")(
    function* (scope, input) {
      const parent = yield* threads.getThreadRecords(scope.thread.threadId, ["runs"]).pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("Unable to read the delegating thread", { cause }),
        ),
        Effect.mapError(
          () =>
            new OrchestratorMcpFailure({
              code: "thread_not_found",
              message: "The calling thread was not found.",
            }),
        ),
      );
      const activeRun = parent.runs
        .filter(ThreadManagement.isActiveRun)
        .toSorted((left, right) => right.ordinal - left.ordinal)[0];
      // A task the user starts from the app attaches to the parent's latest run when none is live.
      const parentRun =
        activeRun ??
        (scope.userInitiated === true
          ? parent.runs
              .filter((run) => run.status !== "rolled_back" && run.rootNodeId !== null)
              .toSorted((left, right) => right.ordinal - left.ordinal)[0]
          : undefined);
      // The run's provider is history for a user start: the composer's current provider
      // (the scope's) may have been switched since that run, and the task's own provider
      // is resolved from the target, not from the run it attaches to.
      if (
        parentRun === undefined ||
        parentRun.rootNodeId === null ||
        (scope.userInitiated !== true &&
          parentRun.providerInstanceId !== scope.thread.providerInstanceId)
      ) {
        return yield* new OrchestratorMcpFailure({
          code: "parent_not_active",
          message: "Delegated tasks require an active run owned by this MCP provider session.",
        });
      }
      const parentNodeId = parentRun.rootNodeId;
      const { target } = input;
      // A non-light job is sized against that machine's reserve on both sides;
      // an older build there admits it as light, so it must be refused here.
      const jobClass = target.jobClass ?? jobClassForRole(input.role);
      let jobClassOnWire: JobClass | undefined;
      if (jobClass !== "light") {
        const capabilities = yield* lookupCapabilities(scope, target.environmentId, {}).pipe(
          Effect.timeoutOption(LINKED_MACHINE_ANSWER_TIMEOUT),
        );
        if (Option.isNone(capabilities)) {
          return yield* new OrchestratorMcpFailure({
            code: "provider_unavailable",
            message: `The machine there did not answer, so Tess cannot confirm it holds a ${jobClass} job's reserve. Try again, or name a lighter task.`,
          });
        }
        if (capabilities.value.machine?.enforcesJobClass !== true) {
          return yield* new OrchestratorMcpFailure({
            code: "provider_unavailable",
            message: `The machine there runs a build that cannot hold reserves for ${jobClass} jobs. Update it, or run a lighter task there.`,
          });
        }
        jobClassOnWire = jobClass;
      }
      // A pinned instance and model are honored exactly. Driver-only
      // selections resolve advertised instances, with the parent's model
      // only on its own instance.
      const inherited = parent.thread.modelSelection;
      const { instanceId, model } =
        target.driverKind === undefined &&
        (target.model !== undefined ||
          (target.providerInstanceId ?? inherited.instanceId) === inherited.instanceId)
          ? {
              instanceId: target.providerInstanceId ?? inherited.instanceId,
              model: target.model ?? inherited.model,
            }
          : yield* resolveRemoteSelection(scope, target.environmentId, {
              driverKind: target.driverKind,
              providerInstanceId: target.providerInstanceId,
              model: target.model,
              inheritedInstanceId: inherited.instanceId,
              inheritedModel: inherited.model,
            });
      const inheritedOptions =
        instanceId === inherited.instanceId && model === inherited.model
          ? inherited.options
          : undefined;
      // Only full access may pick an agent's own mode there, and the other side cannot see
      // that this thread already runs in one. Below that the task starts in the agent's default.
      const options =
        target.options ??
        (inheritedOptions === undefined ||
        (parent.thread.runtimeMode === "full-access" &&
          (yield* links.get(target.environmentId).pipe(
            Effect.map((link) => Option.getOrUndefined(link)?.access === "full-access"),
            Effect.orElseSucceed(() => false),
          )))
          ? inheritedOptions
          : withoutAgentModePicks(
              inheritedOptions,
              providerOptionDescriptors(
                (yield* providerRegistry.getProviders).find(
                  (provider) => provider.instanceId === instanceId,
                ),
              ),
            ));
      // Modes asked for are checked against this thread. Omitted ones are left
      // to the other side, which inherits this thread's modes capped by the
      // link's access, so a narrower link still takes the task.
      const runtimeMode =
        input.runtimeMode === undefined || input.runtimeMode === "inherit"
          ? undefined
          : yield* resolveRuntimeMode(parent.thread.runtimeMode, input.runtimeMode);
      const interactionMode =
        input.interactionMode === undefined || input.interactionMode === "inherit"
          ? undefined
          : yield* resolveInteractionMode(parent.thread.interactionMode, input.interactionMode);
      const projectId = yield* resolveRemoteProject(
        scope,
        target.environmentId,
        parent.thread.projectId,
        target.projectId,
      );
      // One key for the launch there and the record here, so a retry finds both.
      // Both are scoped to the provider session, as every key a caller passes is:
      // the forwarder scopes the launch's, and the record's names it.
      const key = input.clientRequestId ?? (yield* random.uuidV4());
      const task = taskPrompt(input);
      const title = input.title ?? parent.thread.title;
      // Asked before the fork bundle uploads: a peer that cannot honor the
      // bypass must not pay for bytes it will refuse to run under.
      const bypassResourceQueue = yield* threadBypassesResourceQueue(
        projections,
        scope.thread.threadId,
      );
      if (bypassResourceQueue) {
        const targetCapabilities = yield* forwarding
          .call(scope, RemoteCapabilitiesTool, target.environmentId, {})
          .pipe(Effect.timeout(LINKED_MACHINE_ANSWER_TIMEOUT), Effect.option);
        if (
          Option.isNone(targetCapabilities) ||
          targetCapabilities.value.machine?.resourceBypass !== true
        ) {
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message:
              "The linked machine does not advertise support for bypassing the resource queue. Update it before delegating bypassed work there.",
          });
        }
      }
      // Fork out: bundle the exact base commit there; no commit (or unwired
      // compute pieces) keeps the shared checkout, as before.
      let computeFork: ComputeFork | undefined;
      if (Option.isSome(handoffGit) && Option.isSome(computeHttp) && Option.isSome(computeFs)) {
        const git = handoffGit.value;
        const httpClient = computeHttp.value;
        const fs = computeFs.value;
        const localProject = yield* projects.getById(parent.thread.projectId).pipe(
          Effect.map(Option.getOrUndefined),
          Effect.orElseSucceed(() => undefined),
        );
        const storedCwd = parent.thread.worktreePath ?? localProject?.workspaceRoot;
        if (storedCwd !== undefined) {
          const cwd = yield* delegationCwd(storedCwd);
          const computeId = key.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 64);
          // One bracket owns the temp bundle through packing and upload;
          // cleanup runs once, after the bytes have been read and sent.
          const packedUpload = yield* packAndUploadComputeFork({
            fs,
            pack: (tmpDir) =>
              git.packCommit({ cwd, name: computeId, outDir: tmpDir }).pipe(
                Effect.catchTags({ HandoffNotARepositoryError: () => Effect.succeed(null) }),
                Effect.mapError(
                  (error) =>
                    new OrchestratorMcpFailure({
                      code: "orchestration_error",
                      message: `Could not fork the task into ${target.environmentId}: ${error.message}`,
                    }),
                ),
              ),
            upload: Effect.fn("RemoteDelegation.uploadComputeFork")(function* (
              packed: PackedComputeCommit,
            ) {
              const prepared = yield* forwarding.call(
                scope,
                AttachmentToolkit.tools.t3_attachment_prepare_upload,
                target.environmentId,
                {
                  upload: {
                    type: "file",
                    name: `${computeId}.bundle`,
                    mimeType: "application/x-git-bundle",
                    sizeBytes: packed.bundleBytes,
                  },
                },
              );
              const resolved = yield* links.resolve(target.environmentId).pipe(
                Effect.mapError(
                  (error) =>
                    new OrchestratorMcpFailure({
                      code: "orchestration_error",
                      message: error.message,
                    }),
                ),
              );
              const bytes = yield* fs.readFile(packed.bundlePath).pipe(
                Effect.tapError((cause) =>
                  Effect.logWarning("Unable to read the fork bundle", { cause }),
                ),
                Effect.mapError(
                  () =>
                    new OrchestratorMcpFailure({
                      code: "orchestration_error",
                      message: "The fork bundle could not be read.",
                    }),
                ),
              );
              const response = yield* httpClient
                .execute(
                  HttpClientRequest.post(`${resolved.url}${prepared.relativeUrl}`).pipe(
                    HttpClientRequest.setBody(
                      HttpBody.uint8Array(bytes, "application/x-git-bundle"),
                    ),
                  ),
                )
                .pipe(
                  Effect.tapError((cause) =>
                    Effect.logWarning("The fork bundle upload transport failed", { cause }),
                  ),
                  Effect.mapError(
                    () =>
                      new OrchestratorMcpFailure({
                        code: "orchestration_error",
                        message: "The linked environment stopped answering mid-fork.",
                      }),
                  ),
                );
              if (response.status !== 204) {
                const detail = (yield* response.text.pipe(Effect.orElseSucceed(() => ""))).trim();
                return yield* new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: `The linked environment refused the fork bundle (HTTP ${response.status})${
                    detail === "" ? "." : `: ${detail.slice(0, 300)}`
                  }`,
                });
              }
              return prepared.attachmentId;
            }),
          });
          if (packedUpload !== undefined) {
            const slug =
              (yield* links.get(target.environmentId).pipe(
                Effect.map((link) => Option.getOrUndefined(link)?.label),
                Effect.orElseSucceed(() => undefined),
              ))
                ?.toLowerCase()
                .replace(/[^a-z0-9]+/g, "-")
                .replace(/^-+|-+$/g, "") || "remote";
            computeFork = {
              computeId,
              attachmentId: packedUpload.attachmentId,
              baseCommit: packedUpload.tip,
              baseBranch: packedUpload.branch,
              resultBranch: `remote/${slug}/${computeId.slice(0, 12)}`,
              baseRemoteUrl: packedUpload.baseRemoteUrl,
            };
          }
        }
      }
      if (computeFork !== undefined && Option.isSome(computeSvc)) {
        yield* computeSvc.value
          .registerDelegation({
            computeId: computeFork.computeId,
            environmentId: target.environmentId,
            resultBranch: computeFork.resultBranch,
            projectId: parent.thread.projectId,
          })
          .pipe(Effect.ignore);
      }
      const launchThere = forwarding.call(
        scope,
        ProjectToolkit.tools.t3_thread_launch,
        target.environmentId,
        {
          projectId,
          title,
          modelSelection: { instanceId, model, ...(options === undefined ? {} : { options }) },
          ...(runtimeMode === undefined ? {} : { runtimeMode }),
          ...(interactionMode === undefined ? {} : { interactionMode }),
          message: task,
          ...(jobClassOnWire === undefined ? {} : { jobClass: jobClassOnWire }),
          clientRequestId: `delegate:${scope.thread.threadId}:${key}`,
          // The thread there shows it is this thread's subagent, with a way back.
          // Its bypass grant starts as this thread's effective state and is
          // kept current by syncDelegatedBypass.
          delegatedFrom: {
            environmentId: hereId,
            threadId: parent.thread.id,
            title: parent.thread.title,
            ...(bypassResourceQueue ? { resourceBypass: true } : {}),
          },
          ...(computeFork === undefined ? {} : { computeFork }),
        },
      );
      // A lost reply after the launch landed there must not strand the child or duplicate
      // it: the same scoped key replays the one launch there, so re-ask once before failing.
      // Uninterruptible until the launch settles, so a caller going away in between cannot
      // leave a started child with no record here.
      const launched = yield* Effect.uninterruptibleMask((restore) =>
        restore(launchThere).pipe(
          Effect.catchIf(
            (error) => error.code === "orchestration_error",
            () => restore(launchThere),
          ),
        ),
      );
      const link = yield* links.get(target.environmentId).pipe(
        Effect.map(Option.getOrUndefined),
        Effect.orElseSucceed(() => undefined),
      );
      const commandId = remoteDelegateCommandId(scope.requestNamespace, key);
      const remoteChild: OrchestrationV2RemoteTaskChild = {
        environmentId: target.environmentId,
        threadId: launched.threadId,
        label: link?.label ?? target.environmentId,
        title,
        ...(launched.runId === null ? {} : { runId: launched.runId }),
        ...(computeFork === undefined
          ? {}
          : { computeId: computeFork.computeId, resultBranch: computeFork.resultBranch }),
      };
      // Nothing here follows a thread the task was never recorded for, so a record that
      // fails stops it there instead, uninterruptibly; a stop that cannot get through is
      // retried by a follower-scoped fiber until it lands (the key names the stop once).
      const stopUntracked = Effect.uninterruptible(
        stopThere(followScope(scope.thread, remoteChild), remoteChild, "stop").pipe(
          Effect.catch((error) =>
            Effect.logWarning("remote-delegation.record-stop-failed", {
              parentThreadId: scope.thread.threadId,
              remoteThreadId: remoteChild.threadId,
              cause: error,
            }).pipe(
              Effect.andThen(
                stopThere(followScope(scope.thread, remoteChild), remoteChild, "stop").pipe(
                  Effect.retry(followRetry),
                  Effect.ignoreCause({ log: true }),
                  Effect.forkIn(followers),
                ),
              ),
              Effect.asVoid,
            ),
          ),
          Effect.ignoreCause({ log: true }),
        ),
      );
      const recorded = yield* Effect.uninterruptible(
        threads
          .dispatch({
            type: "delegated_task.remote.request",
            commandId,
            parentThreadId: scope.thread.threadId,
            parentRunId: parentRun.id,
            parentNodeId,
            task,
            ...(input.title === undefined ? {} : { title: input.title }),
            // The driver runs there; this side only labels the task with it.
            driver: ProviderDriverKind.make("remote"),
            modelSelection: launched.modelSelection,
            remoteChild,
            completionWake: input.mode === "wait" ? "settled_only" : "always",
            ...(scope.userInitiated === true ? { userInitiated: true } : {}),
          })
          .pipe(
            // The cause goes to the log; the caller learns only that recording failed.
            Effect.tapError((cause) =>
              Effect.logWarning("remote-delegation.record-failed", {
                parentThreadId: scope.thread.threadId,
                cause,
              }),
            ),
            Effect.mapError(
              () =>
                new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: "Unable to record the delegated task.",
                }),
            ),
            Effect.tapError(() => stopUntracked),
          ),
      );
      const taskEvent = recorded.storedEvents.find(
        (stored) => stored.event.type === "subagent.updated",
      );
      const taskId =
        taskEvent?.event.type === "subagent.updated"
          ? taskEvent.event.payload.id
          : // A replayed request recorded the task the first time.
            yield* threads.getThreadRecords(scope.thread.threadId, ["subagents"]).pipe(
              Effect.map(
                ({ subagents }) =>
                  subagents.find((task) => task.remoteChild?.threadId === launched.threadId)?.id,
              ),
              Effect.orElseSucceed(() => undefined),
            );
      if (taskId === undefined) {
        yield* stopUntracked;
        return yield* new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: "The delegated task was not recorded.",
        });
      }
      yield* followOne(scope.thread.threadId, taskId).pipe(Effect.forkIn(followers));
      // The launch seeded the grant; this pushes it again in case another
      // delegating parent of the same remote thread already widened it.
      yield* syncDelegatedBypass().pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("remote-delegation.bypass-sync-failed", { cause }),
        ),
        Effect.forkIn(followers),
      );
      return { taskId };
    },
  );

  const followUp: RemoteDelegation["Service"]["followUp"] = Effect.fn("RemoteDelegation.followUp")(
    function* (scope, environmentId, request, sent) {
      // A steer joins a run that is already some task's, or no one's.
      if (scope.thread === undefined || (sent.delivery !== "started" && sent.delivery !== "queued"))
        return sent;
      const parentThreadId = scope.thread.threadId;
      const parent = yield* threads
        .getThreadRecords(parentThreadId, ["runs", "subagents"])
        .pipe(Effect.orElseSucceed(() => undefined));
      const isThere = (task: OrchestrationV2Subagent) =>
        task.remoteChild?.environmentId === environmentId &&
        task.remoteChild.threadId === sent.threadId;
      const finished = parent?.subagents.find((task) => isThere(task) && task.result !== null);
      // Bound as a follow-up here is: a background caller's foreground run may have ended.
      const parentRun = parent === undefined ? null : followUpOwnerRun(parent.runs);
      if (
        finished?.remoteChild === undefined ||
        finished.model === null ||
        parentRun === null ||
        parentRun.rootNodeId === null
      )
        return sent;
      // The message id there is the send's, so a retry that reached the same send records once.
      const commandId = CommandId.make(
        `command:remote-followup:${encodeURIComponent(parentThreadId)}:${encodeURIComponent(environmentId)}:${encodeURIComponent(sent.messageId)}`,
      );
      const recorded = yield* threads
        .dispatch({
          type: "delegated_task.remote.request",
          commandId,
          parentThreadId,
          parentRunId: parentRun.id,
          parentNodeId: parentRun.rootNodeId,
          task: request.message,
          ...(finished.title === null ? {} : { title: finished.title }),
          driver: finished.driver,
          modelSelection: { instanceId: finished.providerInstanceId, model: finished.model },
          remoteChild: {
            environmentId,
            threadId: sent.threadId,
            label: finished.remoteChild.label,
            runId: sent.runId,
          },
          ...(request.mode === "queue" || sent.delivery === "queued"
            ? { silentCompletion: true as const }
            : {}),
          completionWake: "always",
          ...(sent.delivery === "queued" ? { queued: true } : {}),
        })
        .pipe(
          Effect.tapError((cause) =>
            Effect.logWarning("remote-delegation.followup-record-failed", {
              parentThreadId,
              cause,
            }),
          ),
          Effect.mapError(
            () =>
              new OrchestratorMcpFailure({
                code: "orchestration_error",
                message:
                  request.clientRequestId === undefined
                    ? "The message was sent, but its task was not recorded; read the thread for its answer instead of sending it again."
                    : "The message was sent, but its task was not recorded; send it again with the same clientRequestId to record it.",
              }),
          ),
        );
      const taskEvent = recorded.storedEvents.find(
        (stored) => stored.event.type === "subagent.updated",
      );
      const taskId =
        taskEvent?.event.type === "subagent.updated"
          ? taskEvent.event.payload.id
          : // A replayed request recorded the task the first time.
            yield* threads.getThreadRecords(parentThreadId, ["subagents"]).pipe(
              Effect.map(
                ({ subagents }) =>
                  subagents.find((task) => isThere(task) && task.remoteChild?.runId === sent.runId)
                    ?.id,
              ),
              Effect.orElseSucceed(() => undefined),
            );
      if (taskId === undefined) return sent;
      yield* followOne(parentThreadId, taskId).pipe(Effect.forkIn(followers));
      // A follow-up can put this thread under a new delegating parent, whose
      // bypass joins the remote thread's grant.
      yield* syncDelegatedBypass().pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("remote-delegation.bypass-sync-failed", { cause }),
        ),
        Effect.forkIn(followers),
      );
      return { ...sent, taskId };
    },
  );

  /**
   * Completes `task` here with its thread there's final state. Each attempt is its own
   * command, so a failed one never blocks the next; a report refused because the task already
   * has its result (a cancel, a Stop or an earlier report) is done. `stoppedThere` records that
   * nothing is left to stop there, even on a task that already has its result.
   */
  const complete = Effect.fn("RemoteDelegation.complete")(function* (
    parentThreadId: ThreadId,
    taskId: NodeId,
    status: "completed" | "failed" | "cancelled" | "interrupted",
    result: string,
    stoppedThere: "ran-out" | "stopped" | undefined,
    stopCount?: number,
    executedModel?: string,
    foldedIntoRunId?: RunId,
    resultNotDelivered?: string,
  ) {
    const attempt = yield* random.uuidV4();
    yield* threads
      .dispatch({
        type: "delegated_task.remote.complete",
        commandId: CommandId.make(`command:remote-task-complete:${taskId}:${attempt}`),
        parentThreadId,
        taskId,
        status,
        result,
        ...(stoppedThere === undefined ? {} : { stoppedThere }),
        ...(stopCount === undefined ? {} : { stopCount }),
        ...(executedModel === undefined ? {} : { executedModel }),
        ...(foldedIntoRunId === undefined ? {} : { foldedIntoRunId }),
        ...(resultNotDelivered === undefined ? {} : { resultNotDelivered }),
      })
      .pipe(
        Effect.catch((error) =>
          readTask(parentThreadId, taskId).pipe(
            Effect.flatMap(({ task }) => (task?.result != null ? Effect.void : Effect.fail(error))),
          ),
        ),
      );
  });

  /**
   * How this environment reaches a task's thread there: as the parent
   * thread, under one namespace per parent, so a stop sent again after a
   * restart or a dropped route is recorded there once.
   */
  const followScope = (
    parent: { readonly threadId: ThreadId; readonly providerInstanceId: ProviderInstanceId },
    remote: OrchestrationV2RemoteTaskChild,
  ): ThreadScope => ({
    environmentId: hereId,
    requestNamespace: `remote-task:${parent.threadId}`,
    thread: {
      threadId: parent.threadId,
      providerSessionId: `remote-task:${remote.threadId}`,
      providerInstanceId: parent.providerInstanceId,
    },
    client: undefined,
    capabilities: new Set(["orchestration"]),
    issuedAt: 0,
  });

  // Republish on restart, then only when the union of the parents' grants changes.
  const pushedBypass = new Map<string, boolean>();

  const syncDelegatedBypass = Effect.fn("RemoteDelegation.syncDelegatedBypass")(function* () {
    const open = yield* projections.getOpenRemoteDelegatedTasks.pipe(
      Effect.orElseSucceed(() => []),
    );
    const groups = new Map<
      string,
      {
        readonly environmentId: EnvironmentId;
        readonly threadId: ThreadId;
        readonly scope: ThreadScope;
        readonly parents: Set<ThreadId>;
      }
    >();
    for (const { parentThreadId, taskId } of open) {
      const { thread, task } = yield* readTask(parentThreadId, taskId).pipe(
        Effect.orElseSucceed(() => ({ thread: undefined, task: undefined })),
      );
      const remote = task?.remoteChild;
      if (
        thread === undefined ||
        remote === undefined ||
        remote.environmentId === CLOUD_ENVIRONMENT_ID
      )
        continue;
      const key = `${remote.environmentId}${remote.threadId}`;
      let group = groups.get(key);
      if (group === undefined) {
        group = {
          environmentId: remote.environmentId,
          threadId: remote.threadId,
          scope: followScope(
            { threadId: parentThreadId, providerInstanceId: thread.providerInstanceId },
            remote,
          ),
          parents: new Set(),
        };
        groups.set(key, group);
      }
      group.parents.add(parentThreadId);
    }
    const effective = new Map<ThreadId, boolean>();
    yield* Effect.forEach(
      [...groups.entries()],
      ([key, group]) =>
        Effect.gen(function* () {
          let enabled = false;
          for (const parentThreadId of group.parents) {
            let bypass = effective.get(parentThreadId);
            if (bypass === undefined) {
              bypass = yield* threadBypassesResourceQueue(projections, parentThreadId);
              effective.set(parentThreadId, bypass);
            }
            enabled = enabled || bypass;
          }
          if (pushedBypass.get(key) === enabled) return;
          yield* forwarding
            .call(
              group.scope,
              ProjectToolkit.tools.t3_thread_delegated_bypass,
              group.environmentId,
              { threadId: group.threadId, enabled },
            )
            .pipe(
              Effect.tap(() => Effect.sync(() => pushedBypass.set(key, enabled))),
              Effect.catch((error) =>
                Effect.logWarning("remote-delegation.bypass-sync-failed", {
                  environmentId: group.environmentId,
                  threadId: group.threadId,
                  enabled,
                  cause: error,
                }),
              ),
            );
        }),
      { concurrency: 4, discard: true },
    );
    // A closed task's remote thread keeps no grant to update; forget it was told.
    for (const key of pushedBypass.keys()) {
      if (!groups.has(key)) pushedBypass.delete(key);
    }
  });

  /**
   * Stops the task's own thread there as its Stop button does: its running turn, queued
   * messages, pull request watches and delegated tasks. `key` names the stop (the follower
   * sends one, each cancel its own), and each is recorded there once however often it is sent.
   */
  const stopThere = (
    scope: ThreadScope,
    remote: OrchestrationV2RemoteTaskChild,
    key: string,
    reason?: string,
  ) =>
    forwarding
      .interruptThread(scope, remote.environmentId, {
        threadId: remote.threadId,
        stop: true,
        ...(reason === undefined ? {} : { reason }),
        clientRequestId: `${key}:${remote.threadId}`,
      })
      .pipe(Effect.asVoid);

  /**
   * Stops the task there. A follow-up whose run there is still queued shares the thread with
   * other runs, so only that run is cancelled, as is one too old to be listed that is not the
   * thread's active run; anything else is stopped as `stopThere` does.
   * A run whose status cannot be read fails the stop rather than stopping the whole thread.
   */
  const stopTaskThere = (
    scope: ThreadScope,
    remote: OrchestrationV2RemoteTaskChild,
    key: string,
    reason?: string,
  ) => {
    const runId = remote.runId;
    if (runId === undefined) return stopThere(scope, remote, key, reason);
    return forwarding
      .readThread(scope, remote.environmentId, {
        threadId: remote.threadId,
        limit: 1,
        runLimit: 50,
      })
      .pipe(
        Effect.map(
          (read) =>
            read.recentRuns.find((run) => run.runId === runId)?.status === "queued" ||
            (read.thread.activeRunId !== runId &&
              !read.recentRuns.some((run) => run.runId === runId)),
        ),
        Effect.flatMap((runScoped) =>
          runScoped
            ? forwarding
                .interruptThread(scope, remote.environmentId, {
                  threadId: remote.threadId,
                  runId,
                  ...(reason === undefined ? {} : { reason }),
                  clientRequestId: `${key}:${remote.threadId}`,
                })
                .pipe(Effect.asVoid)
            : stopThere(scope, remote, key, reason),
        ),
      );
  };

  /**
   * The last reply `runId` gave on the task's thread there, which is its
   * result, read whole however long it is. A failed run prefers its error
   * from the activity view over an earlier reply, without taking another run's.
   * Led by a note when its provider reported running another model than it asked for.
   */
  const lastReply = Effect.fn("RemoteDelegation.lastReply")(function* (
    scope: ThreadScope,
    remote: OrchestrationV2RemoteTaskChild,
    runId: RunId | null,
    failed = false,
    probeSuccess = true,
  ) {
    let reply: OrchestratorMcpThreadTimelineItem | undefined;
    let error: OrchestratorMcpThreadTimelineItem | undefined;
    // Linked peers read newest first without a cursor, so this scan runs forward. It starts
    // after position 0, the message that started the thread, which no run's reply can precede;
    // older peers refuse -1.
    let afterPosition = 0;
    let run: OrchestratorMcpThreadRun | undefined;
    let remainingItems = 0;
    let tailProbed = false;
    while (true) {
      const read = yield* forwarding.readThread(scope, remote.environmentId, {
        threadId: remote.threadId,
        view: failed ? "activity" : "messages",
        limit: 100,
        runLimit: 50,
        // Keep the first and expected final activity pages whole. A result on a
        // middle page then needs an extra text read after the scan.
        maxCharsPerItem: failed && remainingItems > 100 ? 1 : 20_000,
        afterPosition,
      });
      run ??= read.recentRuns.find((candidate) => candidate.runId === runId);
      reply =
        read.items.findLast(
          (item) => item.type === "assistant_message" && (runId === null || item.runId === runId),
        ) ?? reply;
      if (failed) {
        error =
          read.items.findLast(
            (item) => item.type === "error" && (runId === null || item.runId === runId),
          ) ?? error;
      }
      if (!read.hasMore || read.nextPosition === null) break;
      if (!failed && probeSuccess && !tailProbed) {
        tailProbed = true;
        const tailPosition = Math.floor((read.thread.itemCount - 1) / 100) * 100 - 1;
        if (tailPosition > read.nextPosition) {
          const tail = yield* forwarding.readThread(scope, remote.environmentId, {
            threadId: remote.threadId,
            view: "messages",
            limit: 100,
            maxCharsPerItem: 20_000,
            afterPosition: tailPosition,
          });
          const tailReply = tail.items.findLast(
            (item) => item.type === "assistant_message" && (runId === null || item.runId === runId),
          );
          if (!tail.hasMore && tailReply !== undefined) {
            reply = tailReply;
            break;
          }
        }
      }
      afterPosition = read.nextPosition;
      remainingItems = read.thread.itemCount - afterPosition - 1;
    }
    reply = error ?? reply;
    const executedModel = run?.executedModel ?? undefined;
    if (reply === undefined) return { text: undefined, executedModel };
    let text = reply.text ?? "";
    let textOffset = reply.textTruncated ? (reply.nextTextOffset ?? null) : null;
    while (textOffset !== null) {
      const rest = yield* forwarding.readThread(scope, remote.environmentId, {
        threadId: remote.threadId,
        itemId: reply.itemId,
        textOffset,
        maxCharsPerItem: 20_000,
        runLimit: 1,
      });
      const part = rest.items[0];
      if (part === undefined) break;
      text += part.text ?? "";
      textOffset = part.textTruncated ? (part.nextTextOffset ?? null) : null;
    }
    return {
      text: run === undefined ? text : withExecutedModelNote(text, run.model, run.executedModel),
      executedModel,
    };
  });

  /**
   * Why following a task can never succeed, if that is what `error` means.
   * The far side's message already says what was refused and what to do; a
   * link forgotten here only reads as a bad request, so it is named.
   */
  const finalReason = Effect.fn("RemoteDelegation.finalReason")(
    function* (parentThreadId: ThreadId, taskId: NodeId, error: OrchestratorMcpFailure) {
      if (isFinal(error)) return error.message;
      if (error.code !== "invalid_request") return undefined;
      const { task } = yield* readTask(parentThreadId, taskId);
      const environmentId = task?.remoteChild?.environmentId;
      if (environmentId === undefined) return error.message;
      const link = yield* links.get(environmentId);
      return Option.isSome(link) ? undefined : error.message;
    },
    Effect.orElseSucceed(() => undefined),
  );

  /** A task's thread there that ended without a reply. */
  const noReply = "(The thread in the linked environment ended without a reply.)";

  const isActiveParentRunStatus = (status: string) =>
    status === "preparing" || status === "starting" || status === "running";

  const readParentRunActive = (parentThreadId: ThreadId, runId: RunId) =>
    threads.getThreadRecords(parentThreadId, ["runs"], { runIds: [runId] }).pipe(
      Effect.retry(followRetry),
      Effect.map(({ runs }) =>
        runs.some((run) => run.id === runId && isActiveParentRunStatus(run.status)),
      ),
    );

  /** Mirrors a linked task's safe pending question or approval summary here and wakes its parent where local semantics do. */
  const syncRequests = Effect.fn("RemoteDelegation.syncRequests")(function* (
    parentThreadId: ThreadId,
    taskId: NodeId,
    state: FollowQuestionState,
    snapshot: PendingRequestSnapshot,
  ) {
    const { thread, task } = yield* readTask(parentThreadId, taskId);
    const remote = task?.remoteChild;
    if (task === undefined || remote === undefined) {
      state.pending.clear();
      state.delivered.clear();
      return;
    }
    const terminal = task.result !== null || isTerminal(task.status);
    const existingById = new Map<RuntimeRequestId, OrchestrationV2PendingRuntimeRequestSummary>();
    for (const request of pendingRequestsOf(remote)) existingById.set(request.id, request);
    for (const [requestId, request] of state.pending) existingById.set(requestId, request);
    const summaries = pendingRequestsOfSnapshot(
      snapshot,
      existingById,
      DateTime.makeUnsafe(thread.createdAt),
    );
    const nextIds = new Set(summaries.map((request) => request.id));
    const removedIds = [...state.pending.keys()].filter(
      (requestId) => terminal || !nextIds.has(requestId),
    );
    const removedQueued: Array<{
      readonly ids: ReturnType<typeof remoteQuestionIds>;
      readonly runId: RunId;
    }> = [];
    for (const requestId of removedIds) {
      const ids = remoteQuestionIds({
        parentThreadId,
        environmentId: remote.environmentId,
        threadId: remote.threadId,
        taskId,
        requestId,
      });
      const messageId = MessageId.make(ids.messageId);
      const { runs } = yield* threads
        .getThreadRecords(parentThreadId, ["runs"], { runForMessageId: messageId })
        .pipe(Effect.retry(followRetry));
      const queued = runs.find((run) => run.status === "queued" && run.userMessageId === messageId);
      if (queued !== undefined) removedQueued.push({ ids, runId: queued.id });
    }
    const nextRequests = terminal ? [] : summaries;
    const primary = primaryPendingRequest(nextRequests);
    let parentActive = false;
    if (
      pendingRequestsNeedParentRead(
        summaries,
        state.delivered,
        task.completionWake,
        terminal,
        task.runId !== null,
      ) &&
      task.runId !== null
    ) {
      parentActive = yield* readParentRunActive(parentThreadId, task.runId);
    }

    for (const queued of removedQueued) {
      yield* threads.dispatch({
        type: "queued-run.cancel",
        commandId: CommandId.make(queued.ids.cancelCommandId),
        threadId: parentThreadId,
        runId: queued.runId,
      });
    }
    if (
      !samePendingRequests(pendingRequestsOf(remote), nextRequests) ||
      !samePendingRequestSummary(remote.pendingRuntimeRequest, primary)
    ) {
      yield* threads.dispatch({
        type: "delegated_task.remote.pending",
        commandId: CommandId.make(`command:remote-task-pending:${yield* random.uuidV4()}`),
        parentThreadId,
        taskId,
        pendingRuntimeRequest: primary ?? null,
        pendingRuntimeRequests: nextRequests,
      });
    }

    // Re-read after committing pending state: a parent may settle or the task
    // may end between the active-run read and the pending write, and the reactor
    // may already have missed this snapshot.
    const current = yield* readTask(parentThreadId, taskId);
    const currentRemote = current.task?.remoteChild;
    if (current.task === undefined || currentRemote === undefined) {
      state.pending.clear();
      state.delivered.clear();
      return;
    }
    if (current.task.result !== null || isTerminal(current.task.status)) {
      if (
        currentRemote.pendingRuntimeRequest !== undefined ||
        pendingRequestsOf(currentRemote).length > 0
      ) {
        yield* threads.dispatch({
          type: "delegated_task.remote.pending",
          commandId: CommandId.make(`command:remote-task-pending:${yield* random.uuidV4()}`),
          parentThreadId,
          taskId,
          pendingRuntimeRequest: null,
          pendingRuntimeRequests: [],
        });
      }
      state.pending.clear();
      state.delivered.clear();
      return;
    }
    if (
      parentActive &&
      current.task.runId !== null &&
      pendingRequestsNeedParentRead(
        summaries,
        state.delivered,
        current.task.completionWake,
        false,
        true,
      )
    ) {
      parentActive = yield* readParentRunActive(parentThreadId, current.task.runId);
    }
    const archived = thread.archivedAt !== null || thread.deletedAt !== null;
    const wakeable = wakeablePendingQuestions(
      summaries,
      state.delivered,
      current.task.completionWake,
      parentActive,
      false,
    );
    const existingMessages = new Set<RuntimeRequestId>();
    for (const request of wakeable) {
      if (archived) continue;
      const ids = remoteQuestionIds({
        parentThreadId,
        environmentId: currentRemote.environmentId,
        threadId: currentRemote.threadId,
        taskId,
        requestId: request.id,
      });
      const { messages } = yield* threads
        .getThreadRecords(parentThreadId, ["messages"], {
          messageIds: [MessageId.make(ids.messageId)],
        })
        .pipe(Effect.retry(followRetry));
      if (messages.length > 0) existingMessages.add(request.id);
    }

    const wakeableIds = new Set(wakeable.map((request) => request.id));
    const markedDelivered = deliveredPendingIdsAfterSync(
      summaries,
      state.delivered,
      wakeableIds,
      archived,
      existingMessages,
    );
    for (const request of wakeable) {
      if (existingMessages.has(request.id)) continue;
      const ids = remoteQuestionIds({
        parentThreadId,
        environmentId: currentRemote.environmentId,
        threadId: currentRemote.threadId,
        taskId,
        requestId: request.id,
      });
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(ids.commandId),
        threadId: parentThreadId,
        messageId: MessageId.make(ids.messageId),
        text: remoteQuestionNotice(
          taskId,
          currentRemote.environmentId,
          currentRemote.threadId,
          request.id,
          request.blocking !== false,
        ),
        notification: {
          source: {
            kind: "delegated_task",
            taskIds: [taskId],
            remoteChild: remoteChildWithoutPendingRequests(currentRemote),
          },
          ...(current.task.runId === null ? {} : { sourceRunId: current.task.runId }),
          outcome: "updated",
          summary: remoteQuestionSummary(current.task),
        },
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });
    }
    for (const requestId of removedIds) {
      state.pending.delete(requestId);
      state.delivered.delete(requestId);
    }
    if (terminal) {
      state.pending.clear();
      state.delivered.clear();
      return;
    }
    state.pending.clear();
    for (const request of summaries) state.pending.set(request.id, request);
    for (const requestId of markedDelivered) state.delivered.add(requestId);
  });

  /**
   * Waits for the task's run there to end, completes the task here, and stops it there if it
   * ended here first. A revoked, expired or forgotten link, or a thread or run gone there,
   * fails the task with nothing left to stop; repeated defects here fail it too. Anything else
   * (the other machine asleep, a dropped route) is retried with back-off, and so is completing.
   */
  const follow = (
    parentThreadId: ThreadId,
    taskId: NodeId,
    state: FollowQuestionState,
    recovery?: { pending: boolean },
  ): Effect.Effect<void> =>
    Effect.suspend(() => {
      let defects = 0;
      const noDefect = Effect.sync(() => {
        defects = 0;
      });
      return followOnce(parentThreadId, taskId, state, recovery).pipe(
        Effect.tap(noDefect),
        // `false` means it is still running there: follow again straight away.
        Effect.repeat({ while: (done) => !done }),
        Effect.catchTags({
          OrchestratorMcpFailure: Effect.fn("RemoteDelegation.followFailed")(function* (error) {
            const reason = yield* finalReason(parentThreadId, taskId, error);
            if (reason === undefined) return yield* error;
            // Gone there, or no link to reach it by: nothing left to stop there.
            const { task } = yield* readTask(parentThreadId, taskId);
            const stopCount = task?.remoteChild?.stopCount;
            yield* complete(parentThreadId, taskId, "failed", reason, "stopped", stopCount);
          }),
        }),
        Effect.tapError(() => noDefect),
        Effect.tapDefect(() =>
          Effect.sync(() => {
            defects += 1;
          }),
        ),
        failOnDefect,
        Effect.retry({ schedule: followRetry, while: () => defects < FOLLOW_MAX_DEFECTS }),
        Effect.catch(
          Effect.fn("RemoteDelegation.followGaveUp")(
            function* () {
              const { task } = yield* readTask(parentThreadId, taskId);
              const remote = task?.remoteChild;
              // A task with its result keeps it; completing it again would owe another stop there.
              if (remote === undefined || task?.result !== null) return;
              const result = `Following the thread ${remote.threadId} in ${remote.label} failed repeatedly, so it may still run there (task_cancel stops it).`;
              yield* complete(parentThreadId, taskId, "failed", result, undefined);
            },
            failOnDefect,
            Effect.retry(followRetry),
          ),
        ),
        Effect.andThen(() =>
          syncRequests(parentThreadId, taskId, state, { kind: "requests", requests: [] }).pipe(
            failOnDefect,
            Effect.retry(followRetry),
          ),
        ),
        Effect.ignoreCause({ log: true }),
      );
    });

  /**
   * One wait on the task's thread there; true once the task here is done.
   * A task completed here first (cancelled, or its parent stopped) is
   * stopped there, and done once that stop is recorded here.
   */
  /**
   * A forked task's result note once it has landed here: nudge the remote
   * outbox, or pull the pending result over this machine's link to the worker
   * and land it here when the worker cannot deliver back. Only transport
   * failures are retried; permanent failures and discards end the task.
   */
  const computeLandNote = Effect.fn("RemoteDelegation.computeLandNote")(function* (
    scope: ThreadScope,
    remote: OrchestrationV2RemoteTaskChild,
    text: string,
    startedAt: DateTime.DateTime | null,
    parentProjectId: ProjectId,
  ) {
    if (remote.computeId === undefined || Option.isNone(computeSvc)) {
      return { text, notDelivered: undefined };
    }
    const resultId = remote.computeId;
    const landedNow = () =>
      computeSvc.value.landed(resultId).pipe(Effect.orElseSucceed(() => null));
    const note = (branch: string) =>
      `${text}\n\nLanded on this machine as ${branch} (from ${remote.label}).`;
    // The run there finished; only bringing its result back failed. That is a
    // delivery state on the task, never the run's status.
    const notDeliveredNote = (detail: string) => {
      computePullMisses.delete(resultId);
      return {
        text: `${text}\n\n${detail}`,
        notDelivered: detail,
      };
    };
    const valid = (record: Option.Option<ComputeLandedResult> | null) =>
      record !== null &&
      Option.isSome(record) &&
      record.value.branch === remote.resultBranch &&
      record.value.senderEnvironmentId === remote.environmentId
        ? record.value
        : null;
    const ageMs =
      startedAt === null
        ? 0
        : DateTime.toEpochMillis(yield* DateTime.now) - DateTime.toEpochMillis(startedAt);
    const tooOldNote = () => {
      computePullMisses.delete(resultId);
      const detail = `The result from ${remote.label} did not land within a day; it remains pending in that machine's outbox (t3_compute_outbox_list there) until it lands or is discarded.`;
      return {
        text: `${text}\n\n${detail}`,
        notDelivered: detail,
      };
    };
    const retryableFailure = (error: OrchestratorMcpFailure) =>
      Effect.suspend(() =>
        ageMs > 24 * 60 * 60 * 1000 ? Effect.succeed(tooOldNote()) : Effect.fail(error),
      );
    const first = valid(yield* landedNow());
    if (first !== null) {
      yield* computeSvc.value.deleteLanded(resultId).pipe(Effect.ignore);
      return { text: note(first.branch), notDelivered: undefined };
    }
    const nudged = yield* forwarding
      .call(scope, ProjectToolkit.tools.t3_compute_outbox_retry, remote.environmentId, {
        resultId,
      })
      .pipe(Effect.option);
    const second = valid(yield* landedNow());
    if (
      Option.isSome(nudged) &&
      nudged.value.error === ComputeService.changedResultMessage(resultId)
    ) {
      if (second !== null) yield* computeSvc.value.deleteLanded(resultId).pipe(Effect.ignore);
      return yield* retryableFailure(
        new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: nudged.value.error,
        }),
      );
    }
    if (second !== null) {
      yield* computeSvc.value.deleteLanded(resultId).pipe(Effect.ignore);
      return { text: note(second.branch), notDelivered: undefined };
    }
    if (Option.isSome(nudged)) {
      if (nudged.value.delivered && nudged.value.branch === remote.resultBranch) {
        yield* computeSvc.value.deleteLanded(resultId).pipe(Effect.ignore);
        return { text: note(nudged.value.branch), notDelivered: undefined };
      }
      if (nudged.value.error?.startsWith("Discarded result")) {
        return {
          text: `${text}\n\nThe result in ${remote.label} was discarded before it could land here.`,
          notDelivered: undefined,
        };
      }
      if (nudged.value.error?.startsWith("Expired result")) {
        return {
          text: `${text}\n\nThe result in ${remote.label} expired in its outbox before it could land here.`,
          notDelivered: undefined,
        };
      }
    }
    const transientFailure = (error: OrchestratorMcpFailure) =>
      error.code === "orchestration_error" &&
      !error.message.startsWith("The result bundle could not be read.") &&
      !error.message.startsWith("The compute outbox is not available on this machine.");

    const delegation = yield* computeSvc.value
      .delegationById(resultId)
      .pipe(Effect.orElseSucceed(() => Option.none<ComputeService.DelegatedComputeRecord>()));
    if (Option.isNone(delegation)) {
      return notDeliveredNote(
        `This machine has no delegation record for compute result ${resultId}, so it could not be pulled from ${remote.label}.`,
      );
    }
    if (
      delegation.value.environmentId !== remote.environmentId ||
      delegation.value.resultBranch !== remote.resultBranch
    ) {
      return notDeliveredNote(
        `The delegation record for compute result ${resultId} does not match the task from ${remote.label}, so it was not pulled.`,
      );
    }
    const branch = delegation.value.resultBranch;
    if (!branch.startsWith("remote/")) {
      return notDeliveredNote(
        `Compute result ${resultId} names branch ${branch}, which is not a remote/… branch this machine can land on.`,
      );
    }
    if (Option.isNone(computeFs)) {
      return notDeliveredNote(
        `This machine cannot pull compute result ${resultId} from ${remote.label} because its file system is not wired.`,
      );
    }
    const fs = computeFs.value;
    const project = yield* projects.getById(parentProjectId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    );
    if (project === undefined) {
      return notDeliveredNote(
        `This machine no longer has the project for compute result ${resultId}, so it was not pulled from ${remote.label}; the result remains in that machine's outbox (t3_compute_outbox_list there).`,
      );
    }
    const reachableRepo = yield* delegationCwd(project.workspaceRoot).pipe(
      Effect.map((path) => ({ ok: true as const, path })),
      Effect.catch((error) => Effect.succeed({ ok: false as const, detail: error.message })),
    );
    if (!reachableRepo.ok) {
      return notDeliveredNote(
        `The project for compute result ${resultId} cannot be reached: ${reachableRepo.detail}`,
      );
    }
    const repoRoot = reachableRepo.path;

    const chunks: Array<Uint8Array> = [];
    let entry: ComputeOutboxEntry | undefined;
    let offset = 0;
    let bundleBytes = 0;
    while (true) {
      const pulledCall = yield* forwarding
        .call(scope, ProjectToolkit.tools.t3_compute_outbox_pull, remote.environmentId, {
          resultId,
          offset,
        })
        .pipe(Effect.result);
      if (Result.isFailure(pulledCall)) {
        if (transientFailure(pulledCall.failure)) {
          return yield* retryableFailure(pulledCall.failure);
        }
        if (pulledCall.failure.message.startsWith("No pending result")) {
          const misses = (computePullMisses.get(resultId) ?? 0) + 1;
          if (misses < 3) {
            computePullMisses.set(resultId, misses);
            return yield* retryableFailure(pulledCall.failure);
          }
        }
        return notDeliveredNote(
          `Pulling compute result ${resultId} from ${remote.label} failed: ${pulledCall.failure.message}`,
        );
      }
      const pulled = pulledCall.success;
      if (pulled.resultId !== resultId || pulled.entry.resultId !== resultId) {
        return notDeliveredNote(
          `Pulling compute result ${resultId} from ${remote.label} returned another result.`,
        );
      }
      if (pulled.offset !== offset) {
        return notDeliveredNote(
          `Pulling compute result ${resultId} from ${remote.label} returned chunk offset ${pulled.offset} instead of ${offset}.`,
        );
      }
      if (entry === undefined) {
        if (
          pulled.entry.hostEnvironmentId !== hereId ||
          pulled.entry.threadId !== remote.threadId ||
          pulled.entry.resultBranch !== branch
        ) {
          return notDeliveredNote(
            `The compute result ${resultId} in ${remote.label} does not match this task's host, thread, or result branch, so it was not pulled.`,
          );
        }
        if (pulled.entry.empty === true) {
          // Advice-only work changed nothing, so there is no code to land
          // wherever this machine's projects stand. Acknowledge it away.
          computePullMisses.delete(resultId);
          const acked = yield* forwarding
            .call(scope, ProjectToolkit.tools.t3_compute_outbox_ack, remote.environmentId, {
              resultId,
              ...(pulled.entry.revision === undefined
                ? {}
                : { revision: pulled.entry.revision, snapshot: pulled.entry.snapshot }),
            })
            .pipe(Effect.result);
          // An ack refused as changed means a newer revision replaced this
          // one, and the follower must re-pull it; any other ack failure is
          // retried the same way rather than reported as delivered.
          if (Result.isFailure(acked)) {
            return yield* retryableFailure(acked.failure);
          }
          return {
            text: `${text}\n\nThe result from ${remote.label} had no changes to bring back, so nothing was landed.`,
            notDelivered: undefined,
          };
        }
        const repositoryKey = pulled.entry.repositoryKey;
        // Prefer the resolver's cached view over project.repositoryIdentity so a
        // stale positive (changed origin) cannot route a sibling fork's result;
        // refresh only on a mismatch to rescue a stale cache missing the origin.
        let resolved =
          repositoryKey === null
            ? null
            : yield* repositoryIdentities.resolve(repoRoot).pipe(Effect.orElseSucceed(() => null));
        if (
          repositoryKey !== null &&
          (resolved === null || !repositoryIdentityNamesKey(resolved, repositoryKey))
        ) {
          resolved = yield* repositoryIdentities
            .resolve(repoRoot, { refresh: true })
            .pipe(Effect.orElseSucceed(() => null));
        } else if (repositoryKey !== null) {
          resolved = yield* repositoryIdentities
            .resolve(repoRoot, { localOnly: true })
            .pipe(Effect.orElseSucceed(() => null));
        }
        const namesRepository =
          repositoryKey !== null &&
          resolved !== null &&
          repositoryIdentityNamesKey(resolved, repositoryKey);
        if (repositoryKey === null || !namesRepository) {
          return notDeliveredNote(
            pulled.entry.repositoryKey === null
              ? `The compute result ${resultId} in ${remote.label} names no repository, so it was not pulled; it remains in that machine's outbox.`
              : `No project here has this repository (${pulled.entry.repositoryKey}), so compute result ${resultId} was not pulled; it remains in ${remote.label}'s outbox.`,
          );
        }
        entry = pulled.entry;
        bundleBytes = pulled.bundleBytes;
      } else if (
        pulled.entry.revision !== entry.revision ||
        pulled.entry.snapshot !== entry.snapshot ||
        pulled.entry.tip !== entry.tip ||
        pulled.entry.resultBranch !== entry.resultBranch ||
        pulled.bundleBytes !== bundleBytes
      ) {
        return yield* retryableFailure(
          new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: `The compute result ${resultId} from ${remote.label} changed while it was being pulled; trying again.`,
          }),
        );
      }
      const expectedChunk = pulled.nextOffset - offset;
      if (!Number.isInteger(expectedChunk) || expectedChunk < 0) {
        return notDeliveredNote(
          `Pulling compute result ${resultId} from ${remote.label} returned an invalid chunk range.`,
        );
      }
      const decoded = Base64.decode(pulled.chunkBase64);
      if (Result.isFailure(decoded) || decoded.success.byteLength !== expectedChunk) {
        return notDeliveredNote(
          `Pulling compute result ${resultId} from ${remote.label} returned an unreadable bundle chunk.`,
        );
      }
      chunks.push(decoded.success);
      if (pulled.complete) {
        if (pulled.nextOffset !== bundleBytes || pulled.nextOffset !== pulled.bundleBytes) {
          return notDeliveredNote(
            `Pulling compute result ${resultId} from ${remote.label} ended before its bundle was complete.`,
          );
        }
        break;
      }
      if (pulled.nextOffset <= offset) {
        return notDeliveredNote(
          `Pulling compute result ${resultId} from ${remote.label} made no progress through its bundle.`,
        );
      }
      offset = pulled.nextOffset;
    }
    const metadata = entry;
    if (metadata === undefined) {
      return notDeliveredNote(
        `Pulling compute result ${resultId} from ${remote.label} returned no metadata.`,
      );
    }
    const bytes = new Uint8Array(bundleBytes);
    let writtenBytes = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, writtenBytes);
      writtenBytes += chunk.byteLength;
    }
    const landed = yield* Effect.scoped(
      Effect.gen(function* () {
        const temp = yield* fs
          .makeTempFileScoped({ prefix: "t3-compute-pull-", suffix: ".bundle" })
          .pipe(Effect.result);
        if (Result.isFailure(temp)) {
          return {
            ok: false as const,
            detail: "This machine could not create a temporary file for the compute result bundle.",
          };
        }
        const wroteTemp = yield* fs.writeFile(temp.success, bytes).pipe(Effect.result);
        if (Result.isFailure(wroteTemp)) {
          return {
            ok: false as const,
            detail: "This machine could not write the compute result bundle to a temporary file.",
          };
        }
        const result = yield* computeSvc.value
          .landOnHost({
            repoRoot,
            bundlePath: temp.success,
            resultId,
            branch,
            tip: metadata.tip,
            snapshot: metadata.snapshot,
            status: metadata.status,
            summary: metadata.summary,
            senderEnvironmentId: remote.environmentId,
          })
          .pipe(Effect.result);
        if (Result.isFailure(result)) {
          return {
            ok: false as const,
            detail: `Could not land compute result ${resultId} on ${branch}: ${result.failure.message}`,
          };
        }
        return { ok: true as const, branch: result.success.branch };
      }),
    );
    if (!landed.ok) return notDeliveredNote(landed.detail);
    computePullMisses.delete(resultId);
    yield* computeSvc.value.deleteLanded(resultId).pipe(Effect.ignore);
    const acked = yield* forwarding
      .call(scope, ProjectToolkit.tools.t3_compute_outbox_ack, remote.environmentId, {
        resultId,
        ...(metadata.revision === undefined
          ? {}
          : { revision: metadata.revision, snapshot: metadata.snapshot }),
      })
      .pipe(Effect.result);
    if (Result.isFailure(acked)) {
      // A missing receipt can be harmless. An explicit newer revision needs
      // another pull before this task can be marked complete.
      if (
        acked.failure.code === "orchestration_error" &&
        acked.failure.message.includes(ComputeService.changedResultMessage(resultId))
      ) {
        return yield* retryableFailure(acked.failure);
      }
      yield* Effect.logWarning("compute outbox ack failed after pulling and landing the result", {
        resultId,
        error: acked.failure.message,
      });
    }
    return { text: note(landed.branch), notDelivered: undefined };
  });

  const followOnce = Effect.fn("RemoteDelegation.followOnce")(function* (
    parentThreadId: ThreadId,
    taskId: NodeId,
    state: FollowQuestionState,
    recovery?: { pending: boolean },
  ) {
    const sequence = yield* threads.getThreadEventSequence(parentThreadId);
    const { thread, task } = yield* readTask(parentThreadId, taskId);
    if (task?.remoteChild === undefined) return true;
    const remote = task.remoteChild;
    // A cloud task has no thread on a linked machine to follow: re-attach
    // one bounded waiter from the recorded run metadata (this is also the
    // post-restart recovery path `start` reaches), or cancel its run when
    // it already ended here and a stop is still owed.
    if (remote.environmentId === CLOUD_ENVIRONMENT_ID) {
      const ref = parseCloudComputeId(remote.computeId);
      if (ref === null || Option.isNone(cloudSvc)) {
        yield* complete(
          parentThreadId,
          taskId,
          "failed",
          "This cloud task's recorded GitHub run could not be read back, so it was not followed further.",
          "ran-out",
        );
        return true;
      }
      const cloud = cloudSvc.value;
      const project = yield* projects.getById(thread.projectId).pipe(
        Effect.map(Option.getOrUndefined),
        Effect.orElseSucceed(() => undefined),
      );
      const repoDir =
        project === undefined
          ? ""
          : yield* delegationCwd(project.workspaceRoot).pipe(Effect.orElseSucceed(() => ""));
      if (task.result !== null) {
        if (
          remote.stoppedThere === false ||
          ((task.status === "cancelled" || task.status === "interrupted") &&
            remote.stoppedThere !== true)
        ) {
          if (repoDir !== "") {
            yield* cloud.cancel(ref.runId, repoDir).pipe(
              Effect.mapError(
                (error) =>
                  new OrchestratorMcpFailure({
                    code: "orchestration_error",
                    message: error.message,
                  }),
              ),
            );
          }
          yield* complete(
            parentThreadId,
            taskId,
            terminalStatus(task.status),
            task.result,
            "stopped",
            remote.stopCount,
          );
          return yield* settled(parentThreadId, taskId);
        }
        return true;
      }
      if (repoDir === "") {
        yield* complete(
          parentThreadId,
          taskId,
          "failed",
          `This cloud task's project could not be read here, so its GitHub run ${ref.runId} was not followed or cancelled from this machine.`,
          undefined,
        );
        return true;
      }
      yield* startCloudWaiter(parentThreadId, taskId, ref, repoDir, "");
      return true;
    }
    const scope = followScope(
      { threadId: parentThreadId, providerInstanceId: thread.providerInstanceId },
      remote,
    );
    // Ended here, maybe while this follower backed off from an unreachable
    // machine or before a restart: it still has to be stopped there. So
    // does one its parent here was stopped after, for what followed there.
    if (task.result !== null) {
      if (
        remote.stoppedThere === false ||
        ((task.status === "cancelled" || task.status === "interrupted") &&
          remote.stoppedThere !== true)
      ) {
        const count = remote.stopCount === undefined ? "stop" : `stop-${remote.stopCount}`;
        // Named for its run too: a follow-up task shares the thread there and counts its own stops.
        const key = remote.runId === undefined ? count : `${count}:${remote.runId}`;
        yield* stopTaskThere(scope, remote, key).pipe(
          // Its thread there now runs above what this side may touch, say
          // because the parent here was lowered since; no retry changes that.
          Effect.catchIf(isModeRefusal, (error) =>
            Effect.logWarning("A linked environment refused to stop a delegated task", {
              taskId,
              reason: error.message,
            }),
          ),
        );
        yield* complete(
          parentThreadId,
          taskId,
          terminalStatus(task.status),
          task.result,
          "stopped",
          remote.stopCount,
        );
        return yield* settled(parentThreadId, taskId);
      }
      return true;
    }
    if (recovery?.pending === true) {
      const recovered = [...state.pending.values()];
      const parentRunId = task.runId;
      const hasEligibleQuestion =
        parentRunId !== null &&
        recovered.some(
          (request) =>
            !state.delivered.has(request.id) &&
            request.kind === "user_input" &&
            request.userOnly !== true &&
            request.blocking !== false,
        );
      if (hasEligibleQuestion && parentRunId !== null) {
        const parentActive = yield* readParentRunActive(parentThreadId, parentRunId);
        if (!parentActive) {
          const cursor = state.cursor ?? pendingRequestsCursorOf(recovered);
          const probe = yield* forwarding.waitForThread(
            scope,
            remote.environmentId,
            {
              threadId: remote.threadId,
              ...(remote.runId === undefined ? {} : { runId: remote.runId }),
              timeoutMs: 1,
              untilDelegatedWorkSettled: true,
            },
            cursor,
          );
          const probeSnapshot: PendingRequestSnapshot | undefined =
            probe.pendingRequests !== undefined
              ? { kind: "requests", requests: probe.pendingRequests }
              : probe.pendingQuestionRequestIds !== undefined
                ? { kind: "questionIds", questionIds: probe.pendingQuestionRequestIds }
                : undefined;
          if (probeSnapshot !== undefined) {
            yield* syncRequests(parentThreadId, taskId, state, probeSnapshot);
          } else if (probe.timedOut) {
            yield* syncRequests(parentThreadId, taskId, state, {
              kind: "requests",
              requests: recovered.map((request) => ({
                id: request.id,
                kind: request.kind,
                createdAt: DateTime.formatIso(request.createdAt),
                ...(request.blocking === undefined ? {} : { blocking: request.blocking }),
                ...(request.userOnly === undefined ? {} : { userOnly: request.userOnly }),
                ...(request.runId === undefined ? {} : { runId: request.runId }),
              })),
            });
          }
        }
      }
      recovery.pending = false;
    }

    const endedHere = threads
      .streamStoredEventsFrom({
        threadId: parentThreadId,
        afterSequence: sequence,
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
        Effect.flatMap((ended) =>
          Option.isSome(ended) ? Effect.succeed({ endedHere: true } as const) : Effect.never,
        ),
      );
    const pending = task.status === "pending";
    const waited = yield* forwarding
      .waitForThread(
        scope,
        remote.environmentId,
        {
          threadId: remote.threadId,
          ...(remote.runId === undefined ? {} : { runId: remote.runId }),
          timeoutMs: pending ? PENDING_WAIT_MS : FOLLOW_WAIT_MS,
          untilDelegatedWorkSettled: true,
        },
        state.cursor ?? pendingRequestsCursorOf([...state.pending.values()]),
      )
      .pipe(Effect.raceFirst(endedHere));
    // The next look reads the result and stops it there.
    if ("endedHere" in waited) return false;
    const snapshot: PendingRequestSnapshot | undefined =
      waited.pendingRequests !== undefined
        ? { kind: "requests", requests: waited.pendingRequests }
        : waited.pendingQuestionRequestIds !== undefined
          ? { kind: "questionIds", questionIds: waited.pendingQuestionRequestIds }
          : undefined;
    if (snapshot !== undefined) {
      yield* syncRequests(parentThreadId, taskId, state, snapshot);
    }
    const serverCursor = validQuestionCursor(waited.pendingRequestsCursor);
    if (serverCursor !== undefined) {
      state.cursor = serverCursor;
    } else if (snapshot !== undefined) {
      // An older peer knows only the legacy all-pending (or question-only) ID digest.
      state.cursor =
        snapshot.kind === "requests"
          ? pendingRequestIdsCursorOf(snapshot.requests.map(pendingRequestSummary))
          : canonicalJsonDigest(snapshot.questionIds);
    }
    if (waited.timedOut || snapshot !== undefined) {
      if (pending && waited.status !== "queued") {
        yield* threads
          .dispatch({
            type: "delegated_task.remote.start",
            commandId: CommandId.make(`command:remote-task-start:${taskId}`),
            parentThreadId,
            taskId,
          })
          .pipe(
            // A result or a cancel recorded meanwhile ended it here first.
            Effect.catch((error) =>
              readTask(parentThreadId, taskId).pipe(
                Effect.flatMap(({ task }) =>
                  task?.status !== "pending" ? Effect.void : Effect.fail(error),
                ),
              ),
            ),
          );
      }
      return false;
    }
    // A task recorded without its run waits on the thread's latest; a
    // thread there with none has nothing left to wait for.
    if (waited.runId === null) {
      const reply = yield* lastReply(scope, remote, null);
      const landedNote = yield* computeLandNote(
        scope,
        remote,
        reply.text ?? "The thread in the linked environment has no run to follow.",
        task.startedAt,
        thread.projectId,
      );
      yield* complete(
        parentThreadId,
        taskId,
        reply.text === undefined ? "failed" : "completed",
        landedNote.text,
        "ran-out",
        undefined,
        undefined,
        undefined,
        landedNote.notDelivered,
      );
      return yield* settled(parentThreadId, taskId);
    }
    if (!isTerminal(waited.status)) return false;
    if (waited.foldedIntoRunId !== undefined) {
      yield* complete(
        parentThreadId,
        taskId,
        "completed",
        `Folded into run ${waited.foldedIntoRunId}.`,
        "ran-out",
        undefined,
        undefined,
        waited.foldedIntoRunId,
      );
      return yield* settled(parentThreadId, taskId);
    }
    // A peer without `runScopedThreadWait` names the thread's latest answer, which may be another
    // open follow-up's run or its restart, and no run id here names a restart. While another task
    // shares the thread, this task's answer is then its own run's latest restart, the one waited on.
    const sharedThread =
      waited.resultRun !== undefined &&
      waited.resultRun.runId !== waited.runId &&
      (yield* threads.getThreadRecords(parentThreadId, ["subagents"]).pipe(
        Effect.map(({ subagents }) => {
          const recordedAt = subagents.find((task) => task.id === taskId)?.startedAt ?? null;
          return subagents.some(
            (other) =>
              other.id !== taskId &&
              other.remoteChild?.environmentId === remote.environmentId &&
              other.remoteChild.threadId === remote.threadId &&
              // One that settled before this was recorded ran before it there.
              (recordedAt === null ||
                other.completedAt === null ||
                DateTime.isGreaterThan(other.completedAt, recordedAt)),
          );
        }),
      )) &&
      // A lookup that fails is retried with the wait rather than read as an older peer.
      !(yield* links
        .resolve(remote.environmentId)
        .pipe(Effect.map((peer) => peer.capabilities.runScopedThreadWait === true)));
    const resultRun =
      waited.resultRun !== undefined && !sharedThread
        ? waited.resultRun
        : { runId: waited.runId, status: waited.status };
    const result = yield* lastReply(
      scope,
      remote,
      resultRun.runId,
      resultRun.status === "failed",
      resultRun.status === "completed",
    );
    const landedNote = yield* computeLandNote(
      scope,
      remote,
      result.text ?? noReply,
      task.startedAt,
      thread.projectId,
    );
    // The status is the run's: bringing its result back is separate delivery
    // state, recorded beside it, so a finished run never reads as failed.
    yield* complete(
      parentThreadId,
      taskId,
      terminalStatus(resultRun.status),
      landedNote.text,
      "ran-out",
      undefined,
      result.executedModel,
      undefined,
      landedNote.notDelivered,
    );
    return yield* settled(parentThreadId, taskId);
  });

  /**
   * Whether the task is done here after the follower reported its run ran
   * out there. A cancel or Stop that landed while the reply was read keeps
   * its result, and still owes a stop there for what may follow the run;
   * the next look sends it.
   */
  const settled = (parentThreadId: ThreadId, taskId: NodeId) =>
    readTask(parentThreadId, taskId).pipe(
      Effect.map(({ task }) => task?.remoteChild?.stoppedThere === true),
    );

  const following = new Map<string, { again: boolean }>();
  const followKey = (parentThreadId: ThreadId, taskId: NodeId) => `${parentThreadId}:${taskId}`;

  /**
   * `follow`, at most once per task. Asked again while it runs, say by a
   * Stop here on a task that already has its result, it looks once more
   * before it ends, so that stop is not missed.
   */
  const followOne = (
    parentThreadId: ThreadId,
    taskId: NodeId,
    state = emptyFollowQuestionState(),
    recovery?: { pending: boolean },
  ) =>
    Effect.suspend(() => {
      const key = followKey(parentThreadId, taskId);
      const running = following.get(key);
      if (running !== undefined) {
        running.again = true;
        return Effect.void;
      }
      const tracking = { again: false };
      following.set(key, tracking);
      return follow(parentThreadId, taskId, state, recovery).pipe(
        // Checked and released in one step, so a request between them is never lost.
        Effect.repeat({
          while: () => {
            if (tracking.again) {
              tracking.again = false;
              return true;
            }
            following.delete(key);
            return false;
          },
        }),
        Effect.ensuring(
          Effect.sync(() => {
            if (following.get(key) === tracking) following.delete(key);
          }),
        ),
      );
    });

  const cancelCloud = Effect.fn("RemoteDelegation.cancelCloud")(function* (
    scope: ThreadScope,
    task: OrchestrationV2Subagent,
    reason: string | undefined,
  ) {
    const remote = task.remoteChild!;
    if (task.result !== null) {
      if (
        remote.stoppedThere === false ||
        ((task.status === "cancelled" || task.status === "interrupted") &&
          remote.stoppedThere !== true)
      ) {
        yield* followOne(task.threadId, task.id).pipe(Effect.forkIn(followers));
      }
      return {
        taskId: task.id,
        status:
          task.status === "completed" || task.status === "failed" || task.status === "interrupted"
            ? task.status
            : "cancelled",
      } satisfies OrchestratorMcpTaskCancelResult;
    }
    const entry = cloudWaiters.get(task.id);
    cloudWaiters.delete(task.id);
    if (entry !== undefined) yield* entry.interrupt.pipe(Effect.ignore);
    let note = "";
    let confirmedStopped = true;
    const runId = parseCloudComputeId(remote.computeId)?.runId ?? null;
    if (runId !== null && Option.isSome(cloudSvc)) {
      const parentThread = yield* threads
        .getThreadRecords(task.threadId, [])
        .pipe(Effect.orElseSucceed(() => null));
      const project =
        parentThread === null
          ? undefined
          : Option.getOrUndefined(
              yield* projects
                .getById(parentThread.thread.projectId)
                .pipe(Effect.orElseSucceed(() => Option.none())),
            );
      const cloud = cloudSvc.value;
      const cancelledOnCloud =
        project === undefined
          ? Option.none()
          : yield* delegationCwd(project.workspaceRoot).pipe(
              Effect.flatMap((repoDir) => cloud.cancel(runId, repoDir)),
              Effect.option,
            );
      if (Option.isNone(cancelledOnCloud)) {
        confirmedStopped = false;
        note = ` The cloud cancel for run ${runId} could not be sent; the run may still finish there.`;
      }
    }
    const cancelled = reason === undefined ? "Cancelled." : `Cancelled: ${reason}`;
    yield* complete(
      task.threadId,
      task.id,
      "cancelled",
      `${cancelled}${note}`,
      confirmedStopped ? "stopped" : undefined,
      remote.stopCount,
    ).pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("Unable to record the delegated task cancellation", { cause }),
      ),
      Effect.mapError(
        () =>
          new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: "Unable to record the cancellation.",
          }),
      ),
    );
    if (!confirmedStopped) {
      yield* followOne(task.threadId, task.id).pipe(Effect.forkIn(followers));
    }
    return {
      taskId: task.id,
      status: "cancel_requested",
    } satisfies OrchestratorMcpTaskCancelResult;
  });

  const cancel: RemoteDelegation["Service"]["cancel"] = Effect.fn("RemoteDelegation.cancel")(
    function* (scope, task, input) {
      const remote = task.remoteChild;
      if (remote === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "task_not_found",
          message: `Delegated task ${task.id} is not remote.`,
        });
      }
      const { reason } = input;
      if (remote.environmentId === CLOUD_ENVIRONMENT_ID) {
        return yield* cancelCloud(scope, task, reason);
      }
      const there = followScope(scope.thread, remote);
      // A later cancel stops what started there since; a retry of this one, nothing new.
      const key = `cancel:${encodeURIComponent(scope.requestNamespace)}:${
        input.clientRequestId ?? (yield* random.uuidV4())
      }`;
      if (task.result !== null) {
        // Best effort: the result stands whether or not the stop gets there.
        yield* stopThere(there, remote, key, reason).pipe(
          Effect.andThen(
            complete(
              task.threadId,
              task.id,
              terminalStatus(task.status),
              task.result,
              "stopped",
              remote.stopCount,
            ),
          ),
          Effect.ignoreCause({ log: true }),
        );
        return {
          taskId: task.id,
          status:
            task.status === "completed" || task.status === "failed" || task.status === "interrupted"
              ? task.status
              : "cancelled",
        } satisfies OrchestratorMcpTaskCancelResult;
      }
      // A link that is gone or a machine that is down still cancels the task
      // here; its follower keeps trying to stop it there, across restarts.
      const unstopped = yield* stopTaskThere(there, remote, key, reason).pipe(
        Effect.as(undefined),
        Effect.catch((error) => Effect.succeed(error.message)),
      );
      const cancelled = reason === undefined ? "Cancelled." : `Cancelled: ${reason}`;
      yield* complete(
        task.threadId,
        task.id,
        "cancelled",
        unstopped === undefined
          ? cancelled
          : `${cancelled} It could not be stopped in ${remote.label} and may still run there: ${unstopped}`,
        unstopped === undefined ? "stopped" : undefined,
        remote.stopCount,
      ).pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("remote-delegation.cancel-record-failed", { taskId: task.id, cause }),
        ),
        Effect.mapError(
          () =>
            new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: "Unable to record the cancellation.",
            }),
        ),
      );
      return {
        taskId: task.id,
        status: "cancel_requested",
      } satisfies OrchestratorMcpTaskCancelResult;
    },
  );

  const runStatus = Effect.fn("RemoteDelegation.runStatus")(
    function* (scope: ThreadScope, task: OrchestrationV2Subagent) {
      const remote = task.remoteChild;
      if (remote?.runId === undefined) return null;
      const read = yield* forwarding.readThread(
        followScope(scope.thread, remote),
        remote.environmentId,
        { threadId: remote.threadId, limit: 1, runLimit: 50 },
      );
      return read.recentRuns.find((run) => run.runId === remote.runId)?.status ?? null;
    },
    Effect.orElseSucceed(() => null),
  );

  const start: RemoteDelegation["Service"]["start"] = () =>
    forkParked(
      Effect.gen(function* () {
        // A finished task's follower has ended, so a Stop here that owes its
        // thread there a stop starts it again. Started before the scan below;
        // a Stop that slips between the two stays owed for the next start.
        yield* Stream.runForEach(threads.streamDomainEvents, (event) =>
          event.type === "subagent.updated" && event.payload.remoteChild?.stoppedThere === false
            ? followOne(event.threadId, event.payload.id).pipe(Effect.forkIn(followers))
            : event.type === "thread.resource-bypass-set"
              ? syncDelegatedBypass().pipe(
                  Effect.catchCause((cause) =>
                    Effect.logWarning("remote-delegation.bypass-sync-failed", { cause }),
                  ),
                  Effect.forkIn(followers),
                )
              : Effect.void,
        ).pipe(
          Effect.ignoreCause({ log: true }),
          Effect.forkIn(followers, { startImmediately: true }),
        );
        const open = yield* projections.getOpenRemoteDelegatedTasks;
        yield* Effect.forEach(
          Map.groupBy(open, (task) => task.parentThreadId),
          Effect.fn("RemoteDelegation.recoverParent")(function* ([parentThreadId, tasks]) {
            // An answer while this server was down must also withdraw the queued wake.
            const { runs } = yield* threads
              .getThreadRecords(parentThreadId, ["runs"], { runStatuses: ["queued"] })
              .pipe(Effect.orElseSucceed(() => ({ runs: [] })));
            const queuedMessageIds = runs
              .filter((run) => run.status === "queued")
              .map((run) => run.userMessageId as string);
            yield* Effect.forEach(
              tasks,
              ({ taskId }) =>
                Effect.gen(function* () {
                  const { task } = yield* readTask(parentThreadId, taskId);
                  const remote = task?.remoteChild;
                  const state = recoverFollowQuestionState({
                    remote,
                    queuedMessageIds,
                    ...(remote === undefined
                      ? { messagePrefix: "", fallbackCreatedAt: DateTime.makeUnsafe(0) }
                      : {
                          messagePrefix: `message:${remoteQuestionPrefix({
                            parentThreadId,
                            environmentId: remote.environmentId,
                            threadId: remote.threadId,
                            taskId,
                          })}`,
                          fallbackCreatedAt: task?.startedAt ?? DateTime.makeUnsafe(0),
                        }),
                  });
                  return yield* followOne(parentThreadId, taskId, state, { pending: true });
                }),
              { concurrency: "unbounded", discard: true },
            );
          }),
          {
            concurrency: "unbounded",
            discard: true,
          },
        );
        // A restart may have missed bypass changes; every open remote thread
        // is told its grant again (unchanged values write nothing there).
        yield* syncDelegatedBypass().pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("remote-delegation.bypass-sync-failed", { cause }),
          ),
          Effect.forkIn(followers),
        );
      }).pipe(Effect.ignoreCause({ log: true })),
    );

  const linkedMachines: RemoteDelegation["Service"]["linkedMachines"] = Effect.fn(
    "RemoteDelegation.linkedMachines",
  )(function* (scope, requested) {
    if (!(yield* links.enabled)) return [];
    const names = yield* links.names.pipe(Effect.orElseSucceed(() => []));
    return yield* Effect.forEach(
      names.filter((name) => name.environmentId !== hereId),
      (name) =>
        links.get(name.environmentId).pipe(
          Effect.flatMap((saved) => {
            if (Option.isNone(saved) || saved.value.access === "read-only") {
              return Effect.succeed(
                unreachableMachine(
                  name.environmentId,
                  name.label,
                  Option.isNone(saved) ? "no longer linked" : "read-only link",
                ),
              );
            }
            return (
              requested
                ? capabilitiesForSelection(scope, name.environmentId, requested)
                : forwarding.call(scope, RemoteCapabilitiesTool, name.environmentId, {})
            ).pipe(
              Effect.zipWith(Clock.currentTimeMillis, (capabilities, receivedAtMs) =>
                placementMachine(name.environmentId, name.label, capabilities, receivedAtMs),
              ),
            );
          }),
          Effect.timeout(LINKED_MACHINE_ANSWER_TIMEOUT),
          Effect.orElseSucceed(() =>
            unreachableMachine(name.environmentId, name.label, "did not answer"),
          ),
        ),
      { concurrency: "unbounded" },
    );
  });

  const unreachableReason = (reason: string) =>
    reason.includes("read-only")
      ? "That link is read-only, so tasks cannot start there."
      : reason.includes("no longer linked")
        ? "That machine is no longer linked. Link it again there to start work."
        : reason.includes("did not answer")
          ? "That machine did not answer. It may be asleep or offline."
          : reason;

  const delegationTargets: RemoteDelegation["Service"]["delegationTargets"] = Effect.fn(
    "RemoteDelegation.delegationTargets",
  )(function* (scope, parentProjectId) {
    const here = yield* projects.getById(parentProjectId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    );
    const cwd =
      here === undefined
        ? undefined
        : yield* delegationCwd(here.workspaceRoot).pipe(Effect.orElseSucceed(() => undefined));
    const identity =
      cwd === undefined
        ? null
        : yield* repositoryIdentities.resolve(cwd).pipe(Effect.orElseSucceed(() => null));
    const parentKeys = identity === null ? [] : repositoryIdentityKeysOf(identity);
    const listProjects = Effect.fn("RemoteDelegation.delegationTargets.listProjects")(function* (
      environmentId: EnvironmentId,
    ) {
      const listed: Array<{
        readonly id: ProjectId;
        readonly title: string;
        readonly matchesParentRepo: boolean;
      }> = [];
      let cursor: number | null = 0;
      while (cursor !== null) {
        const page: Tool.Success<typeof ProjectToolkit.tools.t3_project_list> =
          yield* forwarding.call(scope, ProjectToolkit.tools.t3_project_list, environmentId, {
            cursor,
            limit: 100,
          });
        for (const project of page.projects) {
          listed.push({
            id: project.id,
            title: project.title,
            matchesParentRepo:
              project.repositoryIdentity != null &&
              parentKeys.length > 0 &&
              repositoryIdentityKeysOf(project.repositoryIdentity).some((key) =>
                parentKeys.includes(key),
              ),
          });
        }
        cursor = page.nextCursor;
      }
      return listed;
    });
    const machines = yield* linkedMachines(scope);
    return yield* Effect.forEach(
      machines,
      (machine) =>
        Effect.gen(function* () {
          const environmentId = machine.environmentId;
          if (environmentId === null) return null;
          const providers = machine.providers
            .filter((provider) => provider.canRunChildTask)
            .map((provider) => ({
              providerInstanceId: provider.providerInstanceId,
              displayName: provider.displayName,
              driverKind: provider.driverKind,
              models: provider.models
                .filter((model) => model.outOfQuotaUntil === undefined)
                .map((model) => ({ id: model.id, name: model.label ?? model.id })),
            }));
          const busy =
            machine.load !== "calm" ||
            (machine.maxHelpers !== null && machine.runningHelpers >= machine.maxHelpers);
          if (machine.unreachable !== undefined) {
            return {
              environmentId,
              label: machine.label,
              isLocal: false,
              reason: unreachableReason(machine.unreachable),
              busy,
              providers: [],
              projects: [],
              matchedProjectId: null,
            } satisfies OrchestrationV2DelegationTarget;
          }
          const listed = yield* listProjects(environmentId).pipe(
            Effect.timeout(LINKED_MACHINE_ANSWER_TIMEOUT),
            Effect.orElseSucceed(() => undefined),
          );
          const projects =
            listed?.map((project) => ({
              projectId: project.id,
              title: project.title,
              matchesParentRepo: project.matchesParentRepo,
            })) ?? [];
          const matches = projects.filter((project) => project.matchesParentRepo);
          const reason =
            listed === undefined
              ? "Could not list its projects just now."
              : providers.length === 0
                ? "No provider there can run a task right now."
                : projects.length === 0
                  ? "No project there can take this task yet."
                  : null;
          return {
            environmentId,
            label: machine.label,
            isLocal: false,
            reason,
            busy,
            providers,
            projects,
            matchedProjectId: matches.length === 1 ? matches[0]!.projectId : null,
          } satisfies OrchestrationV2DelegationTarget;
        }),
      { concurrency: "unbounded" },
    ).pipe(
      Effect.map((targets): ReadonlyArray<OrchestrationV2DelegationTarget> =>
        targets.flatMap((target) => (target === null ? [] : [target])),
      ),
    );
  });

  return RemoteDelegation.of({
    delegate,
    linkedMachines,
    delegationTargets,
    delegateCloud,
    place,
    followUp,
    cancel,
    runStatus,
    start,
  });
});

/** A defect, logged, as a failure, so a retry covers it. */
const failOnDefect = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.catchDefect(effect, (defect) =>
    Effect.logWarning("A remote task's follower hit a defect", Cause.die(defect)).pipe(
      Effect.andThen(Effect.fail(new Cause.UnknownError(defect, "A follower hit a defect."))),
    ),
  );

const isTerminal = (status: string) =>
  status === "completed" ||
  status === "failed" ||
  status === "cancelled" ||
  status === "interrupted" ||
  status === "rolled_back";

const terminalStatus = (status: string): "completed" | "failed" | "cancelled" | "interrupted" =>
  status === "completed" || status === "failed" || status === "interrupted" ? status : "cancelled";

export const layer = Layer.effect(RemoteDelegation, make);
