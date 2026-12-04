// OpenAI-compatible chat client for the Tess mind evals. Responses are cached by prompt hash so
// reruns are free, and every call's tokens and latency are logged for cost accounting.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { agyChat, claudeChat, codexChat, devinChat } from "./frontier.ts";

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
  readonly kind?: "openai" | "codex" | "devin-acp" | "agy" | "claude";
  readonly thought?: string;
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
export const SWE_JUDGE: ModelEndpoint = {
  name: "swe-2-1-medium, thought max (Devin ACP)",
  baseUrl: "devin-acp",
  model: "swe-2-1-medium",
  local: false,
  kind: "devin-acp",
  thought: "max",
};
export const NEON_JUDGE: ModelEndpoint = {
  name: "gemini-4-neon-medium (Antigravity)",
  baseUrl: "agy",
  model: "gemini-4-neon-medium",
  local: false,
  kind: "agy",
};
export const HAIKU: ModelEndpoint = {
  name: "claude-haiku-5-5 (Claude subscription)",
  baseUrl: "claude-cli",
  model: "claude-haiku-5-5",
  local: false,
  kind: "claude",
};
/**
 * `TESS_EVAL_TIER=cheap` runs the local MLX pair; the default is Terra answering, SWE-2.1 judging.
 * `TESS_EVAL_JUDGE=neon|haiku` swaps the judge when SWE-2.1 is rate-limited.
 */
export const EVAL_TIER = process.env.TESS_EVAL_TIER === "cheap" ? "cheap" : "frontier";
export const ANSWERER = EVAL_TIER === "cheap" ? LOCAL_ANSWERER : TERRA;
export const JUDGE =
  EVAL_TIER === "cheap"
    ? LOCAL_JUDGE
    : process.env.TESS_EVAL_JUDGE === "neon"
      ? NEON_JUDGE
      : process.env.TESS_EVAL_JUDGE === "haiku"
        ? HAIKU
        : SWE_JUDGE;

const CACHE_DIR = process.env.TESS_EVAL_CACHE ?? "/Volumes/DellSSD/tess-bench/cache";

export interface ChatResult {
  readonly text: string;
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
    readonly usage?: UsageLedger;
    readonly privateData?: boolean;
    readonly cacheTag?: string;
  } = {},
): Promise<ChatResult> {
  if (options.privateData && (!endpoint.local || !isLoopback(endpoint.baseUrl)))
    throw new Error("Private data may only be sent to a loopback model endpoint.");
  const body = {
    model: endpoint.model,
    messages,
    max_tokens: options.maxTokens ?? 256,
    temperature: options.temperature ?? 0,
    stream: false,
  };
  const key = NodeCrypto.createHash("sha256")
    .update(JSON.stringify([endpoint.model, body, options.cacheTag ?? ""]))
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
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(300_000),
      });
      if (!response.ok) throw new Error(`${response.status} ${await response.text()}`);
      const json = (await response.json()) as {
        choices: { message: { content: string } }[];
        usage?: { prompt_tokens?: number; completion_tokens?: number };
      };
      const result: ChatResult = {
        text: (json.choices[0]?.message.content ?? "")
          .replace(/<think>[\s\S]*?<\/think>/g, "")
          .trim(),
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

/** LLM-as-judge correctness: a strict rubric by default, or Mem0's lenient LoCoMo prompt. */
export async function judgeAnswer(
  judge: ModelEndpoint,
  input: {
    question: string;
    gold: string;
    answer: string;
    abstention?: boolean;
    prompt?: "strict" | "mem0";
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
  if (!input.abstention && gold.length >= 2 && ` ${norm(input.answer)} `.includes(` ${gold} `))
    return true;
  const rubric = input.abstention
    ? "The question cannot be answered from the history. The response is CORRECT only if it says it does not know or that the information is not available."
    : "The response is CORRECT if it contains the gold answer or an equivalent of it (same meaning, dates may be formatted differently). It is WRONG if it gives a different answer, says it does not know, or only partially answers a multi-part gold answer.";
  const messages: ChatMessage[] =
    input.prompt === "mem0"
      ? [
          {
            role: "system",
            content:
              "You are an expert grader that determines if answers to questions match a gold standard answer",
          },
          {
            role: "user",
            content: MEM0_JUDGE.replace("{question}", input.question)
              .replace("{gold}", input.gold)
              .replace("{answer}", input.answer),
          },
        ]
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
  const r = await chat(judge, messages, { maxTokens: 4, usage, privateData });
  return /\bCORRECT\b/i.test(r.text) && !/\bWRONG\b/i.test(r.text);
}

export function percentile(values: readonly number[], p: number) {
  if (values.length === 0) return 0;
  const sorted = values.toSorted((a, b) => a - b);
  return sorted[
    Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  ]!;
}
