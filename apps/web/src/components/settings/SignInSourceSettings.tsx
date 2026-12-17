import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProviderSignInSource } from "@t3tools/contracts";
import { Link, useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { ArrowLeftIcon } from "lucide-react";
import { useContext, useRef, useState, type ReactNode } from "react";
import { environmentAtomList, environmentIdsKey } from "~/state/environmentAtomList";
import { useEnvironments } from "~/state/environments";
import { peerLinkEnvironment, peerLinkListsAtom } from "~/state/peerLinks";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { canSaveHomesList, canShareList, type HomeEditor } from "./EnvironmentsHomeMapSettings";
import { sharingReceipt } from "./ProviderSignInRoutes";
import { SettingsSection } from "./settingsLayout";
import {
  formerSenders,
  sourceKey,
  sourceOption,
  sourceState,
  type SignInHome,
  type SignInMachine,
  type SourceOption,
} from "./signInSource.logic";

const canRetryList = environmentAtomList(
  "homes:can-retry",
  peerLinkEnvironment.syncToMachine.permissionAtom,
);

type Receipt = {
  readonly message: string;
  readonly issue: boolean;
  readonly check?: { readonly id: EnvironmentId; readonly label: string };
};
type Repair = (machine: SignInMachine, option: SourceOption | null) => ReactNode;
type Change = { readonly option: SourceOption | null; readonly syncOnly: boolean };

function useDelivery(homeIds: readonly EnvironmentId[]) {
  const gt = useGT();
  const save = useAtomCommand(serverEnvironment.updateSettings, {
    label: "choose sign-in source",
    reportFailure: false,
  });
  const grant = useAtomCommand(peerLinkEnvironment.setProviderLoginSync, {
    label: "share sign-ins with one machine",
    reportFailure: false,
  });
  const sync = useAtomCommand(peerLinkEnvironment.syncToMachine, {
    label: "sync sign-ins to one machine",
    reportFailure: false,
  });
  const registry = useContext(RegistryContext);
  return async (
    target: SignInMachine,
    { option, syncOnly }: Change,
    options: readonly SourceOption[],
  ): Promise<Receipt> => {
    const failure = (message: string) => ({ issue: true, message });
    const changed = failure(gt`The connection changed. Check the machines and try again.`);
    if (
      !target.connected ||
      !target.writable ||
      !target.current ||
      option?.issue ||
      (option && !option.link)
    )
      return changed;
    let oldHomePending = false;
    if (!syncOnly) {
      const providerSignInSource: ProviderSignInSource = option
        ? { mode: "home", environmentId: option.from.id }
        : { mode: "off" };
      const saved = await save({
        environmentId: target.id,
        input: { patch: { providerSignInSource } },
      });
      if (saved._tag !== "Success" || isAtomCommandInterrupted(saved))
        return failure(
          gt`Couldn’t confirm this change. Reconnect and check the source before retrying.`,
        );
      const actual = saved.value.providerSignInSource;
      if (
        !actual ||
        actual.mode !== providerSignInSource.mode ||
        (actual.mode === "home" && actual.environmentId !== option?.from.id)
      )
        return changed;
      // Restrict the destination before revoking old senders. An offline home cannot veto Off.
      const { pending, release } = formerSenders(target, option, options, homeIds);
      const releases = await Promise.all(
        release.map(async (item) => {
          if (!item.link) return false;
          const result = await grant({
            environmentId: item.from.id,
            input: {
              environmentId: target.id,
              expectedLinkedAt: item.link.linkedAt,
              enabled: false,
            },
          });
          registry.refresh(peerLinkEnvironment.list({ environmentId: item.from.id, input: {} }));
          return (
            result._tag === "Success" &&
            !isAtomCommandInterrupted(result) &&
            result.value.link.providerLoginSync === false
          );
        }),
      );
      oldHomePending = pending || releases.includes(false);
      if (oldHomePending && !option)
        return failure(
          gt`Receiving is off. Check the previous home’s sending permission when it reconnects.`,
        );
      if (!option)
        return {
          message: gt`Automatic sign-ins are off. Existing accounts stay signed in.`,
          issue: false,
        };
    }
    if (!option?.link || (syncOnly && !option.link.providerLoginSync)) return changed;
    const input = { environmentId: target.id, expectedLinkedAt: option.link.linkedAt };
    const environmentId = option.from.id;
    const result = option.link.providerLoginSync
      ? await sync({ environmentId, input })
      : await grant({ environmentId, input: { ...input, enabled: true } });
    registry.refresh(peerLinkEnvironment.list({ environmentId, input: {} }));
    registry.refresh(
      peerLinkEnvironment.providerSyncStatus({ environmentId: target.id, input: {} }),
    );
    if (result._tag !== "Success" || isAtomCommandInterrupted(result))
      return failure(
        syncOnly
          ? gt`Sync wasn’t confirmed. Check the connection and try again.`
          : gt`Source saved. The home hasn’t confirmed sharing. Check its connection and retry.`,
      );
    const receipt = result.value;
    if (receipt.providersSynced === undefined && !("link" in receipt))
      return failure(gt`No reply from the receiver. Check the connection and retry.`);
    const summary = sharingReceipt(gt, target.label, receipt);
    return {
      message: oldHomePending
        ? gt`${{ summary }} Check the previous home’s permission when it reconnects.`
        : summary,
      issue:
        oldHomePending ||
        !receipt.providersSynced ||
        (receipt.providersDeclined ?? 0) > 0 ||
        (receipt.providersPending ?? 0) > 0,
      ...(receipt.noShareableAccounts
        ? { check: option.from }
        : receipt.providersDeclined || receipt.providersPending
          ? { check: target }
          : {}),
    };
  };
}

function explain(issue: SourceOption["issue"], gt: ReturnType<typeof useGT>) {
  switch (issue) {
    case "self":
      return gt`This machine`;
    case "offline":
      return gt`Connect the home machine`;
    case "permission":
      return gt`Permission to manage providers required`;
    case "update":
      return gt`Update Tess on both machines`;
    case "homes":
      return gt`Save the home list on both machines`;
    case "link":
      return gt`Link the machines again`;
    case "access":
      return gt`Link with full access`;
    case "reading":
      return gt`Check the home connection`;
    case "unreachable":
      return gt`Home can’t reach this machine`;
    case null:
      return "";
  }
}

export function SignInMachineRow({
  machine,
  options,
  deliver,
  renderRepair,
  chooseHomes,
}: {
  readonly machine: SignInMachine;
  readonly options: readonly SourceOption[];
  readonly deliver: ReturnType<typeof useDelivery>;
  readonly renderRepair: Repair;
  readonly chooseHomes: () => void;
}) {
  const gt = useGT();
  const [draft, setDraft] = useState<{ id: EnvironmentId | null; key: string } | null>(null);
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const state = sourceState(machine, options);
  const previous = state.kind === "linked" && state.senders.length === 1 ? state.senders[0] : null;
  const pinned = "option" in state ? state.option : (previous ?? null);
  const pending = draft ? (options.find((item) => item.from.id === draft.id) ?? null) : null;
  const selected = draft ? pending : pinned;
  const stale = draft && draft.key !== sourceKey(machine, pending, options);
  const enabled =
    machine.connected && machine.current && machine.source !== null && machine.writable;
  const fromLabel =
    state.kind === "linked" && state.senders.length
      ? state.senders.map((item) => item.from.label).join(", ")
      : state.kind === "missing"
        ? gt`Missing home`
        : state.kind === "unknown"
          ? gt`Unavailable`
          : state.kind === "linked"
            ? gt`Choose a home`
            : gt`Off`;
  const label = selected?.from.label ?? (draft ? gt`Off` : fromLabel);
  const selectedValue =
    (selected && !previous) || (draft && selected)
      ? `home:${selected?.from.id}`
      : draft || state.kind === "off"
        ? "off"
        : "previous";
  const ready = state.kind === "ready" || previous?.issue === null;
  const issue = !machine.connected
    ? gt`Offline`
    : !machine.current
      ? gt`Update Tess to choose a home`
      : !machine.writable
        ? gt`Permission to manage providers required`
        : !machine.source
          ? gt`Waiting for settings`
          : state.kind === "missing"
            ? gt`Choose a new home`
            : state.kind === "blocked"
              ? explain(state.option.issue, gt)
              : previous?.issue
                ? explain(previous.issue, gt)
                : state.kind === "grant"
                  ? gt`Allow this home to send sign-ins`
                  : null;
  const update = async (syncOnly: boolean) => {
    if (inFlight.current || !enabled || stale) return;
    inFlight.current = true;
    setBusy(true);
    setReceipt(null);
    try {
      setReceipt(await deliver(machine, { option: selected, syncOnly }, options));
      setDraft(null);
    } catch {
      setReceipt({
        issue: true,
        message: gt`Couldn’t confirm the change. Check the connection and try again.`,
      });
    }
    inFlight.current = false;
    setBusy(false);
  };
  const repairable = selected ?? options.find((item) => !!item.issue) ?? null;
  const noRoute =
    state.kind !== "off" && !selected && options.length > 0 && options.every((o) => o.issue);
  const needsRepair =
    !machine.connected || (enabled && (state.kind === "blocked" || previous?.issue || noRoute));
  const repairButton = () =>
    repairable?.issue === "homes" ? (
      <Button variant="outline" size="sm" onClick={chooseHomes}>{gt`Apply homes`}</Button>
    ) : (
      renderRepair(machine, repairable)
    );
  const nextAction =
    noRoute && repairable
      ? repairable.issue === "link" && !repairable.link
        ? gt`Link ${{ home: repairable.from.label }} to ${{ machine: machine.label }} with full access`
        : repairable.issue === "homes"
          ? gt`Apply the home list to ${{ machine: machine.label }} to start sharing.`
          : explain(repairable.issue, gt)
      : null;
  return (
    <li className="min-w-0 space-y-2 px-3 py-3 sm:px-4">
      <div className="flex flex-wrap items-center gap-2">
        <div className="min-w-0 flex-1 basis-32">
          <p className="text-sm font-medium break-words">{machine.label}</p>
          <p className="text-xs leading-5 text-muted-foreground">
            {busy
              ? gt`Updating sign-ins…`
              : draft
                ? pending?.issue
                  ? explain(pending.issue, gt)
                  : gt`Review change`
                : (issue ??
                  nextAction ??
                  (state.kind === "ready"
                    ? gt`Automatic`
                    : state.kind === "linked"
                      ? state.senders.length
                        ? gt`Existing sharing · choose one home`
                        : gt`No home is sharing sign-ins`
                      : gt`Automatic sign-ins off`))}
          </p>
        </div>
        {enabled ? (
          <div className="flex max-w-full min-w-0 items-center gap-2">
            <Select
              value={selectedValue}
              disabled={busy}
              onValueChange={(value) => {
                if (!value || value === "previous") return;
                const option = options.find((item) => `home:${item.from.id}` === value) ?? null;
                if (!option && value !== "off") return;
                setDraft({ id: option?.from.id ?? null, key: sourceKey(machine, option, options) });
                setReceipt(null);
              }}
            >
              <SelectTrigger
                size="sm"
                className="w-auto max-w-full"
                aria-label={gt`Get sign-ins on ${{ machine: machine.label }} from`}
              >
                <SelectValue>{label}</SelectValue>
              </SelectTrigger>
              <SelectPopup alignItemWithTrigger={false}>
                <SelectItem value="off">{gt`Off`}</SelectItem>
                {options.map((item) => (
                  <SelectItem key={item.from.id} value={`home:${item.from.id}`}>
                    {item.from.label}
                    {item.issue ? ` · ${explain(item.issue, gt)}` : null}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </div>
        ) : null}
        {!draft && ready && (
          <Button size="sm" variant="outline" disabled={busy} onClick={() => void update(true)}>
            {busy ? gt`Syncing…` : gt`Sync now`}
          </Button>
        )}
        {!draft && state.kind === "grant" && (
          <Button size="sm" disabled={busy} onClick={() => void update(false)}>
            {busy ? gt`Syncing…` : gt`Allow & sync`}
          </Button>
        )}
        {!draft && needsRepair && repairButton()}
      </div>
      {draft ? (
        <div className="flex flex-wrap items-center gap-2">
          <p className="min-w-0 flex-1 basis-52 text-xs leading-5">
            {stale && !busy
              ? gt`Connection changed. Choose the source again.`
              : pending?.issue
                ? gt`Resolve this connection before sharing. No sign-ins have changed.`
                : pending
                  ? gt`Copy eligible sign-ins from ${{ home: pending.from.label }} to ${{ destination: machine.label }} now and keep them in sync. This machine will only accept sign-ins from that home.`
                  : gt`Stop copying sign-ins to ${{ machine: machine.label }}. This won’t sign you out.`}
          </p>
          <Button
            size="xs"
            variant="ghost-muted"
            disabled={busy}
            onClick={() => setDraft(null)}
          >{gt`Cancel`}</Button>
          {pending?.issue && !stale ? (
            repairButton()
          ) : (
            <Button
              size="xs"
              disabled={!!stale || busy || !enabled || !!pending?.issue}
              onClick={() => void update(false)}
            >
              {busy ? gt`Saving…` : pending ? gt`Save & sync` : gt`Turn off`}
            </Button>
          )}
        </div>
      ) : null}
      {receipt ? (
        <p
          role="status"
          className={
            receipt.issue
              ? "text-xs leading-5 text-warning"
              : "text-xs leading-5 text-muted-foreground"
          }
        >
          {receipt.message}
          {receipt.check ? (
            <Button
              size="xs"
              variant="link"
              render={
                <Link to="/settings/providers" search={{ environmentId: receipt.check.id }} />
              }
            >{gt`Providers on ${{ machine: receipt.check.label }}`}</Button>
          ) : null}
        </p>
      ) : null}
    </li>
  );
}

export function SignInSourceSettings({
  homeIds,
  onOpen,
  renderRepair,
  onBack,
  onAdd,
}: {
  readonly homeIds: readonly EnvironmentId[];
  readonly onOpen: (editor: HomeEditor) => void;
  readonly renderRepair: Repair;
  readonly onBack: () => void;
  readonly onAdd: ReactNode;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const deliver = useDelivery(homeIds);
  const { environments } = useEnvironments();
  const ids = environmentIdsKey(environments.map((machine) => machine.environmentId));
  const writable = useAtomValue(canSaveHomesList(ids));
  const machines: SignInMachine[] = environments.map((item, index) => ({
    id: item.environmentId,
    label: item.label,
    connected: item.connection.phase === "connected",
    current: item.serverConfig?.environment.capabilities.providerSignInSource === true,
    writable: writable[index] === true,
    source: item.serverConfig?.settings.providerSignInSource ?? null,
    homes: item.serverConfig?.settings.homeEnvironmentIds ?? null,
  }));
  const sources = machines.filter((machine) => homeIds.includes(machine.id));
  const hosts = environmentIdsKey(sources.map((machine) => machine.id));
  const lists = useAtomValue(peerLinkListsAtom(hosts));
  const canShare = useAtomValue(canShareList(hosts));
  const canRetry = useAtomValue(canRetryList(hosts));
  const homes: SignInHome[] = sources.map((machine, index) => {
    const list = lists[index];
    return {
      machine,
      canShare: canShare[index] === true,
      canSend: canShare[index] === true && canRetry[index] === true,
      links: list?._tag === "Success" && !list.waiting ? list.value.links : null,
    };
  });
  const chooseHomes = () => onOpen({ section: "homes" });
  const names = homeIds.map(
    (id) => sources.find((item) => item.id === id)?.label ?? gt`Unavailable machine`,
  );
  const missing = new Map<EnvironmentId, { machine: SignInMachine; option: SourceOption }>();
  for (const home of homes) {
    for (const link of home.links ?? []) {
      if (machines.some((m) => m.id === link.environmentId) || missing.has(link.environmentId))
        continue;
      const machine: SignInMachine = {
        id: link.environmentId,
        label: link.label,
        current: false,
        writable: false,
        connected: false,
        homes: null,
        source: null,
      };
      missing.set(machine.id, { machine, option: sourceOption(machine, home) });
    }
  }
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button variant="ghost-muted" size="sm" onClick={onBack}>
          <ArrowLeftIcon aria-hidden />
          {gt`Environments`}
        </Button>
        <Button
          variant="ghost-muted"
          size="sm"
          onClick={() => void navigate({ to: "/settings/providers", search: true })}
        >{gt`Provider accounts`}</Button>
      </div>
      {/* The hash routes to this page. Giving it to a search target would clear it on mount. */}
      <SettingsSection
        title={gt`Provider sign-ins`}
        headerAction={
          <Button size="sm" variant="outline" onClick={chooseHomes}>
            {names.length ? gt`Edit homes` : gt`Choose home`}
          </Button>
        }
      >
        <div className="space-y-1 px-3 py-3 sm:px-4">
          <p className="text-sm font-medium break-words">
            {names.length
              ? gt`Home · ${{ names: names.join(", ") }}`
              : gt`Where are you signed in?`}
          </p>
          <p className="text-xs leading-5 text-muted-foreground">
            {names.length
              ? gt`Choose a home for each machine. Tess keeps shared accounts signed in automatically.`
              : gt`Choose your signed-in computer as a home, then select which machines should receive its accounts.`}
          </p>
        </div>
        {machines.length > 1 ||
        missing.size > 0 ||
        machines.some((m) => m.source?.mode === "home") ? (
          <ul className="divide-y divide-border/60">
            {machines.map((machine) => {
              const options = homes
                .filter((home) => home.machine.id !== machine.id)
                .map((home) => sourceOption(machine, home));
              if (
                !options.length &&
                machine.source?.mode !== "home" &&
                homeIds.includes(machine.id)
              )
                return null;
              return (
                <SignInMachineRow
                  key={machine.id}
                  machine={machine}
                  options={options}
                  deliver={deliver}
                  chooseHomes={chooseHomes}
                  renderRepair={renderRepair}
                />
              );
            })}
            {[...missing.values()].map(({ machine, option }) => (
              <li
                key={machine.id}
                className="flex flex-wrap items-center justify-between gap-2 px-3 py-3 sm:px-4"
              >
                <div>
                  <p className="text-sm font-medium">{machine.label}</p>
                  <p className="text-xs text-muted-foreground">{gt`Connect to choose a sign-in source`}</p>
                </div>
                {renderRepair(machine, option)}
              </li>
            ))}
          </ul>
        ) : null}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 px-3 py-3 sm:px-4">
          <p className="text-sm">
            {machines.length <= 1 && !missing.size ? (
              <T>Connect a second machine to share sign-ins.</T>
            ) : (
              <T>Connect another machine</T>
            )}
          </p>
          {onAdd}
        </div>
        {machines.length > 1 || missing.size > 0 || homes.some((home) => home.links?.length) ? (
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 px-3 py-2 sm:px-4">
            <span className="text-xs text-muted-foreground">{gt`Manage which links can share sign-ins.`}</span>
            <Button
              variant="ghost-muted"
              size="xs"
              onClick={() => onOpen({ section: "sign-ins" })}
            >{gt`Link permissions`}</Button>
          </div>
        ) : null}
      </SettingsSection>
    </>
  );
}
