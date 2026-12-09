import { Schema } from "effect";

import { IsoDateTime, PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const ScreenControlSessionId = TrimmedNonEmptyString.check(Schema.isMaxLength(96));
export type ScreenControlSessionId = typeof ScreenControlSessionId.Type;

export const ScreenControlState = Schema.Literals([
  "starting",
  "active",
  "stopping",
  "stopped",
  "failed",
]);
export type ScreenControlState = typeof ScreenControlState.Type;

export const ScreenControlPermissionState = Schema.Literals([
  "granted",
  "denied",
  "not-determined",
  "unknown",
]);
export type ScreenControlPermissionState = typeof ScreenControlPermissionState.Type;

export const ScreenControlPermissions = Schema.Struct({
  screenRecording: ScreenControlPermissionState,
  accessibility: ScreenControlPermissionState,
});
export type ScreenControlPermissions = typeof ScreenControlPermissions.Type;

export const ScreenControlFrame = Schema.Struct({
  x: Schema.Finite,
  y: Schema.Finite,
  width: Schema.Finite,
  height: Schema.Finite,
});
export type ScreenControlFrame = typeof ScreenControlFrame.Type;

export const ScreenControlWindow = Schema.Struct({
  windowId: PositiveInt,
  pid: PositiveInt,
  appName: Schema.String,
  bundleId: Schema.optional(Schema.String),
  title: Schema.String,
  frame: ScreenControlFrame,
});
export type ScreenControlWindow = typeof ScreenControlWindow.Type;

export const ScreenControlAuditEntry = Schema.Struct({
  at: IsoDateTime,
  action: TrimmedNonEmptyString,
  detail: Schema.optional(Schema.String),
  x: Schema.optional(Schema.Finite),
  y: Schema.optional(Schema.Finite),
});
export type ScreenControlAuditEntry = typeof ScreenControlAuditEntry.Type;

export const ScreenControlSnapshot = Schema.Struct({
  sessionId: ScreenControlSessionId,
  state: ScreenControlState,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  available: Schema.Boolean,
  permissions: ScreenControlPermissions,
  windows: Schema.Array(ScreenControlWindow),
  audit: Schema.Array(ScreenControlAuditEntry),
  lastError: Schema.NullOr(Schema.String),
  stopReason: Schema.optional(Schema.String),
});
export type ScreenControlSnapshot = typeof ScreenControlSnapshot.Type;

export const ScreenControlStartInput = Schema.Struct({
  label: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(120))),
});
export type ScreenControlStartInput = typeof ScreenControlStartInput.Type;

export const ScreenControlStatusInput = Schema.Struct({
  sessionId: Schema.optional(ScreenControlSessionId),
});
export type ScreenControlStatusInput = typeof ScreenControlStatusInput.Type;

export const ScreenControlMouseButton = Schema.Literals(["left", "middle", "right"]);
export type ScreenControlMouseButton = typeof ScreenControlMouseButton.Type;

export const ScreenControlAction = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("capture"), windowId: Schema.optional(PositiveInt) }),
  Schema.Struct({ kind: Schema.Literal("windows") }),
  Schema.Struct({ kind: Schema.Literal("axTree"), pid: PositiveInt }),
  Schema.Struct({
    kind: Schema.Literal("activate"),
    pid: PositiveInt,
  }),
  Schema.Struct({
    kind: Schema.Literal("click"),
    pid: PositiveInt,
    x: Schema.Finite,
    y: Schema.Finite,
    button: Schema.optional(ScreenControlMouseButton),
  }),
  Schema.Struct({
    kind: Schema.Literal("type"),
    pid: PositiveInt,
    text: Schema.String.check(Schema.isMaxLength(4000)),
  }),
  Schema.Struct({
    kind: Schema.Literal("key"),
    pid: PositiveInt,
    key: TrimmedNonEmptyString.check(Schema.isMaxLength(32)),
    modifiers: Schema.optional(Schema.Array(Schema.Literals(["Shift", "Control", "Alt", "Meta"]))),
  }),
  Schema.Struct({
    kind: Schema.Literal("scroll"),
    pid: PositiveInt,
    deltaX: Schema.optional(Schema.Finite),
    deltaY: Schema.optional(Schema.Finite),
  }),
]);
export type ScreenControlAction = typeof ScreenControlAction.Type;

export const ScreenControlActInput = Schema.Struct({
  sessionId: ScreenControlSessionId,
  action: ScreenControlAction,
});
export type ScreenControlActInput = typeof ScreenControlActInput.Type;

export const ScreenControlActResult = Schema.Struct({
  snapshot: ScreenControlSnapshot,
  result: Schema.Unknown,
});
export type ScreenControlActResult = typeof ScreenControlActResult.Type;

export const ScreenControlStopInput = Schema.Struct({
  sessionId: Schema.optional(ScreenControlSessionId),
  reason: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(240))),
  panic: Schema.optional(Schema.Boolean),
});
export type ScreenControlStopInput = typeof ScreenControlStopInput.Type;

export const ScreenControlEvent = Schema.Union([
  Schema.Struct({ type: Schema.Literal("snapshot"), snapshot: ScreenControlSnapshot }),
  Schema.Struct({
    type: Schema.Literal("activity"),
    sessionId: ScreenControlSessionId,
    action: Schema.String,
    at: IsoDateTime,
    detail: Schema.optional(Schema.String),
    x: Schema.optional(Schema.Finite),
    y: Schema.optional(Schema.Finite),
  }),
  Schema.Struct({
    type: Schema.Literal("error"),
    sessionId: ScreenControlSessionId,
    message: Schema.String,
    at: IsoDateTime,
  }),
]);
export type ScreenControlEvent = typeof ScreenControlEvent.Type;

export class ScreenControlError extends Schema.TaggedError<ScreenControlError>()(
  "ScreenControlError",
  {
    operation: TrimmedNonEmptyString,
    sessionId: Schema.optional(ScreenControlSessionId),
    reason: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.reason;
  }
}
