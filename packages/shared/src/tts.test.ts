import { describe, expect, it } from "vite-plus/test";
import { encodeWavPcm16, normalizeTextForSpeech, splitTtsSentences } from "./tts.ts";

describe("tts helpers", () => {
  it("normalizes markdown into clean spoken text", () => {
    const input = [
      "## Build status",
      "",
      "- **All tests** passed in `SpeechService.ts`.",
      "- See [the report](https://example.com/report) for details.",
      "",
      "```ts",
      "console.log('skip me');",
      "```",
    ].join("\n");

    const normalized = normalizeTextForSpeech(input);
    expect(normalized).not.toContain("```");
    expect(normalized).not.toContain("skip me");
    expect(normalized).not.toContain("##");
    expect(normalized).not.toContain("**");
    expect(normalized).toContain("Build status");
    expect(normalized).toContain("All tests passed in SpeechService.ts.");
    expect(normalized).toContain("See the report for details.");
  });

  it("splits prose into streaming sentences while preserving decimals and abbreviations", () => {
    const chunks = splitTtsSentences(
      "Dr. Smith checked Parakeet 0.6B today. It used 740.5 MB! Ready to ship?",
    );
    expect(chunks).toEqual([
      "Dr. Smith checked Parakeet 0.6B today.",
      "It used 740.5 MB!",
      "Ready to ship?",
    ]);
  });

  it("breaks overly long sentences into bounded chunks", () => {
    const longSentence =
      "First clause with plenty of descriptive words, second clause with more technical context, third clause that pushes the total well past the limit.";
    const chunks = splitTtsSentences(longSentence, 70);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(70);
    }
  });

  it("encodes mono Float32 PCM into a valid RIFF WAVE PCM16 header and payload", () => {
    const samples = new Float32Array([0, 0.5, -0.5, 1, -1]);
    const wav = encodeWavPcm16(samples, 24_000);
    expect(wav.byteLength).toBe(44 + samples.length * 2);
    const header = new TextDecoder().decode(wav.subarray(0, 4));
    const wave = new TextDecoder().decode(wav.subarray(8, 12));
    const data = new TextDecoder().decode(wav.subarray(36, 40));
    expect(header).toBe("RIFF");
    expect(wave).toBe("WAVE");
    expect(data).toBe("data");
    const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
    expect(view.getUint32(24, true)).toBe(24_000);
    expect(view.getUint16(22, true)).toBe(1);
    expect(view.getUint16(34, true)).toBe(16);
    expect(view.getUint32(40, true)).toBe(samples.length * 2);
  });
});
