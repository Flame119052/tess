import {
  CommandId,
  type ComputeOutboxAckInput,
  type ComputeOutboxPullInput,
  type ComputeOutboxRetryInput,
  type EnvironmentId,
  linkOriginIsFenced,
  MessageId,
  type ModelSelection,
  ThreadId,
  OrchestratorMcpFailure,
  type OrchestrationV2ThreadLaunchWorkspaceStrategy,
  ProjectId,
  repositoryIdentityNamesKey,
  SourceControlRepositoryError,
  type TaskFolderError,
  type Project as ProjectRecord,
  type RepositoryIdentity,
  type RunId,
  type ServerProvider,
  T3_PROJECT_FILE_NAME,
} from "@t3tools/contracts";
import type { Tool } from "effect/ai";
import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { OrchestratorRuntimeModeAboveCeilingError } from "../../../orchestration-v2/Orchestrator.ts";
import { outputRequestProblem } from "../../../orchestration-v2/runOutput.ts";
import { runOutcome } from "../../../orchestration-v2/RestartBackgroundNote.ts";
import * as ThreadImportService from "../../../orchestration-v2/ThreadImportService.ts";
import * as ThreadLaunch from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as HandoffImport from "../../../peer/handoff/HandoffImport.ts";
import * as ComputeService from "../../../peer/ComputeService.ts";
import * as RepositoryIdentityResolver from "../../../project/RepositoryIdentityResolver.ts";
import * as PendingUploadOwners from "../../../assets/PendingUploadOwners.ts";
import { deletePendingAttachment } from "../../../assets/AttachmentUpload.ts";
import {
  parseThreadSegmentFromAttachmentId,
  resolveAttachmentPathById,
} from "../../../attachmentStore.ts";
import * as ServerConfig from "../../../config.ts";
import * as ThreadMessageIntake from "../../../orchestration-v2/ThreadMessageIntake.ts";
import * as Claims from "../../../orchestration-v2/AttachmentClaims.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as ProjectCloneTracker from "../../../project/ProjectCloneTracker.ts";
import { mutateProjectWithClone } from "../../../project/ProjectMutation.ts";
import * as ManagedProjectFolders from "../../../project/ManagedProjectFolders.ts";
import * as Repositories from "../../../sourceControl/SourceControlRepositoryService.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import { resolveStoredPathSync } from "../../../workspace/volumeRelocation.ts";
import * as WorkspacePaths from "../../../workspace/WorkspacePaths.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import { ProviderBlocks } from "../../../provider/ProviderBlocks.ts";
import { helperStartRefusal } from "../../../provider/ProviderStartCheck.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as DateTime from "effect/DateTime";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import {
  resolveProjectFileBackedSetting,
  resolveProjectSettings,
} from "@t3tools/shared/projectSettings";
import { resolveProjectScripts } from "@t3tools/shared/projectScripts";
import { parseT3ProjectFile } from "@t3tools/shared/t3ProjectFile";
import {
  providerOptionDescriptors,
  refuseAgentModePick,
  resolveRuntimeMode,
} from "../../delegatedTaskModes.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as OrchestrationMcp from "../../OrchestratorMcpService.ts";
import { firstLineTitle } from "../../firstLineTitle.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as SpawnGroup from "../../spawnGroup.ts";
import {
  dispatchFailure,
  loadCaller,
  newCommandId,
  readCaller,
  resolveProjectId,
  unavailable,
} from "../../threadAccess.ts";
import { ThreadToolkit } from "../thread/tools.ts";
import { ProjectToolkit } from "./tools.ts";

const STALE_LAND_REFRESH_COOLDOWN_MS = 60_000;
const STALE_LAND_REFRESH_MAP_CAP = 512;

type CachedLandIdentity = {
  readonly checkedAt: number;
  readonly identity: RepositoryIdentity | null;
};

type ResolvedLandTarget = {
  readonly project: ProjectRecord;
  readonly rootPath: string;
};

const landRefreshCache = new WeakMap<object, Map<string, CachedLandIdentity>>();

const getLandRefreshMap = (
  identities: RepositoryIdentityResolver.RepositoryIdentityResolver["Service"],
) => {
  let seen = landRefreshCache.get(identities);
  if (seen === undefined) {
    seen = new Map();
    landRefreshCache.set(identities, seen);
  }
  return seen;
};

const rememberLandRefresh = (
  seen: Map<string, CachedLandIdentity>,
  rootPath: string,
  entry: CachedLandIdentity,
) => {
  seen.delete(rootPath);
  if (seen.size >= STALE_LAND_REFRESH_MAP_CAP) {
    const oldest = seen.keys().next().value;
    if (oldest !== undefined) seen.delete(oldest);
  }
  seen.set(rootPath, entry);
};

const readLandFresh = (
  identities: RepositoryIdentityResolver.RepositoryIdentityResolver["Service"],
  rootPath: string,
) =>
  identities
    .resolve(rootPath, { refresh: true, localOnly: true })
    .pipe(Effect.orElseSucceed(() => null));

const isAboveCeilingError = Schema.is(OrchestratorRuntimeModeAboveCeilingError);
const isWorkspaceRootNotExistsError = Schema.is(WorkspacePaths.WorkspaceRootNotExistsError);
const isWorkspaceRootNotDirectoryError = Schema.is(WorkspacePaths.WorkspaceRootNotDirectoryError);
const isWorkspaceRootCreateFailedError = Schema.is(WorkspacePaths.WorkspaceRootCreateFailedError);
const isWorkspaceRootStatFailedError = Schema.is(WorkspacePaths.WorkspaceRootStatFailedError);
const isSourceControlRepositoryError = Schema.is(SourceControlRepositoryError);

const PROJECT_FAILURE_URL_QUERY = /\b([a-z][a-z0-9+.-]*:\/\/[^\s?]*)\?[^\s]*/gi;
const PROJECT_FAILURE_URL_USERINFO = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/?#]+@/gi;
const PROJECT_FAILURE_SECRET_VALUE =
  /\b(token|secret|password|passwd|api[_-]?key|authorization)\b(\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi;
const PROJECT_FAILURE_SECRET_LITERAL =
  /\b(?:gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,}|sk-[A-Za-z0-9_-]{8,})\b/g;
const PROJECT_FAILURE_GENERIC_MESSAGE =
  /^(?:The operation could not be completed\.?|Failed to dispatch orchestration (?:V2 )?command.*)$/i;

function redactProjectFailureText(text: string): string {
  return text
    .replace(PROJECT_FAILURE_URL_QUERY, "$1")
    .replace(PROJECT_FAILURE_URL_USERINFO, "$1")
    .replace(PROJECT_FAILURE_SECRET_VALUE, "$1$2<redacted>")
    .replace(PROJECT_FAILURE_SECRET_LITERAL, "<redacted>")
    .trim();
}

function workspaceFailureMessage(value: unknown): string | null {
  if (isWorkspaceRootNotExistsError(value)) {
    return "The workspace folder does not exist. Create it first, or pass createWorkspaceRootIfMissing:true.";
  }
  if (isWorkspaceRootNotDirectoryError(value)) {
    return "The workspace path is not a folder. Choose a folder path for the project.";
  }
  if (isWorkspaceRootCreateFailedError(value)) {
    return "The workspace folder could not be created. Check that its parent path is writable, or create the folder first, then retry.";
  }
  if (isWorkspaceRootStatFailedError(value)) {
    return "The workspace folder could not be accessed. Check that it exists and the server can read it, then retry.";
  }
  return null;
}

function projectOperationFailureMessage(error: Project.ProjectOperationError): string {
  const seen = new Set<unknown>();
  const visit = (value: unknown): string | null => {
    if (value === null || value === undefined || seen.has(value)) return null;
    if (typeof value === "string") {
      const text = redactProjectFailureText(value);
      return text.length > 0 && !PROJECT_FAILURE_GENERIC_MESSAGE.test(text) ? text : null;
    }
    if (typeof value !== "object") return null;
    seen.add(value);
    const workspaceMessage = workspaceFailureMessage(value);
    if (workspaceMessage !== null) return workspaceMessage;
    if (isSourceControlRepositoryError(value)) {
      const detail = redactProjectFailureText(value.detail);
      return detail.length > 0 ? detail : null;
    }
    const record = value as Record<string, unknown>;
    // Underlying causes carry the actionable reason; wrapper messages are generic.
    for (const key of ["cause", "error", "errors"] as const) {
      if (key in record) {
        const nested = visit(record[key]);
        if (nested !== null) return nested;
      }
    }
    if (record._tag === "ProjectOperationError") return null;
    if (typeof record.detail === "string") {
      const detail = redactProjectFailureText(record.detail);
      if (detail.length > 0 && !PROJECT_FAILURE_GENERIC_MESSAGE.test(detail)) return detail;
    }
    if (value instanceof Error) {
      const message =
        projectFailureTextFromMessage(value.message) ??
        projectFailureTextFromMessage(record.message);
      if (message !== null) return message;
    }
    return projectFailureTextFromMessage(record.message);
  };
  const detail = visit(error.cause);
  if (detail !== null) return Array.from(detail).slice(0, 1000).join("");
  switch (error.operation) {
    case "normalize-workspace":
      return "The workspace folder could not be opened. Check that it exists, is a folder, and the server can read it, then retry.";
    case "delete-thread":
      return "A thread in this project could not be deleted. Retry; if it still fails, check the server logs.";
    case "dispatch-project-command":
      return "The project change could not be saved. Retry; if it still fails, check the server logs.";
    default:
      return "The project data could not be loaded. Retry; if it still fails, check the server logs.";
  }
}

function projectFailureTextFromMessage(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = redactProjectFailureText(value);
  return text.length > 0 && !PROJECT_FAILURE_GENERIC_MESSAGE.test(text) ? text : null;
}

function projectFailure(error: Project.ProjectServiceError) {
  if (error._tag === "ProjectOperationError") {
    return new OrchestratorMcpFailure({
      code: "orchestration_error",
      message: projectOperationFailureMessage(error),
    });
  }
  const message =
    error._tag === "ProjectInvalidError"
      ? error.detail
      : error._tag === "ProjectNotFoundError"
        ? "The project was not found."
        : error._tag === "ProjectConflictError"
          ? "The workspace is already registered to a project."
          : "The project is not empty; force=true is required to delete it.";
  return new OrchestratorMcpFailure({ code: "invalid_request", message });
}

function worktreeCheckHint(
  error:
    | ThreadLaunch.ThreadLaunchBaseRefError
    | ThreadLaunch.ThreadLaunchBranchExistsError
    | ThreadLaunch.ThreadLaunchBranchConflictError
    | ThreadLaunch.ThreadLaunchNotRepositoryError
    | ThreadLaunch.ThreadLaunchRepositoryUnusableError
    | TaskFolderError,
  strategy: { readonly startFromOrigin?: boolean | undefined },
) {
  if (error._tag === "TaskFolderError")
    return "Pass `repositories` paths from the project's tracked Git folders.";
  if (error._tag === "ThreadLaunchRepositoryUnusableError")
    return `Fix the repository's Git configuration, or use workspaceStrategy: {type: "root"}.`;
  if (error._tag === "ThreadLaunchNotRepositoryError")
    return `Use workspaceStrategy: {type: "root"}, or pass the projectId of a Git repository.`;
  if (error._tag === "ThreadLaunchBranchExistsError")
    return "Pass a branch name that does not exist yet, or omit branch to get a generated name.";
  if (error._tag === "ThreadLaunchBranchConflictError") {
    const sibling = error.branch.replaceAll("/", "-");
    return `Use a name that does not nest under or contain an existing branch${
      sibling === error.branch ? "" : `, such as "${sibling}"`
    }.`;
  }
  return `Pass a branch, tag, or commit that exists there${
    strategy.startFromOrigin === true
      ? "; no remote of the project has it either."
      : ", or set startFromOrigin:true if it exists only on a remote."
  }`;
}

/**
 * Require project worktrees so launches cannot target arbitrary host directories. Returns the
 * path Git registered, so the thread stays bound to that worktree.
 */
const projectWorktreePath = Effect.fn("mcp.assertProjectWorktree")(function* (
  workspaceRoot: string,
  worktreePath: string,
) {
  const git = yield* GitVcsDriver.GitVcsDriver;
  const fileSystem = yield* FileSystem.FileSystem;
  const real = (target: string) => {
    const resolution = resolveStoredPathSync(target);
    return resolution.status === "blocked"
      ? Effect.succeed(null)
      : fileSystem.realPath(resolution.path).pipe(Effect.orElseSucceed(() => null));
  };
  const registered = yield* git
    .listWorktreePaths(workspaceRoot)
    .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
  const requested = yield* real(worktreePath);
  for (const candidate of registered) {
    if (requested !== null && (yield* real(candidate)) === requested) return candidate;
  }
  return yield* new OrchestratorMcpFailure({
    code: "invalid_request",
    message:
      "worktreePath must be one of the project's git worktrees. t3_worktree_list shows them.",
  });
});

/** The composer falls back to the project's t3.json when no setting picks the mode. */
const projectFileThreadEnvMode = Effect.fn("mcp.projectFileThreadEnvMode")(function* (
  workspaceRoot: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const rootResolution = resolveStoredPathSync(workspaceRoot);
  const contents =
    rootResolution.status === "blocked"
      ? null
      : yield* fileSystem
          .readFileString(`${rootResolution.path}/${T3_PROJECT_FILE_NAME}`)
          .pipe(Effect.orElseSucceed(() => null));
  return resolveProjectFileBackedSetting(
    "defaultThreadEnvMode",
    null,
    contents === null ? null : parseT3ProjectFile(contents),
  ).value;
});

// Anchored to the fatal line: other diagnostics, such as a dubious-ownership refusal, quote the path.
const NON_REPOSITORY_FATAL =
  /^fatal: (?:not a git repository|gitfile does not point to a valid repository)/im;

/** Branches from the checkout's current branch, as the composer does; a checkout with no commit or a detached HEAD stays shared. */
const defaultWorktreeStrategy = Effect.fn("mcp.defaultWorktreeStrategy")(function* (
  workspaceRoot: string,
): Effect.fn.Return<
  OrchestrationV2ThreadLaunchWorkspaceStrategy | undefined,
  OrchestratorMcpFailure,
  GitVcsDriver.GitVcsDriver
> {
  const git = yield* GitVcsDriver.GitVcsDriver;
  const unreadable = new OrchestratorMcpFailure({
    code: "orchestration_error",
    message:
      "Could not read the project's current branch for the new worktree. No thread was created. Retry, or pass workspaceStrategy.",
  });
  const commit = yield* git
    .execute({
      operation: "mcp.defaultWorktreeStrategy",
      cwd: workspaceRoot,
      // Not peeled: a branch whose tip object is missing still resolves, so only an unborn HEAD exits 1.
      args: ["rev-parse", "--verify", "--quiet", "HEAD"],
      allowNonZeroExit: true,
      timeoutMs: 5_000,
    })
    .pipe(Effect.orElseSucceed(() => null));
  // Only Git saying "no commit yet" (exit 1) or "not a repository" keeps the launch shared.
  if (commit?.exitCode === 1 || (commit !== null && NON_REPOSITORY_FATAL.test(commit.stderr)))
    return undefined;
  if (commit?.exitCode !== 0) return yield* unreadable;
  // symbolic-ref skips the index, so a held index lock cannot drop the launch into the shared checkout.
  const head = yield* git
    .execute({
      operation: "mcp.defaultWorktreeStrategy",
      cwd: workspaceRoot,
      args: ["symbolic-ref", "--quiet", "--short", "HEAD"],
      allowNonZeroExit: true,
      timeoutMs: 5_000,
    })
    .pipe(Effect.orElseSucceed(() => null));
  if (head?.exitCode === 1) return undefined;
  const branch = head?.exitCode === 0 ? head.stdout.trim() : "";
  if (branch.length === 0) return yield* unreadable;
  return { type: "worktree" as const, baseRef: branch };
});

/** A fixed-length id, so a long key fits in the scratch folder name derived from it. */
const launchCommandId = Effect.fn("mcp.launchCommandId")(function* (
  namespace: string,
  key: string,
) {
  const crypto = yield* Digest.Digest;
  // oxlint-disable-next-line effecttsgo/global-json-in-effect -- a JSON pair keeps the caller apart from the key.
  const bytes = new TextEncoder().encode(JSON.stringify([namespace, key]));
  const digest = yield* crypto.digest(Digest.sha256, bytes).pipe(Effect.mapError(unavailable));
  return CommandId.make(`mcp:launch:${Hex.encode(digest)}`);
});

const access = Effect.gen(function* () {
  yield* readCaller();
  return yield* Project.ProjectService;
});

/** Settings, not the project record, hold the default model and actions that new threads use. */
const withSavedProjectSettings = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService.pipe(
    Effect.flatMap((service) => service.getSettings),
    Effect.mapError(unavailable),
  );
  return (project: ProjectRecord) => {
    const resolved = resolveProjectSettings(settings, project.id, project);
    return {
      ...project,
      defaultModelSelection:
        resolved.sources.defaultModelSelection === "project"
          ? resolved.settings.defaultModelSelection
          : null,
      scripts: resolveProjectScripts(settings, project),
      autoPull: resolved.settings.defaultAutoPull,
    };
  };
});

// The project is already committed, so a failed Settings read must not report the create as failed.
const withSavedProjectSettingsAfterCreate = withSavedProjectSettings.pipe(
  Effect.orElseSucceed(() => (project: ProjectRecord) => project),
);

const NOTICE_WAIT_MS = 24 * 60 * 60 * 1000;

/**
 * For `notifyOnCompletion`: queues one message to the caller once the launch's first run and the
 * work it delegated end. Best effort and detached from the tool call: a restart, a lost link or
 * any error drops it. Stable ids make a launch retry's second notice a replay.
 */
const notifyWhenLaunchEnds = Effect.fn("mcp.notifyWhenLaunchEnds")(
  function* (
    launched: {
      readonly callerId: ThreadId;
      readonly threadId: ThreadId;
      readonly projectId: ProjectId;
      readonly runId: RunId;
      readonly link: string | undefined;
    },
    environmentId?: EnvironmentId,
  ) {
    const { scope, threads } = yield* loadCaller();
    const forwarding = yield* Effect.serviceOption(PeerForwarding.PeerForwarding);
    const wait = { threadId: launched.threadId, runId: launched.runId };
    const status =
      environmentId === undefined
        ? yield* threads
            .waitForThread({
              ...wait,
              projectId: launched.projectId,
              timeoutMs: NOTICE_WAIT_MS,
              untilDelegatedWorkSettled: true,
            })
            .pipe(
              Effect.map((result) => {
                const run = result.timedOut ? undefined : (result.resultRun ?? result.run);
                return run == null ? undefined : runOutcome(run);
              }),
            )
        : Option.isNone(forwarding)
          ? undefined
          : yield* forwarding.value
              .waitForThread(scope, environmentId, {
                ...wait,
                timeoutMs: 45_000,
                untilDelegatedWorkSettled: true,
              })
              .pipe(
                Effect.repeat({
                  while: (result) => result.timedOut,
                  schedule: Schedule.spaced("1 second"),
                }),
                Effect.timeoutOption(NOTICE_WAIT_MS),
                Effect.map(
                  Option.match({
                    onNone: () => undefined,
                    onSome: (result) => result.resultRun?.status ?? result.status,
                  }),
                ),
              );
    // An archived or deleted caller is not woken; loadCaller refuses a deleted one.
    const { caller } = yield* loadCaller();
    if (status === undefined || caller === undefined || caller.archivedAt !== null) return;
    const key = `${environmentId ?? "here"}:${launched.threadId}:${launched.runId}`;
    const where = environmentId === undefined ? "" : ` environmentId ${environmentId}`;
    yield* threads.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`server:launch-notice:${key}`),
      threadId: launched.callerId,
      messageId: MessageId.make(`message:launch-notice:${key}`),
      text: `The thread you launched, ${launched.link ?? launched.threadId}, ended: ${status}. Read it with t3_thread_read threadId ${launched.threadId}${where}.`,
      notification: {
        source: { kind: "system" },
        outcome:
          status === "completed" || status === "failed"
            ? status
            : status === "cancelled" || status === "interrupted"
              ? "cancelled"
              : "unknown",
        summary: `Launched thread ${status}`,
      },
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
    });
  },
  (effect) => effect.pipe(Effect.ignoreCause({ log: true }), Effect.forkDetach, Effect.asVoid),
);

const launchesThread = McpToolAccess.startsThreads(
  (input: Tool.Parameters<typeof ProjectToolkit.tools.t3_thread_launch>) => input,
  (input, { runtimeMode, interactionMode, linkOrigin }) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const context = yield* readCaller();
      const { caller } = context;
      // A retry with the same key replays the first launch: the ids derive
      // from the caller and the key, and the launch service replays a
      // command it already accepted.
      const commandId =
        input.clientRequestId === undefined
          ? yield* newCommandId()
          : yield* launchCommandId(scope.requestNamespace, input.clientRequestId);
      const threadId = ThreadId.make(commandId);
      const messageId = MessageId.make(commandId);
      const attachments = input.attachments ?? [];
      if (input.generateTitle === true && !input.message?.trim() && attachments.length === 0)
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Title generation requires a message or attachments. No thread was created.",
        });
      const schemaProblem =
        input.outputSchema === undefined
          ? null
          : outputRequestProblem(input.outputSchema, {
              text: input.message ?? "",
              attachments: input.attachments,
            });
      if (schemaProblem !== null || (input.outputSchema !== undefined && !input.message?.trim()))
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: schemaProblem ?? "outputSchema needs a message that asks for the result.",
        });
      if (attachments.some((attachment) => !Claims.attachmentIsPendingUpload(attachment)))
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "A new thread accepts only pending attachment uploads.",
        });
      if (
        input.scratch === true &&
        (input.projectId !== undefined || input.workspaceStrategy !== undefined)
      )
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message:
            "scratch:true picks its own project and folder; omit projectId and workspaceStrategy.",
        });
      const projectId =
        input.scratch === true
          ? (yield* ManagedProjectFolders.ManagedProjectFolders.pipe(
              Effect.flatMap((folders) => folders.ensureScratchProject),
              Effect.mapError(
                (error) =>
                  new OrchestratorMcpFailure({
                    code: "orchestration_error",
                    message: error.message,
                  }),
              ),
            )).projectId
          : yield* resolveProjectId(context, input.projectId);
      // A retry of an accepted launch replays it: it keeps the model it started
      // with and skips the checks only a new launch needs, which the project
      // may no longer pass, such as a base branch deleted since.
      const launched =
        input.clientRequestId === undefined
          ? null
          : yield* context.threads.getThreadShell(threadId).pipe(Effect.mapError(unavailable));
      const launchedModel =
        launched === null || launched.deletedAt !== null ? undefined : launched.modelSelection;
      const replaying = launchedModel !== undefined;
      if (launched !== null && replaying && launched.projectId !== projectId)
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "A launch retry must use the original project.",
        });
      const project =
        replaying && input.workspaceStrategy?.type !== "existing_worktree"
          ? undefined
          : yield* Project.ProjectService.pipe(
              Effect.flatMap((projects) => projects.getById(projectId)),
              Effect.mapError(unavailable),
              Effect.flatMap(
                Option.match({
                  onNone: () =>
                    Effect.fail(
                      new OrchestratorMcpFailure({
                        code: "invalid_request",
                        message: "The project was not found.",
                      }),
                    ),
                  onSome: Effect.succeed,
                }),
              ),
            );
      // A compute fork from a linked environment: apply its base-commit bundle
      // into this thread's own worktree before anything else reads the
      // strategy, and run there instead of the project's shared checkout.
      const applyComputeFork = Effect.fn("Project.applyComputeFork")(function* () {
        if (replaying || input.computeFork === undefined || project === undefined) return undefined;
        if (scope.client?.linked !== true) {
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "Only a linked environment delegating a task here can fork one in.",
          });
        }
        if (input.delegatedFrom === undefined) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "A compute fork needs delegatedFrom naming the delegating thread.",
          });
        }
        const imports = yield* Effect.serviceOption(HandoffImport.HandoffImport).pipe(
          Effect.flatMap(
            Option.match({
              onNone: () =>
                Effect.fail(
                  new OrchestratorMcpFailure({
                    code: "orchestration_error",
                    message: "Compute forks are not available on this machine.",
                  }),
                ),
              onSome: Effect.succeed,
            }),
          ),
        );
        return yield* imports.applyComputeBundle({
          projectId,
          repoRoot: project.workspaceRoot,
          computeId: input.computeFork.computeId,
          bundle: {
            attachmentId: input.computeFork.attachmentId,
            baseCommit: input.computeFork.baseCommit,
            baseRemoteUrl: input.computeFork.baseRemoteUrl,
          },
          uploadOwner: McpInvocationContext.pendingUploadOwner(scope),
        });
      });
      const computeApplied = yield* applyComputeFork();
      const workspaceStrategy =
        computeApplied !== undefined
          ? { type: "existing_worktree" as const, worktreePath: computeApplied.worktreePath }
          : project !== undefined && input.workspaceStrategy?.type === "existing_worktree"
            ? {
                ...input.workspaceStrategy,
                worktreePath: yield* projectWorktreePath(
                  project.workspaceRoot,
                  input.workspaceStrategy.worktreePath,
                ),
              }
            : input.workspaceStrategy;
      let validatedModelSelection = input.modelSelection;
      if (!replaying && input.modelSelection !== undefined) {
        const requestedSelection = input.modelSelection;
        const { instanceId, model } = requestedSelection;
        const registry = yield* ProviderRegistry.ProviderRegistry;
        // The thread runs in this folder, whose own provider config can add models.
        const cwd =
          workspaceStrategy?.type === "existing_worktree"
            ? workspaceStrategy.worktreePath
            : project?.workspaceRoot;
        const validateSelection = Effect.fn("mcp.validateLaunchModelSelection")(function* (
          providers: ReadonlyArray<ServerProvider>,
        ): Effect.fn.Return<ModelSelection, OrchestratorMcpFailure> {
          const provider = OrchestrationMcp.withWorkspaceModels(providers, cwd).find(
            (candidate) => candidate.instanceId === instanceId,
          );
          // Checked with the same provider snapshot that validates the options below.
          yield* refuseAgentModePick({
            callerRuntimeMode: context.limits.runtimeMode,
            picked: requestedSelection.options,
            descriptors: providerOptionDescriptors(provider),
            held:
              caller?.modelSelection.instanceId === instanceId
                ? caller.modelSelection.options
                : undefined,
          });
          if (provider === undefined) return requestedSelection;
          const optionCatalogModel = OrchestrationMcp.modelCatalogSwitchedByOptions(
            provider,
            model,
            requestedSelection.options,
          );
          if (optionCatalogModel === undefined) {
            yield* OrchestrationMcp.requireAdvertisedModel(provider, model);
          }
          const options = yield* OrchestrationMcp.validateModelOptions(
            provider,
            model,
            requestedSelection.options,
            optionCatalogModel,
          );
          return options === undefined || options === requestedSelection.options
            ? requestedSelection
            : { ...requestedSelection, options };
        });
        const cachedProviders = yield* registry.getProviders;
        const cachedProvider = cachedProviders.find(
          (candidate) => candidate.instanceId === instanceId,
        );
        const checked = validateSelection(cachedProviders).pipe(
          Effect.catchIf(
            (error) =>
              error.code === "model_unavailable" &&
              input.delegatedFrom !== undefined &&
              cachedProvider?.driver === "devin",
            () =>
              registry
                .refreshForRouting({
                  instanceId,
                  models: [model],
                  ...(cwd === undefined ? {} : { cwd }),
                })
                .pipe(Effect.flatMap(validateSelection)),
          ),
        );
        validatedModelSelection = yield* cwd === undefined
          ? checked
          : checked.pipe(
              Effect.catchIf(
                (error) => error.code === "model_unavailable",
                () =>
                  Project.ProjectService.pipe(
                    Effect.flatMap((projects) => projects.workspaceScanDirectory(cwd)),
                    Effect.flatMap((scanCwd) =>
                      registry.refreshWorkspaceSnapshot({ instanceId, cwd, scanCwd }),
                    ),
                    Effect.flatMap(validateSelection),
                  ),
              ),
            );
      }
      const projectSettings =
        replaying || project === undefined
          ? undefined
          : yield* ServerSettings.ServerSettingsService.pipe(
              Effect.flatMap((settings) => settings.getSettings),
              Effect.mapError(unavailable),
              Effect.map(
                (settings) => resolveProjectSettings(settings, projectId, project).settings,
              ),
            );
      // An outside caller that names no workspace follows the new-threads-in-a-worktree
      // default, as the composer does.
      const requestedStrategy =
        workspaceStrategy === undefined &&
        caller === undefined &&
        project !== undefined &&
        projectSettings !== undefined &&
        (projectSettings.defaultThreadEnvMode ??
          (yield* projectFileThreadEnvMode(project.workspaceRoot))) === "worktree"
          ? yield* defaultWorktreeStrategy(project.workspaceRoot)
          : workspaceStrategy;
      // An omitted startFromOrigin follows the new-worktree setting, as the composer and
      // t3_worktree_handoff do. Otherwise a stale local branch silently becomes the base.
      const strategy =
        projectSettings !== undefined &&
        requestedStrategy?.type === "worktree" &&
        requestedStrategy.startFromOrigin === undefined
          ? {
              ...requestedStrategy,
              startFromOrigin: projectSettings.newWorktreesStartFromOrigin,
            }
          : requestedStrategy;
      // Reject unresolved base refs and blocked branch names before accepting a launch; worktree provisioning happens later.
      if (!replaying && strategy?.type === "worktree")
        yield* ThreadLaunch.ThreadLaunchService.pipe(
          Effect.flatMap((launches) =>
            launches.checkWorktreeBase({ projectId, workspaceStrategy: strategy }),
          ),
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({
                code: "invalid_request",
                message: `${error.message} No thread was created. ${worktreeCheckHint(error, strategy)}`,
              }),
          ),
        );
      // A caller outside a thread has nothing to inherit, so it starts with the
      // project's effective defaults, as the composer does. Its mode stays
      // within the ceiling it was approved with.
      const projectDefaults = caller === undefined ? projectSettings : undefined;
      const modelSelection =
        launchedModel ??
        validatedModelSelection ??
        caller?.modelSelection ??
        (projectDefaults
          ? resolveNewThreadModelSelection({
              defaultSelection: projectDefaults.defaultModelSelection,
              fallbackSelection: projectDefaults.fallbackModelSelection,
              providers: yield* ProviderRegistry.ProviderRegistry.pipe(
                Effect.flatMap((registry) => registry.getProviders),
              ),
              settings: projectDefaults,
              projectId,
              now: DateTime.toEpochMillis(yield* DateTime.now),
            }).selection
          : null) ??
        undefined;
      if (modelSelection === undefined)
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message:
            "Pass modelSelection: the project has no default model. orchestrator_capabilities lists providers and models.",
        });
      const startsWork = Boolean(input.message?.trim()) || attachments.length > 0;
      if (!replaying && startsWork && input.delegatedFrom !== undefined) {
        const registry = yield* ProviderRegistry.ProviderRegistry;
        const provider = (yield* registry.getProviders).find(
          (candidate) => candidate.instanceId === modelSelection.instanceId,
        );
        yield* OrchestrationMcp.confirmDevinHelperModel(
          registry,
          provider,
          modelSelection.model,
          workspaceStrategy?.type === "existing_worktree"
            ? workspaceStrategy.worktreePath
            : project?.workspaceRoot,
        );
      }
      if (!replaying && startsWork) {
        const registry = yield* ProviderRegistry.ProviderRegistry;
        const blocks = yield* ProviderBlocks;
        const refusalIn = (providers: ReadonlyArray<ServerProvider>) =>
          DateTime.now.pipe(
            Effect.map((now) => {
              const provider = providers.find(
                (candidate) => candidate.instanceId === modelSelection.instanceId,
              );
              const nowMs = DateTime.toEpochMillis(now);
              return provider === undefined
                ? undefined
                : helperStartRefusal(provider, modelSelection.model, nowMs, blocks);
            }),
          );
        // A fresh probe may show the sign-in or quota came back.
        const refusal =
          (yield* refusalIn(yield* registry.getProviders)) === undefined
            ? undefined
            : yield* refusalIn(yield* registry.refreshInstance(modelSelection.instanceId));
        if (refusal !== undefined)
          return yield* new OrchestratorMcpFailure({
            code: "provider_unavailable",
            message: `${refusal} No thread was created.`,
          });
      }
      let startedRuntimeMode =
        projectDefaults !== undefined && input.runtimeMode === undefined
          ? yield* resolveRuntimeMode(runtimeMode, projectDefaults.defaultRuntimeMode).pipe(
              Effect.orElseSucceed(() => runtimeMode),
            )
          : runtimeMode;
      if (!replaying) {
        const providers = yield* (yield* ProviderRegistry.ProviderRegistry).getProviders;
        startedRuntimeMode = yield* resolveRuntimeMode(startedRuntimeMode, input.runtimeMode, {
          modelSelection,
          supportedRuntimeModes: providers.find(
            (provider) => provider.instanceId === modelSelection.instanceId,
          )?.supportedRuntimeModes,
        });
      }
      const result = yield* ThreadMessageIntake.launchThread({
        commandId,
        threadId,
        projectId,
        title: firstLineTitle(input.title) ?? input.title,
        ...(input.generateTitle === undefined ? {} : { generateTitle: input.generateTitle }),
        ...(input.generateTitle === true ? {} : { titleRenamed: true }),
        modelSelection,
        runtimeMode: startedRuntimeMode,
        interactionMode,
        ...(input.jobClass === undefined ? {} : { jobClass: input.jobClass }),
        // A worker gets its caller's tools as they are now; later changes stay with the caller.
        ...(caller?.toolOverrides === undefined ? {} : { toolOverrides: caller.toolOverrides }),
        workspaceStrategy: strategy ?? { type: "root" },
        // A blank message is no message: clients that fill every optional field send "".
        ...(!input.message?.trim() && attachments.length === 0
          ? {}
          : {
              initialMessage: {
                messageId,
                ...(caller === undefined ? {} : { senderThreadId: caller.id }),
                text: input.message ?? "",
                attachments,
                ...(input.outputSchema === undefined ? {} : { outputSchema: input.outputSchema }),
              },
            }),
        createdBy: "agent",
        creationSource: "mcp",
        ...(linkOrigin === undefined ? {} : { linkOrigin }),
        // Kept only alongside linkOrigin: thread.create drops it otherwise.
        ...(input.delegatedFrom === undefined ? {} : { delegatedFrom: input.delegatedFrom }),
        // A link's word for it, like `delegatedFrom`: nothing else may name a run.
        ...(linkOrigin === undefined || input.workflowRun === undefined
          ? {}
          : { workflowRun: input.workflowRun }),
        // A local agent launch inherits its caller's resource-queue bypass
        // scope; a delegated thread's comes through `delegatedFrom` instead.
        ...(linkOrigin === undefined && caller !== undefined
          ? { launchedByThreadId: caller.id }
          : {}),
      }).pipe(
        Effect.mapError((error) => {
          if (error._tag === "AttachmentClaimError") {
            return new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: error.message,
            });
          }
          if (error._tag === "ThreadManagementProviderInstanceDisabledError") {
            return new OrchestratorMcpFailure({
              code: "invalid_request",
              message: error.message,
            });
          }
          // The administrator's ceiling refuses the mode; say so rather than "unavailable".
          if (error._tag === "ThreadLaunchError" && isAboveCeilingError(error.cause)) {
            return new OrchestratorMcpFailure({
              code: "invalid_request",
              message: error.cause.message,
            });
          }
          return unavailable();
        }),
        Effect.tapError(() =>
          computeApplied === undefined ? Effect.void : computeApplied.undo.pipe(Effect.ignore),
        ),
      );
      if (computeApplied !== undefined && input.computeFork !== undefined) {
        const compute = yield* Effect.serviceOption(ComputeService.ComputeService);
        if (Option.isSome(compute) && input.delegatedFrom !== undefined && project !== undefined) {
          yield* compute.value
            .registerFork({
              computeId: input.computeFork.computeId,
              threadId: result.projection.thread.id,
              projectId,
              repoRoot: project.workspaceRoot,
              worktreePath: computeApplied.worktreePath,
              branch: computeApplied.branch ?? `compute/${input.computeFork.computeId}`,
              baseCommit: input.computeFork.baseCommit,
              baseBranch: input.computeFork.baseBranch,
              hostEnvironmentId: input.delegatedFrom.environmentId,
              hostThreadId: input.delegatedFrom.threadId,
              resultBranch: input.computeFork.resultBranch,
              createdAt: DateTime.formatIso(yield* DateTime.now),
            })
            .pipe(Effect.ignore);
        }
      }
      const thread = result.projection.thread;
      const run = result.projection.runs.find((run) => run.userMessageId === messageId);
      // A retry leaves the thread's group to the user. One that raced the first call only
      // shows as resumed.
      if (caller !== undefined && !replaying && !result.resumed)
        yield* SpawnGroup.groupSpawnedThread(scope, context.threads, caller.id, (group) =>
          SpawnGroup.joinSpawnGroup(context.threads, thread.id, group),
        );
      const link = McpInvocationContext.threadLinkFor(scope, thread.id, thread.title);
      if (input.notifyOnCompletion === true && caller !== undefined && run !== undefined)
        yield* notifyWhenLaunchEnds({
          callerId: caller.id,
          threadId: thread.id,
          projectId: thread.projectId,
          runId: run.id,
          link,
        });
      return {
        threadId: thread.id,
        link,
        projectId: thread.projectId,
        modelSelection: thread.modelSelection,
        runId: run?.id ?? null,
        status: run?.status ?? null,
      };
    }),
  // The launched thread carries the caller's link, if it has one.
  "stamped",
);

const requireComputeOutboxCaller = Effect.fn("mcp.requireComputeOutboxCaller")(function* (
  action: string,
) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (scope.client?.linked !== true) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: `Only the linked environment this machine delegated a compute result to can ${action}.`,
    });
  }
  if (scope.client.access !== "full-access") {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: `You need the delegating peer at full access to ${action}; this link is below it.`,
    });
  }
  const peerEnvironmentId = scope.client.peerEnvironmentId;
  if (peerEnvironmentId === undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message:
        "A compute outbox call must come from its peer link session, which names no environment.",
    });
  }
  return { peerEnvironmentId };
});

const requireComputeOutbox = Effect.gen(function* () {
  const compute = yield* Effect.serviceOption(ComputeService.ComputeService);
  if (Option.isNone(compute)) {
    return yield* new OrchestratorMcpFailure({
      code: "orchestration_error",
      message: "The compute outbox is not available on this machine.",
    });
  }
  return compute.value;
});

const computeOutboxFailure = (message: string) =>
  new OrchestratorMcpFailure({
    code:
      message === "This result was delegated to another environment."
        ? "capability_denied"
        : message.startsWith("No pending result") || message.startsWith("The pull offset")
          ? "invalid_request"
          : "orchestration_error",
    message,
  });

/** Shared by the MCP tool and in-process callers with a linked invocation scope. */
export const computeOutboxPull = Effect.fn("computeOutboxPull")(function* (
  input: ComputeOutboxPullInput,
) {
  const { peerEnvironmentId } = yield* requireComputeOutboxCaller("pull a compute result");
  const compute = yield* requireComputeOutbox;
  return yield* compute
    .pullOutboxEntry({
      resultId: input.resultId,
      hostEnvironmentId: peerEnvironmentId,
      ...(input.offset === undefined ? {} : { offset: input.offset }),
      ...(input.maxBytes === undefined ? {} : { maxBytes: input.maxBytes }),
    })
    .pipe(Effect.mapError(computeOutboxFailure));
});

export const computeOutboxAck = Effect.fn("computeOutboxAck")(function* (
  input: ComputeOutboxAckInput,
) {
  const { peerEnvironmentId } = yield* requireComputeOutboxCaller("acknowledge a compute result");
  const compute = yield* requireComputeOutbox;
  const acknowledged = yield* compute
    .ackOutboxEntry({
      resultId: input.resultId,
      hostEnvironmentId: peerEnvironmentId,
      ...(input.snapshot === undefined ? {} : { snapshot: input.snapshot }),
      ...(input.revision === undefined ? {} : { revision: input.revision }),
    })
    .pipe(Effect.mapError(computeOutboxFailure));
  return { resultId: input.resultId, acknowledged };
});

export const computeOutboxRetry = Effect.fn("computeOutboxRetry")(function* (
  input: ComputeOutboxRetryInput,
) {
  const compute = yield* requireComputeOutbox;
  return yield* compute.deliver(input.resultId);
});

export const layer = McpToolAccess.toLayer(ProjectToolkit, {
  t3_thread_launch: McpToolAccess.afterForwarding(
    launchesThread,
    (input, environmentId, launched) =>
      Effect.gen(function* () {
        const { scope, threads, caller } = yield* loadCaller();
        const forwarding = yield* Effect.serviceOption(PeerForwarding.PeerForwarding);
        if (input.notifyOnCompletion === true && caller !== undefined && launched.runId !== null)
          yield* notifyWhenLaunchEnds(
            {
              callerId: caller.id,
              threadId: launched.threadId,
              projectId: launched.projectId,
              runId: launched.runId,
              link: launched.link,
            },
            environmentId,
          );
        // A task or a workflow step there belongs to its run here, not to a group.
        if (
          caller === undefined ||
          Option.isNone(forwarding) ||
          input.delegatedFrom !== undefined ||
          input.workflowRun !== undefined
        )
          return launched;
        // The machine there refuses while its Thread groups is off, and an older one has no such tool.
        yield* SpawnGroup.groupSpawnedThread(
          scope,
          threads,
          caller.id,
          (group) =>
            forwarding.value.call(scope, ThreadToolkit.tools.t3_thread_group, environmentId, {
              threadId: launched.threadId,
              action: "group",
              group,
            }),
          `${environmentId}:${launched.threadId}`,
        );
        return launched;
      }).pipe(Effect.orElseSucceed(() => launched)),
  ),
  t3_thread_import: McpToolAccess.startsThreads(
    (input) => input,
    (input, { runtimeMode, interactionMode, linkOrigin }) =>
      Effect.gen(function* () {
        // The receiving half of a move, which only arrives over a link.
        const scope = yield* McpInvocationContext.McpInvocationContext;
        if (scope.client?.linked !== true)
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "Only a linked environment moving a thread here can import one.",
          });
        if (input.messages.some((message) => Option.isNone(DateTime.make(message.createdAt))))
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Every message needs a createdAt that is a date.",
          });
        const projects = yield* access;
        const project = yield* projects
          .getById(input.projectId)
          .pipe(Effect.mapError(unavailable), Effect.map(Option.getOrUndefined));
        if (project === undefined)
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "The project was not found.",
          });
        if (input.subagentBranches?.length && input.bundle === undefined)
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Subagent branches require a Git bundle.",
          });
        if (input.worktreePath !== undefined && input.bundle !== undefined)
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "A bundle lands in a new worktree; omit worktreePath.",
          });
        const worktreePath =
          input.worktreePath === undefined
            ? undefined
            : yield* projectWorktreePath(project.workspaceRoot, input.worktreePath);
        const cwd = worktreePath ?? project.workspaceRoot;
        const registry = yield* ProviderRegistry.ProviderRegistry;
        const { instanceId, options } = input.modelSelection;
        let providers = yield* registry.getProviders;
        const workspaceSnapshot = providers
          .find((candidate) => candidate.instanceId === instanceId)
          ?.workspaceSnapshots?.find((snapshot) => snapshot.cwd === cwd);
        if (runtimeMode !== "full-access" && options?.length && workspaceSnapshot === undefined) {
          const scanCwd = yield* projects.workspaceScanDirectory(cwd);
          providers = yield* registry.refreshWorkspaceSnapshot({ instanceId, cwd, scanCwd });
        }
        const provider = OrchestrationMcp.withWorkspaceModels(providers, cwd).find(
          (candidate) => candidate.instanceId === instanceId,
        );
        yield* refuseAgentModePick({
          callerRuntimeMode: runtimeMode,
          picked: input.modelSelection.options,
          descriptors: providerOptionDescriptors(provider),
          held: undefined,
        });
        // A mode this provider does not offer steps down, so the thread shows what it runs in.
        const offeredMode = yield* resolveRuntimeMode(runtimeMode, undefined, {
          modelSelection: input.modelSelection,
          supportedRuntimeModes: provider?.supportedRuntimeModes,
        });
        const imports = yield* ThreadImportService.ThreadImportService;
        const handoffs = yield* HandoffImport.HandoffImport;
        const bundle = input.bundle;
        const workspace =
          bundle === undefined
            ? undefined
            : handoffs.applyBundle({
                projectId: input.projectId,
                repoRoot: project.workspaceRoot,
                handoffId: input.source.handoffId,
                fenced: linkOrigin !== undefined && linkOriginIsFenced(linkOrigin),
                bundle,
                subagentBranches: input.subagentBranches,
                uploadOwner: McpInvocationContext.pendingUploadOwner(scope),
              });
        // A moved thread keeps its group only where Thread groups is on.
        const { group, ...moved } = input;
        return yield* imports
          .importThread({
            ...moved,
            ...(scope.threadGroups === true && group !== undefined ? { group } : {}),
            ...(worktreePath === undefined ? {} : { worktreePath }),
            runtimeMode: offeredMode,
            interactionMode,
            linkOrigin,
            ...(workspace === undefined ? {} : { workspace }),
          })
          .pipe(
            Effect.mapError((error) =>
              error._tag === "OrchestratorMcpFailure"
                ? error
                : new OrchestratorMcpFailure({
                    code:
                      error._tag === "ThreadImportProjectMismatchError" ||
                      error._tag === "ThreadImportOtherLinkError"
                        ? "invalid_request"
                        : "orchestration_error",
                    message: error.message,
                  }),
            ),
          );
      }),
    // A moved thread carries the link that moved it, like a launch.
    "stamped",
  ),
  t3_compute_land: McpToolAccess.writes(
    (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        if (scope.client?.linked !== true)
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "Only a linked environment landing its compute result here can call this.",
          });
        if (scope.client.access !== "full-access")
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message:
              "Landing a compute result needs the delegating peer at full access; this link is below it.",
          });
        const peerEnvironmentId = scope.client.peerEnvironmentId;
        if (peerEnvironmentId === undefined)
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message:
              "A land call must come from its peer link session, which names no environment.",
          });
        if (input.sourceEnvironmentId !== peerEnvironmentId)
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "The result was not sent by the peer its session belongs to.",
          });
        if (!input.resultBranch.startsWith("remote/"))
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Compute results land only on their recorded remote/… branch.",
          });
        const compute = yield* Effect.serviceOption(ComputeService.ComputeService).pipe(
          Effect.flatMap(
            Option.match({
              onNone: () =>
                Effect.fail(
                  new OrchestratorMcpFailure({
                    code: "orchestration_error",
                    message: "Landing compute results is not available on this machine.",
                  }),
                ),
              onSome: Effect.succeed,
            }),
          ),
        );
        const delegation = yield* compute.delegationById(input.resultId);
        if (Option.isNone(delegation))
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: `This machine did not delegate compute result ${input.resultId}, so it cannot land here.`,
          });
        if (delegation.value.environmentId !== peerEnvironmentId)
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "This result was delegated to another machine, not to the calling peer.",
          });
        if (delegation.value.resultBranch !== input.resultBranch)
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: `This result lands on ${delegation.value.resultBranch}, recorded when it was delegated.`,
          });
        if (parseThreadSegmentFromAttachmentId(input.attachmentId) !== "pending") {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "The bundle must be a pending upload from t3_attachment_prepare_upload.",
          });
        }
        const config = yield* ServerConfig.ServerConfig;
        const fileSystem = yield* FileSystem.FileSystem;
        const owners = yield* Effect.serviceOption(PendingUploadOwners.PendingUploadOwners);
        if (
          Option.isSome(owners) &&
          !owners.value.owns(input.attachmentId, McpInvocationContext.pendingUploadOwner(scope))
        ) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Only the caller that prepared a pending upload can land it.",
          });
        }
        const bundlePath = resolveAttachmentPathById({
          attachmentsDir: config.attachmentsDir,
          attachmentId: input.attachmentId,
        });
        if (bundlePath === null) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "The result bundle upload was not found. Send it again.",
          });
        }
        if (input.repositoryKey === null) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "The result names no repository, so its project here cannot be found.",
          });
        }
        const projects = yield* access;
        const identities = yield* Effect.serviceOption(
          RepositoryIdentityResolver.RepositoryIdentityResolver,
        );
        let target: ResolvedLandTarget | undefined;
        // Prefer the host-recorded originating project when it still points at
        // this repository, avoiding unrelated workspace scans and refreshes.
        if (delegation.value.projectId !== undefined) {
          const originating = yield* projects.getById(delegation.value.projectId).pipe(
            Effect.map(Option.getOrUndefined),
            Effect.orElseSucceed(() => undefined),
          );
          if (originating !== undefined) {
            const rootResolution = resolveStoredPathSync(originating.workspaceRoot);
            if (rootResolution.status !== "blocked") {
              const rootPath = rootResolution.path;
              let identity = Option.isSome(identities)
                ? yield* identities.value.resolve(rootPath).pipe(Effect.orElseSucceed(() => null))
                : (originating.repositoryIdentity ?? null);
              if (Option.isSome(identities)) {
                if (
                  identity === null ||
                  !repositoryIdentityNamesKey(identity, input.repositoryKey)
                ) {
                  identity = yield* identities.value
                    .resolve(rootPath, { refresh: true })
                    .pipe(Effect.orElseSucceed(() => null));
                } else {
                  identity = yield* identities.value
                    .resolve(rootPath, { localOnly: true })
                    .pipe(Effect.orElseSucceed(() => null));
                }
              }
              if (identity != null && repositoryIdentityNamesKey(identity, input.repositoryKey)) {
                target = { project: originating, rootPath };
              }
            }
          }
        }
        if (target === undefined) {
          const matches: Array<ResolvedLandTarget> = [];
          const needsVerify: Array<ResolvedLandTarget> = [];
          const staleCandidates: Array<ResolvedLandTarget> = [];
          let cursor = 0;
          while (true) {
            const page = yield* projects
              .listPage({ cursor, limit: 100 })
              .pipe(Effect.mapError(unavailable));
            for (const project of page.projects) {
              const rootResolution = resolveStoredPathSync(project.workspaceRoot);
              if (rootResolution.status === "blocked") continue;
              const rootPath = rootResolution.path;
              if (Option.isNone(identities)) {
                if (
                  project.repositoryIdentity != null &&
                  repositoryIdentityNamesKey(project.repositoryIdentity, input.repositoryKey)
                ) {
                  matches.push({ project, rootPath });
                }
                continue;
              }
              const cached = yield* identities.value
                .resolve(rootPath)
                .pipe(Effect.orElseSucceed(() => null));
              if (cached !== null && repositoryIdentityNamesKey(cached, input.repositoryKey)) {
                matches.push({ project, rootPath });
              } else if (
                cached === null &&
                project.repositoryIdentity != null &&
                repositoryIdentityNamesKey(project.repositoryIdentity, input.repositoryKey)
              ) {
                needsVerify.push({ project, rootPath });
              } else {
                staleCandidates.push({ project, rootPath });
              }
            }
            if (page.nextCursor === null) break;
            cursor = page.nextCursor;
          }
          if (Option.isSome(identities)) {
            if (matches.length === 1) {
              const verified = yield* identities.value
                .resolve(matches[0]!.rootPath, { localOnly: true })
                .pipe(Effect.orElseSucceed(() => null));
              if (verified === null || !repositoryIdentityNamesKey(verified, input.repositoryKey)) {
                matches.length = 0;
              }
            }
            const seen = getLandRefreshMap(identities.value);
            const now = yield* Clock.currentTimeMillis;
            if (matches.length < 2) {
              for (const candidate of needsVerify) {
                const refreshed = yield* readLandFresh(identities.value, candidate.rootPath);
                rememberLandRefresh(seen, candidate.rootPath, {
                  checkedAt: now,
                  identity: refreshed,
                });
                if (
                  refreshed !== null &&
                  repositoryIdentityNamesKey(refreshed, input.repositoryKey)
                ) {
                  matches.push(candidate);
                }
                if (matches.length >= 2) break;
              }
            }
            if (matches.length < 2) {
              for (const candidate of staleCandidates) {
                const previous = seen.get(candidate.rootPath);
                let refreshed: RepositoryIdentity | null;
                if (
                  previous !== undefined &&
                  now - previous.checkedAt < STALE_LAND_REFRESH_COOLDOWN_MS
                ) {
                  refreshed = previous.identity;
                } else {
                  refreshed = yield* readLandFresh(identities.value, candidate.rootPath);
                  rememberLandRefresh(seen, candidate.rootPath, {
                    checkedAt: now,
                    identity: refreshed,
                  });
                }
                if (
                  refreshed !== null &&
                  repositoryIdentityNamesKey(refreshed, input.repositoryKey)
                ) {
                  matches.push(candidate);
                }
                if (matches.length >= 2) break;
              }
            }
          }
          if (matches.length !== 1) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message:
                matches.length === 0
                  ? `No project here has this repository (${input.repositoryKey}). The result stays pending there until it does.`
                  : "Several projects here have this repository. The result stays pending there until one is removed or renamed.",
            });
          }
          target = matches[0]!;
        }
        const cleanupUpload = deletePendingAttachment(input.attachmentId).pipe(
          Effect.provideService(ServerConfig.ServerConfig, config),
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.ignore,
          Effect.andThen(
            Option.isSome(owners) ? owners.value.forget(input.attachmentId) : Effect.void,
          ),
        );
        const landed = yield* compute
          .landOnHost({
            repoRoot: target.rootPath,
            bundlePath,
            resultId: input.resultId,
            branch: input.resultBranch,
            tip: input.tip,
            snapshot: input.snapshot,
            status: input.status,
            summary: input.summary,
            senderEnvironmentId: peerEnvironmentId,
          })
          .pipe(
            Effect.mapError(
              (error) =>
                new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: `Could not land the result on ${input.resultBranch}: ${error.message}`,
                }),
            ),
            Effect.ensuring(cleanupUpload),
          );
        return {
          resultId: input.resultId,
          branch: landed.branch,
          tip: input.tip,
          alreadyLanded: landed.alreadyLanded,
        };
      }),
    { linkedCallers: "allowed" },
  ),
  t3_thread_delegated_bypass: McpToolAccess.writes(
    (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const peerEnvironmentId = scope.client?.peerEnvironmentId;
        if (scope.client?.linked !== true || peerEnvironmentId === undefined) {
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message:
              "Only the linked environment a thread was delegated from can mirror its resource-queue bypass.",
          });
        }
        const { threads } = yield* readCaller();
        const shell = yield* threads
          .getThreadShell(input.threadId)
          .pipe(Effect.mapError(unavailable));
        const senderThread = scope.client?.senderThread;
        if (
          shell === null ||
          shell.delegatedFrom == null ||
          shell.delegatedFrom.environmentId !== peerEnvironmentId ||
          senderThread === undefined ||
          senderThread.environmentId !== peerEnvironmentId ||
          senderThread.threadId !== shell.delegatedFrom.threadId
        ) {
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message:
              "This thread was not delegated from the calling linked environment, so its bypass grant is not theirs to set.",
          });
        }
        const result = yield* threads
          .dispatch({
            type: "thread.delegated-bypass.set",
            commandId: yield* newCommandId(),
            threadId: input.threadId,
            enabled: input.enabled,
          })
          .pipe(Effect.mapError(dispatchFailure));
        return { sequence: result.sequence };
      }),
    { linkedCallers: "allowed" },
  ),
  t3_compute_outbox_pull: McpToolAccess.writes((input) => computeOutboxPull(input), {
    linkedCallers: "allowed",
  }),
  t3_compute_outbox_ack: McpToolAccess.writes((input) => computeOutboxAck(input), {
    linkedCallers: "allowed",
  }),
  t3_compute_outbox_retry: McpToolAccess.writes((input) => computeOutboxRetry(input)),
  t3_compute_outbox_list: McpToolAccess.reads(() =>
    Effect.gen(function* () {
      const compute = yield* Effect.serviceOption(ComputeService.ComputeService).pipe(
        Effect.flatMap(
          Option.match({
            onNone: () =>
              Effect.fail(
                new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: "The compute outbox is not available on this machine.",
                }),
              ),
            onSome: Effect.succeed,
          }),
        ),
      );
      const entries = yield* compute.listOutbox();
      const scope = yield* McpInvocationContext.McpInvocationContext;
      // A linked peer sees only results delegated to it, never other hosts'.
      return {
        entries:
          scope.client?.linked === true
            ? entries.filter((entry) => entry.hostEnvironmentId === scope.client?.peerEnvironmentId)
            : entries,
      };
    }),
  ),
  t3_compute_outbox_discard: McpToolAccess.writes((input) =>
    Effect.gen(function* () {
      const compute = yield* Effect.serviceOption(ComputeService.ComputeService).pipe(
        Effect.flatMap(
          Option.match({
            onNone: () =>
              Effect.fail(
                new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: "The compute outbox is not available on this machine.",
                }),
              ),
            onSome: Effect.succeed,
          }),
        ),
      );
      return { resultId: input.resultId, discarded: yield* compute.discard(input.resultId) };
    }),
  ),
  t3_project_list: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const projects = yield* access;
      // Identities are resolved: linked environments find this side's project by repository.
      const page = yield* projects
        .listPage({ cursor: input.cursor ?? 0, limit: input.limit ?? 20 })
        .pipe(Effect.mapError(unavailable));
      return { ...page, projects: page.projects.map(yield* withSavedProjectSettings) };
    }),
  ),
  t3_project_read: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const projects = yield* access;
      const result = yield* projects.getById(input.projectId).pipe(Effect.mapError(unavailable));
      if (Option.isNone(result))
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "The project was not found.",
        });
      return (yield* withSavedProjectSettings)(result.value);
    }),
  ),
  t3_project_create: McpToolAccess.writesEnvironment(
    ({ workspaceRoot, ...input }) =>
      Effect.gen(function* () {
        const projects = yield* Project.ProjectService;
        if (workspaceRoot === undefined) {
          // Only updates record model defaults; reject defaults that creation would silently drop.
          if (
            (input.scripts?.length ?? 0) > 0 ||
            (input.trackedFolders?.length ?? 0) > 0 ||
            input.createWorkspaceRootIfMissing !== undefined ||
            (input.defaultModelSelection !== undefined && input.defaultModelSelection !== null)
          )
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message:
                "A project started from its title takes only a title; set scripts or defaultModelSelection afterwards with t3_project_update.",
            });
          const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
          const created = yield* folders
            .createNamedProject({
              name: input.title,
              ...(input.scripts === undefined ? {} : { scripts: input.scripts }),
            })
            .pipe(
              Effect.mapError(
                (error) =>
                  new OrchestratorMcpFailure({
                    code: "orchestration_error",
                    message: error.message,
                  }),
              ),
            );
          const project = yield* projects
            .getById(created.projectId)
            .pipe(
              Effect.mapError(unavailable),
              Effect.flatMap(
                Option.match({ onNone: () => Effect.fail(unavailable()), onSome: Effect.succeed }),
              ),
            );
          return {
            ...(yield* withSavedProjectSettingsAfterCreate)(project),
            ...(created.commitError === undefined ? {} : { commitError: created.commitError }),
          };
        }
        if (input.defaultModelSelection !== undefined && input.defaultModelSelection !== null)
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message:
              "Creating a project does not set its default model; set defaultModelSelection afterwards with t3_project_update.",
          });
        const commandId = yield* newCommandId();
        const created = yield* projects
          .create({ ...input, workspaceRoot, commandId, projectId: ProjectId.make(commandId) })
          .pipe(Effect.mapError(projectFailure));
        return (yield* withSavedProjectSettingsAfterCreate)(created);
      }),
    // Linked work may bring the repository it works in; an existing
    // registered workspace is still refused.
    { linkedCallers: "allowed" },
  ),
  t3_project_update: McpToolAccess.writesEnvironment((input) =>
    Effect.gen(function* () {
      const projects = yield* Project.ProjectService;
      const updated = yield* projects
        .update({ ...input, commandId: yield* newCommandId() })
        .pipe(Effect.mapError(projectFailure));
      return (yield* withSavedProjectSettings)(updated);
    }),
  ),
  t3_project_delete: McpToolAccess.writesEnvironment((input) =>
    Effect.gen(function* () {
      const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
      if (yield* folders.isScratchProject(input.projectId))
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message:
            '"No project" is the built-in scratch project and cannot be deleted through MCP. The user can remove it in Settings.',
        });
      const projects = yield* Project.ProjectService;
      const clones = yield* ProjectCloneTracker.ProjectCloneTracker;
      return yield* mutateProjectWithClone(projects, clones, {
        ...input,
        type: "project.delete",
        commandId: yield* newCommandId(),
      }).pipe(Effect.mapError(projectFailure));
    }),
  ),
  t3_project_clone: McpToolAccess.writesEnvironment(
    (input) =>
      Effect.gen(function* () {
        const repositories = yield* Repositories.SourceControlRepositoryService;
        // Agents' MCP calls have their own long budget, and an aborted call interrupts git.
        return yield* repositories.cloneRepository(input, { timeoutMs: null }).pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: error.detail,
              }),
          ),
        );
      }),
    // An existing destination is never adopted.
    { linkedCallers: "allowed" },
  ),
});
