import { studio } from "../components/desk/experiment";
import { DeskSettings } from "../components/desk/DeskSettings";
import { createFileRoute } from "@tanstack/react-router";

import { TessMindSettingsPanel } from "../components/settings/TessMindSettingsPanel";

export const Route = createFileRoute("/_chat/settings/tess")({
  component: studio ? DeskSettings : TessMindSettingsPanel,
});
