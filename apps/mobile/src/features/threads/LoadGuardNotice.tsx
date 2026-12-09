import { useAtomValue } from "@effect/atom-react";
import {
  loadGuardHeldRun,
  type EnvironmentId,
  type LoadGuardReason,
  type ThreadId,
} from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { Button } from "../../components/ui/Button";
import { Notice } from "../../components/ui/Notice";
import { environmentServerConfigsAtom, serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

function useReasonLabel() {
  const gt = useGT();
  return (reason: LoadGuardReason) => {
    switch (reason) {
      case "memory":
        return gt`Memory is running low.`;
      case "swap":
        return gt`The Mac is swapping memory to disk.`;
      case "cpu":
        return gt`The processor is busy.`;
      case "io":
        return gt`The disk is busy.`;
      case "eventLoop":
        return gt`T3 Code is slow to respond.`;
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
  const startNow = useAtomCommand(serverEnvironment.loadGuardStartNow);
  if (held === undefined) return null;
  const queued = gt`Queued: this Mac is busy`;
  return (
    <View className="gap-2 px-4 pb-3">
      <Notice
        message={`${queued}. ${reasonLabel(held.reason)} ${gt`It starts when the load drops.`}`}
        icon="clock"
      />
      <Button
        label={gt`Start now anyway`}
        onPress={() =>
          void startNow({ environmentId: props.environmentId, input: { runId: held.runId } })
        }
      />
    </View>
  );
}
