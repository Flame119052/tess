// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- synchronous local eval code runs outside Effect.
// Do batched grades match single grades, and does the free GLM judge agree with Terra? Re-grades saved LoCoMo
// answers with Mem0's prompt three ways and prints agreement. Usage: judge-agreement.ts --from <result.json>
import * as NodeFS from "node:fs";
import * as NodeUtil from "node:util";

import { closeFrontier } from "./lib/frontier.ts";
import {
  chat,
  judgeChat,
  mapLimit,
  mem0JudgeMessages,
  GLM_JUDGE,
  newUsage,
  perItem,
  TERRA,
} from "./lib/model.ts";

const { values } = NodeUtil.parseArgs({
  options: { from: { type: "string" }, n: { type: "string", default: "30" } },
});
const rows = (
  JSON.parse(NodeFS.readFileSync(values.from!, "utf8")) as { rows: Record<string, unknown>[] }
).rows;
const items = rows
  .flatMap((r) =>
    ["hybrid", "oracle", "fts"].map((arm) => ({
      question: String(r.question),
      gold: String(r.gold),
      answer: String(r[`${arm}Answer`] ?? ""),
    })),
  )
  .filter((x) => x.answer)
  .slice(0, Number(values.n));
const verdict = (text: string) => /\bCORRECT\b/i.test(text) && !/\bWRONG\b/i.test(text);
const usage = { single: newUsage(), batched: newUsage(), glm: newUsage() };
const [single, batched, glm] = await Promise.all([
  mapLimit(items, 4, async (x) =>
    verdict(
      (
        await chat(TERRA, mem0JudgeMessages(x.question, x.gold, x.answer), {
          maxTokens: 200,
          usage: usage.single,
          cacheTag: "judge-single",
        })
      ).text,
    ),
  ),
  Promise.all(
    items.map(async (x) =>
      verdict(
        await judgeChat(TERRA, mem0JudgeMessages(x.question, x.gold, x.answer), usage.batched),
      ),
    ),
  ),
  Promise.all(
    items.map(async (x) =>
      verdict(
        await judgeChat(GLM_JUDGE, mem0JudgeMessages(x.question, x.gold, x.answer), usage.glm),
      ),
    ),
  ),
]);
closeFrontier();
const agree = (a: boolean[], b: boolean[]) => a.filter((v, i) => v === b[i]).length;
const kappa = (a: boolean[], b: boolean[]) => {
  const n = a.length;
  const po = agree(a, b) / n;
  const pa = a.filter(Boolean).length / n;
  const pb = b.filter(Boolean).length / n;
  const pe = pa * pb + (1 - pa) * (1 - pb);
  return pe === 1 ? 1 : (po - pe) / (1 - pe);
};
console.log(
  JSON.stringify(
    {
      items: items.length,
      correctRate: {
        terraSingle: single.filter(Boolean).length / items.length,
        terraBatched: batched.filter(Boolean).length / items.length,
        glmBatched: glm.filter(Boolean).length / items.length,
      },
      batchedVsSingle: { agree: agree(single, batched), kappa: +kappa(single, batched).toFixed(2) },
      glmVsTerra: { agree: agree(batched, glm), kappa: +kappa(batched, glm).toFixed(2) },
      perItem: Object.fromEntries(
        Object.entries(usage).map(([k, u]) => [k, perItem(u, items.length)]),
      ),
    },
    null,
    1,
  ),
);
