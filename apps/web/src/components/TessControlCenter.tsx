import { studio } from "./desk/experiment";
import { SettingsDetails } from "./desk/SettingsDetails";
import { useAtomValue } from "@effect/atom-react";
import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  confirmTessRuntimeAction,
  getTessRuntimeStatus,
} from "@t3tools/client-runtime/tess-runtime";
import type {
  BrowserExtensionPairStartResult,
  ComputerUseMode,
  EnvironmentId,
  TessRuntimeStatus,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import {
  BotIcon,
  CheckIcon,
  GlobeIcon,
  HandIcon,
  MonitorDotIcon,
  OctagonXIcon,
  PauseIcon,
  PlayIcon,
  RefreshCwIcon,
  ShieldCheckIcon,
  type LucideIcon,
  XIcon,
} from "lucide-react";
import * as Option from "effect/Option";
import { useEffect, useId, useState } from "react";

import { cn } from "~/lib/utils";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { backgroundWorkspaceEnvironment } from "~/state/backgroundWorkspace";
import { browserExtensionEnvironment } from "~/state/browserExtension";
import { computerUseEnvironment } from "~/state/computerUse";
import { primaryEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { useEnvironmentQuery } from "~/state/query";
import { screenControlEnvironment } from "~/state/screenControl";
import { usePreparedConnection } from "~/state/session";
import { useStableCallback } from "../hooks/useStableCallback";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "./ui/dialog";
import { Input } from "./ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "./ui/select";
import { Textarea } from "./ui/textarea";
import { SidebarMenuButton, SidebarMenuItem } from "./ui/sidebar";

type ControlCenterTab = "computer" | "workspace" | "browser" | "approvals";
type ModeChoice = ComputerUseMode | "auto";

const sectionClass = studio
  ? "@container/computer min-w-0 space-y-3 px-3 pb-4 not-first:border-t not-first:border-border/60 not-first:pt-5 sm:px-4"
  : "space-y-3 rounded-xl border bg-background/70 p-4";
const sectionTitleClass = studio ? "text-base font-semibold" : "text-sm font-semibold";
const mutedTextClass = studio
  ? "mt-1 max-w-[62ch] text-sm leading-relaxed text-muted-foreground"
  : "text-sm text-muted-foreground";
const labelClass = "mb-1 block text-xs font-medium text-muted-foreground";

const commandFailed = (result: { readonly _tag: string }) => result._tag !== "Success";

const modeChoice = (value: string): ModeChoice => {
  switch (value) {
    case "privateBrowser":
    case "pairedBrowser":
    case "backgroundWorkspace":
    case "delegatedAgent":
    case "realScreen":
      return value;
    default:
      return "auto";
  }
};

function EmptyState({ children }: { readonly children: string }) {
  if (studio) return <p className="text-sm text-muted-foreground">{children}</p>;
  return (
    <div className="rounded-lg border border-dashed p-4 text-sm text-muted-foreground">
      {children}
    </div>
  );
}

function PermissionCard({
  title,
  detail,
  tone = "outline",
}: {
  readonly title: string;
  readonly detail: string;
  readonly tone?: "outline" | "success" | "warning" | "info";
}) {
  if (studio)
    return (
      <div className="space-y-1 py-2.5">
        <h4 className="text-sm font-medium">{title}</h4>
        <p className="text-xs leading-relaxed text-muted-foreground">{detail}</p>
      </div>
    );
  return (
    <div className="rounded-lg border p-3">
      <div className="flex items-center gap-2">
        <Badge variant={tone}>{title}</Badge>
      </div>
      <p className="mt-2 text-xs leading-5 text-muted-foreground">{detail}</p>
    </div>
  );
}

function ComputerUsePanel({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const modeLabelId = useId();
  const help: Record<ModeChoice, string> = {
    auto: gt`Tess can prepare work in private or delegate it to an agent. Using your screen requires a separate request and confirmation.`,
    privateBrowser: gt`Tess opens an isolated browser without your signed-in tabs.`,
    pairedBrowser: gt`Tess can use the sites you allow in a paired browser. Take control at any time.`,
    backgroundWorkspace: gt`Tess can arrange windows for later. Choose an agent to run code or tests.`,
    delegatedAgent: gt`An agent works in its own thread with separate approvals and stop controls.`,
    realScreen: gt`This lets Tess use your visible screen. You’ll need to confirm and have the required system permissions.`,
  };
  const modeOptions = [
    { value: "auto" as const, label: studio ? gt`Automatic` : gt`Choose safely` },
    { value: "privateBrowser" as const, label: gt`Private browser` },
    { value: "pairedBrowser" as const, label: gt`My paired browser` },
    { value: "backgroundWorkspace" as const, label: gt`Hidden preparation` },
    { value: "delegatedAgent" as const, label: gt`Delegate work` },
    { value: "realScreen" as const, label: gt`Real screen` },
  ];
  const [task, setTask] = useState("");
  const [url, setUrl] = useState("");
  const [mode, setMode] = useState<ModeChoice>("auto");
  const [delegationAnswer, setDelegationAnswer] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const status = useEnvironmentQuery(computerUseEnvironment.status({ environmentId, input: {} }));
  const screen = useEnvironmentQuery(screenControlEnvironment.status({ environmentId, input: {} }));
  const targets = status.data?.targets ?? [];
  const lastRoute = status.data?.lastRoute ?? null;

  const refresh = () => {
    status.refresh();
    screen.refresh();
  };

  const route = () => {
    const trimmed = task.trim();
    if (trimmed.length === 0) return;
    setBusy(true);
    setNotice(null);
    void runAtomCommand(appAtomRegistry, computerUseEnvironment.route, {
      environmentId,
      input: {
        task: trimmed,
        ...(mode === "auto" ? {} : { preferredMode: mode }),
        ...(url.trim().length === 0 ? {} : { url: url.trim() }),
      },
    })
      .then((result) => {
        if (result._tag === "Success") {
          const delegation = result.value.delegation;
          setNotice(
            delegation?._tag === "clarification"
              ? delegation.question
              : delegation?._tag === "started"
                ? gt`Tess delegated the work to a T3 agent.`
                : result.value.reason,
          );
        } else {
          setNotice(gt`Tess could not start that computer-use route.`);
        }
      })
      .finally(() => {
        setBusy(false);
        refresh();
      });
  };

  const answerDelegation = (answer: string) => {
    const trimmed = answer.trim();
    if (trimmed.length === 0) return;
    setBusy(true);
    setNotice(null);
    void runAtomCommand(appAtomRegistry, computerUseEnvironment.answerDelegation, {
      environmentId,
      input: { answer: trimmed },
    })
      .then((result) => {
        if (result._tag === "Success") {
          setDelegationAnswer("");
          setNotice(
            result.value.delegation?._tag === "clarification"
              ? result.value.delegation.question
              : gt`Tess delegated the work to a T3 agent.`,
          );
        } else {
          setNotice(gt`Tess could not apply that delegation answer.`);
        }
      })
      .finally(() => {
        setBusy(false);
        refresh();
      });
  };

  const stopAll = () => {
    setBusy(true);
    setNotice(null);
    void runAtomCommand(appAtomRegistry, computerUseEnvironment.stopAll, {
      environmentId,
      input: { reason: "user pressed the Tess control center kill switch" },
    })
      .then((result) => {
        if (result._tag === "Success") {
          setNotice(
            result.value.errors.length === 0
              ? gt`All computer control stopped.`
              : gt`Some targets did not stop. Check the red indicators before retrying.`,
          );
        } else {
          setNotice(gt`The kill switch failed before it could finish.`);
        }
      })
      .finally(() => {
        setBusy(false);
        refresh();
      });
  };

  const controls = (
    <>
      {!studio || targets.length > 0 ? (
        <Button
          size="sm"
          variant="destructive-outline"
          onClick={stopAll}
          disabled={busy || targets.length === 0}
        >
          <OctagonXIcon />
          {gt`Stop all computer control`}
        </Button>
      ) : null}
      <Button size="sm" variant="ghost" onClick={refresh} disabled={busy}>
        <RefreshCwIcon />
        {gt`Refresh`}
      </Button>
    </>
  );
  const feedback = (
    <>
      {notice ? <div className="rounded-lg bg-muted px-3 py-2 text-sm">{notice}</div> : null}
      {status.error ? (
        <div className="rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {status.error}
        </div>
      ) : null}
    </>
  );
  const active = (
    <section className={sectionClass}>
      <div className="flex items-center justify-between gap-3">
        <h3 className={sectionTitleClass}>{studio ? gt`Computer use` : gt`Active targets`}</h3>
        {studio ? (
          <div className="flex flex-wrap justify-end gap-2">{controls}</div>
        ) : (
          <Badge variant={targets.length === 0 ? "outline" : "warning"}>{targets.length}</Badge>
        )}
      </div>
      {studio ? feedback : null}
      {studio && !status.data ? (
        <EmptyState>
          {status.error
            ? gt`Couldn’t check the current session.`
            : gt`Checking for active sessions…`}
        </EmptyState>
      ) : targets.length === 0 ? (
        <EmptyState>
          {studio
            ? gt`Tess isn’t controlling a computer.`
            : gt`No computer-control target is active.`}
        </EmptyState>
      ) : (
        <div className="space-y-2">
          {targets.map((target) => (
            <div key={`${target.mode}:${target.targetId}`} className="rounded-lg border p-3">
              <div className="flex flex-wrap items-center gap-2">
                <Badge
                  variant={
                    target.state === "failed"
                      ? "error"
                      : target.mode === "realScreen"
                        ? "warning"
                        : "outline"
                  }
                >
                  {target.mode}
                </Badge>
                <Badge variant="secondary">{target.state}</Badge>
                <span className="text-sm font-medium">{target.label ?? target.targetId}</span>
              </div>
              {target.detail ? (
                <p className="mt-1 truncate text-xs text-muted-foreground">{target.detail}</p>
              ) : null}
            </div>
          ))}
        </div>
      )}
      {lastRoute ? (
        <div className="rounded-lg bg-muted/70 p-3 text-sm">
          <div className="font-medium">{gt`Last routing decision`}</div>
          <div className="mt-1 text-muted-foreground">{lastRoute.reason}</div>
          {lastRoute.delegation?._tag === "clarification" ? (
            <div className="mt-3 space-y-3">
              <div className="text-warning">{lastRoute.delegation.question}</div>
              <div className="space-y-2">
                {lastRoute.delegation.candidates.map((candidate) => (
                  <button
                    key={candidate.repo}
                    type="button"
                    onClick={() => answerDelegation(candidate.repo)}
                    disabled={busy}
                    className="w-full rounded-lg border bg-background p-3 text-left hover:bg-accent disabled:opacity-50"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-medium">{candidate.repo}</span>
                      <Badge variant="outline">{Math.round(candidate.confidence * 100)}%</Badge>
                    </div>
                    {candidate.machines.length > 0 ? (
                      <div className="mt-1 text-xs text-muted-foreground">
                        {gt`Machines`}: {candidate.machines.join(", ")}
                      </div>
                    ) : null}
                    {candidate.evidence.length > 0 ? (
                      <div className="mt-1 text-xs text-muted-foreground">
                        {candidate.evidence.join(" · ")}
                      </div>
                    ) : null}
                  </button>
                ))}
              </div>
              <div className="flex flex-col gap-2 sm:flex-row">
                <Input
                  value={delegationAnswer}
                  onChange={(event) => setDelegationAnswer(event.target.value)}
                  placeholder={gt`Type the repo or machine`}
                  nativeInput
                />
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => answerDelegation(delegationAnswer)}
                  disabled={busy || delegationAnswer.trim().length === 0}
                >
                  {gt`Send answer`}
                </Button>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
  return (
    <div className="space-y-4">
      {studio ? active : null}
      <section className={sectionClass}>
        <div>
          <h3 className={sectionTitleClass}>
            {studio ? gt`Where Tess can work` : gt`Start computer use`}
          </h3>
          <p className={mutedTextClass}>
            {studio
              ? help[mode]
              : gt`Preparation stays in Tess's hidden workspace. Real background work is delegated to a T3 coding agent. Only explicit screen requests touch the visible screen.`}
          </p>
        </div>
        <SettingsDetails label={gt`Start a task`}>
          <div
            className={
              studio
                ? "grid gap-4 @min-[34rem]/computer:grid-cols-[12rem_1fr]"
                : "grid gap-3 md:grid-cols-[11rem_1fr]"
            }
          >
            <div>
              <span id={modeLabelId} className={labelClass}>
                {gt`Mode`}
              </span>
              <Select
                value={mode}
                onValueChange={(next) => {
                  if (next !== null) setMode(modeChoice(String(next)));
                }}
              >
                <SelectTrigger aria-labelledby={modeLabelId}>
                  <SelectValue>
                    {modeOptions.find((option) => option.value === mode)?.label}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {modeOptions.map((option) => (
                    <SelectItem key={option.value} value={option.value} hideIndicator>
                      {option.label}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
            <label>
              <span className={labelClass}>{gt`Task`}</span>
              <Textarea
                value={task}
                onChange={(event) => setTask(event.target.value)}
                placeholder={gt`Example: open the release notes I will need later`}
                rows={2}
              />
            </label>
          </div>
          <label className={studio ? "block" : undefined}>
            <span className={labelClass}>{gt`Optional starting URL`}</span>
            <Input
              value={url}
              onChange={(event) => setUrl(event.target.value)}
              placeholder="https://example.com"
              nativeInput
            />
          </label>
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" onClick={route} disabled={busy || task.trim().length === 0}>
              <MonitorDotIcon />
              {studio ? gt`Start task` : gt`Route task`}
            </Button>
            {!studio ? controls : null}
          </div>
        </SettingsDetails>
        {!studio ? feedback : null}
      </section>

      <section className={sectionClass}>
        <SettingsDetails label={gt`Compare modes and permissions`}>
          {!studio ? <h3 className={sectionTitleClass}>{gt`Mode permissions`}</h3> : null}
          <div className={studio ? "divide-y divide-border/50" : "grid gap-3 md:grid-cols-2"}>
            <PermissionCard
              title={gt`Private browser`}
              detail={gt`Tess uses its own isolated Chromium. It cannot see your signed-in browser tabs.`}
              tone="info"
            />
            <PermissionCard
              title={gt`Paired browser`}
              detail={gt`Tess can use only a browser you paired, only on the sites listed for that session. Handoff gives control back to you.`}
              tone="warning"
            />
            <PermissionCard
              title={gt`Hidden preparation`}
              detail={gt`Tess may open and arrange pages, documents, apps, and windows for later. It must not do real background work here.`}
              tone="success"
            />
            <PermissionCard
              title={gt`Delegated work`}
              detail={gt`Real tasks run as T3 coding agents with their own thread, project, approval state, and stop controls.`}
              tone="info"
            />
            <PermissionCard
              title={gt`Real screen`}
              detail={
                screen.data == null
                  ? gt`Visible-screen control starts only after an explicit request and strong confirmation. Permissions are checked when it starts.`
                  : `${gt`Screen recording`}: ${screen.data.permissions.screenRecording} · ${gt`Accessibility`}: ${screen.data.permissions.accessibility}`
              }
              tone="warning"
            />
          </div>
        </SettingsDetails>
      </section>
      {!studio ? active : null}
    </div>
  );
}

function WorkspacePanel({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const [label, setLabel] = useState("");
  const [url, setUrl] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const status = useEnvironmentQuery(
    backgroundWorkspaceEnvironment.status({ environmentId, input: {} }),
  );
  const sessions = (status.data?.sessions ?? []).filter((session) => session.state !== "stopped");
  const selected = sessions.find((session) => session.id === selectedId) ?? sessions[0];
  const snapshot = useEnvironmentQuery(
    selected === undefined
      ? null
      : backgroundWorkspaceEnvironment.snapshot({
          environmentId,
          input: { sessionId: selected.id, includeImage: true },
        }),
  );

  const start = () => {
    setBusy(true);
    setNotice(null);
    void runAtomCommand(appAtomRegistry, backgroundWorkspaceEnvironment.start, {
      environmentId,
      input: {
        ...(label.trim().length === 0 ? {} : { label: label.trim() }),
        ...(url.trim().length === 0 ? {} : { browser: { url: url.trim() } }),
      },
    })
      .then((result) => {
        if (commandFailed(result)) setNotice(gt`The workspace action did not complete.`);
      })
      .finally(() => {
        setBusy(false);
        status.refresh();
      });
  };

  const act = (action: "pause" | "resume") => {
    if (selected === undefined) return;
    setBusy(true);
    setNotice(null);
    void runAtomCommand(appAtomRegistry, backgroundWorkspaceEnvironment.act, {
      environmentId,
      input: { sessionId: selected.id, action: { _tag: action } },
    })
      .then((result) => {
        if (commandFailed(result)) setNotice(gt`The workspace action did not complete.`);
      })
      .finally(() => {
        setBusy(false);
        status.refresh();
        snapshot.refresh();
      });
  };

  const stop = () => {
    if (selected === undefined) return;
    setBusy(true);
    setNotice(null);
    void runAtomCommand(appAtomRegistry, backgroundWorkspaceEnvironment.stop, {
      environmentId,
      input: { sessionId: selected.id, panic: true },
    })
      .then((result) => {
        if (commandFailed(result)) setNotice(gt`The workspace action did not complete.`);
      })
      .finally(() => {
        setBusy(false);
        status.refresh();
      });
  };

  return (
    <div className="space-y-4">
      <section className={sectionClass}>
        <h3 className={sectionTitleClass}>
          {studio ? gt`Private workspace` : gt`Prepare a hidden workspace`}
        </h3>
        <p className={mutedTextClass}>
          {studio
            ? gt`Open pages or arrange windows for later. To run code or tests, delegate the task to an agent.`
            : gt`Use this only to open or arrange something for later. Running tasks, editing code, tests, and long jobs belong to a delegated T3 agent.`}
        </p>
        <SettingsDetails label={gt`Prepare a workspace`}>
          <div
            className={
              studio ? "grid gap-3 @min-[32rem]/computer:grid-cols-2" : "grid gap-3 md:grid-cols-2"
            }
          >
            <label>
              <span className={labelClass}>{gt`Label`}</span>
              <Input
                value={label}
                onChange={(event) => setLabel(event.target.value)}
                placeholder={gt`Release notes`}
                nativeInput
              />
            </label>
            <label>
              <span className={labelClass}>{gt`Optional page`}</span>
              <Input
                value={url}
                onChange={(event) => setUrl(event.target.value)}
                placeholder="https://example.com"
                nativeInput
              />
            </label>
          </div>
          <Button size="sm" onClick={start} disabled={busy}>
            <MonitorDotIcon />
            {studio ? gt`Prepare workspace` : gt`Start preparation workspace`}
          </Button>
        </SettingsDetails>
        {(notice ?? status.error) ? (
          <div className="rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive">
            {notice ?? status.error}
          </div>
        ) : null}
      </section>

      <section className={sectionClass}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className={sectionTitleClass}>{gt`Workspace sessions`}</h3>
          <Button size="xs" variant="ghost" onClick={() => status.refresh()}>
            <RefreshCwIcon />
            {gt`Refresh`}
          </Button>
        </div>
        {studio && !status.data ? (
          <EmptyState>
            {status.error ? gt`Workspace status is unavailable.` : gt`Checking workspaces…`}
          </EmptyState>
        ) : sessions.length === 0 ? (
          <EmptyState>{gt`No hidden workspace exists yet.`}</EmptyState>
        ) : (
          <div className="grid gap-3 lg:grid-cols-[15rem_1fr]">
            <div className="space-y-2">
              {sessions.map((session) => (
                <button
                  key={session.id}
                  type="button"
                  onClick={() => setSelectedId(session.id)}
                  className={cn(
                    "w-full rounded-lg border p-3 text-left",
                    selected?.id === session.id ? "border-primary bg-accent" : "bg-background",
                  )}
                >
                  <div className="truncate text-sm font-medium">{session.label}</div>
                  <div className="mt-1 flex items-center gap-2">
                    <Badge
                      variant={
                        session.state === "failed"
                          ? "error"
                          : session.state === "paused"
                            ? "warning"
                            : "outline"
                      }
                    >
                      {session.state}
                    </Badge>
                  </div>
                </button>
              ))}
            </div>
            {selected === undefined ? null : (
              <div className="space-y-3">
                <div className="overflow-hidden rounded-lg border bg-black/90">
                  {snapshot.data?.image ? (
                    <img
                      src={`data:${snapshot.data.image.mimeType};base64,${snapshot.data.image.data}`}
                      alt={gt`Background workspace capture`}
                      className="max-h-[42vh] w-full object-contain"
                    />
                  ) : (
                    <div className="grid h-56 place-items-center text-sm text-white/70">
                      {snapshot.error ?? gt`No capture is available yet.`}
                    </div>
                  )}
                </div>
                <div className="flex flex-wrap gap-2 text-xs text-muted-foreground">
                  <Badge variant="outline">
                    {gt`${{ count: selected.windows.length }} windows`}
                  </Badge>
                  <Badge variant="outline">
                    {gt`${{ count: selected.browserTabs.length }} browser tabs`}
                  </Badge>
                  {selected.display ? (
                    <Badge variant="outline">
                      {selected.display.width}×{selected.display.height}
                    </Badge>
                  ) : null}
                </div>
                <div className="flex flex-wrap justify-end gap-2">
                  {selected.state === "paused" ? (
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => act("resume")}
                      disabled={busy}
                    >
                      <PlayIcon />
                      {gt`Resume`}
                    </Button>
                  ) : (
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => act("pause")}
                      disabled={busy}
                    >
                      <PauseIcon />
                      {gt`Pause`}
                    </Button>
                  )}
                  <Button size="sm" variant="destructive" onClick={stop} disabled={busy}>
                    <OctagonXIcon />
                    {studio ? gt`Stop workspace` : gt`Kill workspace`}
                  </Button>
                </div>
              </div>
            )}
          </div>
        )}
      </section>
    </div>
  );
}

function BrowserPanel({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const [pairLabel, setPairLabel] = useState("");
  const [pairing, setPairing] = useState<BrowserExtensionPairStartResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const status = useEnvironmentQuery(
    browserExtensionEnvironment.status({ environmentId, input: {} }),
  );
  const browsers = status.data?.browsers ?? [];
  const sessions = status.data?.sessions ?? [];
  const sharedTabs = status.data?.sharedTabs ?? [];

  const refresh = () => status.refresh();

  const pair = () => {
    setBusy(true);
    setNotice(null);
    void runAtomCommand(appAtomRegistry, browserExtensionEnvironment.pairStart, {
      environmentId,
      input: pairLabel.trim().length === 0 ? {} : { label: pairLabel.trim() },
    })
      .then((result) => {
        if (result._tag === "Success") setPairing(result.value);
        else setNotice(gt`Could not create a pairing code.`);
      })
      .finally(() => {
        setBusy(false);
        refresh();
      });
  };

  const unpair = (browserId: string) => {
    setBusy(true);
    setNotice(null);
    void runAtomCommand(appAtomRegistry, browserExtensionEnvironment.unpair, {
      environmentId,
      input: { browserId },
    })
      .then((result) => {
        if (commandFailed(result)) setNotice(gt`The browser could not be unpaired.`);
      })
      .finally(() => {
        setBusy(false);
        refresh();
      });
  };

  const act = (sessionId: string, action: "handoff" | "continue") => {
    setBusy(true);
    setNotice(null);
    void runAtomCommand(appAtomRegistry, browserExtensionEnvironment.act, {
      environmentId,
      input: {
        sessionId,
        action:
          action === "handoff"
            ? { kind: "handoff", reason: "User requested control from the Tess control center" }
            : { kind: "continue" },
      },
    })
      .then((result) => {
        if (commandFailed(result)) setNotice(gt`The browser did not complete that control change.`);
      })
      .finally(() => {
        setBusy(false);
        refresh();
      });
  };

  const stop = (sessionId?: string) => {
    setBusy(true);
    setNotice(null);
    void runAtomCommand(appAtomRegistry, browserExtensionEnvironment.stop, {
      environmentId,
      input: {
        ...(sessionId === undefined ? {} : { sessionId }),
        reason: "User stopped browser control from the Tess control center",
      },
    })
      .then((result) => {
        if (commandFailed(result))
          setNotice(gt`The browser did not confirm the stop. The session remains visible.`);
      })
      .finally(() => {
        setBusy(false);
        refresh();
      });
  };

  return (
    <div className="space-y-4">
      <section className={sectionClass}>
        <h3 className={sectionTitleClass}>{gt`Pair your browser`}</h3>
        <p className={mutedTextClass}>
          {studio
            ? gt`Load the Tess extension in the browser you want to use. Enter a one-time code in the extension to connect it.`
            : gt`Nothing is installed automatically. If you choose to use it, load the Tess extension yourself, then enter this one-time code in its popup.`}
        </p>
        <div className="flex flex-col gap-2 sm:flex-row">
          <Input
            value={pairLabel}
            onChange={(event) => setPairLabel(event.target.value)}
            placeholder={gt`Browser label`}
            nativeInput
          />
          <Button size="sm" onClick={pair} disabled={busy}>
            <GlobeIcon />
            {gt`Create pairing code`}
          </Button>
        </div>
        {pairing ? (
          <div className="rounded-lg border border-warning/40 bg-warning/10 p-3">
            <div className="text-xs text-muted-foreground">{gt`One-time pairing code`}</div>
            <div className="mt-1 font-mono text-2xl font-semibold tracking-widest">
              {pairing.code}
            </div>
            <div className="mt-2 text-xs text-muted-foreground">{pairing.pairingText}</div>
            <div className="mt-1 text-xs text-muted-foreground">
              {gt`Expires`}: {new Date(pairing.expiresAt).toLocaleTimeString()}
            </div>
          </div>
        ) : null}
        {(notice ?? status.error) ? (
          <div className="rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive">
            {notice ?? status.error}
          </div>
        ) : null}
      </section>

      <section className={sectionClass}>
        <h3 className={sectionTitleClass}>{gt`Paired browsers`}</h3>
        {studio && !status.data ? (
          <EmptyState>
            {status.error ? gt`Browser status is unavailable.` : gt`Checking browsers…`}
          </EmptyState>
        ) : browsers.length === 0 ? (
          <EmptyState>{gt`No browser is paired.`}</EmptyState>
        ) : (
          <div className="space-y-2">
            {browsers.map((browser) => (
              <div
                key={browser.browserId}
                className="flex flex-wrap items-center justify-between gap-3 rounded-lg border p-3"
              >
                <div>
                  <div className="flex items-center gap-2 text-sm font-medium">
                    {browser.name}
                    <Badge variant={browser.connected ? "success" : "outline"}>
                      {browser.connected ? gt`connected` : gt`offline`}
                    </Badge>
                  </div>
                  <div className="mt-1 text-xs text-muted-foreground">
                    {gt`Last seen`}: {new Date(browser.lastSeenAt).toLocaleString()}
                  </div>
                </div>
                <Button
                  size="xs"
                  variant="destructive-outline"
                  onClick={() => unpair(browser.browserId)}
                  disabled={busy}
                >
                  {gt`Unpair`}
                </Button>
              </div>
            ))}
          </div>
        )}
      </section>

      <section className={sectionClass}>
        <div className="flex items-center justify-between gap-2">
          <h3 className={sectionTitleClass}>{gt`Browser control sessions`}</h3>
          {!studio || sessions.length > 0 ? (
            <Button
              size="xs"
              variant="destructive-outline"
              onClick={() => stop()}
              disabled={busy || sessions.length === 0}
            >
              <OctagonXIcon />
              {gt`Stop all browser control`}
            </Button>
          ) : null}
        </div>
        {studio && !status.data ? (
          <EmptyState>
            {status.error ? gt`Session status is unavailable.` : gt`Checking browser sessions…`}
          </EmptyState>
        ) : sessions.length === 0 ? (
          <EmptyState>{gt`Tess is not controlling a paired browser.`}</EmptyState>
        ) : (
          <div className="space-y-2">
            {sessions.map((session) => (
              <div key={session.sessionId} className="rounded-lg border p-3">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge
                    variant={
                      session.state === "failed"
                        ? "error"
                        : session.state === "handoff"
                          ? "warning"
                          : "outline"
                    }
                  >
                    {session.state}
                  </Badge>
                  <span className="text-sm font-medium">
                    {session.tabs[0]?.title ?? session.tabs[0]?.url ?? session.sessionId}
                  </span>
                </div>
                <div className="mt-2 text-xs text-muted-foreground">
                  {gt`Allowed sites`}: {session.allowedOrigins.join(", ")}
                </div>
                {session.lastError ? (
                  <div className="mt-2 text-xs text-destructive">{session.lastError}</div>
                ) : null}
                <div className="mt-3 flex flex-wrap justify-end gap-2">
                  {session.state === "handoff" ? (
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() => act(session.sessionId, "continue")}
                      disabled={busy}
                    >
                      <PlayIcon />
                      {gt`Continue Tess`}
                    </Button>
                  ) : (
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() => act(session.sessionId, "handoff")}
                      disabled={busy}
                    >
                      <HandIcon />
                      {gt`Take control`}
                    </Button>
                  )}
                  <Button
                    size="xs"
                    variant="destructive-outline"
                    onClick={() => stop(session.sessionId)}
                    disabled={busy}
                  >
                    <OctagonXIcon />
                    {gt`Stop`}
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
        {sharedTabs.length > 0 ? (
          <div className="rounded-lg bg-muted/60 p-3 text-xs text-muted-foreground">
            {gt`One-time shared tabs waiting to be used`}: {sharedTabs.length}
          </div>
        ) : null}
      </section>
    </div>
  );
}

function ApprovalsPanel({
  connection,
  runtimeStatus,
  runtimeError,
  reload,
}: {
  readonly connection: PreparedConnection | null;
  readonly runtimeStatus: TessRuntimeStatus | null;
  readonly runtimeError: string | null;
  readonly reload: () => Promise<void>;
}) {
  const gt = useGT();
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const pending = runtimeStatus?.pendingConfirmations ?? [];

  const decide = (confirmationId: string, approved: boolean) => {
    if (connection === null) return;
    setBusyId(confirmationId);
    setError(null);
    void confirmTessRuntimeAction(connection, { confirmationId, approved })
      .then(() => reload())
      .catch(() => setError(gt`Tess did not receive that decision.`))
      .finally(() => setBusyId(null));
  };

  return (
    <div className="space-y-4">
      <section className={sectionClass}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className={sectionTitleClass}>{gt`Tool approvals`}</h3>
            <p className={mutedTextClass}>
              {studio
                ? gt`Review actions before they run. Some browser actions also require voice, face or Touch ID verification.`
                : gt`Destructive tools pause here until you approve or deny them. High-risk real-browser actions are marked for voice, face, or Touch ID assurance.`}
            </p>
          </div>
          <Button
            size="xs"
            variant="ghost"
            onClick={() => void reload()}
            disabled={connection === null}
          >
            <RefreshCwIcon />
            {gt`Refresh`}
          </Button>
        </div>
        {connection === null ? (
          <EmptyState>{gt`Connect to this environment before approving Tess tools.`}</EmptyState>
        ) : studio && !runtimeStatus ? (
          <EmptyState>
            {runtimeError ? gt`Requests are unavailable.` : gt`Checking for requests…`}
          </EmptyState>
        ) : pending.length === 0 ? (
          <EmptyState>{gt`No Tess tool is waiting for approval.`}</EmptyState>
        ) : (
          <div className="space-y-3">
            {pending.map((confirmation) => (
              <div
                key={confirmation.confirmationId}
                className="rounded-lg border border-warning/40 bg-warning/5 p-4"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant="warning">{confirmation.toolName}</Badge>
                  {confirmation.assurance ? (
                    <Badge variant="error">{gt`voice / face / Touch ID`}</Badge>
                  ) : null}
                </div>
                <p className="mt-3 text-sm font-medium">{confirmation.summary}</p>
                <pre className="mt-3 max-h-36 overflow-auto rounded-lg bg-background/80 p-3 text-xs text-muted-foreground">
                  {confirmation.argumentsJson}
                </pre>
                <div className="mt-4 flex justify-end gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => decide(confirmation.confirmationId, false)}
                    disabled={busyId !== null}
                  >
                    <XIcon />
                    {gt`Deny`}
                  </Button>
                  <Button
                    size="sm"
                    onClick={() => decide(confirmation.confirmationId, true)}
                    disabled={busyId !== null}
                  >
                    <CheckIcon />
                    {gt`Approve`}
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
        {(error ?? runtimeError) ? (
          <div className="rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive">
            {error ?? runtimeError}
          </div>
        ) : null}
      </section>

      <section className={sectionClass}>
        <SettingsDetails label={gt`Service details`}>
          {!studio ? <h3 className={sectionTitleClass}>{gt`Fast runtime status`}</h3> : null}
          {runtimeStatus === null ? (
            <EmptyState>{gt`The Tess fast runtime status is not available yet.`}</EmptyState>
          ) : (
            <div className="grid gap-2 text-sm md:grid-cols-2">
              <div className="rounded-lg border p-3">
                <div className="text-xs text-muted-foreground">{gt`Runtime`}</div>
                <div className="mt-1 flex gap-2">
                  <Badge variant={runtimeStatus.enabled ? "success" : "outline"}>
                    {runtimeStatus.enabled ? gt`enabled` : gt`disabled`}
                  </Badge>
                  <Badge variant={runtimeStatus.configured ? "success" : "warning"}>
                    {runtimeStatus.configured ? gt`configured` : gt`not configured`}
                  </Badge>
                </div>
              </div>
              <div className="rounded-lg border p-3">
                <div className="text-xs text-muted-foreground">{gt`Provider`}</div>
                <div className="mt-1 font-medium">
                  {runtimeStatus.providerMode} · {runtimeStatus.model || runtimeStatus.fastModel}
                </div>
                <div className="mt-1 text-xs text-muted-foreground">
                  {runtimeStatus.subscription.detail ??
                    (runtimeStatus.providerMode === "subscription-cli"
                      ? gt`Subscription provider is ready.`
                      : gt`API provider mode is in use.`)}
                </div>
              </div>
              <div className="rounded-lg border p-3">
                <div className="text-xs text-muted-foreground">{gt`Session`}</div>
                <div className="mt-1 font-medium">{runtimeStatus.session.state}</div>
                <div className="mt-1 text-xs text-muted-foreground">
                  {gt`Messages`}: {runtimeStatus.messageCount}
                </div>
              </div>
              <div className="rounded-lg border p-3">
                <div className="text-xs text-muted-foreground">{gt`Registered tools`}</div>
                <div className="mt-1 font-medium">{runtimeStatus.toolNames.length}</div>
              </div>
            </div>
          )}
        </SettingsDetails>
      </section>
    </div>
  );
}

export function TessControlCenter({ section }: { section?: ControlCenterTab } = {}) {
  const gt = useGT();
  const environmentId = useAtomValue(primaryEnvironmentIdAtom);
  const prepared = Option.getOrNull(usePreparedConnection(environmentId));
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<ControlCenterTab>("computer");
  const [runtimeStatus, setRuntimeStatus] = useState<TessRuntimeStatus | null>(null);
  const [runtimeError, setRuntimeError] = useState<string | null>(null);

  const reloadRuntime = useStableCallback(async () => {
    if (prepared === null) return;
    try {
      const next = await getTessRuntimeStatus(prepared);
      setRuntimeStatus(next);
      setRuntimeError(null);
    } catch {
      setRuntimeError(gt`The Tess fast runtime is unreachable.`);
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- approval state is available only by polling the runtime HTTP service while this dialog is open
  useEffect(() => {
    if (prepared === null || (!open && section !== "approvals")) return;
    const initialLoad = window.setTimeout(() => {
      void reloadRuntime();
    }, 0);
    const interval = window.setInterval(() => {
      if (!document.hidden) void reloadRuntime();
    }, 3_000);
    return () => {
      window.clearTimeout(initialLoad);
      window.clearInterval(interval);
    };
  }, [open, prepared, reloadRuntime, section]);

  if (environmentId === null)
    return section ? (
      <EmptyState>{gt`Connect to a machine to use these controls.`}</EmptyState>
    ) : null;
  const pendingCount = runtimeStatus?.pendingConfirmations.length ?? 0;
  const shown = section ?? tab;
  const content = (
    <>
      {shown === "computer" ? <ComputerUsePanel environmentId={environmentId} /> : null}
      {shown === "workspace" ? <WorkspacePanel environmentId={environmentId} /> : null}
      {shown === "browser" ? <BrowserPanel environmentId={environmentId} /> : null}
      {shown === "approvals" ? (
        <ApprovalsPanel
          connection={prepared}
          runtimeStatus={runtimeStatus}
          runtimeError={runtimeError}
          reload={reloadRuntime}
        />
      ) : null}
    </>
  );
  if (section) return content;
  const tabs: Array<{ id: ControlCenterTab; label: string; icon: LucideIcon }> = [
    { id: "computer", label: gt`Computer use`, icon: MonitorDotIcon },
    { id: "workspace", label: gt`Workspace`, icon: BotIcon },
    { id: "browser", label: gt`Browser`, icon: GlobeIcon },
    { id: "approvals", label: gt`Approvals`, icon: ShieldCheckIcon },
  ];

  return (
    <>
      <SidebarMenuItem className="shrink-0">
        <SharedTooltipTrigger
          render={
            <SidebarMenuButton
              aria-label={gt`Open Tess control center`}
              onClick={() => setOpen(true)}
              size="icon"
            >
              <BotIcon />
            </SidebarMenuButton>
          }
          label={gt`Tess control center`}
        />
      </SidebarMenuItem>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogPopup className="w-[min(68rem,calc(100vw-2rem))] max-w-full">
          <DialogHeader>
            <DialogTitle>{gt`Tess control center`}</DialogTitle>
            <DialogDescription>
              {gt`Control computer-use routing, hidden preparation, browser pairing, and tool approvals.`}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="mb-4 flex flex-wrap gap-2">
              {tabs.map((item) => {
                const Icon = item.icon;
                return (
                  <Button
                    key={item.id}
                    size="sm"
                    variant={tab === item.id ? "default" : "outline"}
                    onClick={() => setTab(item.id)}
                  >
                    <Icon />
                    {item.label}
                    {item.id === "approvals" && pendingCount > 0 ? (
                      <Badge variant="warning">{pendingCount}</Badge>
                    ) : null}
                  </Button>
                );
              })}
            </div>
            {content}
          </DialogPanel>
        </DialogPopup>
      </Dialog>
    </>
  );
}
