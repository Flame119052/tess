import { ProviderDriverKind } from "@t3tools/contracts";
import { defineProviderClient } from "@t3tools/provider-core/client";

import { MiniMaxCodeSettings } from "./settings.ts";

export const miniMaxCodeClient = defineProviderClient({
  driverKind: ProviderDriverKind.make("minimaxCode"),
  label: "MiniMax Code",
  settingsSchema: MiniMaxCodeSettings,
  hasDefaultInstance: false,
  acpRegistryAgentIds: ["minimax-code", "minimax_code"],
});
