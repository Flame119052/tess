import { createFileRoute } from "@tanstack/react-router";
import { lazy, Suspense } from "react";

const FloatingOrbOverlay = lazy(() =>
  import("../components/tess/PresenceOverlay").then((module) => ({
    default: module.FloatingOrbOverlay,
  })),
);

function FloatingOrbOverlayRoute() {
  return (
    <Suspense fallback={null}>
      <FloatingOrbOverlay />
    </Suspense>
  );
}

export const Route = createFileRoute("/overlay/orb")({
  component: FloatingOrbOverlayRoute,
});
