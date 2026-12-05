import {
  DEFAULT_TESS_SESSION_ID,
  type TessConversationSnapshot,
  type TessPendingConfirmation,
  type TessRuntimeAbortRequest,
  type TessRuntimeAbortResponse,
  type TessRuntimeConfig,
  type TessRuntimeConfirmRequest,
  type TessRuntimeConfirmResponse,
  type TessRuntimeResetRequest,
  type TessRuntimeResetResponse,
  type TessRuntimeSessionEvent,
  type TessRuntimeSessionMaintainRequest,
  type TessRuntimeSessionMaintainResponse,
  type TessRuntimeSessionRespondRequest,
  type TessRuntimeSessionRespondResponse,
  type TessRuntimeStatus,
  type TessRuntimeStreamEvent,
  type TessRuntimeTurnRequest,
  type TessTurnQueueActionRequest,
  type TessTurnQueueEntry,
  type TessTurnQueueEvent,
  type TessTurnQueueState,
  type TessSessionStatus,
  type TessTraceMessage,
  type TessTraceToolCall,
  type TessTurnOutcome,
  type TessTurnTrace,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import { createTessSentenceStream } from "@t3tools/shared/tessSentenceStream";
import type { MemorySubject } from "@t3tools/tess-kernel";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import * as ServerSettings from "../serverSettings.ts";
import { buildTessSystemPrompt } from "./TessConstitution.ts";
import * as TessContextService from "./TessContextService.ts";
import * as TessMemoryService from "./TessMemoryService.ts";
import { TessSpeechDirectionExtractor } from "./speechDirection.ts";
import * as TessModelClient from "./TessModelClient.ts";
import * as TessNotificationService from "./TessNotificationService.ts";
import { TessNeverSayFilter } from "./TessNeverSayFilter.ts";
import * as TessPrivacyService from "./TessPrivacyService.ts";
import * as TessProactiveService from "./TessProactiveService.ts";
import * as TessSessionArchiveService from "./TessSessionArchiveService.ts";
import * as TessSessionLifecycle from "./TessSessionLifecycle.ts";
import * as TessSubscriptionAdapter from "./TessSubscriptionAdapter.ts";
import * as TessToolRegistry from "./TessToolRegistry.ts";
import * as TessTraceRecorder from "./TessTraceRecorder.ts";
import { TessMindService } from "./mind/TessMindService.ts";

export class TessRuntimeError extends Schema.TaggedError<TessRuntimeError>()("TessRuntimeError", {
  code: Schema.Literals([
    "not_configured",
    "disabled",
    "settings_failed",
    "model_failed",
    "trace_failed",
    "cancelled",
    "quarantined",
  ]),
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.detail;
  }
}

export class TessRuntimeService extends Context.Service<
  TessRuntimeService,
  {
    readonly status: Effect.Effect<TessRuntimeStatus, TessRuntimeError>;
    readonly runTurn: (
      request: TessRuntimeTurnRequest,
    ) => Stream.Stream<TessRuntimeStreamEvent, TessRuntimeError>;
    readonly confirmAction: (
      request: TessRuntimeConfirmRequest,
    ) => Effect.Effect<TessRuntimeConfirmResponse>;
    readonly abortTurn: (
      request?: TessRuntimeAbortRequest,
    ) => Effect.Effect<TessRuntimeAbortResponse>;
    readonly resetConversation: (
      request?: TessRuntimeResetRequest,
    ) => Effect.Effect<TessRuntimeResetResponse>;
    readonly getConversation: (sessionId?: string) => Effect.Effect<TessConversationSnapshot>;
    readonly listTraces: (
      limit?: number,
    ) => Effect.Effect<ReadonlyArray<TessTurnTrace>, TessRuntimeError>;
    /** The idle window and any open end-of-session prompt for a session. */
    readonly sessionStatus: (sessionId?: string) => Effect.Effect<TessSessionStatus>;
    /** Pins a session open ("keep this session open") or lets it idle out again. */
    readonly maintainSession: (
      request: TessRuntimeSessionMaintainRequest,
    ) => Effect.Effect<TessRuntimeSessionMaintainResponse>;
    /** Answers an open end prompt, ending the session now or keeping it. */
    readonly respondToSession: (
      request: TessRuntimeSessionRespondRequest,
    ) => Effect.Effect<TessRuntimeSessionRespondResponse>;
    /**
     * `session_end_prompt` and `session_ended`, for a client that stays connected between turns.
     * Subscribe before forking, or the first event can be missed.
     */
    readonly sessionEvents: Stream.Stream<TessRuntimeSessionEvent>;
    readonly turnQueueState: Effect.Effect<TessTurnQueueState>;
    readonly actOnTurnQueue: (
      request: TessTurnQueueActionRequest,
    ) => Effect.Effect<TessTurnQueueState, TessRuntimeError>;
    readonly turnQueueEvents: Stream.Stream<TessTurnQueueEvent>;
  }
>()("t3/tess/TessRuntimeService") {}

interface SessionHistory {
  readonly messages: ReadonlyArray<TessTraceMessage>;
  readonly updatedAt: string;
}

interface ActiveSessionArchive {
  readonly sessionId: string;
  readonly startedAtMs: number;
}

interface ActiveTurnHandle {
  readonly turnId: string;
  readonly sessionId: string;
  readonly abort: Effect.Effect<void>;
}

interface QueuedTurn {
  readonly queueId: string;
  readonly turnId: string;
  readonly sessionId: string;
  readonly channel: "typed" | "voice";
  readonly inputPreview: string;
  readonly stashed: boolean;
  readonly sendNow: boolean;
  readonly enqueuedAtMs: number;
  readonly gate: Deferred.Deferred<void, TessRuntimeError>;
}

interface PendingConfirmationEntry {
  readonly details: TessPendingConfirmation;
  readonly decision: Deferred.Deferred<{
    readonly approved: boolean;
    readonly reason?: string;
  }>;
}

const encodeUnknownJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const parseRuntimeMemorySubject = (subject: string | undefined): MemorySubject | undefined => {
  if (subject === "owner" || subject === "unknown") return subject;
  return subject !== undefined && /^guest:[^\s:]+$/.test(subject)
    ? `guest:${subject.slice(6)}`
    : undefined;
};

const MAX_SESSION_MESSAGES = 60;

const summarizeSessionMessages = (messages: ReadonlyArray<TessTraceMessage>) => {
  const clean = (text: string) => text.replace(/\s+/g, " ").trim();
  const userLines = messages.flatMap((message) =>
    message.role === "user" && typeof message.content === "string" ? [clean(message.content)] : [],
  );
  const assistantLines = messages.flatMap((message) =>
    message.role === "assistant" && typeof message.content === "string"
      ? [clean(message.content)]
      : [],
  );
  const topic = userLines
    .filter((line) => line.length >= 8)
    .slice(-3)
    .join(" | ");
  if (topic.length === 0) return null;
  const answer = assistantLines.filter((line) => line.length >= 8).at(-1);
  return [
    `Previous Tess session summary: Krish discussed ${topic.slice(0, 260)}.`,
    answer === undefined ? "" : `Tess last answered: ${answer.slice(0, 120)}.`,
  ]
    .filter(Boolean)
    .join(" ")
    .slice(0, 420);
};

function parseToolArgs(raw: string): Readonly<Record<string, unknown>> {
  if (!raw.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function isRuntimeConfigured(config: TessRuntimeConfig): boolean {
  // Subscription mode borrows the owner's connected CLI, so it needs an instance, not a base URL.
  if (config.providerMode === "subscription-cli") {
    return (
      config.subscriptionProviderInstanceId.trim().length > 0 &&
      subscriptionModel(config).length > 0
    );
  }
  return (
    config.baseUrl.trim().length > 0 &&
    (config.model.trim().length > 0 || config.fastModel.trim().length > 0)
  );
}

/** The model subscription turns run on: the CLI instance's own pick, else the primary model. */
function subscriptionModel(config: TessRuntimeConfig): string {
  return config.subscriptionModel.trim() || config.model.trim() || config.fastModel.trim();
}

const compactSessionMessages = (messages: ReadonlyArray<TessTraceMessage>) => {
  if (messages.length <= MAX_SESSION_MESSAGES) return messages;
  const retained = messages.slice(messages.length - (MAX_SESSION_MESSAGES - 1));
  const overflow = messages.slice(0, messages.length - retained.length);
  const summary = summarizeSessionMessages(overflow);
  if (summary === null) return messages.slice(messages.length - MAX_SESSION_MESSAGES);
  return [
    {
      role: "assistant" as const,
      content: summary.replace("Previous Tess session summary:", "Session summary so far:"),
    },
    ...retained,
  ];
};

const make = Effect.gen(function* () {
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const secretResolver = yield* SecretResolver.SecretResolver;
  const modelClient = yield* TessModelClient.TessModelClient;
  const toolRegistry = yield* TessToolRegistry.TessToolRegistry;
  const traceRecorder = yield* TessTraceRecorder.TessTraceRecorder;
  const lifecycle = yield* TessSessionLifecycle.TessSessionLifecycle;
  const subscription = yield* TessSubscriptionAdapter.TessSubscriptionAdapter;
  const contextService = yield* TessContextService.TessContextService;
  const memoryService = yield* TessMemoryService.TessMemoryService;
  const mind = yield* Effect.serviceOption(TessMindService);
  const proactiveService = yield* TessProactiveService.TessProactiveService;
  const privacyOption = yield* Effect.serviceOption(TessPrivacyService.TessPrivacyService);
  const notificationsOption = yield* Effect.serviceOption(
    TessNotificationService.TessNotificationService,
  );
  const sessionArchives = yield* TessSessionArchiveService.TessSessionArchiveService;
  const clock = yield* Clock.Clock;

  const sessionsRef = yield* Ref.make(new Map<string, SessionHistory>());
  const activeTurnsRef = yield* Ref.make(new Map<string, ActiveTurnHandle>());
  const pendingConfirmationsRef = yield* Ref.make(new Map<string, PendingConfirmationEntry>());
  const sessionArchiveRef = yield* Ref.make(new Map<string, ActiveSessionArchive>());
  const turnQueueRef = yield* Ref.make<ReadonlyArray<QueuedTurn & { readonly running: boolean }>>(
    [],
  );
  const activeQueueTurnRef = yield* Ref.make<string | null>(null);
  const turnQueuePubSub = yield* PubSub.unbounded<TessTurnQueueEvent>();

  let idCounter = 0;
  const nextId = (prefix: string) => {
    idCounter += 1;
    return `${prefix}_${clock.currentTimeMillisUnsafe().toString(36)}_${idCounter}`;
  };

  const ensureSessionArchive = (logicalSessionId: string, startedAtMs: number) =>
    Ref.modify(sessionArchiveRef, (current) => {
      const existing = current.get(logicalSessionId);
      if (existing !== undefined) return [existing, current] as const;
      const created: ActiveSessionArchive = {
        sessionId: `${logicalSessionId}-${startedAtMs.toString(36)}`,
        startedAtMs,
      };
      return [created, new Map(current).set(logicalSessionId, created)] as const;
    });

  const closeSessionArchive = Effect.fn("TessRuntimeService.closeSessionArchive")(function* (
    logicalSessionId: string,
    reason: "user" | "grace_expired" | "manual",
    startedAtMs: number,
    endedAtMs: number,
  ) {
    const archive = yield* ensureSessionArchive(logicalSessionId, startedAtMs);
    const closingMessages = (yield* Ref.get(sessionsRef)).get(logicalSessionId)?.messages ?? [];
    const summary = summarizeSessionMessages(closingMessages);
    if (summary !== null) {
      yield* memoryService
        .save({
          text: summary,
          kind: "episodic",
          provenance: `session:${archive.sessionId}`,
          confidence: 0.7,
        })
        .pipe(Effect.ignore);
    }
    yield* sessionArchives
      .close({
        sessionId: archive.sessionId,
        logicalSessionId,
        startedAtMs: archive.startedAtMs,
        endedAtMs,
        reason,
        summary,
      })
      .pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Failed to persist the Tess session archive.", {
            cause,
            sessionId: archive.sessionId,
          }),
        ),
      );
    yield* Ref.update(sessionArchiveRef, (current) => {
      if (!current.has(logicalSessionId)) return current;
      const next = new Map(current);
      next.delete(logicalSessionId);
      return next;
    });
  });

  const queueSnapshot = Effect.fn("TessRuntimeService.queueSnapshot")(function* () {
    const settings = yield* settingsService.getSettings.pipe(Effect.orElseSucceed(() => null));
    const priority = settings?.tessRuntime.turnQueuePriority ?? "typed_first";
    const rows = yield* Ref.get(turnQueueRef);
    const activeTurnId = yield* Ref.get(activeQueueTurnRef);
    const entries = rows.map(
      (row, index) =>
        ({
          queueId: row.queueId,
          sessionId: row.sessionId,
          channel: row.channel,
          inputPreview: row.inputPreview,
          status: row.running ? ("running" as const) : ("queued" as const),
          stashed: row.stashed,
          sendNow: row.sendNow,
          position: index + 1,
          enqueuedAt: DateTime.formatIso(DateTime.makeUnsafe(row.enqueuedAtMs)),
        }) satisfies TessTurnQueueEntry,
    );
    return { priority, activeTurnId, entries } satisfies TessTurnQueueState;
  });
  const publishQueue = Effect.gen(function* () {
    const state = yield* queueSnapshot();
    yield* PubSub.publish(turnQueuePubSub, { type: "queue_changed", state }).pipe(Effect.ignore);
  });
  const scheduleTurnQueue = Effect.fn("TessRuntimeService.scheduleTurnQueue")(function* () {
    const active = yield* Ref.get(activeQueueTurnRef);
    if (active !== null) return;
    const settings = yield* settingsService.getSettings.pipe(Effect.orElseSucceed(() => null));
    const priority = settings?.tessRuntime.turnQueuePriority ?? "typed_first";
    const rows = yield* Ref.get(turnQueueRef);
    const candidates = rows.filter((row) => !row.running && (!row.stashed || row.sendNow));
    const rank = (row: (typeof candidates)[number]) =>
      (row.sendNow ? 0 : 10) +
      ((priority === "typed_first" ? row.channel === "typed" : row.channel === "voice") ? 0 : 1);
    const selected = candidates.toSorted(
      (a, b) => rank(a) - rank(b) || a.enqueuedAtMs - b.enqueuedAtMs,
    )[0];
    if (selected === undefined) return;
    yield* Ref.update(turnQueueRef, (current) =>
      current.map((row) => (row.queueId === selected.queueId ? { ...row, running: true } : row)),
    );
    yield* Ref.set(activeQueueTurnRef, selected.turnId);
    yield* Deferred.succeed(selected.gate, undefined);
    yield* publishQueue;
  });
  const enqueueTurnGate = Effect.fn("TessRuntimeService.enqueueTurnGate")(function* (input: {
    readonly turnId: string;
    readonly sessionId: string;
    readonly channel: "typed" | "voice";
    readonly input: string;
    readonly stashed?: boolean;
    readonly sendNow?: boolean;
  }) {
    const gate = yield* Deferred.make<void, TessRuntimeError>();
    const row = {
      queueId: `queue_${input.turnId}`,
      turnId: input.turnId,
      sessionId: input.sessionId,
      channel: input.channel,
      inputPreview: input.input.replace(/\s+/g, " ").trim().slice(0, 120),
      stashed: input.stashed ?? false,
      sendNow: input.sendNow ?? false,
      enqueuedAtMs: clock.currentTimeMillisUnsafe(),
      running: false,
      gate,
    };
    yield* Ref.update(turnQueueRef, (rows) => [...rows, row]);
    yield* publishQueue;
    yield* scheduleTurnQueue();
    yield* Deferred.await(gate);
  });
  const completeTurnGate = Effect.fn("TessRuntimeService.completeTurnGate")(function* (
    turnId: string,
  ) {
    yield* Ref.update(turnQueueRef, (rows) => rows.filter((row) => row.turnId !== turnId));
    yield* Ref.update(activeQueueTurnRef, (active) => (active === turnId ? null : active));
    yield* publishQueue;
    yield* scheduleTurnQueue();
  });
  const deliverNotificationsAtQuietMoment = Effect.fn(
    "TessRuntimeService.deliverNotificationsAtQuietMoment",
  )(function* () {
    if (Option.isNone(notificationsOption)) return;
    const activeTurnId = yield* Ref.get(activeQueueTurnRef);
    if (activeTurnId !== null) return;
    yield* notificationsOption.value.deliverDue.pipe(Effect.ignore);
  });

  if (Option.isSome(notificationsOption)) {
    yield* Stream.runForEach(notificationsOption.value.events, (event) =>
      event.type === "notification_queued"
        ? Effect.forkChild(
            Effect.sleep("5 seconds").pipe(Effect.andThen(deliverNotificationsAtQuietMoment())),
          )
        : Effect.void,
    ).pipe(Effect.forkScoped);
  }

  const actOnTurnQueue: TessRuntimeService["Service"]["actOnTurnQueue"] = Effect.fn(
    "TessRuntimeService.actOnTurnQueue",
  )(function* (request) {
    const rows = yield* Ref.get(turnQueueRef);
    const row = rows.find((entry) => entry.queueId === request.queueId);
    if (row === undefined) return yield* queueSnapshot();
    if (request.action === "cancel") {
      yield* Ref.update(turnQueueRef, (current) =>
        current.filter((entry) => entry.queueId !== row.queueId),
      );
      if (!row.running)
        yield* Deferred.fail(
          row.gate,
          new TessRuntimeError({ code: "cancelled", detail: "The queued turn was cancelled." }),
        ).pipe(Effect.ignore);
      if (row.running) yield* abortTurn({ sessionId: row.sessionId });
      yield* PubSub.publish(turnQueuePubSub, {
        type: "queue_item_cancelled",
        queueId: row.queueId,
      }).pipe(Effect.ignore);
    } else if (
      request.action === "send_now" ||
      request.action === "stash" ||
      request.action === "unstash"
    ) {
      yield* Ref.update(turnQueueRef, (current) =>
        current.map((entry) =>
          entry.queueId === row.queueId
            ? {
                ...entry,
                sendNow: request.action === "send_now" ? true : entry.sendNow,
                stashed:
                  request.action === "stash"
                    ? true
                    : request.action === "unstash"
                      ? false
                      : entry.stashed,
              }
            : entry,
        ),
      );
    } else {
      const index = rows.findIndex((entry) => entry.queueId === row.queueId);
      const swap = request.action === "move_up" ? index - 1 : index + 1;
      if (swap >= 0 && swap < rows.length) {
        yield* Ref.update(turnQueueRef, (current) => {
          const next = [...current];
          const a = next[index]!;
          next[index] = next[swap]!;
          next[swap] = a;
          return next;
        });
      }
    }
    yield* publishQueue;
    yield* scheduleTurnQueue();
    return yield* queueSnapshot();
  });

  const readConfig = Effect.fn("TessRuntimeService.readConfig")(function* () {
    const settings = yield* settingsService.getSettings.pipe(
      Effect.mapError(
        (cause) =>
          new TessRuntimeError({
            code: "settings_failed",
            detail: "Could not read Tess runtime settings.",
            cause,
          }),
      ),
    );
    return settings.tessRuntime;
  });

  const resolveApiKey = Effect.fn("TessRuntimeService.resolveApiKey")(function* (
    config: TessRuntimeConfig,
  ) {
    if (!config.apiKey) return "";
    return yield* requireSettingsSecret(secretResolver, config.apiKey).pipe(
      Effect.mapError(
        (cause) =>
          new TessRuntimeError({
            code: "settings_failed",
            detail: "Could not resolve Tess runtime API key.",
            cause,
          }),
      ),
    );
  });

  /**
   * What a subscription CLI session is given: Tess's short constitution and its own tool manifest,
   * with coding-agent tooling stripped, so the CLI answers as Tess rather than as a coding agent.
   */
  const subscriptionSessionRequest = Effect.fn("TessRuntimeService.subscriptionSessionRequest")(
    function* (sessionId: string, config: TessRuntimeConfig) {
      const descriptors = yield* toolRegistry.descriptors;
      const tools = TessSubscriptionAdapter.selectTessSubscriptionTools(descriptors);
      const systemPrompt = buildTessSystemPrompt({
        override: config.systemPromptOverride,
        toolNames: descriptors.map((descriptor) => descriptor.name),
      });
      // The adapter adds the manifest to this, so only the constitution is passed here.
      return {
        sessionId,
        providerInstanceId: config.subscriptionProviderInstanceId.trim(),
        model: subscriptionModel(config),
        systemPrompt,
        tools,
      };
    },
  );

  /** Warms (or reuses) the persistent CLI session behind a Tess session id. */
  const warmSubscriptionSession = (sessionId: string, config: TessRuntimeConfig) =>
    config.providerMode !== "subscription-cli" || !isRuntimeConfigured(config)
      ? Effect.succeed(false)
      : subscriptionSessionRequest(sessionId, config).pipe(
          Effect.flatMap((request) => subscription.prewarm(request)),
          Effect.as(true),
          Effect.catch((error) =>
            Effect.logWarning("Could not warm the Tess subscription session.", {
              cause: error,
              sessionId,
            }).pipe(Effect.as(false)),
          ),
        );

  /**
   * A session that ends takes its CLI session with it: the warm process is closed and a fresh one
   * is started, so the next conversation does not inherit the closed one's context.
   */
  const resetSubscriptionSession = (sessionId: string, config: TessRuntimeConfig) =>
    config.providerMode !== "subscription-cli" || !isRuntimeConfigured(config)
      ? Effect.succeed(false)
      : subscription
          .closeSession(sessionId)
          .pipe(Effect.andThen(warmSubscriptionSession(sessionId, config)));

  const clearSessionHistory = (sessionId: string) =>
    Ref.modify(sessionsRef, (current) => {
      const existing = current.get(sessionId);
      if (existing === undefined) return [0, current] as const;
      const next = new Map(current);
      next.delete(sessionId);
      return [existing.messages.length, next] as const;
    });

  // A closed session rotates out of memory and, in subscription mode, a fresh one is warmed in its place.
  yield* lifecycle.registerEndedHandler(
    Effect.fn("TessRuntimeService.sessionEnded")(function* (outcome) {
      yield* closeSessionArchive(
        outcome.sessionId,
        outcome.reason,
        outcome.startedAtMs,
        outcome.endedAtMs,
      );
      const clearedMessages = yield* clearSessionHistory(outcome.sessionId);
      const config = yield* readConfig().pipe(Effect.option);
      const prewarmed = Option.isSome(config)
        ? yield* resetSubscriptionSession(outcome.sessionId, config.value)
        : false;
      yield* traceRecorder
        .recordSessionClose({
          kind: "session_close",
          thread_id: `tess-runtime:${outcome.sessionId}`,
          run_id: nextId("tess_session"),
          session_id: outcome.sessionId,
          reason: outcome.reason,
          closed_at: DateTime.formatIso(DateTime.makeUnsafe(outcome.endedAtMs)),
          duration_ms: outcome.durationMs,
          cleared_messages: clearedMessages,
          prewarmed,
        })
        .pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Failed to write the Tess session-close trace.", {
              cause,
              sessionId: outcome.sessionId,
            }),
          ),
        );
    }),
  );

  // Warm once at startup so the first spoken turn after a restart is not the one that pays for it.
  yield* Effect.forkScoped(
    Effect.gen(function* () {
      const config = yield* readConfig();
      yield* warmSubscriptionSession(DEFAULT_TESS_SESSION_ID, config);
    }).pipe(Effect.ignore({ log: true })),
  );

  /**
   * A partial transcript starts the same session the spoken turn will use, so the CLI's context
   * and its prompt cache are already built when the turn arrives. The mind asks for this in the
   * background; a runtime that is off, or an API-mode brain with no warmable session, costs
   * nothing and answers as before.
   */
  if (Option.isSome(mind))
    mind.value.setVoiceWarm?.((_text: string) =>
      readConfig().pipe(
        Effect.flatMap((config) =>
          warmSubscriptionSession(DEFAULT_TESS_SESSION_ID, config).pipe(Effect.asVoid),
        ),
        Effect.catchTags({ TessRuntimeError: () => Effect.void }),
      ),
    );

  const status: TessRuntimeService["Service"]["status"] = Effect.gen(function* () {
    const config = yield* readConfig();
    const [sessions, activeTurns, pending, tools] = yield* Effect.all([
      Ref.get(sessionsRef),
      Ref.get(activeTurnsRef),
      Ref.get(pendingConfirmationsRef),
      toolRegistry.descriptors,
    ]);
    const defaultSession = sessions.get(DEFAULT_TESS_SESSION_ID);
    const activeDefaultTurn = activeTurns.get(DEFAULT_TESS_SESSION_ID);
    const warmSessions = yield* subscription.warmSessions;
    const subscriptionInstance = config.subscriptionProviderInstanceId.trim();
    const subscriptionTurnModel =
      config.providerMode === "subscription-cli" ? subscriptionModel(config) : config.model;
    const subscriptionStatus = yield* subscription
      .describe({ providerInstanceId: subscriptionInstance, model: subscriptionTurnModel })
      .pipe(
        Effect.map((described) =>
          TessSubscriptionAdapter.toSubscriptionStatus({
            providerInstanceId: subscriptionInstance,
            model: subscriptionTurnModel,
            warmSessionCount: warmSessions.length,
            described,
            error: undefined,
          }),
        ),
        Effect.catch((error) =>
          Effect.succeed(
            TessSubscriptionAdapter.toSubscriptionStatus({
              providerInstanceId: subscriptionInstance,
              model: subscriptionTurnModel,
              warmSessionCount: warmSessions.length,
              described: undefined,
              error,
            }),
          ),
        ),
      );
    return {
      enabled: config.enabled,
      configured: isRuntimeConfigured(config),
      providerMode: config.providerMode,
      model: config.model,
      fastModel: config.fastModel,
      activeTurnId: activeDefaultTurn?.turnId ?? null,
      messageCount: defaultSession?.messages.length ?? 0,
      toolNames: tools.map((tool) => tool.name),
      pendingConfirmations: [...pending.values()].map((entry) => entry.details),
      subscription: subscriptionStatus,
      session: yield* lifecycle.status(DEFAULT_TESS_SESSION_ID),
    } satisfies TessRuntimeStatus;
  }).pipe(Effect.withSpan("TessRuntimeService.status"));

  const abortTurn: TessRuntimeService["Service"]["abortTurn"] = Effect.fn(
    "TessRuntimeService.abortTurn",
  )(function* (request) {
    const active = yield* Ref.get(activeTurnsRef);
    const targets: ActiveTurnHandle[] = [];
    if (request?.turnId) {
      for (const handle of active.values()) {
        if (handle.turnId === request.turnId) targets.push(handle);
      }
    } else {
      const sessionId = request?.sessionId ?? DEFAULT_TESS_SESSION_ID;
      const handle = active.get(sessionId);
      if (handle) targets.push(handle);
    }
    if (targets.length === 0) return { aborted: false };
    yield* Effect.forEach(targets, (target) => target.abort, { discard: true });
    return { aborted: true };
  });

  const confirmAction: TessRuntimeService["Service"]["confirmAction"] = Effect.fn(
    "TessRuntimeService.confirmAction",
  )(function* (request) {
    const entry = yield* Ref.modify(pendingConfirmationsRef, (current) => {
      const found = current.get(request.confirmationId);
      if (!found) return [undefined, current] as const;
      const next = new Map(current);
      next.delete(request.confirmationId);
      return [found, next] as const;
    });
    if (!entry) return { resolved: false };
    yield* Deferred.succeed(entry.decision, {
      approved: request.approved,
      ...(request.reason !== undefined ? { reason: request.reason } : {}),
    });
    return { resolved: true };
  });

  const resetConversation: TessRuntimeService["Service"]["resetConversation"] = Effect.fn(
    "TessRuntimeService.resetConversation",
  )(function* (request) {
    const sessionId = request?.sessionId ?? DEFAULT_TESS_SESSION_ID;
    yield* abortTurn({ sessionId });
    const cleared = yield* Ref.modify(sessionsRef, (current) => {
      if (!current.has(sessionId)) return [false, current] as const;
      const next = new Map(current);
      next.delete(sessionId);
      return [true, next] as const;
    });
    // A reset starts the conversation over, so the warm CLI session starts over with it.
    const config = yield* readConfig().pipe(Effect.option);
    if (Option.isSome(config)) {
      yield* resetSubscriptionSession(sessionId, config.value);
    }
    return { cleared };
  });

  const getConversation: TessRuntimeService["Service"]["getConversation"] = Effect.fn(
    "TessRuntimeService.getConversation",
  )(function* (sessionId = DEFAULT_TESS_SESSION_ID) {
    const sessions = yield* Ref.get(sessionsRef);
    const existing = sessions.get(sessionId);
    const nowIso = DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis));
    return {
      sessionId,
      messages: existing?.messages ?? [],
      updatedAt: existing?.updatedAt ?? nowIso,
    };
  });

  const listTraces: TessRuntimeService["Service"]["listTraces"] = Effect.fn(
    "TessRuntimeService.listTraces",
  )(function* (limit) {
    return yield* traceRecorder.listRecent(limit).pipe(
      Effect.mapError(
        (cause) =>
          new TessRuntimeError({
            code: "trace_failed",
            detail: "Could not read Tess runtime traces.",
            cause,
          }),
      ),
    );
  });

  const sessionStatus: TessRuntimeService["Service"]["sessionStatus"] = (sessionId) =>
    lifecycle.status(sessionId);

  const maintainSession: TessRuntimeService["Service"]["maintainSession"] = Effect.fn(
    "TessRuntimeService.maintainSession",
  )(function* (request) {
    const sessionId = request.sessionId ?? DEFAULT_TESS_SESSION_ID;
    const session = yield* lifecycle.setMaintainSession({
      sessionId,
      maintainSession: request.maintainSession,
    });
    return { sessionId, maintainSession: session.maintainSession, session };
  });

  const respondToSession: TessRuntimeService["Service"]["respondToSession"] = Effect.fn(
    "TessRuntimeService.respondToSession",
  )(function* (request) {
    const sessionId = request.sessionId ?? DEFAULT_TESS_SESSION_ID;
    // The lifecycle's close handler clears the history and warms the next session in place.
    const result = yield* lifecycle.respond({
      sessionId,
      ...(request.action !== undefined ? { action: request.action } : {}),
      ...(request.utterance !== undefined ? { utterance: request.utterance } : {}),
    });
    return {
      sessionId,
      action: result.action,
      state: result.state,
      ended: result.ended,
      maintainSession: result.maintainSession,
    };
  });

  const runTurn: TessRuntimeService["Service"]["runTurn"] = (request) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const config = yield* readConfig();
        if (!config.enabled) {
          return yield* new TessRuntimeError({
            code: "disabled",
            detail: "Tess fast runtime is disabled in server settings.",
          });
        }
        if (!isRuntimeConfigured(config)) {
          return yield* new TessRuntimeError({
            code: "not_configured",
            detail:
              config.providerMode === "subscription-cli"
                ? "Tess subscription mode needs a connected provider instance and model in server settings."
                : "Tess fast runtime needs a base URL and model configured in server settings.",
          });
        }
        const sessionId = request.sessionId ?? DEFAULT_TESS_SESSION_ID;
        if (request.quarantined === true) {
          if (Option.isSome(privacyOption)) {
            yield* privacyOption.value
              .quarantineOverheard({
                sessionId,
                text: request.input,
                provenance: "runtime_quarantined_turn",
              })
              .pipe(Effect.ignore);
          }
          return yield* new TessRuntimeError({
            code: "quarantined",
            detail:
              "That speech was quarantined as overheard content and was not sent to the model.",
          });
        }
        const apiKey = yield* resolveApiKey(config);
        const turnId = nextId("tess_turn");
        // A subscription turn runs on the CLI instance's own model; a warm session is not re-routed.
        const routed =
          config.providerMode === "subscription-cli"
            ? { model: subscriptionModel(config), route: "primary" as const }
            : TessModelClient.selectModelForTurn(
                {
                  input: request.input,
                  ...(request.modelOverride !== undefined
                    ? { modelOverride: request.modelOverride }
                    : {}),
                  ...(request.preferFast !== undefined ? { preferFast: request.preferFast } : {}),
                },
                config,
              );

        const channel = request.channel ?? (request.speaker?.type === "voice" ? "voice" : "typed");
        yield* enqueueTurnGate({
          turnId,
          sessionId,
          channel,
          input: request.input,
          ...(request.stashed !== undefined ? { stashed: request.stashed } : {}),
          ...(request.sendNow !== undefined ? { sendNow: request.sendNow } : {}),
        });
        // A turn proves the owner is here, so it restarts the idle window.
        yield* lifecycle.noteActivity(sessionId);

        return Stream.callback<TessRuntimeStreamEvent, TessRuntimeError>((queue) =>
          Effect.gen(function* () {
            const startedMs = yield* Clock.currentTimeMillis;
            const startedAt = DateTime.formatIso(DateTime.makeUnsafe(startedMs));
            let firstTokenMs: number | null = null;
            let firstSentenceMs: number | null = null;
            // A turn ends with exactly one `done`, from the body or from its final act.
            let doneEmitted = false;
            let sentenceIndex = 0;
            let finalText = "";
            let outcome: TessTurnOutcome = "completed";
            let hadDenial = false;
            const turnMessages: TessTraceMessage[] = [{ role: "user", content: request.input }];
            const toolsUsed = new Set<string>();
            const ownedConfirmationIds = new Set<string>();

            const markFirstToken = Effect.sync(() => {
              if (firstTokenMs === null) {
                firstTokenMs = Math.max(0, clock.currentTimeMillisUnsafe() - startedMs);
              }
            });

            const emit = (event: TessRuntimeStreamEvent) => Queue.offer(queue, event);

            const clearOwnedConfirmations = Ref.update(pendingConfirmationsRef, (current) => {
              if (ownedConfirmationIds.size === 0) return current;
              const next = new Map(current);
              for (const id of ownedConfirmationIds) {
                next.delete(id);
              }
              return next;
            });

            const executeTurn = Effect.gen(function* () {
              const priorMessages = (yield* Ref.get(sessionsRef)).get(sessionId)?.messages ?? [];
              const workingMessages: TessTraceMessage[] = [
                ...priorMessages,
                { role: "user", content: request.input },
              ];
              const tools = yield* toolRegistry.list;
              const speakerSubject = parseRuntimeMemorySubject(request.speakerSubject);
              const providerInstanceId =
                config.providerMode === "subscription-cli"
                  ? config.subscriptionProviderInstanceId.trim()
                  : config.providerMode;
              const context = yield* contextService
                .assemble({
                  input: request.input,
                  messages: priorMessages,
                  providerInstanceId,
                  model: routed.model,
                  mode: "voice",
                  sessionId,
                  ...(speakerSubject !== undefined ? { speakerSubject } : {}),
                })
                .pipe(Effect.orElseSucceed(() => TessContextService.emptyContext));
              const systemPrompt = buildTessSystemPrompt({
                override: config.systemPromptOverride,
                ...(context.text ? { memoryContext: context.text } : {}),
                ...(request.emotionCue !== undefined ? { emotionCue: request.emotionCue } : {}),
                ...(request.speakerSubject !== undefined
                  ? { speakerSubject: request.speakerSubject }
                  : {}),
                toolNames: tools.map((tool) => tool.name),
              });
              const modelTools: ReadonlyArray<TessModelClient.TessModelToolSpec> = tools.map(
                (tool) => ({
                  name: tool.name,
                  description: tool.description,
                  parameters: tool.parameters,
                }),
              );

              const mode = config.providerMode;
              // The warm session is keyed by this prompt, so it must be identical between turns.
              const subscriptionWarmRequest = yield* subscriptionSessionRequest(sessionId, config);
              // Subscription turns reuse the running CLI session, so only new text is sent each step.
              const stepSource = (
                text: string,
              ): Stream.Stream<TessModelClient.TessModelStreamChunk, TessRuntimeError> => {
                if (mode === "subscription-cli") {
                  return subscription.streamTurn({ ...subscriptionWarmRequest, text }).pipe(
                    Stream.mapError(
                      (error) =>
                        new TessRuntimeError({
                          code: "model_failed",
                          detail: error.detail,
                          cause: error,
                        }),
                    ),
                  );
                }
                return modelClient
                  .streamChat({
                    providerMode: mode,
                    baseUrl: config.baseUrl,
                    apiKey,
                    model: routed.model,
                    systemPrompt,
                    messages: workingMessages,
                    tools: modelTools,
                  })
                  .pipe(
                    Stream.mapError(
                      (error) =>
                        new TessRuntimeError({
                          code: "model_failed",
                          detail: error.detail,
                          cause: error,
                        }),
                    ),
                  );
              };

              const sentenceStream = createTessSentenceStream();
              const forbiddenPhrases = yield* memoryService.neverSay.pipe(
                Effect.mapError(
                  (cause) =>
                    new TessRuntimeError({
                      code: "model_failed",
                      detail: "Tess could not load speech restrictions.",
                      cause,
                    }),
                ),
              );
              const emitSentences = (sentences: ReadonlyArray<string>) =>
                Effect.forEach(
                  sentences,
                  (sentence) =>
                    Effect.gen(function* () {
                      if (firstSentenceMs === null) {
                        firstSentenceMs = Math.max(0, clock.currentTimeMillisUnsafe() - startedMs);
                      }
                      const idx = sentenceIndex;
                      sentenceIndex += 1;
                      yield* emit({ type: "sentence", turnId, index: idx, text: sentence });
                    }),
                  { discard: true },
                );

              // A persistent CLI session cannot change its warm system prompt, so its per-turn
              // context rides with the first prompt instead. Direct providers receive it in the system prompt.
              const firstStepInput =
                mode === "subscription-cli" && context.text
                  ? `<tess-context>\n${context.text}\n</tess-context>\n\n${request.input}`
                  : request.input;
              // Step one speaks the owner's words; later steps hand back what the tools answered.
              let stepInput = firstStepInput;
              let completedSteps = 0;
              while (completedSteps < config.maxToolSteps) {
                completedSteps += 1;
                let stepText = "";
                let stepReasoning = "";
                const speechFilter = new TessNeverSayFilter(forbiddenPhrases);
                const reasoningFilter = new TessNeverSayFilter(forbiddenPhrases);
                const directionExtractor = new TessSpeechDirectionExtractor();
                const emitVisibleText = Effect.fn("TessRuntimeService.emitVisibleText")(function* (
                  text: string,
                ) {
                  if (text.length === 0) return;
                  stepText += text;
                  yield* emit({ type: "delta", turnId, text });
                  yield* emitSentences(sentenceStream.push(text));
                });
                const toolCallsByIndex = new Map<
                  number,
                  { id: string; name: string; arguments: string }
                >();

                const chunkStream = stepSource(stepInput);

                yield* Stream.runForEach(chunkStream, (chunk) =>
                  Effect.gen(function* () {
                    if (chunk.type === "text_delta") {
                      yield* markFirstToken;
                      const directed = directionExtractor.push(chunk.text);
                      if (directed.direction !== undefined) {
                        yield* emit({
                          type: "speech_direction",
                          turnId,
                          direction: directed.direction,
                        });
                      }
                      yield* emitVisibleText(speechFilter.push(directed.visibleText));
                    } else if (chunk.type === "reasoning_delta") {
                      yield* markFirstToken;
                      const safe = reasoningFilter.push(chunk.text);
                      stepReasoning += safe;
                      if (safe)
                        yield* emit({
                          type: "delta",
                          turnId,
                          text: safe,
                          reasoning: true,
                        });
                    } else if (chunk.type === "tool_call_delta") {
                      yield* markFirstToken;
                      const existing = toolCallsByIndex.get(chunk.index) ?? {
                        id: nextId("call"),
                        name: "",
                        arguments: "",
                      };
                      if (chunk.id) existing.id = chunk.id;
                      if (chunk.name) existing.name += chunk.name;
                      if (chunk.argumentsDelta) existing.arguments += chunk.argumentsDelta;
                      toolCallsByIndex.set(chunk.index, existing);
                    }
                  }),
                );

                // Flush withheld control text first; malformed directions become visible rather than disappearing.
                const flushedDirection = directionExtractor.flush();
                yield* emitVisibleText(speechFilter.push(flushedDirection.visibleText));
                const remainingSpeech = speechFilter.flush();
                const remainingReasoning = reasoningFilter.flush();
                yield* emitVisibleText(remainingSpeech);
                stepReasoning += remainingReasoning;
                if (remainingReasoning)
                  yield* emit({ type: "delta", turnId, text: remainingReasoning, reasoning: true });

                // Flush any partial sentence accumulated during this model step.
                yield* emitSentences(sentenceStream.flush());

                const assembledCalls: TessTraceToolCall[] = [...toolCallsByIndex.entries()]
                  .toSorted(([a], [b]) => a - b)
                  .filter(([, entry]) => entry.name.trim().length > 0)
                  .map(([, entry]) => ({
                    id: entry.id,
                    type: "function" as const,
                    function: {
                      name: entry.name.trim(),
                      arguments: entry.arguments || "{}",
                    },
                  }));

                const assistantMessage: TessTraceMessage = {
                  role: "assistant",
                  content: stepText,
                  ...(stepReasoning ? { reasoning_content: stepReasoning } : {}),
                  ...(assembledCalls.length > 0 ? { tool_calls: assembledCalls } : {}),
                };
                workingMessages.push(assistantMessage);
                turnMessages.push(assistantMessage);
                if (stepText.trim().length > 0) {
                  finalText = finalText ? `${finalText}\n${stepText.trim()}` : stepText.trim();
                }

                if (assembledCalls.length === 0) {
                  break;
                }

                const stepToolResults: string[] = [];
                for (const call of assembledCalls) {
                  const toolName = call.function.name;
                  const argumentsJson = call.function.arguments;
                  const parsedArgs = parseToolArgs(argumentsJson);
                  const maybeTool = yield* toolRegistry.get(toolName);
                  const riskLevel = Option.isSome(maybeTool) ? maybeTool.value.riskLevel : "read";
                  toolsUsed.add(toolName);

                  yield* emit({
                    type: "tool_call",
                    turnId,
                    callId: call.id,
                    name: toolName,
                    argumentsJson,
                    riskLevel,
                  });

                  let toolOutput: string;
                  let isError = false;

                  if (Option.isNone(maybeTool)) {
                    toolOutput = encodeUnknownJson({ error: `Unknown tool: ${toolName}` });
                    isError = true;
                  } else if (maybeTool.value.riskLevel === "destructive") {
                    const confirmationId = nextId("confirm");
                    const decisionDeferred = yield* Deferred.make<{
                      readonly approved: boolean;
                      readonly reason?: string;
                    }>();
                    const summary =
                      maybeTool.value.describeConfirmation?.(parsedArgs) ??
                      `Allow Tess to run destructive action ${toolName}?`;
                    const details: TessPendingConfirmation = {
                      confirmationId,
                      turnId,
                      callId: call.id,
                      toolName,
                      argumentsJson,
                      summary,
                      createdAt: DateTime.formatIso(
                        DateTime.makeUnsafe(yield* Clock.currentTimeMillis),
                      ),
                    };
                    ownedConfirmationIds.add(confirmationId);
                    yield* Ref.update(pendingConfirmationsRef, (current) =>
                      new Map(current).set(confirmationId, {
                        details,
                        decision: decisionDeferred,
                      }),
                    );
                    yield* emit({
                      type: "confirmation_required",
                      turnId,
                      confirmationId,
                      callId: call.id,
                      toolName,
                      argumentsJson,
                      summary,
                    });

                    const decision = yield* Deferred.await(decisionDeferred).pipe(
                      Effect.ensuring(
                        Effect.sync(() => {
                          ownedConfirmationIds.delete(confirmationId);
                        }).pipe(
                          Effect.andThen(
                            Ref.update(pendingConfirmationsRef, (current) => {
                              if (!current.has(confirmationId)) return current;
                              const next = new Map(current);
                              next.delete(confirmationId);
                              return next;
                            }),
                          ),
                        ),
                      ),
                    );

                    if (!decision.approved) {
                      hadDenial = true;
                      isError = true;
                      toolOutput = encodeUnknownJson({
                        denied: true,
                        message: decision.reason
                          ? `Action denied by user: ${decision.reason}`
                          : "Action denied by user. Do not execute it and acknowledge briefly.",
                      });
                    } else {
                      const result = yield* maybeTool.value
                        .execute(parsedArgs, {
                          sessionId,
                          turnId,
                          callId: call.id,
                          ...(speakerSubject !== undefined ? { speakerSubject } : {}),
                        })
                        .pipe(
                          Effect.catch((error) =>
                            Effect.succeed({
                              output: encodeUnknownJson({ error: error.message }),
                              isError: true,
                            }),
                          ),
                        );
                      toolOutput = result.output;
                      isError = result.isError === true;
                    }
                  } else {
                    const result = yield* maybeTool.value
                      .execute(parsedArgs, {
                        sessionId,
                        turnId,
                        callId: call.id,
                        ...(speakerSubject !== undefined ? { speakerSubject } : {}),
                      })
                      .pipe(
                        Effect.catch((error) =>
                          Effect.succeed({
                            output: encodeUnknownJson({ error: error.message }),
                            isError: true,
                          }),
                        ),
                      );
                    toolOutput = result.output;
                    isError = result.isError === true;
                  }

                  yield* emit({
                    type: "tool_result",
                    turnId,
                    callId: call.id,
                    name: toolName,
                    output: toolOutput,
                    isError,
                  });

                  const toolMessage: TessTraceMessage = {
                    role: "tool",
                    tool_call_id: call.id,
                    name: toolName,
                    content: toolOutput,
                    ...(isError ? { is_error: true } : {}),
                  };
                  workingMessages.push(toolMessage);
                  turnMessages.push(toolMessage);
                  stepToolResults.push(`Tool ${toolName} returned: ${toolOutput}`);
                }
                // The next model step sees these results in its own conversation turn.
                if (stepToolResults.length > 0) {
                  stepInput = stepToolResults.join("\n\n");
                }
              }

              if (hadDenial) {
                outcome = "denied";
              }

              const nowIso = DateTime.formatIso(
                DateTime.makeUnsafe(yield* Clock.currentTimeMillis),
              );
              const bounded = compactSessionMessages(workingMessages);
              yield* Ref.update(sessionsRef, (current) =>
                new Map(current).set(sessionId, { messages: bounded, updatedAt: nowIso }),
              );
              yield* memoryService
                .captureTurn({
                  input: request.input,
                  provenance: `turn:${turnId}`,
                  ...(request.speaker !== undefined ? { speaker: request.speaker } : {}),
                })
                .pipe(Effect.ignore);
              yield* proactiveService
                .evaluate({ input: request.input, sessionId })
                .pipe(Effect.ignore);

              const totalMs = Math.max(0, (yield* Clock.currentTimeMillis) - startedMs);
              doneEmitted = true;
              yield* emit({
                type: "done",
                turnId,
                text: finalText,
                model: routed.model,
                outcome,
                metrics: {
                  startedAt,
                  firstTokenMs,
                  firstSentenceMs,
                  totalMs,
                },
              });
            }).pipe(
              Effect.catch((error) =>
                Effect.gen(function* () {
                  outcome = "error";
                  yield* emit({
                    type: "error",
                    turnId,
                    code: error._tag,
                    message: error.message,
                  });
                }),
              ),
              // Its final act, so it must run to the end: the queue's last event and the trace.
              Effect.onExit((exit) =>
                Effect.uninterruptible(
                  Effect.gen(function* () {
                    if (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)) {
                      outcome = "aborted";
                    } else if (Exit.isFailure(exit)) {
                      outcome = "error";
                    }
                    const totalMs = Math.max(0, (yield* Clock.currentTimeMillis) - startedMs);
                    if (!doneEmitted) {
                      doneEmitted = true;
                      yield* emit({
                        type: "done",
                        turnId,
                        text: finalText,
                        model: routed.model,
                        outcome,
                        metrics: {
                          startedAt,
                          firstTokenMs,
                          firstSentenceMs,
                          totalMs,
                        },
                      });
                    }
                    const trace: TessTurnTrace = {
                      messages: turnMessages,
                      tools: [...toolsUsed]
                        .toSorted()
                        .map((name) => ({ type: "function" as const, function: { name } })),
                      meta: {
                        thread_id: `tess-runtime:${sessionId}`,
                        title: "Tess",
                        run_id: turnId,
                        provider_instance:
                          config.providerMode === "subscription-cli"
                            ? `tess-runtime:subscription-cli:${config.subscriptionProviderInstanceId.trim()}`
                            : `tess-runtime:${config.providerMode}`,
                        label: null,
                        model: routed.model,
                        outcome,
                        ...(request.speakerSubject !== undefined
                          ? { speaker_subject: request.speakerSubject }
                          : {}),
                        ...(request.quarantined !== undefined
                          ? { quarantined: request.quarantined }
                          : {}),
                        started_at: startedAt,
                        first_token_ms: firstTokenMs,
                        first_sentence_ms: firstSentenceMs,
                        total_ms: totalMs,
                      },
                    };
                    if (Option.isSome(notificationsOption)) {
                      yield* notificationsOption.value.deliverDue.pipe(Effect.ignore);
                    }
                    const archive = yield* ensureSessionArchive(sessionId, startedMs);
                    yield* sessionArchives
                      .recordTurn({
                        sessionId: archive.sessionId,
                        logicalSessionId: sessionId,
                        startedAtMs: archive.startedAtMs,
                        turnMessages,
                        trace,
                      })
                      .pipe(
                        Effect.catch((cause) =>
                          Effect.logWarning("Failed to persist the Tess session transcript.", {
                            cause,
                            sessionId: archive.sessionId,
                          }),
                        ),
                      );
                    if (Option.isSome(mind)) {
                      const history = (yield* Ref.get(sessionsRef)).get(sessionId)?.messages ?? [];
                      yield* mind.value.ingestTurn({
                        sessionId,
                        messageId: turnId,
                        subject: TessMemoryService.subjectFromSignal(request.speaker),
                        source: request.speaker?.type === "voice" ? "voice" : "typed",
                        userText: request.input,
                        recentUserTexts: history
                          .filter((m) => m.role === "user" && m.content !== request.input)
                          .slice(-5)
                          .map((m) => (typeof m.content === "string" ? m.content : "")),
                        assistantText: finalText,
                        // This path only runs for a turn Tess was asked to answer, so it is aimed
                        // at her; the voice stack's triage path prewarms and never ingests.
                        aimedAtTess: true,
                        ...(outcome === "aborted"
                          ? { outcome: "cancelled" as const }
                          : outcome === "error" || outcome === "denied"
                            ? { outcome: "failure" as const }
                            : toolsUsed.size > 0
                              ? { outcome: "success" as const }
                              : {}),
                      });
                    }
                    yield* clearOwnedConfirmations;
                    // The turn itself is proof the owner is still here.
                    yield* lifecycle.noteActivity(sessionId).pipe(Effect.ignore);
                    yield* Ref.update(activeTurnsRef, (current) => {
                      if (current.get(sessionId)?.turnId !== turnId) return current;
                      const next = new Map(current);
                      next.delete(sessionId);
                      return next;
                    });
                    yield* traceRecorder
                      .record(trace)
                      .pipe(
                        Effect.catch((cause) =>
                          Effect.logWarning("Failed to write Tess turn trace.", { cause, turnId }),
                        ),
                      );
                    yield* completeTurnGate(turnId).pipe(Effect.ignore);
                    yield* Queue.end(queue);
                  }),
                ),
              ),
            );

            const fiber = yield* Effect.forkScoped(executeTurn);
            const abortEffect = Fiber.interrupt(fiber);
            yield* Ref.update(activeTurnsRef, (current) =>
              new Map(current).set(sessionId, {
                turnId,
                sessionId,
                abort: abortEffect,
              }),
            );
            return abortEffect;
          }),
        );
      }),
    );

  return TessRuntimeService.of({
    status,
    runTurn,
    confirmAction,
    abortTurn,
    resetConversation,
    getConversation,
    listTraces,
    sessionStatus,
    maintainSession,
    respondToSession,
    get sessionEvents() {
      return lifecycle.events;
    },
    turnQueueState: queueSnapshot(),
    actOnTurnQueue,
    turnQueueEvents: Stream.fromPubSub(turnQueuePubSub),
  });
});

// The startup pre-warm and the lifecycle timers live as long as the runtime does.
export const layer = Layer.effect(TessRuntimeService, make);
