// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-date -- synchronous local eval code runs outside Effect.
// LoCoMo (locomo10) through Tess's kernel retrieval, categories 1-4 (Mem0 and others skip 5). Split
// by conversation: dev = the first 5 sample ids, held-out = the last 5. Scores: evidence recall@k,
// LLM-judge J, token F1. Usage: locomo.ts --split dev|heldout [--per-category 15] [--retrieval-only]
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { TessEmbedder } from "../../apps/server/src/tess/mind/TessEmbedder.ts";
import { TessReranker } from "../../apps/server/src/tess/mind/TessReranker.ts";
import { annotateRelativeDates, type RetrievalMode } from "../../packages/tess-kernel/src/index.ts";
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
    split: { type: "string", default: "dev" },
    "retrieval-only": { type: "boolean", default: false },
    neighbors: { type: "string", default: "0,0" },
    // "turn": one memory per utterance; "exchange": a turn and its reply, as Tess stores a turn.
    granularity: { type: "string", default: "turn" },
    "annotate-dates": { type: "boolean", default: false },
    "time-weight": { type: "string", default: "1" },
    feedback: { type: "string", default: "0,0" },
    rerank: { type: "string", default: "0" },
    reader: { type: "string", default: "v1" },
    categories: { type: "string", default: "" },
    arms: { type: "string", default: "fts,hybrid,oracle" },
    k: { type: "string", default: "10" },
    concurrency: { type: "string", default: "4" },
    data: { type: "string", default: "/Volumes/DellSSD/tess-bench/locomo/locomo10.json" },
    out: { type: "string", default: "/Volumes/DellSSD/tess-bench/results" },
  },
});
const K = Number(values.k);
const ARMS = values.arms!.split(",");
const NEIGHBORS = values.neighbors!.split(",").map(Number) as [number, number];
const [FB_HITS, FB_WEIGHT] = values.feedback!.split(",").map(Number) as [number, number];
if (values.split !== "dev" && values.split !== "heldout") throw new Error("--split dev|heldout");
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
    const said = (t: Turn) =>
      `${t.speaker}: ${t.text}${t.blip_caption ? ` [shares ${t.blip_caption}]` : ""}`;
    const turns = s.conversation[key] as Turn[];
    const step = values.granularity === "exchange" ? 2 : 1;
    for (let i = 0; i < turns.length; i += step) {
      const part = turns.slice(i, i + step);
      out.push({
        key: part[0]!.dia_id,
        group: part[0]!.dia_id,
        groups: part.map((t) => t.dia_id),
        session: key,
        at: at + i * 60_000,
        text: values["annotate-dates"]
          ? annotateRelativeDates(part.map(said).join(" → "), at)
          : part.map(said).join(" → "),
      });
    }
  }
  return { turns: out, today: last + 86_400_000 };
};

const splitIds = new Set(
  samples
    .map((s) => s.sample_id)
    .toSorted()
    .filter((_, i) => (values.split === "dev" ? i < 5 : i >= 5)),
);
const questions = samples
  .filter((s) => splitIds.has(s.sample_id))
  .flatMap((s) =>
    s.qa
      .filter((q) => q.category in CATEGORY && q.answer !== undefined)
      .map((q) => ({ ...q, sample: s.sample_id })),
  );
const categoryNumber = (name: string) => {
  if (/^\d+$/.test(name)) return Number(name);
  const found = Object.entries(CATEGORY).find(([, label]) => label === name);
  if (!found) throw new Error(`Unknown LoCoMo category: ${name}`);
  return Number(found[0]);
};
const wantedCategories = new Set(
  (values.categories ? values.categories.split(",") : Object.keys(CATEGORY)).map(categoryNumber),
);
const subset = Object.keys(CATEGORY)
  .filter((c) => wantedCategories.has(Number(c)))
  .flatMap((c) =>
    questions
      .filter((q) => q.category === Number(c))
      .toSorted((a, b) => hash(a.sample + a.question).localeCompare(hash(b.sample + b.question)))
      .slice(0, Number(values["per-category"])),
  );
console.error(`LoCoMo subset: ${subset.length} questions`);

const embedder = await TessEmbedder.load("/Volumes/DellSSD/tess-models/bge-small-en-v1.5");
const RERANK_POOL = Number(values.rerank);
const reranker =
  RERANK_POOL > 0
    ? await TessReranker.load("/Volumes/DellSSD/tess-models/ms-marco-MiniLM-L-6-v2")
    : null;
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
      const r = await retrieveTop(conv.index, embedder, q.question, mode, K, conv.today, {
        neighbors: NEIGHBORS,
        feedback: { hits: FB_HITS, weight: FB_WEIGHT },
        ...(reranker ? { rerank: { model: reranker, pool: RERANK_POOL } } : {}),
        timeWeight: Number(values["time-weight"]),
      });
      row[`${mode}Ms`] = r.ms;
      const groups = r.items.flatMap((x) => x.item.groups ?? [x.item.group]);
      row[`${mode}Any`] = groups.some((g) => evidence.has(g));
      row[`${mode}All`] = evidence.size > 0 && [...evidence].every((g) => groups.includes(g));
      tops[mode] = r.items.map((x) => ({ text: x.item.text, at: x.item.at }));
      row[`${mode}Chars`] = tops[mode]!.reduce((n, m) => n + m.text.length + 19, 0);
    }
    if (values["retrieval-only"]) {
      done++;
      return row;
    }
    tops.oracle = conv.turns
      .filter((t) => (t.groups ?? [t.group]).some((g) => evidence.has(g)))
      .map((t) => ({ text: t.text, at: t.at }));
    await Promise.all(
      ARMS.map(async (arm) => {
        const a = await readAnswer(ANSWERER, {
          question: q.question,
          today: conv.today,
          memories: tops[arm]!,
          usage,
          reader: values.reader === "v3" ? "v3" : values.reader === "v2" ? "v2" : "v1",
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
  split: values.split,
  reader: values.reader,
  neighbors: NEIGHBORS,
  granularity: values.granularity,
  rerankPool: RERANK_POOL,
  annotateDates: values["annotate-dates"],
  timeWeight: Number(values["time-weight"]),
  feedback: [FB_HITS, FB_WEIGHT],
  retrieval: Object.fromEntries(
    modes.map((m) => [
      m,
      {
        recallAny: by(`${m}Any`),
        recallAll: by(`${m}All`),
        meanContextChars: Math.round(by(`${m}Chars`)),
        meanMs: Math.round(by(`${m}Ms`)),
        allByCategory: Object.fromEntries(
          Object.values(CATEGORY).map((c) => [c, by(`${m}All`, (r) => r.category === c)]),
        ),
      },
    ]),
  ),
  qa: Object.fromEntries(
    ARMS.map((arm) => [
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
const file = NodePath.join(values.out!, `locomo-${EVAL_TIER}-${values.split}-${Date.now()}.json`);
NodeFS.writeFileSync(file, JSON.stringify({ summary, rows }, null, 2));
console.log(JSON.stringify(summary, null, 2));
console.error(`wrote ${file}`);
