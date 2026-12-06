import { MODEL_REGISTRY } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { TessMachineSetupError } from "./TessMachineSetupService.ts";

describe("TessMachineSetupService", () => {
  it("exposes the failure detail on TessMachineSetupError.message", () => {
    const error = new TessMachineSetupError({
      step: "model:tess-wake-word",
      detail: "No artifact is configured.",
    });
    expect(error.message).toBe("No artifact is configured.");
  });

  it("does not require unhosted mic-local wake models for entity machine approval", () => {
    const wake = MODEL_REGISTRY.find((entry) => entry.id === "tess-wake-word");
    expect(wake?.requiredForEntitySetup).toBe(false);
  });
});
