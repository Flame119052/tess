import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { useGT } from "gt-react";
import { MonitorDotIcon, OctagonXIcon, PauseIcon, PlayIcon } from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import { backgroundWorkspaceEnvironment } from "~/state/backgroundWorkspace";
import { primaryEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { useEnvironmentQuery } from "~/state/query";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { cn } from "~/lib/utils";
import {
  activeBackgroundWorkspaceSessions,
  backgroundWorkspaceKillInput,
  backgroundWorkspacePauseAction,
} from "./backgroundWorkspaceUi";
import { Button } from "./ui/button";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "./ui/dialog";

export function BackgroundWorkspaceIndicator() {
  const gt = useGT();
  const environmentId = useAtomValue(primaryEnvironmentIdAtom);
  const [open, setOpen] = useState(false);
  const [acting, setActing] = useState(false);
  const statusAtom = useMemo(
    () =>
      environmentId === null
        ? null
        : backgroundWorkspaceEnvironment.status({ environmentId, input: {} }),
    [environmentId],
  );
  const status = useEnvironmentQuery(statusAtom);
  const sessions = useMemo(
    () => activeBackgroundWorkspaceSessions(status.data?.sessions ?? []),
    [status.data?.sessions],
  );
  const session = sessions[0];
  const snapshotAtom = useMemo(
    () =>
      environmentId === null || session === undefined || !open
        ? null
        : backgroundWorkspaceEnvironment.snapshot({
            environmentId,
            input: { sessionId: session.id, includeImage: true },
          }),
    [environmentId, open, session],
  );
  const peek = useEnvironmentQuery(snapshotAtom);

  useEffect(() => {
    if (environmentId === null) return;
    const timer = window.setInterval(() => status.refresh(), 3_000);
    return () => window.clearInterval(timer);
  }, [environmentId, status.refresh]);

  useEffect(() => {
    if (!open) return;
    const timer = window.setInterval(() => peek.refresh(), 2_000);
    return () => window.clearInterval(timer);
  }, [open, peek.refresh]);

  if (session === undefined) return null;

  const pauseOrResume = () => {
    if (environmentId === null) return;
    setActing(true);
    void runAtomCommand(appAtomRegistry, backgroundWorkspaceEnvironment.act, {
      environmentId,
      input: backgroundWorkspacePauseAction(session),
    }).finally(() => {
      setActing(false);
      status.refresh();
    });
  };

  const kill = () => {
    if (environmentId === null) return;
    setActing(true);
    void runAtomCommand(appAtomRegistry, backgroundWorkspaceEnvironment.stop, {
      environmentId,
      input: backgroundWorkspaceKillInput(session),
    }).finally(() => {
      setActing(false);
      setOpen(false);
      status.refresh();
    });
  };

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className={cn(
          "pointer-events-auto fixed left-[calc(var(--workspace-controls-left)+2.5rem)] top-[var(--workspace-controls-top)] z-50 flex h-[var(--workspace-topbar-height)] items-center gap-1.5 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2.5 text-xs font-medium text-emerald-700 shadow-sm backdrop-blur dark:text-emerald-300",
        )}
        aria-label={gt("Peek into background workspace")}
      >
        <MonitorDotIcon className="size-3.5" />
        <span>{gt("Workspace")}</span>
        <span
          className={cn(
            "size-1.5 rounded-full",
            session.state === "paused" ? "bg-amber-500" : "bg-emerald-500",
          )}
        />
      </button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogPopup className="w-[min(52rem,calc(100vw-2rem))] max-w-full">
          <DialogHeader>
            <DialogTitle>{gt("Background workspace")}</DialogTitle>
            <DialogDescription>
              {gt(
                "Live view of the isolated agent workspace. Actions remain bounded to this session.",
              )}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel className="space-y-4">
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <span className="rounded-full bg-muted px-2 py-1">{session.label}</span>
              <span className="rounded-full bg-muted px-2 py-1">{session.state}</span>
              {session.display ? (
                <span className="rounded-full bg-muted px-2 py-1">
                  {session.display.width}×{session.display.height}
                </span>
              ) : null}
              <span className="rounded-full bg-muted px-2 py-1">
                {gt("{count} windows", { count: session.windows.length })}
              </span>
            </div>
            <div className="overflow-hidden rounded-lg border bg-black/90">
              {peek.data?.image ? (
                <img
                  src={`data:${peek.data.image.mimeType};base64,${peek.data.image.data}`}
                  alt={gt("Background workspace live capture")}
                  className="max-h-[54vh] w-full object-contain"
                />
              ) : (
                <div className="grid h-64 place-items-center text-sm text-white/70">
                  {peek.error ?? gt("No capture is available yet.")}
                </div>
              )}
            </div>
            <div>
              <div className="mb-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">
                {gt("Recent actions")}
              </div>
              <div className="max-h-36 space-y-1 overflow-auto rounded-lg border p-2 text-xs">
                {session.audit.length === 0 ? (
                  <div className="text-muted-foreground">{gt("No workspace actions yet.")}</div>
                ) : (
                  session.audit
                    .slice()
                    .reverse()
                    .map((entry) => (
                      <div key={entry.id} className="flex items-start justify-between gap-3">
                        <span>
                          <span className="font-medium">{entry.action}</span>
                          {entry.detail ? (
                            <span className="text-muted-foreground"> — {entry.detail}</span>
                          ) : null}
                        </span>
                        <span
                          className={cn(
                            "shrink-0",
                            entry.status === "succeeded"
                              ? "text-emerald-600 dark:text-emerald-400"
                              : entry.status === "refused"
                                ? "text-amber-600 dark:text-amber-400"
                                : "text-destructive",
                          )}
                        >
                          {entry.status}
                        </span>
                      </div>
                    ))
                )}
              </div>
            </div>
            <div className="flex justify-end gap-2">
              <Button variant="outline" size="sm" onClick={pauseOrResume} disabled={acting}>
                {session.state === "paused" ? <PlayIcon /> : <PauseIcon />}
                {session.state === "paused" ? gt("Resume") : gt("Pause")}
              </Button>
              <Button variant="destructive" size="sm" onClick={kill} disabled={acting}>
                <OctagonXIcon />
                {gt("Kill workspace")}
              </Button>
            </div>
          </DialogPanel>
        </DialogPopup>
      </Dialog>
    </>
  );
}
