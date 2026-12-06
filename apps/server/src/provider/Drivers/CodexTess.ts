import type { CodexSettings } from "@t3tools/contracts";
import { AgentScope } from "@t3tools/shared/AgentScope";
import {
  feedTessTextToolProtocol,
  flushTessTextToolProtocol,
  initialTessTextToolProtocolState,
  type ProviderTessCapability,
  type ProviderTessMcpServer,
  type ProviderTessModelStreamChunk,
  type ProviderTessSession,
  type TextProtocolState,
} from "@t3tools/provider-core/server/tess";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as Deferred from "effect/Deferred";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as CodexClient from "effect-codex-app-server/client";

import { buildCodexInitializeParams, codexAppServerEnvironment } from "../CodexProvider.ts";
import { codexAppServerArgs, resolveCodexLaunchArgs } from "../codexLaunchArgs.ts";
import { makeCodexAppServerSpawnCommand } from "../../orchestration-v2/Adapters/CodexAdapterV2.ts";

const CODEX_TESS_STARTUP_TIMEOUT = "30 seconds";
const CODEX_TESS_INTERRUPT_TIMEOUT = "2 seconds";

export class CodexTessError extends Schema.TaggedError<
  CodexTessError,
  { readonly brand: unique symbol }
>()("CodexTessError", {
  operation: Schema.Literals([
    "open_session",
    "start_thread",
    "start_turn",
    "read_turn",
    "close",
    "session_closed",
  ]),
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.detail;
  }
}

export interface CodexTessClient {
  readonly request: CodexClient.CodexAppServerClient["Service"]["request"];
  readonly notify: CodexClient.CodexAppServerClient["Service"]["notify"];
  readonly handleServerNotification: CodexClient.CodexAppServerClient["Service"]["handleServerNotification"];
  readonly awaitTermination: Effect.Effect<never, Error>;
  readonly close: Effect.Effect<void>;
}

export type CodexTessClientFactory = (input: {
  readonly sessionId: string;
  readonly cwd: string;
}) => Effect.Effect<CodexTessClient, Error>;

export interface CodexTessCapabilityInput {
  readonly settings: CodexSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly cwd: string;
  readonly clientFactory: CodexTessClientFactory;
}

const codexMcpServerConfig = (
  servers: ReadonlyArray<ProviderTessMcpServer>,
): Record<string, Schema.Json> =>
  Object.fromEntries(
    servers.map((server) => [
      server.name,
      {
        enabled: true,
        ...(server.enabledTools.length > 0 ? { enabled_tools: [...server.enabledTools] } : {}),
        ...(server.transport === "stdio"
          ? {
              command: server.command,
              args: [...server.args],
              env: { ...server.env },
            }
          : {
              url: server.url,
              http_headers: { ...server.headers },
            }),
      } as Schema.Json,
    ]),
  );

const errorDetail = (cause: unknown): string =>
  cause instanceof Error && cause.message.length > 0 ? cause.message : String(cause);

/** Starts one app-server process whose lifetime is the returned client's `close`, not a request scope. */
export const makeCodexTessProcessClientFactory = (input: {
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly settings: CodexSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly parentScope: Scope.Scope;
}): CodexTessClientFactory =>
  Effect.fn("CodexTess.openProcessClient")(function* ({ sessionId, cwd }) {
    const processScope = yield* Scope.fork(input.parentScope);
    const environment = {
      ...codexAppServerEnvironment(input.environment),
      ...(input.settings.homePath ? { CODEX_HOME: input.settings.homePath } : {}),
    };
    const open = Effect.gen(function* () {
      const { command, unit } = yield* makeCodexAppServerSpawnCommand({
        command: input.settings.binaryPath || "codex",
        args: codexAppServerArgs(
          resolveCodexLaunchArgs(input.settings.launchArgs, input.environment),
        ),
        cwd,
        env: environment,
        threadId: `tess-${sessionId}`,
      });
      if (unit !== undefined) {
        const agentScope = yield* AgentScope;
        yield* Scope.addFinalizer(processScope, agentScope.stop(unit));
      }
      const handle = yield* input.spawner.spawn(command);
      const context = yield* Layer.build(CodexClient.layerChildProcess(handle));
      const client = yield* Effect.service(CodexClient.CodexAppServerClient).pipe(
        Effect.provide(context),
      );
      return {
        request: client.request,
        notify: client.notify,
        handleServerNotification: client.handleServerNotification,
        awaitTermination: client.awaitTermination,
        close: Scope.close(processScope, Exit.void),
      } satisfies CodexTessClient;
    }).pipe(Effect.provideService(Scope.Scope, processScope));

    return yield* open.pipe(Effect.onError(() => Scope.close(processScope, Exit.void)));
  });

interface ActiveCodexTessTurn {
  readonly queue: Queue.Queue<ProviderTessModelStreamChunk, CodexTessError | Cause.Done>;
  readonly turnId: Deferred.Deferred<string, CodexTessError>;
  parserState: TextProtocolState;
  nativeTurnId: string | undefined;
  readonly streamedAgentMessageItemIds: Set<string>;
  completed: boolean;
}

const asCodexTessError = (
  operation: CodexTessError["operation"],
  message: string,
  cause: unknown,
) =>
  new CodexTessError({
    operation,
    detail: `${message}: ${errorDetail(cause)}`,
    cause,
  });

/** Codex's app-server thread/turn protocol, narrowed to Tess's voice-only surface. */
export const makeCodexTessCapability = (
  input: CodexTessCapabilityInput,
): ProviderTessCapability => {
  const openSession = Effect.fn("CodexTess.openSession")(function* (
    request: Parameters<ProviderTessCapability["openSession"]>[0],
  ) {
    const client = yield* input
      .clientFactory({ sessionId: request.sessionId, cwd: input.cwd })
      .pipe(
        Effect.mapError((cause) =>
          asCodexTessError("open_session", "Codex could not start its Tess app-server", cause),
        ),
      );
    let closed = false;
    let closeStarted = false;
    const closeProcess = Effect.suspend(() => {
      closeStarted = true;
      return client.close;
    });

    const startup = Effect.gen(function* () {
      yield* client.request("initialize", buildCodexInitializeParams());
      yield* client.notify("initialized", undefined);
    }).pipe(
      Effect.mapError((cause) =>
        asCodexTessError("open_session", "Codex could not initialize its Tess session", cause),
      ),
      Effect.timeoutOrElse({
        duration: CODEX_TESS_STARTUP_TIMEOUT,
        orElse: () =>
          Effect.fail(
            new CodexTessError({
              operation: "open_session",
              detail: "Codex did not initialize its Tess session within 30 seconds.",
            }),
          ),
      }),
      Effect.onError(() => closeProcess.pipe(Effect.ignore)),
    );
    yield* startup;

    const turnLock = yield* Semaphore.make(1);
    let activeTurn: ActiveCodexTessTurn | undefined;
    let sessionFailure: CodexTessError | undefined;

    const failActiveTurn = Effect.fn("CodexTess.failActiveTurn")(function* (error: CodexTessError) {
      const turn = activeTurn;
      activeTurn = undefined;
      if (turn !== undefined && !turn.completed) {
        turn.completed = true;
        yield* Queue.fail(turn.queue, error);
      }
    });

    const emitProtocolText = Effect.fn("CodexTess.emitProtocolText")(function* (
      turn: ActiveCodexTessTurn,
      text: string,
    ) {
      const [nextState, chunks] = feedTessTextToolProtocol(turn.parserState, text);
      turn.parserState = nextState;
      yield* Effect.forEach(chunks, (chunk) => Queue.offer(turn.queue, chunk), {
        discard: true,
      });
    });

    const finishTurn = Effect.fn("CodexTess.finishTurn")(function* (
      turn: ActiveCodexTessTurn,
      finishReason: string | null,
    ) {
      if (turn.completed) return;
      for (const chunk of flushTessTextToolProtocol(turn.parserState)) {
        yield* Queue.offer(turn.queue, chunk);
      }
      yield* Queue.offer(turn.queue, { type: "finish", finishReason });
      turn.completed = true;
      if (activeTurn === turn) activeTurn = undefined;
      yield* Queue.end(turn.queue);
    });

    const failTurn = Effect.fn("CodexTess.failTurn")(function* (
      turn: ActiveCodexTessTurn,
      detail: string,
      cause?: unknown,
    ) {
      if (turn.completed) return;
      const error = new CodexTessError({
        operation: "read_turn",
        detail,
        ...(cause === undefined ? {} : { cause }),
      });
      turn.completed = true;
      if (activeTurn === turn) activeTurn = undefined;
      yield* Queue.fail(turn.queue, error);
    });

    const turnBelongsToActiveStream = (
      turn: ActiveCodexTessTurn,
      threadId: string,
      turnId: string,
      nativeThreadId: string,
    ) =>
      threadId === nativeThreadId &&
      !turn.completed &&
      (turn.nativeTurnId === undefined || turn.nativeTurnId === turnId);

    const threadStart = yield* client
      .request("thread/start", {
        model: request.model,
        cwd: input.cwd,
        approvalPolicy: "never",
        sandbox: "read-only",
        // Tess owns the whole persona; an empty developer override clears user/developer coding instructions.
        baseInstructions: request.systemPrompt,
        developerInstructions: "",
        ephemeral: true,
        serviceName: "tess",
        sessionStartSource: "startup",
        config: {
          web_search: "disabled",
          project_doc_max_bytes: 0,
          "features.apps": false,
          "features.hooks": false,
          "features.shell_tool": false,
          "features.view_image": false,
          "features.multi_agent": false,
          "features.goals": false,
          "features.remote_plugin": false,
          "features.skill_mcp_dependency_install": false,
          "features.mcp_lazy_stdio_startup": true,
          "skills.bundled.enabled": false,
          "skills.include_instructions": false,
          mcp_servers: codexMcpServerConfig(request.mcpServers ?? []),
        },
      })
      .pipe(
        Effect.mapError((cause) =>
          asCodexTessError("start_thread", "Codex could not start its Tess voice thread", cause),
        ),
        Effect.timeoutOrElse({
          duration: CODEX_TESS_STARTUP_TIMEOUT,
          orElse: () =>
            Effect.fail(
              new CodexTessError({
                operation: "start_thread",
                detail: "Codex did not start its Tess voice thread within 30 seconds.",
              }),
            ),
        }),
        Effect.onError(() => closeProcess.pipe(Effect.ignore)),
      );
    const nativeThreadId = threadStart.thread.id;

    yield* client.handleServerNotification("item/agentMessage/delta", (payload) =>
      Effect.gen(function* () {
        const turn = activeTurn;
        if (
          turn === undefined ||
          !turnBelongsToActiveStream(turn, payload.threadId, payload.turnId, nativeThreadId)
        ) {
          return;
        }
        turn.streamedAgentMessageItemIds.add(payload.itemId);
        yield* emitProtocolText(turn, payload.delta);
      }),
    );

    const appendReasoning = Effect.fn("CodexTess.appendReasoning")(function* (payload: {
      readonly threadId: string;
      readonly turnId: string;
      readonly delta: string;
    }) {
      const turn = activeTurn;
      if (
        turn === undefined ||
        !turnBelongsToActiveStream(turn, payload.threadId, payload.turnId, nativeThreadId)
      ) {
        return;
      }
      yield* Queue.offer(turn.queue, { type: "reasoning_delta", text: payload.delta });
    });
    yield* client.handleServerNotification("item/reasoning/textDelta", appendReasoning);
    yield* client.handleServerNotification("item/reasoning/summaryTextDelta", appendReasoning);

    yield* client.handleServerNotification("item/completed", (payload) =>
      Effect.gen(function* () {
        const turn = activeTurn;
        if (
          turn === undefined ||
          !turnBelongsToActiveStream(turn, payload.threadId, payload.turnId, nativeThreadId)
        ) {
          return;
        }
        if (payload.item.type === "agentMessage") {
          if (!turn.streamedAgentMessageItemIds.has(payload.item.id)) {
            yield* emitProtocolText(turn, payload.item.text);
          }
        } else if (payload.item.type === "reasoning") {
          for (const text of payload.item.content ?? []) {
            yield* Queue.offer(turn.queue, { type: "reasoning_delta", text });
          }
        }
      }),
    );

    yield* client.handleServerNotification("turn/completed", (payload) =>
      Effect.gen(function* () {
        const turn = activeTurn;
        if (
          turn === undefined ||
          !turnBelongsToActiveStream(turn, payload.threadId, payload.turn.id, nativeThreadId)
        ) {
          return;
        }
        if (payload.turn.status === "completed") {
          yield* finishTurn(turn, "stop");
        } else if (payload.turn.status === "interrupted") {
          yield* finishTurn(turn, "interrupted");
        } else if (payload.turn.status === "failed") {
          yield* failTurn(
            turn,
            `Codex could not finish the Tess turn: ${payload.turn.error?.message ?? "unknown error"}.`,
          );
        }
      }),
    );

    const watchTermination = client.awaitTermination.pipe(
      Effect.catch((cause) =>
        Effect.gen(function* () {
          if (closed || closeStarted) return;
          const error = asCodexTessError(
            "read_turn",
            "Codex's Tess app-server ended before the turn finished",
            cause,
          );
          sessionFailure = error;
          yield* failActiveTurn(error);
        }),
      ),
    );
    const terminationWatcher = yield* Effect.forkDetach(watchTermination);

    const closeEffect = Effect.fn("CodexTess.close")(function* () {
      if (closed) return;
      closed = true;
      const error = new CodexTessError({
        operation: "session_closed",
        detail: "Codex's Tess session was closed.",
      });
      yield* failActiveTurn(error);
      yield* closeProcess.pipe(Effect.ignore);
      yield* Fiber.interrupt(terminationWatcher);
    });
    const close: ProviderTessSession["close"] = closeEffect();

    const stream: ProviderTessSession["stream"] = ({ text }) =>
      Stream.callback<ProviderTessModelStreamChunk, CodexTessError>((queue) =>
        Effect.gen(function* () {
          if (closed) {
            return yield* new CodexTessError({
              operation: "session_closed",
              detail: "Codex's Tess session is closed.",
            });
          }
          if (sessionFailure !== undefined) return yield* sessionFailure;
          yield* turnLock.takeScoped(1);
          const turnId = yield* Deferred.make<string, CodexTessError>();
          const turn: ActiveCodexTessTurn = {
            queue,
            turnId,
            parserState: initialTessTextToolProtocolState,
            nativeTurnId: undefined,
            streamedAgentMessageItemIds: new Set(),
            completed: false,
          };
          activeTurn = turn;
          yield* Effect.addFinalizer(() =>
            Effect.gen(function* () {
              if (activeTurn === turn) activeTurn = undefined;
              if (!turn.completed) {
                turn.completed = true;
                const maybeTurnId = yield* Deferred.await(turnId).pipe(
                  Effect.timeoutOption(CODEX_TESS_INTERRUPT_TIMEOUT),
                  Effect.orElseSucceed(() => Option.none<string>()),
                );
                if (Option.isSome(maybeTurnId)) {
                  yield* client
                    .request("turn/interrupt", {
                      threadId: nativeThreadId,
                      turnId: maybeTurnId.value,
                    })
                    .pipe(Effect.ignore);
                }
              }
            }),
          );
          const started = yield* client
            .request("turn/start", {
              threadId: nativeThreadId,
              input: [{ type: "text", text }],
              model: request.model,
              approvalPolicy: "never",
              sandboxPolicy: { type: "readOnly" },
              effort: "low",
            })
            .pipe(
              Effect.mapError((cause) =>
                asCodexTessError("start_turn", "Codex could not start the Tess voice turn", cause),
              ),
            );
          turn.nativeTurnId = started.turn.id;
          yield* Deferred.succeed(turnId, started.turn.id);
        }),
      );

    return { stream, close } satisfies ProviderTessSession;
  });

  return { openSession } satisfies ProviderTessCapability;
};
