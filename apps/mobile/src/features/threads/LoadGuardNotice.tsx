import { useAtomValue } from "@effect/atom-react";
import {
  loadGuardHeldRun,
  type EnvironmentId,
  type LoadGuardReason,
  type ThreadId,
} from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { AppText } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Notice } from "../../components/ui/Notice";
import { environmentServerConfigsAtom, serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

function useReasonLabel() {
  const gt = useGT();
  return (reason: LoadGuardReason) => {
    switch (reason) {
      case "memory":
        return gt`Memory is running low. It starts when the load drops.`;
      case "swap":
        return gt`This machine is swapping memory to disk. It starts when the load drops.`;
      case "cpu":
        return gt`The processor is busy. It starts when the load drops.`;
      case "io":
        return gt`The disk is busy. It starts when the load drops.`;
      case "eventLoop":
        return gt`T3 Code is slow to respond. It starts when the load drops.`;
      case "disk":
        return gt`Disk space is running low. It starts when space frees up.`;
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
  const allowed = useAtomValue(
    serverEnvironment.loadGuardStartNow.permissionAtom(props.environmentId),
  );
  if (held === undefined) return null;
  const queued = gt`Queued: this machine is busy`;
  return (
    <View className="gap-2 px-4 pb-3">
      <Notice message={queued} icon="clock" />
      <AppText textRole="footnote" className="text-foreground-muted">
        {reasonLabel(held.reason)}
      </AppText>
      {allowed ? (
        <Button
          label={gt`Start now anyway`}
          onPress={() =>
            void startNow({ environmentId: props.environmentId, input: { runId: held.runId } })
          }
        />
      ) : null}
    </View>
  );
}
