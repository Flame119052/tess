import { expect, it } from "@effect/vitest";
import {
  MessageId,
  type OrchestrationV2ThreadProjection,
  RunId,
  ThreadId,
} from "@t3tools/contracts";

import { authorizeResourceBypassChange, normalizeAnswerKeys, queueEntry } from "./handlers.ts";

it("queueEntry cuts queued text at a whole grapheme", () => {
  const runId = RunId.make("run-1");
  const entry = (text: string) =>
    queueEntry(
      {
        runs: [{ id: runId, status: "queued", userMessageId: MessageId.make("message-1") }],
        messages: [{ id: MessageId.make("message-1"), text }],
      } as unknown as Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
      runId,
      1000,
    );

  expect(entry(`${"a".repeat(999)}🇺🇸`)).toMatchObject({ text: "a".repeat(999), truncated: true });
  expect(entry(`${"a".repeat(999)}ကါ`)).toMatchObject({ text: "a".repeat(999), truncated: true });
  expect(entry("a".repeat(1000))).toMatchObject({ text: "a".repeat(1000), truncated: false });
});

it("normalizeAnswerKeys unwraps a quoted key only when it uniquely matches a question id", () => {
  expect(normalizeAnswerKeys({ '"0"': "Allow" }, new Set(["0"]))).toEqual({ "0": "Allow" });

  const withQuotes = 'Should I update "fs_backend.py"?';
  expect(
    normalizeAnswerKeys({ [JSON.stringify(withQuotes)]: "Yes" }, new Set([withQuotes])),
  ).toEqual({ [withQuotes]: "Yes" });
  expect(normalizeAnswerKeys({ [`"${withQuotes}"`]: "Yes" }, new Set([withQuotes]))).toEqual({
    [withQuotes]: "Yes",
  });

  for (const [answers, ids] of [
    [{ '"0"': "Literal" }, ['"0"']],
    [{ "0": "Direct", '"0"': "Quoted" }, ["0"]],
    [{ '"a\\"b"': "First", '"a"b"': "Second" }, ['a"b']],
    [{ '"99"': "Unknown" }, ["0"]],
  ] as const) {
    expect(normalizeAnswerKeys(answers, new Set(ids))).toBe(answers);
  }
});

it("allows a running agent to manage the queue on its own root thread", () => {
  const thread = { lineage: { parentThreadId: null }, creationSource: "web" };
  const runs = [{ status: "running" }];
  expect(authorizeResourceBypassChange({ thread, runs })).toBeNull();
  for (const status of [
    "completed",
    "interrupted",
    "cancelled",
    "failed",
    "queued",
    "starting",
    "waiting",
  ]) {
    expect(authorizeResourceBypassChange({ thread, runs: [{ status }] })?.code).toBe(
      "capability_denied",
    );
  }
  for (const patch of [
    { lineage: { parentThreadId: ThreadId.make("parent") } },
    { delegatedFrom: { threadId: "t" } },
    { workflowRun: { id: "w" } },
    { creationSource: "server" },
  ]) {
    expect(authorizeResourceBypassChange({ thread: { ...thread, ...patch }, runs })?.code).toBe(
      "capability_denied",
    );
  }
});
