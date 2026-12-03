// OpenAI-compatible chat client for the Tess mind evals. Responses are cached by prompt hash so
// reruns are free, and every call's tokens and latency are logged for cost accounting.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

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

/** LLM-as-judge correctness, LongMemEval/Mem0 style: CORRECT or WRONG. */
export async function judgeAnswer(
  judge: ModelEndpoint,
  input: { question: string; gold: string; answer: string; abstention?: boolean },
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
  const r = await chat(
    judge,
    [
      {
        role: "system",
        content: `You grade answers. ${rubric} Reply with exactly one word: CORRECT or WRONG.`,
      },
      {
        role: "user",
        content: `Question: ${input.question}\nGold answer: ${input.gold}\nResponse: ${input.answer}\nGrade:`,
      },
    ],
    { maxTokens: 4, usage, privateData },
  );
  return /\bCORRECT\b/i.test(r.text) && !/\bWRONG\b/i.test(r.text);
}

export function percentile(values: readonly number[], p: number) {
  if (values.length === 0) return 0;
  const sorted = values.toSorted((a, b) => a - b);
  return sorted[
    Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  ]!;
}
