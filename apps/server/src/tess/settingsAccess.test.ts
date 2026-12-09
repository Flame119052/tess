import { describe, expect, it } from "@effect/vitest";
import { ClientServerSettingsPatch, DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as ServerSettings from "../serverSettings.ts";
import { overlayTessSettings, partitionTessSettingsPatch } from "./settingsAccess.ts";

const decodeClientPatch = Schema.decodeUnknownSync(ClientServerSettingsPatch);

// The exact write the onboarding voice step sends: expressive cloud voice or private local voice,
// plus the speaking toggle. The credential, when one is entered, rides in the same patch.
const onboardingVoicePatch = {
  ttsOutputTier: "cloud-expressive",
  tessAutoSpeakResponses: true,
  ttsRate: 1.05,
  cloudSpeechCredentials: { eleven: "test-credential" },
} as const;

describe("onboarding voice choice settings routing", () => {
  it("accepts the voice choice keys in the client-facing settings patch", () => {
    const patch = decodeClientPatch(onboardingVoicePatch);
    expect(patch.ttsOutputTier).toBe("cloud-expressive");
    expect(patch.tessAutoSpeakResponses).toBe(true);
    expect(patch.cloudSpeechCredentials).toEqual({ eleven: "test-credential" });
    for (const tier of ["local-low", "local-high", "cloud-expressive"] as const) {
      expect(decodeClientPatch({ ttsOutputTier: tier }).ttsOutputTier).toBe(tier);
    }
  });

  it("routes the voice choice to Tess's owned settings and keeps the credential machine-local", () => {
    const { tessPatch, localPatch, hasTessPatch } = partitionTessSettingsPatch(
      decodeClientPatch(onboardingVoicePatch),
    );
    expect(hasTessPatch).toBe(true);
    expect(tessPatch).toEqual({
      ttsOutputTier: "cloud-expressive",
      tessAutoSpeakResponses: true,
      ttsRate: 1.05,
    });
    expect(localPatch).toEqual({ cloudSpeechCredentials: { eleven: "test-credential" } });
  });

  it.effect("persists the choice in the server settings store and reads it back", () =>
    Effect.gen(function* () {
      const context = yield* Layer.build(ServerSettings.layerTest());
      const service = Context.get(context, ServerSettings.ServerSettingsService);
      const before = yield* service.getSettings;
      expect(before.ttsOutputTier).toBe("local-low");

      const { tessPatch } = partitionTessSettingsPatch(decodeClientPatch(onboardingVoicePatch));
      yield* service.updateSettings(tessPatch);

      const after = yield* service.getSettings;
      expect(after.ttsOutputTier).toBe("cloud-expressive");
      expect(after.tessAutoSpeakResponses).toBe(true);
      expect(after.ttsRate).toBe(1.05);
    }),
  );

  it("reads Tess-owned keys back from her active host while machine-local keys stay local", () => {
    const local = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      ttsOutputTier: "local-low",
      enablePreviewTunnel: false,
    });
    const active = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      ttsOutputTier: "cloud-expressive",
      tessAutoSpeakResponses: true,
      enablePreviewTunnel: true,
    });
    const presented = overlayTessSettings(local, active);
    expect(presented.ttsOutputTier).toBe("cloud-expressive");
    expect(presented.tessAutoSpeakResponses).toBe(true);
    expect(presented.enablePreviewTunnel).toBe(false);
  });
});
