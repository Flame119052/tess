import { ProviderDriverKind } from "@t3tools/contracts";
import { defineProviderClient } from "@t3tools/provider-core/client";
import { MistralSettings } from "./settings.ts";

const fill = (color: string) => ({ light: color, dark: color });

export const mistralClient = defineProviderClient({
  driverKind: ProviderDriverKind.make("mistral"),
  label: "Mistral",
  modelFamilies: ["Mistral ", "Devstral ", "Codestral "],
  acpRegistryAgentIds: ["mistral-vibe"],
  settingsSchema: MistralSettings,
  environmentFields: [
    {
      name: "MISTRAL_API_KEY",
      label: "Mistral API key",
      description: "Optional. Use a Mistral API key instead of Vibe's own sign-in.",
      sensitive: true,
    },
  ],
  icon: {
    viewBox: "0 0 5 5",
    fill: fill("#FF7000"),
    paths: [
      { d: "M0 0h1v1H0z M4 0h1v1H4z", fill: fill("#FFD800") },
      { d: "M0 1h2v1H0z M3 1h2v1H3z", fill: fill("#FFAF00") },
      { d: "M0 2h5v1H0z" },
      { d: "M0 3h1v1H0z M2 3h1v1H2z M4 3h1v1H4z", fill: fill("#FF4900") },
      { d: "M0 4h1v1H0z M4 4h1v1H4z", fill: fill("#E62A00") },
    ],
  },
});
