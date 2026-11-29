import { describe, expect, it } from "vite-plus/test";
import {
  chunkTessSentences,
  createTessSentenceStream,
  normalizeTessSpokenText,
} from "./tessSentenceStream.ts";

describe("tessSentenceStream", () => {
  it("emits the first sentence immediately while later tokens are still streaming", () => {
    const stream = createTessSentenceStream();

    expect(stream.push("It is 3:15 PM")).toEqual([]);
    expect(stream.push(".")).toEqual([]);
    expect(stream.push(" Two")).toEqual(["It is 3:15 PM."]);
    expect(stream.push(" threads are running!")).toEqual([]);
    expect(stream.push(" Want details?")).toEqual(["Two threads are running!"]);
    expect(stream.flush()).toEqual(["Want details?"]);
  });

  it("handles character-by-character streaming identically to whole-chunk streaming", () => {
    const text =
      "Dr. Smith shipped v1.2 today, e.g. fixing 3.14 seconds of lag! Check https://app.t3.codes/status for details. All clear?";
    const singleCharDeltas = Array.from(text);
    const wordDeltas = text.match(/\S+\s*/g) ?? [];

    expect(chunkTessSentences(singleCharDeltas)).toEqual([
      "Dr. Smith shipped v1.2 today, e.g. fixing 3.14 seconds of lag!",
      "Check link for details.",
      "All clear?",
    ]);
    expect(chunkTessSentences(singleCharDeltas)).toEqual(chunkTessSentences(wordDeltas));
  });

  it("does not split abbreviations, initials, decimals, versions, URLs, or numbered lists", () => {
    const sentences = chunkTessSentences([
      "Mr. Patel and Prof. J. K. Lee tested v2.4.1 with approx. 0.85 ms jitter. ",
      "1. Opened https://example.com/v1.2/docs.html cleanly.\n",
      "2. Updated server.ts and tessRuntime.ts without errors.",
    ]);

    expect(sentences).toEqual([
      "Mr. Patel and Prof. J. K. Lee tested v2.4.1 with approx. 0.85 ms jitter.",
      "Opened link cleanly.",
      "Updated server.ts and tessRuntime.ts without errors.",
    ]);
  });

  it("handles context-dependent abbreviations like p.m. followed by continuation vs new sentence", () => {
    expect(chunkTessSentences(["It is 3 p.m. right now. Two threads are active."])).toEqual([
      "It is 3 p.m. right now.",
      "Two threads are active.",
    ]);

    expect(chunkTessSentences(["It is 3 p.m. Two threads are active."])).toEqual([
      "It is 3 p.m.",
      "Two threads are active.",
    ]);
  });

  it("skips fenced code blocks even when fence delimiters are split across deltas", () => {
    const sentences = chunkTessSentences([
      "Here is the snippet.\n`",
      "``ts\nconst version = 1.2;\nconsole.log('ignored.');\n`",
      "``\nDone running checks.",
    ]);

    expect(sentences).toEqual(["Here is the snippet.", "Done running checks."]);
  });

  it("strips markdown formatting and leaked hidden tool/think tags while preserving identifiers", () => {
    const sentences = chunkTessSentences([
      "<think>internal chain of thought. should not speak.</think>",
      '<tool_call>{"name":"get_current_time"}</tool_call>',
      "## Status\n",
      "Checked **list_active_threads** with `get_current_time` and [docs](https://example.com/a.b). ",
      "Everything looks *clean*!",
    ]);

    expect(sentences).toEqual([
      "Status",
      "Checked list_active_threads with get_current_time and docs.",
      "Everything looks clean!",
    ]);
  });

  it("emits short utterances cleanly on flush even without trailing punctuation", () => {
    expect(chunkTessSentences(["Done"])).toEqual(["Done"]);
    expect(chunkTessSentences(["3:15 PM"])).toEqual(["3:15 PM"]);
    expect(chunkTessSentences(["   \n\n  "])).toEqual([]);
  });

  it("splits very long run-on utterances on clause or word boundaries", () => {
    const longText =
      "First clause with enough words to exceed the limit quickly, " +
      "second clause that also carries useful detail for the listener, " +
      "and a third clause to finish it cleanly.";
    const sentences = chunkTessSentences([longText], { maxChars: 75 });

    expect(sentences.length).toBeGreaterThanOrEqual(3);
    for (const sentence of sentences) {
      expect(sentence.length).toBeLessThanOrEqual(75);
    }
    expect(sentences.join(" ")).toBe(longText);
  });

  it("normalizes standalone markdown text safely", () => {
    expect(normalizeTessSpokenText("- ***Bold*** `code_name` ![icon](https://x.test/a.png)")).toBe(
      "Bold code_name icon",
    );
    expect(normalizeTessSpokenText("   ---   ")).toBe("");
  });
});
