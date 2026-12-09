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
import * as TessHomeService from "./home/TessHomeService.ts";
import * as TessMindPrivacyEraser from "./mind/TessMindPrivacyEraser.ts";
import * as TessMindService from "./mind/TessMindService.ts";

const layerTest = TessPrivacyService.layer.pipe(
  Layer.provideMerge(TessSessionArchiveService.layer),
  Layer.provideMerge(TessTraceRecorder.layer),
  Layer.provideMerge(TessKernel.layer),
  Layer.provideMerge(ServerSecretStore.layer),
  Layer.provide(ServerConfig.layerTest(".", { prefix: "t3-tess-privacy-proof-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const trace = (token: string): TessTurnTrace => ({
  messages: [
    { role: "user", content: `incident says ${token}` },
    { role: "assistant", content: `remembered ${token}` },
  ],
  tools: [],
  confirmations: [],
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
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

const layerConfig = ServerConfig.layerTest(".", { prefix: "t3-tess-privacy-mind-" });
const layerWithMind = Layer.mergeAll(
  TessMindPrivacyEraser.layer,
  TessHomeService.layerPrivacyEraser,
).pipe(
  Layer.provideMerge(TessHomeService.layer),
  Layer.provideMerge(TessMindService.layer),
  Layer.provideMerge(TessPrivacyService.layer),
  Layer.provideMerge(TessSessionArchiveService.layer),
  Layer.provideMerge(TessTraceRecorder.layer),
  Layer.provideMerge(TessKernel.layer),
  Layer.provideMerge(ServerSecretStore.layer),
  Layer.provideMerge(layerConfig),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

it.effect(
  "erases an incident from the mind, its dreams and Tess's scratch: the canary is in no file afterwards",
  () =>
    Effect.gen(function* () {
      const privacy = yield* TessPrivacyService.TessPrivacyService;
      const archives = yield* TessSessionArchiveService.TessSessionArchiveService;
      const traces = yield* TessTraceRecorder.TessTraceRecorder;
      const kernel = yield* TessKernel.TessKernelService;
      const mind = yield* TessMindService.TessMindService;
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const home = yield* TessHomeService.TessHomeService;
      const canary = "canary-locker-4417";
      const sessionId = "erase-mind-session";
      const scratch = yield* home.resolveScratchTarget({ title: "Gym locker notes" });
      yield* fs.writeFileString(`${scratch.path}/codes.md`, `locker: ${canary}\n`);
      yield* home.finishScratchTask({ path: scratch.path, summary: "Saved the locker code." });

      yield* archives.recordTurn({
        sessionId,
        logicalSessionId: "default",
        startedAtMs: 1_000,
        turnMessages: trace(canary).messages,
        trace: trace(canary),
      });
      yield* traces.record(trace(canary));
      yield* mind.ingestTurn({
        sessionId,
        messageId: "m1",
        subject: "owner",
        source: "typed",
        userText: `my gym locker code is ${canary}`,
        recentUserTexts: [],
        assistantText: "Noted.",
      });
      // The same session, without the canary: it goes because the mind traces it to the session.
      yield* mind.ingestTurn({
        sessionId,
        messageId: "m2",
        subject: "owner",
        source: "typed",
        userText: "meet me at the usual bench after",
        recentUserTexts: [],
      });
      yield* kernel.run((stores) => {
        const episode = stores.memory
          .exportAll({ limit: 100 })
          .find((m) => m.text.includes(canary))!;
        stores.mind.dream.apply({
          subject: "owner",
          scope: "tess/owner",
          actor: "dream",
          ops: [
            {
              op: "fact",
              src: "Krish",
              rel: "locker_code",
              dst: "gym locker",
              fact: `Krish's gym locker code is ${canary}`,
              validFrom: null,
              exclusive: true,
              sources: [episode.id],
            },
            {
              op: "trait",
              facet: "preference",
              key: "gym",
              statement: `Krish keeps his locker code (${canary}) in his head`,
              confidence: 0.5,
              sources: [episode.id],
            },
          ],
        });
      });

      const preview = yield* privacy.erase({
        sessionId,
        tokens: [canary],
        phase: { phase: "preview" },
      });
      if (preview.phase !== "preview") throw new Error("Expected erase preview");
      expect(preview.stores.find((s) => s.storeId === "tess_mind")?.itemCount).toBeGreaterThan(0);
      const confirmed = yield* privacy.erase({
        incidentId: preview.incidentId,
        sessionId,
        tokens: [canary],
        phase: { phase: "confirm", token: preview.token },
      });
      if (confirmed.phase !== "confirm") throw new Error("Expected erase confirmation");
      expect(confirmed.verification.filter((v) => !v.passed)).toEqual([]);

      const memories = yield* kernel.run((stores) => stores.memory.exportAll({ limit: 100 }));
      expect(JSON.stringify(memories)).not.toContain("usual bench");
      expect(yield* mind.eraseRemaining({ sessionIds: [sessionId], tokens: [canary] })).toBe(0);
      // Every byte Tess wrote: archives, traces, SQLite and its WAL, the mind, dreams, tombstones.
      const files = yield* fs.readDirectory(config.baseDir, { recursive: true });
      const leaks: string[] = [];
      for (const file of files) {
        const path = `${config.baseDir}/${file}`;
        if ((yield* fs.stat(path)).type !== "File") continue;
        const bytes = yield* fs.readFile(path);
        if (Buffer.from(bytes).includes(canary)) leaks.push(file);
      }
      expect(leaks).toEqual([]);
      // Git history would outlive the erase, so the home repo now refuses the token outright.
      const refused = yield* home
        .propose({
          id: "p-canary",
          title: "Remember the locker",
          artifact: {
            kind: "mind-policy",
            label: "note",
            before: "{}",
            after: JSON.stringify({ note: canary }),
          },
        })
        .pipe(Effect.flip);
      expect(refused.detail).toContain("erased incident");
    }).pipe(Effect.provide(layerWithMind), Effect.scoped),
);

it.effect(
  "puts each scratch tidy in the mind's review journal, and rolling it back restores the moves",
  () =>
    Effect.gen(function* () {
      const home = yield* TessHomeService.TessHomeService;
      const mind = yield* TessMindService.TessMindService;
      const fs = yield* FileSystem.FileSystem;
      yield* fs.makeDirectory(`${home.root}/scratch/tokyo-flights`, { recursive: true });
      yield* fs.makeDirectory(`${home.root}/scratch/flights-tokyo-march`, { recursive: true });
      yield* fs.writeFileString(`${home.root}/scratch/tokyo-flights/a.csv`, "jal");
      yield* fs.writeFileString(`${home.root}/scratch/flights-tokyo-march/b.csv`, "ana");

      const actions = yield* home.tidy;
      const merge = actions.find((action) => action.kind === "merge");
      expect(merge).toBeDefined();
      expect(yield* fs.exists(`${home.root}/${merge!.from}`)).toBe(false);
      expect(yield* fs.exists(`${home.root}/${merge!.to}`)).toBe(true);
      const entry = (yield* mind.run((s) => s.reviews.list({ system: "scratch" })))[0]!;
      expect(entry.summary).toBe("Tidied scratch: 1 merge");

      yield* mind.run((s) =>
        s.reviews.decide({ id: entry.id, decision: "rollback", expectedRevision: entry.revision }),
      );
      expect(yield* fs.exists(`${home.root}/${merge!.from}`)).toBe(true);
    }).pipe(Effect.provide(layerWithMind), Effect.scoped),
);

it.effect(
  "keeps a guest's stated preference out of his plan, and erasing the session takes his preference with it",
  () =>
    Effect.gen(function* () {
      const privacy = yield* TessPrivacyService.TessPrivacyService;
      const mind = yield* TessMindService.TessMindService;
      const sessionId = "stated-preference-session";
      yield* mind.ingestTurn({
        sessionId,
        messageId: "p1",
        subject: "owner",
        source: "typed",
        userText: "I follow a strict vegan diet and avoid honey.",
        recentUserTexts: [],
        assistantText: `${"Noted, no animal products. ".repeat(14)}Also try the quarrystone lentil soup.`,
      });
      const found = yield* mind.search({ query: "quarrystone lentil soup", subject: "owner" });
      expect(found.hits.some((h) => h.text.includes("quarrystone"))).toBe(true);
      yield* mind.ingestTurn({
        sessionId: "guest-session",
        messageId: "g1",
        subject: "guest:sam",
        source: "voice",
        userText: "I love grilled steak with butter.",
        recentUserTexts: [],
      });
      const plan = yield* mind.contextPlan({
        input: "What dishes should I try in Greece?",
        mode: "voice",
        subject: "owner",
        sessionStart: false,
        windowText: "",
      });
      const text = plan.sources.map((s) => s.text).join("\n");
      expect(text).toContain("strict vegan diet");
      expect(text).not.toContain("steak");
      expect(plan.bytes).toBeLessThanOrEqual(520);

      // No tokens: the preference goes only because the mind traces it to the session.
      const preview = yield* privacy.erase({ sessionId, tokens: [], phase: { phase: "preview" } });
      if (preview.phase !== "preview") throw new Error("Expected erase preview");
      yield* privacy.erase({
        incidentId: preview.incidentId,
        sessionId,
        tokens: [],
        phase: { phase: "confirm", token: preview.token },
      });
      const left = yield* mind.run((s) => s.owner.list("owner", { includeRetired: true }));
      expect(left).toEqual([]);
      const kernel = yield* TessKernel.TessKernelService;
      const memories = yield* kernel.run((stores) => stores.memory.exportAll({ limit: 100 }));
      expect(JSON.stringify(memories)).not.toContain("quarrystone");
      const after = yield* mind.contextPlan({
        input: "What dishes should I try in Greece?",
        mode: "voice",
        subject: "owner",
        sessionStart: false,
        windowText: "",
      });
      expect(after.sources.map((s) => s.text).join("\n")).not.toContain("vegan");
    }).pipe(Effect.provide(layerWithMind), Effect.scoped),
);
