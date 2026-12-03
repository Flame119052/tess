import * as Schema from "effect/Schema";
import { TrimmedNonEmptyString, EnvironmentId, ProjectId, ThreadId } from "./baseSchemas.ts";

export const TESS_WORKERS_STATE_PATH = "/api/tess/workers";
export const TESS_WORKERS_REFRESH_PATH = "/api/tess/workers/refresh";
export const TESS_WORKERS_STOP_PATH = "/api/tess/workers/stop";
export const TESS_WORKERS_EVENTS_PATH = "/api/tess/workers/events";

export const TessWorkerPhase = Schema.Literals([
  "idle",
  "starting",
  "running",
  "waiting_for_approval",
  "needs_input",
  "completed",
  "failed",
  "stopped",
]);
export type TessWorkerPhase = typeof TessWorkerPhase.Type;

export const TessWorkerFileChange = Schema.Struct({
  file: Schema.String,
  additions: Schema.NullOr(Schema.Finite),
  deletions: Schema.NullOr(Schema.Finite),
});
export type TessWorkerFileChange = typeof TessWorkerFileChange.Type;

export const TessWorkerView = Schema.Struct({
  worker: TrimmedNonEmptyString,
  environmentId: Schema.NullOr(EnvironmentId),
  machine: Schema.String,
  threadId: ThreadId,
  projectId: ProjectId,
  project: Schema.String,
  phase: TessWorkerPhase,
  title: Schema.String,
  startedByTess: Schema.Boolean,
  summary: Schema.NullOr(Schema.String),
  blocker: Schema.NullOr(Schema.String),
  filesChanged: Schema.Array(TessWorkerFileChange),
  link: Schema.NullOr(Schema.String),
  startedAt: Schema.String,
  updatedAt: Schema.String,
});
export type TessWorkerView = typeof TessWorkerView.Type;

export const TessWorkersStateResponse = Schema.Struct({
  workers: Schema.Array(TessWorkerView),
  unreachableMachines: Schema.Array(Schema.String),
  pendingAnnouncements: Schema.Array(TessWorkerView),
});
export type TessWorkersStateResponse = typeof TessWorkersStateResponse.Type;

export const TessWorkerStopRequest = Schema.Struct({
  worker: TrimmedNonEmptyString.check(Schema.isMaxLength(240)),
  reason: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(1_000))),
});
export type TessWorkerStopRequest = typeof TessWorkerStopRequest.Type;

export const TessWorkerStopStatus = Schema.Literals([
  "interrupt_requested",
  "no_active_run",
  "completed",
  "failed",
  "cancelled",
  "interrupted",
  "rolled_back",
]);
export type TessWorkerStopStatus = typeof TessWorkerStopStatus.Type;

export const TessWorkerStopResponse = Schema.Struct({
  worker: TessWorkerView,
  status: TessWorkerStopStatus,
});
export type TessWorkerStopResponse = typeof TessWorkerStopResponse.Type;

export const TessWorkerEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("workers_snapshot"),
    workers: Schema.Array(TessWorkerView),
    unreachableMachines: Schema.Array(Schema.String),
    at: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("worker_transition"),
    worker: TessWorkerView,
    from: Schema.NullOr(TessWorkerPhase),
    to: TessWorkerPhase,
    at: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("worker_announcement"),
    text: Schema.String,
    urgent: Schema.Boolean,
    workers: Schema.Array(Schema.String),
    at: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("worker_error"),
    operation: Schema.String,
    message: Schema.String,
    at: Schema.String,
  }),
]);
export type TessWorkerEvent = typeof TessWorkerEvent.Type;
