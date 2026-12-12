import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { openThreadWorkspaceDialog, threadWorkspaceDialogAtom } from "../../state/threadWorkspace";
import { retainThreadOverlaysForThread } from "./threadOverlayRetention";

it("closes the move dialog when navigation leaves its thread", () => {
  const thread = {
    environmentId: EnvironmentId.make("environment"),
    threadId: ThreadId.make("thread"),
  };
  openThreadWorkspaceDialog(thread, "project");
  retainThreadOverlaysForThread(scopedThreadKey(thread));
  expect(appAtomRegistry.get(threadWorkspaceDialogAtom)).toEqual({
    id: expect.any(Number),
    thread,
    mode: "project",
  });

  retainThreadOverlaysForThread(scopedThreadKey({ ...thread, threadId: ThreadId.make("next") }));
  expect(appAtomRegistry.get(threadWorkspaceDialogAtom)).toBeNull();
});
