// A UTF-8 byte is a conservative upper bound for ordinary text in byte-based
// vendor tokenizers. Never guess four characters/token for paths or non-Latin text.
export function fit(text: string, bytes: number) {
  let used = 0;
  let end = 0;
  for (const char of text) {
    used += Buffer.byteLength(char);
    if (used > bytes) break;
    end += char.length;
  }
  return text.slice(0, end);
}
