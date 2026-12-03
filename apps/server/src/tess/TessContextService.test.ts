import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { type ApplicationStoredEvent, ProjectId, ThreadId } from "@t3tools/contracts";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ServerConfig from "../config.ts";
import { ThreadSearch } from "../orchestration-v2/ThreadSearch.ts";
import { ProjectService } from "../project/ProjectService.ts";
import * as TessActivityAwarenessService from "./TessActivityAwarenessService.ts";
import * as TessContextService from "./TessContextService.ts";
import * as TessKernel from "./TessKernelService.ts";
import * as TessLiveAwarenessService from "./TessLiveAwarenessService.ts";
import * as TessProfileService from "./TessProfileService.ts";
import * as TessSessionArchiveService from "./TessSessionArchiveService.ts";

const projectId = ProjectId.make("project:tess");
const threadId = ThreadId.make("thread:tess-runtime");

const layerKernel = TessKernel.layer.pipe(
  Layer.provide(
    ConfigProvider.layer(
      ConfigProvider.fromUnknown({ T3_TESS_RETENTION_OK: '[["codex","gpt-5"]]' }),
    ),
  ),
  Layer.provide(ServerConfig.layerTest(".", { prefix: "t3-tess-context-" })),
  Layer.provide(NodeServices.layer),
);
const layerProfile = TessProfileService.layer.pipe(Layer.provide(layerKernel));
const layerNoArchivedSessions = Layer.mock(TessSessionArchiveService.TessSessionArchiveService)({
  latestSummary: () =>
    Effect.succeed("Previous Tess session summary: Krish discussed the runtime kernel."),
});
const activityStatus = {
  settings: { enabled: true, pausedUntil: null, excludedApps: [], retentionDays: 7 },
  recording: true,
  permission: "granted" as const,
  permissionDetail: null,
  storageBytes: 128,
  eventCount: 2,
  lastEventAt: "2026-12-03T09:14:00.000Z",
  lastWriteAt: "2026-12-03T09:14:00.000Z",
  latestActivity: null,
  nowText: "Now: T3 Code · Tess runtime kernel · 2m",
  recentText: "Prev: Safari · Tess issue · 8m",
  lastRollupAt: null,
  rollupCount: 0,
};
const layerActivity = Layer.mock(TessActivityAwarenessService.TessActivityAwarenessService)({
  status: Effect.succeed(activityStatus),
});

const layerContextOnly = TessContextService.layer.pipe(
  Layer.provide(layerKernel),
  Layer.provide(layerProfile),
  Layer.provide(TessLiveAwarenessService.layerState),
  Layer.provide(layerNoArchivedSessions),
  Layer.provide(layerActivity),
  Layer.provide(
    Layer.mock(ThreadSearch)({
      searchThreads: () =>
        Effect.succeed({
          matches: [
            {
              threadId,
              projectId,
              title: "Tess runtime kernel",
              source: "title" as const,
            },
          ],
        }),
    }),
  ),
  Layer.provide(
    Layer.mock(ProjectService)({
      listShells: () =>
        Effect.succeed([
          {
            id: projectId,
            title: "T3 Code",
            workspaceRoot: "/work/t3code",
            archivedAt: null,
            repositoryIdentity: { canonicalKey: "github.com/Flame119052/t3code" },
          },
        ] as unknown as ReadonlyArray<never>),
    }),
  ),
);
const layerTest = Layer.mergeAll(
  layerContextOnly,
  layerKernel,
  layerProfile,
  TessLiveAwarenessService.layerState,
);

it.effect(
  "assembles memory, project, thread and recent transcript context within the voice budget",
  () =>
    Effect.gen(function* () {
      const kernel = yield* TessKernel.TessKernelService;
      yield* kernel.run((stores) =>
        stores.memory.remember({
          text: "Krish's Tess runtime kernel lives in the T3 Code project",
          kind: "semantic",
          scope: "tess/owner",
          provenance: "test",
        }),
      );
      const profiles = yield* TessProfileService.TessProfileService;
      yield* profiles.update({ tone: "direct", names: { "study app": "Lira" } });
      const live = yield* TessLiveAwarenessService.TessLiveAwarenessService;
      yield* live.ingest({
        sequence: 1,
        commandId: null,
        event: {
          type: "thread.pull-request-link-updated",
          threadId,
          occurredAt: DateTime.makeUnsafe(0),
          payload: { number: 12, snapshot: { checksState: "failing" } },
        },
      } as unknown as ApplicationStoredEvent);
      const contexts = yield* TessContextService.TessContextService;
      const assembled = yield* contexts.assemble({
        input: "the system I was talking about",
        messages: [
          { role: "user", content: "We were talking about the Tess runtime kernel" },
          { role: "assistant", content: "The runtime kernel in T3 Code." },
        ],
        providerInstanceId: "codex",
        model: "gpt-5",
      });
      expect(assembled.retentionOk).toBe(true);
      expect(assembled.memoryIds).toHaveLength(1);
      expect(assembled.projectIds).toEqual([projectId]);
      expect(assembled.threadIds).toEqual([threadId]);
      expect(assembled.text).toContain("Memory: Krish's Tess runtime kernel");
      expect(assembled.text).toContain("Project: T3 Code");
      expect(assembled.text).toContain("Thread: Tess runtime kernel");
      expect(assembled.text).toContain("Recent: Krish: We were talking");
      expect(assembled.text).toContain("Preferred tone: direct");
      expect(assembled.text).toContain("Now: T3 Code · Tess runtime kernel · 2m");
      expect(assembled.text).not.toContain("Recent activity:");
      expect(Buffer.byteLength(assembled.text)).toBeLessThanOrEqual(1_200);
      expect(Number.isFinite(assembled.assemblyMs)).toBe(true);
      expect(assembled.assemblyMs).toBeGreaterThanOrEqual(0);
      expect(assembled.assemblyMs).toBeLessThan(100);
      expect(assembled.sourceBytes).toBe(Buffer.byteLength(assembled.text));

      const chat = yield* contexts.assemble({
        input: "the system I was talking about",
        messages: [],
        providerInstanceId: "codex",
        model: "gpt-5",
        mode: "chat",
      });
      expect(chat.text).toContain("Recent activity: Prev: Safari · Tess issue · 8m");
      expect(chat.text).toContain("Live activity:");
      expect(chat.text).toContain("CI is failing");
    }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect("carries the previous session summary into the first turn of a new session", () =>
  Effect.gen(function* () {
    const contexts = yield* TessContextService.TessContextService;
    const assembled = yield* contexts.assemble({
      input: "what were we doing?",
      messages: [],
      providerInstanceId: "codex",
      model: "gpt-5",
      sessionId: "default",
    });
    expect(assembled.text).toContain(
      "Previous session: Previous Tess session summary: Krish discussed the runtime kernel.",
    );
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect("drops foreground activity and private memory when retention is not approved", () =>
  Effect.gen(function* () {
    const contexts = yield* TessContextService.TessContextService;
    const assembled = yield* contexts.assemble({
      input: "the system I was talking about",
      messages: [],
      providerInstanceId: "untrusted-provider",
      model: "untrusted-model",
      mode: "chat",
    });
    expect(assembled.retentionOk).toBe(false);
    expect(assembled.text).not.toContain("Now:");
    expect(assembled.text).not.toContain("Recent activity:");
    expect(assembled.text).not.toContain("Memory:");
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);
