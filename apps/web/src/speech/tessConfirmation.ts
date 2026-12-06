export type TessConfirmationDecision = "approve" | "deny";

/**
 * Spoken answers to a paused destructive action. Both lists are exact after normalization, so a
 * sentence that merely contains "no" cannot deny an action by accident.
 */
const APPROVALS = new Set([
  "yes",
  "yeah",
  "yep",
  "yup",
  "sure",
  "ok",
  "okay",
  "approve",
  "approved",
  "confirm",
  "confirmed",
  "go ahead",
  "go for it",
  "do it",
  "please do",
  "yes please",
  "yes go ahead",
]);

const DENIALS = new Set([
  "no",
  "nope",
  "nah",
  "no thanks",
  "cancel",
  "stop",
  "dont",
  "do not",
  "dont do it",
  "do not do it",
  "deny",
  "denied",
  "never mind",
  "nevermind",
  "abort",
]);

const LEADING_ADDRESS = /^(?:hey |ok |okay )?tess[\s,]+/u;

/** Reads a spoken yes or no for the confirmation Tess is waiting on, or nothing. */
export function matchTessConfirmation(raw: string): TessConfirmationDecision | null {
  const normalized = raw
    .toLocaleLowerCase()
    .replaceAll(/[.!?,;:"']/gu, "")
    .replaceAll(/\s+/gu, " ")
    .trim()
    .replace(LEADING_ADDRESS, "");
  if (APPROVALS.has(normalized)) return "approve";
  if (DENIALS.has(normalized)) return "deny";
  return null;
}
