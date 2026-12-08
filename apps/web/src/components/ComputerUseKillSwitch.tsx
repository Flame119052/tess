import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { useGT } from "gt-react";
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
            gt`{count, plural, one {${{ count: result.value.errors.length }} target did not stop} other {${{ count: result.value.errors.length }} targets did not stop}}`,
          );
        } else if (result._tag === "Failure") {
          setStopWarning(gt`Stop failed`);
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
        "pointer-events-auto fixed left-[calc(var(--workspace-controls-left)+23.5rem)] top-[var(--workspace-controls-top)] z-50 flex h-[var(--workspace-topbar-height)] items-center gap-2 rounded-full border border-white/10 bg-black/58 px-3 text-xs font-medium text-white/86 shadow-lg backdrop-blur-md transition-colors hover:bg-black/72",
      )}
      aria-label={gt`Stop all Tess computer control`}
    >
      <span
        aria-hidden="true"
        className="size-2 rounded-full bg-error"
        style={{ boxShadow: "0 0 10px rgba(248,113,113,.75)" }}
      />
      <span>{stopWarning ?? gt`Tess is working in the background`}</span>
      <span className="text-white/38">·</span>
      <span className="font-semibold text-white">{gt`Stop`}</span>
      <span className="rounded-full border border-white/10 px-1.5 py-0.5 text-3xs text-white/55">
        {targets.length}
      </span>
    </button>
  );
}
