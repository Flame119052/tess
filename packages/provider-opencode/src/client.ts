import { OPENDESIGN_DRIVER_KIND, ProviderDriverKind } from "@t3tools/contracts";
import { defineProviderClient } from "@t3tools/provider-core/client";

import { OpenCodeSettings, OpenDesignSettings } from "./settings.ts";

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
