// oxlint-disable effecttsgo/node-builtin-import -- standalone kernel tests use node:fs temp dirs.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import { MemoryStore } from "../memory/MemoryStore.ts";
import { PersonalMemoryStore } from "../memory/PersonalMemoryStore.ts";
import { TessDatabase } from "../storage/TessDatabase.ts";
import {
  DEFAULT_CONTEXT_POLICY,
  planContext,
  preferenceCandidates,
  sanitizeContextPolicy,
  type ContextCandidate,
  contentWords,
  snippet,
} from "./ContextPolicy.ts";
import { parseDreamV2 } from "./DreamV2.ts";
import { createMindStores } from "./MindStores.ts";
import { MindEventLog } from "./EventLog.ts";
import { HybridRetriever } from "./HybridRetriever.ts";
import { assistantMemoryChunks, splitAssistantMemory } from "./AssistantMemory.ts";
import { expandQueryLexicon } from "./AdaptiveRetrieval.ts";
import { KnowledgeGraph } from "./KnowledgeGraph.ts";
import { MoodBaseline } from "./MoodBaseline.ts";
import { OwnerModel } from "./OwnerModel.ts";
import { Persona } from "./Persona.ts";
import { extractPreferences, scopesFor, semanticPreferenceCandidates } from "./Preferences.ts";
import { annotateRelativeDates, queryTimeWindow } from "./TimeExpressions.ts";
import { MindReviewJournal } from "./ReviewJournal.ts";
import { SkillLibrary } from "./SkillLibrary.ts";

const dirs: string[] = [];
let clock = Date.UTC(2026, 11, 3, 12);
function fresh() {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "tess-mind-"));
  dirs.push(dir);
  return new TessDatabase(dir, () => clock);
}
afterEach(() => {
  for (const dir of dirs.splice(0)) NodeFS.rmSync(dir, { recursive: true, force: true });
});

describe("MindEventLog", () => {
  it("chains events, scrubs secrets, and detects tampering", () => {
    const db = fresh();
    const log = new MindEventLog(db);
    log.append({
      kind: "signal.correction",
      subject: "owner",
      provenance: { source: "typed", sessionId: "s1" },
      payload: { said: "use sk-abcdefghijklmnopqrstuvwxyz0123456789 here" },
    });
    log.append({
      kind: "turn.user",
      subject: "owner",
      provenance: { source: "voice" },
      payload: {},
    });
    expect(log.verify()).toEqual({ ok: true, checked: 2 });
    expect(JSON.stringify(log.list())).not.toContain("sk-abcdefghijklmnop");
    expect(() => db.sql.exec("UPDATE mind_log SET payload_hash='x' WHERE seq=1")).toThrow(
      /append only/,
    );
    expect(() => db.sql.exec("DELETE FROM mind_log")).toThrow(/append only/);
    db.sql.exec("DROP TRIGGER mind_log_no_update");
    db.sql.exec("UPDATE mind_log SET session_id='s2' WHERE seq=1");
    expect(log.verify()).toMatchObject({ ok: false, brokenAt: 1 });
  });
});

describe("MindEventLog erasure", () => {
  it("erases a session's content and keeps the chain verifiable", () => {
    const db = fresh();
    const log = new MindEventLog(db);
    log.append({
      kind: "turn.user",
      subject: "owner",
      provenance: { source: "voice", sessionId: "s1" },
      payload: { text: "no, the staging server" },
    });
    log.append({
      kind: "turn.user",
      subject: "owner",
      provenance: { source: "voice", sessionId: "s2" },
      payload: { text: "keep this one" },
    });
    expect(log.erase({ sessionIds: ["s1"] })).toBe(1);
    expect(log.verify()).toEqual({ ok: true, checked: 2 });
    expect(log.list().map((e) => e.payload)).toEqual([{ erased: true }, { text: "keep this one" }]);
    const dump = JSON.stringify(db.sql.prepare("SELECT * FROM mind_log").all());
    expect(dump).not.toContain("staging");
  });
});

describe("Dream consolidation", () => {
  it("resolves a reference with or without a leading article", () => {
    const db = fresh();
    const graph = new KnowledgeGraph(db);
    const grafana = graph.upsertEntity({
      kind: "system",
      name: "Grafana",
      subject: "owner",
    }).entity;
    db.sql
      .prepare(
        "INSERT INTO memory_aliases(id,phrase,entity_id,scope,subject,source_id,created) VALUES('a','dashboard',?,'tess/owner','owner','m1',0)",
      )
      .run(grafana.id);
    expect(graph.resolve("the dashboard", "owner")).toMatchObject({ status: "resolved" });
    expect(graph.resolve("my dashboard", "owner")).toEqual({ status: "none" });
  });

  it("closes a sibling fact that names a closed value, and reopens it on revert", () => {
    const graph = new KnowledgeGraph(fresh());
    const id = (name: string, kind: "person" | "place" | "topic") =>
      graph.upsertEntity({ kind, name, subject: "owner" }).entity.id;
    const maya = id("Maya", "person");
    const lives = graph.addFact({
      src: maya,
      rel: "lives in",
      dst: id("Lisbon", "place"),
      fact: "Maya lives in Lisbon",
      subject: "owner",
      sources: ["m1"],
    });
    const job = graph.addFact({
      src: maya,
      rel: "works as",
      dst: id("nurse", "topic"),
      fact: "Maya works as a nurse in Lisbon",
      subject: "owner",
      sources: ["m1"],
    });
    const moved = graph.addFact({
      src: maya,
      rel: "lives in",
      dst: id("Porto", "place"),
      fact: "Maya lives in Porto",
      subject: "owner",
      sources: ["m9"],
      exclusive: true,
    });
    expect([...moved.invalidated].sort()).toEqual([lives.fact.id, job.fact.id].sort());
    graph.revertFact(moved.fact.id);
    expect(
      graph
        .factsAbout(maya)
        .map((f) => f.fact)
        .sort(),
    ).toEqual(["Maya lives in Lisbon", "Maya works as a nurse in Lisbon"]);
  });

  it("counts every cited episode as evidence for a delegation skill, and rolls all back", () => {
    const db = fresh();
    const memory = new MemoryStore(db);
    const mind = createMindStores(db, new PersonalMemoryStore(db));
    const sources = ["m4", "m7", "m11"].map((label, i) => ({
      id: memory.remember({
        text: `Tessellate export fixed by clearing the cache (${label})`,
        kind: "episodic",
        scope: "tess/owner",
        provenance: "test",
        subject: "owner",
      }),
      text: "export fix",
      at: clock + i,
      layer: "episodic",
    }));
    const parsed = parseDreamV2(
      JSON.stringify({
        ops: [
          {
            op: "skill",
            name: "fix tessellate export",
            trigger: "the Tessellate export breaks",
            steps: ["Goal: export works", "Clear the build cache, rerun vp build", "Check: export"],
            outcome: "success",
            note: "fixed three times",
            sources: ["m1", "m2", "m3"],
          },
        ],
      }),
      sources,
    );
    const applied = mind.dream.apply({
      ops: parsed.ops,
      subject: "owner",
      scope: "tess/owner",
      actor: "test",
    });
    expect(mind.skills.list("owner")[0]).toMatchObject({ successes: 3 });
    mind.reviews.decide({
      id: applied.applied[0]!.id,
      decision: "rollback",
      expectedRevision: applied.applied[0]!.revision,
    });
    expect(mind.skills.list("owner")).toEqual([]);
  });
});

describe("Mind erasure", () => {
  it("removes everything derived from one session and leaves other sessions intact", () => {
    const db = fresh();
    const memory = new MemoryStore(db);
    const mind = createMindStores(db, new PersonalMemoryStore(db));
    const remember = (text: string, sessionId: string) => {
      const id = memory.remember({
        text,
        kind: "episodic",
        scope: "tess/owner",
        provenance: sessionId,
        subject: "owner",
      });
      mind.retriever.setMeta(id, { sessionId, eventAt: clock });
      return id;
    };
    const secret = remember("Maya moved to Porto for the clinic job", "s1");
    const kept = remember("Krish edits in Zed", "s2");
    mind.events.append({
      kind: "turn.user",
      subject: "owner",
      provenance: { source: "voice", sessionId: "s1" },
      payload: { text: "Maya moved to Porto for the clinic job" },
    });
    const maya = mind.graph.upsertEntity({ kind: "person", name: "Maya", subject: "owner" }).entity;
    const porto = mind.graph.upsertEntity({
      kind: "place",
      name: "Porto",
      subject: "owner",
    }).entity;
    mind.graph.addFact({
      src: maya.id,
      rel: "lives in",
      dst: porto.id,
      fact: "Maya lives in Porto for the clinic job",
      subject: "owner",
      sources: [secret],
    });
    mind.owner.observe({
      facet: "preference",
      key: "editor",
      statement: "Prefers Zed",
      subject: "owner",
      evidence: [kept, secret],
      confidence: 0.6,
    });
    mind.skills.promote({
      name: "clinic shifts",
      subject: "owner",
      trigger: "clinic",
      steps: ["check the clinic rota"],
      outcome: "success",
      note: "clinic",
      source: secret,
    });

    const result = mind.erase({ sessionIds: ["s1"] });

    expect(result).toMatchObject({
      eventBodies: 1,
      memoryIds: [secret],
      facts: 1,
      entities: 2,
      traits: 1,
    });
    expect(mind.events.verify().ok).toBe(true);
    const tables = db.sql
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'mind_%'")
      .all()
      .map((r) => String(r.name));
    for (const table of tables)
      expect(JSON.stringify(db.sql.prepare(`SELECT * FROM ${table}`).all())).not.toMatch(
        /clinic|Porto/,
      );
    expect(mind.owner.list("owner")[0]?.evidence).toEqual([kept]);
  });

  it("fires the configurable voice erase hook with subject and epoch-second bounds", () => {
    const db = fresh();
    const calls: Array<{ subject?: string; since?: number; until?: number }> = [];
    const mind = createMindStores(db, new PersonalMemoryStore(db), {
      voiceErase: {
        erase: (call) => {
          calls.push(call);
        },
      },
    });

    mind.previewErase({ subject: "owner", since: 10_000, until: 20_000 });
    expect(calls).toEqual([]);
    mind.erase({ subject: "owner", since: 10_000, until: 20_000 });

    expect(calls).toEqual([{ subject: "owner", since: 10, until: 20 }]);
  });

  it("erases pending scene-decision envelopes inside a time range", () => {
    const db = fresh();
    const mind = createMindStores(db, new PersonalMemoryStore(db));
    for (const [index, at] of [5_000, 15_000, 25_000].entries()) {
      mind.sceneDecisions.record({
        momentId: `moment-${index}`,
        sceneState: "owner_alone",
        decision: "answer",
        reaction: "engaged",
        topic: "calendar",
        now: at,
      });
    }

    const preview = mind.previewErase({ from: 10_000, to: 20_000 });
    expect(preview.sceneEvents).toBe(1);
    expect(mind.sceneDecisions.pending()).toHaveLength(3);
    expect(mind.remaining({ from: 10_000, to: 20_000 })).toBe(1);

    const erased = mind.erase({ from: 10_000, to: 20_000 });
    expect(erased.sceneEvents).toBe(1);
    expect(mind.sceneDecisions.pending().map((event) => event.at)).toEqual([5_000, 25_000]);
    expect(mind.remaining({ from: 10_000, to: 20_000 })).toBe(0);
  });

  it("removes consolidated scene envelopes and rollback copies inside a time range", () => {
    const db = fresh();
    const mind = createMindStores(db, new PersonalMemoryStore(db));
    for (const [index, at] of [15_000, 25_000].entries()) {
      mind.sceneDecisions.record({
        momentId: `moment-${index}`,
        sceneState: "owner_alone",
        decision: "answer",
        reaction: "engaged",
        topic: "calendar",
        now: at,
      });
    }
    const dream = mind.dream.consolidateSceneDecisions({ actor: "dream:test", now: 30_000 })!;
    const entryId = dream.entry!.id;

    const erased = mind.erase({ from: 10_000, to: 20_000 });

    expect(erased.sceneEvents).toBe(1);
    expect(mind.sceneDecisions.state().recent.map((event) => event.momentId)).toEqual(["moment-1"]);
    expect(mind.reviews.get(entryId)).toBeNull();
    expect(JSON.stringify(db.sql.prepare("SELECT value FROM mind_kv").all())).not.toContain(
      "moment-0",
    );
    expect(
      JSON.stringify(db.sql.prepare("SELECT before, after FROM mind_reviews").all()),
    ).not.toContain("moment-0");
  });

  it("erases a session or a time range, not only their overlap", () => {
    const db = fresh();
    const log = new MindEventLog(db);
    const at = (sessionId: string, when: number) =>
      log.append({
        kind: "turn.user",
        subject: "owner",
        provenance: { source: "voice", sessionId },
        payload: { text: sessionId },
        at: when,
      });
    at("s1", 1_000);
    at("s2", 5_000);
    at("s3", 9_000);
    expect(log.erase({ sessionIds: ["s1"], from: 4_000, to: 6_000 })).toBe(2);
    expect(log.list().map((e) => e.payload)).toEqual([
      { erased: true },
      { erased: true },
      { text: "s3" },
    ]);
  });
});

describe("KnowledgeGraph", () => {
  it("closes contradicted facts by valid time and reopens them on revert", () => {
    const graph = new KnowledgeGraph(fresh());
    const krish = graph.upsertEntity({ kind: "person", name: "Krish", subject: "owner" }).entity;
    const vim = graph.upsertEntity({ kind: "tool", name: "Neovim", subject: "owner" }).entity;
    const zed = graph.upsertEntity({ kind: "tool", name: "Zed", subject: "owner" }).entity;
    const first = graph.addFact({
      src: krish.id,
      rel: "uses editor",
      dst: vim.id,
      fact: "Krish edits in Neovim",
      subject: "owner",
      validFrom: Date.UTC(2026, 0, 1),
      sources: ["m1"],
      exclusive: true,
    });
    const second = graph.addFact({
      src: krish.id,
      rel: "uses editor",
      dst: zed.id,
      fact: "Krish switched to Zed",
      subject: "owner",
      validFrom: Date.UTC(2026, 10, 1),
      sources: ["m2"],
      exclusive: true,
    });
    expect(second.invalidated).toEqual([first.fact.id]);
    expect(graph.factsAbout(krish.id).map((f) => f.dst)).toEqual([zed.id]);
    expect(graph.factsAbout(krish.id, { asOf: Date.UTC(2026, 5, 1) }).map((f) => f.dst)).toEqual([
      vim.id,
    ]);
    graph.revertFact(second.fact.id);
    expect(graph.factsAbout(krish.id).map((f) => f.dst)).toEqual([vim.id]);
  });

  it("does not let a late, older fact close a newer one", () => {
    const graph = new KnowledgeGraph(fresh());
    const a = graph.upsertEntity({ kind: "person", name: "A", subject: "owner" }).entity;
    const x = graph.upsertEntity({ kind: "place", name: "Berlin", subject: "owner" }).entity;
    const y = graph.upsertEntity({ kind: "place", name: "Lisbon", subject: "owner" }).entity;
    graph.addFact({
      src: a.id,
      rel: "lives in",
      dst: y.id,
      fact: "A lives in Lisbon",
      subject: "owner",
      validFrom: 200,
      sources: ["n"],
      exclusive: true,
    });
    const late = graph.addFact({
      src: a.id,
      rel: "lives in",
      dst: x.id,
      fact: "A lived in Berlin",
      subject: "owner",
      validFrom: 100,
      sources: ["o"],
      exclusive: true,
    });
    expect(late.invalidated).toEqual([]);
  });

  it("resolves aliases per subject and reports ambiguity instead of guessing", () => {
    const db = fresh();
    const graph = new KnowledgeGraph(db);
    const personal = new PersonalMemoryStore(db);
    const memory = new MemoryStore(db);
    const src = memory.remember({
      text: "src",
      kind: "semantic",
      scope: "s",
      provenance: "t",
      subject: "owner",
    });
    const verity = graph.upsertEntity({
      kind: "project",
      name: "study-command-center",
      subject: "owner",
    }).entity;
    const lira = graph.upsertEntity({ kind: "project", name: "Lira-Dev", subject: "owner" }).entity;
    personal.addAlias({
      phrase: "that system",
      entityId: verity.id,
      scope: "s",
      subject: "owner",
      sourceId: src,
    });
    expect(graph.resolve("that system", "owner")).toMatchObject({
      status: "resolved",
      via: "alias",
    });
    expect(graph.resolve("that system", "guest:sam")).toEqual({ status: "none" });
    personal.addAlias({
      phrase: "the app",
      entityId: verity.id,
      scope: "s",
      subject: "owner",
      sourceId: src,
    });
    personal.addAlias({
      phrase: "the app",
      entityId: lira.id,
      scope: "s",
      subject: "owner",
      sourceId: src,
    });
    expect(graph.resolve("the app", "owner").status).toBe("ambiguous");
    expect(graph.mentionedIn("how is that system doing?", "owner").map((e) => e.id)).toEqual([
      verity.id,
    ]);
  });
});

describe("SkillLibrary", () => {
  it("keeps failures beside successes and activates only on repeated success", () => {
    const skills = new SkillLibrary(fresh());
    const base = {
      name: "ship fork build",
      subject: "owner" as const,
      trigger: "ship the fork build to the mac",
      steps: ["run t3-ship", "check signing"],
    };
    const one = skills.promote({ ...base, outcome: "success", note: "worked", source: "t1" });
    expect(one.skill.status).toBe("candidate");
    skills.promote({ ...base, outcome: "failure", note: "cert expired", source: "t2" });
    const three = skills.promote({
      ...base,
      outcome: "success",
      note: "worked again",
      source: "t3",
    });
    expect(three.skill.status).toBe("candidate");
    const four = skills.promote({ ...base, outcome: "success", note: "again", source: "t4" });
    expect(four.skill).toMatchObject({ status: "active", successes: 3, failures: 1 });
    expect(skills.match("can you ship the fork build", "owner").map((s) => s.id)).toEqual([
      four.skill.id,
    ]);
    skills.revertEvidence(four.evidenceId);
    expect(skills.get(four.skill.id)?.status).toBe("candidate");
  });
});

describe("OwnerModel", () => {
  it("marks inferences, reinforces with new evidence, isolates guests, refuses inferred relationships", () => {
    const model = new OwnerModel(fresh());
    const a = model.observe({
      facet: "answer_style",
      key: "length",
      statement: "Prefers short answers",
      subject: "owner",
      evidence: ["e1"],
      confidence: 0.6,
    });
    expect(a.change).toBe("created");
    const b = model.observe({
      facet: "answer_style",
      key: "length",
      statement: "prefers short answers",
      subject: "owner",
      evidence: ["e2"],
      confidence: 0.6,
    });
    expect(b.change).toBe("reinforced");
    expect(b.trait.confidence).toBeCloseTo(0.84);
    model.observe({
      facet: "preference",
      key: "editor",
      statement: "Likes Emacs",
      subject: "guest:sam",
      evidence: ["g1"],
      confidence: 0.9,
    });
    const card = model.card({ maxBytes: 200 });
    expect(card.text).toBe("Prefers short answers (inferred)");
    expect(() =>
      model.observe({
        facet: "relationship",
        key: "sam",
        statement: "Sam is his manager",
        subject: "owner",
        evidence: ["e3"],
        confidence: 0.9,
      }),
    ).toThrow(/never inferred/);
    const c = model.observe({
      facet: "answer_style",
      key: "length",
      statement: "Prefers detailed answers",
      subject: "owner",
      evidence: ["e4"],
      confidence: 0.7,
    });
    expect(c.change).toBe("superseded");
    model.revert(c.trait.id);
    expect(model.predict("answer_style", "length")?.statement).toBe("Prefers short answers");
  });
});

describe("MoodBaseline and Persona", () => {
  it("reads his voice relative to his own baseline", () => {
    const mood = new MoodBaseline(fresh());
    const reading0 = mood.observe("owner", { features: { estimatedSyllablesPerSec: 4 } });
    expect(reading0.status).toBe("insufficient-baseline");
    for (let i = 0; i < 12; i++)
      mood.observe("owner", {
        features: { estimatedSyllablesPerSec: 4 + (i % 3) * 0.2, rmsDb: -20 + (i % 2) },
        senseVoiceEmotion: "angry",
      });
    const slow = mood.read("owner", {
      features: { estimatedSyllablesPerSec: 2.5, rmsDb: -26 },
      senseVoiceEmotion: "angry",
    });
    expect(slow.status).toBe("notable");
    expect(slow.cues).toEqual(expect.arrayContaining(["slower than usual", "quieter than usual"]));
    // He triggers "angry" all the time; it is just his voice, not a cue.
    expect(slow.cues.join(" ")).not.toContain("angry");
    expect(slow.inference).toMatch(/inferred/);
  });

  it("feels her own state and does not mirror his", () => {
    const db = fresh();
    const persona = new Persona(db);
    persona.appraise("absurd_success", "a one-line hack fixed the flaky build");
    const tired = {
      status: "notable" as const,
      samples: 20,
      cues: ["slower than usual"],
      arousalZ: -1.8,
      inference: "maybe lower energy",
    };
    const reading = persona.read({ ownerMood: tired });
    expect(reading.emotion).toBe("amused");
    expect(reading.line).toContain("do not mirror");
    expect(reading.intensity).toBeLessThanOrEqual(0.6);
    persona.appraise("risky_action", "about to force-push");
    expect(persona.read().emotion).toBe("careful");
    clock += 60 * 60_000;
    expect(persona.read().emotion).toBe("dry");
  });
});

describe("ReviewJournal", () => {
  it("routes rollback through the owning subsystem and checks revisions", () => {
    const db = fresh();
    const graph = new KnowledgeGraph(db);
    const journal = new MindReviewJournal(db);
    journal.register("graph", { revert: (id) => graph.revertFact(id) });
    const a = graph.upsertEntity({ kind: "person", name: "K", subject: "owner" }).entity;
    const b = graph.upsertEntity({ kind: "tool", name: "Zed", subject: "owner" }).entity;
    const fact = graph.addFact({
      src: a.id,
      rel: "uses",
      dst: b.id,
      fact: "K uses Zed",
      subject: "owner",
      sources: ["m"],
    });
    const entry = journal.record({
      system: "graph",
      refId: fact.fact.id,
      summary: "K uses Zed",
      evidence: ["m"],
      actor: "dream",
      status: "applied",
    });
    expect(() =>
      journal.decide({ id: entry.id, decision: "rollback", expectedRevision: 9 }),
    ).toThrow(/changed/);
    const rolled = journal.decide({ id: entry.id, decision: "rollback", expectedRevision: 1 });
    expect(rolled.status).toBe("rolled_back");
    expect(graph.fact(fact.fact.id)).toBeNull();
    expect(() =>
      journal.decide({ id: entry.id, decision: "rollback", expectedRevision: 2 }),
    ).toThrow(/Cannot/);
  });
});

describe("HybridRetriever", () => {
  it("keeps subjects apart, hides superseded memories, and expands graph aliases", () => {
    const db = fresh();
    const memory = new MemoryStore(db);
    const graph = new KnowledgeGraph(db);
    const retriever = new HybridRetriever(db, graph);
    const old = memory.remember({
      text: "Krish's editor is Neovim",
      kind: "semantic",
      scope: "s",
      provenance: "t",
      subject: "owner",
    });
    memory.remember({
      text: "Krish's editor is Zed",
      kind: "semantic",
      scope: "s",
      provenance: "t",
      subject: "owner",
      supersedes: old,
    });
    memory.remember({
      text: "Sam's editor is Emacs",
      kind: "semantic",
      scope: "s",
      provenance: "t",
      subject: "guest:sam",
    });
    const result = retriever.retrieve({
      query: "which editor",
      subject: "owner",
      settings: { mode: "fts", minRelevance: 0 },
    });
    expect(result.memories.map((m) => m.text)).toEqual(["Krish's editor is Zed"]);
  });

  it("scores relevance on an absolute scale, so an off-topic query injects nothing", () => {
    const db = fresh();
    const memory = new MemoryStore(db);
    const retriever = new HybridRetriever(db);
    memory.remember({
      text: "the router was moved on Monday",
      kind: "episodic",
      scope: "s",
      provenance: "t",
      subject: "owner",
    });
    const offTopic = retriever.retrieve({ query: "how many seconds in a day", subject: "owner" });
    expect(offTopic.memories).toEqual([]);
    const onTopic = retriever.retrieve({ query: "when was the router moved", subject: "owner" });
    expect(onTopic.memories[0]?.relevance).toBeGreaterThanOrEqual(0.62);
  });
});

describe("planContext", () => {
  const now = Date.UTC(2026, 11, 3, 12);
  const c = (
    x: Partial<ContextCandidate> & Pick<ContextCandidate, "slot" | "id" | "text">,
  ): ContextCandidate => ({ subject: "owner", ...x });

  it("never injects guest or unknown-subject items, and gives unknown speakers nothing personal", () => {
    const candidates = [
      c({ slot: "memories", id: "m1", text: "Krish's offsite is in Lisbon", relevance: 0.9 }),
      c({
        slot: "memories",
        id: "g1",
        text: "Sam's offsite is in Rome",
        relevance: 0.95,
        subject: "guest:sam",
      }),
      c({
        slot: "now",
        id: "now",
        text: "T3 Code · tess/personality-rsi · 12m",
        subject: "system",
      }),
    ];
    const owner = planContext({
      mode: "voice",
      turnSubject: "owner",
      isSessionStart: false,
      windowText: "",
      candidates,
      now,
    });
    expect(owner.includedIds.toSorted()).toEqual(["m1", "now"]);
    expect(owner.decisions.find((d) => d.id === "g1")?.reason).toBe("wrong_subject");
    const unknown = planContext({
      mode: "voice",
      turnSubject: "unknown",
      isSessionStart: false,
      windowText: "",
      candidates,
      now,
    });
    expect(unknown.includedIds).toEqual(["now"]);
  });

  it("drops an older statement that a newer one restates", () => {
    const day = 86_400_000;
    const plan = planContext({
      mode: "voice",
      turnSubject: "owner",
      isSessionStart: false,
      windowText: "",
      now,
      candidates: [
        c({
          slot: "memories",
          id: "old",
          text: "Krish takes oat milk in his coffee",
          relevance: 0.9,
          observedAt: now - 300 * day,
        }),
        c({
          slot: "memories",
          id: "new",
          text: "Krish switched to soy milk in his coffee",
          relevance: 0.8,
          observedAt: now - 5 * day,
        }),
        c({
          slot: "memories",
          id: "other",
          text: "Maya works night shifts",
          relevance: 0.8,
          observedAt: now - 2 * day,
        }),
      ],
    });
    expect(plan.decisions.find((d) => d.id === "old")?.reason).toBe("superseded");
    expect(plan.includedIds).toEqual(expect.arrayContaining(["new", "other"]));
  });

  it("applies relevance floors, triggers, dedup against the window, and the voice budget", () => {
    const long = "x".repeat(400);
    const plan = planContext({
      mode: "voice",
      turnSubject: "owner",
      isSessionStart: false,
      windowText: "Krish: remind me, the offsite moved to Lisbon in March",
      candidates: [
        c({
          slot: "memories",
          id: "dup",
          text: "The offsite moved to Lisbon in March",
          relevance: 0.9,
        }),
        c({ slot: "memories", id: "low", text: "Krish likes oat milk", relevance: 0.3 }),
        c({ slot: "session_summary", id: "sum", text: "Last time: RSI design" }),
        c({ slot: "owner_mood", id: "mood", text: "slower than usual", notable: false }),
        c({ slot: "profile", id: "big", text: long }),
        c({ slot: "profile", id: "card", text: "Terse; no filler" }),
      ],
      now,
    });
    const reasons = Object.fromEntries(plan.decisions.map((d) => [d.id, d.reason]));
    expect(reasons).toMatchObject({
      dup: "duplicate_of_window",
      low: "below_relevance",
      sum: "not_triggered",
      mood: "not_triggered",
      big: "over_budget",
      card: "included",
    });
    expect(plan.bytes).toBeLessThanOrEqual(DEFAULT_CONTEXT_POLICY.voiceTotalBytes);
  });
});

describe("DreamV2", () => {
  it("treats single-valued relations as exclusive and first person as the owner", () => {
    const sources = [
      { id: "a", text: "I edit in Zed now", at: Date.UTC(2026, 7, 1), layer: "episodic" },
    ];
    const parsed = parseDreamV2(
      JSON.stringify({
        ops: [
          {
            op: "fact",
            src: "I",
            rel: "lives in",
            dst: "Porto",
            fact: "Krish lives in Porto",
            sources: ["m1"],
          },
        ],
      }),
      sources,
    );
    expect(parsed.ops[0]).toMatchObject({ op: "fact", src: "Krish", exclusive: true });
  });

  it("validates model ops, applies them reversibly, and refuses uncited or backwards changes", async () => {
    const { parseDreamV2, DreamApplier } = await import("./DreamV2.ts");
    const db = fresh();
    const memory = new MemoryStore(db);
    const mem = (text: string, at: number) => {
      clock = at;
      return {
        id: memory.remember({
          text,
          kind: "episodic",
          scope: "s",
          provenance: "t",
          subject: "owner",
        }),
        text,
        at,
        layer: "episodic",
      };
    };
    const m1 = mem("I moved the offsite to Berlin", Date.UTC(2026, 0, 1));
    const m2 = mem("Offsite is now in Lisbon, not Berlin", Date.UTC(2026, 5, 1));
    const m3 = mem(
      "study-command-center is the VERITY app; I call it that system",
      Date.UTC(2026, 5, 2),
    );
    const sources = [m1, m2, m3];
    const output = JSON.stringify({
      ops: [
        { op: "supersede", old: "m1", current: "m2", reason: "moved" },
        { op: "supersede", old: "m2", current: "m1", reason: "backwards" },
        {
          op: "entity",
          kind: "project",
          name: "study-command-center",
          aliases: ["that system", "verity"],
          summary: "VERITY app",
          sources: ["m3"],
        },
        {
          op: "fact",
          src: "Krish",
          rel: "offsite in",
          dst: "Lisbon",
          fact: "Offsite is in Lisbon",
          validFrom: "2026-06-01",
          exclusive: true,
          sources: ["m2"],
        },
        { op: "trait", facet: "relationship", key: "x", statement: "y", sources: ["m1"] },
        {
          op: "trait",
          facet: "preference",
          key: "venue",
          statement: "Krish prefers Lisbon",
          sources: ["m9"],
        },
      ],
    });
    const parsed = parseDreamV2(`noise ${output} trailing`, sources);
    expect(parsed.ops.map((o) => o.op)).toEqual(["supersede", "entity", "fact"]);
    expect(parsed.rejected.map((r) => r.reason)).toEqual([
      "supersession goes back in time",
      "bad facet",
      "uncited",
    ]);
    const graph = new KnowledgeGraph(db);
    const journal = new MindReviewJournal(db);
    const applier = new DreamApplier(db, {
      graph,
      skills: new SkillLibrary(db),
      owner: new OwnerModel(db),
      personal: new PersonalMemoryStore(db),
      journal,
    });
    const result = applier.apply({
      ops: parsed.ops,
      subject: "owner",
      scope: "s",
      actor: "dream:test",
    });
    expect(result.skipped).toEqual([]);
    expect(graph.resolve("that system", "owner")).toMatchObject({ status: "resolved" });
    const retriever = new HybridRetriever(db, graph);
    expect(
      retriever
        .retrieve({
          query: "offsite",
          subject: "owner",
          settings: { mode: "fts", minRelevance: 0 },
        })
        .memories.map((m) => m.id),
    ).toEqual([m2.id]);
    const supersede = result.applied.find((e) => e.system === "dream")!;
    journal.decide({ id: supersede.id, decision: "reject", expectedRevision: 1 });
    expect(
      retriever
        .retrieve({
          query: "offsite",
          subject: "owner",
          settings: { mode: "fts", minRelevance: 0 },
        })
        .memories.map((m) => m.id)
        .toSorted(),
    ).toEqual([m1.id, m2.id].toSorted());
  });
});

describe("classifyTurn", () => {
  it("detects corrections, repeats, cancels, length asks and stated preferences", async () => {
    const { classifyTurn } = await import("./Signals.ts");
    expect(
      classifyTurn({ text: "No, I meant the other repo", recentUserTexts: [] }).correction,
    ).toBe(true);
    expect(
      classifyTurn({
        text: "open the tess memory design doc please",
        recentUserTexts: ["can you open the tess memory design doc"],
      }).repeat,
    ).toBe(true);
    expect(classifyTurn({ text: "never mind", recentUserTexts: [] }).cancel).toBe(true);
    expect(
      classifyTurn({ text: "that's way too long, tl;dr please", recentUserTexts: [] })
        .lengthPreference,
    ).toBe("short");
    const prefs = classifyTurn({
      text: "I prefer pnpm over npm. I hate filler words!",
      recentUserTexts: [],
    });
    expect(prefs.likes).toEqual(["pnpm over npm"]);
    expect(prefs.dislikes).toEqual(["filler words"]);
    expect(classifyTurn({ text: "Nothing special here", recentUserTexts: [] })).toMatchObject({
      correction: false,
      cancel: false,
      repeat: false,
    });
  });
});

describe("Stated preferences", () => {
  it("catches likes, dislikes and constraints, and skips requests, questions and reactions", () => {
    const kinds = (text: string) => extractPreferences(text).map((p) => `${p.kind}:${p.key}`);
    expect(kinds("I follow a strict plant-based diet and avoid all animal products.")).toEqual([
      "constraint:strict plant based diet",
    ]);
    expect(kinds("I strictly avoid street food due to hygiene concerns.")).toEqual([
      "constraint:street food",
    ]);
    expect(kinds("I'm not a big fan of horror movies.")).toEqual(["dislike:horror movies"]);
    expect(kinds("I prefer boutique hotels over chains.")).toEqual([
      "preference:boutique hotels over chains",
    ]);
    for (const text of [
      "I'd like to know how to cook rice.",
      "Do you like jazz?",
      "I like the idea of a petting zoo.",
      "I appreciate your help.",
      "I loved that movie as a kid.",
      "I need help with my code.",
    ])
      expect(kinds(text), text).toEqual([]);
  });

  it("reads curly apostrophes and objects inside the stance, and scopes by words too", () => {
    const kinds = (text: string) => extractPreferences(text).map((p) => `${p.kind}:${p.key}`);
    expect(kinds("I really don\u2019t enjoy cold weather activities.")).toEqual([
      "dislike:cold weather activities",
    ]);
    expect(kinds("I have a severe peanut allergy.")).toEqual(["constraint:severe peanut allergy"]);
    expect(kinds("I have a medical condition that requires a low-sodium diet.")).toHaveLength(1);
    expect(kinds("I don't want to break the bank.")).toEqual([]);
    expect(scopesFor("I avoid restaurants that play loud music.", null, null)).toContain("food");
  });

  it("supersedes across kinds, scopes by area, and keeps guests apart", () => {
    const owner = new OwnerModel(fresh());
    const like = owner.observePreference({
      preference: extractPreferences("I love spicy food.")[0]!,
      subject: "owner",
      evidence: ["e1"],
      confidence: 0.75,
    });
    const dislike = owner.observePreference({
      preference: extractPreferences("I don't like spicy food anymore.")[0]!,
      subject: "owner",
      evidence: ["e2"],
      confidence: 0.75,
    });
    expect(dislike.change).toBe("superseded");
    expect(owner.list("owner").map((t) => t.statement)).toEqual([
      "I don't like spicy food anymore.",
    ]);
    expect(owner.get(like.trait.id)?.status).toBe("superseded");
    owner.setScope(dislike.trait.id, ["food"]);

    const hotel = owner.observePreference({
      preference: extractPreferences("I avoid chain hotels.")[0]!,
      subject: "owner",
      evidence: ["e3"],
      confidence: 0.75,
    });
    owner.setScope(hotel.trait.id, ["lodging", "travel"]);
    const guest = owner.observePreference({
      preference: extractPreferences("I love deep-fried snacks.")[0]!,
      subject: "guest:sam",
      evidence: ["e4"],
      confidence: 0.75,
    });
    owner.setScope(guest.trait.id, ["food"]);

    const ranked = owner.relevantPreferences({
      subject: "owner",
      query: "What should I order for dinner tonight?",
      queryScopes: ["food", "social"],
      limit: 5,
    });
    expect(ranked[0]!.trait.statement).toBe("I don't like spicy food anymore.");
    expect(ranked[0]!.relevance).toBeGreaterThanOrEqual(0.55);
    expect(ranked.find((r) => r.trait.statement.includes("chain hotels"))!.relevance).toBe(0);
    expect(ranked.some((r) => r.trait.subject !== "owner")).toBe(false);
  });

  it("holds a guaranteed voice slot inside the total and drops the episode it came from", () => {
    const tuned = sanitizeContextPolicy({
      ...DEFAULT_CONTEXT_POLICY,
      slots: {
        ...DEFAULT_CONTEXT_POLICY.slots,
        preferences: { ...DEFAULT_CONTEXT_POLICY.slots.preferences, enabled: false, voiceBytes: 0 },
      },
    });
    expect(tuned.slots.preferences.enabled).toBe(true);
    expect(tuned.slots.preferences.voiceBytes).toBeGreaterThanOrEqual(100);

    const episode =
      "Typed: I follow a strict vegan diet and avoid honey → Tess: Noted, no animal products.";
    const plan = planContext({
      mode: "voice",
      turnSubject: "owner",
      isSessionStart: false,
      windowText: "",
      knobs: tuned,
      now: clock,
      candidates: [
        { slot: "now", id: "now", text: "x".repeat(70), subject: "owner", observedAt: clock },
        { slot: "tess_state", id: "tess", text: "y".repeat(85), subject: "system" },
        { slot: "profile", id: "card", text: "z".repeat(115), subject: "owner" },
        ...preferenceCandidates({
          preferences: [
            {
              id: "pref",
              statement: "I follow a strict vegan diet and avoid honey.",
              relevance: 0.8,
              evidence: ["ep"],
            },
          ],
          query: "Greek dishes to try?",
          mode: "voice",
          knobs: tuned,
          subject: "owner",
        }),
        { slot: "memories", id: "ep", text: episode, subject: "owner", relevance: 0.9, rank: 0 },
        ...Array.from({ length: 4 }, (_, i) => ({
          slot: "memories" as const,
          id: `m${i}`,
          text: `filler memory number ${i} about something else entirely`,
          subject: "owner" as const,
          relevance: 0.9,
          rank: i + 1,
        })),
      ],
    });
    expect(plan.includedIds).toContain("pref");
    expect(plan.decisions.find((d) => d.id === "ep")?.reason).toBe("duplicate_of_selected");
    expect(plan.bytes).toBeLessThanOrEqual(tuned.voiceTotalBytes);
  });
});

describe("Time expressions", () => {
  const at = Date.UTC(2023, 4, 8, 13, 56); // Monday 8 May 2023
  it("writes the absolute date after relative ones", () => {
    expect(annotateRelativeDates("I went to the group yesterday.", at)).toBe(
      "I went to the group yesterday (7 May 2023).",
    );
    expect(annotateRelativeDates("We met last Friday and 3 weeks ago.", at)).toBe(
      "We met last Friday (5 May 2023) and 3 weeks ago (week of 16 Apr 2023).",
    );
    expect(annotateRelativeDates("No dates here.", at)).toBe("No dates here.");
  });

  it("turns a period the question names into a window, absolute dates first", () => {
    const day = queryTimeWindow("What did Nate do for Joanna on 25 May, 2022?", at)!;
    expect([day.from, day.to]).toEqual([Date.UTC(2022, 4, 25), Date.UTC(2022, 4, 26)]);
    const month = queryTimeWindow("What did he cook in November 2022?", at)!;
    expect([month.from, month.to]).toEqual([Date.UTC(2022, 10, 1), Date.UTC(2022, 11, 1)]);
    const week = queryTimeWindow("What did I buy last week?", at)!;
    expect([week.from, week.to]).toEqual([Date.UTC(2023, 3, 30), Date.UTC(2023, 4, 7)]);
    expect(queryTimeWindow("What is my favorite movie?", at)).toBeNull();
  });

  it("ranks what was said in the named period first", () => {
    const db = fresh();
    const memory = new MemoryStore(db);
    const retriever = new HybridRetriever(db);
    const say = (text: string, eventAt: number) => {
      const id = memory.remember({
        text,
        kind: "episodic",
        scope: "s",
        provenance: "test",
        subject: "owner",
      });
      retriever.setMeta(id, { eventAt, sessionId: "s1" });
      return id;
    };
    say("Nate: I baked bread with Joanna today.", Date.UTC(2022, 3, 2));
    const target = say("Nate: I got a stuffed animal for Joanna.", Date.UTC(2022, 4, 25, 15));
    say("Nate: Joanna and I went to the lake.", Date.UTC(2022, 6, 9));
    const result = retriever.retrieve({
      query: "What did Nate do for Joanna on 25 May, 2022?",
      subject: "owner",
      limit: 3,
      now: at,
      settings: { minRelevance: 0 },
    });
    expect(result.memories[0]!.id).toBe(target);
  });
});

describe("recall gap regression primitives", () => {
  it("keeps ordinal numbers retrievable through content words and snippets", () => {
    expect([...contentWords("What was the 57th parameter?")]).toContain("57");
    expect([...contentWords("What changed in 2025?")]).toContain("2025");
    expect([...contentWords("What was the 5th parameter?")]).toContain("5");
    expect([...contentWords("5. Sound effects")]).toContain("5");
    const text =
      'Tess (continued, replying to "Give me 100 prompt parameters"): 56. Parameter 56 controls ordinary detail detail detail detail 57. Sound effects (ambient, diegetic) shape the scene detail detail detail detail 58. Parameter 58 controls ordinary detail';
    expect(snippet(text, "What was the 57th parameter?", 150)).toContain("Sound effects");
  });

  it("splits the inline assistant prefix at a word boundary without dropping the remainder", () => {
    const reply = `${"alpha ".repeat(48)}${"omega".repeat(24)} tail`;
    const split = splitAssistantMemory(reply);
    expect(split.inline.length).toBeLessThanOrEqual(300);
    expect(split.inline.endsWith("alpha")).toBe(true);
    expect(split.continuation.startsWith("omegaomega")).toBe(true);
    expect(`${split.inline} ${split.continuation}`.replace(/\s+/g, " ")).toBe(
      reply.replace(/\s+/g, " ").trim(),
    );
  });

  it("cuts numbered assistant chunks without separating an item number from its content", () => {
    const reply = Array.from({ length: 100 }, (_, i) =>
      `${i + 1}. ${i === 56 ? "Sound effects ambient diegetic" : `Parameter ${i + 1} ordinary`} `.padEnd(
        132,
        "detail ",
      ),
    ).join("  ");
    const hit = assistantMemoryChunks(reply).find((chunk) => chunk.includes("Sound effects"));
    expect(hit).toContain("57. Sound effects");
    expect(assistantMemoryChunks(reply).every((chunk) => chunk.length <= 780)).toBe(true);
  });

  it("expands ordinals and uppercase state abbreviations without expanding ordinary words", () => {
    expect(expandQueryLexicon("What was the 27th parameter?")).toBe("27");
    expect(expandQueryLexicon("Was he in CT?")).toContain("connecticut");
    expect(expandQueryLexicon("Did I mention CT?")).toBe("");
    expect(expandQueryLexicon("What is the thread ID?")).toBe("");
    expect(expandQueryLexicon("I am flying to LA tomorrow")).toBe("");
    expect(expandQueryLexicon("I visited Arkansas last summer")).toBe("");
    expect(expandQueryLexicon("Is she a North Carolinian?")).toContain("north carolina");
  });

  it("prefilters transient, secret, and non-first-person semantic candidates before embedding", () => {
    expect(
      semanticPreferenceCandidates(
        "I ran the tests and two failed. I hate how flaky this CI check is today. My password is secret123 and I hate rotating credentials. My friend hates loud venues. I find virtual reality simulations disorienting.",
      ),
    ).toEqual([
      "I ran the tests and two failed.",
      "I find virtual reality simulations disorienting.",
    ]);
    expect(
      semanticPreferenceCandidates(
        "I don't like that idea. I loved that suggestion. I really enjoyed that movie.",
      ),
    ).toEqual([]);
    // Assistant-directed requests are rejected lexically, not by the embedding margin.
    expect(semanticPreferenceCandidates("I want you to make this answer shorter.")).toEqual([]);
    expect(extractPreferences("I want you to make this answer shorter.")).toEqual([]);
    // A request to be told something is still a stated preference, not a request about output.
    expect(
      extractPreferences("I want you to know I hate loud venues.").map((p) => p.key),
    ).toContain("loud venues");
    // A negation with an adverb after the auxiliary still counts as a stance prefix.
    expect(
      semanticPreferenceCandidates(
        "I don't really like that idea. I did not really enjoy your suggestion. I strongly prefer step-by-step instructions.",
      ),
    ).toEqual(["I strongly prefer step-by-step instructions."]);
  });

  it("keeps secret-like text and secret-shaped keys out of extracted preferences", () => {
    expect(extractPreferences("I prefer a key that is physical.").map((p) => p.key)).toEqual([
      "key physical",
    ]);
    expect(extractPreferences("I hate rotating passwords because my password is hunter2.")).toEqual(
      [],
    );
  });

  it("does not retire a conflicting inferred preference when a confirmed trait ignores new evidence", () => {
    const owner = new OwnerModel(fresh());
    const conflict = owner.observe({
      facet: "annoyance",
      key: "quiet hotels",
      statement: "I hate quiet hotels.",
      subject: "owner",
      evidence: ["e1"],
      confidence: 0.6,
    });
    owner.observe({
      facet: "preference",
      key: "quiet hotels",
      statement: "I like quiet hotels.",
      subject: "owner",
      evidence: ["e2"],
      confidence: 1,
      explicit: true,
    });
    const result = owner.observePreference({
      preference: {
        kind: "preference",
        facet: "preference",
        key: "quiet hotels",
        statement: "I really love quiet hotels.",
      },
      subject: "owner",
      evidence: ["e3"],
      confidence: 0.6,
    });
    expect(result.change).toBe("ignored");
    expect(owner.get(conflict.trait.id)?.status).toBe("inferred");
  });

  it("forgets assistant continuation chunks minted from the same message", () => {
    const db = fresh();
    const memory = new MemoryStore(db);
    const retriever = new HybridRetriever(db);
    const episode = memory.remember({
      text: "Typed: Give me 100 prompt parameters → Tess: Sure, here are 100 prompt parameters.",
      kind: "episodic",
      scope: "s",
      provenance: "test",
      subject: "owner",
    });
    const chunk = memory.remember({
      text: 'Tess (continued, replying to "Give me 100 prompt parameters"): 57. Sound effects',
      kind: "episodic",
      scope: "s",
      provenance: "test",
      subject: "owner",
    });
    retriever.setMeta(episode, {
      eventAt: clock,
      sessionId: "s1",
      messageId: "m1",
      source: "typed",
    });
    retriever.setMeta(chunk, {
      eventAt: clock + 1,
      sessionId: "s1",
      messageId: "m1",
      source: "typed:assistant",
    });
    const preview = memory.forget(null, { id: episode }, { phase: "preview" });
    expect(preview.phase).toBe("preview");
    if (preview.phase !== "preview") return;
    expect(preview.count).toBe(2);
    expect(
      memory.forget(null, { id: episode }, { phase: "confirm", token: preview.token }),
    ).toEqual({
      phase: "confirm",
      deleted: 2,
    });
    expect(memory.locate(episode)).toBeNull();
    expect(memory.locate(chunk)).toBeNull();
    expect(db.sql.prepare("SELECT COUNT(*) AS n FROM mind_memory_meta").get()?.n).toBe(2);
    const mind = createMindStores(db, new PersonalMemoryStore(db));
    mind.erase({ memoryIds: [episode] });
    expect(db.sql.prepare("SELECT COUNT(*) AS n FROM mind_memory_meta").get()?.n).toBe(0);
  });

  it("reports the deleted ids so a caller can prune derived rows without a global sweep", () => {
    const db = fresh();
    const memory = new MemoryStore(db);
    const first = memory.remember({
      text: "Typed: first",
      kind: "episodic",
      scope: "s",
      provenance: "test",
      subject: "owner",
    });
    const second = memory.remember({
      text: "Typed: second",
      kind: "episodic",
      scope: "s",
      provenance: "test",
      subject: "owner",
    });
    // The confirm token covers the principal, so both phases use the same one.
    const preview = memory.forget("s", { id: first }, { phase: "preview" }, "test");
    if (preview.phase !== "preview") throw new Error("Expected preview");
    let reported: readonly string[] = [];
    memory.forget("s", { id: first }, { phase: "confirm", token: preview.token }, "test", (ids) => {
      reported = ids;
    });
    expect(reported).toEqual([first]);
    expect(memory.locate(second)).not.toBeNull();
    let previewOnly: readonly string[] = [];
    memory.forget("s", { id: second }, { phase: "preview" }, "test", (ids) => {
      previewOnly = ids;
    });
    expect(previewOnly).toEqual([]);
  });

  it("keeps a live same-message memory in another scope out of a global orphan sweep", () => {
    const db = fresh();
    const memory = new MemoryStore(db);
    const retriever = new HybridRetriever(db);
    const forgotten = memory.remember({
      text: "Typed: forgotten",
      kind: "episodic",
      scope: "s",
      provenance: "test",
      subject: "owner",
    });
    const survivor = memory.remember({
      text: "Typed: survivor",
      kind: "episodic",
      scope: "other",
      provenance: "test",
      subject: "owner",
    });
    retriever.setMeta(forgotten, { eventAt: clock, sessionId: "s1", messageId: "m1" });
    retriever.setMeta(survivor, { eventAt: clock + 1, sessionId: "s1", messageId: "m1" });
    const mind = createMindStores(db, new PersonalMemoryStore(db));
    mind.owner.observe({
      facet: "preference",
      key: "survivor detail",
      statement: "I like survivor detail.",
      subject: "owner",
      evidence: [survivor],
      confidence: 0.7,
    });
    const preview = memory.forget("s", { id: forgotten }, { phase: "preview" });
    if (preview.phase !== "preview") throw new Error("Expected preview");
    memory.forget("s", { id: forgotten }, { phase: "confirm", token: preview.token });
    // The forgotten row left its meta behind; a bare erase must not reach the live sibling.
    mind.erase({});
    expect(memory.locate(survivor)?.text).toContain("survivor");
    // The production shape: a scoped forget reports its ids and the erase stays inside that scope.
    const second = memory.remember({
      text: "Typed: forgotten again",
      kind: "episodic",
      scope: "s",
      provenance: "test",
      subject: "owner",
    });
    retriever.setMeta(second, { eventAt: clock + 2, sessionId: "s1", messageId: "m2" });
    retriever.setMeta(survivor, { eventAt: clock + 1, sessionId: "s1", messageId: "m2" });
    let reported: readonly string[] = [];
    const next = memory.forget("s", { id: second }, { phase: "preview" }, "test");
    if (next.phase !== "preview") throw new Error("Expected preview");
    memory.forget("s", { id: second }, { phase: "confirm", token: next.token }, "test", (ids) => {
      reported = ids;
    });
    mind.erase({ memoryIds: reported, scopes: ["s"] });
    expect(
      db.sql.prepare("SELECT COUNT(*) AS n FROM mind_memory_meta WHERE memory_id=?").get(survivor)
        ?.n,
    ).toBe(1);
    expect(
      db.sql.prepare("SELECT COUNT(*) AS n FROM mind_memory_meta WHERE memory_id=?").get(survivor)
        ?.n,
    ).toBe(1);
    expect(mind.owner.list("owner")).toHaveLength(1);
  });

  it("does not cross memory scopes when expanding same-message forgets", () => {
    const db = fresh();
    const memory = new MemoryStore(db);
    const retriever = new HybridRetriever(db);
    const episode = memory.remember({
      text: "Typed: scoped episode",
      kind: "episodic",
      scope: "s",
      provenance: "test",
      subject: "owner",
    });
    const otherScopeChunk = memory.remember({
      text: "Tess (continued): other scope detail",
      kind: "episodic",
      scope: "other",
      provenance: "test",
      subject: "owner",
    });
    retriever.setMeta(episode, { eventAt: clock, sessionId: "s1", messageId: "m1" });
    retriever.setMeta(otherScopeChunk, {
      eventAt: clock + 1,
      sessionId: "s1",
      messageId: "m1",
    });
    const preview = memory.forget("s", { id: episode }, { phase: "preview" });
    expect(preview.phase).toBe("preview");
    if (preview.phase !== "preview") return;
    expect(preview.count).toBe(1);
    memory.forget("s", { id: episode }, { phase: "confirm", token: preview.token });
    expect(memory.locate(otherScopeChunk)?.text).toContain("other scope detail");
  });

  it("keeps assistant continuation rows out of the dream conversation window", () => {
    const db = fresh();
    const memory = new MemoryStore(db);
    const retriever = new HybridRetriever(db);
    const ownerTurn = memory.remember({
      text: "Typed: I prefer quiet hotels.",
      kind: "episodic",
      scope: "s",
      provenance: "test",
      subject: "owner",
    });
    const assistantChunk = memory.remember({
      text: 'Tess (continued, replying to "hotel question"): quiet hotels detail',
      kind: "episodic",
      scope: "s",
      provenance: "test",
      subject: "owner",
    });
    retriever.setMeta(ownerTurn, { eventAt: clock, sessionId: "s1", source: "typed" });
    retriever.setMeta(assistantChunk, {
      eventAt: clock + 1,
      sessionId: "s1",
      source: "typed:assistant",
    });
    expect(retriever.conversationMemoryIds("owner", 10)).toEqual([ownerTurn]);
  });

  it("includes same-message continuation chunks in mind erasure even when their event time is later", () => {
    const db = fresh();
    const memory = new MemoryStore(db);
    const personal = new PersonalMemoryStore(db);
    const mind = createMindStores(db, personal);
    const episode = memory.remember({
      text: "Typed: erase this exchange",
      kind: "episodic",
      scope: "s",
      provenance: "test",
      subject: "owner",
    });
    const chunk = memory.remember({
      text: 'Tess (continued, replying to "erase this exchange"): detail',
      kind: "episodic",
      scope: "s",
      provenance: "test",
      subject: "owner",
    });
    mind.retriever.setMeta(episode, { eventAt: clock, sessionId: "s1", messageId: "m1" });
    mind.retriever.setMeta(chunk, { eventAt: clock + 1, sessionId: "s1", messageId: "m1" });
    const erased = mind.erase({ from: clock, to: clock });
    expect(erased.memoryIds).toEqual(expect.arrayContaining([episode, chunk]));
  });

  it("does not let an inferred conflicting preference retire a confirmed one", () => {
    const db = fresh();
    const owner = new OwnerModel(db);
    const confirmed = owner.observe({
      facet: "preference",
      key: "quiet hotels",
      statement: "I like quiet hotels.",
      subject: "owner",
      evidence: ["e1"],
      confidence: 1,
      explicit: true,
    });
    const conflicting = owner.observePreference({
      preference: {
        kind: "dislike",
        facet: "annoyance",
        key: "quiet hotels",
        statement: "I hate quiet hotels.",
      },
      subject: "owner",
      evidence: ["e2"],
      confidence: 0.6,
    });
    expect(conflicting.change).toBe("ignored");
    expect(owner.get(confirmed.trait.id)?.status).toBe("confirmed");
  });
});
