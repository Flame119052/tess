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
  const visibleText = withoutDirection.replace(TOOL_CALL_RE, "").trim();
  return { raw, preamble, visibleText, toolCalls };
}

export function countWords(text: string): number {
  const clean = text.trim();
  if (!clean) return 0;
  return clean.split(/\s+/).filter(Boolean).length;
}

function countSpokenBlocks(text: string): number {
  return text
    .trim()
    .split(/\n+/)
    .map((line) => line.trim())
    .filter(Boolean).length;
}

function writtenVoiceFormatting(text: string): readonly string[] {
  const found = new Set<string>();
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (/^[-*•]\s+/.test(trimmed) || /^\d+[.)]\s+/.test(trimmed)) found.add("list formatting");
    if (trimmed.startsWith("|")) found.add("markdown table");
    if (trimmed.startsWith("```")) found.add("code fence");
    if (/^#{1,6}\s+/.test(trimmed)) found.add("heading");
  }
  return [...found];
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

  if (exp.minSpokenWords !== undefined && countWords(parsed.visibleText) < exp.minSpokenWords) {
    failures.push(
      `expected at least ${exp.minSpokenWords} spoken words, got ${countWords(parsed.visibleText)}`,
    );
  }

  if (exp.maxSpokenWords !== undefined && parsed.toolCalls.length === 0) {
    const words = countWords(parsed.visibleText);
    if (words === 0) {
      failures.push("expected a spoken reply, got no visible text");
    } else if (words > exp.maxSpokenWords) {
      failures.push(
        `expected at most ${exp.maxSpokenWords} spoken words (no monologue), got ${words}`,
      );
    }
  }

  if (exp.requireConversationalVoice && parsed.toolCalls.length === 0) {
    const blocks = countSpokenBlocks(parsed.visibleText);
    if (blocks > 1) {
      failures.push(
        `expected one conversational spoken turn without paragraphs, got ${blocks} written blocks`,
      );
    }
    const formatting = writtenVoiceFormatting(parsed.visibleText);
    if (formatting.length > 0) {
      failures.push(`expected spoken wording without ${formatting.join(", ")}`);
    }
  }

  if (exp.textMustContainAny && exp.textMustContainAny.length > 0) {
    const lower = parsed.visibleText.toLowerCase().replaceAll("’", "'");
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
