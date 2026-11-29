import type { TessSessionEndAction } from "@t3tools/contracts";

const NEGATED_END = /\b(?:don'?t|do not|never|no need to|not)\s+(?:end|close|stop|wrap)/;
const KEEP_PHRASES: ReadonlyArray<RegExp> = [
  /\b(?:keep|maintain|hold|leave|stay)\b.*\b(?:open|session|around|going|it)\b/,
  /\bnot yet\b/,
  /\bnot now\b/,
  /\b(?:i'?m )?still (?:here|around|using (?:it|this))\b/,
];
const END_PHRASES: ReadonlyArray<RegExp> = [
  /\b(?:end|close|stop|shut)\b.*\b(?:it|this|session|down|now)\b/,
  /\bwrap (?:it |this )?up\b/,
  /\b(?:start|begin|starting|beginning) fresh\b/,
  /\bwhen idle\b/,
  /\bthat'?s (?:all|it|fine)\b/,
  /^\s*(?:end|close|wrap|stop)\b/,
];

/**
 * Reads what the owner said back to Tess's end-of-session question: "keep" holds the session,
 * "end" closes it, null means the reply says neither. The server and the voice client share this
 * so a spoken answer and a posted answer are read the same way.
 */
export function interpretTessSessionReply(utterance: string): TessSessionEndAction | null {
  const text = utterance.trim().toLowerCase();
  if (text.length === 0) return null;
  // "Don't end it" names ending and keeps it; negation has to win before the phrases are read.
  if (NEGATED_END.test(text)) return "keep";
  if (END_PHRASES.some((pattern) => pattern.test(text))) return "end";
  if (KEEP_PHRASES.some((pattern) => pattern.test(text))) return "keep";
  // A bare yes or no answers the question itself: "alright if I end this session?"
  if (/^\s*(?:yes|yeah|yep|sure|ok|okay)\b/.test(text)) return "end";
  if (/^\s*(?:no|nope|nah)\b/.test(text)) return "keep";
  return null;
}

/** Whether a reply pins the session open rather than keeping it for one more idle window. */
export function requestPinsSessionOpen(utterance: string): boolean {
  return /\b(?:keep|maintain|hold|pin|leave)\b.*\b(?:open|session)\b/.test(
    utterance.trim().toLowerCase(),
  );
}
