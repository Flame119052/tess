import { describe, expect, it } from "vite-plus/test";
import { computeSpeechGate, DEFAULT_TESS_SPEECH_GATE, tessSpeechGate } from "./tessVoiceProfile";

describe("computeSpeechGate", () => {
  it("sits between a quiet room and a soft voice", () => {
    const gate = computeSpeechGate({
      noiseLevels: Array.from({ length: 60 }, (_, index) => 0.01 + (index % 5) * 0.001),
      speechPeaks: [0.12, 0.15, 0.2, 0.18, 0.14],
    });
    expect(gate).toBeGreaterThan(0.014);
    expect(gate).toBeLessThan(0.08);
  });

  it("stays above a loud room even when speech is barely louder", () => {
    const gate = computeSpeechGate({ noiseLevels: [0.1, 0.1, 0.1], speechPeaks: [0.11] });
    expect(gate).toBeGreaterThanOrEqual(0.125);
  });

  it("falls back to the default gate without a profile", () => {
    expect(tessSpeechGate({ tessVoiceProfile: null })).toBe(DEFAULT_TESS_SPEECH_GATE);
  });
});
