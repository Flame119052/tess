import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { useGT } from "gt-react";
import { GlobeIcon, OctagonXIcon, HandIcon } from "lucide-react";
import { useState } from "react";

import { browserExtensionEnvironment } from "~/state/browserExtension";
import { primaryEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { useEnvironmentQuery } from "~/state/query";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { cn } from "~/lib/utils";

export function BrowserExtensionIndicator() {
  const gt = useGT();
  const environmentId = useAtomValue(primaryEnvironmentIdAtom);
  const [acting, setActing] = useState(false);
  const statusAtom =
    environmentId === null
      ? null
      : browserExtensionEnvironment.status({ environmentId, input: {} });
  const status = useEnvironmentQuery(statusAtom);
  const session = status.data?.sessions.find(
    (item) =>
      item.state === "active" ||
      item.state === "handoff" ||
      item.state === "stopping" ||
      item.state === "failed",
  );

  if (environmentId === null || session === undefined) return null;

  const stop = () => {
    setActing(true);
    void runAtomCommand(appAtomRegistry, browserExtensionEnvironment.stop, {
      environmentId,
      input: { sessionId: session.sessionId, reason: "user stop" },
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
        "pointer-events-auto fixed left-[calc(var(--workspace-controls-left)+16.5rem)] top-[var(--workspace-controls-top)] z-50 flex h-[var(--workspace-topbar-height)] items-center gap-1.5 rounded-full border px-2.5 text-xs font-medium shadow-sm backdrop-blur",
        session.state === "handoff"
          ? "border-warning/30 bg-warning/10 text-warning"
          : "border-primary/30 bg-primary/10 text-primary",
      )}
      aria-label={gt("Stop Tess browser control")}
    >
      {session.state === "handoff" ? (
        <HandIcon className="size-3.5" />
      ) : (
        <GlobeIcon className="size-3.5" />
      )}
      <span>
        {session.state === "handoff"
          ? gt("Your browser", { $context: "paired browser status label" })
          : gt("Browser", { $context: "paired browser status label" })}
      </span>
      <OctagonXIcon className="size-3.5" />
    </button>
  );
}
