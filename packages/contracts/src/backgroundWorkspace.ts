import { Schema } from "effect";

import {
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { PreviewTabId } from "./preview.ts";

export const BackgroundWorkspaceSessionId = TrimmedNonEmptyString.check(Schema.isMaxLength(96));
export type BackgroundWorkspaceSessionId = typeof BackgroundWorkspaceSessionId.Type;

export const BackgroundWorkspaceState = Schema.Literals([
  "starting",
  "running",
  "paused",
  "stopping",
  "stopped",
  "failed",
]);
export type BackgroundWorkspaceState = typeof BackgroundWorkspaceState.Type;

export const BackgroundWorkspaceBrowserUrl = TrimmedNonEmptyString.check(
  Schema.isMaxLength(2048),
  Schema.isPattern(/^(?:https?:\/\/|about:blank$)/i),
);
export type BackgroundWorkspaceBrowserUrl = typeof BackgroundWorkspaceBrowserUrl.Type;

export const BackgroundWorkspacePermissionState = Schema.Literals([
  "granted",
  "denied",
  "not-determined",
  "unknown",
]);
export type BackgroundWorkspacePermissionState = typeof BackgroundWorkspacePermissionState.Type;

export const BackgroundWorkspacePermissions = Schema.Struct({
  screenRecording: BackgroundWorkspacePermissionState,
  accessibility: BackgroundWorkspacePermissionState,
});
export type BackgroundWorkspacePermissions = typeof BackgroundWorkspacePermissions.Type;

export const BackgroundWorkspaceDisplayFrame = Schema.Struct({
  x: Schema.Finite,
  y: Schema.Finite,
  width: PositiveInt,
  height: PositiveInt,
});
export type BackgroundWorkspaceDisplayFrame = typeof BackgroundWorkspaceDisplayFrame.Type;

export const BackgroundWorkspaceDisplay = Schema.Struct({
  displayId: NonNegativeInt,
  frame: BackgroundWorkspaceDisplayFrame,
  width: PositiveInt,
  height: PositiveInt,
});
export type BackgroundWorkspaceDisplay = typeof BackgroundWorkspaceDisplay.Type;

export const BackgroundWorkspaceWindow = Schema.Struct({
  windowId: PositiveInt,
  pid: Schema.Int,
  appName: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
  title: Schema.String.check(Schema.isMaxLength(512)),
  frame: Schema.optional(BackgroundWorkspaceDisplayFrame),
  bundleId: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(256))),
});
export type BackgroundWorkspaceWindow = typeof BackgroundWorkspaceWindow.Type;

export const BackgroundWorkspaceBrowserTab = Schema.Struct({
  tabId: PreviewTabId,
  url: Schema.NullOr(Schema.String),
  title: Schema.NullOr(Schema.String),
});
export type BackgroundWorkspaceBrowserTab = typeof BackgroundWorkspaceBrowserTab.Type;

export const BackgroundWorkspaceAuditEntry = Schema.Struct({
  id: TrimmedNonEmptyString.check(Schema.isMaxLength(96)),
  at: IsoDateTime,
  action: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  target: Schema.optional(Schema.String.check(Schema.isMaxLength(1024))),
  status: Schema.Literals(["succeeded", "failed", "refused"]),
  detail: Schema.optional(Schema.String.check(Schema.isMaxLength(2048))),
});
export type BackgroundWorkspaceAuditEntry = typeof BackgroundWorkspaceAuditEntry.Type;

export const BackgroundWorkspaceSnapshot = Schema.Struct({
  id: BackgroundWorkspaceSessionId,
  threadId: Schema.NullOr(ThreadId),
  label: TrimmedNonEmptyString.check(Schema.isMaxLength(160)),
  state: BackgroundWorkspaceState,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  nativeAvailable: Schema.Boolean,
  degraded: Schema.Boolean,
  diagnostics: Schema.Array(Schema.String.check(Schema.isMaxLength(1024))).check(
    Schema.isMaxLength(16),
  ),
  permissions: BackgroundWorkspacePermissions,
  display: Schema.NullOr(BackgroundWorkspaceDisplay),
  windows: Schema.Array(BackgroundWorkspaceWindow).check(Schema.isMaxLength(64)),
  browserTabs: Schema.Array(BackgroundWorkspaceBrowserTab).check(Schema.isMaxLength(16)),
  audit: Schema.Array(BackgroundWorkspaceAuditEntry).check(Schema.isMaxLength(80)),
  stoppedReason: Schema.optional(Schema.String.check(Schema.isMaxLength(1024))),
});
export type BackgroundWorkspaceSnapshot = typeof BackgroundWorkspaceSnapshot.Type;

export const BackgroundWorkspaceStartInput = Schema.Struct({
  threadId: Schema.optional(ThreadId),
  label: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(160))),
  width: Schema.optional(
    PositiveInt.check(Schema.isGreaterThanOrEqualTo(320), Schema.isLessThanOrEqualTo(3840)),
  ),
  height: Schema.optional(
    PositiveInt.check(Schema.isGreaterThanOrEqualTo(240), Schema.isLessThanOrEqualTo(2160)),
  ),
  browser: Schema.optional(
    Schema.Struct({
      url: Schema.optional(BackgroundWorkspaceBrowserUrl),
    }),
  ),
  allowedApps: Schema.optional(
    Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(1024))).check(
      Schema.isMaxLength(32),
    ),
  ),
});
export type BackgroundWorkspaceStartInput = typeof BackgroundWorkspaceStartInput.Type;

export const BackgroundWorkspaceStatusInput = Schema.Struct({
  sessionId: Schema.optional(BackgroundWorkspaceSessionId),
});
export type BackgroundWorkspaceStatusInput = typeof BackgroundWorkspaceStatusInput.Type;

export const BackgroundWorkspaceStatusResult = Schema.Struct({
  sessions: Schema.Array(BackgroundWorkspaceSnapshot).check(Schema.isMaxLength(32)),
});
export type BackgroundWorkspaceStatusResult = typeof BackgroundWorkspaceStatusResult.Type;

export const BackgroundWorkspaceSnapshotInput = Schema.Struct({
  sessionId: BackgroundWorkspaceSessionId,
  includeImage: Schema.optional(Schema.Boolean),
  target: Schema.optional(
    Schema.Union([
      Schema.TaggedStruct("display", {}),
      Schema.TaggedStruct("window", { windowId: PositiveInt }),
      Schema.TaggedStruct("browser", { tabId: Schema.optional(PreviewTabId) }),
    ]),
  ),
});
export type BackgroundWorkspaceSnapshotInput = typeof BackgroundWorkspaceSnapshotInput.Type;

export const BackgroundWorkspaceImage = Schema.Struct({
  mimeType: Schema.Literal("image/png"),
  data: Schema.String,
  width: PositiveInt,
  height: PositiveInt,
});
export type BackgroundWorkspaceImage = typeof BackgroundWorkspaceImage.Type;

export const BackgroundWorkspaceInspection = Schema.Struct({
  sessionId: BackgroundWorkspaceSessionId,
  capturedAt: IsoDateTime,
  accessibilityTree: Schema.Unknown,
  browserSnapshot: Schema.optional(Schema.Unknown),
  image: Schema.optional(BackgroundWorkspaceImage),
  diagnostics: Schema.Array(Schema.String.check(Schema.isMaxLength(1024))).check(
    Schema.isMaxLength(16),
  ),
});
export type BackgroundWorkspaceInspection = typeof BackgroundWorkspaceInspection.Type;

export const BackgroundWorkspaceActInput = Schema.Struct({
  sessionId: BackgroundWorkspaceSessionId,
  action: Schema.Union([
    Schema.TaggedStruct("launchApp", {
      bundleId: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(256))),
      path: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(1024))),
    }),
    Schema.TaggedStruct("openUrl", {
      url: BackgroundWorkspaceBrowserUrl,
    }),
    Schema.TaggedStruct("axPress", {
      pid: Schema.Int,
      ref: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
    }),
    Schema.TaggedStruct("axSetValue", {
      pid: Schema.Int,
      ref: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
      value: Schema.String.check(Schema.isMaxLength(8192)),
    }),
    Schema.TaggedStruct("click", {
      pid: Schema.Int,
      x: Schema.Finite,
      y: Schema.Finite,
      button: Schema.optional(Schema.Literals(["left", "right", "middle"])),
    }),
    Schema.TaggedStruct("type", {
      pid: Schema.Int,
      text: Schema.String.check(Schema.isMaxLength(8192)),
    }),
    Schema.TaggedStruct("key", {
      pid: Schema.Int,
      key: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
      modifiers: Schema.optional(
        Schema.Array(Schema.Literals(["Alt", "Control", "Meta", "Shift"])).check(
          Schema.isMaxLength(4),
        ),
      ),
    }),
    Schema.TaggedStruct("scroll", {
      pid: Schema.Int,
      deltaX: Schema.optional(Schema.Finite),
      deltaY: Schema.optional(Schema.Finite),
    }),
    Schema.TaggedStruct("browserClick", {
      tabId: Schema.optional(PreviewTabId),
      locator: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(2048))),
      x: Schema.optional(Schema.Finite),
      y: Schema.optional(Schema.Finite),
    }),
    Schema.TaggedStruct("browserType", {
      tabId: Schema.optional(PreviewTabId),
      text: Schema.String.check(Schema.isMaxLength(8192)),
      locator: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(2048))),
      clear: Schema.optional(Schema.Boolean),
    }),
    Schema.TaggedStruct("browserPress", {
      tabId: Schema.optional(PreviewTabId),
      key: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
      modifiers: Schema.optional(
        Schema.Array(Schema.Literals(["Alt", "Control", "Meta", "Shift"])).check(
          Schema.isMaxLength(4),
        ),
      ),
    }),
    Schema.TaggedStruct("browserScroll", {
      tabId: Schema.optional(PreviewTabId),
      deltaX: Schema.optional(Schema.Finite),
      deltaY: Schema.optional(Schema.Finite),
      locator: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(2048))),
    }),
    Schema.TaggedStruct("pause", {}),
    Schema.TaggedStruct("resume", {}),
  ]),
});
export type BackgroundWorkspaceActInput = typeof BackgroundWorkspaceActInput.Type;

export const BackgroundWorkspaceStopInput = Schema.Struct({
  sessionId: BackgroundWorkspaceSessionId,
  panic: Schema.optional(Schema.Boolean),
});
export type BackgroundWorkspaceStopInput = typeof BackgroundWorkspaceStopInput.Type;

export class BackgroundWorkspaceError extends Schema.TaggedError<BackgroundWorkspaceError>()(
  "BackgroundWorkspaceError",
  {
    operation: TrimmedNonEmptyString.check(Schema.isMaxLength(96)),
    sessionId: Schema.optional(BackgroundWorkspaceSessionId),
    reason: Schema.optional(Schema.String.check(Schema.isMaxLength(2048))),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return (
      this.reason ??
      (this.sessionId === undefined
        ? `Background workspace ${this.operation} failed.`
        : `Background workspace ${this.operation} failed for session ${this.sessionId}.`)
    );
  }
}

export const BackgroundWorkspaceEvent = Schema.Union([
  Schema.TaggedStruct("upserted", { snapshot: BackgroundWorkspaceSnapshot }),
  Schema.TaggedStruct("removed", { sessionId: BackgroundWorkspaceSessionId }),
]);
export type BackgroundWorkspaceEvent = typeof BackgroundWorkspaceEvent.Type;
