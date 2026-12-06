import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { McpSchema, McpServer } from "effect/ai";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as ServerConfig from "../../../config.ts";
import { ThreadManagementService } from "../../../orchestration-v2/ThreadManagementService.ts";
import * as TessKernel from "../../../tess/TessKernelService.ts";
import * as TessSessionArchiveService from "../../../tess/TessSessionArchiveService.ts";
import { layerTessRuntimeTestSupport } from "../../../tess/testSupport.ts";
import { layerInProcessMcpServer, toolkitRegistration } from "../../McpHttpServer.ts";
import { McpInvocationContext } from "../../McpInvocationContext.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as TessHandlers from "./handlers.ts";
import { TessToolkit } from "./tools.ts";

const shell = liveThreadShell(ThreadId.make("thread:tess-test"));
const scope = {
  environmentId: EnvironmentId.make("mac"),
  capabilities: new Set(["orchestration"] as const),
  client: undefined,
  issuedAt: 1,
  requestNamespace: "tess-test",
  thread: {
    threadId: shell.id,
    providerSessionId: "session:tess",
    providerInstanceId: shell.providerInstanceId,
  },
};
const info = { name: "tess-test", version: "1" };
const decodeId = Schema.decodeUnknownEffect(Schema.Struct({ id: Schema.String }));
const decodeToken = Schema.decodeUnknownEffect(Schema.Struct({ token: Schema.String }));
const client = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: info,
  protocolVersion: "2025-06-18",
  initializePayload: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: info },
  getClient: Effect.die("unused"),
});
const harness = (allow: boolean) =>
  toolkitRegistration(TessToolkit, TessHandlers.layer).pipe(
    Layer.provideMerge(layerInProcessMcpServer),
    Layer.provide(
      Layer.mock(ThreadManagementService)({
        getThreadShell: () => Effect.succeed(shell),
        getShellSnapshot: () =>
          Effect.succeed({
            schemaVersion: 1,
            snapshotSequence: 1,
            threads: [shell],
            archivedThreads: [],
          }),
      }),
    ),
    Layer.provide(TessKernel.layer),
    Layer.provide(layerTessRuntimeTestSupport),
    Layer.provideMerge(TessSessionArchiveService.layer),
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown(allow ? { T3_TESS_RETENTION_OK: '[["codex","gpt-5"]]' } : {}),
      ),
    ),
    Layer.provide(ServerConfig.layerTest(".", { prefix: "t3-tess-tools-" })),
    Layer.provide(NodeServices.layer),
  );
const call = Effect.fnUntraced(function* (name: string, args: Record<string, unknown>) {
  const server = yield* McpServer.McpServer;
  return yield* server
    .callTool({ name, arguments: args })
    .pipe(
      Effect.provideService(McpSchema.McpServerClient, client),
      Effect.provideService(McpInvocationContext, scope),
    );
});

it.effect(
  "uses registered memory, profile, live activity, and genome tools against an isolated SQLite database",
  () =>
    Effect.gen(function* () {
      const saved = yield* call("tess_remember", { kind: "semantic", text: "take the tram" });
      const { id } = yield* decodeId(saved.structuredContent);
      expect(
        (yield* call("tess_memory_edit", { id, text: "take the tram home" })).structuredContent,
      ).toEqual({ id });
      expect((yield* call("tess_recall", { query: "tram" })).structuredContent).toMatchObject({
        memories: [{ id, text: "take the tram home" }],
      });
      expect((yield* call("tess_memory_pin", { id, pinned: true })).structuredContent).toEqual({
        id,
        pinned: true,
      });
      expect((yield* call("tess_memory_list", {})).structuredContent).toMatchObject({
        memories: [{ id, pinned: true }],
      });
      expect((yield* call("tess_inbox", {})).structuredContent).toEqual({ proposals: [] });
      expect((yield* call("tess_fleet_digest", {})).structuredContent).toEqual({
        digest: expect.stringContaining("running"),
      });
      expect((yield* call("tess_profile_view", {})).structuredContent).toHaveProperty("profile");
      expect(
        (yield* call("tess_profile_update", { tone: "direct" })).structuredContent,
      ).toHaveProperty("profile");
      expect((yield* call("tess_profile_reset", {})).structuredContent).toHaveProperty("profile");
      expect((yield* call("tess_live_activity", {})).structuredContent).toHaveProperty("state");
      expect(
        (yield* call("tess_live_activity_set_enabled", { enabled: false })).structuredContent,
      ).toMatchObject({ state: { enabled: false } });
      expect(
        (yield* call("tess_live_activity_dismiss", { activityId: "live-test" })).structuredContent,
      ).toMatchObject({ updated: true });
      expect(
        (yield* call("tess_live_activity_restore", { activityId: "live-test" })).structuredContent,
      ).toMatchObject({ updated: true });
      expect((yield* call("tess_activity_status", {})).structuredContent).toHaveProperty("status");
      expect((yield* call("tess_activity_list", { limit: 10 })).structuredContent).toEqual({
        entries: [],
      });
      expect(
        (yield* call("tess_activity_pause", { durationMs: 60_000 })).structuredContent,
      ).toHaveProperty("status");
      expect((yield* call("tess_activity_resume", {})).structuredContent).toHaveProperty("status");
      expect(
        (yield* call("tess_activity_exclude_app", { app: "com.apple.Safari" })).structuredContent,
      ).toHaveProperty("status");
      expect(
        (yield* call("tess_activity_include_app", { app: "com.apple.Safari" })).structuredContent,
      ).toHaveProperty("status");
      expect((yield* call("tess_activity_delete", { all: true })).structuredContent).toEqual({
        deleted: 0,
      });
      expect(
        (yield* call("tess_activity_deep_look", { keep: false, maxChars: 500 })).structuredContent,
      ).toMatchObject({ kept: false, memoryId: null });
      expect((yield* call("tess_activity_rollup", {})).structuredContent).toEqual({
        created: false,
        summary: null,
        memoryId: null,
        eventCount: 0,
      });

      const archives = yield* TessSessionArchiveService.TessSessionArchiveService;
      yield* archives.recordTurn({
        sessionId: "default-test",
        logicalSessionId: "default",
        startedAtMs: 1,
        turnMessages: [{ role: "user", content: "What were we doing?" }],
        trace: {
          messages: [{ role: "user", content: "What were we doing?" }],
          tools: [],
          confirmations: [],
          meta: {
            thread_id: "tess-runtime:default",
            title: "Tess",
            run_id: "turn-test",
            provider_instance: "tess-runtime:test",
            label: null,
            model: "test-model",
            outcome: "completed",
            started_at: "1970-01-01T00:00:00.000Z",
            first_token_ms: null,
            first_sentence_ms: null,
            total_ms: 1,
          },
        },
      });
      expect((yield* call("tess_sessions_list", {})).structuredContent).toMatchObject({
        sessions: [{ sessionId: "default-test", logicalSessionId: "default" }],
      });
      expect(
        (yield* call("tess_sessions_read", { sessionId: "default-test" })).structuredContent,
      ).toMatchObject({ session: { sessionId: "default-test", messageCount: 1, traceCount: 1 } });
      expect(
        (yield* call("tess_sessions_delete", { sessionId: "default-test" })).structuredContent,
      ).toEqual({ deleted: true });
      expect((yield* call("tess_sessions_list", {})).structuredContent).toEqual({ sessions: [] });

      const selector = { id };
      const preview = yield* call("tess_memory_forget", { selector, step: { phase: "preview" } });
      const { token } = yield* decodeToken(preview.structuredContent);
      expect(
        (yield* call("tess_memory_forget", { selector, step: { phase: "confirm", token } }))
          .structuredContent,
      ).toEqual({ phase: "confirm", deleted: 1 });
      expect((yield* call("tess_memory_list", {})).structuredContent).toEqual({ memories: [] });
    }).pipe(Effect.provide(harness(true))),
);

it.effect("denies private tool reads when the authenticated model is not allowlisted", () =>
  Effect.gen(function* () {
    for (const [tool, args] of [
      ["tess_recall", { query: "private" }],
      ["tess_memory_list", {}],
      ["tess_inbox", {}],
      ["tess_fleet_digest", {}],
    ] as const) {
      const result = yield* call(tool, args);
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain("owner-approved retention");
    }
  }).pipe(Effect.provide(harness(false))),
);
