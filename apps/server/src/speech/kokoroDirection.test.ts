import { describe, expect, it } from "vite-plus/test";

import { buildKokoroDirectionPlan, withKokoroBlendVoicePath } from "./kokoroDirection.ts";

describe("buildKokoroDirectionPlan", () => {
  it("returns no plan for plain text or unrecognized direction", () => {
    expect(
      buildKokoroDirectionPlan({ text: "All set.", direction: undefined, voiceId: "af_heart" }),
    ).toBeUndefined();
    expect(
      buildKokoroDirectionPlan({
        text: "All set.",
        direction: "purple keyboard",
        voiceId: "af_heart",
      }),
    ).toBeUndefined();
    expect(
      buildKokoroDirectionPlan({
        text: "All set.",
        direction: "sigh once",
        voiceId: "af_heart",
      }),
    ).toBeUndefined();
  });

  it("maps tired warmth to slower pacing, bounded pauses, and a small softer blend", () => {
    const plan = buildKokoroDirectionPlan({
      text: "Okay. I'm here, and we can take this slowly.",
      direction: "tired but warm, let it sit",
      voiceId: "af_heart",
    });
    expect(plan).toBeDefined();
    expect(plan?.trailingSilenceMs).toBeLessThanOrEqual(300);
    expect(plan?.segments.length).toBeGreaterThanOrEqual(2);
    expect(plan?.segments[0]?.rateScale).toBeLessThan(1);
    expect(plan?.segments.at(-1)?.trailingSilenceMs).toBe(0);
    expect(plan?.segments[0]?.voiceBlend).toEqual({ voiceId: "af_nova", weight: 0.12 });
  });

  it("keeps restrained directions especially subtle", () => {
    const plan = buildKokoroDirectionPlan({
      text: "All set. I'll leave the branch exactly where it is.",
      direction: "calm, warm, don't overdo it",
      voiceId: "af_heart",
    });
    expect(plan?.segments[0]?.voiceBlend?.weight).toBe(0.07);
  });

  it("maps urgent control to slightly faster speech without exaggeration", () => {
    const plan = buildKokoroDirectionPlan({
      text: "Stop there! That action would delete the branch.",
      direction: "urgent but controlled",
      voiceId: "af_heart",
    });
    expect(plan?.segments[0]?.rateScale).toBeLessThanOrEqual(1.08);
    expect(plan?.segments[0]?.rateScale).toBeGreaterThan(1);
    expect(plan?.segments[0]?.trailingSilenceMs).toBeLessThanOrEqual(220);
  });

  it("flattens exclamation emphasis for dry careful delivery", () => {
    const plan = buildKokoroDirectionPlan({
      text: "Sure! Because clearly the database needed chaos!",
      direction: "dry, quick, deadpan",
      voiceId: "af_heart",
    });
    expect(plan?.segments.every((segment) => !segment.text.endsWith("!"))).toBe(true);
  });

  it("uses a small brighter blend for Tess's own amused reaction", () => {
    const plan = buildKokoroDirectionPlan({
      text: "Well, that worked far better than either of us expected.",
      direction: "amused, that actually worked",
      voiceId: "af_heart",
    });
    expect(plan?.segments[0]?.voiceBlend).toEqual({ voiceId: "af_sky", weight: 0.12 });
  });
});

describe("withKokoroBlendVoicePath", () => {
  const plan = buildKokoroDirectionPlan({
    text: "Okay. I'm here.",
    direction: "warm, let it sit",
    voiceId: "af_heart",
  })!;

  it("adds the resolved style-vector path when available", () => {
    const resolved = withKokoroBlendVoicePath(plan, "/voices/af_nova.bin");
    expect(resolved.segments[0]?.voiceBlend?.voicePath).toBe("/voices/af_nova.bin");
  });

  it("drops the optional blend rather than failing when the vector is unavailable", () => {
    const resolved = withKokoroBlendVoicePath(plan, undefined);
    expect(resolved.segments.every((segment) => segment.voiceBlend === undefined)).toBe(true);
  });
});
