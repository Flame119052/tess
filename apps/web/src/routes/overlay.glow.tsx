import { createFileRoute } from "@tanstack/react-router";
import { lazy, Suspense } from "react";

const GlowOverlay = lazy(() =>
  import("../components/tess/PresenceOverlay").then((module) => ({ default: module.GlowOverlay })),
);

function GlowOverlayRoute() {
  return (
    <Suspense fallback={null}>
      <GlowOverlay />
    </Suspense>
  );
}

export const Route = createFileRoute("/overlay/glow")({
  component: GlowOverlayRoute,
});
