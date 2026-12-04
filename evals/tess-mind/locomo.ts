// LoCoMo (locomo10) stratified local subset through Tess's kernel retrieval. Every dialogue turn is
// one dated memory (photo captions included, as other memory systems do). Categories 1-4 only:
// Mem0 and others exclude adversarial (5). Scores: evidence recall@k, LLM-judge J and token F1.
// Usage: locomo.ts [--per-category 15] [--k 10]
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { TessEmbedder } from "../../apps/server/src/tess/mind/TessEmbedder.ts";
import type { RetrievalMode } from "../../packages/tess-kernel/src/index.ts";
import {
  buildIndex,
  readAnswer,
  retrieveTop,
  type BuiltIndex,
  type HaystackItem,
} from "./lib/memoryIndex.ts";
import {
  ANSWERER,
  EVAL_TIER,
  JUDGE,
  judgeAnswer,
  mapLimit,
  newUsage,
  perItem,
} from "./lib/model.ts";
import { closeFrontier } from "./lib/frontier.ts";

const { values } = NodeUtil.parseArgs({
  options: {
    "per-category": { type: "string", default: "15" },
    k: { type: "string", default: "10" },
    concurrency: { type: "string", default: "4" },
    data: { type: "string", default: "/Volumes/DellSSD/tess-bench/locomo/locomo10.json" },
    out: { type: "string", default: "/Volumes/DellSSD/tess-bench/results" },
  },
});
const K = Number(values.k);
const CATEGORY: Record<number, string> = {
  1: "multi-hop",
  2: "temporal",
  3: "open-domain",
  4: "single-hop",
};

interface Turn {
  speaker: string;
  dia_id: string;
  text: string;
  blip_caption?: string;
}
interface Sample {
  sample_id: string;
  conversation: Record<string, unknown>;
  qa: { question: string; answer?: string | number; evidence?: string[]; category: number }[];
}

const MONTHS =
  "january february march april may june july august september october november december".split(
    " ",
  );
/** "1:56 pm on 8 May, 2023" */
function parseDate(s: string) {
  const m = /(\d+):(\d+)\s*(am|pm)\s+on\s+(\d+)\s+(\w+),?\s+(\d{4})/i.exec(s);
  if (!m) throw new Error(`Unparsed LoCoMo date: ${s}`);
  const hour = (Number(m[1]) % 12) + (m[3]!.toLowerCase() === "pm" ? 12 : 0);
  const month = MONTHS.indexOf(m[5]!.toLowerCase());
  return Date.UTC(Number(m[6]), month, Number(m[4]), hour, Number(m[2]));
}
const evidenceIds = (evidence: readonly string[] = []) =>
  evidence.flatMap((e) => [...e.matchAll(/D:?(\d+):(\d+)/g)].map((m) => `D${m[1]}:${m[2]}`));
const hash = (s: string) => NodeCrypto.createHash("sha1").update(s).digest("hex");
const tokens = (s: string) =>
  s
    .toLowerCase()
    .replace(/\b(a|an|the|and)\b/g, " ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
function f1(answer: string, gold: string) {
  const a = tokens(answer);
  const g = tokens(gold);
  const pool = [...g];
  let common = 0;
  for (const t of a) {
    const i = pool.indexOf(t);
    if (i >= 0) {
      common++;
      pool.splice(i, 1);
    }
  }
  if (!common) return 0;
  const p = common / a.length;
  const r = common / g.length;
  return (2 * p * r) / (p + r);
}

const samples = JSON.parse(NodeFS.readFileSync(values.data!, "utf8")) as Sample[];
const turnsOf = (s: Sample) => {
  const out: HaystackItem[] = [];
  let last = 0;
  for (const key of Object.keys(s.conversation).filter((k) => /^session_\d+$/.test(k))) {
    const at = parseDate(String(s.conversation[`${key}_date_time`]));
    last = Math.max(last, at);
    (s.conversation[key] as Turn[]).forEach((t, i) =>
      out.push({
        key: t.dia_id,
        group: t.dia_id,
        at: at + i * 60_000,
        text: `${t.speaker}: ${t.text}${t.blip_caption ? ` [shares ${t.blip_caption}]` : ""}`,
      }),
    );
  }
  return { turns: out, today: last + 86_400_000 };
};

const questions = samples.flatMap((s) =>
  s.qa
    .filter((q) => q.category in CATEGORY && q.answer !== undefined)
    .map((q) => ({ ...q, sample: s.sample_id })),
);
const subset = Object.keys(CATEGORY).flatMap((c) =>
  questions
    .filter((q) => q.category === Number(c))
    .toSorted((a, b) => hash(a.sample + a.question).localeCompare(hash(b.sample + b.question)))
    .slice(0, Number(values["per-category"])),
);
console.error(`LoCoMo subset: ${subset.length} questions`);

const embedder = await TessEmbedder.load("/Volumes/DellSSD/tess-models/bge-small-en-v1.5");
const usage = newUsage();
const judgeUsage = newUsage();
const grading: Promise<void>[] = [];
const indexes = new Map<string, { index: BuiltIndex; turns: HaystackItem[]; today: number }>();
const modes: RetrievalMode[] = ["fts", "hybrid"];
const started = performance.now();
let done = 0;
let rows: Record<string, unknown>[] = [];
try {
  for (const id of new Set(subset.map((q) => q.sample))) {
    const { turns, today } = turnsOf(samples.find((s) => s.sample_id === id)!);
    indexes.set(id, { index: await buildIndex(turns, embedder), turns, today });
  }
  rows = await mapLimit(subset, Number(values.concurrency), async (q) => {
    const conv = indexes.get(q.sample)!;
    const evidence = new Set(evidenceIds(q.evidence));
    const row: Record<string, unknown> = {
      sample: q.sample,
      category: CATEGORY[q.category],
      question: q.question,
      gold: String(q.answer),
    };
    const tops: Record<string, { text: string; at: number }[]> = {};
    for (const mode of modes) {
      const r = await retrieveTop(conv.index, embedder, q.question, mode, K, conv.today);
      const groups = r.items.map((x) => x.item.group);
      row[`${mode}Any`] = groups.some((g) => evidence.has(g));
      row[`${mode}All`] = evidence.size > 0 && [...evidence].every((g) => groups.includes(g));
      tops[mode] = r.items.map((x) => ({ text: x.item.text, at: x.item.at }));
    }
    tops.oracle = conv.turns
      .filter((t) => evidence.has(t.group))
      .map((t) => ({ text: t.text, at: t.at }));
    await Promise.all(
      ["fts", "hybrid", "oracle"].map(async (arm) => {
        const a = await readAnswer(ANSWERER, {
          question: q.question,
          today: conv.today,
          memories: tops[arm]!,
          usage,
        });
        grading.push(
          judgeAnswer(
            JUDGE,
            { question: q.question, gold: String(q.answer), answer: a.answer, prompt: "mem0" },
            judgeUsage,
          ).then((j) => {
            row[`${arm}J`] = j;
          }),
        );
        row[`${arm}F1`] = f1(a.answer, String(q.answer));
        row[`${arm}Answer`] = a.answer;
      }),
    );
    console.error(
      `[${++done}/${subset.length}] ${row.category} hybridAny=${row.hybridAny ? 1 : 0} answered`,
    );
    return row;
  });
  await Promise.all(grading);
} finally {
  for (const { index } of indexes.values()) index.close();
  closeFrontier();
}
const wallSeconds = (performance.now() - started) / 1000;

const mean = (xs: unknown[]) =>
  xs.length
    ? xs.reduce<number>((s, x) => s + (typeof x === "number" ? x : x ? 1 : 0), 0) / xs.length
    : 0;
const by = (key: string, filter: (r: Record<string, unknown>) => boolean = () => true) =>
  mean(rows.filter(filter).map((r) => r[key]));
const summary = {
  benchmark: "LoCoMo locomo10, categories 1-4 (stratified subset)",
  questions: rows.length,
  k: K,
  tier: EVAL_TIER,
  answerModel: ANSWERER.name,
  judgeModel: JUDGE.name,
  perItem: {
    answer: perItem(usage, rows.length),
    judge: perItem(judgeUsage, rows.length),
    wallSeconds: wallSeconds / Math.max(1, rows.length),
  },
  retrieval: Object.fromEntries(
    modes.map((m) => [m, { recallAny: by(`${m}Any`), recallAll: by(`${m}All`) }]),
  ),
  qa: Object.fromEntries(
    ["fts", "hybrid", "oracle"].map((arm) => [
      arm,
      {
        J: by(`${arm}J`),
        F1: by(`${arm}F1`),
        byCategory: Object.fromEntries(
          Object.values(CATEGORY).map((c) => [c, by(`${arm}J`, (r) => r.category === c)]),
        ),
      },
    ]),
  ),
  usage,
  judgeUsage,
};
NodeFS.mkdirSync(values.out!, { recursive: true });
const file = NodePath.join(values.out!, `locomo-${EVAL_TIER}-${Date.now()}.json`);
NodeFS.writeFileSync(file, JSON.stringify({ summary, rows }, null, 2));
console.log(JSON.stringify(summary, null, 2));
console.error(`wrote ${file}`);
