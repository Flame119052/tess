import { CodexSettings } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import {
  makeCodexTessCapability,
  type CodexTessClient,
  type CodexTessClientFactory,
} from "./CodexTess.ts";

const decodeSettings = Schema.decodeSync(CodexSettings);

type NotificationHandler = (payload: unknown) => Effect.Effect<void, Error>;

interface RecordedRequest {
  readonly method: string;
  readonly params: unknown;
}

class FakeCodexTessClient {
  readonly requests: RecordedRequest[] = [];
  readonly notifications: Array<{ readonly method: string; readonly params: unknown }> = [];
  closeCount = 0;
  private readonly handlers = new Map<string, NotificationHandler[]>();
  private readonly turnStartSignals: Array<Deferred.Deferred<void>> = [];
  private turnCount = 0;

  readonly client: CodexTessClient = {
    request: (method, params) => {
      this.requests.push({ method, params });
      if (method === "initialize") {
        return Effect.succeed({ userAgent: "codex/1.0.0" } as never);
      }
      if (method === "thread/start") {
        return Effect.succeed({ thread: { id: "codex-thread-1" } } as never);
      }
      if (method === "turn/start") {
        this.turnCount += 1;
        const turnId = `codex-turn-${this.turnCount}`;
        const signal = this.turnStartSignal(this.turnCount);
        return Deferred.succeed(signal, undefined).pipe(
          Effect.andThen(Effect.succeed({ turn: { id: turnId } } as never)),
        );
      }
      if (method === "turn/interrupt") {
        return Effect.succeed({} as never);
      }
      return Effect.succeed({} as never);
    },
    notify: (method, params) => {
      this.notifications.push({ method, params });
      return Effect.void;
    },
    handleServerNotification: (method, handler) =>
      Effect.sync(() => {
        const current = this.handlers.get(method) ?? [];
        current.push(handler as unknown as NotificationHandler);
        this.handlers.set(method, current);
      }),
    awaitTermination: Effect.never,
    close: Effect.sync(() => {
      this.closeCount += 1;
    }),
  };

  turnStartSignal(turn: number): Deferred.Deferred<void> {
    let signal = this.turnStartSignals[turn - 1];
    if (signal === undefined) {
      signal = Deferred.makeUnsafe<void>();
      this.turnStartSignals[turn - 1] = signal;
    }
    return signal;
  }

  emit(method: string, payload: unknown): Effect.Effect<void, Error> {
    return Effect.forEach(this.handlers.get(method) ?? [], (handler) => handler(payload), {
      discard: true,
    });
  }

  requestsFor(method: string): ReadonlyArray<RecordedRequest> {
    return this.requests.filter((request) => request.method === method);
  }
}

const makeFake = () => {
  const client = new FakeCodexTessClient();
  const clientFactory: CodexTessClientFactory = () => Effect.succeed(client.client);
  return { client, clientFactory };
};

const openTestSession = Effect.gen(function* () {
  const fake = makeFake();
  const capability = makeCodexTessCapability({
    settings: decodeSettings({ binaryPath: "/usr/local/bin/codex" }),
    environment: {},
    cwd: "/tmp",
    clientFactory: fake.clientFactory,
  });
  const session = yield* capability.openSession({
    sessionId: "default",
    providerInstanceId: "codex-main",
    model: "gpt-5.4-mini",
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

const textDelta = (turnId: string, itemId: string, delta: string) => ({
  threadId: "codex-thread-1",
  turnId,
  itemId,
  delta,
});

const turnCompleted = (
  turnId: string,
  status: "completed" | "interrupted" | "failed",
  error?: string,
) => ({
  threadId: "codex-thread-1",
  turn: {
    id: turnId,
    status,
    items: [],
    ...(error === undefined ? {} : { error: { message: error } }),
  },
});

describe("CodexTess", () => {
  it.effect("opens an initialized voice-only Codex app-server thread", () =>
    Effect.gen(function* () {
      const { session, client } = yield* openTestSession;
      yield* session.close;

      expect(client.requests.map(({ method }) => method)).toEqual(["initialize", "thread/start"]);
      expect(client.notifications).toEqual([{ method: "initialized", params: undefined }]);
      const initialize = client.requestsFor("initialize")[0];
      expect(initialize?.params).toMatchObject({
        clientInfo: { name: "T3 Code" },
        capabilities: { experimentalApi: true },
      });
      const threadStart = client.requestsFor("thread/start")[0];
      expect(threadStart?.params).toMatchObject({
        model: "gpt-5.4-mini",
        cwd: "/tmp",
        approvalPolicy: "never",
        sandbox: "read-only",
        baseInstructions: "You are Tess. Use only Tess tools.",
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
          mcp_servers: {
            files: {
              enabled: true,
              enabled_tools: ["read_file"],
              command: "npx",
              args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp/notes"],
              env: { CONNECTOR_ENV: "stdio-secret" },
            },
            github: {
              enabled: true,
              url: "https://api.githubcopilot.com/mcp/",
              http_headers: { Authorization: "Bearer http-secret" },
            },
          },
        },
      });
      expect(threadStart?.params).not.toHaveProperty("dynamicTools");
      expect(client.closeCount).toBe(1);
    }),
  );

  it.effect("streams text, reasoning, and Tess tool markup across two warm turns", () =>
    Effect.gen(function* () {
      const { session, client } = yield* openTestSession;

      const firstStarted = client.turnStartSignal(1);
      const firstFiber = yield* Effect.forkChild(
        session.stream({ text: "What time is it?" }).pipe(Stream.runCollect),
      );
      yield* Deferred.await(firstStarted);
      yield* client.emit("item/reasoning/textDelta", {
        threadId: "codex-thread-1",
        turnId: "codex-turn-1",
        itemId: "reasoning-1",
        contentIndex: 0,
        delta: "checking",
      });
      yield* client.emit(
        "item/agentMessage/delta",
        textDelta("codex-turn-1", "message-1", "One moment. <tess_tool"),
      );
      yield* client.emit(
        "item/agentMessage/delta",
        textDelta(
          "codex-turn-1",
          "message-1",
          '_call>{"name":"get_current_time","arguments":{"zone":"local"}}</tess_tool_call>',
        ),
      );
      yield* client.emit("turn/completed", turnCompleted("codex-turn-1", "completed"));
      const first = yield* Fiber.join(firstFiber);

      const secondStarted = client.turnStartSignal(2);
      const secondFiber = yield* Effect.forkChild(
        session.stream({ text: "Thanks." }).pipe(Stream.runCollect),
      );
      yield* Deferred.await(secondStarted);
      yield* client.emit(
        "item/agentMessage/delta",
        textDelta("codex-turn-2", "message-2", "It is three o'clock."),
      );
      yield* client.emit("turn/completed", turnCompleted("codex-turn-2", "completed"));
      const second = yield* Fiber.join(secondFiber);
      yield* session.close;

      expect([...first]).toEqual([
        { type: "reasoning_delta", text: "checking" },
        { type: "text_delta", text: "One moment. " },
        { type: "tool_call_delta", index: 0, id: "tess_tool_1", name: "get_current_time" },
        { type: "tool_call_delta", index: 0, argumentsDelta: '{"zone":"local"}' },
        { type: "finish", finishReason: "stop" },
      ]);
      expect([...second]).toEqual([
        { type: "text_delta", text: "It is three o'clock." },
        { type: "finish", finishReason: "stop" },
      ]);
      const turnStarts = client.requestsFor("turn/start");
      expect(turnStarts).toHaveLength(2);
      expect(turnStarts.map(({ params }) => params)).toMatchObject([
        { threadId: "codex-thread-1", input: [{ type: "text", text: "What time is it?" }] },
        { threadId: "codex-thread-1", input: [{ type: "text", text: "Thanks." }] },
      ]);
    }),
  );

  it.effect("interrupts the live Codex turn when the consumer barges in", () =>
    Effect.gen(function* () {
      const { session, client } = yield* openTestSession;
      const firstStarted = client.turnStartSignal(1);
      const firstChunk = yield* Deferred.make<void>();
      const fiber = yield* Effect.forkChild(
        session.stream({ text: "Tell me a long answer." }).pipe(
          Stream.tap(() => Deferred.succeed(firstChunk, undefined)),
          Stream.runDrain,
        ),
      );
      yield* Deferred.await(firstStarted);
      yield* client.emit(
        "item/agentMessage/delta",
        textDelta("codex-turn-1", "message-1", "Still speaking"),
      );
      yield* Deferred.await(firstChunk);
      yield* Fiber.interrupt(fiber);
      yield* session.close;

      expect(client.requestsFor("turn/interrupt").map(({ params }) => params)).toEqual([
        { threadId: "codex-thread-1", turnId: "codex-turn-1" },
      ]);
    }),
  );

  it.effect("fails the stream with the provider error when Codex reports one", () =>
    Effect.gen(function* () {
      const { session, client } = yield* openTestSession;
      const firstStarted = client.turnStartSignal(1);
      const fiber = yield* Effect.forkChild(
        session.stream({ text: "Hello." }).pipe(Stream.runDrain),
      );
      yield* Deferred.await(firstStarted);
      yield* client.emit("turn/completed", turnCompleted("codex-turn-1", "failed", "rate limited"));
      const error = yield* Fiber.join(fiber).pipe(Effect.flip);
      yield* session.close;

      expect(error).toMatchObject({
        _tag: "CodexTessError",
        operation: "read_turn",
      });
      expect(error.message).toContain("rate limited");
    }),
  );
});
