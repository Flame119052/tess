import { DEFAULT_TTS_MODEL_ID } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { getTtsModel, TTS_MODELS } from "./ttsModel.ts";

it("reserves the measured Kokoro peak, not its steady state", () => {
  // Peak measured at 377 MiB with the CPU arena on (510 MiB before it). VoiceMemoryCoordinator
  // reserves this against the budget, so an under-estimate lets a second voice model load.
  const kokoro = getTtsModel(DEFAULT_TTS_MODEL_ID);
  expect(kokoro?.estimatedRssMb).toBe(377);
});

it("reserves a budget for every model in the catalog", () => {
  for (const model of TTS_MODELS) expect(model.estimatedRssMb).toBeGreaterThanOrEqual(0);
});
