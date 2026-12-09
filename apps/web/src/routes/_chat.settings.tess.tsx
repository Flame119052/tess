import { createFileRoute } from "@tanstack/react-router";
import { lazy, Suspense } from "react";

const TessSettingsPage = lazy(() =>
  import("../components/settings/TessSettingsPage").then((module) => ({
    default: module.TessSettingsPage,
  })),
);

export const Route = createFileRoute("/_chat/settings/tess")({
  component: function TessSettingsRoute() {
    return (
      <Suspense fallback={null}>
        <TessSettingsPage />
      </Suspense>
    );
  },
});
