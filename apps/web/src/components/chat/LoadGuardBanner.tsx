import { useAtomValue } from "@effect/atom-react";
import {
  loadGuardHeldRun,
  type EnvironmentId,
  type LoadGuardReason,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import { msg } from "gt-react";
import { HourglassIcon } from "lucide-react";

import { m, type MessageResolver } from "../../i18n/messages";
import { environmentLoadGuardAtom } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

function loadGuardReasonLabel(reason: LoadGuardReason, resolve: MessageResolver = m) {
  switch (reason) {
    case "memory":
      return resolve(msg("Memory is running low. It starts when the load drops."));
    case "swap":
      return resolve(
        msg("This machine is swapping memory to disk. It starts when the load drops."),
      );
    case "cpu":
      return resolve(msg("The processor is busy. It starts when the load drops."));
    case "io":
      return resolve(msg("The disk is busy. It starts when the load drops."));
    case "eventLoop":
      return resolve(msg("T3 Code is slow to respond. It starts when the load drops."));
    case "disk":
      return resolve(msg("Disk space is running low. It starts when space frees up."));
  }
}

/** Shown while the machine is too busy to start this thread's work; the work starts by itself when it calms down. */
export function useLoadGuardBannerItem(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  resolve: MessageResolver = m,
): ComposerBannerStackItem | null {
  const held = useAtomValue(environmentLoadGuardAtom, (states) =>
    loadGuardHeldRun(states.get(environmentId), threadId),
  );
  const startNow = useAtomCommand(serverEnvironment.loadGuardStartNow);
  const allowed = useAtomValue(serverEnvironment.loadGuardStartNow.permissionAtom(environmentId));
  if (held === undefined) return null;
  return {
    id: `load-guard:${held.runId}`,
    variant: "warning",
    group: "environment",
    icon: <HourglassIcon aria-hidden="true" />,
    title: resolve(msg("Queued: this machine is busy")),
    description: loadGuardReasonLabel(held.reason, resolve),
    actions: allowed ? (
      <StartNowButton
        runId={held.runId}
        onStart={(runId) => startNow({ environmentId, input: { runId } })}
        resolve={resolve}
      />
    ) : undefined,
  };
}

function StartNowButton(props: {
  readonly runId: RunId;
  readonly onStart: (runId: RunId) => unknown;
  readonly resolve: MessageResolver;
}) {
  return (
    <Button size="xs" variant="ghost" onClick={() => void props.onStart(props.runId)}>
      {props.resolve(msg("Start now anyway"))}
    </Button>
  );
}
