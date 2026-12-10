import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { isListedThreadLineage } from "@t3tools/contracts";
import { Link, useNavigate } from "@tanstack/react-router";
import { T, useGT, plural, part } from "gt-react";
import { type CSSProperties } from "react";

import { isElectron } from "../env";
import { useClientSettings, usePrimarySettings } from "../hooks/useSettings";
import { workspaceAreaProps } from "../lib/workspaceFocus";
import { useProjects, useVisibleThreadShells } from "../state/entities";
import { useEnvironment } from "../state/environments";
import { buildThreadRouteParams } from "../threadRoutes";
import { TessBoardHomeCard } from "./tess/TessExcalidrawBoard";
import { TessHomeMind } from "./tess/TessHomeMind";
import { TessOrb } from "./tess/TessOrb";
import { TessVoiceStrip, useTessVoice } from "./tess/TessVoiceStrip";
import {
  KeyHints,
  PresenceRowView,
  useMinuteClock,
  usePresenceDecisions,
  usePresenceKeys,
  usePresenceRows,
  usePresenceState,
  ViewSwitch,
  type PresenceRow,
} from "./tess/presence";
import { RelativeTime } from "./RelativeTime";
import { SidebarInset } from "./ui/sidebar";
import { WorkspacePageHeader } from "./WorkspacePageHeader";

function greeting(gt: ReturnType<typeof useGT>): string {
  const hour = new Date().getHours();
  if (hour < 5) return gt`Up late`;
  if (hour < 12) return gt`Good morning`;
  if (hour < 18) return gt`Good afternoon`;
  return gt`Good evening`;
}

export function TessHomePage() {
  return (
    <SidebarInset
      {...workspaceAreaProps("tess-home", 1)}
      data-tess-home-shell=""
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <WorkspacePageHeader electron={isElectron} />
        <div className="min-h-0 flex-1 overflow-y-auto">
          <TessHome />
        </div>
      </div>
    </SidebarInset>
  );
}

function TessHome() {
  const gt = useGT();
  const navigate = useNavigate();
  const rows = usePresenceRows();
  const now = useMinuteClock(true);
  const presence = usePresenceState();
  const { answered, decide } = usePresenceDecisions();
  const threads = useVisibleThreadShells();
  const projects = useProjects();
  const disabledModes = usePrimarySettings((settings) => settings.tessComputerUseDisabledModes);
  const voiceWake = usePrimarySettings((settings) => settings.tessWakeWordEnabled);
  const voiceSpeak = usePrimarySettings((settings) => settings.tessAutoSpeakResponses);
  const interfaceMode = useClientSettings((settings) => settings.interfaceMode);
  const tess = useTessVoice();

  const needs = rows.filter((row) => row.kind !== "working");
  const working = rows.filter((row) => row.kind === "working");

  const openThread = (row: PresenceRow) =>
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(row.environmentId, row.threadId)),
    });

  const { activeIndex, setActive, onKeyDown } = usePresenceKeys({
    rows,
    onOpen: openThread,
    decide,
  });

  const renderRow = (row: PresenceRow) => (
    <PresenceRowView
      key={row.key}
      row={row}
      now={now}
      active={rows[activeIndex]?.key === row.key}
      answered={answered.get(row.key) ?? null}
      onHover={() => setActive(rows.indexOf(row))}
      onOpen={openThread}
      onDecide={decide}
    />
  );

  const busyKeys = new Set(rows.map((row) => `${row.environmentId}:${row.threadId}`));
  const tessThreadKey = tess?.coordinatorThreadRef
    ? `${tess.coordinatorThreadRef.environmentId}:${tess.coordinatorThreadRef.threadId}`
    : null;
  const recent = threads
    .filter(
      (thread) =>
        thread.archivedAt === null &&
        isListedThreadLineage(thread.lineage) &&
        `${thread.environmentId}:${thread.id}` !== tessThreadKey &&
        !busyKeys.has(`${thread.environmentId}:${thread.id}`),
    )
    .toSorted((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
    .slice(0, 6);
  const projectName = (environmentId: string, projectId: string) =>
    projects.find((project) => project.environmentId === environmentId && project.id === projectId)
      ?.title ?? null;

  const statusSentence =
    presence.state === "idle" ? (
      gt`Nothing needs you. Everything's quiet.`
    ) : (
      <>
        {presence.needs > 0
          ? gt`${plural(
              { count: presence.needs },
              {
                one: part`${{ count: presence.needs }} thing needs you.`,
                other: part`${{ count: presence.needs }} things need you.`,
              },
            )}`
          : null}
        {presence.needs > 0 && presence.working > 0 ? " " : null}
        {presence.working > 0
          ? gt`${plural(
              { count: presence.working },
              {
                one: part`${{ count: presence.working }} agent is working.`,
                other: part`${{ count: presence.working }} agents are working.`,
              },
            )}`
          : null}
      </>
    );

  const computerUseOn = 5 - Math.min(5, disabledModes.length);
  const voiceOn = voiceWake || voiceSpeak;

  return (
    <div className="tess-stage min-h-full">
      <div className="mx-auto flex w-full max-w-6xl flex-col px-5 pb-10 pt-8 sm:pt-12">
        <div className="flex flex-col items-center">
          <div className="tess-stage-orb-in -mb-2 flex h-[21rem] items-start justify-center sm:h-[23rem]">
            <TessOrb
              phase={tess?.state.phase ?? (presence.state === "needs" ? "thinking" : "idle")}
              needsYou={presence.needs > 0}
              levelRef={tess?.levelRef}
              size={320}
            />
          </div>
          <h1
            className="tess-display-title tess-stagger-in mt-1"
            style={{ "--stagger-index": 1 } as CSSProperties}
          >
            {greeting(gt)}
          </h1>
          <p
            className="tess-stagger-in mt-2 text-center text-muted-foreground"
            style={{ "--stagger-index": 2 } as CSSProperties}
          >
            {statusSentence}
          </p>
          <LiveCaption />
          <TessVoiceStrip variant="home" />
        </div>

        <div
          className={interfaceMode === "dev" ? "grid gap-8 xl:grid-cols-[minmax(0,1fr)_19rem]" : ""}
        >
          <div className="min-w-0">
            <TessBoardHomeCard />
            <ConversationHistory />
            <TessHomeMind />

            {needs.length > 0 ? (
              <HomeSection label={gt`Needs you`}>
                <div
                  tabIndex={0}
                  onKeyDown={onKeyDown}
                  role="listbox"
                  aria-label={gt`Needs you`}
                  className="-mx-1.5 flex flex-col rounded-xl outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
                >
                  {needs.map(renderRow)}
                  <KeyHints hasApprovals={needs.some((row) => row.kind === "approval")} />
                </div>
              </HomeSection>
            ) : null}

            {working.length > 0 ? (
              <HomeSection label={gt`Working now`}>
                <div className="-mx-1.5 flex flex-col">{working.map(renderRow)}</div>
              </HomeSection>
            ) : null}

            {recent.length > 0 ? (
              <HomeSection label={gt`Recent`}>
                <div className="-mx-1.5 flex flex-col">
                  {recent.map((thread) => (
                    <button
                      key={`${thread.environmentId}:${thread.id}`}
                      type="button"
                      onClick={() =>
                        void navigate({
                          to: "/$environmentId/$threadId",
                          params: buildThreadRouteParams(
                            scopeThreadRef(thread.environmentId, thread.id),
                          ),
                        })
                      }
                      className="flex items-center gap-3 rounded-lg px-2.5 py-2 text-left outline-none transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
                    >
                      <span className="flex min-w-0 flex-1 flex-col">
                        <span className="truncate text-sm font-medium text-foreground">
                          {thread.title}
                        </span>
                        <span className="truncate text-xs text-muted-foreground">
                          {projectName(thread.environmentId, thread.projectId)}
                        </span>
                      </span>
                      <span className="shrink-0 text-xs tabular-nums text-muted-foreground/70">
                        <RelativeTime timestamp={thread.updatedAt} />
                      </span>
                    </button>
                  ))}
                </div>
              </HomeSection>
            ) : null}
          </div>
          {interfaceMode === "dev" ? <UnderTheHood /> : null}
        </div>

        <footer
          className="tess-stagger-in mt-12 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-white/60"
          style={{ "--stagger-index": 6 } as CSSProperties}
        >
          <Link to="/settings/tess" hash="switches" className="hover:text-foreground">
            {gt`Computer use: ${{ count: computerUseOn }}/5 on`}
          </Link>
          <Link to="/settings/tess" hash="switches" className="hover:text-foreground">
            {voiceOn ? gt`Voice: on` : gt`Voice: off`}
          </Link>
          <Link to="/settings/tess" className="hover:text-foreground">
            <T>Settings</T>
          </Link>
          <Link to="/intro" className="hover:text-foreground">
            <T>Watch the intro</T>
          </Link>
          <span className="ms-auto">
            <ViewSwitch />
          </span>
        </footer>
      </div>
    </div>
  );
}

function LiveCaption() {
  const tess = useTessVoice();
  const said = tess?.liveCaption.said.trim() ?? "";
  const active = tess?.state.phase === "listening";
  if (!said || !active) return <div className="min-h-16" />;
  return (
    <div
      className="tess-stagger-in mt-5 flex min-h-16 w-full max-w-xl flex-col items-center gap-1 text-center"
      style={{ "--stagger-index": 2 } as CSSProperties}
    >
      <p className="tess-caption-line text-xs uppercase tracking-widest text-tess-lake/80">
        “{said}”
      </p>
    </div>
  );
}

function UnderTheHood() {
  const gt = useGT();
  const tess = useTessVoice();
  const environment = useEnvironment(tess?.tessEnvironmentId ?? null);
  if (!tess) return null;
  return (
    <aside
      className="tess-home-card tess-stagger-in mt-8 h-fit rounded-2xl p-4 xl:mt-10"
      style={{ "--stagger-index": 4 } as CSSProperties}
    >
      <h2 className="text-xs font-medium uppercase tracking-wide text-white/60">{gt`Under the hood`}</h2>
      <dl className="mt-3 flex flex-col gap-3 text-sm">
        <div>
          <dt className="text-xs text-white/45">{gt`Running on`}</dt>
          <dd className="mt-0.5 text-white">{environment?.label ?? gt`This Mac`}</dd>
        </div>
        <div>
          <dt className="text-xs text-white/45">{gt`Mind`}</dt>
          <dd className="mt-0.5 text-white">
            {tess.coordinatorShell?.modelSelection ? gt`Ready` : gt`Not chosen yet`}
          </dd>
        </div>
        <div>
          <dt className="text-xs text-white/45">{gt`Voice`}</dt>
          <dd className="mt-0.5 text-white">
            {tess.ttsStatus?.supported ? gt`Ready` : gt`Not ready`}
          </dd>
        </div>
        <div>
          <dt className="text-xs text-white/45">{gt`Hearing`}</dt>
          <dd className="mt-0.5 text-white">
            {tess.prepared ? gt`On this Mac` : gt`Not connected`}
          </dd>
        </div>
        <div>
          <dt className="text-xs text-white/45">{gt`Last reply`}</dt>
          <dd className="mt-0.5 text-white">{gt`Not measured yet`}</dd>
        </div>
      </dl>
    </aside>
  );
}

function ConversationHistory() {
  const gt = useGT();
  const tess = useTessVoice();
  const entries = (tess?.conversation ?? [])
    .filter((entry) => entry.text.trim().length > 0)
    .slice(-14);
  if (entries.length === 0) return null;
  return (
    <HomeSection label={gt`Conversation`}>
      <div className="tess-home-card max-h-56 overflow-y-auto rounded-2xl px-4 py-3">
        <div className="flex flex-col gap-3">
          {entries.map((entry) => (
            <div key={entry.id} className="grid grid-cols-[3.25rem_minmax(0,1fr)] gap-3 text-sm">
              <span
                className={entry.speaker === "tess" ? "text-tess-ember/90" : "text-tess-lake/85"}
              >
                {entry.speaker === "tess" ? gt`Tess` : gt`You`}
              </span>
              <p className="whitespace-pre-wrap leading-6 text-white/78">
                {entry.text}
                {entry.streaming ? <span className="text-tess-lake">…</span> : null}
              </p>
            </div>
          ))}
        </div>
      </div>
    </HomeSection>
  );
}

function HomeSection(props: { readonly label: string; readonly children: React.ReactNode }) {
  return (
    <section
      className="tess-stagger-in mt-8 flex flex-col gap-1"
      style={{ "--stagger-index": 4 } as CSSProperties}
    >
      <h2 className="px-1 text-xs font-medium uppercase tracking-wide text-white/60">
        {props.label}
      </h2>
      {props.children}
    </section>
  );
}
