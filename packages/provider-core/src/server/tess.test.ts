import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { streamTessTextToolProtocol, TESS_TEXT_TOOL_PROTOCOL } from "./tess.ts";

const collect = (chunks: ReadonlyArray<string>) =>
  streamTessTextToolProtocol(Stream.fromIterable(chunks)).pipe(Stream.runCollect);

describe("streamTessTextToolProtocol", () => {
  it.effect("passes ordinary spoken text through as it arrives", () =>
    Effect.gen(function* () {
      const out = yield* collect(["It is ", "quarter past three."]);
      expect([...out]).toEqual([
        { type: "text_delta", text: "It is " },
        { type: "text_delta", text: "quarter past three." },
      ]);
    }),
  );

  it.effect("recognizes a tool call split across deltas without speaking its markup", () =>
    Effect.gen(function* () {
      const out = yield* collect([
        "One moment<tess_tool",
        '_call>{"name":"get_current_time","arguments":{}}</tess_tool',
        "_call>Done.",
      ]);
      expect([...out]).toEqual([
        { type: "text_delta", text: "One moment" },
        { type: "tool_call_delta", index: 0, id: "tess_tool_1", name: "get_current_time" },
        { type: "tool_call_delta", index: 0, argumentsDelta: "{}" },
        { type: "text_delta", text: "Done." },
      ]);
    }),
  );

  it.effect("does not treat split lookalike text as a completed tool call", () =>
    Effect.gen(function* () {
      const out = yield* collect(["The tag is <tess_tool", "_call> in the docs."]);
      expect([...out]).toEqual([
        { type: "text_delta", text: "The tag is " },
        { type: "text_delta", text: "<tess_tool_call> in the docs." },
      ]);
    }),
  );

  it("documents the only tool invocation channel", () => {
    expect(TESS_TEXT_TOOL_PROTOCOL).toContain("<tess_tool_call>");
    expect(TESS_TEXT_TOOL_PROTOCOL).toContain("Never use built-in coding");
  });
});
