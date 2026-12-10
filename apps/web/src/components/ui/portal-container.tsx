import { createContext, use, type ReactNode } from "react";

export const PortalContainerContext = createContext<HTMLElement | undefined>(undefined);

/** Popups opened inside a pop-out window must portal into that window's document, not the app's. */
export function PortalContainerProvider(props: {
  readonly container: HTMLElement;
  readonly children: ReactNode;
}) {
  return <PortalContainerContext value={props.container}>{props.children}</PortalContainerContext>;
}

export function usePortalContainer(): HTMLElement | undefined {
  return use(PortalContainerContext);
}
