import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { useGT } from "gt-react";
import { MonitorXIcon, ScreenShareIcon } from "lucide-react";
import { useState } from "react";

import { screenControlEnvironment } from "~/state/screenControl";
import { primaryEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { useEnvironmentQuery } from "~/state/query";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { cn } from "~/lib/utils";

export function ScreenControlIndicator() {
  const gt = useGT();
  const environmentId = useAtomValue(primaryEnvironmentIdAtom);
  const [acting, setActing] = useState(false);
  const statusAtom =
    environmentId === null ? null : screenControlEnvironment.status({ environmentId, input: {} });
  const status = useEnvironmentQuery(statusAtom);
  const session = status.data;

  if (environmentId === null || session == null || session.state !== "active") return null;

  const stop = () => {
    setActing(true);
    void runAtomCommand(appAtomRegistry, screenControlEnvironment.stop, {
      environmentId,
      input: { sessionId: session.sessionId, reason: "user stop", panic: true },
    }).finally(() => {
      setActing(false);
      status.refresh();
    });
  };

  return (
    <button
      type="button"
      onClick={stop}
      disabled={acting}
      className={cn(
        "pointer-events-auto fixed left-[calc(var(--workspace-controls-left)+9.5rem)] top-[var(--workspace-controls-top)] z-50 flex h-[var(--workspace-topbar-height)] items-center gap-1.5 rounded-full border border-destructive/30 bg-destructive/10 px-2.5 text-xs font-medium text-destructive shadow-sm backdrop-blur",
      )}
      aria-label={gt("Stop Tess screen control")}
    >
      <ScreenShareIcon className="size-3.5" />
      <span>{gt("Screen")}</span>
      <MonitorXIcon className="size-3.5" />
    </button>
  );
}
