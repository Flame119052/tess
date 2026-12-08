import { createFileRoute } from "@tanstack/react-router";
import { AwarenessSettingsPage } from "../components/settings/AwarenessSettingsPage";

export const Route = createFileRoute("/_chat/settings/awareness")({
  component: AwarenessSettingsPage,
});
