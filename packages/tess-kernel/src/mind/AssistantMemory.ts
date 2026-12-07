/** Bounded chunks for one assistant reply, cut at sentence or line boundaries where possible. */
export function assistantMemoryChunks(text: string): string[] {
  const clean = text.trim();
  if (!clean) return [];
  const maxChunks = 12;
  const size = Math.max(500, Math.ceil(clean.length / maxChunks));
  const width = Math.min(780, size);
  const chunks: string[] = [];
  for (let start = 0; start < clean.length && chunks.length < maxChunks;) {
    let end = Math.min(start + width, clean.length);
    if (end < clean.length) {
      const part = clean.slice(start, end);
      const floor = Math.floor(part.length * 0.55);
      const cuts: number[] = [];
      const newline = part.lastIndexOf("\n");
      if (newline >= floor) cuts.push(newline + 1);
      for (const match of part.matchAll(/[.!?;]["')\]]?\s+(?=[A-Z""'`*_#\-])/g)) {
        const before = part.slice(0, match.index);
        if (/\b\d{1,3}$/.test(before)) continue;
        if (match.index >= floor) cuts.push(match.index + match[0].length);
      }
      for (const match of part.matchAll(/\b\d{1,3}\.\s+/g))
        if (match.index >= floor) cuts.push(match.index);
      const cut = Math.max(...cuts, 0);
      if (cut > 0) end = start + cut;
    }
    const chunk = clean.slice(start, end).trim();
    if (!chunk) break;
    chunks.push(chunk);
    start = end;
  }
  return chunks;
}
