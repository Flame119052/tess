import type { ServerProcessSignal } from "@t3tools/contracts";
import { T, useGT } from "gt-react";

import { InlineButton } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export function ProcessSignalActions({
  disabled,
  onSignal,
}: {
  disabled: boolean;
  onSignal: (signal: ServerProcessSignal) => void;
}) {
  const gt = useGT();
  return (
    <div className="flex items-center justify-end gap-1.5">
      <SharedTooltipTrigger
        render={
          <InlineButton
            disabled={disabled}
            aria-label={gt`Stop`}
            tone="muted"
            onClick={() => onSignal("SIGINT")}
          >
            <T>Stop</T>
          </InlineButton>
        }
        label={
          <>
            <T>Ask this program to stop</T>
          </>
        }
      />
      <SharedTooltipTrigger
        render={
          <InlineButton
            disabled={disabled}
            aria-label={gt`Force stop`}
            tone="destructive"
            onClick={() => onSignal("SIGKILL")}
          >
            <T>Force stop</T>
          </InlineButton>
        }
        label={
          <>
            <T>Stop this program immediately</T>
          </>
        }
      />
    </div>
  );
}
