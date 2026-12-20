import { useAtomValue } from "@effect/atom-react";
import {
  defaultInstanceIdForDriver,
  type EnvironmentId,
  type ProviderDriverKind,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import {
  collectLimitAccounts,
  collectLimitPools,
  visibleLimitWindows,
  displayLimitWindows,
  usageLimitDisplayPercent,
} from "@t3tools/shared/usageLimits";
import { collectLimitNoticeEntries } from "@t3tools/shared/usageLimitsCopy";
import { Link } from "@tanstack/react-router";
import { ChevronRightIcon, PlusIcon, SearchIcon } from "lucide-react";
import { T, part, plural, useGT, useMessages } from "gt-react";
import { useRef, useState } from "react";

import { useClientSettings, usePrimarySettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { environmentIdsKey } from "../../state/environmentAtomList";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { providerSyncStatusListsAtom } from "../../state/peerLinks";
import { environmentPresentations } from "../../state/presentation";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import {
  useProviderSignInSync,
  useProviderSignInSyncPending,
} from "../usage/useProviderSignInSync";
import { providerSignInSharingSettingsRoute } from "../usage/useProviderSignInSync.logic";
import {
  buildProviderOverview,
  type ProviderAccountState,
  type ProviderOverviewAccount,
  type ProviderOverviewGroup,
  type ProviderOverviewMachine,
  type UnusedProvider,
} from "./providerOverview.logic";
import { providerClients } from "./providerDriverMeta";
import {
  moveProviderRowFocus,
  ProviderMachineHeading,
  providerProblemDotClassName,
  ProviderProblemText,
  ProviderRowTrigger,
} from "./ProviderRow";
import { getProviderSummary, PROVIDER_STATUS_STYLES } from "./providerStatus";

const STATE_DOT: Record<ProviderAccountState, string> = {
  ready: PROVIDER_STATUS_STYLES.ready.dot,
  signedOut: PROVIDER_STATUS_STYLES.warning.dot,
  notInstalled: PROVIDER_STATUS_STYLES.warning.dot,
  warning: PROVIDER_STATUS_STYLES.warning.dot,
  error: PROVIDER_STATUS_STYLES.error.dot,
  disabled: PROVIDER_STATUS_STYLES.disabled.dot,
  checking: PROVIDER_STATUS_STYLES.neutral.dot,
};

interface ProviderOverviewSelection {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId | null;
}

function syncKey(environmentId: string, instanceId: string) {
  return `${environmentId}\u0000${instanceId}`;
}

function matches(query: string, ...values: ReadonlyArray<string>) {
  return values.some((value) => value.toLocaleLowerCase().includes(query));
}

function isTurnedOff(group: ProviderOverviewGroup) {
  return group.activeMachines === 0 && group.problem === null;
}

function accountOn(
  group: ProviderOverviewGroup,
  selected: ProviderOverviewSelection | null,
): ProviderOverviewAccount | null {
  if (selected === null) return null;
  const machine = group.machines.find(
    (candidate) =>
      candidate.environmentId === selected.environmentId && candidate.state !== "notPresent",
  );
  return (
    machine?.accounts.find((account) => account.active && account.state === "ready") ??
    machine?.accounts.find((account) => account.active) ??
    machine?.accounts[0] ??
    null
  );
}

/**
 * Lives above the machine's settings, which remount when another machine is chosen, so the
 * search, open rows and focus survive that switch.
 */
export function useProviderOverviewState() {
  const [query, setQuery] = useState("");
  const [openChoices, setOpenChoices] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  const focusRequested = useRef(false);
  return {
    query,
    setQuery,
    openChoices,
    setOpen: (key: string, open: boolean) =>
      setOpenChoices((previous) => new Map(previous).set(key, open)),
    /** Back to the default: open only while it holds the selected account. */
    forgetOpen: (key: string) =>
      setOpenChoices((previous) => {
        if (!previous.has(key)) return previous;
        const next = new Map(previous);
        next.delete(key);
        return next;
      }),
    /** Focus the chosen account once the list remounts for its machine. */
    requestSelectionFocus: () => {
      focusRequested.current = true;
    },
    focusSelectionIfRequested: (element: HTMLElement | null) => {
      if (element === null || !focusRequested.current) return;
      focusRequested.current = false;
      element.focus();
    },
  };
}

export type ProviderOverviewState = ReturnType<typeof useProviderOverviewState>;

export function ProviderOverview({
  state,
  environmentIds,
  selected,
  onSelect,
  onAddProvider,
  onRemoveOnMachine,
  canAddProvider,
}: {
  readonly state: ProviderOverviewState;
  /** Machines in display order. */
  readonly environmentIds: readonly EnvironmentId[];
  readonly selected: ProviderOverviewSelection | null;
  readonly onSelect: (environmentId: EnvironmentId, instanceId: ProviderInstanceId) => void;
  readonly onAddProvider: (driver?: ProviderDriverKind, environmentId?: EnvironmentId) => void;
  /** Opens the removal flow on a machine other than the main home. */
  readonly onRemoveOnMachine: (
    environmentId: EnvironmentId,
    environmentLabel: string,
    instanceId: ProviderInstanceId,
    displayName: string,
  ) => void;
  readonly canAddProvider: boolean;
}) {
  const m = useMessages();
  const homeEnvironmentId = usePrimaryEnvironmentId() ?? undefined;
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const visibility = usePrimarySettings((settings) => settings.usageLimitWindowVisibility);
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const syncStatusLists = useAtomValue(
    providerSyncStatusListsAtom(environmentIdsKey(environmentIds)),
  );
  const syncStatusByEnvironment = new Map(
    environmentIds.map((environmentId, index) => {
      const status = syncStatusLists[index];
      return [
        environmentId,
        status?._tag === "Success" ? status.value.providers : ([] as const),
      ] as const;
    }),
  );
  const [now] = useState(() => Date.now());
  const syncSignIn = useProviderSignInSync();

  const shown = new Map(
    environmentIds.flatMap((environmentId) => {
      const presentation = presentations.get(environmentId);
      return presentation ? [[environmentId, presentation] as const] : [];
    }),
  );
  const usage = new Map<ProviderDriverKind, Array<{ label: string; remainingPercent: number }>>();
  for (const pool of collectLimitPools(collectLimitAccounts(shown), now)) {
    usage.set(
      pool.driver,
      visibleLimitWindows(pool.driver, displayLimitWindows(pool), visibility).map((window) => ({
        label: window.label,
        remainingPercent: window.remainingPercent,
      })),
    );
  }
  // Offer sync exactly where Usage does, so both pages agree on which sign-ins can be copied.
  const syncable = new Set(
    collectLimitNoticeEntries(shown, m).flatMap((entry) =>
      entry.kind === "signedOut" && entry.syncCovered && entry.instanceId !== undefined
        ? [syncKey(entry.environmentId, entry.instanceId)]
        : [],
    ),
  );
  const overview = buildProviderOverview({
    ...(homeEnvironmentId ? { homeEnvironmentId } : {}),
    machines: [...shown].map(([environmentId, presentation]) => ({
      environmentId,
      label: presentation.entry.target.label,
      connected:
        presentation.connection.phase === "connected" && presentation.serverConfig !== null,
      providers: presentation.serverConfig?.providers ?? [],
      instances: presentation.serverConfig?.settings.providerInstances ?? {},
      removedInstanceIds: presentation.serverConfig?.settings.removedProviderInstanceIds ?? [],
      credentialSync: syncStatusByEnvironment.get(environmentId) ?? [],
    })),
    usage,
  });
  const homeRemovedInstanceIds =
    (homeEnvironmentId === undefined
      ? undefined
      : shown.get(homeEnvironmentId)?.serverConfig?.settings.removedProviderInstanceIds) ?? [];
  return (
    <ProviderOverviewList
      state={state}
      overview={overview}
      fallbackEnvironmentId={environmentIds[0]}
      homeEnvironmentId={homeEnvironmentId}
      homeRemovedInstanceIds={homeRemovedInstanceIds}
      selected={selected}
      onSelect={onSelect}
      onAddProvider={onAddProvider}
      onRemoveOnMachine={onRemoveOnMachine}
      canAddProvider={canAddProvider}
      showUsed={showUsed}
      canSyncSignIn={(account) => syncable.has(syncKey(account.environmentId, account.instanceId))}
      onSyncSignIn={(account) =>
        void syncSignIn({
          environmentId: account.environmentId,
          instanceId: account.instanceId,
          driver: account.driver,
        })
      }
    />
  );
}

/** The list itself, fed with a built overview so it renders without the app's stores. */
export function ProviderOverviewList({
  state,
  overview,
  fallbackEnvironmentId,
  homeEnvironmentId,
  homeRemovedInstanceIds = [],
  selected,
  onSelect,
  onAddProvider,
  onRemoveOnMachine,
  canAddProvider,
  showUsed,
  canSyncSignIn,
  onSyncSignIn,
}: {
  readonly state: ProviderOverviewState;
  readonly overview: ReturnType<typeof buildProviderOverview>;
  /** Where an unused provider is added when nothing is selected. */
  readonly fallbackEnvironmentId: EnvironmentId | undefined;
  /** The main home where "Add here" acts. */
  readonly homeEnvironmentId: EnvironmentId | undefined;
  /** Default ids the home deleted, so "Add here" opens Add provider instead of an empty slot. */
  readonly homeRemovedInstanceIds?: ReadonlyArray<ProviderInstanceId>;
  readonly selected: ProviderOverviewSelection | null;
  readonly onSelect: (environmentId: EnvironmentId, instanceId: ProviderInstanceId) => void;
  readonly onAddProvider: (driver?: ProviderDriverKind, environmentId?: EnvironmentId) => void;
  readonly onRemoveOnMachine: (
    environmentId: EnvironmentId,
    environmentLabel: string,
    instanceId: ProviderInstanceId,
    displayName: string,
  ) => void;
  readonly canAddProvider: boolean;
  readonly showUsed: boolean;
  readonly canSyncSignIn: (account: ProviderOverviewAccount) => boolean;
  readonly onSyncSignIn: (account: ProviderOverviewAccount) => void;
}) {
  const gt = useGT();
  const { query, setQuery, openChoices, setOpen, forgetOpen } = state;
  const [showTurnedOff, setShowTurnedOff] = useState(false);
  const needle = query.trim().toLocaleLowerCase();
  const groups = needle
    ? overview.groups.filter((group) =>
        matches(
          needle,
          group.label,
          ...group.machines.flatMap((machine) => [
            machine.label,
            ...machine.accounts.map((account) => account.label),
          ]),
        ),
      )
    : overview.groups;
  const unused = needle ? overview.unused.filter((entry) => matches(needle, entry.label)) : [];
  const addEnvironmentId =
    selected?.environmentId ??
    overview.groups[0]?.machines.find((machine) => machine.state !== "offline")?.environmentId ??
    fallbackEnvironmentId;
  const selectedGroupKey =
    selected === null
      ? null
      : (overview.groups.find((group) =>
          group.machines.some(
            (machine) =>
              machine.environmentId === selected.environmentId &&
              machine.accounts.some((account) => account.instanceId === selected.instanceId),
          ),
        )?.key ?? null);
  const isExpanded = (key: string) => openChoices.get(key) ?? key === selectedGroupKey;

  const inUse = groups.filter((group) => !isTurnedOff(group));
  const turnedOff = groups.filter(isTurnedOff);
  const renderRow = (group: ProviderOverviewGroup) => (
    <ProviderOverviewRow
      key={group.key}
      group={group}
      homeEnvironmentId={homeEnvironmentId}
      homeRemovedInstanceIds={homeRemovedInstanceIds}
      open={isExpanded(group.key)}
      onOpenChange={(open) => {
        setOpen(group.key, open);
        // Opening a provider shows it, but never moves the page to another machine.
        const account = open && group.key !== selectedGroupKey ? accountOn(group, selected) : null;
        if (account === null) return;
        // Switching folds the provider left behind, so the list does not grow with every visit.
        if (selectedGroupKey !== null) forgetOpen(selectedGroupKey);
        onSelect(account.environmentId, account.instanceId);
      }}
      isSelectedGroup={group.key === selectedGroupKey}
      selected={selected}
      selectedRef={state.focusSelectionIfRequested}
      showUsed={showUsed}
      canSyncSignIn={canSyncSignIn}
      onSelect={onSelect}
      onSyncSignIn={onSyncSignIn}
      onSetUp={(environmentId) => onSelect(environmentId, defaultInstanceIdForDriver(group.driver))}
      onAddProvider={onAddProvider}
      onRemoveOnMachine={onRemoveOnMachine}
    />
  );

  const addUnused = (entry: UnusedProvider) => {
    if (entry.hasDefaultInstance && addEnvironmentId !== undefined) {
      setQuery("");
      onSelect(addEnvironmentId, defaultInstanceIdForDriver(entry.driver));
      return;
    }
    onAddProvider(entry.driver, addEnvironmentId);
  };

  return (
    <div className="flex min-w-0 flex-col">
      <div className="border-b border-border/50 px-3 py-2 sm:px-4">
        <InputGroup className="w-full">
          <InputGroupAddon>
            <SearchIcon />
          </InputGroupAddon>
          <InputGroupInput
            type="search"
            aria-label={gt`Search providers`}
            placeholder={gt`Search providers`}
            value={query}
            onChange={(event) => setQuery(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key !== "Escape" || query === "" || event.nativeEvent.isComposing) return;
              event.preventDefault();
              event.stopPropagation();
              setQuery("");
            }}
          />
        </InputGroup>
      </div>
      <div className="divide-y divide-border/50" onKeyDown={moveProviderRowFocus}>
        {inUse.map(renderRow)}
        {turnedOff.length > 0 ? (
          // Folded unless it holds the open provider or a search hit, so off providers don't crowd the list.
          <Collapsible
            open={
              showTurnedOff ||
              needle !== "" ||
              turnedOff.some((group) => group.key === selectedGroupKey)
            }
            onOpenChange={setShowTurnedOff}
          >
            <CollapsibleTrigger
              className="group flex w-full cursor-pointer items-center gap-1.5 px-3 pt-3 pb-1 text-left text-xs font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:text-foreground sm:px-4"
              data-provider-row-trigger
            >
              <ChevronRightIcon
                className="size-3 shrink-0 transition-transform duration-150 group-data-panel-open:rotate-90 motion-reduce:transition-none"
                aria-hidden
              />
              {gt`Turned off (${{ count: turnedOff.length }})`}
            </CollapsibleTrigger>
            <CollapsiblePanel animate={false}>{turnedOff.map(renderRow)}</CollapsiblePanel>
          </Collapsible>
        ) : null}
        {needle && groups.length === 0 && unused.length === 0 ? (
          <p className="px-3 py-3 text-sm text-muted-foreground sm:px-4">
            <T>No providers match your search.</T>
          </p>
        ) : null}
        {canAddProvider
          ? unused.map((entry) => (
              <button
                key={entry.driver}
                type="button"
                data-provider-row-trigger
                className="flex w-full cursor-pointer items-center gap-3 px-3 py-2.5 text-left text-sm text-muted-foreground outline-none hover:bg-muted/25 hover:text-foreground focus-visible:bg-muted/25 focus-visible:text-foreground sm:px-4"
                onClick={() => addUnused(entry)}
              >
                <ProviderInstanceIcon
                  driverKind={entry.driver}
                  displayName={entry.label}
                  className="size-5"
                  iconClassName="size-4 opacity-70"
                />
                <span className="min-w-0 flex-1 truncate">{entry.label}</span>
                <span className="inline-flex items-center gap-1 text-xs">
                  <PlusIcon className="size-3.5" aria-hidden />
                  <T>Add provider</T>
                </span>
              </button>
            ))
          : null}
      </div>
    </div>
  );
}

function ProviderOverviewRow({
  group,
  homeEnvironmentId,
  homeRemovedInstanceIds,
  open,
  onOpenChange,
  isSelectedGroup,
  selected,
  selectedRef,
  showUsed,
  canSyncSignIn,
  onSelect,
  onSyncSignIn,
  onSetUp,
  onAddProvider,
  onRemoveOnMachine,
}: {
  readonly group: ProviderOverviewGroup;
  readonly homeEnvironmentId: EnvironmentId | undefined;
  readonly homeRemovedInstanceIds: ReadonlyArray<ProviderInstanceId>;
  readonly showUsed: boolean;
  readonly canSyncSignIn: (account: ProviderOverviewAccount) => boolean;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly isSelectedGroup: boolean;
  readonly selected: ProviderOverviewSelection | null;
  readonly selectedRef: (element: HTMLElement | null) => void;
  readonly onSelect: (environmentId: EnvironmentId, instanceId: ProviderInstanceId) => void;
  readonly onSyncSignIn: (account: ProviderOverviewAccount) => void;
  readonly onSetUp: (environmentId: EnvironmentId) => void;
  readonly onAddProvider: (driver?: ProviderDriverKind, environmentId?: EnvironmentId) => void;
  readonly onRemoveOnMachine: (
    environmentId: EnvironmentId,
    environmentLabel: string,
    instanceId: ProviderInstanceId,
    displayName: string,
  ) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const turnedOff = isTurnedOff(group);
  const onlyOnMachine = group.onlyOn.length === 1 ? group.onlyOn[0] : undefined;
  const onlyOnAccounts = onlyOnMachine?.accounts ?? [];
  const addHere = () => {
    const defaultId = defaultInstanceIdForDriver(group.driver);
    const canRestoreDefault =
      providerClients.get(group.driver)?.hasDefaultInstance !== false &&
      homeEnvironmentId !== undefined &&
      !homeRemovedInstanceIds.includes(defaultId);
    if (canRestoreDefault) {
      onSetUp(homeEnvironmentId);
      return;
    }
    // A deleted default slot stays hidden until Add provider brings it back.
    onAddProvider(group.driver, homeEnvironmentId);
  };
  const machine = group.machines.length === 1 ? group.machines[0] : undefined;
  const account = machine?.accounts.length === 1 ? machine.accounts[0] : undefined;
  const count = machine?.accounts.length ?? 0;
  const active =
    machine?.state === "connected" ? machine.accounts.filter((item) => item.active) : [];
  const ready = active.filter((item) => item.state === "ready").length;
  const partiallyReady = ready > 0 && ready < active.length;
  const direct =
    account &&
    machine?.state === "connected" &&
    machine.environmentId === selected?.environmentId &&
    account.label === group.label
      ? {
          selected: isSelectedGroup,
          selectedRef,
          select: () => onOpenChange(true),
        }
      : undefined;
  const row = (
    <ProviderRowTrigger
      driver={group.driver}
      label={group.label}
      acpRegistryAgentId={
        group.driver === "acpRegistry" ? group.key.slice("acpRegistry:".length) : undefined
      }
      direct={direct}
      open={open}
      dotClassName={
        partiallyReady && group.problem?.kind !== "error"
          ? STATE_DOT.ready
          : group.problem === null && group.readyMachines === 0
            ? PROVIDER_STATUS_STYLES.disabled.dot
            : providerProblemDotClassName(group.problem?.kind ?? null)
      }
      detail={
        partiallyReady ? (
          <span>{gt`${{ ready }} of ${{ count: active.length }} ready`}</span>
        ) : count > 1 && open ? (
          <span>{gt`${plural({ count }, { one: part`${{ count }} account`, other: part`${{ count }} accounts` })}`}</span>
        ) : group.onlyOn.length > 0 ? (
          <span className="min-w-0 whitespace-normal">
            {onlyOnMachine
              ? gt`Only on ${{ machine: onlyOnMachine.label }}`
              : gt`Only on ${{ total: group.onlyOn.length }} machines`}
          </span>
        ) : group.problem ? (
          <ProviderProblemText
            machine={direct || group.machines.length === 1 ? null : group.problem.environmentLabel}
            kind={group.problem.kind}
            more={group.otherProblems}
          />
        ) : turnedOff ? (
          // The list's "Turned off" heading says this; one line per row keeps long lists scannable.
          <span className="sr-only">{gt`Turned off`}</span>
        ) : (
          <span className="min-w-0 whitespace-normal">
            {group.readyMachines < group.activeMachines
              ? getProviderSummary(undefined, m).headline
              : group.activeMachines === 1
                ? gt`Ready`
                : gt`Ready on ${{ total: group.activeMachines }} machines`}
          </span>
        )
      }
    />
  );
  // A sibling of the row trigger, never inside it: a link cannot sit in a button.
  const usageLink = group.usage ? (
    <SharedTooltipTrigger
      render={
        <Link
          to="/usage"
          hash={`usage-${group.driver}`}
          className="shrink-0 whitespace-nowrap rounded-md px-1.5 py-1 text-xs text-muted-foreground tabular-nums outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
        />
      }
      label={gt`${{ window: group.usage.label }} · Open usage limits`}
    >
      {showUsed
        ? gt`${{ used: usageLimitDisplayPercent(group.usage.remainingPercent, true) }}% used`
        : gt`${{ remaining: group.usage.remainingPercent }}% left`}
      <span className="sr-only"> · {group.usage.label}</span>
    </SharedTooltipTrigger>
  ) : null;
  return (
    <div
      className={cn(
        isSelectedGroup && "bg-foreground/[0.04]",
        direct && "flex min-w-0 items-center",
      )}
    >
      {direct ? (
        <>
          {row}
          {usageLink ? <span className="pe-2">{usageLink}</span> : null}
          {account && canSyncSignIn(account) ? (
            <span className="pe-3">
              <SyncAccount account={account} onSync={onSyncSignIn} />
            </span>
          ) : null}
        </>
      ) : (
        <Collapsible open={open} onOpenChange={onOpenChange}>
          <div className="flex min-w-0 items-center">
            {row}
            {group.onlyOn.length > 0 ? (
              <span className="flex shrink-0 items-center gap-1">
                <Button type="button" size="xs" variant="ghost-muted" onClick={addHere}>
                  {gt`Add here`}
                </Button>
                {onlyOnMachine && onlyOnAccounts.length === 1 ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost-muted"
                    onClick={() => {
                      const account = onlyOnAccounts[0];
                      if (account === undefined) return;
                      onRemoveOnMachine(
                        onlyOnMachine.environmentId,
                        onlyOnMachine.label,
                        account.instanceId,
                        account.label,
                      );
                    }}
                  >
                    {gt`Remove there`}
                  </Button>
                ) : onlyOnAccounts.length > 1 && onlyOnMachine ? (
                  <Menu>
                    <MenuTrigger render={<Button type="button" size="xs" variant="ghost-muted" />}>
                      {gt`Remove there`}
                    </MenuTrigger>
                    <MenuPopup align="end">
                      {onlyOnAccounts.map((account) => (
                        <MenuItem
                          key={account.instanceId}
                          onClick={() =>
                            onRemoveOnMachine(
                              onlyOnMachine.environmentId,
                              onlyOnMachine.label,
                              account.instanceId,
                              account.label,
                            )
                          }
                        >
                          {gt`Remove ${{ account: account.label }}`}
                        </MenuItem>
                      ))}
                    </MenuPopup>
                  </Menu>
                ) : null}
              </span>
            ) : null}
            {usageLink ? <span className="pe-2 sm:pe-3">{usageLink}</span> : null}
          </div>
          <CollapsiblePanel animate={false}>
            <div className="space-y-2 pb-3 ps-9 pe-3 sm:pe-4">
              {/* Cross-machine advice needs more than one machine in view. */}
              {group.machines.length > 1 ? <ProviderSharingGuidance group={group} /> : null}
              {group.machines.map((machine) => (
                <MachineDetails
                  key={machine.environmentId}
                  group={group}
                  machine={machine}
                  selected={selected}
                  selectedRef={selectedRef}
                  canSyncSignIn={canSyncSignIn}
                  onSelect={onSelect}
                  onSyncSignIn={onSyncSignIn}
                  onSetUp={onSetUp}
                />
              ))}
              <div className="-ms-2 flex flex-wrap items-center gap-1">
                {group.usage ? (
                  <Button
                    size="xs"
                    variant="ghost-muted"
                    render={<Link to="/usage" hash={`usage-${group.driver}`} />}
                  >
                    {gt`Usage limits`}
                  </Button>
                ) : null}
                <Button
                  size="xs"
                  variant="ghost-muted"
                  render={<Link {...providerSignInSharingSettingsRoute} />}
                >
                  {gt`Provider sign-ins`}
                </Button>
              </div>
            </div>
          </CollapsiblePanel>
        </Collapsible>
      )}
    </div>
  );
}

function ProviderSharingGuidance({ group }: { readonly group: ProviderOverviewGroup }) {
  const gt = useGT();
  const { sources, signInNeeded, installNeeded, localOnly } = group.sharing;
  const source = sources[0];
  const install = installNeeded.find((label) => label !== source);
  const signIn = signInNeeded.find((label) => label !== source);
  const local = localOnly.find((label) => label !== source);
  const message =
    install !== undefined
      ? source
        ? gt`Install this provider on ${{ machine: install }}, then sync the sign-in from ${{ source }}.`
        : gt`Install this provider on ${{ machine: install }} to get started.`
      : signIn !== undefined
        ? source
          ? gt`${{ machine: signIn }} needs sign-in. Sync it from ${{ source }}, or sign in there.`
          : gt`Sign in on ${{ machine: signIn }} to make this provider ready to share.`
        : source !== undefined && local !== undefined
          ? gt`${{ machine: local }} is local only. Turn on syncing there to copy sign-ins from ${{ source }}.`
          : null;
  if (message === null) return null;
  return <p className="text-xs text-muted-foreground">{message}</p>;
}

function AccountSharingBadge({ account }: { readonly account: ProviderOverviewAccount }) {
  const gt = useGT();
  const label =
    account.sharing === "localOnly"
      ? gt`Local only`
      : account.sharing === "signInHere"
        ? account.state === "ready"
          ? gt`Local only`
          : gt`Needs local sign-in`
        : account.sharing === "missingCli"
          ? gt`Missing CLI`
          : account.sharing === "needsSignIn"
            ? gt`Needs sign-in`
            : account.sharing === "error"
              ? gt`Needs attention`
              : account.sharing === "readyToShare"
                ? account.syncedFrom
                  ? gt`Synced from ${{ machine: account.syncedFrom }}`
                  : gt`Ready to share`
                : null;
  if (label === null) return null;
  const badge = (
    <Badge variant="secondary" size="sm" className="shrink-0">
      {label}
    </Badge>
  );
  return account.sharingReason ? (
    <SharedTooltipTrigger render={badge} label={account.sharingReason} />
  ) : (
    badge
  );
}

function SyncAccount({
  account,
  onSync,
}: {
  readonly account: ProviderOverviewAccount;
  readonly onSync: (account: ProviderOverviewAccount) => void;
}) {
  const gt = useGT();
  const pending = useProviderSignInSyncPending()(account);
  return (
    <Button
      type="button"
      size="xs"
      variant="outline"
      className="shrink-0"
      disabled={pending}
      aria-busy={pending || undefined}
      onClick={() => onSync(account)}
    >
      {pending ? gt`Syncing…` : gt`Sync sign-in`}
    </Button>
  );
}

function MachineDetails({
  group,
  machine,
  selected,
  selectedRef,
  canSyncSignIn,
  onSelect,
  onSyncSignIn,
  onSetUp,
}: {
  readonly group: ProviderOverviewGroup;
  readonly machine: ProviderOverviewMachine;
  readonly selected: ProviderOverviewSelection | null;
  readonly selectedRef: (element: HTMLElement | null) => void;
  readonly canSyncSignIn: (account: ProviderOverviewAccount) => boolean;
  readonly onSelect: (environmentId: EnvironmentId, instanceId: ProviderInstanceId) => void;
  readonly onSyncSignIn: (account: ProviderOverviewAccount) => void;
  readonly onSetUp: (environmentId: EnvironmentId) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  if (machine.state === "notPresent") {
    // Drivers without a default account are added through the add dialog instead.
    const canSetUp = providerClients.get(group.driver)?.hasDefaultInstance !== false;
    return (
      <div className="flex min-w-0 items-center justify-between gap-2 text-xs text-muted-foreground">
        <span className="truncate">
          <span className="font-medium text-foreground/80">{machine.label}</span> · {gt`Not set up`}
        </span>
        {canSetUp ? (
          <Button
            type="button"
            size="xs"
            variant="ghost-muted"
            onClick={() => onSetUp(machine.environmentId)}
          >
            {gt`Set up`}
          </Button>
        ) : null}
      </div>
    );
  }
  return (
    <div className="min-w-0 space-y-1">
      {/* With one machine in view, the settings scope already names it. */}
      {group.machines.length > 1 ? (
        <ProviderMachineHeading
          environmentId={machine.environmentId}
          label={machine.label}
          offline={machine.state === "offline"}
        />
      ) : null}
      {machine.accounts.map((account) => {
        const isSelected =
          selected?.environmentId === account.environmentId &&
          selected.instanceId === account.instanceId;
        const canSync = machine.state === "connected" && canSyncSignIn(account);
        const scoped = group.machines.length === 1;
        return (
          <div
            key={account.instanceId}
            className={cn(
              "flex min-w-0 items-center gap-2 rounded-md ps-2",
              isSelected && "bg-accent/60",
            )}
          >
            <button
              type="button"
              ref={isSelected ? selectedRef : undefined}
              aria-current={isSelected ? "true" : undefined}
              className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 py-1 text-left text-xs outline-none focus-visible:underline"
              onClick={() => onSelect(account.environmentId, account.instanceId)}
            >
              <span
                className={cn("size-1.5 shrink-0 rounded-full", STATE_DOT[account.state])}
                aria-hidden
              />
              <span
                className={cn(
                  "min-w-0 truncate text-foreground",
                  // The row above already names a machine's only account.
                  machine.accounts.length === 1 && account.label === group.label && "sr-only",
                )}
              >
                {account.label}
              </span>
              <span className="min-w-0 truncate text-muted-foreground">
                {account.state === "checking"
                  ? machine.state === "offline"
                    ? gt`Offline`
                    : getProviderSummary(undefined, m).headline
                  : account.state === "disabled"
                    ? gt`Turned off`
                    : scoped && account.state === "signedOut"
                      ? gt`Not signed in`
                      : account.state === "ready" && !account.email
                        ? gt`Ready`
                        : getProviderSummary(account.provider, m).headline}
              </span>
            </button>
            {!scoped || account.syncedFrom ? <AccountSharingBadge account={account} /> : null}
            {canSync ? <SyncAccount account={account} onSync={onSyncSignIn} /> : null}
          </div>
        );
      })}
    </div>
  );
}
