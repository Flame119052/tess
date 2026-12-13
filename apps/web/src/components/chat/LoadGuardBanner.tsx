import { useAtomValue } from "@effect/atom-react";
import {
  loadGuardHeldRun,
  type EnvironmentId,
  type LoadGuardMeasure,
  type LoadGuardReason,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import { msg } from "gt-react";

import { formatBytes } from "../../lib/formatBytes";
import { m, type MessageResolver } from "../../i18n/messages";
import { environmentLoadGuardAtom } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { QueuedStatusIcon } from "../QueuedStatusIcon";
import { Button } from "../ui/button";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

function formatMeasure(measure: LoadGuardMeasure): string {
  switch (measure.unit) {
    case "percentFree":
      return `${Math.round(measure.value)}%`;
    case "loadPerCore":
      return String(Number(measure.value.toFixed(2)));
    case "gibibytesFree":
    case "gibibytesPerMinute":
      return formatBytes(measure.value * 1024 ** 3);
  }
}

function loadGuardReasonLabel(
  reason: LoadGuardReason,
  measure: LoadGuardMeasure | undefined,
  resolve: MessageResolver = m,
) {
  const reading = measure === undefined ? undefined : formatMeasure(measure);
  switch (reason) {
    case "memory":
      return reading === undefined
        ? resolve(msg("Memory is running low. It starts when the load drops."))
        : resolve(msg`Memory: ${{ reading }} free. It starts when the load drops.`);
    case "swap":
      return reading === undefined
        ? resolve(msg("This machine is swapping memory to disk. It starts when the load drops."))
        : resolve(
            msg`Swapping memory to disk at ${{ reading }} a minute. It starts when the load drops.`,
          );
    case "cpu":
      return reading === undefined
        ? resolve(msg("The processor is busy. It starts when the load drops."))
        : resolve(msg`Processor load: ${{ reading }} per core. It starts when the load drops.`);
    case "io":
      return resolve(msg("The disk is busy. It starts when the load drops."));
    case "eventLoop":
      return resolve(msg("Tess is slow to respond. It starts when the load drops."));
    case "disk":
      return reading === undefined
        ? resolve(msg("Disk space is running low. It starts when space frees up."))
        : resolve(msg`Disk: ${{ reading }} free. It starts when space frees up.`);
    case "helperLimit":
      return resolve(
        msg("This machine runs as many helpers as you allow. It starts when one finishes."),
      );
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
  const cause = loadGuardReasonLabel(held.reason, held.measure, resolve);
  return {
    id: `load-guard:${held.runId}`,
    variant: "warning",
    group: "environment",
    icon: <QueuedStatusIcon aria-hidden="true" />,
    title: resolve(msg("Queued: this machine is busy")),
    description: cause,
    actions: allowed ? (
      <StartNowButton
        runId={held.runId}
        cause={cause}
        onStart={(runId) => startNow({ environmentId, input: { runId } })}
        resolve={resolve}
      />
    ) : undefined,
  };
}

function StartNowButton(props: {
  readonly runId: RunId;
  readonly cause: string;
  readonly onStart: (runId: RunId) => unknown;
  readonly resolve: MessageResolver;
}) {
  return (
    <Button
      size="xs"
      variant="ghost"
      aria-label={props.resolve(msg`Start now anyway. ${{ cause: props.cause }}`)}
      onClick={() => void props.onStart(props.runId)}
    >
      {props.resolve(msg("Start now anyway"))}
    </Button>
  );
}
