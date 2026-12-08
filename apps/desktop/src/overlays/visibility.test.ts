import { describe, expect, it } from "@effect/vitest";

import { orbSize, overlayUrl, presenceVisibility } from "./visibility.ts";

const booleans = [false, true];
const mainStates = [
  {
    name: "focused",
    mainFocused: true,
    mainVisible: true,
    mainMinimized: false,
    background: false,
  },
  {
    name: "unfocused",
    mainFocused: false,
    mainVisible: true,
    mainMinimized: false,
    background: true,
  },
  {
    name: "hidden",
    mainFocused: false,
    mainVisible: false,
    mainMinimized: false,
    background: true,
  },
  {
    name: "minimized",
    mainFocused: false,
    mainVisible: true,
    mainMinimized: true,
    background: true,
  },
  {
    name: "hidden with stale focus",
    mainFocused: true,
    mainVisible: false,
    mainMinimized: false,
    background: true,
  },
  {
    name: "minimized with stale focus",
    mainFocused: true,
    mainVisible: true,
    mainMinimized: true,
    background: true,
  },
];

describe("presence visibility", () => {
  const cases = [];
  for (const main of mainStates)
    for (const realScreenActive of booleans)
      for (const glowEnabled of booleans)
        for (const orbEnabled of booleans)
          for (const onboardingActive of booleans)
            for (const introActive of booleans) {
              cases.push({
                main,
                realScreenActive,
                glowEnabled,
                orbEnabled,
                onboardingActive,
                introActive,
              });
            }
  it.each(cases)(
    "$main.name active=$realScreenActive glow=$glowEnabled orb=$orbEnabled onboarding=$onboardingActive intro=$introActive",
    ({ main, realScreenActive, glowEnabled, orbEnabled, onboardingActive, introActive }) => {
      const result = presenceVisibility({
        ...main,
        realScreenActive,
        glowEnabled,
        orbEnabled,
        onboardingActive,
        introActive,
      });
      expect(result.glow).toBe(realScreenActive ? glowEnabled : false);
      expect(result.orb).toBe(
        onboardingActive || introActive ? false : orbEnabled ? main.background : false,
      );
    },
  );
});

it.each([
  [0, 56],
  [56, 56],
  [72, 72],
  [112, 112],
  [199.7, 200],
  [400, 200],
  [NaN, 112],
  [Infinity, 112],
])("clamps orb size %s to %s", (input, expected) => {
  expect(orbSize(input)).toBe(expected);
});
it.each(["http://localhost:7483/", "t3://app/"])("loads overlays on the main origin %s", (url) => {
  expect(overlayUrl(url, "orb")).toBe(`${url}overlay/orb`);
  expect(overlayUrl(url, "glow")).toBe(`${url}overlay/glow`);
});

it("passes the display origin to glow overlays for action coordinates", () => {
  expect(overlayUrl("http://localhost:7483/", "glow", { x: 1440, y: -120 })).toBe(
    "http://localhost:7483/overlay/glow?originx=1440&originy=-120",
  );
  expect(overlayUrl("http://localhost:7483/", "orb", { x: 1440, y: -120 })).toBe(
    "http://localhost:7483/overlay/orb",
  );
});
