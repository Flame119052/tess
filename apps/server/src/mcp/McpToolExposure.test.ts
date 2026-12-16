import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { make, type SearchableTool } from "./McpToolExposure.ts";

const utf8Bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value) ?? "", "utf8");

it.effect("keeps deferred proxy search results within the exact byte budget", () =>
  Effect.gen(function* () {
    const tools: Array<SearchableTool> = Array.from({ length: 12 }, (_, index) => ({
      name: `budget_tool_${index}`,
      description: `budget lookup ${index} ${"description".repeat(20)}`,
      inputSchema: {
        type: "object",
        properties: {
          value: { type: "string", description: "x".repeat(700) },
        },
      },
    }));
    const exposure = make(
      () => tools,
      () => Effect.void,
    );
    const results = yield* exposure.search("session", "budget", { mode: "deferred-proxy" });

    assert.isAbove(results.length, 0);
    assert.isAtMost(utf8Bytes({ tools: results }), 8_000);
    assert.isTrue(
      results.every(
        (tool) =>
          typeof tool.name === "string" &&
          typeof tool.description === "string" &&
          (tool.inputSchema === undefined || typeof tool.inputSchema === "object"),
      ),
    );
  }),
);

it.effect("scores repeated searches from stable tool metadata", () =>
  Effect.gen(function* () {
    const tool: SearchableTool = {
      name: "thread_wait",
      description: "Wait for a thread to finish",
      inputSchema: { type: "object" },
    };
    const exposure = make(
      () => [tool],
      () => Effect.void,
    );

    const first = yield* exposure.search("session", "thread");
    const second = yield* exposure.search("session", "thread");
    assert.deepEqual(first, [{ name: "thread_wait", description: "Wait for a thread to finish" }]);
    assert.deepEqual(second, first);
  }),
);
