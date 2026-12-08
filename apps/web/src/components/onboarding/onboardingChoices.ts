import {
  ComputerUseMode,
  type ServerSettingsPatch,
  type TessMindLocalModelEndpoint,
  type TessMindRoleConfig,
} from "@t3tools/contracts";
import type { ClientSettingsPatch } from "@t3tools/contracts/settings";

export const addressChoice = (name: string): ClientSettingsPatch => ({
  tessUserName: name.trim(),
});

export const interfaceChoice = (mode: "simple" | "dev"): ClientSettingsPatch => ({
  interfaceMode: mode,
});

export const voiceChoice = (
  tier: "local-low" | "cloud-expressive",
  key?: string,
): ServerSettingsPatch => ({
  ttsOutputTier: tier,
  tessAutoSpeakResponses: true,
  ...(tier === "cloud-expressive" && key
    ? { cloudSpeechCredentials: { eleven: key } }
    : {}),
});

export const manualListeningChoice = { tessWakeWordEnabled: false } satisfies ServerSettingsPatch;

export const computerUseChoice = (
  style: "background" | "with-permission" | "off",
): ServerSettingsPatch => ({
  tessComputerUseDisabledModes: ComputerUseMode.literals.filter((mode) => {
    if (style === "off") return true;
    return style === "background" && (mode === "realScreen" || mode === "pairedBrowser");
  }),
});

export function mindChoice(
  roles: readonly TessMindRoleConfig[],
  backend: "subscription" | "local",
  endpoints: readonly TessMindLocalModelEndpoint[],
): readonly TessMindRoleConfig[] | null {
  if (backend === "subscription") {
    return roles.map((role) => ({ ...role, backend }));
  }
  const configured = roles.map((role) => {
    const endpoint = endpoints.find((candidate) =>
      candidate.baseUrl === role.localBaseUrl && candidate.reachable);
    const model = endpoint?.models.includes(role.localModel) ? role.localModel : endpoint?.models[0];
    return model ? { ...role, backend, localModel: model } : null;
  });
  return configured.every((role) => role !== null) ? configured : null;
}
