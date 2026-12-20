import { useAtomValue } from "@effect/atom-react";
import {
  loadGuardHeldRun,
  type EnvironmentId,
  type LoadGuardMeasure,
  type LoadGuardReason,
  type ThreadId,
} from "@t3tools/contracts";
import { formatBytes } from "@t3tools/shared/formatBytes";
import {
  threadBypassesResourceQueue,
  threadCanSetResourceBypass,
} from "@t3tools/client-runtime/state/models";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { AppText } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Notice } from "../../components/ui/Notice";
import { useThreadShell, useThreadShells } from "../../state/entities";
import { environmentServerConfigsAtom, serverEnvironment } from "../../state/server";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";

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

function useReasonLabel() {
  const gt = useGT();
  return (reason: LoadGuardReason, measure: LoadGuardMeasure | undefined) => {
    const reading = measure === undefined ? undefined : formatMeasure(measure);
    switch (reason) {
      case "memory":
        return reading === undefined
          ? gt`Memory is running low. It starts when the load drops.`
          : gt`Memory: ${{ reading }} free. It starts when the load drops.`;
      case "swap":
        return reading === undefined
          ? gt`This machine is swapping memory to disk. It starts when the load drops.`
          : gt`Swapping memory to disk at ${{ reading }} a minute. It starts when the load drops.`;
      case "cpu":
        return reading === undefined
          ? gt`The processor is busy. It starts when the load drops.`
          : gt`Processor load: ${{ reading }} per core. It starts when the load drops.`;
      case "io":
        return gt`The disk is busy. It starts when the load drops.`;
      case "eventLoop":
        return gt`T3 Code is slow to respond. It starts when the load drops.`;
      case "disk":
        return reading === undefined
          ? gt`Disk space is running low. It starts when space frees up.`
          : gt`Disk: ${{ reading }} free. It starts when space frees up.`;
      case "helperLimit":
        return gt`This machine runs as many helpers as you allow. It starts when one finishes.`;
    }
  };
}

/** Shown while the machine is too busy to start this thread's work; the work starts by itself when it calms down. */
export function LoadGuardNotice(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const reasonLabel = useReasonLabel();
  const held = useAtomValue(environmentServerConfigsAtom, (configs) =>
    loadGuardHeldRun(configs.get(props.environmentId)?.loadGuard, props.threadId),
  );
  const shell = useThreadShell({ environmentId: props.environmentId, threadId: props.threadId });
  const shells = useThreadShells();
  const startNow = useAtomCommand(serverEnvironment.loadGuardStartNow);
  const setResourceBypass = useAtomCommand(threadEnvironment.setResourceBypass);
  const allowed = useAtomValue(
    serverEnvironment.loadGuardStartNow.permissionAtom(props.environmentId),
  );
  const canBypass = allowed;
  const active = shell != null && threadBypassesResourceQueue(shells, shell);
  if (held === undefined) {
    if (!active) return null;
    return (
      <View className="gap-2 px-4 pb-3">
        <AppText textRole="footnote">{gt`Bypassing queue`}</AppText>
        {shell.resourceBypassReason ? (
          <AppText textRole="footnote">{shell.resourceBypassReason}</AppText>
        ) : null}
        {canBypass && shell.bypassResourceQueue && threadCanSetResourceBypass(shell) ? (
          <Button
            label={gt`Turn off queue bypass`}
            onPress={() =>
              void setResourceBypass({
                environmentId: props.environmentId,
                input: { threadId: props.threadId, enabled: false },
              })
            }
          />
        ) : null}
      </View>
    );
  }
  const queued = gt`Queued: this machine is busy`;
  const cause = reasonLabel(held.reason, held.measure);
  const supportsBypass =
    shell != null &&
    typeof shell.bypassResourceQueue === "boolean" &&
    threadCanSetResourceBypass(shell);
  const bypassing = active;
  return (
    <View className="gap-2 px-4 pb-3">
      <Notice message={queued} icon="hourglass" />
      <AppText textRole="footnote" className="text-foreground-muted">
        {cause}
      </AppText>
      {allowed ? (
        <Button
          label={gt`Start now anyway`}
          accessibilityHint={gt`Start now anyway. ${{ cause }}`}
          onPress={() =>
            void startNow({
              environmentId: props.environmentId,
              input: { runId: held.runId, threadId: held.threadId },
            })
          }
        />
      ) : null}
      {canBypass && supportsBypass ? (
        <Button
          label={bypassing ? gt`Turn off queue bypass` : gt`Bypass queue for thread`}
          onPress={() =>
            void setResourceBypass({
              environmentId: props.environmentId,
              input: { threadId: props.threadId, enabled: !bypassing },
            })
          }
        />
      ) : null}
    </View>
  );
}
