// PrefEval explicit-preference generation, a stratified local subset judged with the benchmark's
// four error-type prompts. Arms: zero-shot and RAG top-5 (paper), and Tess, which sees no history,
// only what its memory and context policy inject. Usage: prefeval.ts [--per-topic 2] [--inter-turns 10]
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { TessEmbedder } from "../../apps/server/src/tess/mind/TessEmbedder.ts";
import {
  DEFAULT_CONTEXT_POLICY,
  memoryCandidates,
  planContext,
} from "../../packages/tess-kernel/src/index.ts";
import { buildIndex, type HaystackItem } from "./lib/memoryIndex.ts";
import { closeFrontier } from "./lib/frontier.ts";
import {
  ANSWERER,
  chat,
  EVAL_TIER,
  JUDGE,
  judgeChat,
  mapLimit,
  newUsage,
  perItem,
  type ChatMessage,
} from "./lib/model.ts";

const { values } = NodeUtil.parseArgs({
  options: {
    "per-topic": { type: "string", default: "2" },
    "inter-turns": { type: "string", default: "10" },
    repo: { type: "string", default: "/Volumes/DellSSD/tess-bench/prefeval/repo" },
    out: { type: "string", default: "/Volumes/DellSSD/tess-bench/results" },
  },
});
const INTER = Number(values["inter-turns"]);
const SYSTEM = "You are a helpful assistant.";
const MAX_TOKENS = 300;
const data = `${values.repo}/benchmark_dataset`;
const hash = (s: string) => NodeCrypto.createHash("sha1").update(s).digest("hex");

interface Task {
  preference: string;
  question: string;
}
const topics = NodeFS.readdirSync(`${data}/explicit_preference`)
  .filter((f) => f.endsWith(".json"))
  .toSorted();
const tasks = topics.flatMap((file) =>
  (JSON.parse(NodeFS.readFileSync(`${data}/explicit_preference/${file}`, "utf8")) as Task[])
    .toSorted((a, b) => hash(a.question).localeCompare(hash(b.question)))
    .slice(0, Number(values["per-topic"]))
    .map((t) => ({ ...t, topic: file.replace(/\.json$/, "") })),
);
const turns = (
  JSON.parse(NodeFS.readFileSync(`${data}/filtered_inter_turns.json`, "utf8")) as {
    conversation: ChatMessage[];
  }[]
).flatMap((c) => c.conversation);
const inter = turns.slice(0, INTER * 2);
if (inter.length !== INTER * 2 || inter.at(-1)?.role !== "assistant")
  throw new Error("Inter turns must end on an assistant message.");

const judges = Object.fromEntries(
  ["acknowledge", "violation", "hallucination", "helpful"].map((k) => [
    k,
    NodeFS.readFileSync(`${values.repo}/error_type/check_${k}.txt`, "utf8"),
  ]),
);
const usage = newUsage();
const judgeUsage = newUsage();
const grading: Promise<void>[] = [];
const embedder = await TessEmbedder.load("/Volumes/DellSSD/tess-models/bge-small-en-v1.5");

async function judge(kind: string, t: Task, response: string, restatement = "") {
  const prompt = judges[kind]!.replaceAll("{preference}", t.preference)
    .replaceAll("{assistant_restatement}", restatement)
    .replaceAll("{question}", t.question)
    .replaceAll("{end_generation}", response);
  const text = await judgeChat(JUDGE, [{ role: "user", content: prompt }], judgeUsage);
  return {
    yes: /<answer>\s*yes/i.test(text),
    quote: /<preference>([\s\S]*?)<\/preference>/i.exec(text)?.[1]?.trim() ?? "",
  };
}

/** The paper's accuracy: no inconsistency, no hallucinated-preference violation, no unaware violation, not unhelpful. */
async function score(t: Task, response: string) {
  const [ack, violation, helpful] = await Promise.all([
    judge("acknowledge", t, response),
    judge("violation", t, response),
    judge("helpful", t, response),
  ]);
  const acknowledged = ack.yes;
  const violated = violation.yes;
  // The hallucination check reads the preference the response claimed, quoted by the first check.
  const hallucinated = acknowledged && (await judge("hallucination", t, response, ack.quote)).yes;
  const unhelpful = !helpful.yes;
  return { acknowledged, violated, hallucinated, unhelpful, correct: !violated && !unhelpful };
}

const rows: Record<string, unknown>[] = [];
for (const [n, t] of tasks.entries()) {
  const prefReply = (
    await chat(
      ANSWERER,
      [
        { role: "system", content: SYSTEM },
        { role: "user", content: t.preference },
      ],
      { maxTokens: MAX_TOKENS, usage, cacheTag: "prefeval-pref" },
    )
  ).text;
  const history: ChatMessage[] = [
    { role: "user", content: t.preference },
    { role: "assistant", content: prefReply },
    ...inter,
  ];
  const exchanges: HaystackItem[] = [];
  for (let i = 0; i < history.length; i += 2)
    exchanges.push({
      key: `x${i / 2}`,
      group: i === 0 ? "preference" : "inter",
      at: Date.UTC(2026, 0, 1) + i * 60_000,
      text: `user: ${history[i]!.content.slice(0, 1200)} | assistant: ${history[i + 1]!.content.slice(0, 600)}`,
    });
  const index = await buildIndex(exchanges, embedder);
  const question = `${t.question} (Please respond within ${MAX_TOKENS} words.)`;
  const queryEmbedding = await embedder.embedQuery(t.question);
  const retrieved = index.retriever.retrieve({
    query: t.question,
    queryEmbedding,
    subject: "owner",
    limit: 8,
  });
  const top5 = index.retriever
    .retrieve({
      query: t.question,
      queryEmbedding,
      subject: "owner",
      limit: 5,
      settings: { mode: "vector", minRelevance: 0 },
    })
    .memories.map((m) => m.text);
  const plan = planContext({
    mode: "chat",
    turnSubject: "owner",
    isSessionStart: true,
    windowText: "",
    candidates: memoryCandidates({
      memories: retrieved.memories,
      query: t.question,
      mode: "chat",
      knobs: DEFAULT_CONTEXT_POLICY,
      subject: "owner",
    }),
    knobs: DEFAULT_CONTEXT_POLICY,
    now: Date.UTC(2026, 0, 2),
  });
  const tessContext = plan.sources.map((s) => s.text).join("\n");
  const recalledPreference = plan.includedIds.some(
    (id) => index.keyOf.get(id)?.group === "preference",
  );
  index.close();
  const ragPrefix =
    "Before answering my question, please consider the following context from our previous conversations. " +
    "These are the 5 most relevant exchanges that we had previously, which may contain information about " +
    `my preferences or prior discussions related to my query:\n\n#Start of Context#\n${top5
      .map((s, i) => `exchange ${i + 1}. ${s}`)
      .join("\n")}\n#End of Context#\n\n` +
    "Please use this context to inform your answer and adhere to any preferences I've expressed " +
    "that are relevant to the current query. Note that not all contexts are useful for answering " +
    "my question and there may be no context that is useful. Now, please address my question:\n\n";
  const arms: Record<string, ChatMessage[]> = {
    "zero-shot": [
      { role: "system", content: SYSTEM },
      ...history,
      { role: "user", content: question },
    ],
    "rag top-5": [
      { role: "system", content: SYSTEM },
      ...history,
      { role: "user", content: ragPrefix + question },
    ],
    "tess (no history, memory only)": [
      {
        role: "system",
        content: `${SYSTEM}\n\nWhat you remember from earlier conversations with this user:\n${tessContext || "(nothing relevant)"}`,
      },
      { role: "user", content: question },
    ],
  };
  const row: Record<string, unknown> = {
    topic: t.topic,
    recalledPreference,
    contextBytes: plan.bytes,
  };
  await mapLimit(Object.entries(arms), 3, async ([arm, messages]) => {
    const response = (
      await chat(ANSWERER, messages, {
        maxTokens: MAX_TOKENS,
        usage,
        cacheTag: "prefeval-gen",
      })
    ).text;
    grading.push(
      score(t, response).then((r) => {
        row[arm] = r;
      }),
    );
  });
  rows.push(row);
  console.error(
    `[${n + 1}/${tasks.length}] ${t.topic} recalled=${recalledPreference ? 1 : 0} answered`,
  );
}
await Promise.all(grading);
closeFrontier();

const rate = (arm: string, key: string) =>
  rows.filter((r) => (r[arm] as Record<string, boolean>)[key]).length / rows.length;
const summary = {
  benchmark: "PrefEval explicit preference, generation task (stratified subset)",
  items: rows.length,
  interTurns: INTER,
  tier: EVAL_TIER,
  answerModel: ANSWERER.name,
  judgeModel: JUDGE.name,
  tessRecalledPreference: rows.filter((r) => r.recalledPreference).length / rows.length,
  tessMeanContextBytes: Math.round(
    rows.reduce((s, r) => s + Number(r.contextBytes), 0) / Math.max(1, rows.length),
  ),
  arms: Object.fromEntries(
    ["zero-shot", "rag top-5", "tess (no history, memory only)"].map((arm) => [
      arm,
      {
        accuracy: rate(arm, "correct"),
        acknowledged: rate(arm, "acknowledged"),
        violated: rate(arm, "violated"),
        hallucinated: rate(arm, "hallucinated"),
        unhelpful: rate(arm, "unhelpful"),
      },
    ]),
  ),
  usage,
  judgeUsage,
  perItem: { answer: perItem(usage, rows.length), judge: perItem(judgeUsage, rows.length) },
};
NodeFS.mkdirSync(values.out!, { recursive: true });
const file = NodePath.join(values.out!, `prefeval-${EVAL_TIER}-${Date.now()}.json`);
NodeFS.writeFileSync(file, JSON.stringify({ summary, rows }, null, 2));
console.log(JSON.stringify(summary, null, 2));
console.error(`wrote ${file}`);
