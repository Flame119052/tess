import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import {
  decideTessRsiProposal,
  getTessDream,
  getTessDreamSettings,
  getTessRsiApprovalPage,
  getTessRuntimeStatus,
  listTessDreams,
  rollbackTessRsiProposal,
} from "@t3tools/client-runtime/tess-runtime";
import {
  AuthOrchestrationOperateScope,
  type TessDreamControlState,
  type TessDreamJournal,
  type TessDreamSummary,
  type TessRsiApprovalPage,
  type TessRsiProposalStatus,
  type TessRuntimeStatus,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { part, plural, useGT } from "gt-react";
import { useEffect, useState, type CSSProperties } from "react";

import { useStableCallback } from "../../hooks/useStableCallback";
import { getFormattingLocale } from "../../i18n/runtime";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { useEnvironmentScope, usePreparedConnection } from "../../state/session";
import { RelativeTime } from "../RelativeTime";
import { Button } from "../ui/button";
import {
  latestDream,
  nextDream,
  proposalActions,
  sessionActivity,
  summarizeDream,
  visibleProposals,
  type TessHomeProposalAction,
} from "./TessHomeMindLogic";

type MindData = {
  readonly status: TessRuntimeStatus | null;
  readonly control: TessDreamControlState | null;
  readonly dreams: ReadonlyArray<TessDreamSummary>;
  readonly lastDream: TessDreamJournal | null;
  readonly proposals: TessRsiApprovalPage | null;
};

const blockLabelClass = "text-xs font-medium uppercase tracking-wide text-white/45";

/**
 * Tess's mind on Home: what she is doing this session, her dreams, and the changes she
 * suggests for herself — each waiting change can be approved or turned down, and each
 * change in use can be undone. Everything here is read from the server and re-read after
 * a decision, so what is on screen is the state Tess is actually in.
 */
export function TessHomeMind() {
  const gt = useGT();
  const environmentId = usePrimaryEnvironmentId();
  const prepared = Option.getOrNull(usePreparedConnection(environmentId));
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const [data, setData] = useState<MindData | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const reload = useStableCallback(async (connection: PreparedConnection) => {
    const [status, control, dreamsResult, proposals] = await Promise.all([
      getTessRuntimeStatus(connection).catch(() => null),
      getTessDreamSettings(connection).catch(() => null),
      listTessDreams(connection)
        .then((result) => result.dreams)
        .catch(() => null),
      getTessRsiApprovalPage(connection).catch(() => null),
    ]);
    const dreams = dreamsResult ?? [];
    const latest = latestDream(dreams);
    const lastDream =
      latest === null
        ? null
        : await getTessDream(connection, latest.id)
            .then((result) => result.dream)
            .catch(() => null);
    const next: MindData = { status, control, dreams, lastDream, proposals };
    setData((previous) =>
      previous === null
        ? next
        : {
            status: next.status ?? previous.status,
            control: next.control ?? previous.control,
            dreams: next.dreams.length > 0 ? next.dreams : previous.dreams,
            lastDream: next.lastDream ?? previous.lastDream,
            proposals: next.proposals ?? previous.proposals,
          },
    );
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches Tess's mind from the server when the connection changes
  useEffect(() => {
    if (prepared !== null) void reload(prepared);
  }, [prepared, reload]);

  const actOnProposal = (proposalId: string, action: TessHomeProposalAction) => {
    if (prepared === null) return;
    setBusyId(proposalId);
    setNotice(null);
    setError(null);
    const work =
      action === "approve"
        ? decideTessRsiProposal(prepared, { proposalId, approved: true })
        : action === "turn-down"
          ? decideTessRsiProposal(prepared, { proposalId, approved: false })
          : rollbackTessRsiProposal(prepared, { proposalId });
    void work
      .then(() => {
        setNotice(
          action === "approve"
            ? gt`Approved. Tess is using this change now.`
            : action === "undo"
              ? gt`Undone. Tess is back to how she was.`
              : gt`Turned down. Tess won't use this change.`,
        );
        return reload(prepared);
      })
      .catch(() => setError(gt`Tess could not do that just now. Please try again.`))
      .finally(() => setBusyId(null));
  };

  const activity = data?.status
    ? sessionActivity({
        waitingApprovals: data.status.pendingConfirmations.length,
        working: data.status.activeTurnId !== null,
        sessionState: data.status.session.state,
        messages: data.status.messageCount,
        ready: data.status.enabled && data.status.configured,
      })
    : null;
  const sessionSentence =
    activity === null
      ? gt`Tess's session isn't available right now.`
      : activity.kind === "working"
        ? gt`Tess is working on what you just asked.`
        : activity.kind === "waiting-for-approval"
          ? gt`Tess is paused: ${plural(
              { count: activity.count },
              {
                one: part`${{ count: activity.count }} approval is waiting for you.`,
                other: part`${{ count: activity.count }} approvals are waiting for you.`,
              },
            )}`
          : activity.kind === "wrapping-up"
            ? gt`Tess is about to close this session. She'll dream after.`
            : activity.kind === "in-session"
              ? activity.messages > 0
                ? gt`Tess is in this session: ${plural(
                    { count: activity.messages },
                    {
                      one: part`${{ count: activity.messages }} message so far.`,
                      other: part`${{ count: activity.messages }} messages so far.`,
                    },
                  )}`
                : gt`This session is open. Tess is ready when you are.`
              : activity.kind === "ready"
                ? gt`No session is open. Tess is ready when you are.`
                : gt`Tess's voice isn't set up on this computer yet.`;

  const latest = data ? latestDream(data.dreams) : null;
  const dreamSummary = data?.lastDream ? summarizeDream(data.lastDream) : null;
  const upcoming = data?.control ? nextDream(data.control, Date.now()) : null;
  const nextDreamSentence =
    upcoming === null
      ? gt`Tess's dreams aren't available right now.`
      : upcoming.kind === "off"
        ? gt`Dreams are off.`
        : upcoming.kind === "running"
          ? gt`Tess is dreaming right now.`
          : upcoming.kind === "after"
            ? gt`Next dream: after ${{
                date: new Date(upcoming.at).toLocaleString(getFormattingLocale(), {
                  weekday: "short",
                  day: "numeric",
                  month: "short",
                  hour: "numeric",
                  minute: "2-digit",
                }),
              }}, while you're away.`
            : gt`Next dream: while you're away, when Tess is idle.`;
  const dreamCounts = dreamSummary
    ? [
        dreamSummary.kept > 0 ? gt`${{ count: dreamSummary.kept }} kept` : null,
        dreamSummary.waiting > 0 ? gt`${{ count: dreamSummary.waiting }} waiting for you` : null,
        dreamSummary.turnedDown > 0 ? gt`${{ count: dreamSummary.turnedDown }} turned down` : null,
        dreamSummary.undone > 0 ? gt`${{ count: dreamSummary.undone }} undone` : null,
      ]
        .filter((line) => line !== null)
        .join(" · ")
    : "";

  const proposalStateLabels: Record<TessRsiProposalStatus, string> = {
    pending: gt`Waiting for you`,
    approved: gt`Approved`,
    rejected: gt`Turned down`,
    applied: gt`In use`,
    rolled_back: gt`Undone`,
  };
  const proposals = data?.proposals ? visibleProposals(data.proposals) : null;

  return (
    <section
      className="tess-stagger-in mt-8 flex flex-col gap-1"
      style={{ "--stagger-index": 4 } as CSSProperties}
    >
      <div className="flex items-center justify-between px-1">
        <h2 className="text-xs font-medium uppercase tracking-wide text-white/60">
          {gt`Tess's mind`}
        </h2>
        {prepared === null ? null : (
          <Button
            size="xs"
            variant="ghost"
            disabled={busyId !== null}
            onClick={() => void reload(prepared)}
          >
            {gt`Refresh`}
          </Button>
        )}
      </div>
      <div className="tess-home-card rounded-2xl px-4 py-3">
        {prepared === null ? (
          <p className="text-sm text-white/70">
            {gt`Connect to your computer to see what Tess is thinking.`}
          </p>
        ) : data === null ? (
          <p className="text-sm text-white/70">{gt`Looking at Tess's mind…`}</p>
        ) : (
          <div className="flex flex-col gap-4 text-sm">
            <div>
              <p className={blockLabelClass}>{gt`This session`}</p>
              <p className="mt-1 text-white/85">{sessionSentence}</p>
            </div>
            <div>
              <p className={blockLabelClass}>{gt`Dreams`}</p>
              {latest === null ? (
                <p className="mt-1 text-white/85">{gt`She hasn't dreamed yet.`}</p>
              ) : (
                <>
                  <p className="mt-1 text-white/85">
                    {gt`Last dreamed`}{" "}
                    <RelativeTime timestamp={new Date(latest.created).toISOString()} />
                  </p>
                  {dreamSummary?.headline ? (
                    <p className="mt-0.5 text-white/60">“{dreamSummary.headline}”</p>
                  ) : null}
                  {dreamCounts.length > 0 ? (
                    <p className="mt-0.5 text-white/45">{dreamCounts}</p>
                  ) : null}
                </>
              )}
              <p className="mt-0.5 text-white/60">{nextDreamSentence}</p>
            </div>
            <div>
              <p className={blockLabelClass}>{gt`Improvements Tess suggests`}</p>
              {proposals === null ? (
                <p className="mt-1 text-white/70">
                  {gt`Tess's suggestions aren't available right now.`}
                </p>
              ) : proposals.length === 0 ? (
                <p className="mt-1 text-white/70">
                  {gt`Nothing waiting for you. Tess hasn't suggested a change.`}
                </p>
              ) : (
                <>
                  {data.proposals?.killSwitchEngaged ? (
                    <p className="mt-1 text-white/60">
                      {gt`Improvements are paused. Tess won't try anything new until they're turned back on in Settings.`}
                    </p>
                  ) : null}
                  {!canOperate ? (
                    <p className="mt-1 text-white/60">
                      {gt`You need permission to approve or undo changes here.`}
                    </p>
                  ) : null}
                  <div className="mt-2 flex flex-col gap-2">
                    {proposals.map((proposal) => {
                      const actions = proposalActions(proposal.status);
                      return (
                        <div
                          key={proposal.id}
                          className="rounded-xl border border-white/10 bg-white/[0.03] px-3 py-2.5"
                        >
                          <div className="flex items-start justify-between gap-3">
                            <p className="font-medium text-white">{proposal.title}</p>
                            <span className="shrink-0 rounded-full border border-white/15 px-2 py-0.5 text-[11px] text-white/65">
                              {proposalStateLabels[proposal.status]}
                            </span>
                          </div>
                          {proposal.summary ? (
                            <p className="mt-0.5 text-xs leading-5 text-white/60">
                              {proposal.summary}
                            </p>
                          ) : null}
                          {canOperate && actions.length > 0 ? (
                            <div className="mt-2 flex flex-wrap justify-end gap-2">
                              {actions.map((action) =>
                                action === "approve" ? (
                                  <Button
                                    key={action}
                                    size="sm"
                                    disabled={busyId !== null}
                                    onClick={() => actOnProposal(proposal.id, action)}
                                  >
                                    {gt`Approve`}
                                  </Button>
                                ) : action === "undo" ? (
                                  <Button
                                    key={action}
                                    size="sm"
                                    variant="outline"
                                    disabled={busyId !== null}
                                    onClick={() => actOnProposal(proposal.id, action)}
                                  >
                                    {gt`Undo`}
                                  </Button>
                                ) : (
                                  <Button
                                    key={action}
                                    size="sm"
                                    variant="ghost-destructive"
                                    disabled={busyId !== null}
                                    onClick={() => actOnProposal(proposal.id, action)}
                                  >
                                    {gt`Turn down`}
                                  </Button>
                                ),
                              )}
                            </div>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                </>
              )}
              {notice ? <p className="mt-2 text-tess-lake/90">{notice}</p> : null}
              {error ? (
                <p role="alert" className="mt-2 text-red-200/90">
                  {error}
                </p>
              ) : null}
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
