const escapePattern = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export class TessNeverSayFilter {
  readonly #phrases: readonly string[];
  readonly #pattern: RegExp | null;
  #pending = "";

  constructor(phrases: readonly string[]) {
    this.#phrases = [...new Set(phrases.filter(Boolean))].sort((a, b) => b.length - a.length);
    this.#pattern = this.#phrases.length
      ? new RegExp(this.#phrases.map(escapePattern).join("|"), "giu")
      : null;
  }

  push(text: string) {
    this.#pending += text;
    return this.#drain(false);
  }

  flush() {
    return this.#drain(true);
  }

  #drain(flush: boolean) {
    if (this.#pattern === null) {
      const output = this.#pending;
      this.#pending = "";
      return output;
    }
    let held = 0;
    if (!flush) {
      for (const phrase of this.#phrases) {
        const max = Math.min(phrase.length - 1, this.#pending.length);
        for (let length = max; length > held; length--) {
          if (
            this.#pending.slice(-length).toLocaleLowerCase("en-US") ===
            phrase.slice(0, length).toLocaleLowerCase("en-US")
          ) {
            held = length;
            break;
          }
        }
      }
    }
    const safeEnd = this.#pending.length - held;
    let output = "";
    let cursor = 0;
    this.#pattern.lastIndex = 0;
    for (const match of this.#pending.matchAll(this.#pattern)) {
      if (match.index >= safeEnd) break;
      output += this.#pending.slice(cursor, match.index) + "[omitted]";
      cursor = match.index + match[0].length;
    }
    const end = Math.max(cursor, safeEnd);
    output += this.#pending.slice(cursor, end);
    this.#pending = this.#pending.slice(end);
    return output;
  }
}
