import { Schema } from "effect";

import { IsoDateTime, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { TessWorkerView } from "./tessWorkers.ts";

export const ComputerUseMode = Schema.Literals([
  "privateBrowser",
  "pairedBrowser",
  "backgroundWorkspace",
  "delegatedAgent",
  "realScreen",
]);
export type ComputerUseMode = typeof ComputerUseMode.Type;

export const ComputerUseTargetState = Schema.Literals([
  "starting",
  "active",
  "running",
  "waiting",
  "handoff",
  "paused",
  "stopping",
  "stopped",
  "failed",
]);
export type ComputerUseTargetState = typeof ComputerUseTargetState.Type;

export const ComputerUseTarget = Schema.Struct({
  mode: ComputerUseMode,
  targetId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  state: ComputerUseTargetState,
  label: Schema.optional(Schema.String.check(Schema.isMaxLength(240))),
  detail: Schema.optional(Schema.String.check(Schema.isMaxLength(1024))),
  updatedAt: IsoDateTime,
});
export type ComputerUseTarget = typeof ComputerUseTarget.Type;

export const ComputerUseRouteInput = Schema.Struct({
  task: TrimmedNonEmptyString.check(Schema.isMaxLength(1000)),
  preferredMode: Schema.optional(ComputerUseMode),
  url: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(2048))),
  allowedOrigins: Schema.optional(
    Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(240))).check(
      Schema.isMaxLength(32),
    ),
  ),
});
export type ComputerUseRouteInput = typeof ComputerUseRouteInput.Type;

export const ComputerUseDelegationCandidate = Schema.Struct({
  repo: Schema.String,
  confidence: Schema.Finite,
  evidence: Schema.Array(Schema.String),
  machines: Schema.Array(Schema.String),
});
export type ComputerUseDelegationCandidate = typeof ComputerUseDelegationCandidate.Type;

export const ComputerUseDelegationResult = Schema.Union([
  Schema.TaggedStruct("started", {
    worker: TessWorkerView,
    evidence: Schema.Array(Schema.String),
  }),
  Schema.TaggedStruct("clarification", {
    question: Schema.String,
    candidates: Schema.Array(ComputerUseDelegationCandidate),
  }),
]);
export type ComputerUseDelegationResult = typeof ComputerUseDelegationResult.Type;

export const ComputerUseDelegationAnswerInput = Schema.Struct({
  answer: TrimmedNonEmptyString.check(Schema.isMaxLength(500)),
});
export type ComputerUseDelegationAnswerInput = typeof ComputerUseDelegationAnswerInput.Type;

export const ComputerUseRouteResult = Schema.Struct({
  mode: ComputerUseMode,
  target: ComputerUseTarget,
  reason: TrimmedNonEmptyString.check(Schema.isMaxLength(500)),
  result: Schema.optional(Schema.Unknown),
  delegation: Schema.optional(ComputerUseDelegationResult),
});
export type ComputerUseRouteResult = typeof ComputerUseRouteResult.Type;

export const ComputerUseStatusInput = Schema.Struct({});
export type ComputerUseStatusInput = typeof ComputerUseStatusInput.Type;

export const ComputerUseStatusResult = Schema.Struct({
  targets: Schema.Array(ComputerUseTarget),
  lastRoute: Schema.NullOr(ComputerUseRouteResult),
});
export type ComputerUseStatusResult = typeof ComputerUseStatusResult.Type;

export const ComputerUseStopAllInput = Schema.Struct({
  reason: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(240))),
});
export type ComputerUseStopAllInput = typeof ComputerUseStopAllInput.Type;

export const ComputerUseStopError = Schema.Struct({
  mode: ComputerUseMode,
  targetId: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(128))),
  message: Schema.String.check(Schema.isMaxLength(1024)),
});
export type ComputerUseStopError = typeof ComputerUseStopError.Type;

export const ComputerUseStopAllResult = Schema.Struct({
  stopped: Schema.Array(ComputerUseTarget),
  errors: Schema.Array(ComputerUseStopError),
  stoppedAt: IsoDateTime,
});
export type ComputerUseStopAllResult = typeof ComputerUseStopAllResult.Type;

export const ComputerUseEvent = Schema.Union([
  Schema.Struct({ type: Schema.Literal("status"), status: ComputerUseStatusResult }),
  Schema.Struct({ type: Schema.Literal("route"), route: ComputerUseRouteResult }),
  Schema.Struct({ type: Schema.Literal("stopAll"), result: ComputerUseStopAllResult }),
  Schema.Struct({
    type: Schema.Literal("error"),
    message: Schema.String,
    at: IsoDateTime,
    mode: Schema.optional(ComputerUseMode),
  }),
]);
export type ComputerUseEvent = typeof ComputerUseEvent.Type;

export class ComputerUseError extends Schema.TaggedError<ComputerUseError>()("ComputerUseError", {
  operation: TrimmedNonEmptyString,
  mode: Schema.optional(ComputerUseMode),
  reason: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.reason;
  }
}
