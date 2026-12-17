import { describe, expect, it } from "@effect/vitest";

import { createStreamingJsonProjector } from "./usageJsonProjector.ts";

function projectChunked(
  json: string,
  fields: Parameters<typeof createStreamingJsonProjector>[0],
  chunkSize: number,
) {
  const projector = createStreamingJsonProjector(fields);
  const buf = Buffer.from(json, "utf8");
  for (let offset = 0; offset < buf.length; offset += chunkSize) {
    projector.write(buf.subarray(offset, Math.min(buf.length, offset + chunkSize)));
  }
  return projector.finish();
}

describe("createStreamingJsonProjector", () => {
  const fields = {
    type: true,
    timestamp: true,
    message: { id: true, model: true, usage: true },
  } as const;

  it.each([1, 2, 3, 7, 64])(
    "projects nested fields identically across %i-byte chunk splits including escaped quotes and UTF-8",
    (chunkSize) => {
      const payload = JSON.stringify({
        padding: '工具 \\"quoted\\" \\\\ trailing slash \\\\\\" and { [ ] }',
        type: "assistant",
        ignoredArray: [{ deep: 'hello \\"world\\"', n: -12.34e5, flags: [true, false, null] }],
        timestamp: "2026-08-01T10:00:00Z",
        message: {
          content: [{ type: "text", text: 'escaped \\"usage\\": {"input_tokens": 999}' }],
          id: "msg_1",
          model: "claude-fable-5",
          usage: { input_tokens: 10, output_tokens: 25 },
        },
      });
      expect(projectChunked(payload, fields, chunkSize)).toEqual({
        type: "assistant",
        timestamp: "2026-08-01T10:00:00Z",
        message: {
          id: "msg_1",
          model: "claude-fable-5",
          usage: { input_tokens: 10, output_tokens: 25 },
        },
      });
    },
  );

  it("keeps last value for duplicate keys and rejects malformed or truncated JSON", () => {
    const dup = '{"type":"user","type":"assistant","message":{"id":"a","id":"b"}}';
    expect(projectChunked(dup, fields, 5)).toEqual({
      type: "assistant",
      message: { id: "b" },
    });
    expect(projectChunked('{"type":"assistant",}', fields, 4)).toBeUndefined();
    expect(projectChunked('{"type":"assistant"', fields, 4)).toBeUndefined();
    expect(projectChunked('["not-an-object"]', fields, 4)).toBeUndefined();
    expect(projectChunked('{"type":"assistant"} trailing', fields, 8)).toBeUndefined();
  });
});
