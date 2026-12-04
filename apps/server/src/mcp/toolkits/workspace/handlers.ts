import { BackgroundWorkspaceError, OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as McpToolAccess from "../../McpToolAccess.ts";
import * as BackgroundWorkspaceService from "../../../workspace/background/BackgroundWorkspaceService.ts";
import { WorkspaceToolkit } from "./tools.ts";

const isBackgroundWorkspaceError = Schema.is(BackgroundWorkspaceError);

const failure = (cause: unknown, fallback: string) =>
  new OrchestratorMcpFailure({
    code: isBackgroundWorkspaceError(cause) ? "orchestration_error" : "invalid_request",
    message: cause instanceof Error ? cause.message : fallback,
  });

const invoke = <A>(effect: Effect.Effect<A, BackgroundWorkspaceError>, fallback: string) =>
  effect.pipe(Effect.mapError((cause) => failure(cause, fallback)));

const handlers = {
  workspace_start: McpToolAccess.actsAsCaller((input) =>
    Effect.flatMap(BackgroundWorkspaceService.BackgroundWorkspaceService, (service) =>
      invoke(service.start(input), "Failed to start the background workspace."),
    ),
  ),
  workspace_status: McpToolAccess.readsAsCaller((input) =>
    Effect.flatMap(BackgroundWorkspaceService.BackgroundWorkspaceService, (service) =>
      invoke(service.status(input), "Failed to read background workspace status."),
    ),
  ),
  workspace_snapshot: McpToolAccess.readsAsCaller((input) =>
    Effect.flatMap(BackgroundWorkspaceService.BackgroundWorkspaceService, (service) =>
      invoke(service.snapshot(input), "Failed to snapshot the background workspace."),
    ),
  ),
  workspace_act: McpToolAccess.actsAsCaller((input) =>
    Effect.flatMap(BackgroundWorkspaceService.BackgroundWorkspaceService, (service) =>
      invoke(service.act(input), "Failed to act in the background workspace."),
    ),
  ),
  workspace_stop: McpToolAccess.actsAsCaller((input) =>
    Effect.flatMap(BackgroundWorkspaceService.BackgroundWorkspaceService, (service) =>
      invoke(service.stop(input), "Failed to stop the background workspace."),
    ),
  ),
} satisfies McpToolAccess.Handlers<typeof WorkspaceToolkit.tools>;

export const layer = McpToolAccess.toLayer(WorkspaceToolkit, handlers);
