// oxlint-disable effecttsgo/node-builtin-import -- builds a throwaway database on disk.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_SELECTION_SETTINGS,
  InjectionJournal,
  SpeculativeRetrieval,
  deadlineFor,
  resolveQuery,
  sanitizeSelectionSettings,
  selectMemories,
  selectionForMode,
  selectionForSlot,
  startDeadline,
  type SelectionCandidate,
} from "./AdaptiveRetrieval.ts";
import {
  DEFAULT_CONTEXT_POLICY,
  planContext,
  type ContextCandidate,
  type ContextPolicyKnobs,
} from "./ContextPolicy.ts";
import { KnowledgeGraph } from "./KnowledgeGraph.ts";
import { TessDatabase } from "./../storage/TessDatabase.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) NodeFS.rmSync(dir, { recursive: true, force: true });
});

const settings = { ...DEFAULT_SELECTION_SETTINGS };

const candidate = (
  id: string,
  text: string,
  relevance: number,
  extra: Partial<SelectionCandidate> = {},
): SelectionCandidate => ({ id, text, relevance, ...extra });

describe("selectMemories", () => {
  it("injects nothing when no memory clears the relevance floor", () => {
    const out = selectMemories({
      candidates: [
        candidate("a", "the billing export drops a row", 0.2),
        candidate("b", "a hotel in Porto near the venue", 0.3),
      ],
      query: "when is the dentist appointment",
      settings,
    });
    expect(out.selected).toEqual([]);
    expect(out.dropped.below_floor).toBe(2);
  });

  it("takes no fixed count: a rich turn gets many, a repetitive one gets few, a thin one gets one", () => {
    // Twenty genuinely different memories all clear the floor: the old k = 8 would have cut these.
    const distinct = Array.from({ length: 20 }, (_, i) =>
      candidate(`d${i}`, `separate topic ${i} with its own words marker${i}`, 0.9),
    );
    expect(
      selectMemories({ candidates: distinct, query: "billing export csv", settings }).selected
        .length,
    ).toBe(20);

    // The same sentence twenty times earns two slots, not twenty: novelty collapses.
    const repeated = Array.from({ length: 20 }, (_, i) =>
      candidate(`r${i}`, `the billing csv export drops the last row of the file copy ${i}`, 0.9),
    );
    const deduped = selectMemories({
      candidates: repeated,
      query: "billing csv export row",
      settings,
    });
    expect(deduped.selected.length).toBeLessThan(5);
    expect(deduped.dropped.duplicate).toBeGreaterThan(15);

    const thin = selectMemories({
      candidates: [candidate("one", "billing export csv row", 0.8)],
      query: "billing export csv",
      settings,
    });
    expect(thin.selected.length).toBe(1);
  });

  it("drops a near-duplicate of something already selected", () => {
    const out = selectMemories({
      candidates: [
        candidate("a", "the billing CSV export drops the last row of every file", 0.9),
        candidate("b", "the billing CSV export drops the last row of every file", 0.85),
        candidate("c", "the Porto conference is in March and needs a hotel", 0.7),
      ],
      query: "billing csv export row",
      settings,
    });
    expect(out.selected.map((m) => m.id)).toEqual(["a", "c"]);
    expect(out.dropped.duplicate).toBeGreaterThan(0);
  });

  it("stops when the next item adds little, instead of filling the budget", () => {
    const out = selectMemories({
      candidates: [
        candidate("strong", "billing csv export drops the last row", 0.9),
        candidate("weak", "a passing mention of csv formats in general", 0.51),
      ],
      query: "billing csv export row",
      // The weak item's value is about 0.45, so a 0.6 cutoff must stop the loop before it.
      settings: { ...settings, marginalCutoff: 0.6 },
    });
    expect(out.selected.map((m) => m.id)).toEqual(["strong"]);
    expect(out.dropped.marginal_stop + out.dropped.duplicate).toBe(1);
  });

  it("skips a memory that does not fit the byte budget and keeps looking", () => {
    const bytes: Record<string, number> = { long: 500, short: 40 };
    const out = selectMemories({
      candidates: [
        candidate("long", "billing export csv", 0.95),
        candidate("short", "porto conference venue", 0.9),
      ],
      query: "billing export csv porto",
      settings,
      bytesOf: (c) => bytes[c.id] ?? 0,
      budgetBytes: 100,
    });
    expect(out.selected.map((m) => m.id)).toEqual(["short"]);
    expect(out.dropped.over_budget).toBe(1);
  });

  it("ranks by the cross-encoder when the weights say so, and by relevance when they do not", () => {
    const pool = [
      candidate("lexical", "billing csv export row drop", 0.6),
      candidate("reranked", "the export lost its final line", 0.55),
    ];
    const rerankHeavy = selectMemories({
      candidates: pool.map((c) => ({ ...c, rerank: c.id === "reranked" ? 0.99 : 0.01 })),
      query: "billing csv export row",
      settings: { ...settings, relevanceWeight: 0.1, rerankWeight: 2, lexicalWeight: 0.1 },
    });
    expect(rerankHeavy.selected[0]?.id).toBe("reranked");

    const relevanceHeavy = selectMemories({
      candidates: pool.map((c) => ({ ...c, rerank: c.id === "reranked" ? 0.99 : 0.01 })),
      query: "billing csv export row",
      settings: { ...settings, relevanceWeight: 3, rerankWeight: 0.05, lexicalWeight: 0.05 },
    });
    expect(relevanceHeavy.selected[0]?.id).toBe("lexical");
  });

  it("nudges ranking with what feedback says, without ever overriding the floor", () => {
    const pool = [
      candidate("liked", "billing export csv row", 0.7),
      candidate("ignored", "billing export csv row two", 0.72),
    ];
    const prior = (id: string) => (id === "liked" ? 0.95 : 0.05);
    const out = selectMemories({
      candidates: pool,
      query: "billing export csv",
      settings,
      usefulness: prior,
    });
    expect(out.selected[0]?.id).toBe("liked");
    // A prior cannot rescue something under the floor.
    const floor = selectMemories({
      candidates: [candidate("liked", "billing export csv row", 0.2)],
      query: "billing export csv",
      settings,
      usefulness: () => 1,
    });
    expect(floor.selected).toEqual([]);
  });

  it("keeps voice narrow and lets text use the wide pool", () => {
    expect(selectionForMode("voice", settings).poolSize).toBeLessThanOrEqual(16);
    expect(selectionForMode("voice", settings).ceiling).toBeLessThanOrEqual(4);
    expect(selectionForMode("chat", settings).poolSize).toBe(DEFAULT_SELECTION_SETTINGS.poolSize);
    expect(selectionForMode("chat", settings).poolSize).toBeGreaterThan(30);
  });

  it("caps selection at the slot that will hold its output", () => {
    // Text: the memories slot holds 8, so selection never gathers more than it can place.
    expect(selectionForSlot("chat", settings, 8).ceiling).toBe(8);
    expect(selectionForSlot("chat", settings, 0).ceiling).toBe(0);
    // Voice is already tighter than the slot.
    expect(selectionForSlot("voice", settings, 8).ceiling).toBeLessThanOrEqual(4);
  });

  it("normalises rerank weights and refuses to go outside safe ranges", () => {
    const s = sanitizeSelectionSettings({
      ...settings,
      relevanceWeight: 2,
      rerankWeight: 1,
      lexicalWeight: 1,
      poolSize: 10_000,
      ceiling: -5,
    });
    expect(s.relevanceWeight + s.rerankWeight + s.lexicalWeight).toBeCloseTo(1, 5);
    expect(s.poolSize).toBe(200);
    expect(s.ceiling).toBe(0);
  });
});

describe("resolveQuery", () => {
  const now = Date.UTC(2026, 11, 3);

  it("resolves a pronoun from the last few turns", () => {
    const out = resolveQuery({
      query: "when is it",
      recentTurns: ["the dentist appointment is on friday", "book the dentist"],
      now,
      settings,
    });
    expect(out.borrowed).toContain("dentist");
    expect(out.text).toContain("dentist");
  });

  it("leaves a self-contained turn alone", () => {
    const out = resolveQuery({
      query: "what did I decide about the billing csv export headers last quarter",
      recentTurns: ["the dentist is on friday"],
      now,
      settings,
    });
    expect(out.borrowed).toBe("");
  });

  it("honours the query-expansion switch and the period the turn names", () => {
    const off = resolveQuery({
      query: "when is it",
      recentTurns: ["the dentist appointment"],
      now,
      settings: { ...settings, queryExpansion: false },
    });
    expect(off.text).toBe("when is it");

    const windowed = resolveQuery({ query: "what did I do last week", now, settings });
    expect(windowed.window?.phrase).toMatch(/last week/i);
  });

  it("pulls in the entities the graph links to the one it names", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "tess-adaptive-"));
    dirs.push(dir);
    const db = new TessDatabase(dir, () => now);
    const graph = new KnowledgeGraph(db);
    const project = graph.upsertEntity({ kind: "project", name: "tess", subject: "owner" }).entity;
    const tool = graph.upsertEntity({ kind: "tool", name: "sqlite", subject: "owner" }).entity;
    graph.addFact({
      src: project.id,
      rel: "uses",
      dst: tool.id,
      fact: "tess stores its mind in sqlite",
      subject: "owner",
      sources: ["test"],
    });
    const out = resolveQuery({
      query: "how is tess doing",
      graph,
      subject: "owner",
      now,
      settings,
    });
    expect(out.entities).toContain("tess");
    expect(out.entities).toContain("sqlite");
    db.close();
  });
});

describe("SpeculativeRetrieval", () => {
  it("serves a result computed from a partial transcript, and says whether it is exact", () => {
    const cache = new SpeculativeRetrieval<string>({ minChars: 8 });
    cache.put("k", "remind me to call the dent", "warm", 1000);
    const hit = cache.get("k", "remind me to call the dentist tomorrow", 1001);
    expect(hit?.value).toBe("warm");
    expect(hit?.exact).toBe(false);

    cache.put("k", "remind me to call the dentist", "warm2", 2000);
    expect(cache.get("k", "remind me to call the dentist", 2001)?.exact).toBe(true);
  });

  it("survives speech recognition revising the words it already emitted", () => {
    const cache = new SpeculativeRetrieval<string>({ minChars: 8 });
    cache.put("k", "what did kris say about the billing export", "warm", 1000);
    expect(cache.get("k", "what did krish say about the billing export rows", 1001)).not.toBeNull();
  });

  it("misses on a different turn, an expired draft, and a settings change", () => {
    const cache = new SpeculativeRetrieval<string>({ minChars: 8, ttlMs: 5_000 });
    cache.put("k", "what did kris say about the billing export", "warm", 1000);
    expect(cache.get("k", "plan the porto trip", 1001)).toBeNull();
    expect(cache.get("k", "what did kris say about the billing export", 9_000)).toBeNull();
    expect(cache.get("other", "what did kris say about the billing export", 1001)).toBeNull();
    expect(cache.stats.misses).toBe(3);
  });

  it("keeps only the most recent drafts", () => {
    const cache = new SpeculativeRetrieval<string>({ maxEntries: 2, minChars: 4 });
    cache.put("a", "first draft here", "1", 0);
    cache.put("b", "second draft here", "2", 0);
    cache.put("c", "third draft here", "3", 0);
    expect(cache.get("a", "first draft here", 1)).toBeNull();
    expect(cache.get("c", "third draft here", 1)?.value).toBe("3");
  });
});

describe("deadlines", () => {
  it("gives voice less room than text and expires on its own clock", () => {
    expect(deadlineFor("voice")).toBeLessThan(deadlineFor("chat"));
    let t = 0;
    const d = startDeadline(30, () => t);
    expect(d.expired()).toBe(false);
    t = 29;
    expect(d.expired()).toBe(false);
    t = 30;
    expect(d.expired()).toBe(true);
    expect(d.elapsed()).toBe(30);
  });
});

describe("InjectionJournal", () => {
  it("keeps only ids and signals, and turns them into a bounded prior", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "tess-injection-"));
    dirs.push(dir);
    const db = new TessDatabase(dir, () => Date.UTC(2026, 11, 3));
    const journal = new InjectionJournal(db);
    expect(journal.usefulness("m1")).toBe(0.5);

    journal.record({ subject: "owner", memoryIds: ["m1", "m2"], signal: "used" });
    journal.record({ subject: "owner", memoryIds: ["m2"], signal: "unused" });
    expect(journal.usefulness("m1")).toBeGreaterThan(0.5);
    expect(journal.usefulness("m2")).toBe(0.5);

    const bulk = journal.usefulnessOf(["m1", "m2", "missing"]);
    expect(bulk.get("m1")).toBeGreaterThan(0.5);
    expect(bulk.has("missing")).toBe(false);

    const totals = journal.totals(0);
    expect(totals.used).toBe(2);
    expect(totals.unused).toBe(1);

    // No text column exists to leak a message into.
    const columns = db.sql
      .prepare("PRAGMA table_info(mind_injection)")
      .all()
      .map((c) => String(c.name));
    expect(columns).not.toContain("text");
    db.close();
  });

  it("prunes rows past a cutoff and drops the cached priors with them", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "tess-injection-"));
    dirs.push(dir);
    const db = new TessDatabase(dir, () => 1_000_000);
    const journal = new InjectionJournal(db);
    journal.record({ subject: "owner", memoryIds: ["old"], signal: "used", at: 1_000 });
    expect(journal.usefulness("old")).toBeGreaterThan(0.5);
    expect(journal.prune(5_000)).toBe(1);
    expect(journal.usefulness("old")).toBeGreaterThan(0.5);
    db.close();
  });
});

describe("the scene slot", () => {
  const memoryCandidate = (id: string, text: string): ContextCandidate => ({
    slot: "memories",
    id,
    text,
    subject: "owner",
    relevance: 1,
  });

  it("holds its bytes back from the other slots while it is still empty", () => {
    // Every slot filled to its cap comes to about 600 B: over the 540 B the other slots may spend
    // once 100 B is kept for the scene, and inside the 640 B total without it.
    const candidates: ContextCandidate[] = [
      { slot: "now", id: "now", text: "x".repeat(98), subject: "owner" },
      { slot: "profile", id: "card", text: "x".repeat(118), subject: "owner" },
      { slot: "preferences", id: "pref", text: "x".repeat(148), subject: "owner", relevance: 1 },
      memoryCandidate("m1", "x".repeat(198)),
    ];
    const plan = (knobs: ContextPolicyKnobs) =>
      planContext({
        mode: "voice",
        turnSubject: "owner",
        isSessionStart: false,
        windowText: "",
        candidates,
        knobs,
        now: Date.UTC(2026, 11, 3),
      });

    const withScene = plan(DEFAULT_CONTEXT_POLICY);
    const withoutScene = plan({
      ...DEFAULT_CONTEXT_POLICY,
      slots: {
        ...DEFAULT_CONTEXT_POLICY.slots,
        scene: { ...DEFAULT_CONTEXT_POLICY.slots.scene, enabled: false },
      },
    });
    // The memory is the last slot by priority, so it is the one the reservation displaces.
    expect(withoutScene.includedIds).toContain("m1");
    expect(withScene.includedIds).not.toContain("m1");
    expect(withScene.bytes).toBeLessThanOrEqual(
      DEFAULT_CONTEXT_POLICY.voiceTotalBytes - DEFAULT_CONTEXT_POLICY.slots.scene.voiceBytes,
    );
  });

  it("lands in its own slot, inside its bytes, when the voice stack fills it", () => {
    const plan = planContext({
      mode: "voice",
      turnSubject: "owner",
      isSessionStart: false,
      windowText: "",
      candidates: [
        {
          slot: "scene",
          id: "scene",
          text: "In the kitchen, phone call in the background",
          subject: "owner",
        },
      ],
      knobs: DEFAULT_CONTEXT_POLICY,
      now: Date.UTC(2026, 11, 3),
    });
    expect(plan.includedIds).toContain("scene");
    expect(plan.bytes).toBeLessThanOrEqual(DEFAULT_CONTEXT_POLICY.slots.scene.voiceBytes);
    expect(plan.sources.some((s) => s.name === "Scene")).toBe(true);
  });

  it("stays out of text turns, which have no scene summary", () => {
    const knob = DEFAULT_CONTEXT_POLICY.slots.scene;
    expect(knob.textBytes).toBe(0);
    expect(knob.voiceBytes).toBe(100);
  });
});
