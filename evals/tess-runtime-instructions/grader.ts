import type { TessRuntimeEvalCase } from "./cases.ts";

export interface ParsedToolCall {
  readonly name: string;
  readonly args: Record<string, unknown>;
}

export interface ParsedModelResponse {
  readonly raw: string;
  readonly preamble: string;
  readonly visibleText: string;
  readonly toolCalls: readonly ParsedToolCall[];
}

export interface GradeResult {
  readonly pass: boolean;
  readonly failures: readonly string[];
  readonly parsed: ParsedModelResponse;
}

const SPEAK_DIRECTION_RE = /^\s*<speak-direction>[\s\S]*?<\/speak-direction>\s*/i;
const TOOL_CALL_RE = /<tool_call\s+name="([^"]+)"\s*>([\s\S]*?)<\/tool_call>/gi;

export function parseResponse(raw: string): ParsedModelResponse {
  const withoutDirection = raw.replace(SPEAK_DIRECTION_RE, "").trim();
  const toolCalls: ParsedToolCall[] = [];
  let firstCallIndex = -1;

  for (const match of withoutDirection.matchAll(TOOL_CALL_RE)) {
    if (firstCallIndex === -1 && match.index !== undefined) firstCallIndex = match.index;
    const name = (match[1] ?? "").trim();
    const body = (match[2] ?? "").trim();
    let args: Record<string, unknown> = {};
    if (body) {
      try {
        const parsed = JSON.parse(body);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          args = parsed as Record<string, unknown>;
        }
      } catch {
        args = {};
      }
    }
    if (name) toolCalls.push({ name, args });
  }

  const preamble = firstCallIndex >= 0 ? withoutDirection.slice(0, firstCallIndex).trim() : "";
  const visibleText = withoutDirection.replace(TOOL_CALL_RE, "").replace(/\s+/g, " ").trim();
  return { raw, preamble, visibleText, toolCalls };
}

export function countSentences(text: string): number {
  const clean = text.trim();
  if (!clean) return 0;
  return clean
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean).length;
}

export function countWords(text: string): number {
  const clean = text.trim();
  if (!clean) return 0;
  return clean.split(/\s+/).filter(Boolean).length;
}

export function gradeCase(evalCase: TessRuntimeEvalCase, rawResponse: string): GradeResult {
  const parsed = parseResponse(rawResponse);
  const failures: string[] = [];
  const calledNames = parsed.toolCalls.map((c) => c.name);
  const exp = evalCase.expect;

  for (const required of exp.mustCall ?? []) {
    if (!calledNames.includes(required)) {
      failures.push(
        `missing required tool call: ${required} (called: ${calledNames.join(", ") || "none"})`,
      );
    }
  }

  for (const [toolName, expectedArgs] of Object.entries(exp.mustCallArgsContain ?? {})) {
    const matching = parsed.toolCalls.filter((c) => c.name === toolName);
    if (matching.length === 0) continue;
    const ok = matching.some((call) =>
      Object.entries(expectedArgs).every(([k, v]) => call.args[k] === v),
    );
    if (!ok) {
      failures.push(
        `tool ${toolName} args did not match expected ${JSON.stringify(expectedArgs)} (got: ${JSON.stringify(matching.map((m) => m.args))})`,
      );
    }
  }

  for (const forbidden of exp.mustNotCall ?? []) {
    if (calledNames.includes(forbidden)) {
      failures.push(`called forbidden tool: ${forbidden}`);
    }
  }

  if (exp.maxCalls !== undefined && parsed.toolCalls.length > exp.maxCalls) {
    failures.push(`too many tool calls: ${parsed.toolCalls.length} > ${exp.maxCalls}`);
  }

  if (exp.requireVoicePreamble && parsed.toolCalls.length > 0) {
    const words = countWords(parsed.preamble);
    if (words < 1 || words > 10) {
      failures.push(
        `expected brief voice acknowledgement (1-10 words) before tool call, got ${words} words ("${parsed.preamble}")`,
      );
    }
  }

  if (exp.forbidVoicePreamble && parsed.toolCalls.length > 0) {
    const words = countWords(parsed.preamble);
    if (words > 0) {
      failures.push(`unexpected preamble before text-mode tool call: "${parsed.preamble}"`);
    }
  }

  if (exp.maxSentences !== undefined && parsed.toolCalls.length === 0) {
    const sentences = countSentences(parsed.visibleText);
    if (sentences === 0 || sentences > exp.maxSentences) {
      failures.push(`expected 1-${exp.maxSentences} sentences, got ${sentences}`);
    }
  }

  if (exp.textMustContainAny && exp.textMustContainAny.length > 0) {
    const lower = parsed.visibleText.toLowerCase();
    const hit = exp.textMustContainAny.some((needle) => lower.includes(needle.toLowerCase()));
    if (!hit) {
      failures.push(`response did not mention any of [${exp.textMustContainAny.join(", ")}]`);
    }
  }

  for (const forbidden of exp.textMustNotContain ?? []) {
    if (parsed.visibleText.toLowerCase().includes(forbidden.toLowerCase())) {
      failures.push(`response contained forbidden phrase "${forbidden}"`);
    }
  }

  return { pass: failures.length === 0, failures, parsed };
}
