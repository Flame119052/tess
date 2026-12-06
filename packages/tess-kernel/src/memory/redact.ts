// Redact before binding *any* free text to SQLite (including metadata and FTS).
export function redact(text: string) {
  return text
    .replace(/-----BEGIN ([A-Z0-9 ]*PRIVATE KEY)-----[\s\S]*?(?:-----END \1-----|$)/g, "[redacted]")
    .replace(/\bBearer\s+[^\s"',;]+/gi, "Bearer [redacted]")
    .replace(
      /\b(?:sk-[\w-]{8,}|gh[pousr]_[\w]{12,}|github_pat_[\w]+|AKIA[A-Z0-9]{16}|AIza[\w-]{30,}|xox[baprs]-[\w-]+)\b/g,
      "[redacted]",
    )
    .replace(
      /(^|\s)(?:export[ \t]+)?[A-Z_][A-Z0-9_]*[ \t]*=[ \t]*(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|[^\s;]+)/gm,
      "$1[redacted]",
    )
    .replace(
      /(["']?[\w.-]*(?:api[_-]?key|key|password|passwd|token|secret|credential|private[_-]?key)[\w.-]*["']?\s*[:=]\s*)(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|[^\s,;}]+)/gi,
      "$1[redacted]",
    );
}

export function containsSecretLike(text: string) {
  return (
    redact(text) !== text ||
    /\b(?:api[-_ ]?key|key|password|passwd|token|secret|credential)\s*(?:is|=|:)\s*\S+/i.test(text)
  );
}
