import { emptyTessEntityPortableState, type TessEntityPortableState } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { mergeTessEntityPortableStates } from "./tessEntityMerge.ts";

const stateWithTurns = (
  turns: ReadonlyArray<readonly [user: string, assistant: string]>,
): TessEntityPortableState => ({
  ...emptyTessEntityPortableState,
  conversations: [
    {
      sessionId: "default",
      messages: turns.flatMap(([user, assistant]) => [
        { role: "user" as const, content: user },
        { role: "assistant" as const, content: assistant },
      ]),
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
  ],
});

const contents = (state: TessEntityPortableState) =>
  state.conversations.flatMap((conversation) =>
    conversation.messages.map((message) => message.content),
  );

describe("mergeTessEntityPortableStates", () => {
  it("preserves committed and offline conversation suffixes exactly once", () => {
    const base = ["shared question", "shared answer"];
    const committed = stateWithTurns([
      ["shared question", "shared answer"],
      ["box question", "box answer"],
    ]);
    const divergent = stateWithTurns([
      ["shared question", "shared answer"],
      ["offline question", "offline answer"],
    ]);

    const merged = mergeTessEntityPortableStates(committed, divergent);

    expect(contents(merged)).toEqual([
      ...base,
      "box question",
      "box answer",
      "offline question",
      "offline answer",
    ]);

    const mergedAgain = mergeTessEntityPortableStates(merged, divergent);
    expect(contents(mergedAgain)).toEqual(contents(merged));
  });

  it("does not collapse a repeated exact utterance that happened again offline", () => {
    const committed = stateWithTurns([["yes", "done"]]);
    const divergent = stateWithTurns([
      ["yes", "done"],
      ["yes", "done again"],
    ]);

    const merged = mergeTessEntityPortableStates(committed, divergent);

    expect(contents(merged).filter((content) => content === "yes")).toHaveLength(2);
    expect(contents(merged)).toContain("done again");
  });

  it("unions keyed state while committed opaque database and settings conflicts win", () => {
    const committed: TessEntityPortableState = {
      ...stateWithTurns([]),
      kernelDatabase: { schemaVersion: "1", bytesBase64: "committed" },
      work: [
        {
          workId: "turn-committed",
          kind: "voice_turn",
          label: "committed",
          sourceHostId: "box",
          disposition: "adopted_by_reference",
          detail: "committed",
        },
      ],
    };
    const divergent: TessEntityPortableState = {
      ...stateWithTurns([]),
      kernelDatabase: { schemaVersion: "1", bytesBase64: "divergent" },
      work: [
        {
          workId: "turn-offline",
          kind: "voice_turn",
          label: "offline",
          sourceHostId: "imac",
          disposition: "interrupted_at_step_boundary",
          detail: "offline",
        },
      ],
    };

    const merged = mergeTessEntityPortableStates(committed, divergent);

    expect(merged.kernelDatabase?.bytesBase64).toBe("committed");
    expect(merged.work.map((work) => work.workId)).toEqual(["turn-committed", "turn-offline"]);
  });
});
