import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { HouseIcon } from "lucide-react";

import { buildThreadRouteParams } from "../../threadRoutes";
import { TessMark } from "../TessMark";
import { TessVoiceStrip } from "../tess/TessVoiceStrip";
import {
  elapsedMinutes,
  useMinuteClock,
  usePresenceRows,
  useRequestCopy,
  type PresenceRow,
} from "../tess/presence";
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "../ui/sidebar";

const GROUP_CAP = 5;

/** Home link plus the user's task queue: what needs them and what's running. Sits above
    the project list. */
export function SidebarTasks() {
  const gt = useGT();
  const navigate = useNavigate();
  const rows = usePresenceRows();
  const now = useMinuteClock(true);
  const copy = useRequestCopy();
  const pathname = useLocation({ select: (location) => location.pathname });

  const needs = rows.filter((row) => row.kind !== "working").slice(0, GROUP_CAP);
  const working = rows.filter((row) => row.kind === "working").slice(0, GROUP_CAP);

  const openThread = (row: PresenceRow) =>
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(row.environmentId, row.threadId)),
    });

  return (
    <div className="flex flex-col pb-1">
      <TessVoiceStrip variant="sidebar" />
      <SidebarMenu>
        <SidebarMenuItem>
          <SidebarMenuButton isActive={pathname === "/"} onClick={() => void navigate({ to: "/" })}>
            <HouseIcon />
            <span>{gt`Home`}</span>
          </SidebarMenuButton>
        </SidebarMenuItem>
        {needs.map((row) => (
          <SidebarMenuItem key={row.key}>
            <SidebarMenuButton onClick={() => openThread(row)}>
              <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-tess-medic" />
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate">{row.title}</span>
                <span className="truncate text-2xs text-sidebar-muted-foreground">
                  {copy(row).text}
                </span>
              </span>
            </SidebarMenuButton>
          </SidebarMenuItem>
        ))}
        {working.map((row) => {
          const elapsed = elapsedMinutes(row.startedAt, now);
          return (
            <SidebarMenuItem key={row.key}>
              <SidebarMenuButton onClick={() => openThread(row)}>
                <TessMark size={12} state="working" />
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate">{row.title}</span>
                </span>
                {elapsed !== null ? (
                  <span className="shrink-0 text-2xs tabular-nums text-sidebar-muted-foreground">
                    {elapsed}
                  </span>
                ) : null}
              </SidebarMenuButton>
            </SidebarMenuItem>
          );
        })}
      </SidebarMenu>
    </div>
  );
}
