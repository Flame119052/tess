import { randomUUID } from "../lib/utils";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { listedThreadGroups } from "@t3tools/client-runtime/state/thread-groups";
import { filterVisibleThreadListThreads } from "@t3tools/client-runtime/state/thread-list";
import type { ThreadGroup } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { lazy, Suspense } from "react";
import { create } from "zustand";

import { readEnvironmentThreadGroupsEnabled, readThreadShells } from "../state/entities";
import { threadEnvironment } from "../state/threads";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { DialogWindow } from "./DialogWindow";
import { toastManager } from "./ui/toast";

export type ThreadGroupDialogThread = EnvironmentThreadShell;
export type ThreadGroupDialogRequest =
  | { kind: "add"; threads: readonly ThreadGroupDialogThread[] }
  | {
      kind: "rename" | "dissolve";
      threads: readonly ThreadGroupDialogThread[];
      group: ThreadGroup;
    };

const useRequest = create<{ request: (ThreadGroupDialogRequest & { key: string }) | null }>(() => ({
  request: null,
}));
export function openThreadGroupDialog(request: ThreadGroupDialogRequest) {
  useRequest.setState({ request: { ...request, key: randomUUID() } });
}

const LazyThreadGroupDialog = lazy(() =>
  import("./ThreadGroupDialogContent").then((module) => ({
    default: module.ThreadGroupDialog,
  })),
);

function ThreadGroupDialogLoader({
  request,
  close,
}: {
  readonly request: ThreadGroupDialogRequest & { readonly key: string };
  readonly close: () => void;
}) {
  const setGroups = useSetThreadGroups();
  return (
    <Suspense fallback={null}>
      <LazyThreadGroupDialog request={request} close={close} setGroups={setGroups} />
    </Suspense>
  );
}

export function ThreadGroupDialogHost() {
  const request = useRequest((s) => s.request);
  if (!request) return null;
  const close = () => {
    if (useRequest.getState().request === request) useRequest.setState({ request: null });
  };
  return (
    <DialogWindow key={request.key} onWindowClosed={close}>
      <ThreadGroupDialogLoader request={request} close={close} />
    </DialogWindow>
  );
}

export type ThreadGroupChange = {
  readonly thread: ThreadGroupDialogThread;
  readonly group: ThreadGroup | null;
};
export type SetThreadGroups = (changes: readonly ThreadGroupChange[]) => Promise<void>;

/** The changes that take each grouped thread out of its group. */
export function ungrouped(threads: readonly ThreadGroupDialogThread[]): ThreadGroupChange[] {
  return threads.flatMap((thread) => (thread.group ? [{ thread, group: null }] : []));
}

/**
 * The groups a menu offers for `threads`, by name: each unsettled group that does not hold all
 * of them.
 * Null when a thread's machine has Thread groups off, so the menu has no group items.
 */
export function joinableGroups(threads: readonly ThreadGroupDialogThread[]): ThreadGroup[] | null {
  if (!threads.every((thread) => readEnvironmentThreadGroupsEnabled(thread.environmentId)))
    return null;
  return listedThreadGroups(filterVisibleThreadListThreads(readThreadShells())).filter((group) =>
    threads.some((thread) => thread.group?.id !== group.id),
  );
}

/**
 * Moves threads into or out of groups, each on its own environment. A thread that changed group
 * since the caller read it keeps its newer group.
 */
export function useSetThreadGroups() {
  const gt = useGT();
  const m = useMessages();
  const setGroup = useOrchestrationCommand(threadEnvironment.setGroup, { reportFailure: false });
  return async (changes: readonly ThreadGroupChange[]) => {
    const results = await Promise.all(
      changes.map(({ thread, group }) =>
        setGroup({
          environmentId: thread.environmentId,
          input: { threadId: thread.id, group, expectedGroup: thread.group ?? null },
        }),
      ),
    );
    const failed = results.find((result) => result._tag === "Failure");
    if (failed) {
      toastManager.add({
        type: "error",
        title: gt`Some threads could not be updated`,
        description:
          thrownErrorMessage(squashAtomCommandFailure(failed), m) ??
          gt`Check the connection and try again.`,
      });
    }
  };
}
