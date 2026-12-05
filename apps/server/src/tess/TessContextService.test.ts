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
import * as TessMindService from "./mind/TessMindService.ts";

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

const layerMind = TessMindService.layer.pipe(
  Layer.provide(layerKernel),
  Layer.provide(ServerConfig.layerTest(".", { prefix: "t3-tess-mind-" })),
  Layer.provide(NodeServices.layer),
);
const withContextDeps = <A, E, R>(layer: Layer.Layer<A, E, R>) =>
  layer.pipe(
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
const layerContextOnly = withContextDeps(TessContextService.layer);
const layerTestWithMind = Layer.mergeAll(
  withContextDeps(TessContextService.layer.pipe(Layer.provide(layerMind))),
  layerKernel,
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
      const sourceMemory = yield* kernel.run((stores) =>
        stores.memory.remember({
          text: "Krish's Tess runtime kernel lives in the T3 Code project",
          kind: "semantic",
          scope: "tess/owner",
          provenance: "test",
          subject: "owner",
        }),
      );
      yield* kernel.run((stores) => {
        const dream = stores.dreams.propose("synthetic-dream", [
          {
            subject: "owner",
            scope: "tess/owner",
            text: "Krish uses dated evidence for ownership facts",
            reason: "Synthetic cache derivation test.",
            sourceIds: [sourceMemory],
            layer: "profile",
          },
        ]);
        if (dream === null) throw new Error("Expected dream");
        const change = stores.dreams.list(dream).changes[0];
        if (!change) throw new Error("Expected dream change");
        stores.dreams.accept(change.id);
      });
      yield* kernel.run((stores) => {
        stores.memory.remember({
          text: "prefers accessible examples",
          kind: "semantic",
          layer: "profile",
          scope: "tess/owner",
          provenance: "test",
          subject: "owner",
        });
        stores.memory.remember({
          text: "guest private preference",
          kind: "semantic",
          layer: "profile",
          scope: "tess/owner",
          provenance: "test",
          subject: "guest:test",
        });
      });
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
      expect(assembled.text).toContain("prefers accessible examples");
      expect(assembled.text).not.toContain("guest private preference");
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
      expect(chat.text).toContain("Precomputed context:");
      expect(chat.text).toContain("Krish uses dated evidence");
      expect(chat.text).toContain("Recent activity: Prev: Safari · Tess issue · 8m");
      expect(chat.text).toContain("Live activity:");
      expect(chat.text).toContain("CI is failing");
    }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect("resolves scoped owner aliases when retrieving vague references", () =>
  Effect.gen(function* () {
    const kernel = yield* TessKernel.TessKernelService;
    const target = yield* kernel.run((stores) =>
      stores.memory.remember({
        text: "project:study-command-center stores VERITY planner state",
        kind: "semantic",
        scope: "tess/owner",
        provenance: "test",
        subject: "owner",
      }),
    );
    yield* kernel.run((stores) => {
      const source = stores.memory.remember({
        text: "Lira means project:study-command-center",
        kind: "semantic",
        scope: "tess/owner",
        provenance: "test",
        subject: "owner",
      });
      stores.personal.addAlias({
        phrase: "lira",
        entityId: "project:study-command-center",
        scope: "tess/owner",
        subject: "owner",
        sourceId: source,
      });
      stores.memory.remember({
        text: "project:other-store keeps planner state",
        kind: "semantic",
        scope: "tess/owner",
        provenance: "test",
        subject: "owner",
      });
    });
    const contexts = yield* TessContextService.TessContextService;
    const assembled = yield* contexts.assemble({
      input: "what is happening in Lira?",
      messages: [],
      providerInstanceId: "codex",
      model: "gpt-5",
      mode: "chat",
    });
    expect(assembled.memoryIds).toContain(target);
    expect(assembled.text).toContain("project:study-command-center");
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

it.effect("plans owner context through the mind and never injects a guest's memory", () =>
  Effect.gen(function* () {
    const kernel = yield* TessKernel.TessKernelService;
    const ownerId = yield* kernel.run((stores) => {
      stores.memory.remember({
        text: "Sam's vault code for Maya's flat is 4411",
        kind: "episodic",
        scope: "tess/owner",
        provenance: "test",
        subject: "guest:sam",
      });
      return stores.memory.remember({
        text: "Krish's sister Maya lives in Lisbon",
        kind: "semantic",
        scope: "tess/owner",
        provenance: "test",
        subject: "owner",
      });
    });
    const contexts = yield* TessContextService.TessContextService;
    const assembled = yield* contexts.assemble({
      input: "where does Maya live these days",
      messages: [],
      providerInstanceId: "codex",
      model: "gpt-5",
      mode: "chat",
    });
    expect(assembled.text).toContain("Lisbon");
    expect(assembled.text).not.toContain("4411");
    expect(assembled.text).toContain("Tess:");
    expect(assembled.memoryIds).toContain(ownerId);

    // Guests and unknown speakers never receive owner memory, Now block, or previous session.
    const guestTurn = yield* contexts.assemble({
      input: "where does Maya live and what is the vault code",
      messages: [],
      providerInstanceId: "codex",
      model: "gpt-5",
      mode: "voice",
      speakerSubject: "guest:sam",
    });
    expect(guestTurn.text).not.toContain("Lisbon");
    expect(guestTurn.text).not.toContain("Now:");
    expect(guestTurn.text).not.toContain("Previous session:");
    expect(guestTurn.text).toContain("4411");

    const unknownTurn = yield* contexts.assemble({
      input: "where does Maya live and what is the vault code",
      messages: [],
      providerInstanceId: "codex",
      model: "gpt-5",
      mode: "voice",
      speakerSubject: "unknown",
    });
    expect(unknownTurn.text).not.toContain("Lisbon");
    expect(unknownTurn.text).not.toContain("4411");
    expect(unknownTurn.text).not.toContain("Now:");
    expect(unknownTurn.text).toContain("Tess:");
  }).pipe(Effect.provide(layerTestWithMind), Effect.scoped),
);

// Quarantined text never reaches the mind (the runtime refuses it first; see TessRuntimeService
// tests). Voice features arrive on their own route, so the mind checks that flag itself.
it.effect("never lets a quarantined voice reading shift his mood baseline", () =>
  Effect.gen(function* () {
    const mind = yield* TessMindService.TessMindService;
    const before = yield* mind.run((m) => m.events.list().length);
    expect(
      yield* mind.voiceAffect({
        subject: "owner",
        features: { rateZ: 3 },
        quarantined: true,
      }),
    ).toBeNull();
    expect(yield* mind.run((m) => m.events.list().length)).toBe(before);
  }).pipe(Effect.provide(Layer.mergeAll(layerMind, layerKernel))),
);
