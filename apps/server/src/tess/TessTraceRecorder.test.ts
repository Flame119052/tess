import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as TessTraceRecorder from "./TessTraceRecorder.ts";

it.effect("scrubs secret-shaped content before writing a trace", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "tess-trace-privacy-" });
    const path = `${directory}/traces.jsonl`;
    const context = yield* Layer.build(TessTraceRecorder.layerWithPath(path));
    const recorder = Context.get(context, TessTraceRecorder.TessTraceRecorder);
    const secret = "sk-proj-syntheticKey12345";
    yield* recorder.record({
      messages: [
        { role: "user", content: `Remember ${secret}` },
        {
          role: "assistant",
          content: "",
          tool_calls: [
            {
              id: "call",
              type: "function",
              function: { name: "test", arguments: '{"apiKey":"syntheticSecret123"}' },
            },
          ],
        },
      ],
      tools: [],
      confirmations: [],
      meta: {
        thread_id: "test",
        title: "test",
        run_id: "turn-1",
        provider_instance: "test",
        label: null,
        model: "test",
        outcome: "completed",
        started_at: "1970-01-01T00:00:00.000Z",
        first_token_ms: null,
        first_sentence_ms: null,
        total_ms: 1,
      },
    });
    const contents = yield* fs.readFileString(path);
    expect(contents).not.toContain(secret);
    expect(contents).not.toContain("syntheticSecret123");
    expect(contents).toContain("[redacted]");
    const [stored] = yield* recorder.listRecent();
    const assistant = stored?.messages.find((message) => message.role === "assistant");
    if (assistant?.role !== "assistant") throw new Error("Expected assistant message");
    expect(() => JSON.parse(assistant.tool_calls?.[0]?.function.arguments ?? "")).not.toThrow();
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
