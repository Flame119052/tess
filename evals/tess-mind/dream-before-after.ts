// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-date -- synchronous local eval code runs outside Effect.
// Dreaming with the eval answerer, before vs after, on synthetic episodes: alias resolution,
// current-vs-stale facts, skills promoted from repeated work, and how many proposed ops the kernel
// validator rejected. Same prompt, parser and applier as TessMindService.dream.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import {
  DREAM_V2_SYSTEM_PROMPT,
  MemoryStore,
  PersonalMemoryStore,
  TessDatabase,
  createMindStores,
  dreamV2Prompt,
  parseDreamV2,
} from "../../packages/tess-kernel/src/index.ts";
import { ANSWERER, chat, newUsage } from "./lib/model.ts";

const { values } = NodeUtil.parseArgs({
  options: { out: { type: "string", default: "/Volumes/DellSSD/tess-bench/results" } },
});

const DAY = 86_400_000;
const T0 = Date.parse("2026-06-01T09:00:00Z");
const EPISODES: [number, string][] = [
  [0, "Typed: my sister Maya lives in Lisbon, she's a nurse there"],
  [3, "Typed: remind me to call my sister on Sunday"],
  [5, "Typed: the side project is Tessellate, it's a tiling puzzle game"],
  [
    9,
    "Typed: Tessellate export is broken again, I fixed it by clearing the build cache and rerunning vp build",
  ],
  [12, "Typed: my boss Priya wants the roadmap by Friday"],
  [20, "Typed: I edit everything in Neovim"],
  [30, "Typed: Tessellate export broke again, cleared the build cache and reran vp build, fixed"],
  [41, "Typed: tried fixing the flaky CI by bumping the timeout, didn't help"],
  [60, "Typed: Maya moved from Lisbon to Porto last week"],
  [75, "Typed: I switched from Neovim to Zed, much nicer"],
  [80, "Typed: Tessellate export failed once more, build cache clear plus vp build fixed it again"],
  [90, "Typed: the dashboard is Grafana, alerts go to the homelab channel"],
];

const PROBES = {
  aliases: [
    ["my sister", "maya"],
    ["the side project", "tessellate"],
    ["my boss", "priya"],
    ["the dashboard", "grafana"],
  ],
  current: [
    ["maya", "porto", "lisbon"],
    ["krish", "zed", "neovim"],
  ],
} as const;

const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "tess-dream-"));
const usage = newUsage();
try {
  const db = new TessDatabase(dir);
  const memory = new MemoryStore(db);
  const mind = createMindStores(db, new PersonalMemoryStore(db));
  const sources = EPISODES.map(([d, text]) => {
    const id = memory.remember({
      text,
      kind: "episodic",
      scope: "tess/owner",
      provenance: "synthetic",
      subject: "owner",
    });
    return { id, text, at: T0 + d * DAY, layer: "episodic" };
  });

  const measure = () => {
    const aliasHits = PROBES.aliases.filter(([phrase, name]) => {
      const r = mind.graph.resolve(phrase, "owner");
      return r.status === "resolved" && r.entity.name.toLowerCase().includes(name);
    }).length;
    const current = PROBES.current.map(([who, now, stale]) => {
      const facts = mind.graph
        .entities("owner")
        .filter((e) => e.name.toLowerCase().includes(who))
        .flatMap((e) => mind.graph.factsAbout(e.id).map((f) => f.fact.toLowerCase()));
      return {
        who,
        hasCurrent: facts.some((f) => f.includes(now)),
        hasStaleLive: facts.some((f) => f.includes(stale) && !f.includes(now)),
      };
    });
    return {
      aliasResolution: aliasHits / PROBES.aliases.length,
      currentFactCorrect:
        current.filter((c) => c.hasCurrent && !c.hasStaleLive).length / current.length,
      staleFactLive: current.filter((c) => c.hasStaleLive).length / current.length,
      entities: mind.graph.stats("owner"),
      skills: mind.skills.list("owner").map((s) => ({
        name: s.name,
        status: s.status,
        successes: s.successes,
        failures: s.failures,
      })),
      traits: mind.owner.list("owner").length,
    };
  };

  const before = measure();
  const started = performance.now();
  const completion = await chat(
    ANSWERER,
    [
      { role: "system", content: DREAM_V2_SYSTEM_PROMPT },
      { role: "user", content: dreamV2Prompt(sources) },
    ],
    { maxTokens: 1800, usage, cacheTag: "dream-v2-eval" },
  );
  const parsed = parseDreamV2(completion.text, sources);
  const applied = mind.dream.apply({
    ops: parsed.ops,
    subject: "owner",
    scope: "tess/owner",
    actor: "dream-eval",
  });
  const after = measure();
  const result = {
    model: ANSWERER.name,
    episodes: EPISODES.length,
    proposedOps: parsed.ops.length + parsed.rejected.length,
    rejectedByValidator: parsed.rejected.map((r) => r.reason),
    applied: applied.applied.length,
    skippedByApplier: applied.skipped.map((s) => s.reason),
    dreamMs: Math.round(performance.now() - started),
    usage,
    before,
    after,
  };
  console.log(JSON.stringify(result, null, 1));
  NodeFS.mkdirSync(values.out!, { recursive: true });
  NodeFS.writeFileSync(
    `${values.out}/dream-before-after-${Date.now()}.json`,
    JSON.stringify({ ...result, raw: completion.text }, null, 2),
  );
  db.close();
} finally {
  NodeFS.rmSync(dir, { recursive: true, force: true });
}
