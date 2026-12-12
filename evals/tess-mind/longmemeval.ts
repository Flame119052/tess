// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-date -- synchronous local eval code runs outside Effect.
// LongMemEval_S through Tess's kernel retrieval: recall per search mode, then QA over each mode's
// top-k plus an oracle control. Dev = the first --per-type per type by sha1(id); held-out = the
// next ones in seeded order. Usage: longmemeval.ts --split dev|heldout [--per-type 10] [--no-qa]
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { TessEmbedder } from "../../apps/server/src/tess/mind/TessEmbedder.ts";
import { TessReranker } from "../../apps/server/src/tess/mind/TessReranker.ts";
import {
  annotateRelativeDates,
  assistantMemoryChunks,
  splitAssistantMemory,
  type RetrievalMode,
} from "../../packages/tess-kernel/src/index.ts";
import {
  buildIndex,
  readAnswer,
  retrieveTop,
  statedPreferences,
  type HaystackItem,
} from "./lib/memoryIndex.ts";
import { closeFrontier } from "./lib/frontier.ts";
import {
  ANSWERER,
  EVAL_TIER,
  JUDGE,
  judgeAnswer,
  mapLimit,
  newUsage,
  percentile,
  perItem,
} from "./lib/model.ts";

const { values } = NodeUtil.parseArgs({
  options: {
    "per-type": { type: "string", default: "10" },
    k: { type: "string", default: "10" },
    "no-qa": { type: "boolean", default: false },
    split: { type: "string", default: "dev" },
    seed: { type: "string", default: "lme-heldout-v1" },
    offset: { type: "string", default: "0" },
    rerank: { type: "string", default: "0" },
    "time-weight": { type: "string", default: "1" },
    "annotate-dates": { type: "boolean", default: false },
    preferences: { type: "boolean", default: false },
    "full-replies": { type: "boolean", default: false },
    reader: { type: "string", default: "v1" },
    types: { type: "string", default: "" },
    arms: { type: "string", default: "fts,hybrid,oracle" },
    data: {
      type: "string",
      default: "/Volumes/DellSSD/tess-bench/longmemeval/longmemeval_s_cleaned.json",
    },
    out: { type: "string", default: "/Volumes/DellSSD/tess-bench/results" },
  },
});
const perType = Number(values["per-type"]);
const K = Number(values.k);

interface Turn {
  role: "user" | "assistant";
  content: string;
  has_answer?: boolean;
}
interface Item {
  question_id: string;
  question_type: string;
  question: string;
  question_date: string;
  answer: string | number;
  answer_session_ids: string[];
  haystack_dates: string[];
  haystack_session_ids: string[];
  haystack_sessions: Turn[][];
}

const parseDate = (s: string) => {
  const m = s.match(/(\d{4})\/(\d{2})\/(\d{2})\D*?(\d{2}):(\d{2})/);
  if (!m) return Date.parse(s);
  return Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!);
};
const hash = (s: string) => NodeCrypto.createHash("sha1").update(s).digest("hex");

const all = JSON.parse(NodeFS.readFileSync(values.data!, "utf8")) as Item[];
const byType = new Map<string, Item[]>();
for (const item of all) {
  const key = `${item.question_type}${item.question_id.endsWith("_abs") ? "_abs" : ""}`;
  byType.set(key, [...(byType.get(key) ?? []), item]);
}
const onlyTypes = values.types ? values.types.split(",") : null;
const subset = [...byType.entries()]
  .filter(([type]) => !onlyTypes || onlyTypes.includes(type))
  .toSorted(([a], [b]) => a.localeCompare(b))
  .flatMap(([type, items]) => {
    const n = type.endsWith("_abs") ? Math.max(1, Math.round(perType / 3)) : perType;
    const sorted = items.toSorted((a, b) => hash(a.question_id).localeCompare(hash(b.question_id)));
    // Dev is what earlier runs used; held-out never overlaps it.
    return values.split === "dev"
      ? sorted.slice(0, n)
      : sorted
          .slice(n)
          .toSorted((a, b) =>
            hash(`${values.seed}:${a.question_id}`).localeCompare(
              hash(`${values.seed}:${b.question_id}`),
            ),
          )
          .slice(Number(values.offset), Number(values.offset) + n);
  });
if (values.split !== "dev" && values.split !== "heldout") throw new Error("--split dev|heldout");
console.error(`LongMemEval subset: ${subset.length} questions`);

const embedder = await TessEmbedder.load("/Volumes/DellSSD/tess-models/bge-small-en-v1.5");
const RERANK_POOL = Number(values.rerank);
const reranker =
  RERANK_POOL > 0
    ? await TessReranker.load("/Volumes/DellSSD/tess-models/ms-marco-MiniLM-L-6-v2")
    : null;
const ARMS = values.arms!.split(",");
const modes: RetrievalMode[] = ["fts", "vector", "hybrid"];
const usage = newUsage();
const judgeUsage = newUsage();
const grading: Promise<void>[] = [];

function rounds(item: Item): HaystackItem[] {
  const out: HaystackItem[] = [];
  item.haystack_sessions.forEach((session, s) => {
    const sid = item.haystack_session_ids[s]!;
    const at = parseDate(item.haystack_dates[s]!);
    const pushAssistant = (reply: string, i: number, context: string) => {
      for (const [part, chunk] of assistantMemoryChunks(reply).entries()) {
        out.push({
          key: `${sid}#${i}.a${part}`,
          group: sid,
          session: sid,
          at: at + i * 1000 + part,
          text: `assistant (continued)${context ? ` replying to user: ${context}` : ""}: ${chunk}`,
        });
      }
    };
    for (let i = 0; i < session.length; i++) {
      const turn = session[i]!;
      if (!values["full-replies"]) {
        if (turn.role !== "user") continue;
        const reply = session[i + 1]?.role === "assistant" ? session[i + 1]!.content : "";
        const user = values["annotate-dates"]
          ? annotateRelativeDates(turn.content.slice(0, 1200), at)
          : turn.content.slice(0, 1200);
        out.push({
          key: `${sid}#${i}`,
          group: sid,
          session: sid,
          at: at + i * 1000,
          text: `user: ${user}${reply ? ` | assistant: ${reply.slice(0, 900)}` : ""}`,
          userText: turn.content,
        });
        continue;
      }
      if (turn.role === "user") {
        const user = values["annotate-dates"]
          ? annotateRelativeDates(turn.content.slice(0, 1200), at)
          : turn.content.slice(0, 1200);
        const reply = session[i + 1]?.role === "assistant" ? session[i + 1]!.content : "";
        const split = splitAssistantMemory(reply);
        out.push({
          key: `${sid}#${i}`,
          group: sid,
          session: sid,
          at: at + i * 1000,
          text: `user: ${user}${reply ? ` | assistant: ${split.inline}` : ""}`,
          userText: turn.content,
        });
        if (split.continuation)
          pushAssistant(split.continuation, i + 1, turn.content.replace(/\s+/g, " ").slice(0, 80));
      } else if (turn.role === "assistant" && session[i - 1]?.role !== "user") {
        pushAssistant(turn.content, i, "");
      }
    }
  });
  return out;
}

interface Row {
  id: string;
  type: string;
  abstention: boolean;
  retrieval: Record<
    string,
    {
      at3: boolean;
      at5: boolean;
      at10: boolean;
      all5: boolean;
      all10: boolean;
      firstRank: number;
      groups: string[];
      ms: number;
    }
  >;
  qa: Record<string, { correct: boolean; answer: string; promptTokens: number }>;
  embedMs: number;
  haystack: number;
}

const rows: Row[] = [];
for (const [n, item] of subset.entries()) {
  const qStarted = performance.now();
  const items = rounds(item);
  const index = await buildIndex(items, embedder, { preferences: values.preferences });
  const evidence = new Set(item.answer_session_ids);
  const today = parseDate(item.question_date);
  const abstention = item.question_id.endsWith("_abs");
  const row: Row = {
    id: item.question_id,
    type: item.question_type,
    abstention,
    retrieval: {},
    qa: {},
    embedMs: index.embedMs,
    haystack: items.length,
  };
  const tops: Record<string, { text: string; at: number }[]> = {};
  for (const mode of modes) {
    const r = await retrieveTop(index, embedder, item.question, mode, K, today, {
      timeWeight: Number(values["time-weight"]),
      ...(reranker && mode === "hybrid" ? { rerank: { model: reranker, pool: RERANK_POOL } } : {}),
    });
    const groups = r.items.map((x) => x.item.group);
    const allIn = (k: number) => [...evidence].every((g) => groups.slice(0, k).includes(g));
    row.retrieval[mode] = {
      at3: groups.slice(0, 3).some((g) => evidence.has(g)),
      at5: groups.slice(0, 5).some((g) => evidence.has(g)),
      at10: groups.slice(0, 10).some((g) => evidence.has(g)),
      all5: allIn(5),
      all10: allIn(10),
      firstRank: groups.findIndex((g) => evidence.has(g)),
      groups,
      ms: r.ms,
    };
    tops[mode] = r.items.map((x) => ({ text: x.item.text, at: x.item.at }));
  }
  const stated = values.preferences
    ? await statedPreferences(index, embedder, item.question, 3)
    : [];
  index.close();
  if (!values["no-qa"]) {
    const oracle = items
      .filter((x) => evidence.has(x.group))
      .map((x) => ({ text: x.text, at: x.at }));
    const arms = (
      [
        ["fts", tops.fts!],
        ["hybrid", tops.hybrid!],
        ["oracle", oracle],
      ] as [string, { text: string; at: number }[]][]
    ).filter(([arm]) => ARMS.includes(arm));
    const answers = await mapLimit(arms, 3, async ([arm, memories]) => {
      const a = await readAnswer(ANSWERER, {
        question: item.question,
        today,
        memories,
        usage,
        reader: values.reader === "v3" ? "v3" : values.reader === "v2" ? "v2" : "v1",
        ...(arm === "hybrid" && stated.length ? { preferences: stated } : {}),
      });
      const result = {
        correct: false,
        answer: a.answer.slice(0, 300),
        promptTokens: a.promptTokens,
      };
      grading.push(
        judgeAnswer(
          JUDGE,
          {
            question: item.question,
            gold: String(item.answer),
            answer: a.answer,
            abstention,
            prompt: "lme",
            type: item.question_type,
          },
          judgeUsage,
        ).then((c) => {
          result.correct = c;
        }),
      );
      return [arm, result] as const;
    });
    for (const [arm, result] of answers) row.qa[arm] = result;
  }
  rows.push(row);
  console.error(
    `[${n + 1}/${subset.length}] ${item.question_type}${abstention ? "_abs" : ""} ` +
      modes
        .map((m) => `${m}@5=${row.retrieval[m]!.at5 ? 1 : 0}/all${row.retrieval[m]!.all10 ? 1 : 0}`)
        .join(" ") +
      (values["no-qa"]
        ? ""
        : " " +
          Object.entries(row.qa)
            .map(([a, r]) => `${a}=${r.answer.length}ch`)
            .join(" ")) +
      ` embed=${Math.round(index.embedMs)}ms total=${Math.round(performance.now() - qStarted)}ms`,
  );
}

await Promise.all(grading);
closeFrontier();
const mean = (xs: boolean[]) => (xs.length ? xs.filter(Boolean).length / xs.length : 0);
const answerable = rows.filter((r) => !r.abstention);
const types = [...new Set(rows.map((r) => r.type))].toSorted();
const summary = {
  benchmark: "LongMemEval_S cleaned (stratified subset)",
  questions: rows.length,
  k: K,
  embedder: embedder.info,
  tier: EVAL_TIER,
  answerModel: ANSWERER.name,
  judgeModel: JUDGE.name,
  judgePrompt: "LongMemEval evaluate_qa.py per-type",
  retrieval: Object.fromEntries(
    modes.map((m) => [
      m,
      {
        recallAny5: mean(answerable.map((r) => r.retrieval[m]!.at5)),
        recallAny10: mean(answerable.map((r) => r.retrieval[m]!.at10)),
        recallAny3: mean(answerable.map((r) => r.retrieval[m]!.at3)),
        recallAll5: mean(answerable.map((r) => r.retrieval[m]!.all5)),
        recallAll10: mean(answerable.map((r) => r.retrieval[m]!.all10)),
        p50ms: percentile(
          rows.map((r) => r.retrieval[m]!.ms),
          50,
        ),
        p95ms: percentile(
          rows.map((r) => r.retrieval[m]!.ms),
          95,
        ),
      },
    ]),
  ),
  split: values.split,
  offset: values.split === "heldout" ? Number(values.offset) : null,
  reader: values.reader,
  rerankPool: RERANK_POOL,
  timeWeight: Number(values["time-weight"]),
  annotateDates: values["annotate-dates"],
  preferences: values.preferences,
  fullReplies: values["full-replies"],
  qa: values["no-qa"]
    ? null
    : Object.fromEntries(
        ARMS.map((arm) => [
          arm,
          {
            overall: mean(rows.map((r) => r.qa[arm]!.correct)),
            byType: Object.fromEntries(
              types.map((t) => [
                t,
                mean(rows.filter((r) => r.type === t).map((r) => r.qa[arm]!.correct)),
              ]),
            ),
            abstention: mean(rows.filter((r) => r.abstention).map((r) => r.qa[arm]!.correct)),
            meanPromptTokens: Math.round(
              rows.reduce((s, r) => s + r.qa[arm]!.promptTokens, 0) / Math.max(1, rows.length),
            ),
          },
        ]),
      ),
  embedMsPerQuestionP50: percentile(
    rows.map((r) => r.embedMs),
    50,
  ),
  haystackRoundsP50: percentile(
    rows.map((r) => r.haystack),
    50,
  ),
  usage,
  judgeUsage,
  perItem: { answer: perItem(usage, rows.length), judge: perItem(judgeUsage, rows.length) },
};
NodeFS.mkdirSync(values.out!, { recursive: true });
const file = NodePath.join(
  values.out!,
  `longmemeval-${EVAL_TIER}-${values.split}-${Date.now()}.json`,
);
NodeFS.writeFileSync(file, JSON.stringify({ summary, rows }, null, 2));
console.log(JSON.stringify(summary, null, 2));
console.error(`wrote ${file}`);
