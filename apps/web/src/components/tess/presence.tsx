import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  isListedThreadLineage,
  type ProviderApprovalDecision,
  type RuntimeRequestId,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import {
  ArrowUpRightIcon,
  CheckIcon,
  EyeIcon,
  FilePenIcon,
  HelpCircleIcon,
  KeyRoundIcon,
  ShieldAlertIcon,
  TerminalIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useState } from "react";

import { cn } from "~/lib/utils";
import { useThreadShells } from "../../state/entities";
import { updateClientSettings, useClientSettings } from "../../hooks/useSettings";
import { liveShellEnvironmentIdsAtom } from "../../state/shell";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { resolveBackgroundThreadRequest } from "../backgroundThreadAnnouncement";
import { useTessVoice } from "./TessVoiceStrip";

type RequestKind = NonNullable<EnvironmentThreadShell["source"]["pendingRuntimeRequest"]>["kind"];

export type PresenceRow = {
  readonly key: string;
  readonly title: string;
  readonly kind: "approval" | "input" | "working";
  readonly requestId: RuntimeRequestId | null;
  readonly requestKind: RequestKind | null;
  readonly line: string | null;
  readonly startedAt: string | null;
  readonly subagents: number;
  readonly environmentId: EnvironmentThreadShell["environmentId"];
  readonly threadId: EnvironmentThreadShell["id"];
};

const WORKING_STATUSES = new Set(["running", "starting", "queued", "preparing"]);

function agentLine(thread: EnvironmentThreadShell): string | null {
  const message = thread.source.latestVisibleMessage;
  if (message === null || message.role !== "assistant") return null;
  const plain = message.text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/[`*_#>[\]]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (plain.length === 0) return null;
  const sentence = plain.split(/(?<=[.!?])\s/)[0] ?? plain;
  return sentence.length > 90 ? `${sentence.slice(0, 88).trimEnd()}…` : sentence;
}

export function usePresenceRows(): ReadonlyArray<PresenceRow> {
  const threads = useThreadShells();
  const tess = useTessVoice();
  const tessThreadKey = tess?.coordinatorThreadRef
    ? scopedThreadKey(tess.coordinatorThreadRef)
    : null;
  const liveEnvironmentIds = useAtomValue(liveShellEnvironmentIdsAtom);
  const now = new Date(useMinuteClock(true)).toISOString();
  const rows: PresenceRow[] = [];
  for (const thread of threads) {
    if (
      tessThreadKey !== null &&
      scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)) === tessThreadKey
    ) {
      continue;
    }
    if (thread.archivedAt !== null || !isListedThreadLineage(thread.lineage)) continue;
    if (!liveEnvironmentIds.has(thread.environmentId)) continue;
    if (effectiveSnoozed(thread, { now })) continue;
    const { request, requestId } = resolveBackgroundThreadRequest(thread);
    const working =
      thread.remoteWorking === true ||
      (thread.runtime?.status !== undefined &&
        WORKING_STATUSES.has(thread.runtime.status) &&
        thread.blockedOnThreadWait !== true);
    const kind = request ?? (working ? "working" : null);
    if (kind === null) continue;
    rows.push({
      key: scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
      title: thread.title,
      kind,
      requestId: requestId === null ? null : (thread.source.pendingRuntimeRequest?.id ?? null),
      requestKind: requestId === null ? null : (thread.source.pendingRuntimeRequest?.kind ?? null),
      line: agentLine(thread),
      startedAt: thread.runtime?.activityStartedAt ?? null,
      subagents: thread.runningSubagentCount ?? 0,
      environmentId: thread.environmentId,
      threadId: thread.id,
    });
  }
  const rank = { approval: 0, input: 1, working: 2 } as const;
  return rows.toSorted((a, b) => rank[a.kind] - rank[b.kind]);
}

/** The mark's mood: "needs" while anything waits on the user, "working" while agents run. */
export function usePresenceState(): {
  readonly state: "idle" | "working" | "needs";
  readonly needs: number;
  readonly working: number;
} {
  const rows = usePresenceRows();
  const needs = rows.filter((row) => row.kind !== "working").length;
  const working = rows.length - needs;
  return {
    state: needs > 0 ? "needs" : working > 0 ? "working" : "idle",
    needs,
    working,
  };
}

export function useMinuteClock(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- ticks a wall-clock timer while mounted so elapsed times and snooze expiry stay current
  useEffect(() => {
    if (!active) return;
    const id = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, [active]);
  return now;
}

export function elapsedMinutes(startedAt: string | null, now: number): string | null {
  if (startedAt === null) return null;
  const minutes = Math.max(0, Math.floor((now - Date.parse(startedAt)) / 60_000));
  if (minutes < 1) return "<1m";
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

export function usePresenceDecisions() {
  const [answered, setAnswered] = useState<ReadonlyMap<string, ProviderApprovalDecision>>(
    new Map(),
  );
  const respond = useAtomCommand(threadEnvironment.respondToApproval, { reportFailure: true });
  const decide = async (row: PresenceRow, decision: ProviderApprovalDecision) => {
    if (row.kind !== "approval" || row.requestId === null || answered.has(row.key)) return;
    setAnswered((current) => new Map(current).set(row.key, decision));
    const result = await respond({
      environmentId: row.environmentId,
      input: { threadId: row.threadId, requestId: row.requestId, decision },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      setAnswered((current) => {
        const next = new Map(current);
        next.delete(row.key);
        return next;
      });
    }
  };
  return { answered, decide };
}

export function useRequestCopy() {
  const gt = useGT();
  return (row: PresenceRow): { icon: React.ReactNode; text: string } => {
    if (row.kind === "input") {
      return { icon: <HelpCircleIcon className="size-3.5" />, text: gt`Has a question for you` };
    }
    if (row.kind === "working") {
      return {
        icon: <span className="size-1.5 rounded-full bg-current" />,
        text: row.line ?? gt`Working`,
      };
    }
    switch (row.requestKind) {
      case "command":
        return { icon: <TerminalIcon className="size-3.5" />, text: gt`Wants to run a command` };
      case "file-change":
        return { icon: <FilePenIcon className="size-3.5" />, text: gt`Wants to edit files` };
      case "file-read":
        return { icon: <EyeIcon className="size-3.5" />, text: gt`Wants to read a file` };
      case "mcp-elicitation":
      case "permission":
        return { icon: <KeyRoundIcon className="size-3.5" />, text: gt`Wants app access` };
      default:
        return { icon: <ShieldAlertIcon className="size-3.5" />, text: gt`Wants your approval` };
    }
  };
}

export function PresenceRowView(props: {
  readonly row: PresenceRow;
  readonly now: number;
  readonly active: boolean;
  readonly answered: ProviderApprovalDecision | null;
  readonly onHover: () => void;
  readonly onOpen: (row: PresenceRow) => void;
  readonly onDecide: (row: PresenceRow, decision: ProviderApprovalDecision) => void;
}) {
  const gt = useGT();
  const copy = useRequestCopy();
  const { row, answered } = props;
  const { icon, text } = copy(row);
  const time = row.kind === "working" ? elapsedMinutes(row.startedAt, props.now) : null;
  const canDecide = row.kind === "approval" && row.requestId !== null;
  return (
    <div
      role="option"
      aria-selected={props.active}
      onMouseEnter={props.onHover}
      className={cn(
        "group mx-1.5 flex items-center gap-3 rounded-lg px-2.5 py-2 transition-colors",
        props.active && "bg-accent",
        answered !== null && "opacity-60",
      )}
    >
      <button
        type="button"
        tabIndex={-1}
        onClick={() => props.onOpen(row)}
        className="flex min-w-0 flex-1 items-center gap-3 text-left outline-none"
      >
        <span
          className={cn(
            "flex size-6 shrink-0 items-center justify-center rounded-md",
            row.kind === "approval" && "bg-tess-medic/15 text-tess-medic",
            row.kind === "input" && "bg-tess-ember/15 text-tess-ember",
            row.kind === "working" && "bg-tess-lake/15 text-tess-lake",
          )}
        >
          {answered !== null ? <CheckIcon className="size-3.5" /> : icon}
        </span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-sm font-medium text-foreground">{row.title}</span>
          <span className="truncate text-xs text-muted-foreground">
            {answered === "accept" ? gt`Allowed` : answered !== null ? gt`Denied` : text}
          </span>
        </span>
      </button>
      {row.subagents > 0 ? (
        <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-3xs tabular-nums text-muted-foreground">
          {gt`${{ count: row.subagents }} helpers`}
        </span>
      ) : null}
      {time !== null ? (
        <span className="shrink-0 text-xs tabular-nums text-muted-foreground/70">{time}</span>
      ) : null}
      {canDecide && answered === null ? (
        <span className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            tabIndex={-1}
            aria-label={gt`Deny`}
            onClick={() => props.onDecide(row, "decline")}
            className="flex size-6 items-center justify-center rounded-md text-muted-foreground outline-none transition-colors hover:bg-destructive/15 hover:text-destructive"
          >
            <XIcon className="size-3.5" />
          </button>
          <button
            type="button"
            tabIndex={-1}
            aria-label={gt`Allow once`}
            onClick={() => props.onDecide(row, "accept")}
            className="flex h-6 items-center gap-1 rounded-md bg-success/15 px-2 text-xs font-medium text-success outline-none transition-colors hover:bg-success/25"
          >
            <CheckIcon className="size-3" />
            {gt`Allow`}
          </button>
        </span>
      ) : (
        <ArrowUpRightIcon
          className={cn(
            "size-3.5 shrink-0 text-muted-foreground transition-opacity",
            props.active ? "opacity-100" : "opacity-0",
          )}
        />
      )}
    </div>
  );
}

function Kbd(props: { readonly children: React.ReactNode }) {
  return (
    <kbd className="inline-flex h-4 min-w-4 items-center justify-center rounded border border-border/70 bg-muted/60 px-1 font-sans text-3xs text-muted-foreground">
      {props.children}
    </kbd>
  );
}

export function KeyHints(props: { readonly hasApprovals: boolean }) {
  const gt = useGT();
  return (
    <div className="flex items-center gap-3 px-1 pb-0.5 pt-2 text-3xs text-muted-foreground/80">
      <span className="flex items-center gap-1">
        <Kbd>J</Kbd>
        <Kbd>K</Kbd>
        {gt`move`}
      </span>
      <span className="flex items-center gap-1">
        <Kbd>↵</Kbd>
        {gt`open`}
      </span>
      {props.hasApprovals ? (
        <>
          <span className="flex items-center gap-1">
            <Kbd>A</Kbd>
            {gt`allow`}
          </span>
          <span className="flex items-center gap-1">
            <Kbd>X</Kbd>
            {gt`deny`}
          </span>
        </>
      ) : null}
    </div>
  );
}

/** J/K/Enter/A/X over a presence row list; returns the keydown handler and active index state. */
export function usePresenceKeys(props: {
  readonly rows: ReadonlyArray<PresenceRow>;
  readonly onOpen: (row: PresenceRow) => void;
  readonly decide: (row: PresenceRow, decision: ProviderApprovalDecision) => void;
}) {
  const [active, setActive] = useState(0);
  const activeIndex = Math.min(active, Math.max(0, props.rows.length - 1));
  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const row = props.rows[activeIndex];
    switch (event.key) {
      case "j":
      case "ArrowDown":
        setActive(Math.min(props.rows.length - 1, activeIndex + 1));
        break;
      case "k":
      case "ArrowUp":
        setActive(Math.max(0, activeIndex - 1));
        break;
      case "Enter":
        if (row) props.onOpen(row);
        break;
      case "a":
        if (row) void props.decide(row, "accept");
        break;
      case "x":
        if (row) void props.decide(row, "decline");
        break;
      default:
        return;
    }
    event.preventDefault();
  };
  return { activeIndex, setActive, onKeyDown };
}

export function ViewSwitch() {
  const gt = useGT();
  const mode = useClientSettings((settings) => settings.interfaceMode);
  const options = [
    { value: "simple" as const, label: gt`Simple`, hint: gt`Tasks and answers` },
    { value: "dev" as const, label: gt`Dev`, hint: gt`Every tool and detail` },
  ];
  return (
    <div
      className="flex gap-0.5 rounded-lg bg-input/40 p-0.5"
      role="radiogroup"
      aria-label={gt`View`}
    >
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          role="radio"
          aria-checked={mode === option.value}
          aria-description={option.hint}
          onClick={() => void updateClientSettings({ interfaceMode: option.value })}
          className={cn(
            "rounded-md px-3 py-1 text-xs font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50",
            mode === option.value
              ? "bg-background text-foreground shadow-xs"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}
