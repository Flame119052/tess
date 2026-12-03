import { Schema } from "effect";

import { IsoDateTime, PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const BrowserExtensionId = TrimmedNonEmptyString.check(Schema.isMaxLength(96));
export type BrowserExtensionId = typeof BrowserExtensionId.Type;
export const BrowserExtensionSessionId = TrimmedNonEmptyString.check(Schema.isMaxLength(96));
export type BrowserExtensionSessionId = typeof BrowserExtensionSessionId.Type;
export const BrowserExtensionShareId = TrimmedNonEmptyString.check(Schema.isMaxLength(96));
export type BrowserExtensionShareId = typeof BrowserExtensionShareId.Type;

export const BrowserExtensionOriginPattern = TrimmedNonEmptyString.check(Schema.isMaxLength(240));
export type BrowserExtensionOriginPattern = typeof BrowserExtensionOriginPattern.Type;

export const BrowserExtensionBrowser = Schema.Struct({
  browserId: BrowserExtensionId,
  name: Schema.String,
  pairedAt: IsoDateTime,
  lastSeenAt: IsoDateTime,
  connected: Schema.Boolean,
});
export type BrowserExtensionBrowser = typeof BrowserExtensionBrowser.Type;

export const BrowserExtensionTab = Schema.Struct({
  tabId: PositiveInt,
  windowId: Schema.optional(PositiveInt),
  groupId: Schema.optional(PositiveInt),
  url: Schema.String,
  title: Schema.String,
  sharedByUser: Schema.Boolean,
});
export type BrowserExtensionTab = typeof BrowserExtensionTab.Type;

export const BrowserExtensionSharedTab = Schema.Struct({
  shareId: BrowserExtensionShareId,
  browserId: BrowserExtensionId,
  tabId: PositiveInt,
  windowId: Schema.optional(PositiveInt),
  url: Schema.String,
  title: Schema.String,
  sharedAt: IsoDateTime,
  expiresAt: IsoDateTime,
});
export type BrowserExtensionSharedTab = typeof BrowserExtensionSharedTab.Type;

export const BrowserExtensionSessionState = Schema.Literals([
  "active",
  "handoff",
  "stopping",
  "stopped",
  "failed",
]);
export type BrowserExtensionSessionState = typeof BrowserExtensionSessionState.Type;

export const BrowserExtensionAuditEntry = Schema.Struct({
  at: IsoDateTime,
  action: TrimmedNonEmptyString,
  detail: Schema.optional(Schema.String),
});
export type BrowserExtensionAuditEntry = typeof BrowserExtensionAuditEntry.Type;

export const BrowserExtensionSession = Schema.Struct({
  sessionId: BrowserExtensionSessionId,
  browserId: BrowserExtensionId,
  state: BrowserExtensionSessionState,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  allowedOrigins: Schema.Array(BrowserExtensionOriginPattern),
  tabs: Schema.Array(BrowserExtensionTab),
  audit: Schema.Array(BrowserExtensionAuditEntry),
  handoffReason: Schema.optional(Schema.String),
  lastError: Schema.NullOr(Schema.String),
});
export type BrowserExtensionSession = typeof BrowserExtensionSession.Type;

export const BrowserExtensionPairStartInput = Schema.Struct({
  label: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(80))),
});
export type BrowserExtensionPairStartInput = typeof BrowserExtensionPairStartInput.Type;

export const BrowserExtensionPairStartResult = Schema.Struct({
  code: TrimmedNonEmptyString,
  pairingText: TrimmedNonEmptyString,
  expiresAt: IsoDateTime,
  relayPort: PositiveInt,
});
export type BrowserExtensionPairStartResult = typeof BrowserExtensionPairStartResult.Type;

export const BrowserExtensionStatusInput = Schema.Struct({});
export type BrowserExtensionStatusInput = typeof BrowserExtensionStatusInput.Type;

export const BrowserExtensionStatusResult = Schema.Struct({
  relayPort: PositiveInt,
  browsers: Schema.Array(BrowserExtensionBrowser),
  sessions: Schema.Array(BrowserExtensionSession),
  sharedTabs: Schema.Array(BrowserExtensionSharedTab),
});
export type BrowserExtensionStatusResult = typeof BrowserExtensionStatusResult.Type;

export const BrowserExtensionUnpairInput = Schema.Struct({
  browserId: BrowserExtensionId,
});
export type BrowserExtensionUnpairInput = typeof BrowserExtensionUnpairInput.Type;

export const BrowserExtensionOpenInput = Schema.Struct({
  browserId: Schema.optional(BrowserExtensionId),
  url: TrimmedNonEmptyString.check(Schema.isMaxLength(2048)),
  allowedOrigins: Schema.Array(BrowserExtensionOriginPattern),
  shareId: Schema.optional(BrowserExtensionShareId),
});
export type BrowserExtensionOpenInput = typeof BrowserExtensionOpenInput.Type;

export const BrowserExtensionAction = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("read"), tabId: Schema.optional(PositiveInt) }),
  Schema.Struct({ kind: Schema.Literal("screenshot"), tabId: Schema.optional(PositiveInt) }),
  Schema.Struct({
    kind: Schema.Literal("open"),
    url: TrimmedNonEmptyString.check(Schema.isMaxLength(2048)),
  }),
  Schema.Struct({
    kind: Schema.Literal("click"),
    tabId: Schema.optional(PositiveInt),
    ref: TrimmedNonEmptyString.check(Schema.isMaxLength(160)),
  }),
  Schema.Struct({
    kind: Schema.Literal("type"),
    tabId: Schema.optional(PositiveInt),
    ref: TrimmedNonEmptyString.check(Schema.isMaxLength(160)),
    text: Schema.String.check(Schema.isMaxLength(4000)),
    submit: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    kind: Schema.Literal("scroll"),
    tabId: Schema.optional(PositiveInt),
    deltaX: Schema.optional(Schema.Finite),
    deltaY: Schema.optional(Schema.Finite),
  }),
  Schema.Struct({
    kind: Schema.Literal("handoff"),
    reason: TrimmedNonEmptyString.check(Schema.isMaxLength(240)),
    tabId: Schema.optional(PositiveInt),
  }),
  Schema.Struct({ kind: Schema.Literal("continue"), tabId: Schema.optional(PositiveInt) }),
  Schema.Struct({ kind: Schema.Literal("closeTab"), tabId: Schema.optional(PositiveInt) }),
]);
export type BrowserExtensionAction = typeof BrowserExtensionAction.Type;

export const BrowserExtensionActInput = Schema.Struct({
  sessionId: BrowserExtensionSessionId,
  action: BrowserExtensionAction,
});
export type BrowserExtensionActInput = typeof BrowserExtensionActInput.Type;

export const BrowserExtensionActResult = Schema.Struct({
  session: BrowserExtensionSession,
  result: Schema.Unknown,
});
export type BrowserExtensionActResult = typeof BrowserExtensionActResult.Type;

export const BrowserExtensionStopInput = Schema.Struct({
  sessionId: Schema.optional(BrowserExtensionSessionId),
  reason: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(240))),
});
export type BrowserExtensionStopInput = typeof BrowserExtensionStopInput.Type;

export const BrowserExtensionEvent = Schema.Union([
  Schema.Struct({ type: Schema.Literal("status"), status: BrowserExtensionStatusResult }),
  Schema.Struct({
    type: Schema.Literal("activity"),
    sessionId: BrowserExtensionSessionId,
    action: Schema.String,
    at: IsoDateTime,
    detail: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("error"),
    sessionId: Schema.optional(BrowserExtensionSessionId),
    message: Schema.String,
    at: IsoDateTime,
  }),
]);
export type BrowserExtensionEvent = typeof BrowserExtensionEvent.Type;

export class BrowserExtensionError extends Schema.TaggedError<BrowserExtensionError>()(
  "BrowserExtensionError",
  {
    operation: TrimmedNonEmptyString,
    sessionId: Schema.optional(BrowserExtensionSessionId),
    browserId: Schema.optional(BrowserExtensionId),
    reason: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.reason;
  }
}
