import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { useGT } from "gt-react";
import { OctagonXIcon } from "lucide-react";
import { useState } from "react";

import { computerUseEnvironment } from "~/state/computerUse";
import { primaryEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { useEnvironmentQuery } from "~/state/query";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { cn } from "~/lib/utils";

export function ComputerUseKillSwitch() {
  const gt = useGT();
  const environmentId = useAtomValue(primaryEnvironmentIdAtom);
  const [acting, setActing] = useState(false);
  const [stopWarning, setStopWarning] = useState<string | null>(null);
  const statusAtom =
    environmentId === null ? null : computerUseEnvironment.status({ environmentId, input: {} });
  const status = useEnvironmentQuery(statusAtom);
  const targets = status.data?.targets ?? [];

  if (environmentId === null || targets.length === 0) return null;

  const stopAll = () => {
    setActing(true);
    setStopWarning(null);
    void runAtomCommand(appAtomRegistry, computerUseEnvironment.stopAll, {
      environmentId,
      input: { reason: "user pressed the computer-use kill switch" },
    })
      .then((result) => {
        if (result._tag === "Success" && result.value.errors.length > 0) {
          setStopWarning(
            gt(
              "{count, plural, one {{count} target did not stop} other {{count} targets did not stop}}",
              {
                count: result.value.errors.length,
              },
            ),
          );
        } else if (result._tag === "Failure") {
          setStopWarning(gt("Stop failed"));
        }
      })
      .finally(() => {
        setActing(false);
        status.refresh();
      });
  };

  return (
    <button
      type="button"
      onClick={stopAll}
      disabled={acting}
      className={cn(
        "pointer-events-auto fixed left-[calc(var(--workspace-controls-left)+23.5rem)] top-[var(--workspace-controls-top)] z-50 flex h-[var(--workspace-topbar-height)] items-center gap-1.5 rounded-full border border-destructive/40 bg-destructive px-2.5 text-xs font-semibold text-destructive-foreground shadow-sm backdrop-blur",
      )}
      aria-label={gt("Stop all Tess computer control")}
    >
      <OctagonXIcon className="size-3.5" />
      <span>{stopWarning ?? gt("Stop computer control")}</span>
      <span className="rounded-full bg-background/20 px-1.5 py-0.5 text-3xs">{targets.length}</span>
    </button>
  );
}
