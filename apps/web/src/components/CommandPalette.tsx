import { lazy, Suspense, useRef, type ReactNode } from "react";

import {
  dispatchCommandPalette,
  useCommandPaletteMount,
  useCommandPaletteStore,
} from "../commandPaletteStore";
import type {
  CommandPaletteOpenIntent,
  CommandPaletteReturnContext,
  SearchOverlayMode,
} from "./CommandPalette.logic";
import { ThreadContextDragGhost } from "./chat/ThreadContextDragGhost";
import { CommandDialog } from "./ui/command";
import { ComposerHandleContext } from "../composerHandleContext";
import type { ChatComposerHandle } from "./chat/ChatComposer";

const LazyCommandPaletteDialog = lazy(() =>
  import("./CommandPaletteDialog").then((module) => ({ default: module.CommandPaletteDialog })),
);

export function CommandPalette({ children }: { children: ReactNode }) {
  useCommandPaletteMount();
  const state = useCommandPaletteStore();
  const setOpen = (open: boolean) => dispatchCommandPalette({ _tag: "SetOpen", open });
  const openChildSearch = (mode: "files" | "content", context: CommandPaletteReturnContext) =>
    dispatchCommandPalette({ _tag: "OpenChildSearch", mode, context });
  const composerHandleRef = useRef<ChatComposerHandle | null>(null);
  const dialogProps: {
    readonly mode: SearchOverlayMode;
    readonly session: number;
    readonly openIntent: CommandPaletteOpenIntent | null;
    readonly setOpen: (open: boolean) => void;
    readonly openChildSearch: (
      mode: "files" | "content",
      context: CommandPaletteReturnContext,
    ) => void;
    readonly initialContext: CommandPaletteReturnContext | undefined;
  } = {
    mode: state.mode,
    session: state.session,
    openIntent: state.openIntent,
    setOpen,
    openChildSearch,
    initialContext: state.restoredSearch,
  };

  return (
    <ComposerHandleContext value={composerHandleRef}>
      <ThreadContextDragGhost />
      <CommandDialog
        open={state.open}
        onOpenChange={(open, eventDetails) => {
          // Held Escape emits repeat keydowns; only a fresh press should step back or close.
          if (!open && eventDetails.reason === "escape-key" && eventDetails.event.repeat) {
            eventDetails.cancel();
            return;
          }
          if (!open && eventDetails.reason === "escape-key" && state.mode !== "command") {
            eventDetails.cancel();
            dispatchCommandPalette({ _tag: "BackToCommand" });
            return;
          }
          setOpen(open);
        }}
      >
        <div className="contents" inert={state.open}>
          {children}
        </div>
        {state.open ? (
          <Suspense fallback={null}>
            <LazyCommandPaletteDialog {...dialogProps} />
          </Suspense>
        ) : null}
      </CommandDialog>
    </ComposerHandleContext>
  );
}
