import * as Schema from "effect/Schema";
import { TrimmedNonEmptyString } from "./baseSchemas.ts";

export const TESS_BROWSER_STATE_PATH = "/api/tess/browser/state";
export const TESS_BROWSER_COMMAND_PATH = "/api/tess/browser/command";
export const TESS_BROWSER_CLOSE_PATH = "/api/tess/browser/close";
export const TESS_BROWSER_EVENTS_PATH = "/api/tess/browser/events";
export const TESS_EXCALIDRAW_STATE_PATH = "/api/tess/excalidraw/state";
export const TESS_EXCALIDRAW_COMMAND_PATH = "/api/tess/excalidraw/command";
export const TESS_EXCALIDRAW_CLOSE_PATH = "/api/tess/excalidraw/close";

export const TessBrowserTab = Schema.Struct({
  id: Schema.String,
  url: Schema.String,
  title: Schema.String,
  active: Schema.Boolean,
});
export type TessBrowserTab = typeof TessBrowserTab.Type;

export const TessBrowserState = Schema.Struct({
  running: Schema.Boolean,
  mode: Schema.Literals(["visible", "headless"]),
  pid: Schema.NullOr(Schema.Number),
  activeTabId: Schema.NullOr(Schema.String),
  tabs: Schema.Array(TessBrowserTab),
  lastAction: Schema.NullOr(Schema.String),
  lastActionAt: Schema.NullOr(Schema.String),
  lastError: Schema.NullOr(Schema.String),
});
export type TessBrowserState = typeof TessBrowserState.Type;

export const TessExcalidrawExportPaths = Schema.Struct({
  scene: Schema.String,
  svg: Schema.String,
  png: Schema.String,
});
export type TessExcalidrawExportPaths = typeof TessExcalidrawExportPaths.Type;

export const TessExcalidrawState = Schema.Struct({
  active: Schema.Boolean,
  target: Schema.NullOr(Schema.Literals(["local", "online"])),
  localUrl: Schema.NullOr(Schema.String),
  title: Schema.NullOr(Schema.String),
  theme: Schema.NullOr(Schema.Literals(["light", "dark"])),
  svg: Schema.optionalKey(Schema.String),
  nodeCount: Schema.Number,
  linkCount: Schema.Number,
  revision: Schema.Number,
  fallbackReason: Schema.NullOr(Schema.String),
  lastExportPaths: Schema.NullOr(TessExcalidrawExportPaths),
  updatedAt: Schema.NullOr(Schema.String),
  lastError: Schema.NullOr(Schema.String),
});
export type TessExcalidrawState = typeof TessExcalidrawState.Type;

export const TessBrowserCommandRequest = Schema.Union([
  Schema.Struct({ action: Schema.Literal("start") }),
  Schema.Struct({
    action: Schema.Literal("open"),
    url: TrimmedNonEmptyString.check(Schema.isMaxLength(2048)),
    newTab: Schema.optionalKey(Schema.Boolean),
    privateContext: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    action: Schema.Literal("read"),
    since: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(80))),
  }),
  Schema.Struct({
    action: Schema.Literal("find"),
    query: TrimmedNonEmptyString.check(Schema.isMaxLength(320)),
  }),
  Schema.Struct({
    action: Schema.Literal("click"),
    ref: TrimmedNonEmptyString.check(Schema.isMaxLength(80)),
  }),
  Schema.Struct({
    action: Schema.Literal("type"),
    ref: TrimmedNonEmptyString.check(Schema.isMaxLength(80)),
    text: Schema.String.check(Schema.isMaxLength(8000)),
    submit: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    action: Schema.Literal("scroll"),
    direction: Schema.Literals(["up", "down", "left", "right"]),
    amount: Schema.optionalKey(Schema.Number),
  }),
  Schema.Struct({ action: Schema.Literal("screenshot") }),
  Schema.Struct({
    action: Schema.Literal("switch_tab"),
    tabId: TrimmedNonEmptyString.check(Schema.isMaxLength(160)),
  }),
  Schema.Struct({
    action: Schema.Literal("close_tab"),
    tabId: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(160))),
  }),
]);
export type TessBrowserCommandRequest = typeof TessBrowserCommandRequest.Type;

export const TessExcalidrawCommandRequest = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("start"),
    title: TrimmedNonEmptyString.check(Schema.isMaxLength(240)),
    theme: Schema.optionalKey(Schema.Literals(["light", "dark"])),
    target: Schema.optionalKey(Schema.Literals(["local", "online", "auto"])),
  }),
  Schema.Struct({
    action: Schema.Literal("add_node"),
    id: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
    label: TrimmedNonEmptyString.check(Schema.isMaxLength(500)),
    kind: Schema.Literals(["concept", "system", "decision", "action", "note"]),
    group: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(120))),
  }),
  Schema.Struct({
    action: Schema.Literal("update_node"),
    id: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
    label: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(500))),
    kind: Schema.optionalKey(Schema.Literals(["concept", "system", "decision", "action", "note"])),
    group: Schema.optionalKey(Schema.NullOr(Schema.String.check(Schema.isMaxLength(120)))),
  }),
  Schema.Struct({
    action: Schema.Literal("remove_node"),
    id: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
  }),
  Schema.Struct({
    action: Schema.Literal("connect"),
    from: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
    to: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
    label: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(240))),
  }),
  Schema.Struct({
    action: Schema.Literal("group"),
    id: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
    label: TrimmedNonEmptyString.check(Schema.isMaxLength(240)),
    nodeIds: Schema.Array(Schema.String.check(Schema.isMaxLength(120))),
  }),
  Schema.Struct({ action: Schema.Literal("export") }),
]);
export type TessExcalidrawCommandRequest = typeof TessExcalidrawCommandRequest.Type;

export const TessBrowserCommandResponse = Schema.Struct({
  ok: Schema.Boolean,
  action: Schema.String,
  data: Schema.Unknown,
});
export type TessBrowserCommandResponse = typeof TessBrowserCommandResponse.Type;

export const TessBrowserEvent = Schema.Union([
  Schema.Struct({ type: Schema.Literal("browser_state"), state: TessBrowserState }),
  Schema.Struct({
    type: Schema.Literal("browser_activity"),
    action: Schema.String,
    at: Schema.String,
    detail: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({ type: Schema.Literal("browser_closed"), at: Schema.String }),
  Schema.Struct({
    type: Schema.Literal("browser_error"),
    operation: Schema.String,
    message: Schema.String,
    at: Schema.String,
  }),
  Schema.Struct({ type: Schema.Literal("excalidraw_state"), state: TessExcalidrawState }),
  Schema.Struct({
    type: Schema.Literal("excalidraw_revision"),
    revision: Schema.Number,
    nodeCount: Schema.Number,
    linkCount: Schema.Number,
    at: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("excalidraw_exported"),
    paths: TessExcalidrawExportPaths,
    at: Schema.String,
  }),
  Schema.Struct({ type: Schema.Literal("excalidraw_closed"), at: Schema.String }),
]);
export type TessBrowserEvent = typeof TessBrowserEvent.Type;
