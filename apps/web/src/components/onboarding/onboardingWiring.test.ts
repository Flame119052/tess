import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";
import { ClientSettingsPatch, ServerSettingsPatch } from "@t3tools/contracts";

import { voiceChoice } from "./onboardingChoices";
import {
  LEGACY_NUMERIC_SETUP_STEPS,
  SETUP_STEPS,
  resumedSetupStepIndex,
  visibleSetupSteps,
} from "./setupSteps";

const decodeClientPatch = Schema.decodeSync(ClientSettingsPatch);
const decodeUnknownServerPatch = Schema.decodeUnknownSync(ServerSettingsPatch);
const decodeServerPatch = Schema.decodeSync(ServerSettingsPatch);

// Guards the onboarding choices-wiring contract (.t3/artifacts/part5/choices-wiring.md):
// every patch the setup steps write must be a valid settings patch, so no choice silently
// drops into a parallel store.
describe("onboarding settings wiring", () => {
  it("accepts the user-name patch the You step writes", () => {
    const decoded = decodeServerPatch({ tessUserName: "Krish" });
    expect(decoded.tessUserName).toBe("Krish");
  });

  it("rejects a user name over 120 characters", () => {
    expect(() => decodeUnknownServerPatch({ tessUserName: "x".repeat(121) } as unknown)).toThrow();
  });

  it("accepts the interface-mode patch the You step writes", () => {
    for (const interfaceMode of ["simple", "dev"] as const) {
      const decoded = decodeClientPatch({ interfaceMode });
      expect(decoded.interfaceMode).toBe(interfaceMode);
    }
  });

  it("accepts the wake-word and speak-replies patches the Voice step writes", () => {
    const decoded = decodeServerPatch({
      tessWakeWordEnabled: true,
      tessAutoSpeakResponses: false,
    });
    expect(decoded.tessWakeWordEnabled).toBe(true);
    expect(decoded.tessAutoSpeakResponses).toBe(false);
  });

  it("accepts the private and cloud voice tier choices", () => {
    for (const tier of ["local-low", "cloud-expressive"] as const) {
      const decoded = decodeUnknownServerPatch(voiceChoice(tier));
      expect(decoded.ttsOutputTier).toBe(tier);
      expect(decoded.tessAutoSpeakResponses).toBe(true);
    }
  });

  it("asks for the voice before downloading the private voice", () => {
    for (const tier of ["local-low", "local-high"] as const) {
      const ids = visibleSetupSteps(tier).map((step) => step.id);
      expect(ids).toEqual([
        "you",
        "voice",
        "voice-download",
        "providers",
        "tailscale",
        "computers",
        "permissions",
        "privacy",
        "finish",
      ]);
      expect(ids.indexOf("voice")).toBeLessThan(ids.indexOf("voice-download"));
    }
  });

  it("skips the voice download for the cloud voice", () => {
    const ids = visibleSetupSteps("cloud-expressive").map((step) => step.id);
    expect(ids).not.toContain("voice-download");
    expect(ids).toEqual([
      "you",
      "voice",
      "providers",
      "tailscale",
      "computers",
      "permissions",
      "privacy",
      "finish",
    ]);
  });

  it("keeps every legacy numeric step in the full step list", () => {
    const ids = SETUP_STEPS.map((step) => step.id);
    for (const legacyId of LEGACY_NUMERIC_SETUP_STEPS) {
      expect(ids).toContain(legacyId);
    }
  });

  it("resumes saved progress at the matching visible step", () => {
    // Legacy numeric progress: 1 is the voice step in both save orders.
    expect(resumedSetupStepIndex("0", "local-low")).toBe(0);
    expect(resumedSetupStepIndex("1", "local-low")).toBe(1);
    expect(resumedSetupStepIndex("1", "cloud-expressive")).toBe(1);
    // Legacy numeric progress: 7 is the final step in both orders.
    expect(resumedSetupStepIndex("7", "local-low")).toBe(8);
    expect(resumedSetupStepIndex("7", "cloud-expressive")).toBe(7);
    // A saved download step resumes at its download for the private voice...
    expect(resumedSetupStepIndex("voice-download", "local-low")).toBe(2);
    // ...and at the voice choice for the cloud voice, which has no download.
    expect(resumedSetupStepIndex("voice-download", "cloud-expressive")).toBe(1);
    expect(resumedSetupStepIndex(null, "local-low")).toBe(0);
    expect(resumedSetupStepIndex("bogus", "local-low")).toBe(0);
  });
});
