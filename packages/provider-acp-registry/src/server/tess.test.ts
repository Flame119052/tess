import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";

import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import type { ProviderTessMcpServer } from "@t3tools/provider-core/server/tess";

import { AcpRegistrySettings } from "../settings.ts";
import {
  makeAcpRegistryTessCapability,
  type AcpTessRuntime,
  type AcpTessRuntimeFactory,
} from "./tess.ts";

const decodeSettings = Schema.decodeSync(AcpRegistrySettings);

const contentDelta = (text: string): AcpSessionRuntime.AcpSessionRuntimeEvent => ({
  _tag: "ContentDelta",
  text,
  rawPayload: {},
});

const thoughtDelta = (text: string): AcpSessionRuntime.AcpSessionRuntimeEvent => ({
  _tag: "ThoughtDelta",
  text,
  rawPayload: {},
});

interface TurnScript {
  readonly events: ReadonlyArray<AcpSessionRuntime.AcpSessionRuntimeEvent>;
  readonly response?: EffectAcpSchema.PromptResponse;
  readonly failure?: EffectAcpErrors.AcpError;
  readonly waitForCancel?: boolean;
}

interface FakeAcpRuntime {
  readonly runtime: AcpTessRuntime;
  readonly prompts: Array<string>;
  readonly setConfigValues: Array<{ readonly configId: string; readonly value: string | boolean }>;
  readonly permissionDenied: Effect.Effect<boolean>;
  readonly cancelCount: () => number;
  readonly closeSessionCount: () => number;
}

const makeStartResult = (
  configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption> = [],
  initializeResult: EffectAcpSchema.InitializeResponse = { protocolVersion: 1 },
): AcpSessionRuntime.AcpSessionRuntimeStartResult => ({
  sessionId: "native-acp-session",
  initializeResult,
  sessionSetupResult: {
    sessionId: "native-acp-session",
    configOptions,
    models: {
      currentModelId: "default-model",
      availableModels: [
        { modelId: "default-model", name: "Default" },
        { modelId: "fast-model", name: "Fast" },
      ],
    },
  },
  modelConfigId: undefined,
});

const makeFakeRuntime = Effect.fn("AcpTess.test.makeFakeRuntime")(function* (
  scripts: ReadonlyArray<TurnScript>,
  options: {
    readonly configOptions?: ReadonlyArray<EffectAcpSchema.SessionConfigOption>;
    readonly initializeResult?: EffectAcpSchema.InitializeResponse;
    readonly startFailure?: EffectAcpErrors.AcpError;
  } = {},
) {
  const events = yield* Queue.unbounded<AcpSessionRuntime.AcpSessionRuntimeEvent>();
  const cancelSignals = yield* Effect.forEach(scripts, () => Deferred.make<void>());
  const permissionHandlerRef = yield* Deferred.make<void>();
  const prompts: Array<string> = [];
  const setConfigValues: Array<{ readonly configId: string; readonly value: string | boolean }> =
    [];
  let cancelCount = 0;
  let closeSessionCount = 0;
  let promptIndex = 0;
  let permissionDenied = false;

  const runtime: AcpTessRuntime = {
    start: () =>
      options.startFailure === undefined
        ? Effect.succeed(
            makeStartResult(
              options.configOptions ?? [],
              options.initializeResult ?? { protocolVersion: 1 },
            ),
          )
        : Effect.fail(options.startFailure),
    getEvents: () => Stream.fromQueue(events),
    drainEvents: Effect.gen(function* () {
      const acknowledge = yield* Deferred.make<void>();
      yield* Queue.offer(events, { _tag: "EventStreamBarrier", acknowledge });
      yield* Deferred.await(acknowledge);
    }),
    prompt: (payload) =>
      Effect.gen(function* () {
        const index = Math.min(promptIndex, scripts.length - 1);
        const script = scripts[index];
        const cancelSignal = cancelSignals[index];
        promptIndex += 1;
        prompts.push(
          payload.prompt.flatMap((block) => (block.type === "text" ? [block.text] : [])).join(""),
        );
        if (script !== undefined) {
          yield* Effect.forEach(script.events, (event) => Queue.offer(events, event), {
            discard: true,
          });
          if (script.waitForCancel === true && cancelSignal !== undefined) {
            yield* Deferred.await(cancelSignal);
          }
          if (script.failure !== undefined) return yield* script.failure;
          return script.response ?? { stopReason: "end_turn" };
        }
        return { stopReason: "end_turn" };
      }),
    cancel: Effect.gen(function* () {
      cancelCount += 1;
      yield* Effect.forEach(cancelSignals, (signal) => Deferred.succeed(signal, undefined), {
        discard: true,
      });
    }),
    closeSession: () =>
      Effect.sync(() => {
        closeSessionCount += 1;
        return {};
      }),
    getConfigOptions: Effect.succeed(options.configOptions ?? []),
    setConfigOption: (configId, value) =>
      Effect.sync(() => {
        setConfigValues.push({ configId, value });
        return { configOptions: options.configOptions ?? [] };
      }),
    setSessionModel: () => Effect.succeed({}),
    handleRequestPermission: (handler) =>
      Effect.gen(function* () {
        yield* handler(
          {
            sessionId: "native-acp-session",
            toolCall: { toolCallId: "tool", title: "Tool" },
            options: [],
          } as EffectAcpSchema.RequestPermissionRequest,
          { requestId: "permission-test", method: "session/request_permission" },
        ).pipe(
          Effect.map((response) => {
            permissionDenied = response.outcome.outcome === "cancelled";
          }),
          Effect.ignore,
        );
        yield* Deferred.succeed(permissionHandlerRef, undefined);
      }),
  };

  return {
    runtime,
    prompts,
    setConfigValues,
    permissionDenied: Deferred.await(permissionHandlerRef).pipe(Effect.map(() => permissionDenied)),
    cancelCount: () => cancelCount,
    closeSessionCount: () => closeSessionCount,
  } satisfies FakeAcpRuntime;
});

const openTestSession = Effect.fn("AcpTess.test.openSession")(function* (
  scripts: ReadonlyArray<TurnScript>,
  options: {
    readonly configOptions?: ReadonlyArray<EffectAcpSchema.SessionConfigOption>;
    readonly initializeResult?: EffectAcpSchema.InitializeResponse;
    readonly startFailure?: EffectAcpErrors.AcpError;
    readonly model?: string;
    readonly mcpServers?: ReadonlyArray<ProviderTessMcpServer>;
    readonly resolveMcpCommand?: (command: string) => string | undefined;
  } = {},
) {
  const fake = yield* makeFakeRuntime(scripts, options);
  const runtimeFactoryInputs: Array<Parameters<AcpTessRuntimeFactory>[0]> = [];
  let closeCount = 0;
  const runtimeFactory: AcpTessRuntimeFactory = (input) => {
    runtimeFactoryInputs.push(input);
    return Effect.succeed({
      runtime: fake.runtime,
      close: Effect.sync(() => {
        closeCount += 1;
      }),
    });
  };
  const capability = makeAcpRegistryTessCapability({
    settings: decodeSettings({ agentId: "test-agent" }),
    cwd: "/tmp/tess-acp-test",
    resolveMcpCommand:
      options.resolveMcpCommand ?? ((command) => `/resolved/${command.replaceAll("/", "_")}`),
    runtimeFactory,
  });
  const session = yield* capability.openSession({
    sessionId: "default",
    providerInstanceId: "acpRegistry_test",
    model: options.model ?? "fast-model",
    systemPrompt: "You are Tess.",
    tools: [{ name: "get_current_time", description: "Reads the clock." }],
    ...(options.mcpServers === undefined ? {} : { mcpServers: options.mcpServers }),
  });
  return { session, fake, runtimeFactoryInputs, closeCount: () => closeCount };
});

describe("AcpRegistryTess", () => {
  it.effect("streams text, reasoning, and Tess tool markup across warm turns", () =>
    Effect.gen(function* () {
      const { session, fake } = yield* openTestSession([
        {
          events: [
            contentDelta("One moment. "),
            thoughtDelta("checking the clock"),
            contentDelta(
              '<tess_tool_call>{"name":"get_current_time","arguments":{"zone":"local"}}</tess_tool_call>',
            ),
          ],
        },
        { events: [contentDelta("It is three o'clock.")] },
      ]);

      const first = yield* session.stream({ text: "What time is it?" }).pipe(Stream.runCollect);
      const second = yield* session.stream({ text: "Thanks." }).pipe(Stream.runCollect);
      yield* session.close;

      expect([...first]).toEqual([
        { type: "text_delta", text: "One moment. " },
        { type: "reasoning_delta", text: "checking the clock" },
        { type: "tool_call_delta", index: 0, id: "tess_tool_1", name: "get_current_time" },
        { type: "tool_call_delta", index: 0, argumentsDelta: '{"zone":"local"}' },
        { type: "finish", finishReason: "end_turn" },
      ]);
      expect([...second]).toEqual([
        { type: "text_delta", text: "It is three o'clock." },
        { type: "finish", finishReason: "end_turn" },
      ]);
      expect(fake.prompts).toEqual(["What time is it?", "Thanks."]);
      expect(yield* fake.permissionDenied).toBe(true);
    }),
  );

  it.effect(
    "passes Tess connectors to the ACP runtime without putting credentials in the prompt",
    () =>
      Effect.gen(function* () {
        const { session, runtimeFactoryInputs } = yield* openTestSession([], {
          initializeResult: {
            protocolVersion: 2,
            agentCapabilities: { mcpCapabilities: { stdio: true, http: true } },
          },
          mcpServers: [
            {
              name: "files",
              transport: "stdio",
              command: "npx",
              args: ["-y", "@modelcontextprotocol/server-filesystem", "/notes"],
              env: { MCP_ENV: "env-secret" },
              enabledTools: [],
            },
            {
              name: "github",
              transport: "http",
              url: "https://api.githubcopilot.com/mcp/",
              headers: { Authorization: "Bearer github-secret" },
              enabledTools: [],
            },
          ],
        });
        yield* session.close;

        expect(runtimeFactoryInputs).toHaveLength(1);
        expect(runtimeFactoryInputs[0]?.mcpServers).toEqual([
          {
            name: "files",
            command: "/resolved/npx",
            args: ["-y", "@modelcontextprotocol/server-filesystem", "/notes"],
            env: [{ name: "MCP_ENV", value: "env-secret" }],
          },
          {
            type: "http",
            name: "github",
            url: "https://api.githubcopilot.com/mcp/",
            headers: [{ name: "Authorization", value: "Bearer github-secret" }],
          },
        ]);
      }),
  );

  it.effect("fails clearly when an ACP stdio connector command cannot be made absolute", () =>
    Effect.gen(function* () {
      const error = yield* openTestSession([], {
        resolveMcpCommand: () => undefined,
        mcpServers: [
          {
            name: "files",
            transport: "stdio",
            command: "npx",
            args: ["-y", "@modelcontextprotocol/server-filesystem", "/notes"],
            env: {},
            enabledTools: [],
          },
        ],
      }).pipe(Effect.flip);

      expect(error).toMatchObject({ _tag: "AcpTessError", operation: "unsupported" });
      expect(error.message).toContain("absolute executables");
    }),
  );

  it.effect("rejects an ACP v2 stdio connector when the agent omits that capability", () =>
    Effect.gen(function* () {
      const error = yield* openTestSession([], {
        initializeResult: {
          protocolVersion: 2,
          agentCapabilities: { mcpCapabilities: { http: true } },
        },
        mcpServers: [
          {
            name: "files",
            transport: "stdio",
            command: "npx",
            args: [],
            env: {},
            enabledTools: [],
          },
        ],
      }).pipe(Effect.flip);

      expect(error).toMatchObject({ _tag: "AcpTessError", operation: "unsupported" });
      expect(error.message).toContain("did not advertise stdio MCP support");
    }),
  );

  it.effect("rejects an HTTP connector when the ACP agent does not advertise HTTP MCP", () =>
    Effect.gen(function* () {
      const error = yield* openTestSession([], {
        initializeResult: {
          protocolVersion: 2,
          agentCapabilities: { mcpCapabilities: { stdio: true } },
        },
        mcpServers: [
          {
            name: "github",
            transport: "http",
            url: "https://api.githubcopilot.com/mcp/",
            headers: {},
            enabledTools: [],
          },
        ],
      }).pipe(Effect.flip);

      expect(error).toMatchObject({ _tag: "AcpTessError", operation: "unsupported" });
      expect(error.message).toContain("did not advertise HTTP MCP support");
    }),
  );

  it.effect("refuses ACP connector scopes the protocol cannot enforce", () =>
    Effect.gen(function* () {
      const error = yield* openTestSession([], {
        mcpServers: [
          {
            name: "github",
            transport: "http",
            url: "https://api.githubcopilot.com/mcp/",
            headers: {},
            enabledTools: ["get_issue"],
          },
        ],
      }).pipe(Effect.flip);

      expect(error).toMatchObject({ _tag: "AcpTessError", operation: "unsupported" });
      expect(error.message).toContain("tool allowlists");
    }),
  );

  it.effect("interrupts the live ACP prompt when the consumer barges in", () =>
    Effect.gen(function* () {
      const { session, fake } = yield* openTestSession([
        { events: [contentDelta("Still speaking")], waitForCancel: true },
      ]);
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

      expect(fake.cancelCount()).toBe(1);
    }),
  );

  it.effect("surfaces a typed unsupported error when the agent has no prompt method", () =>
    Effect.gen(function* () {
      const unsupported = new EffectAcpErrors.AcpRequestError({
        code: -32601,
        errorMessage: "session/prompt is not implemented",
      });
      const { session } = yield* openTestSession([{ events: [], failure: unsupported }]);
      const error = yield* session.stream({ text: "Hello." }).pipe(Stream.runDrain, Effect.flip);
      yield* session.close;

      expect(error).toMatchObject({
        _tag: "AcpTessError",
        operation: "unsupported",
      });
      expect(error.message).toContain("does not support plain prompt turns");
    }),
  );

  it.effect("selects the requested model through the session config option", () =>
    Effect.gen(function* () {
      const modelOption: EffectAcpSchema.SessionConfigOption = {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "default-model",
        options: [
          { value: "default-model", name: "Default" },
          { value: "fast-model", name: "Fast" },
        ],
      };
      const { session, fake } = yield* openTestSession([{ events: [] }], {
        configOptions: [modelOption],
      });
      yield* session.stream({ text: "Hello." }).pipe(Stream.runDrain);
      yield* session.close;

      expect(fake.setConfigValues).toEqual([{ configId: "model", value: "fast-model" }]);
    }),
  );

  it.effect("closes the runtime when startup fails before a session can be returned", () =>
    Effect.gen(function* () {
      const startFailure = new EffectAcpErrors.AcpTransportError({
        detail: "agent exited during startup",
        cause: undefined,
      });
      const fake = yield* makeFakeRuntime([], { startFailure });
      let closeCount = 0;
      const capability = makeAcpRegistryTessCapability({
        settings: decodeSettings({ agentId: "test-agent" }),
        cwd: "/tmp/tess-acp-test",
        resolveMcpCommand: (command) => command,
        runtimeFactory: () =>
          Effect.succeed({
            runtime: fake.runtime,
            close: Effect.sync(() => {
              closeCount += 1;
            }),
          }),
      });
      const error = yield* capability
        .openSession({
          sessionId: "default",
          providerInstanceId: "acpRegistry_test",
          model: "fast-model",
          systemPrompt: "You are Tess.",
          tools: [],
        })
        .pipe(Effect.flip);

      expect(error).toMatchObject({ _tag: "AcpTessError", operation: "open_session" });
      expect(closeCount).toBe(1);
    }),
  );
});
