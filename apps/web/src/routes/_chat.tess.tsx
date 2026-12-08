import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/_chat/tess")({
  beforeLoad: () => {
    // Tess Home moved to the index; keep the old path landing there.
    throw redirect({ to: "/", replace: true });
  },
});
