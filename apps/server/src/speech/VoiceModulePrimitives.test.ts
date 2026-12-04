import { expect, it } from "vite-plus/test";
import { parseExpressiveSpeech, stripExpressiveDirectives } from "@t3tools/shared/expressiveSpeech";

import {
  analyzePreVadProsody,
  calibrateOwnerProsodyBaseline,
  formatHeardAffectTag,
} from "./ProsodyAnalyzer.ts";
import { cosineSimilarity, scoreSpeakerEmbedding } from "./SpeakerIdentityPolicy.ts";

it("parses expressive speech directives without leaking them into display text", () => {
  const parsed = parseExpressiveSpeech(
    'Hi <tone style="dry_wit">that is <em>definitely</em> production</tone><pause ms="250"/> — done.',
  );
  expect(parsed.displayText).toBe("Hi that is definitely production — done.");
  expect(stripExpressiveDirectives(parsed.displayText)).toBe(parsed.displayText);
  expect(parsed.dominantTone).toBe("dry_wit");
  expect(parsed.segments.map((segment) => [segment.text, segment.pauseBeforeMs])).toEqual([
    ["Hi", 0],
    ["that is definitely production", 0],
    ["— done.", 250],
  ]);
  expect(parsed.segments[1]?.speedMultiplier).toBe(0.92);
  expect(parsed.segments[1]?.emphasisWords).toEqual(["definitely"]);
});

it("treats speaker scoring as evidence only, never as a confirmation decision", () => {
  expect(cosineSimilarity([1, 0], [1, 0])).toBeCloseTo(1);
  expect(cosineSimilarity([1, 0], [0, 1])).toBeCloseTo(0);
});

it("returns a deterministic low-confidence result for too-short prosody input", () => {
  const result = analyzePreVadProsody(new Float32Array(100));
  expect(result.tone).toBe("neutral");
  expect(result.confidence).toBe(0);
  expect(result.cues).toEqual(["too_short"]);
  expect(formatHeardAffectTag(result)).toContain("tone pattern neutral");
  expect(formatHeardAffectTag(result)).toContain("uncertain");
});

it("calibrates an owner prosody baseline from deterministic voiced clips", () => {
  const clip = new Float32Array(8_000);
  for (let index = 0; index < clip.length; index++) {
    clip[index] = Math.sin((index / 16_000) * 2 * Math.PI * 140) * 0.2;
  }
  const baseline = calibrateOwnerProsodyBaseline([clip]);
  expect(baseline.pitchMedianHzMean).toBeGreaterThan(75);
  expect(baseline.rmsDbMean).toBeGreaterThan(-40);
});

it("scores an embedding against the enrolled owner centroid", () => {
  const result = scoreSpeakerEmbedding(
    [1, 0],
    {
      model: "test",
      threshold: 0.8,
      centroid: [1, 0],
      enrolled_clips: 1,
    },
    "host_mic",
  );
  expect(result).toMatchObject({ isOwner: true, score: 1, source: "host_mic" });
});
