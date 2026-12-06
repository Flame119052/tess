import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { TessTurnTrace } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as TessSessionArchiveService from "./TessSessionArchiveService.ts";

const trace = (runId: string): TessTurnTrace => ({
  messages: [
    { role: "user", content: "What were we working on?" },
    { role: "assistant", content: "The Tess runtime archive." },
  ],
  tools: [],
  confirmations: [],
  meta: {
    thread_id: "tess-runtime:default",
    title: "Tess",
    run_id: runId,
    provider_instance: "tess-runtime:test",
    label: null,
    model: "test-model",
    outcome: "completed",
    started_at: "1970-01-01T00:00:00.000Z",
    first_token_ms: 1,
    first_sentence_ms: 2,
    total_ms: 3,
  },
});

const withArchive = <A, E, R>(
  body: (
    archive: TessSessionArchiveService.TessSessionArchiveService["Service"],
    directory: string,
  ) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "tess-archive-" });
    const context = yield* Layer.build(TessSessionArchiveService.layerWithDirectory(directory));
    const archive = Context.get(context, TessSessionArchiveService.TessSessionArchiveService);
    return yield* body(archive, directory).pipe(Effect.provide(context));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

it.effect("persists full session messages and traces through close, list, and read", () =>
  withArchive((archive, directory) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* archive.recordTurn({
        sessionId: "default-test",
        logicalSessionId: "default",
        startedAtMs: 1_000,
        turnMessages: trace("turn-1").messages,
        trace: trace("turn-1"),
      });
      yield* archive.close({
        sessionId: "default-test",
        logicalSessionId: "default",
        startedAtMs: 1_000,
        endedAtMs: 2_000,
        reason: "grace_expired",
        summary: "Previous Tess session summary: Krish discussed the archive.",
      });

      const files = yield* fs.readDirectory(directory);
      expect(files).toEqual(["default-test.json"]);
      const [listed] = yield* archive.list;
      expect(listed).toMatchObject({
        sessionId: "default-test",
        logicalSessionId: "default",
        state: "ended",
        endReason: "grace_expired",
        messageCount: 2,
        traceCount: 1,
      });
      expect(listed?.summary).toContain("Krish discussed the archive");

      const stored = yield* archive.read("default-test");
      expect(stored.messages).toEqual(trace("turn-1").messages);
      expect(stored.traces).toEqual([trace("turn-1")]);
      expect(yield* archive.latestSummary("default")).toBe(
        "Previous Tess session summary: Krish discussed the archive.",
      );
    }),
  ),
);

it.effect("scrubs secret-shaped text before it reaches session archives", () =>
  withArchive((archive, directory) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const secret = "sk-proj-syntheticKey12345";
      const turn: TessTurnTrace = {
        ...trace("turn-secret"),
        messages: [
          { role: "user", content: `My password is syntheticSecret123 and key ${secret}` },
          { role: "assistant", content: `Received ${secret}` },
        ],
      };
      yield* archive.recordTurn({
        sessionId: "secret-test",
        logicalSessionId: "default",
        startedAtMs: 1_000,
        turnMessages: turn.messages,
        trace: turn,
      });
      yield* archive.close({
        sessionId: "secret-test",
        logicalSessionId: "default",
        startedAtMs: 1_000,
        endedAtMs: 2_000,
        reason: "grace_expired",
        summary: `Summary ${secret}`,
      });
      const bytes = yield* fs.readFileString(`${directory}/secret-test.json`);
      expect(bytes).not.toContain(secret);
      expect(bytes).not.toContain("syntheticSecret123");
      expect(bytes).toContain("[redacted]");
    }),
  ),
);

it.effect("keeps every message and trace when turn writes finish concurrently", () =>
  withArchive((archive) =>
    Effect.gen(function* () {
      const turns = Array.from({ length: 8 }, (_, index) => trace(`turn-concurrent-${index}`));
      yield* Effect.forEach(
        turns,
        (turnTrace) =>
          archive.recordTurn({
            sessionId: "default-concurrent",
            logicalSessionId: "default",
            startedAtMs: 1_000,
            turnMessages: turnTrace.messages,
            trace: turnTrace,
          }),
        { concurrency: "unbounded" },
      );

      const stored = yield* archive.read("default-concurrent");
      expect(stored.traces.map((entry) => entry.meta.run_id).toSorted()).toEqual(
        turns.map((entry) => entry.meta.run_id).toSorted(),
      );
      expect(stored.messages).toHaveLength(turns.length * 2);
    }),
  ),
);

it.effect("deletes an archive only through the explicit delete operation", () =>
  withArchive((archive, directory) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* archive.recordTurn({
        sessionId: "default-delete",
        logicalSessionId: "default",
        startedAtMs: 1_000,
        turnMessages: trace("turn-delete").messages,
        trace: trace("turn-delete"),
      });
      expect(yield* archive.list).toHaveLength(1);
      expect(yield* archive.delete("default-delete")).toEqual({ deleted: true });
      expect(yield* archive.list).toEqual([]);
      expect(yield* fs.readDirectory(directory)).toEqual([]);
      const missing = yield* archive.read("default-delete").pipe(Effect.flip);
      expect(missing).toMatchObject({ code: "not_found" });
    }),
  ),
);

it.effect(
  "keeps raw archives dream-pending after hook failure until a later successful dream",
  () =>
    withArchive((archive) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(1_800_000_000_000);
        yield* archive.recordTurn({
          sessionId: "dream-pending-test",
          logicalSessionId: "default",
          startedAtMs: 1_000,
          turnMessages: trace("turn-dream").messages,
          trace: trace("turn-dream"),
        });
        yield* archive.close({
          sessionId: "dream-pending-test",
          logicalSessionId: "default",
          startedAtMs: 1_000,
          endedAtMs: 2_000,
          reason: "manual",
          summary: null,
        });
        yield* archive.registerPreCompactHook(() =>
          Effect.fail(
            new TessSessionArchiveService.TessSessionArchiveError({
              code: "operation_failed",
              detail: "synthetic dream failure",
            }),
          ),
        );
        const failed = yield* archive.compactExpired();
        expect(failed).toMatchObject({ compacted: 0, hookTimedOut: true });
        const retained = yield* archive.read("dream-pending-test");
        expect(retained.messages).toHaveLength(2);
        expect(retained.traces).toHaveLength(1);
        expect(retained.dreamPending).toBe(true);
        expect(retained.dreamAttempts).toBe(1);
        expect(retained.dreamNextRetryAt).not.toBeNull();

        const dreamed = yield* Ref.make(false);
        yield* archive.registerPreCompactHook(() => Ref.set(dreamed, true));
        yield* TestClock.adjust("61 seconds");
        const compacted = yield* archive.compactExpired();
        expect(compacted.compacted).toBe(1);
        expect(yield* Ref.get(dreamed)).toBe(true);
        const stored = yield* archive.read("dream-pending-test");
        expect(stored.messages).toEqual([]);
        expect(stored.traces).toEqual([]);
        expect(stored.dreamPending).toBe(false);
        expect(stored.summary).toContain("What were we working on?");
      }),
    ),
);

it.effect("explicit erasure removes raw archives without waiting for the dream hook", () =>
  withArchive((archive) =>
    Effect.gen(function* () {
      const calls = yield* Ref.make(0);
      yield* archive.recordTurn({
        sessionId: "erase-skips-dream-test",
        logicalSessionId: "default",
        startedAtMs: 1_000,
        turnMessages: trace("turn-erase").messages,
        trace: trace("turn-erase"),
      });
      yield* archive.close({
        sessionId: "erase-skips-dream-test",
        logicalSessionId: "default",
        startedAtMs: 1_000,
        endedAtMs: 2_000,
        reason: "manual",
        summary: null,
      });
      yield* archive.registerPreCompactHook(() => Ref.update(calls, (count) => count + 1));
      expect(yield* archive.eraseRaw({ sessionId: "erase-skips-dream-test" })).toEqual({
        deleted: 1,
      });
      expect(yield* Ref.get(calls)).toBe(0);
      expect(yield* archive.list).toEqual([]);
    }),
  ),
);

it.effect("never persists quarantined overheard turns or uses them in archive summaries", () =>
  withArchive((archive) =>
    Effect.gen(function* () {
      const quarantinedTrace: TessTurnTrace = {
        ...trace("turn-overheard"),
        meta: { ...trace("turn-overheard").meta, quarantined: true },
        messages: [
          { role: "user", content: "private overheard secret plans" },
          { role: "assistant", content: "must never answer" },
        ],
      };
      const summary = yield* archive.recordTurn({
        sessionId: "overheard-archive-test",
        logicalSessionId: "default",
        startedAtMs: 1_000,
        turnMessages: quarantinedTrace.messages,
        trace: quarantinedTrace,
      });
      expect(summary.messageCount).toBe(0);
      expect(summary.traceCount).toBe(0);
      expect(yield* archive.list).toEqual([]);
      const missing = yield* archive.read("overheard-archive-test").pipe(Effect.flip);
      expect(missing).toMatchObject({ code: "not_found" });
    }),
  ),
);
