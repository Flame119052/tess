import { useAtomValue } from "@effect/atom-react";
import {
  closeTessExcalidraw,
  getTessExcalidrawState,
  streamTessBrowserEvents,
} from "@t3tools/client-runtime/tess-runtime";
import type { TessExcalidrawState } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { useGT } from "gt-react";
import { useEffect, useState } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import { ExternalLinkIcon, XIcon } from "lucide-react";

import { primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { usePreparedConnection } from "../../state/session";
import { Button } from "../ui/button";
import { SidebarInset } from "../ui/sidebar";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { isElectron } from "../../env";
import { workspaceAreaProps } from "../../lib/workspaceFocus";

export function useTessExcalidrawBoard() {
  const environmentId = useAtomValue(primaryEnvironmentIdAtom);
  const prepared = Option.getOrNull(usePreparedConnection(environmentId));
  const [state, setState] = useState<TessExcalidrawState | null>(null);

  const refresh = async () => {
    if (!prepared) return null;
    const next = await getTessExcalidrawState(prepared).catch(() => null);
    setState(next);
    return next;
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to the server board event stream and owns the fallback polling timer
  useEffect(() => {
    if (!prepared) return;
    let cancelled = false;
    let fallbackInterval: number | undefined;
    const controller = new AbortController();
    const read = () =>
      getTessExcalidrawState(prepared)
        .then((next) => {
          if (!cancelled) setState(next);
          return next;
        })
        .catch(() => null);
    void read();
    void streamTessBrowserEvents({ prepared, signal: controller.signal })
      .then(async (stream) => {
        const events = stream.events[Symbol.asyncIterator]();
        for (;;) {
          const next = await events.next();
          if (next.done || cancelled) return;
          const event = next.value;
          if (event.type === "excalidraw_state") {
            setState(event.state);
          } else if (event.type === "excalidraw_revision") {
            void read();
          } else if (event.type === "excalidraw_closed") {
            setState(null);
          }
        }
      })
      .catch(() => {
        // The browser event stream is the push channel; if an older server lacks it, poll only
        // while a board is open and this tab is visible.
        void read().then((current) => {
          if (cancelled || !current?.active || fallbackInterval !== undefined) return;
          fallbackInterval = window.setInterval(() => {
            if (document.visibilityState === "visible") void read();
          }, 1_500);
        });
      });
    return () => {
      cancelled = true;
      controller.abort();
      if (fallbackInterval !== undefined) window.clearInterval(fallbackInterval);
    };
  }, [prepared]);

  return { state: prepared ? state : null, refresh };
}

export const boardSvgUrl = (svg: string) =>
  `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;

const boardVisible = (state: TessExcalidrawState | null): state is TessExcalidrawState =>
  state !== null && state.active && state.revision > 0;

export function TessBoardHomeCard() {
  const gt = useGT();
  const { state } = useTessExcalidrawBoard();
  if (!boardVisible(state)) return null;
  return (
    <Link
      to="/board"
      className="tess-home-card group mt-5 block overflow-hidden rounded-2xl border text-left outline-none transition-colors hover:border-white/20 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/60"
    >
      <div className="flex items-center justify-between gap-3 px-4 pt-3">
        <div className="min-w-0">
          <div className="text-xs font-medium uppercase tracking-widest text-white/45">
            {gt`Board`}
          </div>
          <div className="truncate text-sm font-medium text-white/85">
            {state.title ?? gt`Tess's board`}
          </div>
        </div>
        <div className="shrink-0 text-xs text-white/50">
          {gt`${{ nodes: state.nodeCount }} nodes · ${{ links: state.linkCount }} links`}
        </div>
      </div>
      {state.svg ? (
        <img
          src={boardSvgUrl(state.svg)}
          alt={state.title ?? gt`Tess's board`}
          className="mt-2 h-44 w-full object-cover object-top opacity-90 transition-opacity group-hover:opacity-100"
        />
      ) : (
        <div className="grid h-32 place-items-center text-sm text-white/50">{gt`Opening board…`}</div>
      )}
    </Link>
  );
}

export function TessBoardPage() {
  const gt = useGT();
  const navigate = useNavigate();
  const environmentId = useAtomValue(primaryEnvironmentIdAtom);
  const prepared = Option.getOrNull(usePreparedConnection(environmentId));
  const { state, refresh } = useTessExcalidrawBoard();
  const close = () => {
    if (!prepared) return;
    void closeTessExcalidraw(prepared).then(() => {
      void refresh();
      void navigate({ to: "/", replace: true });
    });
  };
  return (
    <SidebarInset
      {...workspaceAreaProps("tess-board", 1)}
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="tess-stage flex min-h-0 min-w-0 flex-1 flex-col bg-black">
        <WorkspacePageHeader electron={isElectron} />
        <div className="mx-auto flex min-h-0 w-full max-w-6xl flex-1 flex-col px-5 py-6">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div>
              <div className="text-xs font-medium uppercase tracking-widest text-white/45">
                {gt`Board`}
              </div>
              <h1 className="font-tess-display mt-1 text-3xl text-white">
                {state?.title ?? gt`Tess's board`}
              </h1>
              {state ? (
                <p className="mt-1 text-sm text-white/55">
                  {gt`${{ nodes: state.nodeCount }} nodes · ${{ links: state.linkCount }} links · revision ${{ revision: state.revision }}`}
                </p>
              ) : null}
            </div>
            <div className="flex items-center gap-2">
              {state?.localUrl ? (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => window.open(state.localUrl!, "_blank", "noopener")}
                >
                  <ExternalLinkIcon />
                  {gt`Open in Excalidraw`}
                </Button>
              ) : null}
              {state?.active ? (
                <Button size="sm" variant="destructive-outline" onClick={close}>
                  <XIcon />
                  {gt`Close board`}
                </Button>
              ) : null}
            </div>
          </div>
          <div className="tess-home-card mt-5 min-h-0 flex-1 overflow-hidden rounded-2xl border">
            {state?.svg ? (
              <img
                src={boardSvgUrl(state.svg)}
                alt={state.title ?? gt`Tess's board`}
                className="size-full object-contain"
              />
            ) : (
              <div className="grid size-full place-items-center text-white/55">
                {state?.active ? gt`Opening board…` : gt`No board is open.`}
              </div>
            )}
          </div>
        </div>
      </div>
    </SidebarInset>
  );
}
