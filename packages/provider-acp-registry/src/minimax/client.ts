import { ProviderDriverKind } from "@t3tools/contracts";
import { defineProviderClient } from "@t3tools/provider-core/client";

import { MiniMaxCodeSettings } from "./settings.ts";

export const miniMaxCodeClient = defineProviderClient({
  driverKind: ProviderDriverKind.make("minimaxCode"),
  label: "MiniMax Code",
  // https://cdn.agentclientprotocol.com/registry/v1/latest/minimax-code.svg
  icon: {
    viewBox: "0 0 16 16",
    fill: { light: "#171717", dark: "#fafafa" },
    paths: [{ d: "M2 3h3l3 5 3-5h3v10h-2V6.5l-4 6-4-6V13H2V3Z" }],
  },
  settingsSchema: MiniMaxCodeSettings,
  hasDefaultInstance: false,
  acpRegistryAgentIds: ["minimax-code", "minimax_code"],
});
