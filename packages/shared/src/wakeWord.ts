import type { WakeWordSensitivity } from "@t3tools/contracts";

export const TESS_WAKE_WORD_HINTS: readonly string[] = ["Tess", "Tessa", "Hey Tess"];

export const TESS_COORDINATOR_THREAD_TITLE = "Tess";

const TESS_COORDINATOR_SYSTEM_PREAMBLE = [
  "[Voice Coordinator Mode: Tess]",
  "You are Tess, the user's voice coordinator inside T3 Code.",
  "Keep replies concise, natural, and spoken-friendly (1-3 short sentences unless asked for detail).",
  "Avoid raw markdown tables, long file paths, or code fences unless explicitly requested.",
  "Use T3 Code's built-in thread and orchestration MCP tools (t3_thread_list, t3_thread_read, t3_thread_send, t3_thread_launch, etc.) when the user asks about or wants to direct other threads.",
].join(" ");

export type WakeWordMatch =
  | {
      readonly matched: false;
      readonly wakePhrase: "";
      readonly command: "";
      readonly isStandalone: false;
    }
  | {
      readonly matched: true;
      readonly wakePhrase: string;
      readonly command: string;
      readonly isStandalone: boolean;
    };

const NO_MATCH: WakeWordMatch = {
  matched: false,
  wakePhrase: "",
  command: "",
  isStandalone: false,
};

const LEADING_NOISE = /^[\s"'“”‘’([{\-–—,:;!?]+/;
const TRAILING_PUNCTUATION = /^[\s,:;.\-–—!?"'“”‘’]+/;

const GREETING_PREFIX = "(?:hey|hi|ok|okay|yo|hello|excuse\\s+me)";

// Patterns ordered from most specific (greeting + wake word) to bare leading wake word.
// Word boundaries prevent matching substrings like "contest", "protest", "test", "latest", or "hostess".
// oxlint-disable-next-line t3code/no-em-dash-copy -- regex character class matching punctuation emitted by STT
const BOUNDARY_AFTER = `[\\s,.:;!?\\-\u2013\u2014"'”’)\\]}]`;

const LOW_PATTERNS: readonly RegExp[] = [
  new RegExp(`^(${GREETING_PREFIX}[\\s,]+(?:tess|tessa))(?=$|${BOUNDARY_AFTER})`, "i"),
  new RegExp(`^(tess|tessa)(?=$|[,.:;!?"'”’)\\]}])(?!\\s*\\w)`, "i"),
  /^(tess|tessa)(?=[,:;!?]\s+\S)/i,
];

const BALANCED_PATTERNS: readonly RegExp[] = [
  new RegExp(`^(${GREETING_PREFIX}[\\s,]+(?:tess|tessa))(?=$|${BOUNDARY_AFTER})`, "i"),
  new RegExp(`^(tess|tessa)(?=$|${BOUNDARY_AFTER})`, "i"),
];

const HIGH_PATTERNS: readonly RegExp[] = [
  new RegExp(
    `^(${GREETING_PREFIX}[\\s,]+(?:tess|tessa|tes|tesse|test))(?=$|${BOUNDARY_AFTER})`,
    "i",
  ),
  new RegExp(`^(tess|tessa|tes|tesse)(?=$|${BOUNDARY_AFTER})`, "i"),
  // Mid-utterance explicit greeting+name in high sensitivity (e.g. "um hey Tess check the build").
  new RegExp(
    `^(?:(?:uh+|um+|ah+|oh+|so+|well)[\\s,]+)+(${GREETING_PREFIX}[\\s,]+(?:tess|tessa|tes))(?=$|${BOUNDARY_AFTER})`,
    "i",
  ),
  new RegExp(
    `(?:^|[\\s,.;!?])(${GREETING_PREFIX}[\\s,]+(?:tess|tessa))(?=$|${BOUNDARY_AFTER})`,
    "i",
  ),
];

function patternsFor(sensitivity: WakeWordSensitivity): readonly RegExp[] {
  switch (sensitivity) {
    case "low":
      return LOW_PATTERNS;
    case "balanced":
      return BALANCED_PATTERNS;
    case "high":
      return HIGH_PATTERNS;
  }
}

/**
 * Matches the "Tess" wake word in a transcript and strips the wake phrase from any
 * trailing spoken command.
 */
export function matchWakeWord(
  transcript: string,
  options?: { readonly sensitivity?: WakeWordSensitivity },
): WakeWordMatch {
  const cleaned = transcript.trim().replace(LEADING_NOISE, "");
  if (cleaned.length === 0) return NO_MATCH;

  const sensitivity = options?.sensitivity ?? "balanced";
  for (const pattern of patternsFor(sensitivity)) {
    const match = pattern.exec(cleaned);
    if (!match || match[1] === undefined) continue;
    const matchEnd = match.index + match[0].length;
    const remainder = cleaned.slice(matchEnd).replace(TRAILING_PUNCTUATION, "").trim();
    return {
      matched: true,
      wakePhrase: match[1].trim(),
      command: remainder,
      isStandalone: remainder.length === 0,
    };
  }

  return NO_MATCH;
}

/**
 * Wraps a spoken user command with Tess's concise voice-coordinator context on the first turn
 * of a voice conversation, or passes the command cleanly on subsequent turns.
 */
export function formatTessVoicePrompt(
  command: string,
  options?: { readonly includeSystemPreamble?: boolean },
): string {
  const trimmed = command.trim();
  if (!trimmed) return "";
  if (options?.includeSystemPreamble) {
    return `${TESS_COORDINATOR_SYSTEM_PREAMBLE}\n\nUser voice request: ${trimmed}`;
  }
  return trimmed;
}
