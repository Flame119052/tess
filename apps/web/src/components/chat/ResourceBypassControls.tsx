import { AuthOrchestrationOperateScope, type ScopedThreadRef } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { ZapIcon } from "lucide-react";
import { useState } from "react";

import { threadBypassesResourceQueue } from "@t3tools/client-runtime/state/models";

import { useThreadShell, useThreadShells } from "~/state/entities";
import { useEnvironmentScope } from "~/state/session";
import { threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

/** Header indicator and one-click off switch while a thread bypasses the resource queue. */
export function ResourceBypassIndicator({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const shell = useThreadShell(threadRef);
  const shells = useThreadShells();
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const setResourceBypass = useOrchestrationCommand(threadEnvironment.setResourceBypass, {
    label: "turn off resource queue bypass",
  });
  const [updating, setUpdating] = useState(false);

  if (shell == null || !threadBypassesResourceQueue(shells, shell)) return null;
  const own = shell.bypassResourceQueue === true;

  return (
    <SharedTooltipTrigger
      render={
        <div className="flex shrink-0 items-center gap-1 rounded-sm bg-accent px-1.5 py-0.5 text-foreground text-xs" />
      }
      label={
        own
          ? (shell.resourceBypassReason ??
            gt`All turns, helpers, and delegated jobs from this thread bypass the resource queue.`)
          : gt`Inherited from a parent thread: all turns, helpers, and delegated jobs bypass the resource queue.`
      }
    >
      <ZapIcon aria-hidden className="size-3" />
      <span>
        <T>Bypassing queue</T>
        {own ? null : (
          <span className="text-muted-foreground">
            {" "}
            <T>(inherited)</T>
          </span>
        )}
      </span>
      {canOperate && own ? (
        <Button
          size="xs"
          variant="ghost-muted"
          disabled={updating}
          aria-label={gt`Turn off Bypass resource queue for this thread`}
          onClick={async () => {
            setUpdating(true);
            await setResourceBypass({
              environmentId: threadRef.environmentId,
              input: { threadId: threadRef.threadId, enabled: false },
            });
            setUpdating(false);
          }}
        >
          <T>Turn off</T>
        </Button>
      ) : null}
    </SharedTooltipTrigger>
  );
}
