import { createFileRoute } from "@tanstack/react-router";

import { TessMindSettingsPanel } from "../components/settings/TessMindSettingsPanel";

export const Route = createFileRoute("/_chat/settings/tess")({
  component: TessMindSettingsPanel,
});
