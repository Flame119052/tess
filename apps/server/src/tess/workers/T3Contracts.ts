// Structural mirrors of the wire shapes in packages/contracts that Tess's worker tools read.
// Only the fields Tess uses are listed; the real values carry more and still fit.

/** OrchestrationV2RunStatus (packages/contracts/src/orchestrationV2.ts). */
export type T3RunStatus =
  | "preparing"
  | "queued"
  | "starting"
  | "running"
  | "waiting"
  | "completed"
  | "interrupted"
  | "failed"
  | "cancelled"
  | "rolled_back";

/** OrchestratorMcpThreadStatus: "idle" plus a run status. */
export type T3ThreadStatus = "idle" | T3RunStatus;

/** RepositoryIdentity (packages/contracts/src/environment.ts). */
export type T3RepositoryIdentity = {
  canonicalKey: string;
  locator?: { source: "git-remote"; remoteName: string; remoteUrl: string };
  webUrl?: string;
  rootPath?: string;
  displayName?: string;
  owner?: string;
  name?: string;
};

/** Project (packages/contracts/src/project.ts), as `t3_project_list` returns it. */
export type T3Project = {
  id: string;
  title: string;
  workspaceRoot: string;
  repositoryIdentity?: T3RepositoryIdentity | null | undefined;
  archivedAt?: string | null | undefined;
  deletedAt: string | null;
};

/** OrchestratorMcpThreadListItem, as `t3_thread_list` returns it. */
export type T3ThreadListItem = {
  threadId: string;
  projectId: string;
  title: string;
  link?: string | undefined;
  status: T3ThreadStatus;
  latestRunId: string | null;
  providerInstanceId: string;
  model: string;
  parentThreadId: string | null;
  relationshipToParent: "fork" | "subagent" | null;
  createdAt: string;
  updatedAt: string;
};

/** OrchestratorMcpThreadDetail. */
export type T3ThreadDetail = {
  threadId: string;
  projectId: string;
  title: string;
  link?: string | undefined;
  status: T3ThreadStatus;
  latestRunId: string | null;
  activeRunId: string | null;
  providerInstanceId: string;
  model: string;
  branch: string | null;
  worktreePath: string | null;
  pendingRequestCount: number;
  updatedAt: string;
};

/** OrchestratorMcpThreadRun. */
export type T3ThreadRun = {
  runId: string;
  status: T3RunStatus | "folded";
  foldedIntoRunId?: string;
  completedAt: string | null;
};

/**
 * OrchestratorMcpThreadTimelineItem. `type` is the turn item type; the ones Tess reads are
 * assistant_message, approval_request, user_input_request, file_change and error. `text` follows
 * turnItemText in apps/server/src/mcp/OrchestratorMcpService.ts.
 */
export type T3TimelineItem = {
  position: number;
  itemId: string;
  runId: string | null;
  type: string;
  status:
    | "idle"
    | "pending"
    | "running"
    | "waiting"
    | "completed"
    | "failed"
    | "cancelled"
    | "interrupted";
  title: string | null;
  text: string | null;
  updatedAt: string;
};

/** OrchestratorMcpThreadReadResult, read with `view: "activity"`. Items are newest first. */
export type T3ThreadReadResult = {
  thread: T3ThreadDetail;
  recentRuns: T3ThreadRun[];
  items: T3TimelineItem[];
};

/** ModelSelection wire shape. */
export type T3ModelSelection = { instanceId: string; model: string; options?: unknown[] };

/** OrchestrationV2ThreadLaunchWorkspaceStrategy. */
export type T3WorkspaceStrategy =
  | { type: "root"; branch?: string }
  | { type: "existing_worktree"; worktreePath: string; branch?: string }
  | { type: "worktree"; baseRef: string; branch?: string; startFromOrigin?: boolean };

/** `t3_thread_launch` input (apps/server/src/mcp/toolkits/project/tools.ts). */
export type T3LaunchInput = {
  environmentId?: string;
  projectId: string;
  title: string;
  message: string;
  modelSelection?: T3ModelSelection | undefined;
  workspaceStrategy?: T3WorkspaceStrategy | undefined;
  clientRequestId: string;
};

export type T3LaunchResult = {
  threadId: string;
  link?: string | undefined;
  projectId: string;
  runId: string | null;
  status: T3RunStatus | null;
};

/** OrchestratorMcpThreadSendInput / Result. */
export type T3SendInput = {
  environmentId?: string;
  threadId: string;
  message: string;
  mode?: "auto" | "queue" | "steer" | "restart" | undefined;
  clientRequestId: string;
};

export type T3SendResult = {
  threadId: string;
  link?: string | undefined;
  runId: string;
  status: T3RunStatus;
  delivery: "started" | "queued" | "steered" | "restarted";
};

/** OrchestratorMcpThreadInterruptInput / Result, with `stop: true` (the Stop button). */
export type T3StopInput = {
  environmentId?: string;
  threadId: string;
  stop: true;
  reason?: string | undefined;
  clientRequestId: string;
};

export type T3StopResult = {
  threadId: string;
  runId: string | null;
  status:
    | "interrupt_requested"
    | "no_active_run"
    | "completed"
    | "failed"
    | "cancelled"
    | "interrupted"
    | "rolled_back";
};
