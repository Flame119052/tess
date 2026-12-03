import { expect, it } from "vite-plus/test";
import { parseExpressiveSpeech, stripExpressiveDirectives } from "@t3tools/shared/expressiveSpeech";

import {
  analyzePreVadProsody,
  calibrateOwnerProsodyBaseline,
  formatHeardAffectTag,
} from "./ProsodyAnalyzer.ts";
import {
  cosineSimilarity,
  evaluateVoiceAuthority,
  scoreSpeakerEmbedding,
} from "./SpeakerIdentityPolicy.ts";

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

it("never voiceprint-gates waking but requires owner host audio for privileged actions", () => {
  expect(evaluateVoiceAuthority("wake", null)).toEqual({
    allowed: true,
    requiresTapConfirm: false,
    reason: "always_allowed",
  });
  expect(evaluateVoiceAuthority("privileged", null).allowed).toBe(false);
  expect(
    evaluateVoiceAuthority("privileged", {
      isOwner: true,
      score: 0.9,
      threshold: 0.8,
      source: "host_mic",
      checkedAt: "1970-01-01T00:00:00.000Z",
    }),
  ).toMatchObject({ allowed: true, requiresTapConfirm: false });
  expect(
    evaluateVoiceAuthority("privileged", {
      isOwner: true,
      score: 0.9,
      threshold: 0.8,
      source: "remote_client",
      checkedAt: "1970-01-01T00:00:00.000Z",
    }).reason,
  ).toBe("remote_mic_cannot_grant_full_authority");
  expect(
    evaluateVoiceAuthority("destructive", {
      isOwner: true,
      score: 0.9,
      threshold: 0.8,
      source: "host_mic",
      checkedAt: "1970-01-01T00:00:00.000Z",
    }),
  ).toMatchObject({ allowed: false, requiresTapConfirm: true });
  expect(cosineSimilarity([1, 0], [1, 0])).toBeCloseTo(1);
});

it("returns a deterministic low-confidence result for too-short prosody input", () => {
  const result = analyzePreVadProsody(new Float32Array(100));
  expect(result.tone).toBe("neutral");
  expect(result.confidence).toBe(0);
  expect(result.cues).toEqual(["too_short"]);
  expect(formatHeardAffectTag(result)).toContain('tone="neutral"');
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
