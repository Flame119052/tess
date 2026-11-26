import { expect, it } from "@effect/vitest";
import {
  BackgroundWorkspaceError,
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
  type BackgroundWorkspaceActInput,
  type BackgroundWorkspaceSnapshot,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadsLayer } from "../../McpToolAccess.testkit.ts";
import * as BackgroundWorkspaceService from "../../../workspace/background/BackgroundWorkspaceService.ts";
import * as WorkspaceHandlers from "./handlers.ts";
import { WorkspaceToolkit } from "./tools.ts";

const snapshot: BackgroundWorkspaceSnapshot = {
  id: "workspace-test",
  threadId: ThreadId.make("thread-1"),
  label: "Test workspace",
  state: "running",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  nativeAvailable: true,
  degraded: false,
  diagnostics: [],
  permissions: { screenRecording: "granted", accessibility: "granted" },
  display: {
    displayId: 5,
    frame: { x: -1440, y: 0, width: 1440, height: 900 },
    width: 1440,
    height: 900,
  },
  windows: [],
  browserTabs: [],
  audit: [],
};

it.effect("workspace handlers forward calls and map workspace failures to tool failures", () =>
  Effect.gen(function* () {
    const startedInputs: unknown[] = [];
    const actedInputs: BackgroundWorkspaceActInput[] = [];
    const serviceLayer = Layer.succeed(BackgroundWorkspaceService.BackgroundWorkspaceService, {
      start: (input) => {
        startedInputs.push(input);
        return Effect.succeed(snapshot);
      },
      status: () => Effect.succeed({ sessions: [snapshot] }),
      snapshot: () =>
        Effect.succeed({
          sessionId: snapshot.id,
          capturedAt: snapshot.updatedAt,
          accessibilityTree: null,
          diagnostics: [],
        }),
      act: (input) => {
        actedInputs.push(input);
        return Effect.fail(
          new BackgroundWorkspaceError({
            operation: "act",
            sessionId: input.sessionId,
            reason: "pid 999 is not owned by this workspace.",
          }),
        );
      },
      stop: () => Effect.succeed({ ...snapshot, state: "stopped" }),
      events: Stream.never,
    });
    const scope: McpInvocationContext.McpInvocationScope = {
      environmentId: EnvironmentId.make("environment-1"),
      requestNamespace: "provider-session-1",
      thread: {
        threadId: ThreadId.make("thread-1"),
        providerSessionId: "provider-session-1",
        providerInstanceId: ProviderInstanceId.make("codex"),
      },
      client: undefined,
      capabilities: new Set(),
      issuedAt: 0,
    };
    const dependencies = Layer.mergeAll(
      serviceLayer,
      Layer.succeed(McpInvocationContext.McpInvocationContext, scope),
      liveThreadsLayer,
    );
    const toolkit = yield* WorkspaceToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(WorkspaceHandlers.layer).pipe(
          Layer.provide(dependencies),
        ),
      ),
    );
    const started = yield* toolkit
      .handle("workspace_start", { label: "Test workspace" })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
    const acted = yield* toolkit
      .handle("workspace_act", {
        sessionId: snapshot.id,
        action: { _tag: "type", pid: 999, text: "outside" },
      })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
    expect(startedInputs).toEqual([{ label: "Test workspace" }]);
    expect(started.at(-1)?.result).toEqual(snapshot);
    expect(actedInputs).toHaveLength(1);
    expect(acted.at(-1)?.result).toMatchObject({
      _tag: "OrchestratorMcpFailure",
      code: "orchestration_error",
      message: "pid 999 is not owned by this workspace.",
    });
  }),
);
