import { expect, it } from "vite-plus/test";

import { buildTessSystemPrompt } from "./TessConstitution.ts";

it("frames speak-direction as Tess's own performance rather than emotional mirroring", () => {
  const prompt = buildTessSystemPrompt();
  expect(prompt).toContain("your own feeling about what you're saying");
  expect(prompt).not.toContain("match the speaker's mood");
});

it("keeps heard emotion as context and forbids automatic speak-direction mapping", () => {
  const prompt = buildTessSystemPrompt({ emotionCue: "voice sounds unusually tense" });
  expect(prompt).toContain("uncertain context about the speaker only");
  expect(prompt).toContain("Do not mirror the speaker's mood");
  expect(prompt).toContain("do not turn it into a speak-direction");
});
