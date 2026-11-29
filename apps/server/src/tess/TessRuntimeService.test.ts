import { describe, expect, it } from "@effect/vitest";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import {
  type OrchestrationV2ThreadShellSnapshot,
  ProjectId,
  ThreadId,
  type TessRuntimeStreamEvent,
  type TessTraceMessage,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import type { ActiveThreadListEntry } from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TessModelClient from "./TessModelClient.ts";
import * as TessRuntimeService from "./TessRuntimeService.ts";
import * as TessToolRegistry from "./TessToolRegistry.ts";
import * as TessTraceRecorder from "./TessTraceRecorder.ts";

type Chunk = TessModelClient.TessModelStreamChunk;
type Step = Stream.Stream<Chunk>;
type Requests = Ref.Ref<ReadonlyArray<TessModelClient.TessModelChatRequest>>;

const text = (value: string): Chunk => ({ type: "text_delta", text: value });
const finish: Chunk = { type: "finish", finishReason: "stop" };

const toolCall = (input: {
  readonly id: string;
  readonly name: string;
  readonly args: string;
}): Chunk => ({
  type: "tool_call_delta",
  index: 0,
  id: input.id,
  name: input.name,
  argumentsDelta: input.args,
});

const step = (...chunks: ReadonlyArray<Chunk>): Step => Stream.fromIterable(chunks);

/** A model whose every call plays the next scripted step, recording what it was sent. */
const layerModel = (steps: ReadonlyArray<Step>, requests: Requests) =>
  Layer.effect(
    TessModelClient.TessModelClient,
    Effect.gen(function* () {
      const remaining = yield* Ref.make(steps);
      return TessModelClient.TessModelClient.of({
        streamChat: (request) =>
          Stream.unwrap(
            Effect.gen(function* () {
              yield* Ref.update(requests, (seen) => [...seen, request]);
              const pending = yield* Ref.get(remaining);
              yield* Ref.set(remaining, pending.slice(1));
              return pending[0] ?? Stream.empty;
            }),
          ),
      });
    }),
  );

const destructiveTool: TessToolRegistry.TessToolDefinition = {
  name: "delete_thread",
  description: "Permanently deletes a thread.",
  parameters: {
    type: "object",
    properties: { threadId: { type: "string" } },
    required: ["threadId"],
    additionalProperties: false,
  },
  riskLevel: "destructive",
  describeConfirmation: (args) => `Delete thread ${String(args.threadId)} permanently?`,
  execute: (args) =>
    Effect.succeed({ output: JSON.stringify({ deleted: true, threadId: args.threadId }) }),
};

const threadEntries = [
  { id: ThreadId.make("thread-1"), projectId: ProjectId.make("project-1"), title: "Tess runtime" },
] as unknown as ReadonlyArray<ActiveThreadListEntry>;

const threadSnapshot = {
  schemaVersion: 1,
  snapshotSequence: 1,
  archivedThreads: [],
  threads: [
    {
      id: ThreadId.make("thread-1"),
      projectId: ProjectId.make("project-1"),
      title: "Tess runtime",
      status: "running",
      activeRunId: "run-1",
      branch: "feat/tess-agent-runtime",
      updatedAt: DateTime.makeUnsafe(0),
      lastError: null,
      archivedAt: null,
    },
  ],
} as unknown as OrchestrationV2ThreadShellSnapshot;

/** The real registry, over mocked thread and project services, for a tool that reads them. */
const layerThreadTools = TessToolRegistry.layer.pipe(
  Layer.provide(
    Layer.mock(ThreadManagementService.ThreadManagementService)({
      listProjectThreads: () => Effect.succeed(threadEntries),
      getShellSnapshot: () => Effect.succeed(threadSnapshot),
    }),
  ),
  Layer.provide(
    Layer.mock(ProjectService.ProjectService)({
      listShells: () =>
        Effect.succeed([
          { id: ProjectId.make("project-1"), title: "Tess" },
        ] as unknown as ReadonlyArray<never>),
    }),
  ),
);

interface RuntimeOptions {
  readonly steps: ReadonlyArray<Step>;
  readonly tracesPath: string;
  readonly tools?: ReadonlyArray<TessToolRegistry.TessToolDefinition>;
  readonly enabled?: boolean;
  readonly registryLayer?: Layer.Layer<TessToolRegistry.TessToolRegistry>;
}

const layerRuntime = (options: RuntimeOptions, requests: Requests) =>
  TessRuntimeService.layer.pipe(
    Layer.provide(layerModel(options.steps, requests)),
    Layer.provide(
      options.registryLayer ??
        TessToolRegistry.layerWithTools(
          options.tools ?? [TessToolRegistry.makeGetCurrentTimeTool()],
        ),
    ),
    Layer.provide(TessTraceRecorder.layerWithPath(options.tracesPath)),
    Layer.provide(
      ServerSettings.layerTest({
        tessRuntime: {
          enabled: options.enabled ?? true,
          baseUrl: "https://api.test/v1",
          model: "test-model",
        },
      }),
    ),
    Layer.provide(Layer.mock(SecretResolver.SecretResolver)({})),
  );

interface RuntimeFixture {
  readonly runtime: TessRuntimeService.TessRuntimeService["Service"];
  readonly tracesPath: string;
  readonly requests: Requests;
  readonly fs: FileSystem.FileSystem;
}

/** Runs `body` with a fast runtime built from `options` and a trace log in a temporary folder. */
const withRuntime = <A, E>(
  options: Omit<RuntimeOptions, "tracesPath">,
  body: (fixture: RuntimeFixture) => Effect.Effect<A, E>,
): Effect.Effect<A, E> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "tess-runtime-" });
    const tracesPath = `${directory}/traces.jsonl`;
    const requests = yield* Ref.make<ReadonlyArray<TessModelClient.TessModelChatRequest>>([]);
    const context = yield* Layer.build(layerRuntime({ ...options, tracesPath }, requests));
    const runtime = Context.get(context, TessRuntimeService.TessRuntimeService);
    return yield* body({ runtime, tracesPath, requests, fs }).pipe(Effect.provide(context));
  }).pipe(
    Effect.scoped,
    // The trace log and the temporary folder are the only host services a turn needs.
    Effect.provide(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer)),
  );

const sentencesOf = (events: ReadonlyArray<TessRuntimeStreamEvent>) =>
  events.flatMap((event) => (event.type === "sentence" ? [event.text] : []));

const doneOf = (events: ReadonlyArray<TessRuntimeStreamEvent>) => {
  const done = events.findLast((event) => event.type === "done");
  if (done?.type !== "done") throw new Error("the turn never reported done");
  return done;
};

const eventsOfType = <T extends TessRuntimeStreamEvent["type"]>(
  events: ReadonlyArray<TessRuntimeStreamEvent>,
  type: T,
) =>
  events.filter(
    (event): event is Extract<TessRuntimeStreamEvent, { readonly type: T }> => event.type === type,
  );

const collect = (events: TessRuntimeStreamEvent[]) => (event: TessRuntimeStreamEvent) =>
  Effect.sync(() => {
    events.push(event);
  });

describe("TessRuntimeService", () => {
  it.effect("answers a tool call and speaks the reply in sentences", () =>
    withRuntime(
      {
        steps: [
          step(
            text("Checking the clock. "),
            toolCall({ id: "call-1", name: "get_current_time", args: "{}" }),
            finish,
          ),
          step(text("It's quarter past three."), finish),
        ],
      },
      ({ runtime, requests }) =>
        Effect.gen(function* () {
          const events: TessRuntimeStreamEvent[] = [];
          yield* runtime
            .runTurn({ input: "What time is it?" })
            .pipe(Stream.runForEach(collect(events)));

          expect(sentencesOf(events)).toEqual(["Checking the clock.", "It's quarter past three."]);
          const [call] = eventsOfType(events, "tool_call");
          expect(call).toMatchObject({
            name: "get_current_time",
            argumentsJson: "{}",
            riskLevel: "read",
          });
          const [result] = eventsOfType(events, "tool_result");
          expect(result?.isError).toBe(false);
          expect(JSON.parse(result!.output)).toMatchObject({ timeZone: expect.any(String) });

          const done = doneOf(events);
          expect(done.text).toBe("Checking the clock.\nIt's quarter past three.");
          expect(done.outcome).toBe("completed");
          expect(done.model).toBe("test-model");
          expect(done.metrics.firstTokenMs).not.toBeNull();
          expect(done.metrics.firstSentenceMs).not.toBeNull();

          // The second model call carries the assistant's tool call and the tool's own answer.
          const sent = yield* Ref.get(requests);
          expect(sent).toHaveLength(2);
          const followUp: ReadonlyArray<TessTraceMessage> = sent[1]!.messages;
          const assistantTurn = followUp.find(
            (message) => message.role === "assistant" && message.tool_calls !== undefined,
          );
          const toolTurn = followUp.findLast((message) => message.role === "tool");
          expect(assistantTurn?.tool_calls?.[0]?.function.name).toBe("get_current_time");
          expect(toolTurn?.tool_call_id).toBe("call-1");
          const messageCount = yield* runtime.status.pipe(
            Effect.map((status) => status.messageCount),
          );
          expect(messageCount).toBe(4);
        }),
    ),
  );

  it.effect("lists live threads through the shared tool registry", () =>
    withRuntime(
      {
        registryLayer: layerThreadTools,
        steps: [
          step(toolCall({ id: "call-1", name: "list_active_threads", args: "{}" }), finish),
          step(text("One thread is running."), finish),
        ],
      },
      ({ runtime }) =>
        Effect.gen(function* () {
          const events: TessRuntimeStreamEvent[] = [];
          yield* runtime
            .runTurn({ input: "What's running?" })
            .pipe(Stream.runForEach(collect(events)));
          const [result] = eventsOfType(events, "tool_result");
          expect(JSON.parse(result!.output)).toMatchObject({
            total: 1,
            runningCount: 1,
            threads: [{ threadId: "thread-1", projectTitle: "Tess" }],
          });
          expect(sentencesOf(events)).toEqual(["One thread is running."]);
        }),
    ),
  );

  it.effect(
    "streams the first sentence long before the model finishes, then aborts on barge-in",
    () =>
      withRuntime(
        {
          // The chunker confirms a sentence on the text after it, so the model keeps talking.
          steps: [
            Stream.concat(
              Stream.fromIterable([text("It is 3:15 PM."), text(" Shall I check the threads?")]),
              Stream.never,
            ),
          ],
        },
        ({ runtime }) =>
          Effect.gen(function* () {
            const events: TessRuntimeStreamEvent[] = [];
            const firstSentence = yield* Deferred.make<void>();
            const consumer = yield* Effect.forkChild(
              runtime.runTurn({ input: "What time is it?" }).pipe(
                Stream.runForEach((event) =>
                  Effect.suspend(() => {
                    events.push(event);
                    return event.type === "sentence"
                      ? Deferred.succeed(firstSentence, undefined)
                      : Effect.void;
                  }),
                ),
              ),
            );

            // The sentence arrives while the model is still generating, not when the turn ends.
            yield* Deferred.await(firstSentence);
            expect(sentencesOf(events)).toEqual(["It is 3:15 PM."]);
            expect(eventsOfType(events, "done")).toHaveLength(0);

            const aborted = yield* runtime.abortTurn();
            expect(aborted.aborted).toBe(true);
            yield* Fiber.join(consumer);
            const done = doneOf(events);
            expect(done.outcome).toBe("aborted");
            // Interrupted mid-step, so nothing was completed; the sentences were already spoken.
            expect(done.text).toBe("");
            const activeTurnId = yield* runtime.status.pipe(
              Effect.map((status) => status.activeTurnId),
            );
            expect(activeTurnId).toBeNull();
          }),
      ),
  );

  it.effect("pauses a destructive action until the user approves it", () =>
    withRuntime(
      {
        tools: [TessToolRegistry.makeGetCurrentTimeTool(), destructiveTool],
        steps: [
          step(
            toolCall({ id: "call-1", name: "delete_thread", args: '{"threadId":"thread-1"}' }),
            finish,
          ),
          step(text("Deleted it."), finish),
        ],
      },
      ({ runtime }) =>
        Effect.gen(function* () {
          const events: TessRuntimeStreamEvent[] = [];
          yield* runtime.runTurn({ input: "Delete thread one" }).pipe(
            Stream.runForEach((event) =>
              Effect.gen(function* () {
                events.push(event);
                if (event.type !== "confirmation_required") return;
                expect(event.summary).toContain("thread-1");
                const pending = yield* runtime.status.pipe(
                  Effect.map((status) => status.pendingConfirmations),
                );
                expect(pending.map((entry) => entry.confirmationId)).toEqual([
                  event.confirmationId,
                ]);
                const confirmed = yield* runtime.confirmAction({
                  confirmationId: event.confirmationId,
                  approved: true,
                });
                expect(confirmed).toEqual({ resolved: true });
              }),
            ),
          );

          const [call] = eventsOfType(events, "tool_call");
          expect(call?.riskLevel).toBe("destructive");
          const [result] = eventsOfType(events, "tool_result");
          expect(result?.isError).toBe(false);
          expect(JSON.parse(result!.output)).toEqual({ deleted: true, threadId: "thread-1" });
          expect(doneOf(events).outcome).toBe("completed");
        }),
    ),
  );

  it.effect("denies a destructive action the user refuses, and nothing runs", () =>
    withRuntime(
      {
        tools: [TessToolRegistry.makeGetCurrentTimeTool(), destructiveTool],
        steps: [
          step(
            toolCall({ id: "call-1", name: "delete_thread", args: '{"threadId":"thread-1"}' }),
            finish,
          ),
          step(text("Okay, I left it alone."), finish),
        ],
      },
      ({ runtime }) =>
        Effect.gen(function* () {
          const events: TessRuntimeStreamEvent[] = [];
          yield* runtime.runTurn({ input: "Delete thread one" }).pipe(
            Stream.runForEach((event) =>
              Effect.gen(function* () {
                events.push(event);
                if (event.type !== "confirmation_required") return;
                yield* runtime.confirmAction({
                  confirmationId: event.confirmationId,
                  approved: false,
                });
              }),
            ),
          );

          const [result] = eventsOfType(events, "tool_result");
          expect(result?.isError).toBe(true);
          expect(JSON.parse(result!.output)).toMatchObject({ denied: true });
          expect(doneOf(events).outcome).toBe("denied");
          const remainingConfirmations = yield* runtime.status.pipe(
            Effect.map((status) => status.pendingConfirmations),
          );
          expect(remainingConfirmations).toEqual([]);
        }),
    ),
  );

  it.effect("writes one JSON object per turn to a JSONL trace log", () =>
    withRuntime(
      {
        steps: [
          step(toolCall({ id: "call-1", name: "get_current_time", args: "{}" }), finish),
          step(text("It's three."), finish),
        ],
      },
      ({ runtime, tracesPath, fs }) =>
        Effect.gen(function* () {
          yield* runtime.runTurn({ input: "Time?" }).pipe(Stream.runDrain);

          const lines = (yield* fs.readFileString(tracesPath)).split("\n").filter(Boolean);
          expect(lines).toHaveLength(1);
          const trace = JSON.parse(lines[0]!) as {
            readonly messages: ReadonlyArray<TessTraceMessage>;
            readonly tools: ReadonlyArray<{ readonly function: { readonly name: string } }>;
            readonly meta: Record<string, unknown>;
          };
          expect(trace.meta).toMatchObject({
            model: "test-model",
            outcome: "completed",
            label: null,
            run_id: expect.any(String),
          });
          expect(trace.meta.first_sentence_ms).toEqual(expect.any(Number));
          expect(trace.messages.map((message) => message.role)).toEqual([
            "user",
            "assistant",
            "tool",
            "assistant",
          ]);
          expect(trace.tools.map((entry) => entry.function.name)).toEqual(["get_current_time"]);

          // The same trace is readable through the service the routes expose.
          const listed = yield* runtime.listTraces(10);
          expect(listed).toHaveLength(1);
          expect(listed[0]?.meta.outcome).toBe("completed");
        }),
    ),
  );

  it.effect("clears remembered turns and pending actions on reset", () =>
    withRuntime({ steps: [step(text("Hello."), finish)] }, ({ runtime }) =>
      Effect.gen(function* () {
        yield* runtime.runTurn({ input: "Hi" }).pipe(Stream.runDrain);
        const remembered = yield* runtime.status.pipe(Effect.map((status) => status.messageCount));
        expect(remembered).toBe(2);
        const cleared = yield* runtime.resetConversation();
        expect(cleared).toEqual({ cleared: true });
        const afterReset = yield* runtime.status.pipe(Effect.map((status) => status.messageCount));
        expect(afterReset).toBe(0);
      }),
    ),
  );

  it.effect("refuses a turn while the runtime setting is off", () =>
    withRuntime({ enabled: false, steps: [] }, ({ runtime }) =>
      Effect.gen(function* () {
        const failure = yield* Effect.flip(runtime.runTurn({ input: "Hi" }).pipe(Stream.runDrain));
        expect(failure.code).toBe("disabled");
        const status = yield* runtime.status.pipe(Effect.map((current) => current.enabled));
        expect(status).toBe(false);
      }),
    ),
  );
});
