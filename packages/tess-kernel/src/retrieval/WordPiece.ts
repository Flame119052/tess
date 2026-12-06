// BERT-style uncased WordPiece, matching Hugging Face `tokenizers` BertNormalizer +
// BertPreTokenizer + WordPiece for bge/MiniLM `tokenizer.json` files. Parity is tested
// against reference ids in WordPiece.test.ts.

export interface WordPieceVocab {
  readonly vocab: ReadonlyMap<string, number>;
  readonly unkId: number;
  readonly clsId: number;
  readonly sepId: number;
  readonly maxInputCharsPerWord: number;
}

interface TokenizerJson {
  readonly model: {
    readonly vocab: Record<string, number>;
    readonly unk_token?: string;
    readonly max_input_chars_per_word?: number;
  };
}

export function loadWordPieceVocab(tokenizerJson: string): WordPieceVocab {
  const parsed = JSON.parse(tokenizerJson) as TokenizerJson;
  const vocab = new Map(Object.entries(parsed.model.vocab));
  const id = (token: string) => {
    const value = vocab.get(token);
    if (value === undefined) throw new Error(`Tokenizer vocabulary has no ${token}.`);
    return value;
  };
  return {
    vocab,
    unkId: id(parsed.model.unk_token ?? "[UNK]"),
    clsId: id("[CLS]"),
    sepId: id("[SEP]"),
    maxInputCharsPerWord: parsed.model.max_input_chars_per_word ?? 100,
  };
}

const isControl = (ch: string) => {
  if (ch === "\t" || ch === "\n" || ch === "\r") return false;
  return /\p{Cc}|\p{Cf}/u.test(ch);
};
const isWhitespace = (ch: string) => /\s/u.test(ch);
const isPunctuation = (ch: string) => {
  const cp = ch.codePointAt(0) ?? 0;
  if ((cp >= 33 && cp <= 47) || (cp >= 58 && cp <= 64) || (cp >= 91 && cp <= 96)) return true;
  if (cp >= 123 && cp <= 126) return true;
  return /\p{P}/u.test(ch);
};
const isCjk = (cp: number) =>
  (cp >= 0x4e00 && cp <= 0x9fff) ||
  (cp >= 0x3400 && cp <= 0x4dbf) ||
  (cp >= 0x20000 && cp <= 0x2a6df) ||
  (cp >= 0x2a700 && cp <= 0x2b73f) ||
  (cp >= 0x2b740 && cp <= 0x2b81f) ||
  (cp >= 0x2b820 && cp <= 0x2ceaf) ||
  (cp >= 0xf900 && cp <= 0xfaff) ||
  (cp >= 0x2f800 && cp <= 0x2fa1f);

export function normalizeBert(text: string): string {
  let out = "";
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp === 0 || cp === 0xfffd || isControl(ch)) continue;
    if (isWhitespace(ch)) out += " ";
    else if (isCjk(cp)) out += ` ${ch} `;
    else out += ch;
  }
  return out
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{Mn}/gu, "");
}

export function preTokenizeBert(normalized: string): string[] {
  const words: string[] = [];
  let current = "";
  for (const ch of normalized) {
    if (isWhitespace(ch)) {
      if (current) words.push(current);
      current = "";
    } else if (isPunctuation(ch)) {
      if (current) words.push(current);
      words.push(ch);
      current = "";
    } else current += ch;
  }
  if (current) words.push(current);
  return words;
}

export function wordPieceIds(text: string, vocab: WordPieceVocab, maxLength = 512): number[] {
  const ids: number[] = [vocab.clsId];
  const room = maxLength - 2;
  for (const word of preTokenizeBert(normalizeBert(text))) {
    if (ids.length - 1 >= room) break;
    const chars = [...word];
    if (chars.length > vocab.maxInputCharsPerWord) {
      ids.push(vocab.unkId);
      continue;
    }
    const pieces: number[] = [];
    let start = 0;
    let bad = false;
    while (start < chars.length) {
      let end = chars.length;
      let found: number | undefined;
      while (start < end) {
        const sub = (start > 0 ? "##" : "") + chars.slice(start, end).join("");
        const id = vocab.vocab.get(sub);
        if (id !== undefined) {
          found = id;
          break;
        }
        end--;
      }
      if (found === undefined) {
        bad = true;
        break;
      }
      pieces.push(found);
      start = end;
    }
    if (bad) ids.push(vocab.unkId);
    else ids.push(...pieces);
  }
  return [...ids.slice(0, room + 1), vocab.sepId];
}
