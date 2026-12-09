import { createFileRoute } from "@tanstack/react-router";
import { ComputerUseSettingsPage } from "../components/settings/ComputerUseSettingsPage";

export const Route = createFileRoute("/_chat/settings/computer-use")({
  component: ComputerUseSettingsPage,
});
