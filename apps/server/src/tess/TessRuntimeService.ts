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
  type TessRuntimeStatus,
  type TessRuntimeStreamEvent,
  type TessRuntimeTurnRequest,
  type TessTraceMessage,
  type TessTraceToolCall,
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

import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import * as ServerSettings from "../serverSettings.ts";
import { buildTessSystemPrompt } from "./TessConstitution.ts";
import * as TessModelClient from "./TessModelClient.ts";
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

interface PendingConfirmationEntry {
  readonly details: TessPendingConfirmation;
  readonly decision: Deferred.Deferred<{
    readonly approved: boolean;
    readonly reason?: string;
  }>;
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

function isRuntimeConfigured(config: TessRuntimeConfig): boolean {
  return (
    config.baseUrl.trim().length > 0 &&
    (config.model.trim().length > 0 || config.fastModel.trim().length > 0)
  );
}

const make = Effect.gen(function* () {
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const secretResolver = yield* SecretResolver.SecretResolver;
  const modelClient = yield* TessModelClient.TessModelClient;
  const toolRegistry = yield* TessToolRegistry.TessToolRegistry;
  const traceRecorder = yield* TessTraceRecorder.TessTraceRecorder;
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
            detail: "Tess fast runtime needs a base URL and model configured in server settings.",
          });
        }
        const apiKey = yield* resolveApiKey(config);
        const sessionId = request.sessionId ?? DEFAULT_TESS_SESSION_ID;
        const turnId = nextId("tess_turn");
        const routed = TessModelClient.selectModelForTurn(
          {
            input: request.input,
            ...(request.modelOverride !== undefined
              ? { modelOverride: request.modelOverride }
              : {}),
            ...(request.preferFast !== undefined ? { preferFast: request.preferFast } : {}),
          },
          config,
        );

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

              let completedSteps = 0;
              while (completedSteps < config.maxToolSteps) {
                completedSteps += 1;
                let stepText = "";
                let stepReasoning = "";
                const toolCallsByIndex = new Map<
                  number,
                  { id: string; name: string; arguments: string }
                >();

                const chunkStream = modelClient.streamChat({
                  providerMode: config.providerMode,
                  baseUrl: config.baseUrl,
                  apiKey,
                  model: routed.model,
                  systemPrompt,
                  messages: workingMessages,
                  tools: modelTools,
                });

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
                    toolOutput = JSON.stringify({ error: `Unknown tool: ${toolName}` });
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
                      createdAt: new Date(yield* Clock.currentTimeMillis).toISOString(),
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
                      toolOutput = JSON.stringify({
                        denied: true,
                        message: decision.reason
                          ? `Action denied by user: ${decision.reason}`
                          : "Action denied by user. Do not execute it and acknowledge briefly.",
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
                      tools: [...toolsUsed]
                        .toSorted()
                        .map((name) => ({ type: "function" as const, function: { name } })),
                      meta: {
                        thread_id: `tess-runtime:${sessionId}`,
                        title: "Tess",
                        run_id: turnId,
                        provider_instance: `tess-runtime:${config.providerMode}`,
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
  });
});

export const layer = Layer.effect(TessRuntimeService, make);
