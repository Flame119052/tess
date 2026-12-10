export type SetupStepId =
  | "you"
  | "privacy"
  | "voice-download"
  | "voice"
  | "providers"
  | "tailscale"
  | "computers"
  | "permissions"
  | "finish";

export interface SetupStep {
  readonly id: SetupStepId;
}

/** Every setup step, in order. The voice choice comes before its download. */
export const SETUP_STEPS: ReadonlyArray<SetupStep> = [
  { id: "you" },
  { id: "voice" },
  { id: "voice-download" },
  { id: "providers" },
  { id: "tailscale" },
  { id: "computers" },
  { id: "permissions" },
  { id: "privacy" },
  { id: "finish" },
];

/** Step ids saved by older numeric progress, in their saved order. */
export const LEGACY_NUMERIC_SETUP_STEPS: ReadonlyArray<SetupStepId> = [
  "you",
  "voice",
  "providers",
  "tailscale",
  "computers",
  "permissions",
  "privacy",
  "finish",
];

/** The private on-this-computer voice tiers; only they need a download. */
export function isPrivateVoiceTier(tier: string | undefined): boolean {
  return tier === "local-low" || tier === "local-high";
}

/** The steps to show for a voice choice: the download only for the private voice. */
export function visibleSetupSteps(tier: string | undefined): ReadonlyArray<SetupStep> {
  return isPrivateVoiceTier(tier)
    ? SETUP_STEPS
    : SETUP_STEPS.filter((step) => step.id !== "voice-download");
}

export function setupStepIndex(
  steps: ReadonlyArray<SetupStep>,
  id: string,
): number {
  return steps.findIndex((step) => step.id === id);
}

/**
 * Where saved progress resumes for a voice choice. A saved download step resumes at the
 * voice choice when the cloud voice is picked, since that step no longer appears.
 */
export function resumedSetupStepIndex(saved: string | null, tier: string | undefined): number {
  const steps = visibleSetupSteps(tier);
  if (saved === null) return 0;
  const byId = setupStepIndex(steps, saved);
  if (byId >= 0) return byId;
  const legacyIndex = Number(saved);
  const legacyId = Number.isInteger(legacyIndex)
    ? LEGACY_NUMERIC_SETUP_STEPS[legacyIndex]
    : undefined;
  if (legacyId !== undefined) {
    const resolved = setupStepIndex(steps, legacyId);
    if (resolved >= 0) return resolved;
  }
  if (saved === "voice-download") return Math.max(0, setupStepIndex(steps, "voice"));
  return 0;
}
