import { emptyTessEntityPortableState } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TessActivityAwarenessService from "./TessActivityAwarenessService.ts";
import * as TessContextService from "./TessContextService.ts";
import * as TessIntentDecisionService from "./TessIntentDecisionService.ts";
import * as TessLiveAwarenessService from "./TessLiveAwarenessService.ts";
import * as TessMemoryService from "./TessMemoryService.ts";
import * as TessPersonalMemoryService from "./TessPersonalMemoryService.ts";
import * as TessDreamService from "./TessDreamService.ts";
import * as TessProactiveService from "./TessProactiveService.ts";
import * as TessProfileService from "./TessProfileService.ts";

const tessTestContextService: TessContextService.TessContextService["Service"] = {
  assemble: () => Effect.succeed(TessContextService.emptyContext),
};
const tessTestMemoryService: TessMemoryService.TessMemoryService["Service"] = {
  save: () => Effect.succeed({ id: "memory-test" }),
  list: () => Effect.succeed([]),
  exportMemories: () => Effect.succeed([]),
  edit: () => Effect.succeed({ updated: true as const }),
  correct: () => Effect.succeed({ id: "memory-corrected" }),
  pin: () => Effect.succeed({ updated: true as const }),
  forget: () =>
    Effect.succeed({
      phase: "preview" as const,
      token: "token",
      count: 0,
      matches: [],
    }),
  captureTurn: () => Effect.succeed([]),
  neverSay: Effect.succeed([]),
  notifyDreamChanged: Effect.void,
  events: Stream.empty,
};
const tessTestProactiveService: TessProactiveService.TessProactiveService["Service"] = {
  list: () => Effect.succeed({ enabled: false, suggestions: [], rateLimitedUntil: null }),
  evaluate: () => Effect.succeed({ enabled: false, rateLimited: false, suggestion: null }),
  dismiss: () =>
    Effect.fail(
      new TessProactiveService.TessProactiveError({
        code: "suggestion_not_found",
        detail: "not found",
      }),
    ),
  restore: () =>
    Effect.fail(
      new TessProactiveService.TessProactiveError({
        code: "suggestion_not_found",
        detail: "not found",
      }),
    ),
  exportState: Effect.succeed(emptyTessEntityPortableState.proactive),
  importState: () => Effect.void,
  events: Stream.empty,
};
const emptyStoredProfile = {
  profile: {
    preferredAnswerLength: null,
    tone: null,
    names: {},
    vocabulary: [],
    likes: [],
    dislikes: [],
  },
  revision: 0,
  updatedAt: "1970-01-01T00:00:00.000Z",
} as const;
const tessTestProfileService: TessProfileService.TessProfileService["Service"] = {
  get: Effect.succeed(emptyStoredProfile),
  update: () => Effect.succeed(emptyStoredProfile),
  reset: Effect.succeed(emptyStoredProfile),
  learn: () => Effect.succeed(null),
  events: Stream.empty,
};

const emptyLiveActivity = {
  id: "live-test",
  kind: "thread_focus" as const,
  summary: "Krish is looking at a test thread.",
  threadId: "thread-test",
  projectId: "project-test",
  occurredAt: "1970-01-01T00:00:00.000Z",
  sequence: 1,
  dismissedAt: null,
};
const tessTestLiveAwarenessService: TessLiveAwarenessService.TessLiveAwarenessService["Service"] = {
  state: Effect.succeed({
    enabled: true,
    focusedThreadId: "thread-test",
    focusedProjectId: "project-test",
    runningAgents: 0,
    items: [emptyLiveActivity],
  }),
  contextSummary: () => Effect.succeed("Krish is looking at a test thread."),
  setEnabled: (enabled) =>
    Effect.succeed({
      enabled,
      focusedThreadId: "thread-test",
      focusedProjectId: "project-test",
      runningAgents: 0,
      items: [emptyLiveActivity],
    }),
  dismiss: () => Effect.succeed({ updated: true as const, item: emptyLiveActivity }),
  restore: () => Effect.succeed({ updated: true as const, item: emptyLiveActivity }),
  exportState: Effect.succeed(emptyTessEntityPortableState.live),
  importState: () => Effect.void,
  ingest: () => Effect.void,
  events: Stream.empty,
};

const emptyActivityStatus = {
  settings: {
    enabled: true,
    pausedUntil: null,
    excludedApps: [],
    retentionDays: 7,
  },
  recording: true,
  permission: "granted" as const,
  permissionDetail: null,
  storageBytes: 0,
  eventCount: 0,
  lastEventAt: null,
  lastWriteAt: null,
  latestActivity: null,
  nowText: null,
  recentText: null,
  lastRollupAt: null,
  rollupCount: 0,
};
const tessTestActivityAwarenessService: TessActivityAwarenessService.TessActivityAwarenessService["Service"] =
  {
    status: Effect.succeed(emptyActivityStatus),
    list: () => Effect.succeed({ entries: [] }),
    ingest: () => Effect.void,
    pause: () => Effect.succeed(emptyActivityStatus),
    resume: () => Effect.succeed(emptyActivityStatus),
    setEnabled: (enabled) =>
      Effect.succeed({
        ...emptyActivityStatus,
        settings: { ...emptyActivityStatus.settings, enabled },
        recording: enabled,
      }),
    setRetentionDays: (retentionDays) =>
      Effect.succeed({
        ...emptyActivityStatus,
        settings: { ...emptyActivityStatus.settings, retentionDays },
      }),
    exclude: () => Effect.succeed(emptyActivityStatus),
    include: () => Effect.succeed(emptyActivityStatus),
    deleteRange: () => Effect.succeed({ deleted: 0 }),
    deepLook: () =>
      Effect.succeed({
        capture: {
          capturedAt: "1970-01-01T00:00:00.000Z",
          appName: "Test App",
          bundleId: "test.app",
          windowTitle: "Test window",
          urlHost: null,
          urlPath: null,
          source: "accessibility" as const,
          accessibilityText: "test capture",
          ocrText: null,
          screenshotUsed: false,
          secureInputSkipped: false,
          permission: "granted" as const,
          truncated: false,
        },
        kept: false,
        memoryId: null,
      }),
    rollupNow: () =>
      Effect.succeed({ created: false, summary: null, memoryId: null, eventCount: 0 }),
    events: Stream.empty,
  };

const tessTestIntentDecisionService: TessIntentDecisionService.TessIntentDecisionService["Service"] =
  {
    decide: (input) =>
      Effect.succeed({
        decision: input.wakeWordDetected ? ("act" as const) : ("ask" as const),
        reason: "test decision",
        confidence: 1,
      }),
  };

export const makeTessRuntimeTestSupport = (overrides?: {
  readonly context?: Partial<TessContextService.TessContextService["Service"]>;
  readonly memory?: Partial<TessMemoryService.TessMemoryService["Service"]>;
  readonly proactive?: Partial<TessProactiveService.TessProactiveService["Service"]>;
  readonly profile?: Partial<TessProfileService.TessProfileService["Service"]>;
  readonly live?: Partial<TessLiveAwarenessService.TessLiveAwarenessService["Service"]>;
  readonly activity?: Partial<TessActivityAwarenessService.TessActivityAwarenessService["Service"]>;
  readonly intent?: Partial<TessIntentDecisionService.TessIntentDecisionService["Service"]>;
}) =>
  Layer.mergeAll(
    Layer.succeed(TessContextService.TessContextService, {
      ...tessTestContextService,
      ...overrides?.context,
    }),
    Layer.succeed(TessMemoryService.TessMemoryService, {
      ...tessTestMemoryService,
      ...overrides?.memory,
    }),
    Layer.succeed(TessPersonalMemoryService.TessPersonalMemoryService, {
      state: Effect.succeed({ card: { text: "", bytes: 0 }, aliases: [], neverSay: [] }),
      act: Effect.fn("TessPersonalMemoryService.TessPersonalMemoryService.act")(() => Effect.void),
      events: Stream.empty,
    }),
    Layer.succeed(TessDreamService.TessDreamService, {
      list: Effect.succeed([]),
      control: Effect.succeed({
        settings: {
          enabled: false,
          allowRemote: true,
          idleMs: 900000,
          intervalMs: 3600000,
          dailyInputBytes: 200000,
          outputTokens: 1000,
        },
        status: "idle",
        usedInputBytes: 0,
        lastStarted: null,
        lastModel: null,
      }),
      setSettings: Effect.fn("TessDreamService.TessDreamService.setSettings")((settings) =>
        Effect.succeed({
          settings,
          status: "idle",
          usedInputBytes: 0,
          lastStarted: null,
          lastModel: null,
        }),
      ),
      get: Effect.fn("TessDreamService.TessDreamService.get")(() =>
        Effect.fail(new TessDreamService.TessDreamError({ code: "conflict_or_missing" })),
      ),
      act: Effect.fn("TessDreamService.TessDreamService.act")(() => Effect.void),
      run: Effect.fn("TessDreamService.TessDreamService.run")(() =>
        Effect.succeed({
          status: "skipped" as const,
          reason: "disabled",
          dreamId: null,
          proposals: 0,
          model: null,
        }),
      ),
      cancel: Effect.fn("TessDreamService.TessDreamService.cancel")(() =>
        Effect.succeed({ cancelled: false }),
      ),
      events: Stream.empty,
    }),
    Layer.succeed(TessProactiveService.TessProactiveService, {
      ...tessTestProactiveService,
      ...overrides?.proactive,
    }),
    Layer.succeed(TessProfileService.TessProfileService, {
      ...tessTestProfileService,
      ...overrides?.profile,
    }),
    Layer.succeed(TessLiveAwarenessService.TessLiveAwarenessService, {
      ...tessTestLiveAwarenessService,
      ...overrides?.live,
    }),
    Layer.succeed(TessActivityAwarenessService.TessActivityAwarenessService, {
      ...tessTestActivityAwarenessService,
      ...overrides?.activity,
    }),
    Layer.succeed(TessIntentDecisionService.TessIntentDecisionService, {
      ...tessTestIntentDecisionService,
      ...overrides?.intent,
    }),
  );

export const layerTessRuntimeTestSupport = makeTessRuntimeTestSupport();
