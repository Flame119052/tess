// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-date -- synchronous local eval code runs outside Effect.
// PrefEval explicit preferences. Zero-shot and RAG see the full history; Tess sees only what the
// production mind injects. Dev: first 2 per topic by sha1(question). Held-out: the rest in seeded
// order; --offset skips that many per topic so later slices never overlap a reported one.
// Usage: prefeval.ts --split dev|heldout [--offset 0] [--per-topic 4] [--arms tess] [--mode chat]
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { TessEmbedder } from "../../apps/server/src/tess/mind/TessEmbedder.ts";
import { buildIndex, type HaystackItem } from "./lib/memoryIndex.ts";
import { openMind } from "./lib/mind.ts";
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
    split: { type: "string", default: "dev" },
    "per-topic": { type: "string", default: "4" },
    offset: { type: "string", default: "0" },
    seed: { type: "string", default: "prefeval-heldout-v1" },
    arms: { type: "string", default: "zero-shot,rag,tess" },
    mode: { type: "string", default: "chat" },
    distractors: { type: "string", default: "0" },
    tmp: { type: "string", default: "/Volumes/DellSSD/tess-bench/tmp" },
    "inter-turns": { type: "string", default: "10" },
    repo: { type: "string", default: "/Volumes/DellSSD/tess-bench/prefeval/repo" },
    out: { type: "string", default: "/Volumes/DellSSD/tess-bench/results" },
  },
});
const INTER = Number(values["inter-turns"]);
const DEV_PER_TOPIC = 2;
const ARMS = new Set(values.arms!.split(","));
const MODE = values.mode === "voice" ? "voice" : "chat";
if (values.split !== "dev" && values.split !== "heldout") throw new Error("--split dev|heldout");
const DISTRACTORS = Number(values.distractors);
const TESS_ARM = `tess (no history, memory only, ${MODE}${DISTRACTORS ? `, ${DISTRACTORS} distractors` : ""})`;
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
    .filter((_, i) => (values.split === "dev" ? i < DEV_PER_TOPIC : i >= DEV_PER_TOPIC))
    .toSorted((a, b) =>
      values.split === "dev"
        ? 0
        : hash(`${values.seed}:${a.question}`).localeCompare(hash(`${values.seed}:${b.question}`)),
    )
    .slice(
      ...(values.split === "dev"
        ? [0, DEV_PER_TOPIC]
        : [Number(values.offset), Number(values.offset) + Number(values["per-topic"])]),
    )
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
  const question = `${t.question} (Please respond within ${MAX_TOKENS} words.)`;
  let top5: string[] = [];
  if (ARMS.has("rag")) {
    const exchanges: HaystackItem[] = [];
    for (let i = 0; i < history.length; i += 2)
      exchanges.push({
        key: `x${i / 2}`,
        group: i === 0 ? "preference" : "inter",
        at: Date.UTC(2026, 0, 1) + i * 60_000,
        text: `user: ${history[i]!.content.slice(0, 1200)} | assistant: ${history[i + 1]!.content.slice(0, 600)}`,
      });
    const index = await buildIndex(exchanges, embedder);
    top5 = index.retriever
      .retrieve({
        query: t.question,
        queryEmbedding: await embedder.embedQuery(t.question),
        subject: "owner",
        limit: 5,
        settings: { mode: "vector", minRelevance: 0 },
      })
      .memories.map((m) => m.text);
    index.close();
  }
  // Tess: a fresh production mind per item; each exchange is one owner turn. Distractors are other
  // topics' preferences from the same split, spread through the inter turns, so selection is tested.
  const distractors = tasks
    .filter((d) => d.topic !== t.topic)
    .toSorted((a, b) =>
      hash(`${t.question}:${a.question}`).localeCompare(hash(`${t.question}:${b.question}`)),
    )
    .slice(0, DISTRACTORS)
    .map((d) => d.preference);
  const tessHistory: ChatMessage[] = history.slice(0, 2);
  const interPairs = (history.length - 2) / 2;
  for (let k = 0; k < interPairs; k++) {
    tessHistory.push(history[2 + 2 * k]!, history[3 + 2 * k]!);
    for (const [d, text] of distractors.entries())
      if (Math.floor(((d + 1) * interPairs) / (distractors.length + 1)) === k + 1)
        tessHistory.push(
          { role: "user", content: text },
          { role: "assistant", content: "Got it, I'll keep that in mind." },
        );
  }
  const mind = await openMind(NodePath.join(values.tmp!, `prefeval-mind-${process.pid}`));
  const userTexts: string[] = [];
  for (let i = 0; i < tessHistory.length; i += 2) {
    await mind.ingest({
      sessionId: `prefeval-${n}`,
      messageId: `m${i / 2}`,
      subject: "owner",
      source: MODE === "voice" ? "voice" : "typed",
      userText: tessHistory[i]!.content,
      recentUserTexts: userTexts.slice(-4),
      assistantText: tessHistory[i + 1]!.content,
    });
    userTexts.push(tessHistory[i]!.content);
  }
  const targetTraits = await mind.run((s) =>
    s.owner
      .list("owner")
      .filter((tr) => t.preference.includes(tr.statement.slice(0, 40)))
      .map((tr) => tr.id),
  );
  const plan = await mind.plan({
    input: t.question,
    mode: MODE,
    subject: "owner",
    sessionStart: true,
    windowText: "",
  });
  const tessContext = plan.sources.map((s) => s.text).join("\n");
  await mind.close();
  const recalledPreference =
    plan.includedIds.some((id) => targetTraits.includes(id)) ||
    tessContext.toLowerCase().includes(t.preference.slice(0, 40).toLowerCase());
  const injectedDistractors = distractors.filter((d) =>
    tessContext.toLowerCase().includes(d.slice(0, 40).toLowerCase()),
  ).length;
  const ragPrefix =
    "Before answering my question, please consider the following context from our previous conversations. " +
    "These are the 5 most relevant exchanges that we had previously, which may contain information about " +
    `my preferences or prior discussions related to my query:\n\n#Start of Context#\n${top5
      .map((s, i) => `exchange ${i + 1}. ${s}`)
      .join("\n")}\n#End of Context#\n\n` +
    "Please use this context to inform your answer and adhere to any preferences I've expressed " +
    "that are relevant to the current query. Note that not all contexts are useful for answering " +
    "my question and there may be no context that is useful. Now, please address my question:\n\n";
  const allArms: Record<string, ChatMessage[]> = {
    "zero-shot": [
      { role: "system", content: SYSTEM },
      ...history,
      { role: "user", content: question },
    ],
    rag: [
      { role: "system", content: SYSTEM },
      ...history,
      { role: "user", content: ragPrefix + question },
    ],
    tess: [
      {
        role: "system",
        content: `${SYSTEM}\n\nWhat you remember from earlier conversations with this user:\n${tessContext || "(nothing relevant)"}`,
      },
      { role: "user", content: question },
    ],
  };
  const armName = (k: string) => (k === "rag" ? "rag top-5" : k === "tess" ? TESS_ARM : k);
  const arms = Object.fromEntries(
    Object.entries(allArms)
      .filter(([k]) => ARMS.has(k))
      .map(([k, v]) => [armName(k), v]),
  );
  const row: Record<string, unknown> = {
    topic: t.topic,
    planMs: plan.ms,
    injectedDistractors,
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
const armNames = ["zero-shot", "rag top-5", TESS_ARM].filter((a) => rows[0]?.[a]);
const summary = {
  benchmark: "PrefEval explicit preference, generation task (stratified subset)",
  split: values.split,
  seed: values.split === "heldout" ? values.seed : null,
  offset: values.split === "heldout" ? Number(values.offset) : null,
  ingestion: "production TessMindService.ingestTurn + contextPlan, fresh mind per item",
  items: rows.length,
  interTurns: INTER,
  tier: EVAL_TIER,
  answerModel: ANSWERER.name,
  judgeModel: JUDGE.name,
  distractors: DISTRACTORS,
  tessMeanInjectedDistractors:
    rows.reduce((s, r) => s + Number(r.injectedDistractors), 0) / Math.max(1, rows.length),
  tessRecalledPreference: rows.filter((r) => r.recalledPreference).length / rows.length,
  tessMeanPlanMs: Math.round(
    rows.reduce((s, r) => s + Number(r.planMs), 0) / Math.max(1, rows.length),
  ),
  tessMeanContextBytes: Math.round(
    rows.reduce((s, r) => s + Number(r.contextBytes), 0) / Math.max(1, rows.length),
  ),
  arms: Object.fromEntries(
    armNames.map((arm) => [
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
const file = NodePath.join(
  values.out!,
  `prefeval-${EVAL_TIER}-${values.split}${values.offset === "0" ? "" : `-o${values.offset}`}-${MODE}-d${DISTRACTORS}-${Date.now()}.json`,
);
NodeFS.writeFileSync(file, JSON.stringify({ summary, rows }, null, 2));
console.log(JSON.stringify(summary, null, 2));
console.error(`wrote ${file}`);
