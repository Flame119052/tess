import { useRouterState } from "@tanstack/react-router";
import { studio } from "./experiment";
import { tessTarget } from "./settingsMap";

export function useRenderedTessTarget() {
  return useRouterState({
    select: (state) => {
      if (!studio) return undefined;
      // A lazy destination can publish its URL while the current section still owns focus.
      const path = state.matches.at(-1)?.pathname;
      if (path !== "/settings/tess") return undefined;
      const location = state.location.pathname === path ? state.location : state.resolvedLocation;
      return location ? tessTarget(location.hash) : undefined;
    },
  });
}
