import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";
import { policySettingsJson } from "@t3tools/tess-kernel";
import * as ServerConfig from "../../config.ts";
import * as TessKernel from "../TessKernelService.ts";
import * as TessMindService from "./TessMindService.ts";

const layerKernel = TessKernel.layer.pipe(
  Layer.provide(
    ConfigProvider.layer(
      ConfigProvider.fromUnknown({ T3_TESS_RETENTION_OK: '[["codex","gpt-5"]]' }),
    ),
  ),
  Layer.provide(ServerConfig.layerTest(".", { prefix: "t3-tess-adaptive-" })),
  Layer.provide(NodeServices.layer),
);

const layerMind = TessMindService.layer.pipe(
  Layer.provide(layerKernel),
  Layer.provide(ServerConfig.layerTest(".", { prefix: "t3-tess-adaptive-mind-" })),
  Layer.provide(NodeServices.layer),
);

const layerTest = Layer.mergeAll(layerMind, layerKernel);

const ingest = (
  mind: TessMindService.TessMindService["Service"],
  text: string,
  assistantText?: string,
) =>
  mind.ingestTurn({
    sessionId: "session:adaptive",
    subject: "owner",
    source: "typed",
    userText: text,
    recentUserTexts: [],
    ...(assistantText ? { assistantText } : {}),
  });

const planOf = (mind: TessMindService.TessMindService["Service"], input: string) =>
  mind.contextPlan({
    input,
    windowText: "",
    mode: "chat",
    subject: "owner",
    sessionStart: false,
  });

/** The turn the voice lab sends a partial for: spoken, owner, no window text. */
const voicePlanOf = (
  mind: TessMindService.TessMindService["Service"],
  input: string,
  sessionId?: string,
) =>
  mind.contextPlan({
    input,
    windowText: "",
    mode: "voice",
    ...(sessionId === undefined ? {} : { sessionId }),
    subject: "owner",
    sessionStart: false,
  });

it.effect("plans a turn with a deadline envelope even when no memory earns a place", () =>
  Effect.gen(function* () {
    const mind = yield* TessMindService.TessMindService;
    const plan = yield* planOf(mind, "what is the weather like in porto next week");
    expect(plan.retrieval.deadlineHit).toBe(false);
    expect(plan.retrieval.ms).toBeGreaterThanOrEqual(0);
    // Nothing in an empty mind can clear the relevance floor, so a turn may inject zero memories.
    expect(plan.decisions.every((d) => d.slot !== "memories" || !d.included)).toBe(true);
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "reuses a result gathered from a partial transcript, and never waits on a cold scan",
  () =>
    Effect.gen(function* () {
      const mind = yield* TessMindService.TessMindService;
      yield* ingest(mind, "the billing csv export drops the last row of every file");
      yield* ingest(mind, "fix the billing csv export header before the porto trip");
      yield* ingest(mind, "the porto conference venue needs a hotel booking");

      const warm = yield* mind.prewarmContext({
        text: "where is the billing csv export drop",
      });
      expect(warm.stored).toBe(true);

      const planned = yield* voicePlanOf(mind, "where is the billing csv export drop happening");
      expect(planned.retrieval.cacheHit).toBe(true);

      // A different turn is not served from another turn's draft.
      const other = yield* voicePlanOf(mind, "which hotel should I book for the porto conference");
      expect(other.retrieval.cacheHit).toBe(false);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("a newer partial supersedes the warm kept for the one before it", () =>
  Effect.gen(function* () {
    const mind = yield* TessMindService.TessMindService;
    yield* ingest(mind, "the billing csv export drops the last row of every file");
    yield* ingest(mind, "the porto conference venue needs a hotel booking");

    yield* mind.prewarmContext({ text: "where is the billing csv export drop" });
    yield* mind.prewarmContext({ text: "which hotel should i book for the porto" });

    // One session, one draft: the newer partial answers for the turn being spoken now.
    const current = yield* voicePlanOf(mind, "which hotel should i book for the porto conference");
    expect(current.retrieval.cacheHit).toBe(true);
    // And the superseded draft is gone, so it cannot answer for a turn it was not about.
    const stale = yield* voicePlanOf(mind, "where is the billing csv export drop happening");
    expect(stale.retrieval.cacheHit).toBe(false);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("keeps speculative retrieval separate between voice sessions and the default slot", () =>
  Effect.gen(function* () {
    const mind = yield* TessMindService.TessMindService;
    const text = "where is the billing csv export drop";
    yield* mind.prewarmContext({ text, sessionId: "call-a" });
    yield* mind.prewarmContext({
      text: "which hotel should i book for the porto",
      sessionId: "call-b",
    });
    expect((yield* voicePlanOf(mind, text, "call-a")).retrieval.cacheHit).toBe(true);
    expect((yield* voicePlanOf(mind, text, "call-b")).retrieval.cacheHit).toBe(false);
    expect((yield* voicePlanOf(mind, text)).retrieval.cacheHit).toBe(false);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a warm no turn came for is discarded when its short TTL passes", () =>
  Effect.gen(function* () {
    const mind = yield* TessMindService.TessMindService;
    yield* ingest(mind, "the billing csv export drops the last row of every file");

    yield* mind.prewarmContext({ text: "where is the billing csv export drop" });
    // Speech becomes a turn in a couple of seconds; a draft this old is a different utterance.
    yield* TestClock.adjust("21 seconds");
    const late = yield* voicePlanOf(mind, "where is the billing csv export drop happening");
    expect(late.retrieval.cacheHit).toBe(false);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("asks the coordinator brain to start from the same partial, off the voice path", () =>
  Effect.gen(function* () {
    const mind = yield* TessMindService.TessMindService;
    yield* ingest(mind, "the billing csv export drops the last row of every file");
    const seen = yield* Queue.unbounded<{ readonly text: string; readonly sessionId?: string }>();
    expect(mind.setVoiceWarm).toBeDefined();
    mind.setVoiceWarm?.((input) =>
      Queue.offer(seen, input).pipe(Effect.andThen(Effect.sleep("60 seconds"))),
    );

    const partial = { text: "the billing csv export drops", sessionId: "call-a" };
    const warm = yield* mind.prewarmContext(partial);
    expect(warm.brain).toBe(true);
    expect(yield* Queue.take(seen)).toEqual(partial);
    expect((yield* voicePlanOf(mind, partial.text, partial.sessionId)).retrieval.cacheHit).toBe(
      true,
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("records which injected memories the reply used, as ids and signals only", () =>
  Effect.gen(function* () {
    const mind = yield* TessMindService.TessMindService;
    yield* ingest(mind, "the billing csv export drops the last row of every file");
    yield* ingest(mind, "the porto conference venue is near the river");

    const planned = yield* planOf(mind, "what does the billing csv export drop");
    const injected = planned.decisions.filter((d) => d.included && d.slot === "memories");
    expect(injected.length).toBeGreaterThan(0);

    yield* ingest(
      mind,
      "what does the billing csv export drop",
      "The billing csv export drops the last row of every file.",
    );
    const totals = yield* mind.run((m) => m.injection.totals(0));
    expect(totals.used).toBeGreaterThan(0);
    expect(totals.unused + totals.used).toBe(injected.length);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("applies an approved knob change and rolls it back through the journal", () =>
  Effect.gen(function* () {
    const mind = yield* TessMindService.TessMindService;
    const before = yield* mind.settings;
    const expected = policySettingsJson({
      contextPolicy: JSON.parse(before.contextPolicy),
      retrieval: JSON.parse(before.retrieval),
      selection: JSON.parse(before.selection),
    });
    const next = JSON.stringify({
      contextPolicy: JSON.parse(before.contextPolicy),
      retrieval: JSON.parse(before.retrieval),
      selection: { ...JSON.parse(before.selection), relevanceFloor: 0.62, poolSize: 44 },
    });
    const applied = yield* mind.applyPolicy({
      expected,
      next,
      refId: "rsi:adaptive-test",
      summary: "Tighter relevance floor, wider pool",
    });
    expect(JSON.parse(applied.selection).relevanceFloor).toBe(0.62);
    expect(JSON.parse(applied.selection).poolSize).toBe(44);
    // The byte budgets are not the tuner's to move.
    expect(JSON.parse(applied.contextPolicy).voiceTotalBytes).toBe(
      JSON.parse(before.contextPolicy).voiceTotalBytes,
    );
    expect(JSON.parse(applied.contextPolicy).textTotalBytes).toBe(
      JSON.parse(before.contextPolicy).textTotalBytes,
    );

    const entry = yield* mind
      .run((m) => m.reviews.list({ system: "rsi", limit: 10 }))
      .pipe(Effect.map((rows) => rows.find((r) => r.refId === "rsi:adaptive-test") ?? null));
    expect(entry).not.toBeNull();
    yield* mind.run((m) =>
      m.reviews.decide({
        id: entry!.id,
        decision: "rollback",
        expectedRevision: entry!.revision,
      }),
    );
    const rolledBack = yield* mind.settings;
    expect(JSON.parse(rolledBack.selection)).toEqual(JSON.parse(before.selection));
  }).pipe(Effect.provide(layerTest)),
);

it.effect("prewarms on a partial transcript without writing anything down", () =>
  Effect.gen(function* () {
    const mind = yield* TessMindService.TessMindService;
    yield* ingest(mind, "the billing csv export drops the last row of every file");
    const before = yield* mind.run((m) => ({
      events: m.events.list().length,
      reviews: m.reviews.list({ limit: 1000 }).length,
      injection: m.injection.totals(0),
      memories: Number(m.retriever.missingEmbeddings(10_000).length),
    }));

    // Overheard speech, a partial transcript, repeated: read-only by contract.
    yield* mind.prewarmContext({ text: "the billing csv export drops" });
    yield* mind.prewarmContext({ text: "the billing csv export drops the last" });

    const after = yield* mind.run((m) => ({
      events: m.events.list().length,
      reviews: m.reviews.list({ limit: 1000 }).length,
      injection: m.injection.totals(0),
      memories: Number(m.retriever.missingEmbeddings(10_000).length),
    }));
    expect(after).toEqual(before);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("records no feedback for a turn that was not aimed at her", () =>
  Effect.gen(function* () {
    const mind = yield* TessMindService.TessMindService;
    yield* ingest(mind, "the billing csv export drops the last row of every file");
    const planned = yield* planOf(mind, "what does the billing csv export drop");
    expect(planned.decisions.some((d) => d.included && d.slot === "memories")).toBe(true);

    // Overheard, or routed to triage: she was shown memories but nothing may be judged.
    yield* mind.ingestTurn({
      sessionId: "session:overheard",
      subject: "owner",
      source: "voice",
      userText: "what does the billing csv export drop",
      recentUserTexts: [],
      assistantText: "The billing csv export drops the last row of every file.",
      aimedAtTess: false,
    });
    expect(yield* mind.run((m) => m.injection.totals(0))).toEqual({
      used: 0,
      unused: 0,
      missed: 0,
      corrected: 0,
    });
  }).pipe(Effect.provide(layerTest)),
);
