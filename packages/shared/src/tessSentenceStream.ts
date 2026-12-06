export interface TessSentenceStreamOptions {
  readonly maxChars?: number;
}

export interface TessSentenceStream {
  readonly push: (delta: string) => ReadonlyArray<string>;
  readonly flush: () => ReadonlyArray<string>;
  readonly reset: () => void;
}

const DEFAULT_MAX_CHARS = 220;

// An em dash closes a clause the way a comma does, so speech may break after it.
const EM_DASH = String.fromCharCode(0x2014);

const HIDDEN_TAGS = ["tool_call", "think", "thought"] as const;
type HiddenTag = (typeof HIDDEN_TAGS)[number];

const NEVER_SPLIT_ABBREVIATIONS = new Set([
  "mr",
  "mrs",
  "ms",
  "dr",
  "prof",
  "sr",
  "jr",
  "st",
  "mt",
  "vs",
  "e.g",
  "eg",
  "i.e",
  "ie",
  "fig",
  "no",
  "vol",
  "approx",
  "jan",
  "feb",
  "mar",
  "apr",
  "jun",
  "jul",
  "aug",
  "sep",
  "sept",
  "oct",
  "nov",
  "dec",
  "dept",
  "est",
  "ref",
  "v",
  "ver",
  "al",
]);

const CONTINUATION_ABBREVIATIONS = new Set([
  "etc",
  "a.m",
  "p.m",
  "u.s",
  "u.s.a",
  "u.k",
  "inc",
  "ltd",
  "co",
  "corp",
  "min",
  "max",
  "sec",
  "hr",
  "hrs",
]);

const MARKDOWN_IMAGE = /!\[([^\]]*)\]\([^)]+\)/g;
const MARKDOWN_LINK = /\[([^\]]+)\]\([^)]+\)/g;
const INLINE_CODE = /`([^`]+)`/g;
const MARKDOWN_HEADING = /^#{1,6}\s+/gm;
const MARKDOWN_BLOCKQUOTE = /^>\s?/gm;
const MARKDOWN_LIST_BULLET = /^\s*(?:[-*+]|\d+[.)])\s+/gm;
const HORIZONTAL_RULE = /^\s*(?:---+|\*\*\*+|___+)\s*$/gm;
const BOLD_OR_STAR_EMPHASIS = /(\*\*|__|\*)(.*?)\1/g;
const UNDERSCORE_EMPHASIS = /(^|[^\w])_([^_\n]+)_(?=$|[^\w])/g;
const RAW_URL = /\bhttps?:\/\/[^\s)]+/gi;
const XML_TAG_REMNANT = /<\/?(?:tool_call|think|thought)\b[^>]*>/gi;
const SPEAKABLE_CHAR = /[\p{L}\p{N}]/u;

/** Cleans markdown, URLs, and stray tool markup into a single speakable TTS sentence. */
export function normalizeTessSpokenText(raw: string): string {
  let text = raw
    .replace(XML_TAG_REMNANT, " ")
    .replace(HORIZONTAL_RULE, " ")
    .replace(MARKDOWN_IMAGE, "$1")
    .replace(MARKDOWN_LINK, "$1")
    .replace(INLINE_CODE, "$1")
    .replace(RAW_URL, (url) => {
      const trailing = /[.,!?;:]+$/.exec(url)?.[0] ?? "";
      return `link${trailing}`;
    })
    .replace(MARKDOWN_HEADING, "")
    .replace(MARKDOWN_BLOCKQUOTE, "")
    .replace(MARKDOWN_LIST_BULLET, "");

  // Run twice for nested emphasis such as ***bold italic***.
  text = text
    .replace(BOLD_OR_STAR_EMPHASIS, "$2")
    .replace(BOLD_OR_STAR_EMPHASIS, "$2")
    .replace(UNDERSCORE_EMPHASIS, "$1$2");

  const collapsed = text.replace(/\r\n?/g, " ").replace(/\n+/g, " ").replace(/\s+/g, " ").trim();

  return SPEAKABLE_CHAR.test(collapsed) ? collapsed : "";
}

function isWhitespace(char: string | undefined): boolean {
  return char !== undefined && /\s/.test(char);
}

function isClosingWrapper(char: string | undefined): boolean {
  return char !== undefined && `"'”’)]`.includes(char);
}

function isOnlyListNumberBefore(buffer: string, punctIndex: number): boolean {
  const lineStart = buffer.lastIndexOf("\n", punctIndex) + 1;
  const prefix = buffer.slice(lineStart, punctIndex);
  return /^\s*(?:[-*+]\s+)?\d+$/.test(prefix);
}

function extractWordBeforeDot(buffer: string, punctIndex: number): string {
  let start = punctIndex;
  while (start > 0 && /[A-Za-z.]/.test(buffer[start - 1]!)) {
    start -= 1;
  }
  return buffer.slice(start, punctIndex).replace(/^\.+/, "");
}

function nextNonWhitespaceChar(buffer: string, fromIndex: number): string | undefined {
  for (let i = fromIndex; i < buffer.length; i += 1) {
    if (!isWhitespace(buffer[i])) return buffer[i];
  }
  return undefined;
}

function hasUnclosedMarkdownLink(buffer: string, upToIndex: number): boolean {
  const slice = buffer.slice(0, upToIndex);
  const openBracket = slice.lastIndexOf("[");
  if (openBracket === -1) return false;
  const linkOpen = slice.indexOf("](", openBracket);
  if (linkOpen === -1) return false;
  const linkClose = slice.indexOf(")", linkOpen + 2);
  return linkClose === -1;
}

function isSentenceEndAt(buffer: string, punctIndex: number, isFinal: boolean): number | null {
  const char = buffer[punctIndex];
  if (char !== "." && char !== "!" && char !== "?") return null;

  // Never split inside an ellipsis like "...".
  if (char === "." && (buffer[punctIndex - 1] === "." || buffer[punctIndex + 1] === ".")) {
    return null;
  }

  // Never split while inside an unclosed markdown link URL like "[docs](https://a.b/c)".
  if (hasUnclosedMarkdownLink(buffer, punctIndex)) {
    return null;
  }

  let end = punctIndex + 1;
  while (end < buffer.length && (buffer[end] === "!" || buffer[end] === "?")) {
    end += 1;
  }
  while (end < buffer.length && isClosingWrapper(buffer[end])) {
    end += 1;
  }

  if (!isFinal) {
    if (end >= buffer.length) return null;
    if (!isWhitespace(buffer[end])) return null;
  } else if (end < buffer.length && !isWhitespace(buffer[end])) {
    return null;
  }

  if (char === ".") {
    // Reject numbered list markers like "1. First item".
    if (isOnlyListNumberBefore(buffer, punctIndex)) return null;

    // Reject single-letter initials other than "I" (e.g. "J. K. Rowling").
    const rawWord = extractWordBeforeDot(buffer, punctIndex);
    const lowerWord = rawWord.toLowerCase();
    if (rawWord.length === 1 && /^[A-Z]$/.test(rawWord) && rawWord !== "I") {
      return null;
    }

    if (NEVER_SPLIT_ABBREVIATIONS.has(lowerWord)) {
      return null;
    }

    if (CONTINUATION_ABBREVIATIONS.has(lowerWord)) {
      const nextChar = nextNonWhitespaceChar(buffer, end);
      if (!isFinal && nextChar === undefined) {
        // Wait for the next token to know whether the sentence continues.
        return null;
      }
      if (nextChar !== undefined && /[a-z0-9]/.test(nextChar)) {
        return null;
      }
    }
  }

  return end;
}

function splitLongSegment(sentence: string, maxChars: number): ReadonlyArray<string> {
  if (sentence.length <= maxChars) return [sentence];
  const clauses = sentence.split(/(?<=[,;:\u2014])\s+/);
  const out: string[] = [];
  let current = "";

  const pushCurrent = () => {
    if (current) {
      out.push(current);
      current = "";
    }
  };

  for (const clause of clauses) {
    if (current && current.length + 1 + clause.length <= maxChars) {
      current = `${current} ${clause}`;
      continue;
    }
    pushCurrent();
    if (clause.length <= maxChars) {
      current = clause;
      continue;
    }
    for (const word of clause.split(/\s+/)) {
      if (current && current.length + 1 + word.length <= maxChars) {
        current = `${current} ${word}`;
      } else {
        pushCurrent();
        current = word;
      }
    }
  }
  pushCurrent();
  return out;
}

function matchHiddenTagStart(
  text: string,
  index: number,
):
  | {
      readonly kind: "match";
      readonly tag: HiddenTag;
      readonly endIndex: number;
    }
  | {
      readonly kind: "partial";
    }
  | null {
  if (text[index] !== "<") return null;
  const remainder = text.slice(index).toLowerCase();
  for (const tag of HIDDEN_TAGS) {
    const prefix = `<${tag}`;
    if (remainder.length < prefix.length) {
      if (prefix.startsWith(remainder)) return { kind: "partial" };
      continue;
    }
    if (!remainder.startsWith(prefix)) continue;
    const afterName = remainder[prefix.length];
    if (afterName === undefined) return { kind: "partial" };
    if (afterName !== ">" && !/\s/.test(afterName)) continue;
    const closeBracket = remainder.indexOf(">", prefix.length);
    if (closeBracket === -1) return { kind: "partial" };
    return { kind: "match", tag, endIndex: index + closeBracket + 1 };
  }
  return null;
}

/**
 * Stateful streaming chunker that turns incremental LLM text deltas into speakable sentences
 * immediately at natural boundaries while skipping fenced code blocks and hidden tool markup.
 */
export function createTessSentenceStream(options?: TessSentenceStreamOptions): TessSentenceStream {
  const maxChars = Math.max(40, options?.maxChars ?? DEFAULT_MAX_CHARS);

  let rawPending = "";
  let inCodeFence: "`" | "~" | null = null;
  let fenceLineBuffer = "";
  let inHiddenTag: HiddenTag | null = null;
  let hiddenTagBuffer = "";
  let proseBuffer = "";

  const reset = () => {
    rawPending = "";
    inCodeFence = null;
    fenceLineBuffer = "";
    inHiddenTag = null;
    hiddenTagBuffer = "";
    proseBuffer = "";
  };

  const ingestRaw = (input: string, isFinal: boolean): void => {
    const text = rawPending + input;
    rawPending = "";

    let i = 0;
    while (i < text.length) {
      if (inHiddenTag !== null) {
        hiddenTagBuffer += text[i]!;
        i += 1;
        const closeToken = `</${inHiddenTag}>`;
        const closeIdx = hiddenTagBuffer.toLowerCase().indexOf(closeToken);
        if (closeIdx !== -1) {
          const tail = hiddenTagBuffer.slice(closeIdx + closeToken.length);
          inHiddenTag = null;
          hiddenTagBuffer = "";
          if (tail.length > 0) {
            proseBuffer += tail;
          }
        } else if (hiddenTagBuffer.length > closeToken.length * 2) {
          hiddenTagBuffer = hiddenTagBuffer.slice(-closeToken.length);
        }
        continue;
      }

      if (inCodeFence !== null) {
        const ch = text[i]!;
        i += 1;
        if (ch === "\n") {
          const trimmed = fenceLineBuffer.trim();
          const closeFence = inCodeFence.repeat(3);
          fenceLineBuffer = "";
          if (trimmed.startsWith(closeFence)) {
            inCodeFence = null;
            if (proseBuffer.length > 0 && !proseBuffer.endsWith("\n")) {
              proseBuffer += "\n";
            }
          }
        } else {
          fenceLineBuffer += ch;
          const trimmed = fenceLineBuffer.trim();
          if (isFinal && i === text.length && trimmed.startsWith(inCodeFence.repeat(3))) {
            inCodeFence = null;
            fenceLineBuffer = "";
          }
        }
        continue;
      }

      const ch = text[i]!;

      // Detect fenced code blocks (``` or ~~~) even when split across token boundaries.
      if (ch === "`" || ch === "~") {
        let runEnd = i;
        while (runEnd < text.length && text[runEnd] === ch) {
          runEnd += 1;
        }
        const runLen = runEnd - i;
        if (runLen >= 3) {
          const prevChar = proseBuffer[proseBuffer.length - 1];
          const atLineStart =
            proseBuffer.length === 0 ||
            prevChar === "\n" ||
            /^[ \t]*$/.test(proseBuffer.slice(proseBuffer.lastIndexOf("\n") + 1));
          if (ch === "`" || atLineStart) {
            inCodeFence = ch;
            fenceLineBuffer = "";
            // Consume rest of the opening fence info line (e.g. ```typescript\n).
            const newlineIdx = text.indexOf("\n", runEnd);
            if (newlineIdx === -1) {
              i = text.length;
            } else {
              i = newlineIdx + 1;
            }
            if (proseBuffer.length > 0 && !proseBuffer.endsWith("\n")) {
              proseBuffer += "\n";
            }
            continue;
          }
        }
        if (!isFinal && runEnd === text.length && runLen < 3) {
          // Hold 1-2 trailing backticks/tildes until the next chunk clarifies whether it's a fence.
          rawPending = text.slice(i);
          break;
        }
        proseBuffer += text.slice(i, runEnd);
        i = runEnd;
        continue;
      }

      // Detect leaked hidden XML tags (<tool_call>, <think>, <thought>).
      if (ch === "<") {
        const tagMatch = matchHiddenTagStart(text, i);
        if (tagMatch?.kind === "match") {
          inHiddenTag = tagMatch.tag;
          hiddenTagBuffer = "";
          i = tagMatch.endIndex;
          continue;
        }
        if (tagMatch?.kind === "partial" && !isFinal) {
          rawPending = text.slice(i);
          break;
        }
      }

      proseBuffer += ch;
      i += 1;
    }
  };

  const emitChunk = (raw: string, out: string[]) => {
    const normalized = normalizeTessSpokenText(raw);
    if (!normalized) return;
    for (const part of splitLongSegment(normalized, maxChars)) {
      out.push(part);
    }
  };

  const drainSentences = (isFinal: boolean): ReadonlyArray<string> => {
    const emitted: string[] = [];

    for (;;) {
      let splitEnd: number | null = null;

      for (let i = 0; i < proseBuffer.length; i += 1) {
        const ch = proseBuffer[i]!;
        if (ch === "\n") {
          const before = proseBuffer.slice(0, i);
          if (normalizeTessSpokenText(before).length > 0) {
            splitEnd = i + 1;
            break;
          }
          // Leading empty/formatting-only line: drop it and continue scanning.
          proseBuffer = proseBuffer.slice(i + 1);
          i = -1;
          continue;
        }

        const sentenceEnd = isSentenceEndAt(proseBuffer, i, isFinal);
        if (sentenceEnd !== null) {
          splitEnd = sentenceEnd;
          break;
        }
      }

      if (splitEnd !== null) {
        const candidate = proseBuffer.slice(0, splitEnd);
        proseBuffer = proseBuffer.slice(splitEnd).replace(/^[ \t]+/, "");
        emitChunk(candidate, emitted);
        continue;
      }

      // If a single unbroken sentence grows beyond maxChars, emit a clean clause/word prefix.
      if (!isFinal && proseBuffer.length >= maxChars) {
        const windowText = proseBuffer.slice(0, maxChars);
        let cut = -1;
        for (let i = windowText.length - 1; i >= Math.floor(maxChars * 0.4); i -= 1) {
          const prev = windowText[i - 1];
          if (
            isWhitespace(windowText[i]) &&
            prev !== undefined &&
            (",;:".includes(prev) || prev === EM_DASH)
          ) {
            cut = i;
            break;
          }
        }
        if (cut === -1) {
          cut = windowText.lastIndexOf(" ");
        }
        if (cut > 0) {
          const candidate = proseBuffer.slice(0, cut);
          proseBuffer = proseBuffer.slice(cut + 1);
          emitChunk(candidate, emitted);
          continue;
        }
      }

      break;
    }

    if (isFinal && proseBuffer.length > 0) {
      const remaining = proseBuffer;
      proseBuffer = "";
      emitChunk(remaining, emitted);
    }

    return emitted;
  };

  return {
    push: (delta) => {
      if (!delta) return [];
      ingestRaw(delta, false);
      return drainSentences(false);
    },
    flush: () => {
      ingestRaw("", true);
      const result = drainSentences(true);
      reset();
      return result;
    },
    reset,
  };
}

/** Convenience helper that feeds an iterable of streamed deltas and flushes the remainder. */
export function chunkTessSentences(
  deltas: Iterable<string>,
  options?: TessSentenceStreamOptions,
): ReadonlyArray<string> {
  const stream = createTessSentenceStream(options);
  const sentences: string[] = [];
  for (const delta of deltas) {
    sentences.push(...stream.push(delta));
  }
  sentences.push(...stream.flush());
  return sentences;
}
