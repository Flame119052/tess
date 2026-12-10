import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { OrchestratorMcpEnvironmentTarget } from "./orchestratorMcp.ts";

/**
 * A task forked into a linked environment: exact base commit and branch, as a
 * bundle the receiving launch applies into its own worktree. `computeId`
 * names both sides' branch and outbox entry, so retries land once.
 */
export const ComputeFork = Schema.Struct({
  computeId: TrimmedNonEmptyString,
  attachmentId: Schema.String,
  baseCommit: Schema.String,
  baseBranch: Schema.NullOr(Schema.String),
  /** The branch the finished result lands on in the delegating environment. */
  resultBranch: TrimmedNonEmptyString,
  /** Origin URL to clone once when this machine has no checkout of the repo yet. */
  baseRemoteUrl: Schema.optional(Schema.NullOr(Schema.String)),
});
export type ComputeFork = typeof ComputeFork.Type;

export const ComputeResultStatus = Schema.Literals([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);
export type ComputeResultStatus = typeof ComputeResultStatus.Type;

/**
 * A finished compute result handed back to the delegating environment: its
 * bundle (commits plus the working-tree snapshot, uploaded as a pending
 * attachment), the branch it lands on there, and the worker's own summary.
 * The same `resultId` landed twice lands once.
 */
export const ComputeLandInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  resultId: TrimmedNonEmptyString,
  sourceEnvironmentId: EnvironmentId,
  sourceThreadId: ThreadId,
  /** The sender's label for its machine, for the landed branch's name. */
  sourceLabel: TrimmedNonEmptyString,
  /** Canonical repository key of the sender's project, to find this side's. */
  repositoryKey: Schema.NullOr(Schema.String),
  resultBranch: TrimmedNonEmptyString,
  tip: Schema.String,
  snapshot: Schema.String,
  status: ComputeResultStatus,
  summary: Schema.String.check(Schema.isMaxLength(200_000)),
  attachmentId: Schema.String,
});
export type ComputeLandInput = typeof ComputeLandInput.Type;

export const ComputeLandResult = Schema.Struct({
  resultId: TrimmedNonEmptyString,
  branch: TrimmedNonEmptyString,
  tip: Schema.String,
  alreadyLanded: Schema.Boolean,
});
export type ComputeLandResult = typeof ComputeLandResult.Type;

/**
 * One finished result waiting in the sender's durable outbox: never deleted
 * until the host acknowledges it by landing it, visible here with its retry
 * count and last error, and discardable only by an explicit ask.
 */
export const ComputeOutboxEntry = Schema.Struct({
  resultId: TrimmedNonEmptyString,
  threadId: ThreadId,
  projectId: Schema.NullOr(ProjectId),
  worktreePath: Schema.String,
  branch: Schema.String,
  baseCommit: Schema.String,
  tip: Schema.String,
  snapshot: Schema.String,
  status: ComputeResultStatus,
  summary: Schema.String,
  resultBranch: TrimmedNonEmptyString,
  hostEnvironmentId: EnvironmentId,
  repositoryKey: Schema.NullOr(Schema.String),
  attempts: NonNegativeInt,
  lastError: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type ComputeOutboxEntry = typeof ComputeOutboxEntry.Type;

export const ComputeOutboxListResult = Schema.Struct({
  entries: Schema.Array(ComputeOutboxEntry),
});
export type ComputeOutboxListResult = typeof ComputeOutboxListResult.Type;

export const ComputeOutboxRetryInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  resultId: TrimmedNonEmptyString,
});
export type ComputeOutboxRetryInput = typeof ComputeOutboxRetryInput.Type;

export const ComputeOutboxRetryResult = Schema.Struct({
  resultId: TrimmedNonEmptyString,
  delivered: Schema.Boolean,
  branch: Schema.NullOr(Schema.String),
  error: Schema.NullOr(Schema.String),
});
export type ComputeOutboxRetryResult = typeof ComputeOutboxRetryResult.Type;

export const ComputeOutboxDiscardInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  resultId: TrimmedNonEmptyString,
});
export type ComputeOutboxDiscardInput = typeof ComputeOutboxDiscardInput.Type;

export const ComputeOutboxDiscardResult = Schema.Struct({
  resultId: TrimmedNonEmptyString,
  discarded: Schema.Boolean,
});
export type ComputeOutboxDiscardResult = typeof ComputeOutboxDiscardResult.Type;

/** The host's record of a landed result, read by the task's follower. */
export const ComputeLandedResult = Schema.Struct({
  resultId: TrimmedNonEmptyString,
  branch: TrimmedNonEmptyString,
  /** The peer that landed it, when this machine recorded it. */
  senderEnvironmentId: Schema.optional(EnvironmentId),
  tip: Schema.String,
  snapshot: Schema.String,
  status: ComputeResultStatus,
  summary: Schema.String,
  landedAt: Schema.String,
});
export type ComputeLandedResult = typeof ComputeLandedResult.Type;
