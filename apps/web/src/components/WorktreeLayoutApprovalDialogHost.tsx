import type { WorktreeLayoutCommandKind } from "@t3tools/contracts";
import { msg } from "gt-react";
import { lazy, Suspense, useSyncExternalStore } from "react";

import {
  readWorktreeLayoutApprovalState,
  subscribeWorktreeLayoutApprovalHost,
} from "../worktreeLayoutApproval";

export const WORKTREE_LAYOUT_COMMAND_LABELS: Record<WorktreeLayoutCommandKind, string> = {
  create: msg("Runs when a worktree thread starts, and when its folder is restored"),
  remove: msg("Runs when a thread's worktree is removed"),
};

const LazyWorktreeLayoutApprovalDialog = lazy(() =>
  import("./WorktreeLayoutApprovalDialogContent").then((module) => ({
    default: module.WorktreeLayoutApprovalDialog,
  })),
);

/** Asks before a project's own worktree commands run for the first time, or after they change. */
export function WorktreeLayoutApprovalDialogHost() {
  const { request, open } = useSyncExternalStore(
    subscribeWorktreeLayoutApprovalHost,
    readWorktreeLayoutApprovalState,
    readWorktreeLayoutApprovalState,
  );
  if (request === null) return null;
  return (
    <Suspense fallback={null}>
      <LazyWorktreeLayoutApprovalDialog request={request} open={open} />
    </Suspense>
  );
}
