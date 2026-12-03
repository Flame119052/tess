import type {
  Options as ClaudeQueryOptions,
  SDKMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { ClaudeSettings } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import {
  makeClaudeTessCapability,
  type ClaudeTessQuery,
  type ClaudeTessQueryFactory,
} from "./ClaudeTess.ts";

const SESSION_ID = "00000000-0000-4000-8000-000000000001";
const decodeSettings = Schema.decodeSync(ClaudeSettings);

function sdkFrame(frame: unknown): SDKMessage {
  if (
    typeof frame !== "object" ||
    frame === null ||
    typeof Reflect.get(frame, "type") !== "string"
  ) {
    throw new Error("Frame is not a Claude Agent SDK message.");
  }
  return frame as SDKMessage;
}

const textDelta = (text: string): SDKMessage =>
  sdkFrame({
    type: "stream_event",
    event: {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text },
    },
    parent_tool_use_id: null,
    uuid: "00000000-0000-4000-8000-000000000002",
    session_id: SESSION_ID,
  });

const resultSuccess = (result = "done"): SDKMessage =>
  sdkFrame({
    type: "result",
    subtype: "success",
    duration_ms: 1,
    duration_api_ms: 1,
    is_error: false,
    num_turns: 1,
    result,
    stop_reason: "end_turn",
    total_cost_usd: 0,
    usage: {
      input_tokens: 1,
      output_tokens: 1,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    },
    modelUsage: {},
    permission_denials: [],
    uuid: "00000000-0000-4000-8000-000000000003",
    session_id: SESSION_ID,
  });

const resultError = (errors: ReadonlyArray<string>): SDKMessage =>
  sdkFrame({
    type: "result",
    subtype: "error_during_execution",
    duration_ms: 1,
    duration_api_ms: 1,
    is_error: true,
    num_turns: 1,
    stop_reason: null,
    total_cost_usd: 0,
    usage: {
      input_tokens: 1,
      output_tokens: 1,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    },
    modelUsage: {},
    permission_denials: [],
    errors,
    uuid: "00000000-0000-4000-8000-000000000004",
    session_id: SESSION_ID,
  });

const promptText = (message: SDKUserMessage): string => {
  const content = message.message.content;
  if (typeof content === "string") return content;
  return content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("");
};

class FakeClaudeTessQuery implements ClaudeTessQuery {
  readonly sent: SDKUserMessage[] = [];
  interruptCount = 0;
  closeCount = 0;
  private readonly promptIterator: AsyncIterator<SDKUserMessage, void>;
  private readonly scripts: Array<ReadonlyArray<SDKMessage>>;
  private readonly outbox: SDKMessage[] = [];
  private readonly waiters: Array<(result: IteratorResult<SDKMessage, void>) => void> = [];
  private turnActive = false;
  private closed = false;

  constructor(prompt: AsyncIterable<SDKUserMessage>, scripts: Array<ReadonlyArray<SDKMessage>>) {
    this.promptIterator = prompt[Symbol.asyncIterator]();
    this.scripts = [...scripts];
  }

  readonly initializationResult = async (): Promise<unknown> => ({});

  readonly interrupt = async (): Promise<unknown> => {
    this.interruptCount += 1;
    if (this.turnActive) this.deliver(resultError(["interrupted"]));
    return undefined;
  };

  readonly close = (): void => {
    this.closeCount += 1;
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) {
      waiter({ value: undefined, done: true });
    }
  };

  private takeOutbox(): IteratorResult<SDKMessage, void> | undefined {
    const message = this.outbox.shift();
    if (message === undefined) return undefined;
    if (message.type === "result") this.turnActive = false;
    return { value: message, done: false };
  }

  private deliver(message: SDKMessage): void {
    const waiter = this.waiters.shift();
    if (waiter !== undefined) {
      if (message.type === "result") this.turnActive = false;
      waiter({ value: message, done: false });
    } else {
      this.outbox.push(message);
    }
  }

  async next(): Promise<IteratorResult<SDKMessage, void>> {
    for (;;) {
      const ready = this.takeOutbox();
      if (ready !== undefined) return ready;
      if (this.closed) return { value: undefined, done: true };
      if (!this.turnActive) {
        const prompt = await this.promptIterator.next();
        if (prompt.done) {
          this.closed = true;
          return { value: undefined, done: true };
        }
        this.sent.push(prompt.value);
        this.turnActive = true;
        for (const frame of this.scripts.shift() ?? [resultSuccess()]) {
          this.outbox.push(frame);
        }
        continue;
      }
      return new Promise((resolve) => {
        this.waiters.push(resolve);
      });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKMessage, void> {
    return this;
  }
}

const makeCapability = (scripts: Array<ReadonlyArray<SDKMessage>>) => {
  const optionsSeen: ClaudeQueryOptions[] = [];
  const queries: FakeClaudeTessQuery[] = [];
  const queryFactory: ClaudeTessQueryFactory = ({ prompt, options }) => {
    optionsSeen.push(options);
    const fake = new FakeClaudeTessQuery(prompt, scripts);
    queries.push(fake);
    return fake;
  };
  return { optionsSeen, queries, queryFactory };
};

const testPathEnvironment = process.env.PATH;

const openTestSession = (
  scripts: Array<ReadonlyArray<SDKMessage>>,
  testOptions: { readonly configuration?: "lean" | "default" } = {},
) =>
  Effect.gen(function* () {
    const fake = makeCapability(scripts);
    const capability = yield* makeClaudeTessCapability({
      settings: decodeSettings({ binaryPath: "/usr/local/bin/claude" }),
      environment: { PATH: testPathEnvironment, CLAUDE_CONFIG_DIR: "/tmp/tess-test-claude" },
      cwd: "/tmp",
      queryFactory: fake.queryFactory,
      ...(testOptions.configuration === undefined
        ? {}
        : { configuration: testOptions.configuration }),
    });
    const session = yield* capability.openSession({
      sessionId: "default",
      providerInstanceId: "claude-main",
      model: "claude-haiku-4-5",
      systemPrompt: "You are Tess. Use only Tess tools.",
      tools: [{ name: "get_current_time", description: "Reads the clock." }],
      mcpServers: [
        {
          name: "files",
          transport: "stdio",
          command: "npx",
          args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp/notes"],
          env: { CONNECTOR_ENV: "stdio-secret" },
          enabledTools: ["read_file"],
        },
        {
          name: "github",
          transport: "http",
          url: "https://api.githubcopilot.com/mcp/",
          headers: { Authorization: "Bearer http-secret" },
          enabledTools: [],
        },
      ],
    });
    return { session, ...fake };
  });

describe("ClaudeTess", () => {
  it.effect("opens a voice-only Claude SDK session with coding tools stripped", () =>
    Effect.gen(function* () {
      const { session, optionsSeen } = yield* openTestSession([[resultSuccess()]]);
      yield* session.close;

      expect(optionsSeen).toHaveLength(1);
      const [options] = optionsSeen;
      expect(options?.model).toBe("claude-haiku-4-5");
      expect(options?.tools).toEqual([]);
      expect(options?.skills).toEqual([]);
      expect(options?.mcpServers).toEqual({
        files: {
          type: "stdio",
          command: "npx",
          args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp/notes"],
          env: { CONNECTOR_ENV: "stdio-secret" },
          alwaysLoad: true,
        },
        github: {
          type: "http",
          url: "https://api.githubcopilot.com/mcp/",
          headers: { Authorization: "Bearer http-secret" },
          alwaysLoad: true,
        },
      });
      expect(options?.strictMcpConfig).toBe(true);
      expect(options?.permissionMode).toBe("default");
      expect(options?.settingSources).toEqual([]);
      expect(options?.systemPrompt).toEqual({
        type: "custom",
        prompt: "You are Tess. Use only Tess tools.",
        snapshot: true,
      });
      expect(options?.pathToClaudeCodeExecutable).toBe("/usr/local/bin/claude");

      const canUseTool = options?.canUseTool;
      if (canUseTool === undefined) {
        return yield* Effect.die("Claude connector permissions were not wired.");
      }
      const permissionOptions = {
        signal: yield* Effect.abortSignal,
        toolUseID: "tool-use-1",
        requestId: "permission-request-1",
      };
      const decisionFor = (toolName: string, mcpServer?: { name: string; source: string }) =>
        Effect.promise(() =>
          canUseTool(
            toolName,
            {},
            {
              ...permissionOptions,
              ...(mcpServer === undefined ? {} : { mcpServer }),
            },
          ),
        );
      expect(yield* decisionFor("mcp__files__read_file")).toEqual({ behavior: "allow" });
      expect(yield* decisionFor("mcp__files__write_file")).toEqual({
        behavior: "deny",
        message: 'Tess connector "files" is not scoped to use "write_file".',
      });
      expect(
        yield* decisionFor("mcp__github__get_issue", { name: "github", source: "dynamic" }),
      ).toEqual({ behavior: "allow" });
      expect(yield* decisionFor("Bash")).toEqual({
        behavior: "deny",
        message: "Tess only allows tools from its configured MCP connectors.",
      });
    }),
  );

  it.effect("leaves stock Claude Code configuration in place for the default smoke profile", () =>
    Effect.gen(function* () {
      const { session, optionsSeen } = yield* openTestSession([[resultSuccess()]], {
        configuration: "default",
      });
      yield* session.close;

      const [options] = optionsSeen;
      expect(options).not.toHaveProperty("tools");
      expect(options).not.toHaveProperty("skills");
      expect(options).not.toHaveProperty("mcpServers");
      expect(options).not.toHaveProperty("strictMcpConfig");
      expect(options).not.toHaveProperty("permissionMode");
      expect(options).not.toHaveProperty("canUseTool");
      expect(options).not.toHaveProperty("settingSources");
      expect(options).not.toHaveProperty("systemPrompt");
    }),
  );

  it.effect("streams text and Tess tool markup across two turns on one warm session", () =>
    Effect.gen(function* () {
      const { session, optionsSeen, queries } = yield* openTestSession([
        [
          textDelta("One moment. "),
          textDelta(
            '<tess_tool_call>{"name":"get_current_time","arguments":{"zone":"local"}}</tess_tool_call>',
          ),
          resultSuccess(),
        ],
        [textDelta("It is three o'clock."), resultSuccess()],
      ]);

      const first = yield* session.stream({ text: "What time is it?" }).pipe(Stream.runCollect);
      const second = yield* session.stream({ text: "Thanks." }).pipe(Stream.runCollect);
      yield* session.close;

      expect([...first]).toEqual([
        { type: "text_delta", text: "One moment. " },
        { type: "tool_call_delta", index: 0, id: "tess_tool_1", name: "get_current_time" },
        { type: "tool_call_delta", index: 0, argumentsDelta: '{"zone":"local"}' },
        { type: "finish", finishReason: "end_turn" },
      ]);
      expect([...second]).toEqual([
        { type: "text_delta", text: "It is three o'clock." },
        { type: "finish", finishReason: "end_turn" },
      ]);
      expect(optionsSeen).toHaveLength(1);
      expect(queries[0]?.sent.map(promptText)).toEqual(["What time is it?", "Thanks."]);
      expect(queries[0]?.sent.every((message) => message.client_composed === true)).toBe(true);
    }),
  );

  it.effect("interrupts the live Claude turn when the consumer barges in", () =>
    Effect.gen(function* () {
      const { session, queries } = yield* openTestSession([[textDelta("Still speaking")]]);
      const firstChunk = yield* Deferred.make<void>();
      const fiber = yield* Effect.forkChild(
        session.stream({ text: "Tell me a long answer." }).pipe(
          Stream.tap(() => Deferred.succeed(firstChunk, undefined)),
          Stream.runDrain,
        ),
      );
      yield* Deferred.await(firstChunk);
      yield* Fiber.interrupt(fiber);
      yield* session.close;

      expect(queries[0]?.interruptCount).toBe(1);
    }),
  );

  it.effect("fails the stream with the provider error when Claude reports one", () =>
    Effect.gen(function* () {
      const { session } = yield* openTestSession([[resultError(["rate limited"])]]);
      const error = yield* session.stream({ text: "Hello." }).pipe(Stream.runDrain, Effect.flip);
      yield* session.close;

      expect(error).toMatchObject({
        _tag: "ClaudeTessError",
        operation: "read_turn",
      });
      expect(error.message).toContain("rate limited");
    }),
  );
});
