import { describe, expect, it } from "vite-plus/test";

import {
  clampBeatMs,
  clampExaggeration,
  clampRateScale,
  interpretTtsDirection,
  isNegatedAt,
  normalizeDirection,
  SUPPORTED_PARALINGUISTIC_TAGS,
  type TtsRenderHints,
} from "./expressiveDirection.ts";

const renderHints = (direction: string) => {
  const {
    originalDirection: _original,
    normalizedDirection: _normalized,
    ...hints
  } = interpretTtsDirection(direction);
  return hints;
};

const neutral = {
  exaggeration: 0.5,
  rateScale: 1,
  leadingBeatMs: 0,
  trailingBeatMs: 0,
  tags: [],
};

describe("interpretTtsDirection", () => {
  it("returns neutral hints with no direction", () => {
    const expected: TtsRenderHints = { originalDirection: "", normalizedDirection: "", ...neutral };
    expect(interpretTtsDirection(undefined)).toEqual(expected);
    expect(interpretTtsDirection("   ")).toEqual(expected);
    expect("unsupportedReason" in interpretTtsDirection(undefined)).toBe(false);
  });

  it("keeps the trimmed original and a normalized copy", () => {
    const hints = interpretTtsDirection("  Warm,\n  Don’t   overdo it ");
    expect(hints.originalDirection).toBe("Warm,\n  Don’t   overdo it");
    expect(hints.normalizedDirection).toBe("warm, don't overdo it");
  });

  it("slows and settles a tired read without inventing a sigh", () => {
    expect(renderHints("Tired, a long day behind you.")).toEqual({
      ...neutral,
      exaggeration: 0.35,
      rateScale: 0.92,
      trailingBeatMs: 150,
    });
    expect(renderHints("weary").rateScale).toBe(0.92);
    expect(renderHints("drained").exaggeration).toBe(0.35);
  });

  it("adds a sigh only when the direction names it", () => {
    expect(renderHints("tired, with a sigh").tags).toEqual(["[sigh]"]);
    expect(renderHints("sighing, drained").tags).toEqual(["[sigh]"]);
    expect(renderHints("tired, no sigh").tags).toEqual([]);
    expect(renderHints("tired but without sighing").tags).toEqual([]);
  });

  it("maps warm, dry, energetic, and quick cues", () => {
    expect(renderHints("warm")).toEqual({ ...neutral, exaggeration: 0.55, rateScale: 0.98 });
    expect(renderHints("dry, deadpan")).toEqual({ ...neutral, exaggeration: 0.2 });
    expect(renderHints("excited and energetic")).toEqual({
      ...neutral,
      exaggeration: 0.75,
      rateScale: 1.05,
    });
    expect(renderHints("urgent, keep it quick")).toEqual({ ...neutral, rateScale: 1.12 });
    expect(renderHints("fast")).toEqual({ ...neutral, rateScale: 1.12 });
  });

  it("adds beats for letting a line sit or pausing", () => {
    expect(renderHints("let it sit").trailingBeatMs).toBe(350);
    expect(renderHints("pause after the punchline").trailingBeatMs).toBe(250);
    expect(renderHints("let that land, then a beat").trailingBeatMs).toBe(600);
    expect(renderHints("pause before the answer")).toEqual({ ...neutral, leadingBeatMs: 300 });
    expect(renderHints("after a beat, hesitant")).toEqual({ ...neutral, leadingBeatMs: 300 });
  });

  it("keeps exaggeration low for subtle or don't-overdo-it direction", () => {
    expect(renderHints("excited, but subtle")).toEqual({
      ...neutral,
      exaggeration: 0.3,
      rateScale: 1.05,
    });
    expect(renderHints("energetic, don't overdo it").exaggeration).toBe(0.3);
    expect(renderHints("Excited — don’t overdo it").exaggeration).toBe(0.3);
    expect(renderHints("urgent but controlled").exaggeration).toBe(0.3);
    expect(renderHints("dry, understated").exaggeration).toBe(0.2);
  });

  it("matches whole words only", () => {
    expect(renderHints("upbeat")).toEqual({ ...neutral, exaggeration: 0.75, rateScale: 1.05 });
    expect(renderHints("over breakfast").rateScale).toBe(1);
    expect(renderHints("kind of a downbeat ending").trailingBeatMs).toBe(0);
  });

  it("ignores negated cues", () => {
    expect(renderHints("not tired, warm")).toEqual({
      ...neutral,
      exaggeration: 0.55,
      rateScale: 0.98,
    });
    expect(renderHints("warm, not too excited")).toEqual(renderHints("warm"));
    expect(isNegatedAt("not tired", 4)).toBe(true);
    expect(isNegatedAt("tired, not", 0)).toBe(false);
  });

  it("combines cues independent of their order", () => {
    expect(renderHints("tired and warm")).toEqual(renderHints("warm and tired"));
    expect(renderHints("tired and warm")).toEqual({
      ...neutral,
      exaggeration: 0.45,
      rateScale: 0.95,
      trailingBeatMs: 150,
    });
  });

  it("reports direction it cannot map", () => {
    expect(interpretTtsDirection("like a pirate").unsupportedReason).toBe("no_recognized_cues");
    expect(renderHints("like a pirate")).toEqual({
      ...neutral,
      unsupportedReason: "no_recognized_cues",
    });
    expect("unsupportedReason" in interpretTtsDirection("warm")).toBe(false);
  });

  it("never turns emotion words or labels into tags or fields", () => {
    const directions = [
      "warm",
      "angry and sad",
      "[angry] [happy]",
      '<tone style="warm">',
      "excited, laughing, then a sigh, clears his throat, coughing, gasp",
    ];
    for (const direction of directions) {
      const hints = interpretTtsDirection(direction);
      expect(Object.keys(hints).toSorted()).toEqual(
        [
          "exaggeration",
          "leadingBeatMs",
          "normalizedDirection",
          "originalDirection",
          "rateScale",
          "tags",
          "trailingBeatMs",
          ...("unsupportedReason" in hints ? ["unsupportedReason"] : []),
        ].toSorted(),
      );
      for (const tag of hints.tags) {
        expect(SUPPORTED_PARALINGUISTIC_TAGS).toContain(tag);
      }
      expect(hints.tags.length).toBeLessThanOrEqual(2);
    }
    expect(interpretTtsDirection("warm").tags).toEqual([]);
    expect(interpretTtsDirection("[angry] [happy]").tags).toEqual([]);
  });
});

describe("clamps", () => {
  it("bounds rate, exaggeration, and beats", () => {
    expect(clampRateScale(2)).toBe(1.2);
    expect(clampRateScale(0.1)).toBe(0.85);
    expect(clampRateScale(Number.NaN)).toBe(1);
    expect(clampExaggeration(-1)).toBe(0);
    expect(clampExaggeration(5)).toBe(1);
    expect(clampExaggeration(Number.POSITIVE_INFINITY)).toBe(0.5);
    expect(clampBeatMs(5_000)).toBe(900);
    expect(clampBeatMs(-10)).toBe(0);
    expect(clampBeatMs(12.6)).toBe(13);
  });
});

describe("normalizeDirection", () => {
  it("lowercases, straightens apostrophes, and collapses whitespace", () => {
    expect(normalizeDirection(undefined)).toBe("");
    expect(normalizeDirection("  Don’t\tRUSH  ")).toBe("don't rush");
  });
});
