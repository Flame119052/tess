import {
  DEFAULT_TESS_SESSION_ID,
  TESS_TOOL_RISK_POLICY,
  type IdentityVerificationFailureReason,
  type IdentityVerificationAttestation,
  type IdentityVerificationMethod,
  type IdentityVerificationResult,
  type TessConfirmationFailureReason,
  type TessConfirmationLayer,
  type TessConfirmationLayerTrace,
  type TessConfirmationMethod,
  type TessConfirmationOutcome,
  type TessCallingDeviceCapabilities,
  type TessVoiceConfirmationResult,
  type TessConversationSnapshot,
  type TessPendingConfirmation,
  type TessRuntimeAbortRequest,
  TessRuntimeClientAction,
  type TessRuntimeAbortResponse,
  type TessRuntimeConfig,
  type TessRuntimeConfirmRequest,
  type TessRuntimeConfirmResponse,
  type TessRuntimeResetRequest,
  type TessRuntimePortableState,
  type TessRuntimeRiskPolicyResponse,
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
  type TessTurnConfirmationTrace,
  type TessTurnOutcome,
  type TessTurnTrace,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import { createTessSentenceStream } from "@t3tools/shared/tessSentenceStream";
import type { MemorySubject } from "@t3tools/tess-kernel";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as DateTime from "effect/DateTime";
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

import { resolveCallerDeviceTrust } from "@t3tools/shared/tessCallerDevice";
import { resolveTessEnvironmentSettings } from "@t3tools/shared/serverSettings";
import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import * as IdentityVerification from "../identity/IdentityVerificationService.ts";
import * as TessCallerDeviceBridge from "./TessCallerDeviceBridge.ts";
import * as TessDeviceToolRouter from "./callerDevices/TessDeviceToolRouter.ts";
import * as ServerSettings from "../serverSettings.ts";
import { buildTessSystemPrompt, tessTurnContextSections } from "./TessConstitution.ts";
import * as TessContextService from "./TessContextService.ts";
import * as TessMemoryService from "./TessMemoryService.ts";
import { TessSpeechDirectionExtractor } from "./speechDirection.ts";
import * as TessBrainService from "./TessBrainService.ts";
import * as TessModelClient from "./TessModelClient.ts";
import * as TessNotificationService from "./TessNotificationService.ts";
import { TessNeverSayFilter } from "./TessNeverSayFilter.ts";
import * as TessPrivacyService from "./TessPrivacyService.ts";
import * as TessProactiveService from "./TessProactiveService.ts";
import * as TessSessionArchiveService from "./TessSessionArchiveService.ts";
import * as TessSessionLifecycle from "./TessSessionLifecycle.ts";
import * as TessSpeakerIdentityPolicy from "./TessSpeakerIdentityPolicy.ts";
import * as TessSubscriptionAdapter from "./TessSubscriptionAdapter.ts";
import * as TessToolRegistry from "./TessToolRegistry.ts";
import { policyForRisk, tessActionBinding } from "./TessToolConfirmation.ts";
import * as TessEntityAuthServiceModule from "./entity/TessEntityAuthService.ts";
import * as TessTraceRecorder from "./TessTraceRecorder.ts";
import { TessMindService } from "./mind/TessMindService.ts";

export class TessRuntimeError extends Schema.TaggedError<
  TessRuntimeError,
  { readonly brand: unique symbol }
>()("TessRuntimeError", {
  code: Schema.Literals([
    "not_configured",
    "disabled",
    "settings_failed",
    "model_failed",
    "trace_failed",
    "cancelled",
    "quarantined",
    "migrating",
    "session_failed",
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
    readonly exportPortableState: Effect.Effect<TessRuntimePortableState>;
    readonly hasActiveTurn: Effect.Effect<boolean>;
    readonly importPortableState: (state: TessRuntimePortableState) => Effect.Effect<void>;
    readonly quiesceForMigration: Effect.Effect<TessRuntimePortableState>;
    readonly setMigrationMode: (migrating: boolean) => Effect.Effect<void>;
    readonly listTraces: (
      limit?: number,
    ) => Effect.Effect<ReadonlyArray<TessTurnTrace>, TessRuntimeError>;
    /** Risk classes and the concrete tools currently assigned to each one. */
    readonly riskPolicy: Effect.Effect<TessRuntimeRiskPolicyResponse>;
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
    /**
     * Session-bound caller device capabilities. The calling client posts these once when it
     * connects and again whenever its devices change, so a confirmation opened later still
     * routes to hardware that is actually present.
     */
    readonly noteCallingDevice: (
      capabilities: TessCallingDeviceCapabilities,
    ) => Effect.Effect<void>;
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
  readonly inputPreview: string;
  readonly partialText: Ref.Ref<string>;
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

const parseRuntimeMemorySubject = (subject: string | undefined): MemorySubject | undefined => {
  if (subject === "owner" || subject === "unknown") return subject;
  return subject !== undefined && /^guest:[^\s:]+$/.test(subject)
    ? `guest:${subject.slice(6)}`
    : undefined;
};
interface TessConfirmationDecision {
  readonly outcome: TessConfirmationOutcome;
  readonly method: TessConfirmationMethod | null;
  readonly verificationMethod: IdentityVerificationMethod | null;
  readonly failureReason: TessConfirmationFailureReason | null;
  readonly detail: string | null;
  readonly layers: ReadonlyArray<TessConfirmationLayerTrace>;
}

type TessRuntimeConfirmationStart = TessVoiceConfirmationResult & {
  readonly fallbackMethod?: "passkey" | "password" | "password_totp";
};

interface PendingConfirmationEntry {
  readonly details: TessPendingConfirmation;
  readonly voice: Deferred.Deferred<TessRuntimeConfirmationStart>;
  readonly faceProof: Deferred.Deferred<IdentityVerificationResult>;
  readonly touchProof: Deferred.Deferred<IdentityVerificationResult>;
}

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

const MAX_CALLER_ATTESTATIONS = 4096;

const asRuntimeError = (
  error: TessModelClient.TessModelClientError | TessSubscriptionAdapter.TessSubscriptionError,
) =>
  new TessRuntimeError({
    code: error._tag === "TessSubscriptionError" ? "session_failed" : "model_failed",
    detail: error.message,
    cause: error,
  });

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

const isoAt = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

/** Only these face outcomes prove that no usable owner face was present, so Touch ID may substitute. */
const TOUCH_ID_FACE_ABSENT_REASONS: ReadonlySet<TessConfirmationFailureReason> = new Set([
  "no_face",
  "not_enrolled",
  "camera_denied",
]);

const decodeClientAction = Schema.decodeUnknownOption(TessRuntimeClientAction);

function parseClientAction(raw: string): TessRuntimeClientAction | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const action = Reflect.get(parsed, "clientAction");
    const decoded = decodeClientAction(action);
    return Option.isSome(decoded) ? decoded.value : undefined;
  } catch {
    return undefined;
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

/** The model subscription turns run on. The brain service fills it when it selects automatically. */
function subscriptionModel(config: TessRuntimeConfig): string {
  return config.subscriptionModel.trim();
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
  const identityVerification = yield* IdentityVerification.IdentityVerificationService;
  const speakerIdentity = yield* Effect.serviceOption(
    TessSpeakerIdentityPolicy.TessSpeakerIdentityPolicy,
  );
  const fallbackAuth = yield* Effect.serviceOption(
    TessEntityAuthServiceModule.TessEntityAuthService,
  );
  const callerDeviceBridge = yield* Effect.serviceOption(
    TessCallerDeviceBridge.TessCallerDeviceBridge,
  );
  const deviceToolRouter = yield* TessDeviceToolRouter.TessDeviceToolRouter;
  const brain = yield* TessBrainService.TessBrainService;
  const clock = yield* Clock.Clock;

  const sessionsRef = yield* Ref.make(new Map<string, SessionHistory>());
  const activeTurnsRef = yield* Ref.make(new Map<string, ActiveTurnHandle>());
  const pendingConfirmationsRef = yield* Ref.make(new Map<string, PendingConfirmationEntry>());
  const callerAttestationsRef = yield* Ref.make(new Map<string, number>());
  const sessionCallerDevicesRef = yield* Ref.make(new Map<string, TessCallingDeviceCapabilities>());
  const sessionArchiveRef = yield* Ref.make(new Map<string, ActiveSessionArchive>());
  const turnQueueRef = yield* Ref.make<ReadonlyArray<QueuedTurn & { readonly running: boolean }>>(
    [],
  );
  const activeQueueTurnRef = yield* Ref.make<string | null>(null);
  const turnQueuePubSub = yield* PubSub.unbounded<TessTurnQueueEvent>();
  const migrationModeRef = yield* Ref.make(false);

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

  const readSettings = Effect.fn("TessRuntimeService.readSettings")(function* () {
    return yield* settingsService.getSettings.pipe(
      Effect.mapError(
        (cause) =>
          new TessRuntimeError({
            code: "settings_failed",
            detail: "Could not read Tess runtime settings.",
            cause,
          }),
      ),
    );
  });

  const readConfig = Effect.fn("TessRuntimeService.readConfig")(function* () {
    const settings = yield* readSettings();
    return yield* brain.resolveConfig(resolveTessEnvironmentSettings(settings).tessRuntime).pipe(
      Effect.mapError(
        (cause) =>
          new TessRuntimeError({
            code: "settings_failed",
            detail: "Could not resolve Tess brain settings.",
            cause,
          }),
      ),
    );
  });

  const readOwnerUserName = Effect.fn("TessRuntimeService.readOwnerUserName")(function* () {
    const settings = yield* readSettings();
    return settings.tessUserName;
  });

  const resolveApiKey = Effect.fn("TessRuntimeService.resolveApiKey")(function* (
    config: TessRuntimeConfig,
  ) {
    if (config.providerMode === "subscription-cli") return "";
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
      const userName = yield* readOwnerUserName();
      const tools = TessSubscriptionAdapter.selectTessSubscriptionTools(descriptors);
      const systemPrompt = buildTessSystemPrompt({
        override: config.systemPromptOverride,
        toolNames: descriptors.map((descriptor) => descriptor.name),
        userName,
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
    !config.enabled || config.providerMode !== "subscription-cli" || !isRuntimeConfigured(config)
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
          .pipe(
            Effect.andThen(
              config.enabled ? warmSubscriptionSession(sessionId, config) : Effect.succeed(false),
            ),
          );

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
          closed_at: isoAt(outcome.endedAtMs),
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

  const apiPromptFor = (
    config: TessRuntimeConfig,
    tools: ReadonlyArray<TessModelClient.TessModelToolSpec>,
    userName: string,
  ) => ({
    override: config.systemPromptOverride,
    toolNames: tools.map((tool) => tool.name),
    userName,
  });

  let nextPrefixWarmAt = 0;
  if (Option.isSome(mind))
    mind.value.setVoiceWarm?.(({ text }) =>
      Effect.gen(function* () {
        const config = yield* readConfig();
        const model = TessModelClient.selectModelForTurn(text, config).model;
        if (
          !config.enabled ||
          config.providerMode !== "openai-compatible" ||
          !TessModelClient.supportsTessPromptCache(config.baseUrl, model)
        )
          return;
        const now = yield* Clock.currentTimeMillis;
        if (now < nextPrefixWarmAt || (yield* Ref.get(activeTurnsRef)).size > 0) return;
        nextPrefixWarmAt = now + 60_000;

        const tools = yield* toolRegistry.list;
        const apiKey = yield* resolveApiKey(config);
        const userName = yield* readOwnerUserName();
        const systemPrompt = buildTessSystemPrompt(apiPromptFor(config, tools, userName));
        yield* modelClient
          .streamChat({
            providerMode: config.providerMode,
            baseUrl: config.baseUrl,
            apiKey,
            model,
            systemPrompt,
            systemPromptPrefix: systemPrompt,
            messages: [{ role: "user", content: "Ready?" }],
            tools,
            maxTokens: 1,
            disableOffload: true,
          })
          .pipe(Stream.runDrain);
      }).pipe(Effect.ignore()),
    );
  const noteCallingDevice = Effect.fn("TessRuntimeService.noteCallingDevice")(function* (
    capabilities: TessCallingDeviceCapabilities,
  ) {
    const sessionId = capabilities.sessionId ?? DEFAULT_TESS_SESSION_ID;
    yield* Ref.update(sessionCallerDevicesRef, (current) => {
      const next = new Map(current);
      next.set(sessionId, capabilities);
      return next;
    });
  });

  const consumeCallerAttestation = Effect.fn("TessRuntimeService.consumeCallerAttestation")(
    function* (
      details: TessPendingConfirmation,
      attestation: Extract<IdentityVerificationResult, { readonly verified: true }>,
      expectedMethod: "face" | "touchid",
      expectedEnvironmentId?: string,
    ) {
      if (attestation.method !== expectedMethod || attestation.action !== details.action)
        return false;
      const now = yield* Clock.currentTimeMillis;
      if (Date.parse(attestation.expiresAt) <= now) return false;
      if (now - Date.parse(attestation.verifiedAt) > 60_000) return false;
      const operation = expectedMethod === "face" ? "face_verify" : "biometric_verify";
      const enrolled = (yield* identityVerification.enrolledDevices).filter((device) =>
        device.operations.includes(operation),
      );
      const trust = resolveCallerDeviceTrust({
        ...(attestation.deviceId !== undefined
          ? { attestationDeviceId: attestation.deviceId }
          : {}),
        ...(expectedEnvironmentId !== undefined
          ? { callingDeviceEnvironmentId: expectedEnvironmentId }
          : {}),
        enrolled,
      });
      if (trust === undefined) return false;
      const signatureValid = IdentityVerification.verifyIdentityAttestationSignature(
        attestation,
        trust.trustedKey,
      );
      if (!signatureValid || attestation.devicePublicKey === undefined) return false;
      return yield* Ref.modify(callerAttestationsRef, (current) => {
        const next = new Map([...current].filter(([, expires]) => expires > now));
        if (next.has(attestation.attestationId) || next.size >= MAX_CALLER_ATTESTATIONS)
          return [false, next] as const;
        next.set(attestation.attestationId, Date.parse(attestation.expiresAt));
        return [true, next] as const;
      });
    },
  );

  /**
   * Runs a verification on another enrolled device over its peer link: the machine the owner
   * paired earlier that has the capability the calling device lacks. Each candidate is tried
   * in turn; the signed attestation comes back and is checked against the enrolled key.
   */
  const tryOtherEnrolledDevice = Effect.fn("TessRuntimeService.tryOtherEnrolledDevice")(function* (
    sessionId: string,
    details: TessPendingConfirmation,
    operation: "face_verify" | "biometric_verify",
    requestId: string,
    verifyInput: {
      readonly action: string;
      readonly displayAction: string;
      readonly reason: string;
      readonly challenge: "none" | "blink" | "turn_head";
      readonly preferTouchId?: boolean;
      readonly allowTouchIdFallback?: boolean;
    },
    absentReason: IdentityVerificationFailureReason,
  ): Effect.fn.Return<IdentityVerificationResult> {
    const unavailable: IdentityVerificationResult = {
      verified: false,
      requestId,
      reason: absentReason,
    };
    if (Option.isNone(callerDeviceBridge)) return unavailable;
    const candidates = yield* callerDeviceBridge.value.candidatesFor(
      operation,
      details.callingDevice,
    );
    for (const candidate of candidates) {
      const inputJson = encodeJson({ requestId, ...verifyInput });
      const result = yield* callerDeviceBridge.value.executeOnDevice({
        environmentId: candidate.environmentId,
        request: {
          executionId: requestId,
          sessionId,
          operation,
          action: verifyInput.action,
          inputJson,
          timeoutMs: 60_000,
          createdAt: isoAt(yield* Clock.currentTimeMillis),
        },
      });
      if (result !== null && result.ok && result.attestation !== undefined) {
        const enrolled = yield* identityVerification.enrolledDevices;
        if (
          !enrolled.some(
            (device) =>
              device.deviceId === result.attestation?.deviceId &&
              device.environmentId === candidate.environmentId &&
              device.operations.includes(operation),
          )
        )
          continue;
        yield* Effect.logInfo("Tess routed owner verification to another enrolled device.", {
          requestId,
          operation,
          environmentId: candidate.environmentId,
          label: candidate.label,
        });
        return result.attestation;
      }
    }
    return unavailable;
  });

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
    const pending = (yield* Ref.get(pendingConfirmationsRef)).get(request.confirmationId);
    if (!pending) return { resolved: false, refusal: "not_found", method: null, voice: null };
    if (request.callerAttestation !== undefined) {
      const proof =
        request.callerAttestation.method === "face" ? pending.faceProof : pending.touchProof;
      const accepted = yield* Deferred.succeed(proof, request.callerAttestation);
      return {
        resolved: accepted,
        refusal: accepted ? null : "verification_in_progress",
        method: accepted ? request.callerAttestation.method : null,
        voice: null,
      };
    }
    if (request.fallback !== undefined) {
      const local = yield* identityVerification.status.pipe(Effect.option);
      const enrolled = yield* identityVerification.enrolledDevices;
      const remoteCanVerify = enrolled.some(
        (device) =>
          device.operations.includes("face_verify") ||
          device.operations.includes("biometric_verify"),
      );
      if (
        Option.isNone(local) ||
        local.value.cameraAvailable ||
        local.value.touchIdAvailable ||
        remoteCanVerify ||
        Option.isNone(fallbackAuth)
      ) {
        return {
          resolved: false,
          refusal: "fallback_rejected",
          method: null,
          voice: null,
        };
      }
      const verification = yield* fallbackAuth.value
        .verify({
          challengeId: request.fallback.challengeId,
          method: request.fallback.method,
          ...(request.fallback.relyingPartyId !== undefined
            ? { relyingPartyId: request.fallback.relyingPartyId }
            : {}),
          ...(request.fallback.password !== undefined
            ? { password: request.fallback.password }
            : {}),
          ...(request.fallback.totpCode !== undefined
            ? { totpCode: request.fallback.totpCode }
            : {}),
          ...(request.fallback.passkeyAssertion !== undefined
            ? { passkeyAssertion: request.fallback.passkeyAssertion }
            : {}),
        })
        .pipe(Effect.orElseSucceed(() => null));
      if (
        verification === null ||
        !verification.approved ||
        verification.method !== request.fallback.method ||
        verification.action !== pending.details.action
      ) {
        return {
          resolved: false,
          refusal: "fallback_rejected",
          method: null,
          voice: null,
        };
      }
      const accepted = yield* Deferred.succeed(pending.voice, {
        heard: "yes",
        speakerMatch: "unavailable",
        fallbackMethod: request.fallback.method,
      });
      return {
        resolved: accepted,
        refusal: accepted ? null : "verification_in_progress",
        method: accepted ? request.fallback.method : null,
        voice: null,
      };
    }
    if (pending.details.currentLayer !== "voice") {
      return {
        resolved: false,
        refusal: "verification_in_progress",
        method: null,
        voice: null,
      };
    }

    const heard = request.approved ? ("yes" as const) : ("no" as const);
    const voice: TessVoiceConfirmationResult = Option.isSome(speakerIdentity)
      ? yield* speakerIdentity.value.evaluate({
          confirmationId: pending.details.confirmationId,
          actionFingerprint: pending.details.actionFingerprint,
          heard,
        })
      : { heard, speakerMatch: "unavailable" };
    const accepted = yield* Deferred.succeed(pending.voice, voice);
    if (!accepted) {
      return {
        resolved: false,
        refusal: "verification_in_progress",
        method: null,
        voice: null,
      };
    }
    return { resolved: true, refusal: null, method: "spoken", voice };
  });

  const riskPolicy: TessRuntimeService["Service"]["riskPolicy"] = Effect.gen(function* () {
    const tools = yield* toolRegistry.descriptors;
    return {
      policy: TESS_TOOL_RISK_POLICY,
      tools: tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        riskLevel: tool.riskLevel,
      })),
    };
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
    const nowIso = isoAt(yield* Clock.currentTimeMillis);
    return {
      sessionId,
      messages: existing?.messages ?? [],
      updatedAt: existing?.updatedAt ?? nowIso,
    };
  });

  const exportPortableState: TessRuntimeService["Service"]["exportPortableState"] = Effect.gen(
    function* () {
      const [sessions, activeTurns, pending] = yield* Effect.all([
        Ref.get(sessionsRef),
        Ref.get(activeTurnsRef),
        Ref.get(pendingConfirmationsRef),
      ]);
      return {
        conversations: [...sessions.entries()].map(
          ([sessionId, session]): TessRuntimePortableState["conversations"][number] => ({
            sessionId,
            messages: [...session.messages],
            updatedAt: session.updatedAt,
          }),
        ),
        pendingConfirmations: [...pending.values()].map((entry) => entry.details),
        activeTurns: yield* Effect.forEach(
          [...activeTurns.values()],
          (turn): Effect.Effect<TessRuntimePortableState["activeTurns"][number]> =>
            Effect.map(Ref.get(turn.partialText), (partialText) => ({
              turnId: turn.turnId,
              sessionId: turn.sessionId,
              inputPreview: turn.inputPreview,
              partialText,
            })),
        ),
      } satisfies TessRuntimePortableState;
    },
  ).pipe(Effect.withSpan("TessRuntimeService.exportPortableState"));

  const importPortableState: TessRuntimeService["Service"]["importPortableState"] = Effect.fn(
    "TessRuntimeService.importPortableState",
  )(function* (state) {
    const pendingEntries = yield* Effect.forEach(state.pendingConfirmations, (details) =>
      Effect.gen(function* () {
        const voice = yield* Deferred.make<TessVoiceConfirmationResult>();
        const faceProof = yield* Deferred.make<IdentityVerificationResult>();
        const touchProof = yield* Deferred.make<IdentityVerificationResult>();
        return [details.confirmationId, { details, voice, faceProof, touchProof }] as const;
      }),
    );
    yield* Ref.set(
      sessionsRef,
      new Map(
        state.conversations.map((conversation) => [
          conversation.sessionId,
          {
            messages: compactSessionMessages(conversation.messages),
            updatedAt: conversation.updatedAt,
          },
        ]),
      ),
    );
    yield* Ref.set(activeTurnsRef, new Map());
    yield* Ref.set(pendingConfirmationsRef, new Map(pendingEntries));
  });

  const quiesceForMigration: TessRuntimeService["Service"]["quiesceForMigration"] = Effect.gen(
    function* () {
      yield* Ref.set(migrationModeRef, true);
      const activeBeforeAbort = yield* Ref.get(activeTurnsRef);
      yield* Effect.forEach(activeBeforeAbort.values(), (turn) => turn.abort, { discard: true });
      const portable = yield* exportPortableState;
      return {
        ...portable,
        activeTurns: yield* Effect.forEach(
          [...activeBeforeAbort.values()],
          (turn): Effect.Effect<TessRuntimePortableState["activeTurns"][number]> =>
            Effect.map(Ref.get(turn.partialText), (partialText) => ({
              turnId: turn.turnId,
              sessionId: turn.sessionId,
              inputPreview: turn.inputPreview,
              partialText,
            })),
        ),
      } satisfies TessRuntimePortableState;
    },
  ).pipe(Effect.withSpan("TessRuntimeService.quiesceForMigration"));

  const setMigrationMode: TessRuntimeService["Service"]["setMigrationMode"] = Effect.fn(
    "TessRuntimeService.setMigrationMode",
  )((migrating) => Ref.set(migrationModeRef, migrating));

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
        const config = yield* readConfig();
        if (yield* Ref.get(migrationModeRef)) {
          return yield* new TessRuntimeError({
            code: "migrating",
            detail:
              "Tess is not active on this host, usually because she is moving; follow the active host and retry there.",
          });
        }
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
        if (request.callingDevice !== undefined) {
          yield* noteCallingDevice({
            ...request.callingDevice,
            sessionId,
          });
        }
        const apiKey = yield* resolveApiKey(config);
        const turnId = nextId("tess_turn");
        // A subscription turn runs on the CLI instance's own model; a warm session is not re-routed.
        const routed =
          config.providerMode === "subscription-cli"
            ? { model: subscriptionModel(config), route: "primary" as const }
            : TessModelClient.selectModelForTurn(request.input, config);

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
            const startedAt = isoAt(startedMs);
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
            const confirmationTraces: TessTurnConfirmationTrace[] = [];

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

            const removeConfirmation = (confirmationId: string) =>
              Ref.modify(pendingConfirmationsRef, (current) => {
                if (!current.has(confirmationId)) return [false, current] as const;
                const next = new Map(current);
                next.delete(confirmationId);
                return [true, next] as const;
              }).pipe(
                Effect.tap((removed) =>
                  removed
                    ? Effect.sync(() => {
                        ownedConfirmationIds.delete(confirmationId);
                      })
                    : Effect.void,
                ),
              );

            const finalizeConfirmation = Effect.fn("TessRuntimeService.finalizeConfirmation")(
              function* (details: TessPendingConfirmation, decision: TessConfirmationDecision) {
                const removed = yield* removeConfirmation(details.confirmationId);
                if (!removed) return decision;
                const decidedAt = isoAt(yield* Clock.currentTimeMillis);
                confirmationTraces.push({
                  confirmationId: details.confirmationId,
                  toolName: details.toolName,
                  actionFingerprint: details.actionFingerprint,
                  outcome: decision.outcome,
                  method: decision.method,
                  verificationMethod: decision.verificationMethod,
                  failureReason: decision.failureReason,
                  layers: decision.layers,
                  decidedAt,
                });
                yield* emit({
                  type: "confirmation_resolved",
                  turnId,
                  confirmationId: details.confirmationId,
                  callId: details.callId,
                  toolName: details.toolName,
                  outcome: decision.outcome,
                  method: decision.method,
                  failureReason: decision.failureReason,
                  layers: decision.layers,
                  detail: decision.detail,
                });
                return decision;
              },
            );

            const layerTrace = (
              layer: TessConfirmationLayer,
              outcome: "passed" | "failed" | "unavailable",
              detail: {
                readonly speakerMatch?: TessVoiceConfirmationResult["speakerMatch"];
                readonly failureReason?: TessConfirmationFailureReason;
                readonly detail?: string;
              } = {},
            ) =>
              Effect.map(Clock.currentTimeMillis, (now) => ({
                layer,
                outcome,
                ...(detail.speakerMatch !== undefined ? { speakerMatch: detail.speakerMatch } : {}),
                ...(detail.failureReason !== undefined
                  ? { failureReason: detail.failureReason }
                  : {}),
                ...(detail.detail !== undefined ? { detail: detail.detail } : {}),
                finishedAt: isoAt(now),
              }));

            const startConfirmationLayer = Effect.fn("TessRuntimeService.startConfirmationLayer")(
              function* (
                details: TessPendingConfirmation,
                layer: TessConfirmationLayer,
                verificationRequestId: string | null,
              ) {
                const nextDetails: TessPendingConfirmation = {
                  ...details,
                  currentLayer: layer,
                  verificationRequestId,
                };
                yield* Ref.update(pendingConfirmationsRef, (current) => {
                  const existing = current.get(details.confirmationId);
                  if (!existing) return current;
                  return new Map(current).set(details.confirmationId, {
                    ...existing,
                    details: nextDetails,
                  });
                });
                yield* emit({
                  type: "confirmation_layer_started",
                  turnId,
                  confirmationId: details.confirmationId,
                  callId: details.callId,
                  toolName: details.toolName,
                  layer,
                  verificationRequestId,
                  action: details.action,
                  challenge: details.challenge,
                  summary: details.summary,
                });
                return nextDetails;
              },
            );

            const cancelledConfirmationDecision = (
              layers: ReadonlyArray<TessConfirmationLayerTrace> = [],
            ): TessConfirmationDecision => ({
              outcome: "cancelled",
              method: null,
              verificationMethod: null,
              failureReason: "cancelled",
              detail: "The turn was interrupted before confirmation completed.",
              layers,
            });

            const partialTextRef = yield* Ref.make("");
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
              const userName = yield* readOwnerUserName();
              const promptOptions = apiPromptFor(config, tools, userName);
              const turnContext = {
                ...(context.text ? { memoryContext: context.text } : {}),
                ...(request.emotionCue !== undefined ? { emotionCue: request.emotionCue } : {}),
                ...(request.speakerSubject !== undefined
                  ? { speakerSubject: speakerSubject ?? "unknown" }
                  : {}),
              };
              const systemPrompt = buildTessSystemPrompt({
                ...promptOptions,
                ...turnContext,
              });
              const modelTools: ReadonlyArray<TessModelClient.TessModelToolSpec> = tools.map(
                (tool) => ({
                  name: tool.name,
                  description: tool.description,
                  parameters: tool.parameters,
                }),
              );

              const mode = config.providerMode;
              const systemPromptPrefix =
                mode === "openai-compatible" &&
                TessModelClient.supportsTessPromptCache(config.baseUrl, routed.model)
                  ? buildTessSystemPrompt(promptOptions)
                  : undefined;
              // The warm session is keyed by this prompt, so it must be identical between turns.
              const subscriptionWarmRequest = yield* subscriptionSessionRequest(sessionId, config);
              // Subscription turns reuse the running CLI session, so only new text is sent each step.
              const stepSource = (
                text: string,
              ): Stream.Stream<TessModelClient.TessModelStreamChunk, TessRuntimeError> =>
                mode === "subscription-cli"
                  ? subscription
                      .streamTurn({ ...subscriptionWarmRequest, text })
                      .pipe(Stream.mapError(asRuntimeError))
                  : modelClient
                      .streamChat({
                        providerMode: mode,
                        baseUrl: config.baseUrl,
                        apiKey,
                        model: routed.model,
                        systemPrompt,
                        ...(systemPromptPrefix === undefined ? {} : { systemPromptPrefix }),
                        messages: workingMessages,
                        tools: modelTools,
                      })
                      .pipe(Stream.mapError(asRuntimeError));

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
                mode === "subscription-cli"
                  ? [...tessTurnContextSections(turnContext), request.input].join("\n\n")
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
                const turnCallingDevice =
                  request.callingDevice ?? (yield* Ref.get(sessionCallerDevicesRef)).get(sessionId);
                for (const call of assembledCalls) {
                  const toolName = call.function.name;
                  const argumentsJson = call.function.arguments;
                  const parsedArgs = parseToolArgs(argumentsJson);
                  const maybeTool = yield* toolRegistry.get(toolName);
                  const riskLevel = Option.isSome(maybeTool) ? maybeTool.value.riskLevel : "read";
                  const riskPolicyEntry = Option.isSome(maybeTool)
                    ? policyForRisk(maybeTool.value.riskLevel)
                    : undefined;
                  toolsUsed.add(toolName);

                  yield* emit({
                    type: "tool_call",
                    turnId,
                    callId: call.id,
                    name: toolName,
                    argumentsJson,
                    riskLevel,
                  });

                  const tool = Option.getOrUndefined(maybeTool);
                  const toolContext = {
                    sessionId,
                    turnId,
                    callId: call.id,
                    ...(tool?.passOwnerRequest &&
                    (request.speakerSubject === undefined || speakerSubject === "owner")
                      ? { ownerRequest: request.input }
                      : {}),
                    ...(speakerSubject !== undefined ? { speakerSubject } : {}),
                    ...(turnCallingDevice !== undefined
                      ? { callingDevice: turnCallingDevice }
                      : {}),
                  };
                  const device = tool?.device;
                  const routedTool =
                    tool !== undefined && device !== undefined
                      ? yield* deviceToolRouter.prepare(
                          { ...tool, device },
                          parsedArgs,
                          toolContext,
                        )
                      : undefined;
                  if (routedTool !== undefined) {
                    yield* emit({
                      type: "device_route",
                      turnId,
                      callId: call.id,
                      toolName,
                      decision: routedTool.decision,
                    });
                  }
                  const runTool = (
                    tool: TessToolRegistry.TessToolDefinition,
                    confirmation?: {
                      readonly fingerprint: string;
                      readonly ownerProof?: IdentityVerificationAttestation;
                    },
                  ) =>
                    routedTool === undefined
                      ? tool.execute(parsedArgs, toolContext)
                      : routedTool.execute(confirmation);

                  let toolOutput: string;
                  let isError = false;

                  if (Option.isNone(maybeTool)) {
                    toolOutput = encodeJson({ error: `Unknown tool: ${toolName}` });
                    isError = true;
                  } else if (routedTool?.refusal !== undefined) {
                    toolOutput = routedTool.refusal.output;
                    isError = true;
                  } else if (
                    riskPolicyEntry !== undefined &&
                    riskPolicyEntry.confirmation === "owner_presence"
                  ) {
                    const confirmationId = nextId("confirm");
                    const voiceDeferred = yield* Deferred.make<TessRuntimeConfirmationStart>();
                    const faceProofDeferred = yield* Deferred.make<IdentityVerificationResult>();
                    const touchProofDeferred = yield* Deferred.make<IdentityVerificationResult>();
                    const summary =
                      maybeTool.value.describeConfirmation?.(parsedArgs) ??
                      `Allow Tess to run ${maybeTool.value.riskLevel} action ${toolName}?`;
                    const binding = tessActionBinding(sessionId, toolName, parsedArgs);
                    const sessionCallingDevice = (yield* Ref.get(sessionCallerDevicesRef)).get(
                      sessionId,
                    );
                    const details: TessPendingConfirmation = {
                      confirmationId,
                      turnId,
                      callId: call.id,
                      toolName,
                      argumentsJson,
                      action: binding.action,
                      actionFingerprint: binding.fingerprint,
                      currentLayer: "voice",
                      layers: riskPolicyEntry.confirmationLayers,
                      challenge: riskPolicyEntry.challenge,
                      verificationRequestId: null,
                      summary,
                      ...(request.callingDevice !== undefined
                        ? { callingDevice: request.callingDevice }
                        : sessionCallingDevice !== undefined
                          ? { callingDevice: sessionCallingDevice }
                          : {}),
                      ...(maybeTool.value.confirmationAssurance === undefined
                        ? {}
                        : { assurance: maybeTool.value.confirmationAssurance }),
                      createdAt: isoAt(yield* Clock.currentTimeMillis),
                    };
                    ownedConfirmationIds.add(confirmationId);
                    yield* Ref.update(pendingConfirmationsRef, (current) =>
                      new Map(current).set(confirmationId, {
                        details,
                        voice: voiceDeferred,
                        faceProof: faceProofDeferred,
                        touchProof: touchProofDeferred,
                      }),
                    );
                    yield* emit({
                      type: "confirmation_required",
                      turnId,
                      confirmationId,
                      callId: call.id,
                      toolName,
                      argumentsJson,
                      action: binding.action,
                      actionFingerprint: binding.fingerprint,
                      currentLayer: "voice",
                      layers: riskPolicyEntry.confirmationLayers,
                      challenge: details.challenge,
                      verificationRequestId: null,
                      summary,
                      ...(maybeTool.value.confirmationAssurance === undefined
                        ? {}
                        : { assurance: maybeTool.value.confirmationAssurance }),
                    });

                    const layerResults: TessConfirmationLayerTrace[] = [];
                    let decision: TessConfirmationDecision;
                    let ownerProof: IdentityVerificationAttestation | undefined;
                    const voice = yield* Deferred.await(voiceDeferred).pipe(
                      Effect.onInterrupt(() =>
                        finalizeConfirmation(details, cancelledConfirmationDecision(layerResults)),
                      ),
                    );

                    if (voice.heard === "no") {
                      layerResults.push(
                        yield* layerTrace("voice", "failed", {
                          speakerMatch: voice.speakerMatch,
                          detail: "The spoken answer was no.",
                        }),
                      );
                      decision = {
                        outcome: "denied",
                        method: null,
                        verificationMethod: null,
                        failureReason: null,
                        detail: "The spoken answer was no.",
                        layers: layerResults,
                      };
                    } else if (voice.speakerMatch === "mismatched") {
                      layerResults.push(
                        yield* layerTrace("voice", "failed", {
                          speakerMatch: voice.speakerMatch,
                          failureReason: "speaker_mismatched",
                          detail: "The speaking voice did not match the enrolled owner.",
                        }),
                      );
                      decision = {
                        outcome: "failed",
                        method: null,
                        verificationMethod: null,
                        failureReason: "speaker_mismatched",
                        detail: "The speaking voice did not match the enrolled owner.",
                        layers: layerResults,
                      };
                    } else {
                      layerResults.push(
                        yield* layerTrace("voice", "passed", {
                          speakerMatch: voice.speakerMatch,
                        }),
                      );

                      if (voice.fallbackMethod !== undefined) {
                        decision = {
                          outcome: "approved",
                          method: voice.fallbackMethod,
                          verificationMethod: null,
                          failureReason: null,
                          detail: null,
                          layers: layerResults,
                        };
                      } else {
                        const faceRequestId = nextId("identity_request");
                        let currentDetails = yield* startConfirmationLayer(
                          details,
                          "face",
                          faceRequestId,
                        );
                        const useCallerFaceBridge =
                          details.callingDevice !== undefined &&
                          (details.callingDevice.face === true ||
                            details.callingDevice.camera === true);
                        const faceVerification = useCallerFaceBridge
                          ? yield* Deferred.await(faceProofDeferred).pipe(
                              Effect.onInterrupt(() =>
                                finalizeConfirmation(
                                  currentDetails,
                                  cancelledConfirmationDecision(layerResults),
                                ),
                              ),
                            )
                          : details.callingDevice !== undefined
                            ? yield* tryOtherEnrolledDevice(
                                sessionId,
                                currentDetails,
                                "face_verify",
                                faceRequestId,
                                {
                                  action: binding.action,
                                  displayAction: summary,
                                  reason: summary,
                                  challenge: riskPolicyEntry.challenge,
                                  allowTouchIdFallback: false,
                                },
                                "no_face",
                              )
                            : yield* identityVerification
                                .verify({
                                  requestId: faceRequestId,
                                  action: binding.action,
                                  displayAction: summary,
                                  reason: summary,
                                  challenge: riskPolicyEntry.challenge,
                                  requireFreshMs: 60_000,
                                  allowTouchIdFallback: false,
                                })
                                .pipe(
                                  Effect.orElseSucceed(() => ({
                                    verified: false as const,
                                    requestId: faceRequestId,
                                    reason: "helper_unavailable" as const,
                                  })),
                                  Effect.onInterrupt(() =>
                                    finalizeConfirmation(
                                      currentDetails,
                                      cancelledConfirmationDecision(layerResults),
                                    ),
                                  ),
                                );

                        if (faceVerification.verified) {
                          const nowMs = yield* Clock.currentTimeMillis;
                          const bindingFailure: TessConfirmationFailureReason | null =
                            faceVerification.method !== "face" ||
                            faceVerification.action !== binding.action
                              ? "mismatch"
                              : Date.parse(faceVerification.expiresAt) <= nowMs
                                ? "timeout"
                                : null;
                          const consumed =
                            bindingFailure === null &&
                            (details.callingDevice !== undefined
                              ? yield* consumeCallerAttestation(
                                  currentDetails,
                                  faceVerification,
                                  "face",
                                  useCallerFaceBridge
                                    ? (currentDetails.callingDevice?.environmentId ?? "")
                                    : undefined,
                                )
                              : yield* identityVerification.consumeAttestation(faceVerification, {
                                  action: binding.action,
                                  requireFreshMs: 60_000,
                                }));
                          if (consumed) {
                            ownerProof = faceVerification;
                            layerResults.push(yield* layerTrace("face", "passed"));
                            decision = {
                              outcome: "approved",
                              method: "face",
                              verificationMethod: "face",
                              failureReason: null,
                              detail: null,
                              layers: layerResults,
                            };
                          } else {
                            const failureReason = bindingFailure ?? "replay_detected";
                            const detail =
                              failureReason === "timeout"
                                ? "Face verification expired before the action ran."
                                : failureReason === "mismatch"
                                  ? "Face verification did not belong to this exact action and layer."
                                  : "Face verification was missing, reused, or invalid.";
                            layerResults.push(
                              yield* layerTrace("face", "failed", { failureReason, detail }),
                            );
                            decision = {
                              outcome: "failed",
                              method: null,
                              verificationMethod: faceVerification.method,
                              failureReason,
                              detail,
                              layers: layerResults,
                            };
                          }
                        } else if (TOUCH_ID_FACE_ABSENT_REASONS.has(faceVerification.reason)) {
                          const absentDetail =
                            faceVerification.reason === "not_enrolled"
                              ? "No owner face is enrolled."
                              : faceVerification.reason === "camera_denied"
                                ? "The camera is unavailable to T3 Code."
                                : "No face was present in the camera frame.";
                          layerResults.push(
                            yield* layerTrace("face", "unavailable", {
                              failureReason: faceVerification.reason,
                              detail: absentDetail,
                            }),
                          );

                          const touchIdRequestId = nextId("identity_request");
                          currentDetails = yield* startConfirmationLayer(
                            currentDetails,
                            "touchid",
                            touchIdRequestId,
                          );
                          const touchIdStatus = yield* identityVerification.status.pipe(
                            Effect.option,
                          );
                          const touchIdAvailable =
                            details.callingDevice !== undefined
                              ? details.callingDevice.touchId === true ||
                                details.callingDevice.platformBiometric === true
                              : Option.isSome(touchIdStatus) &&
                                touchIdStatus.value.touchIdAvailable &&
                                touchIdStatus.value.settings.touchIdFallbackEnabled;
                          if (!touchIdAvailable) {
                            const detail = "Touch ID is unavailable or disabled on this Mac.";
                            layerResults.push(
                              yield* layerTrace("touchid", "failed", {
                                failureReason: "touchid_unavailable",
                                detail,
                              }),
                            );
                            decision = {
                              outcome: "failed",
                              method: null,
                              verificationMethod: null,
                              failureReason: "touchid_unavailable",
                              detail,
                              layers: layerResults,
                            };
                          } else {
                            const useCallerTouchBridge =
                              details.callingDevice !== undefined &&
                              (details.callingDevice.touchId === true ||
                                details.callingDevice.platformBiometric === true);
                            const touchIdVerification = useCallerTouchBridge
                              ? yield* Deferred.await(touchProofDeferred).pipe(
                                  Effect.onInterrupt(() =>
                                    finalizeConfirmation(
                                      currentDetails,
                                      cancelledConfirmationDecision(layerResults),
                                    ),
                                  ),
                                )
                              : details.callingDevice !== undefined
                                ? yield* tryOtherEnrolledDevice(
                                    sessionId,
                                    currentDetails,
                                    "biometric_verify",
                                    touchIdRequestId,
                                    {
                                      action: binding.action,
                                      displayAction: summary,
                                      reason: summary,
                                      challenge: "none",
                                      preferTouchId: true,
                                    },
                                    "helper_unavailable",
                                  )
                                : yield* identityVerification
                                    .verify({
                                      requestId: touchIdRequestId,
                                      action: binding.action,
                                      displayAction: summary,
                                      reason: summary,
                                      challenge: "none",
                                      requireFreshMs: 60_000,
                                      preferTouchId: true,
                                    })
                                    .pipe(
                                      Effect.orElseSucceed(() => ({
                                        verified: false as const,
                                        requestId: touchIdRequestId,
                                        reason: "helper_unavailable" as const,
                                      })),
                                      Effect.onInterrupt(() =>
                                        finalizeConfirmation(
                                          currentDetails,
                                          cancelledConfirmationDecision(layerResults),
                                        ),
                                      ),
                                    );

                            if (touchIdVerification.verified) {
                              const nowMs = yield* Clock.currentTimeMillis;
                              const bindingFailure: TessConfirmationFailureReason | null =
                                touchIdVerification.method !== "touchid" ||
                                touchIdVerification.action !== binding.action
                                  ? "mismatch"
                                  : Date.parse(touchIdVerification.expiresAt) <= nowMs
                                    ? "timeout"
                                    : null;
                              const consumed =
                                bindingFailure === null &&
                                (details.callingDevice !== undefined
                                  ? yield* consumeCallerAttestation(
                                      currentDetails,
                                      touchIdVerification,
                                      "touchid",
                                      useCallerTouchBridge
                                        ? (currentDetails.callingDevice?.environmentId ?? "")
                                        : undefined,
                                    )
                                  : yield* identityVerification.consumeAttestation(
                                      touchIdVerification,
                                      {
                                        action: binding.action,
                                        requireFreshMs: 60_000,
                                      },
                                    ));
                              if (consumed) {
                                ownerProof = touchIdVerification;
                                layerResults.push(yield* layerTrace("touchid", "passed"));
                                decision = {
                                  outcome: "approved",
                                  method: "touchid",
                                  verificationMethod: "touchid",
                                  failureReason: null,
                                  detail: null,
                                  layers: layerResults,
                                };
                              } else {
                                const failureReason = bindingFailure ?? "replay_detected";
                                const detail =
                                  failureReason === "timeout"
                                    ? "Touch ID verification expired before the action ran."
                                    : failureReason === "mismatch"
                                      ? "Touch ID verification did not belong to this exact action and layer."
                                      : "Touch ID verification was missing, reused, or invalid.";
                                layerResults.push(
                                  yield* layerTrace("touchid", "failed", { failureReason, detail }),
                                );
                                decision = {
                                  outcome: "failed",
                                  method: null,
                                  verificationMethod: touchIdVerification.method,
                                  failureReason,
                                  detail,
                                  layers: layerResults,
                                };
                              }
                            } else {
                              const detail = `Touch ID verification failed: ${touchIdVerification.reason}.`;
                              layerResults.push(
                                yield* layerTrace("touchid", "failed", {
                                  failureReason: touchIdVerification.reason,
                                  detail,
                                }),
                              );
                              decision = {
                                outcome: "failed",
                                method: null,
                                verificationMethod: null,
                                failureReason: touchIdVerification.reason,
                                detail,
                                layers: layerResults,
                              };
                            }
                          }
                        } else {
                          const detail = `Face verification failed: ${faceVerification.reason}.`;
                          layerResults.push(
                            yield* layerTrace("face", "failed", {
                              failureReason: faceVerification.reason,
                              detail,
                            }),
                          );
                          decision = {
                            outcome: "failed",
                            method: null,
                            verificationMethod: null,
                            failureReason: faceVerification.reason,
                            detail,
                            layers: layerResults,
                          };
                        }
                      }
                    }

                    decision = yield* finalizeConfirmation(details, decision);

                    if (decision.outcome !== "approved") {
                      hadDenial = true;
                      isError = true;
                      const denialDetail =
                        decision.outcome === "failed"
                          ? (decision.detail ?? "Identity verification failed.")
                          : decision.detail
                            ? `Action denied by user: ${decision.detail}`
                            : "Action denied by user.";
                      toolOutput = encodeJson({
                        denied: true,
                        confirmationOutcome: decision.outcome,
                        confirmationMethod: decision.method,
                        verificationMethod: decision.verificationMethod,
                        failureReason: decision.failureReason,
                        message: `${denialDetail} Do not execute it and acknowledge briefly.`,
                      });
                    } else {
                      const result = yield* runTool(maybeTool.value, {
                        fingerprint: binding.fingerprint,
                        ...(ownerProof !== undefined ? { ownerProof } : {}),
                      }).pipe(
                        Effect.catch((error) =>
                          Effect.succeed({
                            output: encodeJson({ error: error.message }),
                            isError: true,
                          }),
                        ),
                      );
                      toolOutput = result.output;
                      isError = result.isError === true;
                    }
                  } else {
                    const result = yield* runTool(maybeTool.value).pipe(
                      Effect.catch((error) =>
                        Effect.succeed({
                          output: encodeJson({ error: error.message }),
                          isError: true,
                        }),
                      ),
                    );
                    toolOutput = result.output;
                    isError = result.isError === true;
                  }

                  const clientAction = parseClientAction(toolOutput);
                  if (clientAction !== undefined) {
                    yield* emit({ type: "client_action", turnId, action: clientAction });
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
                    code:
                      typeof error === "object" &&
                      error !== null &&
                      "_tag" in error &&
                      typeof error._tag === "string"
                        ? error._tag
                        : "error",
                    message: error instanceof Error ? error.message : String(error),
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
                      confirmations: confirmationTraces,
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
                inputPreview: request.input.slice(0, 500),
                partialText: partialTextRef,
                abort: abortEffect,
              }),
            );
          }),
        );
      }),
    );

  return TessRuntimeService.of({
    status,
    runTurn,
    confirmAction,
    abortTurn,
    hasActiveTurn: Effect.map(Ref.get(activeTurnsRef), (turns) => turns.size > 0),
    resetConversation,
    getConversation,
    exportPortableState,
    importPortableState,
    quiesceForMigration,
    setMigrationMode,
    listTraces,
    riskPolicy,
    sessionStatus,
    maintainSession,
    respondToSession,
    noteCallingDevice,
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
