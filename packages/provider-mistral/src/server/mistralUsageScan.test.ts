// oxlint-disable effecttsgo/node-builtin-import -- These fixtures exercise the native, read-only scanner.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS, ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { makeMistralUsageReader, mistralRateModel } from "./mistralUsageScan.ts";

describe("Vibe unified session accounting", () => {
  it.effect(
    "reconciles a rotated prefix, duplicated completions, checkpoints and an uncheckpointed tail",
    () =>
      Effect.gen(function* () {
        const temp = yield* Effect.acquireRelease(
          Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-vibe-scan-"))),
          (dir) => Effect.promise(() => NodeFSP.rm(dir, { recursive: true })),
        );
        const home = NodePath.join(temp, ".vibe");
        const dir = NodePath.join(home, "logs/session/unified/s");
        const gen = NodePath.join(dir, "generations/0002");
        const futureGen = NodePath.join(dir, "generations/0010");
        const journal = NodePath.join(dir, "journal/0001.jsonl");
        yield* Effect.promise(() => NodeFSP.mkdir(gen, { recursive: true }));
        yield* Effect.promise(() => NodeFSP.mkdir(futureGen, { recursive: true }));
        yield* Effect.promise(() => NodeFSP.mkdir(NodePath.join(dir, "journal")));
        const start = Date.parse("2026-10-01T00:00:00Z");
        yield* Effect.promise(() =>
          NodeFSP.writeFile(
            NodePath.join(dir, "meta.json"),
            JSON.stringify({
              session_id: "s",
              start_time: "2026-10-01T00:00:00Z",
              config: { model_name: "codestral-latest" },
            }),
          ),
        );
        const snapshot = {
          session: {
            id: "s",
            updatedAt: start,
            tokenUsage: { inputTokens: 130, cachedInputTokens: 60, outputTokens: 50 },
            contextUsage: { inputTokens: 30, cachedInputTokens: 10, outputTokens: 20 },
          },
        };
        yield* Effect.promise(() =>
          Promise.all([
            NodeFSP.writeFile(
              NodePath.join(dir, "CURRENT"),
              JSON.stringify({ generation: "0002" }),
            ),
            NodeFSP.writeFile(
              NodePath.join(gen, "projection-state.json"),
              JSON.stringify({ snapshot_sequence: 10, snapshot }),
            ),
            NodeFSP.writeFile(
              NodePath.join(futureGen, "projection-state.json"),
              JSON.stringify({
                snapshot_sequence: 20,
                snapshot: {
                  session: {
                    ...snapshot.session,
                    tokenUsage: { inputTokens: 999, cachedInputTokens: 0, outputTokens: 999 },
                  },
                },
              }),
            ),
          ]),
        );
        const result = {
          usage: {
            input_tokens: 30,
            cached_input_tokens: 10,
            cache_write_tokens: 2,
            output_tokens: 20,
            reasoning_tokens: 12,
          },
        };
        const completed = { action_id: "call-1", type: "completion_succeeded", result };
        const lines = [
          {
            type: "action_result",
            sequence: 5,
            payload: { action_id: "call-1", result: completed },
          },
          {
            type: "core_input",
            sequence: 6,
            payload: { input: { determinism: { time_unix_ms: start + 100 }, command: completed } },
          },
          { type: "projection_delta", sequence: 11, payload: { delta: [{ state: snapshot }] } },
        ];
        yield* Effect.promise(() =>
          NodeFSP.writeFile(journal, lines.map((l) => JSON.stringify(l)).join("\n") + "\n"),
        );
        const reader = makeMistralUsageReader();
        const scan = () =>
          reader.scan({
            instances: [{ HOME: temp }, { VIBE_HOME: home }].map((environment) => ({
              instanceId: ProviderInstanceId.make("mistral"),
              environment,
              configured: true,
              config: undefined,
            })),
            settings: DEFAULT_SERVER_SETTINGS,
            retentionCutoffMs: 0,
            windowStartMs: 0,
            awaitRefresh: true,
          });
        const before = yield* scan();
        expect(before).toHaveLength(1);
        const rows = before[0]?.files?.[0]?.records;
        expect(rows).toHaveLength(2);
        expect(rows?.find((r) => r.dedupeKey === "s:request:call-1")).toMatchObject({
          model: "codestral-latest",
          timestampMs: start + 100,
          totals: {
            uncachedInputTokens: 18,
            cachedInputTokens: 10,
            cacheCreationTokens: 2,
            outputTokens: 20,
            reasoningTokens: 12,
          },
        });
        expect(rows?.find((r) => r.dedupeKey === "s:rotated")?.totals).toEqual({
          uncachedInputTokens: 50,
          cachedInputTokens: 50,
          cacheCreationTokens: 0,
          outputTokens: 30,
          reasoningTokens: 0,
        });
        expect(yield* scan()).toEqual(before);
        yield* Effect.promise(() =>
          NodeFSP.appendFile(
            journal,
            JSON.stringify({
              sequence: 12,
              type: "action_result",
              payload: {
                result: {
                  ...completed,
                  action_id: "call-2",
                  result: { usage: { output_tokens: 3, reasoning_tokens: 99 } },
                },
              },
            }) + "\n",
          ),
        );
        const after = (yield* scan())[0]?.files?.[0]?.records;
        expect(after).toHaveLength(3);
        expect(after?.find((r) => r.dedupeKey === "s:request:call-2")?.totals.reasoningTokens).toBe(
          3,
        );
      }),
  );

  it("uses Mistral pricing IDs, not a similarly named vendor's model", () => {
    expect(mistralRateModel("MISTRAL/mistral-vibe-cli-latest")).toBe(
      "mistral/mistral-medium-latest",
    );
    expect(mistralRateModel("devstral-2512")).toBe("mistral/devstral-2512");
    expect(mistralRateModel("deepseek-v4-1-flash-1017")).toBe("mistral/deepseek-v4-1-flash-1017");
  });
});
