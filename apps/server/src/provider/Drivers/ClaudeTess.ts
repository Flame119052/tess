import {
  query,
  type Options as ClaudeQueryOptions,
  type SDKMessage,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type { ClaudeSettings } from "@t3tools/contracts";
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
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { resolveClaudeSdkExecutablePath } from "./ClaudeExecutable.ts";

const CLAUDE_TESS_STARTUP_TIMEOUT = "30 seconds";

export class ClaudeTessError extends Schema.TaggedError<
  ClaudeTessError,
  { readonly brand: unique symbol }
>()("ClaudeTessError", {
  operation: Schema.Literals(["open_session", "read_turn", "close", "session_closed"]),
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.detail;
  }
}

export interface ClaudeTessQuery extends AsyncIterable<SDKMessage, void> {
  readonly initializationResult: () => Promise<unknown>;
  readonly interrupt: () => Promise<unknown>;
  readonly close: () => void;
}

export type ClaudeTessQueryFactory = (input: {
  readonly prompt: AsyncIterable<SDKUserMessage>;
  readonly options: ClaudeQueryOptions;
}) => ClaudeTessQuery;

export interface ClaudeTessCapabilityInput {
  readonly settings: ClaudeSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly cwd: string;
  readonly queryFactory?: ClaudeTessQueryFactory;
  readonly configuration?: "lean" | "default";
}

class AsyncUserMessageQueue implements AsyncIterable<SDKUserMessage> {
  private readonly values: SDKUserMessage[] = [];
  private readonly waiters: Array<() => void> = [];
  private closed = false;

  push(message: SDKUserMessage): void {
    if (this.closed) return;
    this.values.push(message);
    this.wake();
  }

  close(): void {
    this.closed = true;
    this.wake();
  }

  private wake(): void {
    const waiters = this.waiters.splice(0);
    for (const resolve of waiters) resolve();
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage, void> {
    return {
      next: async (): Promise<IteratorResult<SDKUserMessage, void>> => {
        for (;;) {
          const value = this.values.shift();
          if (value !== undefined) return { value, done: false };
          if (this.closed) return { value: undefined, done: true };
          await new Promise<void>((resolve) => {
            this.waiters.push(resolve);
          });
        }
      },
      return: async (): Promise<IteratorResult<SDKUserMessage, void>> => {
        this.close();
        return { value: undefined, done: true };
      },
    };
  }
}

interface ActiveClaudeTessTurn {
  readonly queue: Queue.Queue<ProviderTessModelStreamChunk, ClaudeTessError | Cause.Done>;
  parserState: TextProtocolState;
  sawStreamText: boolean;
  completed: boolean;
}

const errorDetail = (cause: unknown): string =>
  cause instanceof Error && cause.message.length > 0 ? cause.message : String(cause);

const makeTessUserMessage = (text: string): SDKUserMessage => ({
  type: "user",
  message: { role: "user", content: text },
  parent_tool_use_id: null,
  // Tess speech is data, not a typed coding prompt: never expand @paths, slash commands, or skills.
  client_composed: true,
});

const queryFactory: ClaudeTessQueryFactory = ({ prompt, options }) => query({ prompt, options });

const claudeMcpServers = (
  servers: NonNullable<Parameters<ProviderTessCapability["openSession"]>[0]["mcpServers"]>,
): NonNullable<ClaudeQueryOptions["mcpServers"]> =>
  Object.fromEntries(
    servers.map((server) => [
      server.name,
      server.transport === "stdio"
        ? {
            type: "stdio" as const,
            command: server.command,
            args: [...server.args],
            env: { ...server.env },
            // Tess connector tools should be direct voice-turn tools, not hidden behind tool search.
            alwaysLoad: true,
          }
        : {
            type: "http" as const,
            url: server.url,
            headers: { ...server.headers },
            alwaysLoad: true,
          },
    ]),
  );

// Claude normalizes MCP server names in fully-qualified tool names this way.
const normalizeClaudeMcpServerName = (name: string) => name.replace(/[^a-zA-Z0-9_-]/g, "_");

const claudeConnectorName = (
  toolName: string,
  servers: ReadonlyArray<ProviderTessMcpServer>,
  reportedName: string | undefined,
) => {
  if (reportedName !== undefined) return reportedName;
  const matches = servers.filter((server) =>
    toolName.startsWith(`mcp__${normalizeClaudeMcpServerName(server.name)}__`),
  );
  return matches.length === 1 ? matches[0]?.name : undefined;
};

/** Connector tool scopes are execution policy too, not just configuration metadata. */
const claudeCanUseConnectorTool = (
  servers: ReadonlyArray<ProviderTessMcpServer>,
): NonNullable<ClaudeQueryOptions["canUseTool"]> => {
  const byName = new Map(servers.map((server) => [server.name, new Set(server.enabledTools)]));
  return async (toolName, _input, options) => {
    const serverName = claudeConnectorName(toolName, servers, options.mcpServer?.name);
    const server = serverName === undefined ? undefined : byName.get(serverName);
    if (serverName === undefined || server === undefined) {
      return {
        behavior: "deny" as const,
        message: "Tess only allows tools from its configured MCP connectors.",
      };
    }
    if (server.size === 0) return { behavior: "allow" as const };
    const prefix = `mcp__${normalizeClaudeMcpServerName(serverName)}__`;
    const exposedName = toolName.startsWith(prefix) ? toolName.slice(prefix.length) : toolName;
    if (server.has(exposedName) || server.has(toolName)) return { behavior: "allow" as const };
    return {
      behavior: "deny" as const,
      message: `Tess connector "${serverName}" is not scoped to use "${exposedName}".`,
    };
  };
};

/** Claude's streaming-input SDK process, narrowed to Tess's voice-only surface. */
export const makeClaudeTessCapability = Effect.fn("makeClaudeTessCapability")(function* (
  input: ClaudeTessCapabilityInput,
) {
  const executablePath = yield* resolveClaudeSdkExecutablePath(
    input.settings.binaryPath || "claude",
    input.environment,
  );
  const makeQuery = input.queryFactory ?? queryFactory;

  const openSession = Effect.fn("ClaudeTess.openSession")(function* (
    request: Parameters<ProviderTessCapability["openSession"]>[0],
  ) {
    const promptQueue = new AsyncUserMessageQueue();
    const lean = input.configuration !== "default";
    const connectorServers = request.mcpServers ?? [];
    const options: ClaudeQueryOptions = {
      model: request.model,
      cwd: input.cwd,
      env: input.environment,
      pathToClaudeCodeExecutable: executablePath,
      ...(lean
        ? {
            tools: [],
            skills: [],
            mcpServers: claudeMcpServers(connectorServers),
            strictMcpConfig: true,
            permissionMode: "default" as const,
            canUseTool: claudeCanUseConnectorTool(connectorServers),
            // Tess owns the whole persona. The Claude Code preset would reintroduce coding-agent instructions.
            systemPrompt: { type: "custom" as const, prompt: request.systemPrompt, snapshot: true },
            // The merged instance env already carries endpoint settings; project hooks and skills stay out.
            settingSources: [],
          }
        : {}),
      includePartialMessages: true,
      promptSuggestions: false,
      title: `Tess ${request.sessionId}`,
    };
    const claudeQuery = makeQuery({ prompt: promptQueue, options });
    const turnLock = yield* Semaphore.make(1);
    let activeTurn: ActiveClaudeTessTurn | undefined;
    let sessionFailure: ClaudeTessError | undefined;
    let closed = false;

    const failActiveTurn = Effect.fn("ClaudeTess.failActiveTurn")(function* (
      error: ClaudeTessError,
    ) {
      const turn = activeTurn;
      activeTurn = undefined;
      if (turn !== undefined && !turn.completed) {
        turn.completed = true;
        yield* Queue.fail(turn.queue, error);
      }
    });

    const emitProtocolText = Effect.fn("ClaudeTess.emitProtocolText")(function* (
      turn: ActiveClaudeTessTurn,
      text: string,
    ) {
      const [nextState, chunks] = feedTessTextToolProtocol(turn.parserState, text);
      turn.parserState = nextState;
      yield* Effect.forEach(chunks, (chunk) => Queue.offer(turn.queue, chunk), {
        discard: true,
      });
    });

    const finishTurn = Effect.fn("ClaudeTess.finishTurn")(function* (
      turn: ActiveClaudeTessTurn,
      finishReason: string | null,
    ) {
      for (const chunk of flushTessTextToolProtocol(turn.parserState)) {
        yield* Queue.offer(turn.queue, chunk);
      }
      yield* Queue.offer(turn.queue, { type: "finish", finishReason });
      turn.completed = true;
      if (activeTurn === turn) activeTurn = undefined;
      yield* Queue.end(turn.queue);
    });

    const failTurn = Effect.fn("ClaudeTess.failTurn")(function* (
      turn: ActiveClaudeTessTurn,
      detail: string,
      cause?: unknown,
    ) {
      const error = new ClaudeTessError({
        operation: "read_turn",
        detail,
        ...(cause === undefined ? {} : { cause }),
      });
      turn.completed = true;
      if (activeTurn === turn) activeTurn = undefined;
      yield* Queue.fail(turn.queue, error);
    });

    const routeMessage = Effect.fn("ClaudeTess.routeMessage")(function* (message: SDKMessage) {
      const turn = activeTurn;
      if (turn === undefined || turn.completed) return;

      if (message.type === "stream_event") {
        const event = message.event;
        if (event.type !== "content_block_delta") return;
        if (event.delta.type === "text_delta") {
          turn.sawStreamText = true;
          yield* emitProtocolText(turn, event.delta.text);
        } else if (event.delta.type === "thinking_delta") {
          yield* Queue.offer(turn.queue, { type: "reasoning_delta", text: event.delta.thinking });
        }
        return;
      }

      if (message.type === "assistant" && !turn.sawStreamText) {
        for (const block of message.message.content) {
          if (block.type === "text") {
            yield* emitProtocolText(turn, block.text);
          } else if (block.type === "thinking") {
            yield* Queue.offer(turn.queue, { type: "reasoning_delta", text: block.thinking });
          }
        }
        return;
      }

      if (message.type !== "result") return;
      if (message.subtype === "success" && !message.is_error) {
        yield* finishTurn(turn, message.stop_reason ?? "stop");
      } else if (message.subtype === "success") {
        yield* failTurn(
          turn,
          `Claude reported an API error during the Tess turn: ${message.result || "unknown error"}`,
        );
      } else {
        yield* failTurn(
          turn,
          `Claude could not finish the Tess turn: ${message.errors.join("; ") || message.subtype}.`,
        );
      }
    });

    const readMessages = Effect.gen(function* () {
      const iterator = claudeQuery[Symbol.asyncIterator]();
      for (;;) {
        const next = yield* Effect.tryPromise({
          try: () => iterator.next(),
          catch: (cause) =>
            new ClaudeTessError({
              operation: "read_turn",
              detail: `Claude's Tess session failed while reading a turn: ${errorDetail(cause)}`,
              cause,
            }),
        });
        if (next.done) {
          const error = new ClaudeTessError({
            operation: "read_turn",
            detail: "Claude's Tess session ended before the turn finished.",
          });
          sessionFailure = error;
          yield* failActiveTurn(error);
          return;
        }
        yield* routeMessage(next.value);
      }
    }).pipe(
      Effect.catch((error) =>
        Effect.gen(function* () {
          sessionFailure = error;
          yield* failActiveTurn(error);
        }),
      ),
    );

    const startup = Effect.tryPromise({
      try: () => claudeQuery.initializationResult(),
      catch: (cause) =>
        new ClaudeTessError({
          operation: "open_session",
          detail: `Claude could not start its Tess session: ${errorDetail(cause)}`,
          cause,
        }),
    }).pipe(
      Effect.timeoutOrElse({
        duration: CLAUDE_TESS_STARTUP_TIMEOUT,
        orElse: () =>
          Effect.fail(
            new ClaudeTessError({
              operation: "open_session",
              detail: "Claude did not start its Tess session within 30 seconds.",
            }),
          ),
      }),
      Effect.onError(() => Effect.sync(() => claudeQuery.close())),
    );
    yield* startup;

    const reader = yield* Effect.forkDetach(readMessages);

    const closeEffect = Effect.fn("ClaudeTess.close")(function* () {
      if (closed) return;
      closed = true;
      promptQueue.close();
      const error = new ClaudeTessError({
        operation: "session_closed",
        detail: "Claude's Tess session was closed.",
      });
      yield* failActiveTurn(error);
      yield* Effect.sync(() => claudeQuery.close());
      yield* Fiber.interrupt(reader);
    });
    const close: ProviderTessSession["close"] = closeEffect();

    const stream: ProviderTessSession["stream"] = ({ text }) =>
      Stream.callback<ProviderTessModelStreamChunk, ClaudeTessError>((queue) =>
        Effect.gen(function* () {
          if (closed) {
            return yield* new ClaudeTessError({
              operation: "session_closed",
              detail: "Claude's Tess session is closed.",
            });
          }
          if (sessionFailure !== undefined) return yield* sessionFailure;
          yield* turnLock.takeScoped(1);
          const turn: ActiveClaudeTessTurn = {
            queue,
            parserState: initialTessTextToolProtocolState,
            sawStreamText: false,
            completed: false,
          };
          activeTurn = turn;
          yield* Effect.addFinalizer(() =>
            Effect.gen(function* () {
              if (activeTurn === turn) activeTurn = undefined;
              if (!turn.completed) {
                turn.completed = true;
                yield* Effect.tryPromise({
                  try: () => claudeQuery.interrupt(),
                  catch: () => undefined,
                }).pipe(Effect.ignore);
              }
            }),
          );
          promptQueue.push(makeTessUserMessage(text));
        }),
      );

    return { stream, close } satisfies ProviderTessSession;
  });

  return { openSession } satisfies ProviderTessCapability;
});
