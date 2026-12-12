// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-timers, effecttsgo/global-fetch -- synchronous local eval code runs outside Effect.
// OpenAI-compatible chat client for the Tess mind evals. Responses are cached by prompt hash so
// reruns are free, and every call's tokens and latency are logged for cost accounting.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { agyChat, claudeChat, codexChat, devinChat, opencodeChat } from "./frontier.ts";

export interface ChatMessage {
  readonly role: "system" | "user" | "assistant";
  readonly content: string;
}

export interface ModelEndpoint {
  readonly name: string;
  readonly baseUrl: string;
  readonly model: string;
  /** Real-thread data may only go to loopback endpoints. */
  readonly local: boolean;
  /** How it is called: an OpenAI-compatible URL, `codex exec`, or Devin's ACP server. */
  readonly kind?: "openai" | "codex" | "devin-acp" | "agy" | "claude" | "opencode";
  readonly thought?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly reasoningEffort?: "minimal" | "low";
}

export const LOCAL_ANSWERER: ModelEndpoint = {
  name: "qwen3-4b-instruct-2507-4bit (local MLX)",
  baseUrl: process.env.TESS_EVAL_ANSWER_URL ?? "http://127.0.0.1:18431/v1",
  model: "/Volumes/DellSSD/tess-models/Qwen3-4B-Instruct-2507-4bit",
  local: true,
};
export const LOCAL_JUDGE: ModelEndpoint = {
  name: "llama-3.2-3b-instruct-4bit (local MLX)",
  baseUrl: process.env.TESS_EVAL_JUDGE_URL ?? "http://127.0.0.1:18432/v1",
  model: "/Volumes/DellSSD/tess-models/Llama-3.2-3B-Instruct-4bit",
  local: true,
};

export const TERRA: ModelEndpoint = {
  name: "gpt-6.1-terra (Codex subscription)",
  baseUrl: "codex-exec",
  model: "gpt-6.1-terra",
  local: false,
  kind: "codex",
};
export const HAIKU: ModelEndpoint = {
  name: "claude-haiku-5-5 (Claude subscription)",
  baseUrl: "claude-cli",
  model: "claude-haiku-5-5",
  local: false,
  kind: "claude",
};
/** Free hosted judge for iterating; final numbers use Terra. */
export const GLM_JUDGE: ModelEndpoint = {
  name: "glm-5.3-flash (NVIDIA via OpenCode)",
  baseUrl: "opencode",
  model: "nvidia/z-ai/glm-5.3-flash",
  local: false,
  kind: "opencode",
};
export const SWE_ANSWERER: ModelEndpoint = {
  name: "swe-2-1-medium, thought high (Devin ACP)",
  baseUrl: "devin-acp",
  model: "swe-2-1-medium",
  local: false,
  kind: "devin-acp",
  thought: "high",
};
/**
 * `TESS_EVAL_TIER=cheap` runs the local MLX pair. The default is SWE-2.1 answering and Terra
 * grading; `TESS_EVAL_JUDGE=glm|haiku` swaps the grader (Gemini/Neon is off-limits).
 */
export const EVAL_TIER = process.env.TESS_EVAL_TIER === "cheap" ? "cheap" : "frontier";
export const ANSWERER = EVAL_TIER === "cheap" ? LOCAL_ANSWERER : SWE_ANSWERER;
const JUDGES: Record<string, ModelEndpoint> = { terra: TERRA, glm: GLM_JUDGE, haiku: HAIKU };
const judgeOverride = process.env.TESS_EVAL_JUDGE ? JUDGES[process.env.TESS_EVAL_JUDGE] : undefined;
export const JUDGE = judgeOverride ?? (EVAL_TIER === "cheap" ? LOCAL_JUDGE : TERRA);

const CACHE_DIR = process.env.TESS_EVAL_CACHE ?? "/Volumes/DellSSD/tess-bench/cache";

interface ChatTool {
  readonly name: string;
  readonly description: string;
  readonly parameters: Readonly<Record<string, unknown>>;
}

export interface ChatResult {
  readonly text: string;
  readonly toolCalls?: ReadonlyArray<{ readonly name: string; readonly arguments: string }>;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly ms: number;
  readonly cached: boolean;
}

export interface UsageLedger {
  calls: number;
  cachedCalls: number;
  promptTokens: number;
  completionTokens: number;
  ms: number;
}
export const newUsage = (): UsageLedger => ({
  calls: 0,
  cachedCalls: 0,
  promptTokens: 0,
  completionTokens: 0,
  ms: 0,
});

/** Per-item cost: fresh calls only (cache hits cost nothing), with their tokens and seconds. */
export const perItem = (u: UsageLedger, items: number) => {
  const n = Math.max(1, items);
  return {
    freshCalls: (u.calls - u.cachedCalls) / n,
    promptTokens: Math.round(u.promptTokens / n),
    completionTokens: Math.round(u.completionTokens / n),
    modelSeconds: u.ms / 1000 / n,
  };
};

const isLoopback = (url: string) =>
  /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?\//.test(url);

export async function chat(
  endpoint: ModelEndpoint,
  messages: readonly ChatMessage[],
  options: {
    readonly maxTokens?: number;
    readonly temperature?: number;
    readonly usage?: UsageLedger | undefined;
    readonly privateData?: boolean | undefined;
    readonly cacheTag?: string;
    readonly requiredTools?: readonly ChatTool[];
  } = {},
): Promise<ChatResult> {
  if (options.privateData && (!endpoint.local || !isLoopback(endpoint.baseUrl)))
    throw new Error("Private data may only be sent to a loopback model endpoint.");
  const body = {
    model: endpoint.model,
    messages,
    ...(endpoint.reasoningEffort
      ? {
          max_completion_tokens: options.maxTokens ?? 256,
          reasoning_effort: endpoint.reasoningEffort,
        }
      : { max_tokens: options.maxTokens ?? 256, temperature: options.temperature ?? 0 }),
    ...(options.requiredTools
      ? {
          tools: options.requiredTools.map((tool) => ({ type: "function", function: tool })),
          tool_choice: "required",
        }
      : {}),
    stream: false,
  };
  const key = NodeCrypto.createHash("sha256")
    .update(
      JSON.stringify([
        endpoint.model,
        body,
        options.cacheTag ?? "",
        ...(endpoint.headers ? [endpoint.baseUrl] : []),
      ]),
    )
    .digest("hex");
  const dir = NodePath.join(CACHE_DIR, key.slice(0, 2));
  const file = NodePath.join(dir, `${key}.json`);
  const usage = options.usage;
  if (NodeFS.existsSync(file)) {
    const hit = JSON.parse(NodeFS.readFileSync(file, "utf8")) as ChatResult;
    if (usage) {
      usage.calls++;
      usage.cachedCalls++;
      usage.promptTokens += hit.promptTokens;
      usage.completionTokens += hit.completionTokens;
      usage.ms += hit.ms;
    }
    return { ...hit, cached: true };
  }
  const started = performance.now();
  if (endpoint.kind !== undefined && endpoint.kind !== "openai") {
    let lastError: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const reply =
          endpoint.kind === "codex"
            ? await codexChat(endpoint.model, messages)
            : endpoint.kind === "agy"
              ? await agyChat(endpoint.model, messages)
              : endpoint.kind === "claude"
                ? await claudeChat(endpoint.model, messages)
                : endpoint.kind === "opencode"
                  ? await opencodeChat(endpoint.model, messages)
                  : await devinChat(endpoint.model, endpoint.thought ?? "high", messages);
        const result: ChatResult = {
          ...reply,
          ms: Math.round(performance.now() - started),
          cached: false,
        };
        NodeFS.mkdirSync(dir, { recursive: true, mode: 0o700 });
        NodeFS.writeFileSync(file, JSON.stringify(result), { mode: 0o600 });
        if (usage) {
          usage.calls++;
          usage.promptTokens += result.promptTokens;
          usage.completionTokens += result.completionTokens;
          usage.ms += result.ms;
        }
        return result;
      } catch (error) {
        lastError = error;
        // Devin's free tier answers "reset in N seconds/minutes" for short caps: wait those out.
        // A longer reset is the daily cap, so the run stops with the cache as its checkpoint.
        const reset = /reset in (\d+) (second|minute)s?/i.exec(String(error));
        const waitS = reset ? Number(reset[1]) * (reset[2] === "minute" ? 60 : 1) : Infinity;
        if (waitS <= 900) {
          console.error(`rate limited; waiting ${waitS}s`);
          attempt--;
          await new Promise((r) => setTimeout(r, (waitS + 5) * 1000));
          continue;
        }
        if (/rate limit|quota/i.test(String(error))) throw error;
        await new Promise((r) => setTimeout(r, 3000 * (attempt + 1)));
      }
    }
    throw lastError;
  }
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await fetch(`${endpoint.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", ...endpoint.headers },
        redirect: "error",
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(300_000),
      });
      if (!response.ok) {
        if (endpoint.headers) throw new Error(`Model API returned HTTP ${response.status}.`);
        throw new Error(`${response.status} ${await response.text()}`);
      }
      const json = (await response.json()) as {
        choices: {
          message: {
            content: string | null;
            tool_calls?: ReadonlyArray<{
              type: "function";
              function: { name: string; arguments: string };
            }>;
          };
        }[];
        usage?: { prompt_tokens?: number; completion_tokens?: number };
      };
      const message = json.choices[0]?.message;
      const result: ChatResult = {
        text: (message?.content ?? "").replace(/<think>[\s\S]*?<\/think>/g, "").trim(),
        ...(message?.tool_calls
          ? { toolCalls: message.tool_calls.map((call) => call.function) }
          : {}),
        promptTokens: json.usage?.prompt_tokens ?? 0,
        completionTokens: json.usage?.completion_tokens ?? 0,
        ms: Math.round(performance.now() - started),
        cached: false,
      };
      NodeFS.mkdirSync(dir, { recursive: true, mode: 0o700 });
      NodeFS.writeFileSync(file, JSON.stringify(result), { mode: 0o600 });
      if (usage) {
        usage.calls++;
        usage.promptTokens += result.promptTokens;
        usage.completionTokens += result.completionTokens;
        usage.ms += result.ms;
      }
      return result;
    } catch (error) {
      lastError = error;
      await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
    }
  }
  throw lastError;
}

/** Runs async work with bounded concurrency, preserving order. */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]!, i);
      }
    }),
  );
  return out;
}

const BATCH = Number(process.env.TESS_EVAL_JUDGE_BATCH ?? 10);
const cacheFile = (key: string) => NodePath.join(CACHE_DIR, key.slice(0, 2), `${key}.json`);
interface Pending {
  readonly messages: readonly ChatMessage[];
  readonly key: string;
  readonly resolve: (text: string) => void;
  readonly reject: (error: unknown) => void;
}
const queues = new Map<ModelEndpoint, { items: Pending[]; timer?: NodeJS.Timeout }>();

async function flush(judge: ModelEndpoint, usage: UsageLedger | undefined) {
  const q = queues.get(judge)!;
  clearTimeout(q.timer);
  const items = q.items.splice(0, BATCH);
  if (q.items.length > 0) void flush(judge, usage);
  const single = (m: readonly ChatMessage[]) =>
    chat(judge, m, { maxTokens: 200, usage, cacheTag: "judge-single" }).then((r) => r.text);
  let texts: string[] | null = null;
  try {
    const tasks = items
      .map((it, i) =>
        [
          `### Task ${i + 1}`,
          ...it.messages.map((m) =>
            m.role === "system" ? `Instructions: ${m.content}` : m.content,
          ),
        ].join("\n"),
      )
      .join("\n\n");
    const r = await chat(
      judge,
      [
        {
          role: "system",
          content:
            `You grade ${items.length} independent tasks. Each has its own instructions; do each one on its own, exactly as it asks. ` +
            `Reply with only a JSON array of ${items.length} strings: string i is your complete reply to task i, in the format that task requests.`,
        },
        { role: "user", content: tasks },
      ],
      { maxTokens: 120 * items.length, usage, cacheTag: "judge-batch-v1" },
    );
    const parsed = JSON.parse(r.text.slice(r.text.indexOf("["), r.text.lastIndexOf("]") + 1));
    if (Array.isArray(parsed) && parsed.length === items.length) texts = parsed.map(String);
  } catch {
    texts = null;
  }
  for (const [i, it] of items.entries()) {
    try {
      const text = texts?.[i] ?? (await single(it.messages));
      NodeFS.mkdirSync(NodePath.dirname(cacheFile(it.key)), { recursive: true, mode: 0o700 });
      NodeFS.writeFileSync(cacheFile(it.key), JSON.stringify({ text, batched: texts !== null }));
      it.resolve(text);
    } catch (error) {
      it.reject(error);
    }
  }
}

/**
 * A grading call. CLI judges (Terra, Neon, Haiku) carry ~17k tokens of fixed overhead per call,
 * so their grades are queued and sent ten to a call; each grade is cached on its own.
 */
export function judgeChat(
  judge: ModelEndpoint,
  messages: readonly ChatMessage[],
  usage?: UsageLedger,
): Promise<string> {
  if (judge.kind === undefined || judge.kind === "openai" || BATCH <= 1)
    return chat(judge, messages, { maxTokens: 200, usage }).then((r) => r.text);
  const key = NodeCrypto.createHash("sha256")
    .update(JSON.stringify([judge.model, messages, "judge-item-v1"]))
    .digest("hex");
  if (NodeFS.existsSync(cacheFile(key)))
    return Promise.resolve(
      (JSON.parse(NodeFS.readFileSync(cacheFile(key), "utf8")) as { text: string }).text,
    );
  return new Promise((resolve, reject) => {
    const q = queues.get(judge) ?? { items: [] };
    queues.set(judge, q);
    q.items.push({ messages, key, resolve, reject });
    clearTimeout(q.timer);
    if (q.items.length >= BATCH) void flush(judge, usage);
    else q.timer = setTimeout(() => void flush(judge, usage), 4000);
  });
}

const LME_RULES: Record<string, string> = {
  default:
    "I will give you a question, a correct answer, and a response from a model. Please answer yes if the response contains the correct answer. Otherwise, answer no. If the response is equivalent to the correct answer or contains all the intermediate steps to get the correct answer, you should also answer yes. If the response only contains a subset of the information required by the answer, answer no.",
  "temporal-reasoning":
    "I will give you a question, a correct answer, and a response from a model. Please answer yes if the response contains the correct answer. Otherwise, answer no. If the response is equivalent to the correct answer or contains all the intermediate steps to get the correct answer, you should also answer yes. If the response only contains a subset of the information required by the answer, answer no. In addition, do not penalize off-by-one errors for the number of days. If the question asks for the number of days/weeks/months, etc., and the model makes off-by-one errors (e.g., predicting 19 days when the answer is 18), the model's response is still correct.",
  "knowledge-update":
    "I will give you a question, a correct answer, and a response from a model. Please answer yes if the response contains the correct answer. Otherwise, answer no. If the response contains some previous information along with an updated answer, the response should be considered as correct as long as the updated answer is the required answer.",
  "single-session-preference":
    "I will give you a question, a rubric for desired personalized response, and a response from a model. Please answer yes if the response satisfies the desired response. Otherwise, answer no. The model does not need to reflect all the points in the rubric. The response is correct as long as it recalls and utilizes the user's personal information correctly.",
};

/** LongMemEval's own per-type judge prompts (evaluate_qa.py), answered yes or no. */
function lmePrompt(type: string, abstention: boolean, q: string, gold: string, answer: string) {
  if (abstention)
    return `I will give you an unanswerable question, an explanation, and a response from a model. Please answer yes if the model correctly identifies the question as unanswerable. The model could say that the information is incomplete, or some other information is given but the asked information is not.\n\nQuestion: ${q}\n\nExplanation: ${gold}\n\nModel Response: ${answer}\n\nDoes the model correctly identify the question as unanswerable? Answer yes or no only.`;
  const rubric = type === "single-session-preference" ? "Rubric" : "Correct Answer";
  return `${LME_RULES[type] ?? LME_RULES.default}\n\nQuestion: ${q}\n\n${rubric}: ${gold}\n\nModel Response: ${answer}\n\nIs the model response correct? Answer yes or no only.`;
}

// Mem0's LoCoMo judge prompt (also used by OpenViking's LoCoMo harness), asked for a bare label.
const MEM0_JUDGE = `Your task is to label an answer to a question as 'CORRECT' or 'WRONG'. You will be given the following data:
    (1) a question (posed by one user to another user),
    (2) a 'gold' (ground truth) answer,
    (3) a generated answer
which you will score as CORRECT/WRONG.

The point of the question is to ask about something one user should know about the other user based on their prior conversations.
The gold answer will usually be a concise and short answer that includes the referenced topic, for example:
Question: Do you remember what I got the last time I went to Hawaii?
Gold answer: A shell necklace
The generated answer might be much longer, but you should be generous with your grading - as long as it touches on the same topic as the gold answer, it should be counted as CORRECT.

For time related questions, the gold answer will be a specific date, month, year, etc. The generated answer might be much longer or use relative time references (like "last Tuesday" or "next month"), but you should be generous with your grading - as long as it refers to the same date or time period as the gold answer, it should be counted as CORRECT. Even if the format differs (e.g., "May 7th" vs "7 May"), consider it CORRECT if it's the same date.

Now it's time for the real question:
Question: {question}
Gold answer: {gold}
Generated answer: {answer}

Do NOT include both CORRECT and WRONG in your response. Reply with exactly one word: CORRECT or WRONG.`;

export const mem0JudgeMessages = (
  question: string,
  gold: string,
  answer: string,
): ChatMessage[] => [
  {
    role: "system",
    content:
      "You are an expert grader that determines if answers to questions match a gold standard answer",
  },
  {
    role: "user",
    content: MEM0_JUDGE.replace("{question}", question)
      .replace("{gold}", gold)
      .replace("{answer}", answer),
  },
];

/** LLM-as-judge correctness: a strict rubric by default, or Mem0's lenient LoCoMo prompt. */
export async function judgeAnswer(
  judge: ModelEndpoint,
  input: {
    question: string;
    gold: string;
    answer: string;
    abstention?: boolean;
    prompt?: "strict" | "mem0" | "lme";
    type?: string;
  },
  usage?: UsageLedger,
  privateData = false,
): Promise<boolean> {
  const norm = (s: string) =>
    s
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .trim();
  const gold = norm(input.gold);
  if (input.prompt === "lme") {
    const text = await judgeChat(
      judge,
      [
        {
          role: "user",
          content: lmePrompt(
            input.type ?? "",
            input.abstention ?? false,
            input.question,
            input.gold,
            input.answer,
          ),
        },
      ],
      usage,
    );
    return /^\W*yes\b/i.test(text);
  }
  if (!input.abstention && gold.length >= 2 && ` ${norm(input.answer)} `.includes(` ${gold} `))
    return true;
  const rubric = input.abstention
    ? "The question cannot be answered from the history. The response is CORRECT only if it says it does not know or that the information is not available."
    : "The response is CORRECT if it contains the gold answer or an equivalent of it (same meaning, dates may be formatted differently). It is WRONG if it gives a different answer, says it does not know, or only partially answers a multi-part gold answer.";
  const messages: ChatMessage[] =
    input.prompt === "mem0"
      ? mem0JudgeMessages(input.question, input.gold, input.answer)
      : [
          {
            role: "system",
            content: `You grade answers. ${rubric} Reply with exactly one word: CORRECT or WRONG.`,
          },
          {
            role: "user",
            content: `Question: ${input.question}\nGold answer: ${input.gold}\nResponse: ${input.answer}\nGrade:`,
          },
        ];
  const text = privateData
    ? (await chat(judge, messages, { maxTokens: 4, usage, privateData })).text
    : await judgeChat(judge, messages, usage);
  return /\bCORRECT\b/i.test(text) && !/\bWRONG\b/i.test(text);
}

export function percentile(values: readonly number[], p: number) {
  if (values.length === 0) return 0;
  const sorted = values.toSorted((a, b) => a - b);
  return sorted[
    Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  ]!;
}
