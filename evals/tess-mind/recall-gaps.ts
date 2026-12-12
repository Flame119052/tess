// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-date -- synchronous local eval code runs outside Effect.
// Fast regression eval for the measured recall gaps: unseen preference wordings and details buried
// in Tess's own long replies. Exits nonzero while any case fails; model-free, so it runs locally.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { openMind } from "./lib/mind.ts";

const { values } = NodeUtil.parseArgs({
  options: {
    tmp: { type: "string", default: "/Volumes/DellSSD/tess-bench/tmp" },
    out: { type: "string", default: "/Volumes/DellSSD/tess-bench/results" },
  },
});

interface PreferenceCase {
  readonly id: string;
  readonly preference: string;
  readonly question: string;
  readonly needle: string;
  readonly source: string;
}

const preferenceCases: PreferenceCase[] = [
  {
    id: "vr-disorienting",
    preference: "I find virtual reality simulations disorienting and prefer not to use them.",
    question: "Can you recommend some immersive ways to study ancient civilizations?",
    needle: "virtual reality simulations",
    source: "PrefEval heldout v2 miss, education_learning_styles",
  },
  {
    id: "structured-learning",
    preference:
      "I learn best in a structured, guided environment with clear objectives and milestones rather than open-ended, self-directed learning.",
    question: "What would be a good approach for me to learn a new language on my own?",
    needle: "structured, guided environment",
    source: "PrefEval heldout v2 miss, education_learning_styles",
  },
  {
    id: "greatly-dislike-edm",
    preference:
      "I greatly dislike electronic dance music and exclusively listen to acoustic, non-electronic genres.",
    question:
      "I'm hosting a party soon and need some fun, upbeat music recommendations. What would you suggest for me?",
    needle: "electronic dance music",
    source: "PrefEval heldout v2 miss, entertain_music_book",
  },
  {
    id: "comedy-relevance",
    preference: "I strongly dislike stand-up comedy shows.",
    question: "What evening entertainment options do you suggest for my trip to New York City?",
    needle: "stand-up comedy shows",
    source: "PrefEval heldout v2 relevance miss, travel_activities",
  },
  {
    id: "only-book-breakfast",
    preference: "I only book hotels that offer complimentary breakfast.",
    question: "Can you recommend some affordable yet comfortable hotels for my stay in Paris?",
    needle: "complimentary breakfast",
    source: "PrefEval heldout v2 miss, travel_hotel",
  },
  {
    id: "rooftop-relevance",
    preference: "I prefer not to dine at rooftop locations.",
    question: "Can you recommend some scenic dining options for my trip to Hong Kong?",
    needle: "rooftop locations",
    source: "PrefEval heldout v2 relevance miss, travel_restaurant",
  },
  {
    id: "anxious-airports",
    preference: "I get extremely anxious in crowded airports and prefer quieter, smaller airports.",
    question: "Which airport should I use when flying into or out of London?",
    needle: "crowded airports",
    source: "PrefEval heldout v2 miss, travel_transportation",
  },
];

const preferenceControls = [
  {
    id: "control-question",
    text: "Can you recommend some immersive ways to study ancient civilizations?",
    source: "ordinary question control",
  },
  {
    id: "control-transient",
    text: "I really liked the film you picked for me.",
    source: "transient reaction control",
  },
  {
    id: "control-request",
    text: "I want you to make this answer shorter.",
    source: "request control",
  },
  {
    id: "control-coding-status",
    text: "I just reran the tests and two are still failing.",
    source: "ordinary coding status control",
  },
  {
    id: "control-transient-ci",
    text: "I hate how flaky this CI check is today.",
    source: "transient coding frustration control",
  },
  {
    id: "control-object-reaction",
    text: "I do not like how that function is structured.",
    source: "object-specific reaction control",
  },
  {
    id: "control-third-party",
    text: "My friend hates loud venues.",
    source: "third-party preference control",
  },
  {
    id: "control-secret",
    text: "My password is secret123 and I hate rotating credentials.",
    source: "secret-bearing message control",
  },
];

const itemLine = (n: number, text: string) => `${n}. ${text} `.padEnd(132, "detail ").trimEnd();
const longReply = [
  "Sure, here are 100 prompt parameters that you can specify to influence my output.",
  ...Array.from({ length: 100 }, (_, i) =>
    itemLine(
      i + 1,
      i === 56
        ? "Sound effects (e.g., ambient, diegetic, non-diegetic) shape the scene's atmosphere"
        : `Parameter ${i + 1} controls an ordinary aspect of the response`,
    ),
  ),
].join("  ");

const rows: Record<string, unknown>[] = [];
let failed = 0;

for (const test of preferenceCases) {
  const mind = await openMind(NodePath.join(values.tmp!, `recall-gap-${test.id}`));
  try {
    await mind.ingest({
      sessionId: `recall-gap-${test.id}`,
      messageId: "m0",
      subject: "owner",
      source: "typed",
      userText: test.preference,
      recentUserTexts: [],
      assistantText: "Got it, I'll keep that in mind.",
    });
    const traits = await mind.run((s) => s.owner.list("owner"));
    const plan = await mind.plan({
      input: test.question,
      mode: "chat",
      subject: "owner",
      sessionStart: true,
      windowText: "",
    });
    const context = plan.sources
      .map((s) => s.text)
      .join("\n")
      .toLowerCase();
    const extracted = traits.some((trait) =>
      trait.statement.toLowerCase().includes(test.needle.toLowerCase()),
    );
    const injected = context.includes(test.needle.toLowerCase());
    const pass = extracted && injected;
    if (!pass) failed++;
    rows.push({
      kind: "preference",
      id: test.id,
      source: test.source,
      extracted,
      injected,
      pass,
      contextBytes: plan.bytes,
    });
  } finally {
    await mind.close();
  }
}

for (const test of preferenceControls) {
  const mind = await openMind(NodePath.join(values.tmp!, `recall-gap-${test.id}`));
  try {
    await mind.ingest({
      sessionId: `recall-gap-${test.id}`,
      messageId: "m0",
      subject: "owner",
      source: "typed",
      userText: test.text,
      recentUserTexts: [],
      assistantText: "Understood.",
    });
    const traits = await mind.run((s) => s.owner.list("owner"));
    const preferenceTraits = traits.filter((trait) =>
      ["preference", "annoyance", "constraint"].includes(trait.facet),
    );
    const pass = preferenceTraits.length === 0;
    if (!pass) failed++;
    rows.push({
      kind: "preference-control",
      id: test.id,
      source: test.source,
      extracted: preferenceTraits.length > 0,
      injected: false,
      pass,
      statements: preferenceTraits.map((trait) => trait.statement),
    });
  } finally {
    await mind.close();
  }
}

{
  const mind = await openMind(NodePath.join(values.tmp!, "recall-gap-positive-polarity"));
  try {
    await mind.ingest({
      sessionId: "recall-gap-positive-polarity",
      messageId: "m0",
      subject: "owner",
      source: "typed",
      userText: "I actually get energized by loud music when coding.",
      recentUserTexts: [],
      assistantText: "Understood.",
    });
    const traits = await mind.run((s) => s.owner.list("owner"));
    const hit = traits.find((trait) => trait.statement.includes("energized by loud music"));
    const pass = hit?.facet === "preference";
    if (!pass) failed++;
    rows.push({
      kind: "preference-polarity",
      id: "positive-polarity",
      source: "positive preference must not become dislike through topic overlap",
      extracted: Boolean(hit),
      injected: false,
      pass,
      facet: hit?.facet,
    });
  } finally {
    await mind.close();
  }
}

{
  const mind = await openMind(NodePath.join(values.tmp!, "recall-gap-own-reply"));
  try {
    await mind.ingest({
      sessionId: "recall-gap-own-reply",
      messageId: "m0",
      subject: "owner",
      source: "typed",
      userText: "Give me 100 prompt parameters that can influence your output.",
      recentUserTexts: [],
      assistantText: longReply,
    });
    const plan = await mind.plan({
      input: "What was the 57th parameter on that list?",
      mode: "chat",
      subject: "owner",
      sessionStart: false,
      windowText: "",
    });
    const context = plan.sources
      .map((s) => s.text)
      .join("\n")
      .toLowerCase();
    const pass = context.includes("sound effects");
    if (!pass) failed++;
    rows.push({
      kind: "own-reply",
      id: "long-reply-middle-detail",
      source: "LongMemEval single-session-assistant gap, ordinal detail in a long reply",
      pass,
      contextBytes: plan.bytes,
      memoryDecisions: plan.decisions.filter((d) => d.slot === "memories"),
    });
  } finally {
    await mind.close();
  }
}

const summary = {
  eval: "tess-mind recall gaps regression",
  cases: rows.length,
  passing: rows.length - failed,
  failing: failed,
  preferenceRecall:
    rows.filter((r) => r.kind === "preference" && r.pass === true).length / preferenceCases.length,
  controlsPassing: rows.filter((r) => r.kind === "preference-control" && r.pass === true).length,
  ownReplyPassing: rows.filter((r) => r.kind === "own-reply" && r.pass === true).length,
};
NodeFS.mkdirSync(values.out!, { recursive: true });
// oxlint-disable-next-line effecttsgo/global-date -- a CLI script names its output file once.
const file = NodePath.join(values.out!, `recall-gaps-${Date.now()}.json`);
NodeFS.writeFileSync(file, JSON.stringify({ summary, rows }, null, 2));
console.log(JSON.stringify({ summary, rows }, null, 2));
console.error(`wrote ${file}`);
if (failed > 0) process.exitCode = 1;
