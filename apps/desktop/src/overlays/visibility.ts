export interface PresenceVisibilityInput {
  readonly realScreenActive: boolean;
  readonly glowEnabled: boolean;
  readonly orbEnabled: boolean;
  readonly mainFocused: boolean;
  readonly mainVisible: boolean;
  readonly mainMinimized: boolean;
  readonly onboardingActive: boolean;
  readonly introActive: boolean;
}

export function presenceVisibility(input: PresenceVisibilityInput) {
  return {
    glow: input.realScreenActive && input.glowEnabled,
    orb:
      input.orbEnabled &&
      !input.onboardingActive &&
      !input.introActive &&
      (!input.mainFocused || !input.mainVisible || input.mainMinimized),
  };
}

export function orbSize(size: number) {
  return Math.round(Math.min(200, Math.max(56, Number.isFinite(size) ? size : 112)));
}

export function overlayUrl(
  applicationUrl: string,
  surface: "glow" | "orb",
  bounds?: { readonly x: number; readonly y: number },
) {
  const url = new URL(`/overlay/${surface}`, applicationUrl);
  if (surface === "glow" && bounds) {
    url.searchParams.set("originx", String(bounds.x));
    url.searchParams.set("originy", String(bounds.y));
  }
  return url.href;
}
