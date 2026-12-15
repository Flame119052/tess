import { describe, expect, it } from "vite-plus/test";

import { tessVoiceHudBottomOffset } from "./TessVoiceHud";

const composer = { left: 24, right: 744, top: 600, bottom: 800 };

describe("tessVoiceHudBottomOffset", () => {
  it("lifts the bar above the chat composer at 768x800", () => {
    const offset = tessVoiceHudBottomOffset({
      viewportWidth: 768,
      viewportHeight: 800,
      hudWidth: 344,
      hudHeight: 48,
      composer,
    });

    expect(offset).toBe(212);
    expect(800 - offset).toBeLessThanOrEqual(composer.top - 12);
  });

  it("keeps a taller expanded bar clear of the composer", () => {
    const offset = tessVoiceHudBottomOffset({
      viewportWidth: 768,
      viewportHeight: 800,
      hudWidth: 344,
      hudHeight: 260,
      composer,
    });

    expect(offset).toBe(212);
    expect(800 - offset - 260).toBeGreaterThanOrEqual(16);
  });

  it("leaves the bar in the corner when the composer is out of its way", () => {
    const offset = tessVoiceHudBottomOffset({
      viewportWidth: 768,
      viewportHeight: 800,
      hudWidth: 344,
      hudHeight: 48,
      composer: { left: 24, right: 200, top: 600, bottom: 800 },
    });

    expect(offset).toBe(16);
  });

  it("never pushes the bar above the top edge when space is tight", () => {
    const offset = tessVoiceHudBottomOffset({
      viewportWidth: 768,
      viewportHeight: 800,
      hudWidth: 344,
      hudHeight: 600,
      composer: { left: 24, right: 744, top: 300, bottom: 800 },
    });

    expect(800 - offset - 600).toBeGreaterThanOrEqual(16);
  });

  it("stays at the bottom margin when there is no composer", () => {
    expect(
      tessVoiceHudBottomOffset({
        viewportWidth: 768,
        viewportHeight: 800,
        hudWidth: 344,
        hudHeight: 48,
        composer: null,
      }),
    ).toBe(16);
  });
});
