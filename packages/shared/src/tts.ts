const FENCED_CODE_BLOCK = /```[\s\S]*?```/g;
const INLINE_CODE = /`([^`]+)`/g;
const MARKDOWN_IMAGE = /!\[([^\]]*)\]\([^)]+\)/g;
const MARKDOWN_LINK = /\[([^\]]+)\]\([^)]+\)/g;
const MARKDOWN_HEADING = /^#{1,6}\s+/gm;
const MARKDOWN_BLOCKQUOTE = /^>\s?/gm;
const MARKDOWN_LIST_BULLET = /^\s*(?:[-*+]|\d+\.)\s+/gm;
const MARKDOWN_EMPHASIS = /(\*\*|__|\*|_)(.*?)\1/g;
const RAW_URL = /https?:\/\/\S+/g;
const HORIZONTAL_RULE = /^\s*(?:---+|\*\*\*+|___+)\s*$/gm;

// Common abbreviations that end in a period but should not split a spoken sentence.
const ABBREVIATIONS =
  /\b(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|vs|etc|e\.g|i\.e|Fig|No|Vol|approx|min|max|sec|hr|hrs|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)\./gi;

const ABBREVIATION_PLACEHOLDER = "\u0000";

/**
 * Strips markdown formatting, code fences, and raw URLs so assistant replies read aloud cleanly.
 */
export function normalizeTextForSpeech(markdown: string): string {
  let text = markdown
    .replace(FENCED_CODE_BLOCK, " ")
    .replace(HORIZONTAL_RULE, " ")
    .replace(MARKDOWN_IMAGE, "$1")
    .replace(MARKDOWN_LINK, "$1")
    .replace(INLINE_CODE, "$1")
    .replace(RAW_URL, "link")
    .replace(MARKDOWN_HEADING, "")
    .replace(MARKDOWN_BLOCKQUOTE, "")
    .replace(MARKDOWN_LIST_BULLET, "");

  // Run twice for nested emphasis like ***bold italic***.
  text = text.replace(MARKDOWN_EMPHASIS, "$2").replace(MARKDOWN_EMPHASIS, "$2");

  return text
    .replace(/\r\n?/g, "\n")
    .replace(/\n{2,}/g, ". ")
    .replace(/\n/g, " ")
    .replace(/\s+/g, " ")
    .replace(/\.\s*\./g, ".")
    .trim();
}

/**
 * Splits normalized prose into sentence-sized chunks for low time-to-first-audio streaming TTS.
 */
export function splitTtsSentences(input: string, maxChars = 220): string[] {
  const normalized = normalizeTextForSpeech(input);
  if (!normalized) return [];

  // Protect decimal numbers (e.g. 0.6, 3.14) and abbreviations from naive sentence splitting.
  const protectedText = normalized
    .replace(ABBREVIATIONS, (match) => match.slice(0, -1) + ABBREVIATION_PLACEHOLDER)
    .replace(/(\d)\.(\d)/g, `$1${ABBREVIATION_PLACEHOLDER}$2`);

  const rawSentences = protectedText
    .split(/(?<=[.!?])\s+/)
    .map((part) => part.replaceAll(ABBREVIATION_PLACEHOLDER, ".").trim())
    .filter((part) => part.length > 0);

  const chunks: string[] = [];
  for (const sentence of rawSentences) {
    if (sentence.length <= maxChars) {
      chunks.push(sentence);
      continue;
    }
    // Split overly long sentences on clause punctuation, then on word boundaries.
    const clauses = sentence.split(/(?<=[,;:\u2014])\s+/);
    let buffer = "";
    for (const clause of clauses) {
      if (buffer && buffer.length + 1 + clause.length <= maxChars) {
        buffer = `${buffer} ${clause}`;
        continue;
      }
      if (buffer) {
        chunks.push(buffer);
        buffer = "";
      }
      if (clause.length <= maxChars) {
        buffer = clause;
      } else {
        const words = clause.split(/\s+/);
        for (const word of words) {
          if (buffer && buffer.length + 1 + word.length <= maxChars) {
            buffer = `${buffer} ${word}`;
          } else {
            if (buffer) chunks.push(buffer);
            buffer = word;
          }
        }
      }
    }
    if (buffer) chunks.push(buffer);
  }

  return chunks;
}

/**
 * Encodes mono Float32 PCM samples in [-1, 1] into a standard 16-bit PCM WAV container.
 */
export function encodeWavPcm16(samples: Float32Array, sampleRate: number): Uint8Array<ArrayBuffer> {
  const numChannels = 1;
  const bitsPerSample = 16;
  const blockAlign = (numChannels * bitsPerSample) / 8;
  const byteRate = sampleRate * blockAlign;
  const dataBytes = samples.length * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);

  const writeAscii = (offset: number, value: string) => {
    for (let i = 0; i < value.length; i++) {
      view.setUint8(offset + i, value.charCodeAt(i));
    }
  };

  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);
  writeAscii(36, "data");
  view.setUint32(40, dataBytes, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i++) {
    const sample = Math.max(-1, Math.min(1, samples[i] ?? 0));
    view.setInt16(offset, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
    offset += 2;
  }

  return new Uint8Array(buffer);
}
