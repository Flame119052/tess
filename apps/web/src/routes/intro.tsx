import { createFileRoute, redirect, useNavigate } from "@tanstack/react-router";
import { lazy, Suspense } from "react";

const TessPrologue = lazy(() =>
  import("../components/onboarding/TessPrologue").then((module) => ({
    default: module.TessPrologue,
  })),
);

export const Route = createFileRoute("/intro")({
  beforeLoad: ({ context }) => {
    const { authGateState } = context;
    if (authGateState.status !== "authenticated" && authGateState.status !== "hosted-static") {
      throw redirect({ to: "/pair", replace: true });
    }
  },
  component: IntroRouteView,
});

function IntroRouteView() {
  const navigate = useNavigate();
  return (
    <Suspense fallback={null}>
      <TessPrologue onDone={() => void navigate({ to: "/", replace: true })} />
    </Suspense>
  );
}
