import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import type { TessTurnTrace } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as TessKernel from "./TessKernelService.ts";
import * as TessPrivacyService from "./TessPrivacyService.ts";
import * as TessSessionArchiveService from "./TessSessionArchiveService.ts";
import * as TessTraceRecorder from "./TessTraceRecorder.ts";

const layerTest = TessPrivacyService.layer.pipe(
  Layer.provideMerge(TessSessionArchiveService.layer),
  Layer.provideMerge(TessTraceRecorder.layer),
  Layer.provideMerge(TessKernel.layer),
  Layer.provideMerge(ServerSecretStore.layer),
  Layer.provide(ServerConfig.layerTest(".", { prefix: "t3-tess-privacy-proof-" })),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const trace = (token: string): TessTurnTrace => ({
  messages: [
    { role: "user", content: `incident says ${token}` },
    { role: "assistant", content: `remembered ${token}` },
  ],
  tools: [],
  meta: {
    thread_id: "tess-runtime:default",
    title: "Tess",
    run_id: `run-${token}`,
    provider_instance: "tess-runtime:test",
    label: null,
    model: "test-model",
    outcome: "completed",
    started_at: "1970-01-01T00:00:00.000Z",
    first_token_ms: null,
    first_sentence_ms: null,
    total_ms: 1,
  },
});

it.effect("erases one incident from archives, traces, and SQLite memory with verification", () =>
  Effect.gen(function* () {
    const privacy = yield* TessPrivacyService.TessPrivacyService;
    const archives = yield* TessSessionArchiveService.TessSessionArchiveService;
    const traces = yield* TessTraceRecorder.TessTraceRecorder;
    const kernel = yield* TessKernel.TessKernelService;
    const token = "incident-proof-token";
    const sessionId = "erase-proof-session";

    yield* archives.recordTurn({
      sessionId,
      logicalSessionId: "default",
      startedAtMs: 1_000,
      turnMessages: trace(token).messages,
      trace: trace(token),
    });
    yield* archives.close({
      sessionId,
      logicalSessionId: "default",
      startedAtMs: 1_000,
      endedAtMs: 2_000,
      reason: "manual",
      summary: `summary with ${token}`,
    });
    yield* traces.record(trace(token));
    yield* kernel.run((stores) =>
      stores.memory.remember({
        kind: "episodic",
        text: `episode containing ${token}`,
        scope: "user",
        provenance: `session:${sessionId}`,
        subject: "owner",
      }),
    );

    const preview = yield* privacy.erase({
      sessionId,
      tokens: [token],
      phase: { phase: "preview" },
    });
    expect(preview.phase).toBe("preview");
    if (preview.phase !== "preview") throw new Error("Expected erase preview");
    expect(preview.stores.map((store) => store.storeId)).toEqual(
      expect.arrayContaining(["session_archives", "turn_traces", "memory_sqlite"]),
    );
    expect(preview.stores.find((store) => store.storeId === "session_archives")?.itemCount).toBe(1);
    expect(preview.stores.find((store) => store.storeId === "memory_sqlite")?.itemCount).toBe(1);

    const confirmed = yield* privacy.erase({
      incidentId: preview.incidentId,
      sessionId,
      tokens: [token],
      phase: { phase: "confirm", token: preview.token },
    });
    expect(confirmed.phase).toBe("confirm");
    if (confirmed.phase !== "confirm") throw new Error("Expected erase confirmation");
    expect(confirmed.verification.every((entry) => entry.passed)).toBe(true);
    expect(yield* archives.list).toEqual([]);

    const fs = yield* FileSystem.FileSystem;
    const readIfExists = (path: string) =>
      fs.readFileString(path).pipe(Effect.orElseSucceed(() => ""));
    const traceText = yield* readIfExists(traces.tracesPath);
    const sessionTraceText = yield* readIfExists(traces.sessionsPath);
    expect(traceText + sessionTraceText).not.toContain(token);
    expect(traceText + sessionTraceText).not.toContain(sessionId);
    const memories = yield* kernel.run((stores) => stores.memory.exportAll({ limit: 100 }));
    expect(JSON.stringify(memories)).not.toContain(token);

    const tombstones = yield* privacy.listTombstones;
    expect(tombstones.some((tombstone) => tombstone.incidentId === preview.incidentId)).toBe(true);
    expect(JSON.stringify(tombstones)).not.toContain(token);
  }).pipe(Effect.provide(layerTest), Effect.provide(NodeServices.layer), Effect.scoped),
);
