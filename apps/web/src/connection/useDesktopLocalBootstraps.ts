import { useAtomValue } from "@effect/atom-react";
import type { DesktopEnvironmentBootstrap } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { readDesktopSecondaryBootstraps } from "./desktopLocal";

const DESKTOP_LOCAL_BOOTSTRAP_POLL_MS = 2_000;

/**
 * The bridge exposes no change event, so this re-reads on an interval while
 * anything reads it; failed reads retain the latest successful snapshot, while
 * a successful empty read clears it. The reader returns the same array while
 * nothing changed, so an unchanged poll notifies no one.
 */
const EMPTY_BOOTSTRAPS: ReadonlyArray<DesktopEnvironmentBootstrap> = Object.freeze([]);

export const desktopLocalBootstrapsAtom = Atom.make((get) => {
  if (typeof window === "undefined" || window.desktopBridge === undefined) return EMPTY_BOOTSTRAPS;
  const read = () => get.setSelf(readDesktopSecondaryBootstraps());
  const interval = setInterval(() => {
    if (typeof document !== "undefined" && document.hidden) return;
    read();
  }, DESKTOP_LOCAL_BOOTSTRAP_POLL_MS);
  const onVisibilityChange = () => {
    if (typeof document === "undefined" || !document.hidden) read();
  };
  document.addEventListener("visibilitychange", onVisibilityChange);
  get.addFinalizer(() => {
    clearInterval(interval);
    document.removeEventListener("visibilitychange", onVisibilityChange);
  });
  return readDesktopSecondaryBootstraps();
}).pipe(Atom.withLabel("desktop-local-bootstraps"));

export function useDesktopLocalBootstraps(): ReadonlyArray<DesktopEnvironmentBootstrap> {
  return useAtomValue(desktopLocalBootstrapsAtom);
}
