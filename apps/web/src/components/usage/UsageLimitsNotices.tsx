import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import type { LimitNoticeEntry, LimitNoticeKind } from "@t3tools/shared/usageLimitsCopy";
import { Link } from "@tanstack/react-router";
import { part, plural, useGT } from "gt-react";
import { useState, type ReactNode } from "react";

import { cn } from "../../lib/utils";
import { providerOverviewLabel } from "../settings/providerOverview.logic";
import {
  moveProviderRowFocus,
  ProviderMachineHeading,
  providerProblemDotClassName,
  type ProviderProblemKind,
  ProviderProblemText,
  ProviderRowTrigger,
} from "../settings/ProviderRow";
import { PROVIDER_STATUS_STYLES } from "../settings/providerStatus";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel } from "../ui/collapsible";
import { groupLimitNotices, type LimitNoticeGroup } from "./UsageLimitsNotices.logic";

type NoticeAction = (entry: LimitNoticeEntry) => void | Promise<unknown>;

const PROBLEM_KIND: Record<LimitNoticeKind, ProviderProblemKind | null> = {
  failedToRun: "error",
  signedOut: "signedOut",
  installMissing: "notInstalled",
  notSetUp: "notSetUp",
  informational: null,
};

// A note is not a problem, so it gets the quiet dot rather than the ready one.
const noticeDot = (kind: ProviderProblemKind | null) =>
  kind === null ? PROVIDER_STATUS_STYLES.disabled.dot : providerProblemDotClassName(kind);

const canSync = (entry: LimitNoticeEntry) => entry.kind === "signedOut" && entry.syncCovered;
const canRetry = (entry: LimitNoticeEntry) =>
  entry.kind === "failedToRun" && entry.instanceId !== undefined;

/**
 * Usage's provider problems, one row per provider across machines. Each row leads with its most
 * urgent problem and that machine's fix; expanding it shows every machine and account with its own.
 */
export function LimitNotices({
  entries,
  onRequestSync,
  onRequestRetry,
}: {
  readonly entries: readonly LimitNoticeEntry[];
  readonly onRequestSync?: NoticeAction | undefined;
  readonly onRequestRetry?: NoticeAction | undefined;
}) {
  const gt = useGT();
  const [openChoices, setOpenChoices] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set());
  const { urgent, quiet, quietMachines } = groupLimitNotices(entries);
  if (urgent.length === 0 && quiet.length === 0) return null;

  // Keyed by the notice line, so the row's lead button and its detail line share one busy state.
  const run = (entry: LimitNoticeEntry, action: NoticeAction | undefined) => {
    if (action === undefined || pending.has(entry.text)) return;
    setPending((previous) => new Set(previous).add(entry.text));
    void Promise.resolve(action(entry)).finally(() =>
      setPending((previous) => {
        const next = new Set(previous);
        next.delete(entry.text);
        return next;
      }),
    );
  };
  const fixFor = (entry: LimitNoticeEntry) => {
    const busy = pending.has(entry.text);
    if (canSync(entry)) {
      return (
        <Button
          type="button"
          size="xs"
          variant="outline"
          disabled={onRequestSync === undefined || busy}
          aria-busy={busy || undefined}
          onClick={() => run(entry, onRequestSync)}
        >
          {busy ? gt`Syncing…` : gt`Sync sign-in`}
        </Button>
      );
    }
    if (canRetry(entry)) {
      return (
        <Button
          type="button"
          size="xs"
          variant="outline"
          disabled={onRequestRetry === undefined || busy}
          aria-busy={busy || undefined}
          onClick={() => run(entry, onRequestRetry)}
        >
          {gt`Retry`}
        </Button>
      );
    }
    return null;
  };
  const renderGroup = (group: LimitNoticeGroup) => (
    <NoticeGroupRow
      key={group.key}
      group={group}
      open={openChoices.get(group.key) ?? false}
      onOpenChange={(open) => setOpenChoices((previous) => new Map(previous).set(group.key, open))}
      fixFor={fixFor}
    />
  );

  return (
    <div className="flex flex-col gap-2">
      {urgent.length > 0 ? (
        <div
          role="alert"
          className="divide-y divide-border/50 overflow-hidden rounded-xl border"
          onKeyDown={moveProviderRowFocus}
        >
          {urgent.map(renderGroup)}
        </div>
      ) : null}
      {quiet.length > 0 ? (
        <details className="text-xs text-muted-foreground">
          <summary className="cursor-pointer">
            {gt`${plural({ count: quietMachines }, { one: part`Provider setup · ${{ count: quietMachines }} machine`, other: part`Provider setup · ${{ count: quietMachines }} machines` })}`}
          </summary>
          <div
            className="mt-2 divide-y divide-border/50 overflow-hidden rounded-xl border"
            onKeyDown={moveProviderRowFocus}
          >
            {quiet.map(renderGroup)}
          </div>
        </details>
      ) : null}
    </div>
  );
}

function ProviderSetupLink({ entry }: { readonly entry: LimitNoticeEntry }) {
  const gt = useGT();
  return (
    <Button
      type="button"
      size="xs"
      variant="ghost-muted"
      render={
        <Link
          to="/settings/providers"
          search={{
            environmentId: EnvironmentId.make(entry.environmentId),
            ...(entry.instanceId === undefined
              ? {}
              : { instanceId: ProviderInstanceId.make(entry.instanceId) }),
          }}
        />
      }
    >
      {gt`Provider settings`}
    </Button>
  );
}

function NoticeGroupRow({
  group,
  open,
  onOpenChange,
  fixFor,
}: {
  readonly group: LimitNoticeGroup;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly fixFor: (entry: LimitNoticeEntry) => ReactNode;
}) {
  const gt = useGT();
  const kind = PROBLEM_KIND[group.primary.kind];
  const leadFix =
    fixFor(group.primary) ??
    (!open &&
    group.machines.length === 1 &&
    group.machines[0]?.entries.length === 1 &&
    group.primary.instanceId ? (
      <ProviderSetupLink entry={group.primary} />
    ) : null);
  return (
    <Collapsible open={open} onOpenChange={onOpenChange}>
      <div className="flex min-w-0 items-center">
        <ProviderRowTrigger
          driver={group.driver}
          label={group.label}
          open={open}
          dotClassName={noticeDot(kind)}
          detail={
            kind === null ? (
              <span className="truncate">
                {group.primary.environmentLabel} · {group.primary.message}
              </span>
            ) : (
              <ProviderProblemText
                machine={group.primary.environmentLabel}
                kind={kind}
                more={group.more}
              />
            )
          }
        />
        {leadFix ? <span className="shrink-0 pe-3 sm:pe-4">{leadFix}</span> : null}
      </div>
      <CollapsiblePanel animate={false}>
        <div className="space-y-3 pb-3 ps-9 pe-3 text-sm sm:pe-4">
          {group.machines.map((machine) => (
            <div key={machine.environmentId} className="min-w-0 space-y-1">
              <ProviderMachineHeading
                environmentId={EnvironmentId.make(machine.environmentId)}
                label={machine.label}
              />
              {machine.entries.map((entry) => {
                const entryKind = PROBLEM_KIND[entry.kind];
                return (
                  <div
                    key={entry.text}
                    className="flex flex-wrap items-start justify-between gap-2 ps-2 text-xs"
                  >
                    <span className="flex min-w-0 flex-1 basis-48 items-start gap-2">
                      <span
                        aria-hidden
                        className={cn(
                          "mt-1.5 size-1.5 shrink-0 rounded-full",
                          noticeDot(entryKind),
                        )}
                      />
                      <span className="min-w-0 break-words text-muted-foreground">
                        <span className="text-foreground">
                          {providerOverviewLabel(entry.subject)}
                        </span>
                        : {entry.message}
                      </span>
                    </span>
                    <span className="flex max-w-full flex-wrap items-center justify-end gap-1.5">
                      {fixFor(entry)}
                      <ProviderSetupLink entry={entry} />
                    </span>
                  </div>
                );
              })}
            </div>
          ))}
          {group.syncCovered ? (
            <Button
              type="button"
              size="xs"
              variant="ghost-muted"
              render={<Link to="/settings/connections" hash="linked-environments" />}
            >
              {gt`Linked machines`}
            </Button>
          ) : null}
        </div>
      </CollapsiblePanel>
    </Collapsible>
  );
}
