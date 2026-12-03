import { containment } from "./ContextPolicy.ts";

export interface TurnSignals {
  readonly correction: boolean;
  readonly repeat: boolean;
  readonly cancel: boolean;
  readonly praise: boolean;
  /** "short" when he asked for less, "detailed" when he asked for more. */
  readonly lengthPreference: "short" | "detailed" | null;
  /** Explicitly stated likes/dislikes, verbatim object phrases. */
  readonly likes: readonly string[];
  readonly dislikes: readonly string[];
}

const CORRECTION =
  /^(no\b|nope\b|wrong\b|not that\b|that'?s not\b|that is not\b|i meant\b|i said\b|actually[, ]|not what i\b)|\b(you misunderstood|that's wrong|incorrect)\b/i;
const CANCEL = /^(stop\b|cancel\b|never ?mind\b|forget it\b|abort\b|hold on\b|wait,? stop\b)/i;
const PRAISE = /\b(thanks|thank you|perfect|nice one|nailed it|great job|love it|exactly right)\b/i;
const SHORTER =
  /\b(too long|shorter|tl;?dr|too verbose|less detail|keep it brief|be brief|wall of text)\b/i;
const LONGER = /\b(more detail|elaborate|too short|go deeper|explain more|be more thorough)\b/i;
const LIKE = /\bi (?:really )?(?:prefer|like|love|enjoy)\s+([^.,;!?]{3,60})/gi;
const DISLIKE =
  /\bi (?:really )?(?:hate|dislike|can't stand|cannot stand|don't like|do not like)\s+([^.,;!?]{3,60})/gi;

/**
 * Turns one user message, read against the recent conversation, into improvement signals.
 * Deterministic and cheap: it runs on every turn, and a model never decides what counts as a
 * correction (that would let the loop learn to hide its own corrections).
 */
export function classifyTurn(input: {
  readonly text: string;
  readonly recentUserTexts: readonly string[];
}): TurnSignals {
  const text = input.text.trim();
  const grams = new Set<string>();
  const wordsOf = (s: string) =>
    s
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s]+/gu, " ")
      .split(/\s+/)
      .filter(Boolean);
  const repeat =
    wordsOf(text).length >= 4 &&
    input.recentUserTexts.slice(-5).some((prior) => {
      grams.clear();
      const w = wordsOf(prior);
      for (let i = 0; i + 2 < w.length; i++) grams.add(`${w[i]} ${w[i + 1]} ${w[i + 2]}`);
      return containment(text, grams) >= 0.6;
    });
  const likes = [...text.matchAll(LIKE)].map((m) => m[1]!.trim().toLowerCase());
  const dislikes = [...text.matchAll(DISLIKE)].map((m) => m[1]!.trim().toLowerCase());
  return {
    correction: CORRECTION.test(text),
    repeat,
    cancel: CANCEL.test(text),
    praise: PRAISE.test(text),
    lengthPreference: SHORTER.test(text) ? "short" : LONGER.test(text) ? "detailed" : null,
    likes,
    dislikes,
  };
}
