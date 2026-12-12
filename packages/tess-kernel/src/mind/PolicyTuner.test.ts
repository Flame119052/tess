// oxlint-disable effecttsgo/node-builtin-import -- builds a throwaway database on disk.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import { MemoryStore } from "../memory/MemoryStore.ts";
import { TessDatabase } from "../storage/TessDatabase.ts";
import { DEFAULT_SELECTION_SETTINGS } from "./AdaptiveRetrieval.ts";
import { DEFAULT_CONTEXT_POLICY } from "./ContextPolicy.ts";
import { DEFAULT_RETRIEVAL_SETTINGS, HybridRetriever } from "./HybridRetriever.ts";
import {
  policyNeighbors,
  policyProbeSet,
  policySettingsJson,
  policyVerdict,
  scorePolicyProbe,
  splitProbeIds,
  summarizePolicy,
  type PolicyScore,
} from "./PolicyTuner.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) NodeFS.rmSync(dir, { recursive: true, force: true });
});

function seeded() {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "tess-tuner-"));
  dirs.push(dir);
  const db = new TessDatabase(dir, () => Date.UTC(2026, 11, 3));
  const memory = new MemoryStore(db);
  const retriever = new HybridRetriever(db);
  const turn = (text: string, session: string, source = "typed", layer = "episodic" as const) => {
    const id = memory.remember({
      text,
      kind: layer,
      scope: "tess/owner",
      provenance: "t",
      subject: "owner",
    });
    retriever.setMeta(id, { eventAt: Date.UTC(2026, 11, 1), sessionId: session, source });
    return id;
  };
  const a = [
    turn("Typed: the export bug in the billing CSV drops the last row", "s1"),
    turn("Typed: billing CSV export should keep the header row too", "s1"),
    turn("Typed: rerun the billing export tests after the CSV fix", "s1"),
  ];
  turn("Typed: plan the Porto trip for the conference in March", "s2");
  turn("Typed: book a Porto hotel near the conference venue please", "s2");
  // A dream-derived fact tagged with the session must never count as a recall.
  turn("Krish fixed the billing CSV export bug", "s1", "dream", "episodic");
  return { db, retriever, a };
}

describe("PolicyTuner", () => {
  it("probes only raw turns from sessions with enough siblings, and never retrieves the probe itself", () => {
    const { db, retriever, a } = seeded();
    const { probes, sessionOf } = policyProbeSet(db);
    expect(probes.map((p) => p.id).toSorted()).toEqual([...a].toSorted());
    expect(probes.every((p) => !p.text.startsWith("Typed:"))).toBe(true);
    expect(sessionOf.size).toBe(5);

    const probe = probes.find((p) => p.id === a[0])!;
    const settings = {
      contextPolicy: DEFAULT_CONTEXT_POLICY,
      retrieval: { ...DEFAULT_RETRIEVAL_SETTINGS, mode: "fts" as const },
      selection: DEFAULT_SELECTION_SETTINGS,
    };
    const scored = scorePolicyProbe({
      retriever,
      probe,
      queryEmbedding: undefined,
      settings,
      sessionOf,
      cache: new Map(),
    });
    expect(scored.chat.hit).toBe(true);
    const r = retriever.retrieve({
      query: probe.text,
      subject: "owner",
      settings: settings.retrieval,
      excludeIds: new Set([probe.id]),
    });
    expect(r.memories.some((m) => m.id === probe.id)).toBe(false);
  });

  it("splits by a salted hash and proposes distinct one-knob neighbours", () => {
    const ids = Array.from({ length: 40 }, (_, i) => `m${i}`);
    const one = splitProbeIds(ids, "salt-a", 100);
    expect(one.cheap.length + one.gate.length).toBe(40);
    expect(one.cheap.some((id) => one.gate.includes(id))).toBe(false);
    expect(splitProbeIds(ids, "salt-b", 100).gate).not.toEqual(one.gate);

    const base = {
      contextPolicy: DEFAULT_CONTEXT_POLICY,
      retrieval: DEFAULT_RETRIEVAL_SETTINGS,
      selection: DEFAULT_SELECTION_SETTINGS,
    };
    const variants = policyNeighbors(base);
    const keys = new Set(variants.map(policySettingsJson));
    expect(keys.size).toBe(variants.length);
    expect(keys.has(policySettingsJson(base))).toBe(false);
    expect(
      variants.every(
        (v) => v.contextPolicy.voiceTotalBytes === DEFAULT_CONTEXT_POLICY.voiceTotalBytes,
      ),
    ).toBe(true);
  });

  it("gates on a two-probe margin, no mode regression, and the voice byte budget", () => {
    const score = (vh: number, ch: number, vb = 100 * 30): PolicyScore => ({
      voice: { n: 30, hits: vh, offThread: 0, bytes: vb, useful: 0 },
      chat: { n: 30, hits: ch, offThread: 0, bytes: 9000, useful: 0 },
    });
    const base = score(10, 12);
    expect(policyVerdict(base, score(11, 12), "gate").accepted).toBe(false);
    expect(policyVerdict(base, score(11, 13), "gate").accepted).toBe(true);
    expect(policyVerdict(base, score(9, 16), "gate").reasons).toContain("one mode got worse");
    expect(policyVerdict(base, score(12, 13, 4000), "gate").accepted).toBe(false);
    const small = { voice: { ...base.voice, n: 10 }, chat: { ...base.chat, n: 10 } };
    expect(policyVerdict(small, score(14, 14), "gate").accepted).toBe(false);
    expect(summarizePolicy([]).voice.n).toBe(0);
  });
});
