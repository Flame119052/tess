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

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const aliasPatternCache = new Map<string, readonly RegExp[]>();

// A learned alias can be an ordinary word ("chess", "test"), so it only wakes Tess when said
// alone, after a greeting, or followed by a pause, never as the first word of a sentence.
function aliasPatterns(aliases: readonly string[]): readonly RegExp[] {
  const key = aliases.join("\u0000");
  const cached = aliasPatternCache.get(key);
  if (cached) return cached;
  const names = aliases.map((alias) => escapeRegExp(alias).replace(/\s+/g, "\\s+")).join("|");
  const patterns: readonly RegExp[] =
    names.length === 0
      ? []
      : [
          new RegExp(`^(${GREETING_PREFIX}[\\s,]+(?:${names}))(?=$|${BOUNDARY_AFTER})`, "i"),
          new RegExp(`^(${names})(?=[\\s,.:;!?"'”’)\\]}]*$)`, "i"),
          new RegExp(`^(${names})(?=[,.:;!?]\\s+\\S)`, "i"),
        ];
  if (aliasPatternCache.size > 8) aliasPatternCache.clear();
  aliasPatternCache.set(key, patterns);
  return patterns;
}

/**
 * Matches the "Tess" wake word in a transcript and strips the wake phrase from any
 * trailing spoken command. `aliases` are the spellings STT produced for this user's voice.
 */
export function matchWakeWord(
  transcript: string,
  options?: {
    readonly sensitivity?: WakeWordSensitivity;
    readonly aliases?: readonly string[];
  },
): WakeWordMatch {
  const cleaned = transcript.trim().replace(LEADING_NOISE, "");
  if (cleaned.length === 0) return NO_MATCH;

  const sensitivity = options?.sensitivity ?? "balanced";
  const patterns = [...patternsFor(sensitivity), ...aliasPatterns(options?.aliases ?? [])];
  for (const pattern of patterns) {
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

const MAX_WAKE_ALIASES = 12;
// Words people say on their own all the time; as aliases they would wake Tess constantly.
const UNSAFE_ALIASES = new Set([
  "a",
  "and",
  "hey",
  "hi",
  "is",
  "it",
  "no",
  "ok",
  "okay",
  "so",
  "that",
  "the",
  "this",
  "uh",
  "um",
  "yeah",
  "yes",
]);
const GREETING_WORD = new RegExp(`^${GREETING_PREFIX}[\\s,]+`, "i");

/** The leading word STT wrote for one spoken "Tess", lowercased, or "" when there was none. */
function heardWakeWord(transcript: string): string {
  const cleaned = transcript.trim().replace(LEADING_NOISE, "").replace(GREETING_WORD, "");
  const first = /^[\p{L}\p{N}'’]+/u.exec(cleaned)?.[0] ?? "";
  return first.replace(/[’]/g, "'").toLocaleLowerCase();
}

/**
 * Turns transcripts of the user saying "Tess" into aliases the matcher should accept.
 * Keeps earlier aliases first so recalibrating only adds what is new.
 */
export function learnWakeAliases(
  transcripts: readonly string[],
  existing: readonly string[] = [],
): string[] {
  const aliases: string[] = [];
  const seen = new Set<string>(["tess", "tessa"]);
  for (const candidate of [...existing, ...transcripts.map(heardWakeWord)]) {
    const alias = candidate.trim().toLocaleLowerCase();
    if (alias.length < 2 || alias.length > 40 || seen.has(alias) || UNSAFE_ALIASES.has(alias)) {
      continue;
    }
    seen.add(alias);
    aliases.push(alias);
  }
  return aliases.slice(0, MAX_WAKE_ALIASES);
}

/** How many calibration transcripts wake Tess, with and without the learned aliases. */
export function scoreWakeSamples(
  transcripts: readonly string[],
  input: { readonly sensitivity: WakeWordSensitivity; readonly aliases: readonly string[] },
): { readonly before: number; readonly after: number; readonly total: number } {
  const hits = (aliases: readonly string[]) =>
    transcripts.filter(
      (text) => matchWakeWord(text, { sensitivity: input.sensitivity, aliases }).matched,
    ).length;
  return { before: hits([]), after: hits(input.aliases), total: transcripts.length };
}

/**
 * Wraps a spoken user command with Tess's concise voice-coordinator context on the first turn
 * of a voice conversation, or passes the command cleanly on subsequent turns.
 */
export function formatTessVoicePrompt(
  command: string,
  options?: { readonly includeSystemPreamble?: boolean; readonly speakerSubject?: string },
): string {
  const trimmed = command.trim();
  if (!trimmed) return "";
  const subject = options?.speakerSubject?.trim();
  const speakerContext =
    subject && subject !== "owner"
      ? `Speaker identity subject: ${subject}. First-person statements belong to that speaker, not to Krishay.

`
      : "";
  if (options?.includeSystemPreamble) {
    return `${TESS_COORDINATOR_SYSTEM_PREAMBLE}

${speakerContext}User voice request: ${trimmed}`;
  }
  return speakerContext ? `${speakerContext}User voice request: ${trimmed}` : trimmed;
}
