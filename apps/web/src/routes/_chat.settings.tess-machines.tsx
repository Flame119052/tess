import { createFileRoute } from "@tanstack/react-router";

import { TessMachinesSettings } from "../components/settings/TessMachinesSettings";

export const Route = createFileRoute("/_chat/settings/tess-machines")({
  component: TessMachinesSettings,
});
