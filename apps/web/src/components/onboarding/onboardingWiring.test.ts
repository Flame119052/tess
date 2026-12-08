import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";
import { ClientSettingsPatch, ServerSettingsPatch } from "@t3tools/contracts";

const decodeUnknownClientPatch = Schema.decodeUnknownSync(ClientSettingsPatch);
const decodeClientPatch = Schema.decodeSync(ClientSettingsPatch);
const decodeServerPatch = Schema.decodeSync(ServerSettingsPatch);

// Guards the onboarding choices-wiring contract (.t3/artifacts/part5/choices-wiring.md):
// every patch the setup steps write must be a valid settings patch, so no choice silently
// drops into a parallel store.
describe("onboarding settings wiring", () => {
  it("accepts the user-name patch the You step writes", () => {
    const decoded = decodeClientPatch({ tessUserName: "Krish" });
    expect(decoded.tessUserName).toBe("Krish");
  });

  it("rejects a user name over 120 characters", () => {
    expect(() =>
      decodeUnknownClientPatch({ tessUserName: "x".repeat(121) } as unknown),
    ).toThrow();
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
});
