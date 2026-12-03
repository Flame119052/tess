import {
  DEFAULT_TESS_SESSION_ID,
  TESS_TOOL_RISK_POLICY,
  type IdentityVerificationMethod,
  type TessConfirmationFailureReason,
  type TessConfirmationLayer,
  type TessConfirmationLayerTrace,
  type TessConfirmationMethod,
  type TessConfirmationOutcome,
  type TessVoiceConfirmationResult,
  type TessConversationSnapshot,
  type TessPendingConfirmation,
  type TessRuntimeAbortRequest,
  type TessRuntimeAbortResponse,
  type TessRuntimeConfig,
  type TessRuntimeConfirmRequest,
  type TessRuntimeConfirmResponse,
  type TessRuntimeResetRequest,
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
  type TessSessionStatus,
  type TessTraceMessage,
  type TessTraceToolCall,
  type TessTurnConfirmationTrace,
  type TessTurnOutcome,
  type TessTurnTrace,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import { createTessSentenceStream } from "@t3tools/shared/tessSentenceStream";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- confirmation bindings use a deterministic SHA-256 fingerprint.
import * as NodeCrypto from "node:crypto";

import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import * as IdentityVerification from "../identity/IdentityVerificationService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { buildTessSystemPrompt } from "./TessConstitution.ts";
import * as TessModelClient from "./TessModelClient.ts";
import * as TessSessionLifecycle from "./TessSessionLifecycle.ts";
import * as TessSpeakerIdentityPolicy from "./TessSpeakerIdentityPolicy.ts";
import * as TessSubscriptionAdapter from "./TessSubscriptionAdapter.ts";
import * as TessToolRegistry from "./TessToolRegistry.ts";
import * as TessTraceRecorder from "./TessTraceRecorder.ts";

export class TessRuntimeError extends Schema.TaggedError<TessRuntimeError>()("TessRuntimeError", {
  code: Schema.Literals(["not_configured", "disabled", "settings_failed", "trace_failed"]),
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
  }
>()("t3/tess/TessRuntimeService") {}

interface SessionHistory {
  readonly messages: ReadonlyArray<TessTraceMessage>;
  readonly updatedAt: string;
}

interface ActiveTurnHandle {
  readonly turnId: string;
  readonly sessionId: string;
  readonly abort: Effect.Effect<void>;
}

interface TessConfirmationDecision {
  readonly outcome: TessConfirmationOutcome;
  readonly method: TessConfirmationMethod | null;
  readonly verificationMethod: IdentityVerificationMethod | null;
  readonly failureReason: TessConfirmationFailureReason | null;
  readonly detail: string | null;
  readonly layers: ReadonlyArray<TessConfirmationLayerTrace>;
}

interface PendingConfirmationEntry {
  readonly details: TessPendingConfirmation;
  readonly voice: Deferred.Deferred<TessVoiceConfirmationResult>;
}

const MAX_SESSION_MESSAGES = 60;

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

const stableJson = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map((entry) => stableJson(entry)).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .toSorted(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => `${JSON.stringify(key)}:${stableJson(entry)}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
};

const sha256Hex = (value: string) => NodeCrypto.createHash("sha256").update(value).digest("hex");

/** The attestation action names the session, tool, and a canonical hash of its exact arguments. */
const tessActionBinding = (
  sessionId: string,
  toolName: string,
  args: Readonly<Record<string, unknown>>,
) => {
  const argumentsHash = sha256Hex(stableJson(args));
  const action = JSON.stringify(["tess-runtime-action", "v1", sessionId, toolName, argumentsHash]);
  return { action, fingerprint: sha256Hex(action) };
};

const policyForRisk = (riskLevel: TessRuntimeServiceToolRiskLevel) =>
  TESS_TOOL_RISK_POLICY.find((entry) => entry.riskLevel === riskLevel);

type TessRuntimeServiceToolRiskLevel = (typeof TESS_TOOL_RISK_POLICY)[number]["riskLevel"];

/** Only these face outcomes prove that no usable owner face was present, so Touch ID may substitute. */
const TOUCH_ID_FACE_ABSENT_REASONS: ReadonlySet<TessConfirmationFailureReason> = new Set([
  "no_face",
  "not_enrolled",
  "camera_denied",
]);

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

const make = Effect.gen(function* () {
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const secretResolver = yield* SecretResolver.SecretResolver;
  const modelClient = yield* TessModelClient.TessModelClient;
  const toolRegistry = yield* TessToolRegistry.TessToolRegistry;
  const traceRecorder = yield* TessTraceRecorder.TessTraceRecorder;
  const lifecycle = yield* TessSessionLifecycle.TessSessionLifecycle;
  const subscription = yield* TessSubscriptionAdapter.TessSubscriptionAdapter;
  const identityVerification = yield* IdentityVerification.IdentityVerificationService;
  const speakerIdentity = yield* Effect.serviceOption(
    TessSpeakerIdentityPolicy.TessSpeakerIdentityPolicy,
  );
  const clock = yield* Clock.Clock;

  const sessionsRef = yield* Ref.make(new Map<string, SessionHistory>());
  const activeTurnsRef = yield* Ref.make(new Map<string, ActiveTurnHandle>());
  const pendingConfirmationsRef = yield* Ref.make(new Map<string, PendingConfirmationEntry>());

  let idCounter = 0;
  const nextId = (prefix: string) => {
    idCounter += 1;
    return `${prefix}_${clock.currentTimeMillisUnsafe().toString(36)}_${idCounter}`;
  };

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

  // A closed session is forgotten and, in subscription mode, a fresh one is warmed in its place.
  yield* lifecycle.registerEndedHandler(
    Effect.fn("TessRuntimeService.sessionEnded")(function* (outcome) {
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
          closed_at: new Date(outcome.endedAtMs).toISOString(),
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

  // `Effect.fn` returns the effect of its body for a generator with no parameters only when called.
  const status: TessRuntimeService["Service"]["status"] = Effect.fn("TessRuntimeService.status")(
    function* () {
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
    },
  )();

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
    const nowIso = new Date(yield* Clock.currentTimeMillis).toISOString();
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

        // A turn proves the owner is here, so it restarts the idle window.
        yield* lifecycle.noteActivity(sessionId);
        // Instant barge-in: abort any in-flight turn on the same session before starting a new one.
        yield* abortTurn({ sessionId });

        return Stream.callback<TessRuntimeStreamEvent, TessRuntimeError>((queue) =>
          Effect.gen(function* () {
            const startedMs = yield* Clock.currentTimeMillis;
            const startedAt = new Date(startedMs).toISOString();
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
                const decidedAt = new Date(yield* Clock.currentTimeMillis).toISOString();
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
                finishedAt: new Date(now).toISOString(),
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

            const executeTurn = Effect.gen(function* () {
              const priorMessages = (yield* Ref.get(sessionsRef)).get(sessionId)?.messages ?? [];
              const workingMessages: TessTraceMessage[] = [
                ...priorMessages,
                { role: "user", content: request.input },
              ];
              const tools = yield* toolRegistry.list;
              const systemPrompt = buildTessSystemPrompt({
                override: config.systemPromptOverride,
                ...(request.emotionCue !== undefined ? { emotionCue: request.emotionCue } : {}),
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
              const stepSource = (text: string) =>
                mode === "subscription-cli"
                  ? subscription.streamTurn({ ...subscriptionWarmRequest, text })
                  : modelClient.streamChat({
                      providerMode: mode,
                      baseUrl: config.baseUrl,
                      apiKey,
                      model: routed.model,
                      systemPrompt,
                      messages: workingMessages,
                      tools: modelTools,
                    });

              const sentenceStream = createTessSentenceStream();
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

              // Step one speaks the owner's words; later steps hand back what the tools answered.
              let stepInput = request.input;
              let completedSteps = 0;
              while (completedSteps < config.maxToolSteps) {
                completedSteps += 1;
                let stepText = "";
                let stepReasoning = "";
                const toolCallsByIndex = new Map<
                  number,
                  { id: string; name: string; arguments: string }
                >();

                const chunkStream = stepSource(stepInput);

                yield* Stream.runForEach(chunkStream, (chunk) =>
                  Effect.gen(function* () {
                    if (chunk.type === "text_delta") {
                      yield* markFirstToken;
                      stepText += chunk.text;
                      yield* emit({ type: "delta", turnId, text: chunk.text });
                      yield* emitSentences(sentenceStream.push(chunk.text));
                    } else if (chunk.type === "reasoning_delta") {
                      yield* markFirstToken;
                      stepReasoning += chunk.text;
                      yield* emit({
                        type: "delta",
                        turnId,
                        text: chunk.text,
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

                  let toolOutput: string;
                  let isError = false;

                  if (Option.isNone(maybeTool)) {
                    toolOutput = JSON.stringify({ error: `Unknown tool: ${toolName}` });
                    isError = true;
                  } else if (
                    riskPolicyEntry !== undefined &&
                    riskPolicyEntry.confirmation === "owner_presence"
                  ) {
                    const confirmationId = nextId("confirm");
                    const voiceDeferred = yield* Deferred.make<TessVoiceConfirmationResult>();
                    const summary =
                      maybeTool.value.describeConfirmation?.(parsedArgs) ??
                      `Allow Tess to run ${maybeTool.value.riskLevel} action ${toolName}?`;
                    const binding = tessActionBinding(sessionId, toolName, parsedArgs);
                    const details: TessPendingConfirmation = {
                      confirmationId,
                      turnId,
                      callId: call.id,
                      toolName,
                      argumentsJson,
                      actionFingerprint: binding.fingerprint,
                      currentLayer: "voice",
                      layers: riskPolicyEntry.confirmationLayers,
                      challenge: riskPolicyEntry.challenge,
                      verificationRequestId: null,
                      summary,
                      createdAt: new Date(yield* Clock.currentTimeMillis).toISOString(),
                    };
                    ownedConfirmationIds.add(confirmationId);
                    yield* Ref.update(pendingConfirmationsRef, (current) =>
                      new Map(current).set(confirmationId, {
                        details,
                        voice: voiceDeferred,
                      }),
                    );
                    yield* emit({
                      type: "confirmation_required",
                      turnId,
                      confirmationId,
                      callId: call.id,
                      toolName,
                      argumentsJson,
                      actionFingerprint: binding.fingerprint,
                      currentLayer: "voice",
                      layers: riskPolicyEntry.confirmationLayers,
                      challenge: details.challenge,
                      verificationRequestId: null,
                      summary,
                    });

                    const layerResults: TessConfirmationLayerTrace[] = [];
                    let decision: TessConfirmationDecision;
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

                      const faceRequestId = nextId("identity_request");
                      let currentDetails = yield* startConfirmationLayer(
                        details,
                        "face",
                        faceRequestId,
                      );
                      const faceVerification = yield* identityVerification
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
                          Effect.catch(() =>
                            Effect.succeed({
                              verified: false as const,
                              requestId: faceRequestId,
                              reason: "helper_unavailable" as const,
                            }),
                          ),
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
                          (yield* identityVerification.consumeAttestation(faceVerification, {
                            action: binding.action,
                            requireFreshMs: 60_000,
                          }));
                        if (consumed) {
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
                          Option.isSome(touchIdStatus) &&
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
                          const touchIdVerification = yield* identityVerification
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
                              Effect.catch(() =>
                                Effect.succeed({
                                  verified: false as const,
                                  requestId: touchIdRequestId,
                                  reason: "helper_unavailable" as const,
                                }),
                              ),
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
                              (yield* identityVerification.consumeAttestation(touchIdVerification, {
                                action: binding.action,
                                requireFreshMs: 60_000,
                              }));
                            if (consumed) {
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
                      toolOutput = JSON.stringify({
                        denied: true,
                        confirmationOutcome: decision.outcome,
                        confirmationMethod: decision.method,
                        verificationMethod: decision.verificationMethod,
                        failureReason: decision.failureReason,
                        message: `${denialDetail} Do not execute it and acknowledge briefly.`,
                      });
                    } else {
                      const result = yield* maybeTool.value
                        .execute(parsedArgs, { sessionId, turnId, callId: call.id })
                        .pipe(
                          Effect.catch((error) =>
                            Effect.succeed({
                              output: JSON.stringify({ error: error.message }),
                              isError: true,
                            }),
                          ),
                        );
                      toolOutput = result.output;
                      isError = result.isError === true;
                    }
                  } else {
                    const result = yield* maybeTool.value
                      .execute(parsedArgs, { sessionId, turnId, callId: call.id })
                      .pipe(
                        Effect.catch((error) =>
                          Effect.succeed({
                            output: JSON.stringify({ error: error.message }),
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

              const nowIso = new Date(yield* Clock.currentTimeMillis).toISOString();
              const bounded =
                workingMessages.length > MAX_SESSION_MESSAGES
                  ? workingMessages.slice(workingMessages.length - MAX_SESSION_MESSAGES)
                  : workingMessages;
              yield* Ref.update(sessionsRef, (current) =>
                new Map(current).set(sessionId, { messages: bounded, updatedAt: nowIso }),
              );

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
                        started_at: startedAt,
                        first_token_ms: firstTokenMs,
                        first_sentence_ms: firstSentenceMs,
                        total_ms: totalMs,
                      },
                    };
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
    riskPolicy,
    sessionStatus,
    maintainSession,
    respondToSession,
    get sessionEvents() {
      return lifecycle.events;
    },
  });
});

// The startup pre-warm and the lifecycle timers live as long as the runtime does.
export const layer = Layer.effect(TessRuntimeService, make);
