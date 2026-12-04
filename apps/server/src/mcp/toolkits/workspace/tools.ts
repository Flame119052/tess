import {
  BackgroundWorkspaceActInput,
  BackgroundWorkspaceInspection,
  BackgroundWorkspaceSnapshot,
  BackgroundWorkspaceSnapshotInput,
  BackgroundWorkspaceStartInput,
  BackgroundWorkspaceStatusInput,
  BackgroundWorkspaceStatusResult,
  BackgroundWorkspaceStopInput,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as BackgroundWorkspaceService from "../../../workspace/background/BackgroundWorkspaceService.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  BackgroundWorkspaceService.BackgroundWorkspaceService,
];

const WorkspaceStartTool = Tool.make("workspace_start", {
  description:
    "Start an isolated background macOS workspace with its own virtual display. Optional `browser.url` also opens a hidden agent browser tab. Native app targets are limited to `allowedApps` (bundle ids or exact app paths); omit it for a small system-app default. Never use this for windows outside the workspace.",
  parameters: BackgroundWorkspaceStartInput,
  success: BackgroundWorkspaceSnapshot,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Start background workspace")
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const WorkspaceStatusTool = Tool.make("workspace_status", {
  description:
    "List active background computer-use workspaces, their lifecycle state, permissions, owned windows, browser tabs, and recent audit entries. Pass `sessionId` for one session.",
  parameters: BackgroundWorkspaceStatusInput,
  success: BackgroundWorkspaceStatusResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Get background workspace status")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const WorkspaceSnapshotTool = Tool.make("workspace_snapshot", {
  description:
    "Read an actionable accessibility tree and optional PNG image from the isolated display, an owned native window, or the workspace browser tab. Use fresh element refs immediately because UI trees change.",
  parameters: BackgroundWorkspaceSnapshotInput,
  success: BackgroundWorkspaceInspection,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Snapshot background workspace")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const WorkspaceActTool = Tool.make("workspace_act", {
  description:
    "Act only inside one isolated workspace: launch an allowlisted app, press/set an accessibility ref, click/type/key/scroll an owned pid, drive the workspace browser, or pause/resume. Actions targeting non-owned pids or windows are refused.",
  parameters: BackgroundWorkspaceActInput,
  success: BackgroundWorkspaceSnapshot,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Act in background workspace")
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const WorkspaceStopTool = Tool.make("workspace_stop", {
  description:
    "Stop one background workspace, close its browser tabs, end its helper process, and destroy its virtual display. `panic:true` is the immediate kill-switch form.",
  parameters: BackgroundWorkspaceStopInput,
  success: BackgroundWorkspaceSnapshot,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Stop background workspace")
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const WorkspaceToolkit = Toolkit.make(
  WorkspaceStartTool,
  WorkspaceStatusTool,
  WorkspaceSnapshotTool,
  WorkspaceActTool,
  WorkspaceStopTool,
);
