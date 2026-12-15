import { useAtomValue } from "@effect/atom-react";
import { lazy, Suspense, useEffect } from "react";

import { finishCustomSnooze, useCustomSnoozeRequest } from "./customSnoozeDialogStore";
import { DialogWindow } from "./DialogWindow";
import { guestShareDialog } from "./chat/guestShareDialogState";
import { threadHandoffDialog } from "../state/threadHandoff";
import { threadWorkspaceDialogAtom } from "../state/threadWorkspace";

const LazyCustomSnoozeDialog = lazy(() =>
  import("./CustomSnoozeDialog").then((module) => ({ default: module.CustomSnoozeDialog })),
);

export function CustomSnoozeDialogHost() {
  const request = useCustomSnoozeRequest((state) => state.request);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- resolves any pending snooze request promise with null when the dialog host unmounts
  useEffect(() => () => finishCustomSnooze(null), []);
  if (!request) return null;
  return (
    <DialogWindow onWindowClosed={() => finishCustomSnooze(null)}>
      <Suspense fallback={null}>
        <LazyCustomSnoozeDialog />
      </Suspense>
    </DialogWindow>
  );
}

const LazyThreadHandoffDialogHost = lazy(() =>
  import("./chat/ThreadHandoffDialog").then((module) => ({
    default: module.ThreadHandoffDialogHost,
  })),
);

export function LazyThreadHandoffDialogHostGate() {
  const request = useAtomValue(threadHandoffDialog.atom);
  if (request === null) return null;
  return (
    <Suspense fallback={null}>
      <LazyThreadHandoffDialogHost />
    </Suspense>
  );
}

const LazyThreadWorkspaceDialogHost = lazy(() =>
  import("./chat/ThreadWorkspaceDialog").then((module) => ({
    default: module.ThreadWorkspaceDialogHost,
  })),
);

export function LazyThreadWorkspaceDialogHostGate() {
  const request = useAtomValue(threadWorkspaceDialogAtom);
  if (request === null) return null;
  return (
    <Suspense fallback={null}>
      <LazyThreadWorkspaceDialogHost />
    </Suspense>
  );
}

const LazyGuestShareDialogHost = lazy(() =>
  import("./chat/GuestShareControls").then((module) => ({
    default: module.GuestShareDialogHost,
  })),
);

export function LazyGuestShareDialogHostGate() {
  const request = useAtomValue(guestShareDialog.atom);
  if (request === null) return null;
  return (
    <Suspense fallback={null}>
      <LazyGuestShareDialogHost />
    </Suspense>
  );
}
