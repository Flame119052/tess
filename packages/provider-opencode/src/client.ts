import { NEXUS_DRIVER_KIND, OPENDESIGN_DRIVER_KIND, ProviderDriverKind } from "@t3tools/contracts";
import { defineProviderClient } from "@t3tools/provider-core/client";

import { NexusSettings, OpenCodeSettings, OpenDesignSettings } from "./settings.ts";

export const openCodeClient = defineProviderClient({
  driverKind: ProviderDriverKind.make("opencode"),
  label: "OpenCode",
  acpRegistryAgentIds: ["opencode", "opencode-v2"],
  settingsSchema: OpenCodeSettings,
  icon: {
    viewBox: "0 0 32 40",
    fill: { light: "#211E1E", dark: "#F1ECEC" },
    paths: [
      { d: "M24 32H8V16H24V32Z", fill: { light: "#CFCECD", dark: "#4B4646" } },
      { d: "M24 8H8V32H24V8ZM32 40H0V0H32V40Z" },
    ],
  },
});

// Fireworks spark mark: four tapered rays from one center.
export const nexusClient = defineProviderClient({
  driverKind: NEXUS_DRIVER_KIND,
  label: "Nexus",
  settingsSchema: NexusSettings,
  hasDefaultInstance: false,
  icon: {
    viewBox: "0 0 24 24",
    fill: { light: "#B34A00", dark: "#FF8A3D" },
    paths: [
      {
        d: "M12 1l1.8 6.2L20 5l-4.2 5.2L21 13l-6.2.8L13 20h-2l-1.8-6.2L3 15l4.2-3.8L5 6l5.2 3.2Z",
      },
      { d: "M12 8.5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7Z", fillRule: "evenodd" },
    ],
  },
});

export const openDesignClient = defineProviderClient({
  driverKind: OPENDESIGN_DRIVER_KIND,
  label: "OpenDesign",
  settingsSchema: OpenDesignSettings,
  hasDefaultInstance: false,
  icon: {
    viewBox: "0 0 24 24",
    fill: { light: "#5B3BC4", dark: "#C2ADFF" },
    paths: [
      { d: "M12 2 22 12 12 22 2 12 12 2Zm0 5-5 5 5 5 5-5-5-5Z", fillRule: "evenodd" },
      { d: "M12 10 14 12 12 14 10 12 12 10Z" },
    ],
  },
});
