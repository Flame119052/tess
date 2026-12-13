import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { type EnvironmentId, resolveEnvironmentMachineKind } from "@t3tools/contracts";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import { T, useGT, useMessages } from "gt-react";
import { ArrowDownIcon, ArrowUpIcon } from "lucide-react";
import { useContext, useRef, useState } from "react";

import {
  PRIMARY_SETTINGS_UNAVAILABLE_MESSAGE,
  usePrimarySettings,
  usePrimarySettingsAvailable,
  useUpdatePrimarySettings,
} from "~/hooks/useSettings";
import { usePrimaryEnvironment, useEnvironments } from "~/state/environments";
import { environmentIdsKey } from "~/state/environmentAtomList";
import { peerLinkEnvironment, peerLinkListsAtom, useLinkedEnvironments } from "~/state/peerLinks";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Switch } from "../ui/switch";
import { EnvironmentRow, EnvironmentTransportLabel } from "./EnvironmentRow";
import {
  type HomeLinkPolicy,
  homeLinkPolicy,
  moveHomeEnvironment,
  toggleHomeEnvironment,
} from "./environmentsHomeMap.logic";
import {
  defaultExcludedSyncTargets,
  matchesEnrollmentPreview,
  planHomeEnrollment,
  type BlockedSyncEnrollmentItem,
  type EnrollmentHostLinks,
  type EnrollmentMachine,
  type SettingsBlockedReason,
} from "./homeEnrollment.logic";

export interface HomeEnvironmentSetting {
  /** The chosen home machines, in row order. Empty keeps Connections as it was. */
  readonly ids: ReadonlyArray<EnvironmentId>;
  /** This app can save it: false in a hosted app not anchored to a server. */
  readonly available: boolean;
  readonly save: (next: ReadonlyArray<EnvironmentId>) => void;
}

/**
 * The `homeEnvironmentIds` server setting, saved on the environment this app's settings live on.
 * A change shows at once and settles to what the server saved, or back if it refused.
 */
export function useHomeEnvironmentSetting(): HomeEnvironmentSetting {
  const saved = usePrimarySettings((settings) => settings.homeEnvironmentIds);
  const available = usePrimarySettingsAvailable();
  const update = useUpdatePrimarySettings();
  const [draft, setDraft] = useState<ReadonlyArray<EnvironmentId> | null>(null);
  const save = (next: ReadonlyArray<EnvironmentId>) => {
    if (!available) return;
    setDraft(next);
    update(
      { homeEnvironmentIds: next },
      { onSaved: () => setDraft(null), onFailed: () => setDraft(null) },
    );
  };
  return { ids: draft ?? saved, available, save };
}

/**
 * Home mode's link rule as saved, for every link flow: which machines may start agent links and
 * send provider sign-ins over them. Null with no home chosen.
 */
export function useHomeLinkPolicy(): HomeLinkPolicy {
  return homeLinkPolicy(usePrimarySettings((settings) => settings.homeEnvironmentIds));
}

const sameEnvironmentIds = (
  left: ReadonlyArray<EnvironmentId>,
  right: ReadonlyArray<EnvironmentId>,
): boolean => left.length === right.length && left.every((id, index) => id === right[index]);

const settingsBlockedText = (
  reason: SettingsBlockedReason,
  label: string,
  gt: ReturnType<typeof useGT>,
): string => {
  switch (reason) {
    case "unknown-machine":
      return gt`Can't update ${{ label }}: this app has no saved connection to it`;
    case "not-connected":
      return gt`Can't update ${{ label }} yet: it isn't connected`;
    case "no-permission":
      return gt`Can't update ${{ label }}: this connection can't change its settings`;
    case "uncertain-settings":
      return gt`Can't update ${{ label }} yet: its current settings couldn't be read`;
  }
};

const syncBlockedText = (item: BlockedSyncEnrollmentItem, gt: ReturnType<typeof useGT>): string => {
  const reason =
    item.reason === "no-permission"
      ? gt`this connection can't change them`
      : item.reason === "unknown-host"
        ? gt`${{ host: item.hostLabel }} is not a saved machine here`
        : item.reason === "source-unavailable"
          ? gt`${{ host: item.hostLabel }} is not enrolled and readable yet`
          : gt`${{ target: item.targetLabel }} is not enrolled and readable yet`;
  return item.enabled
    ? gt`Won't start sending sign-ins from ${{ host: item.hostLabel }} to ${{ target: item.targetLabel }}: ${{ reason }}`
    : gt`Won't stop sending sign-ins from ${{ host: item.hostLabel }} to ${{ target: item.targetLabel }}: ${{ reason }}`;
};

interface EnrollmentOutcome {
  readonly key: string;
  readonly label: string;
  readonly ok: boolean;
}

export function HomeEnvironmentsDialog({
  open,
  onOpenChange,
  setting,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly setting: HomeEnvironmentSetting;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environments } = useEnvironments();
  const primary = usePrimaryEnvironment();
  const linked = useLinkedEnvironments(open ? (primary?.environmentId ?? null) : null);
  // Keep the previous senders in the retry plan even after the primary has accepted a new list.
  const [originalHomes, setOriginalHomes] = useState(setting.ids);
  const savedIds = [...new Set([...originalHomes, ...setting.ids])];
  // Drafts only, reset each time the dialog opens. Nothing is written until Save.
  const [draftHomes, setDraftHomes] = useState<ReadonlyArray<EnvironmentId>>(setting.ids);
  const [syncChoices, setSyncChoices] = useState<ReadonlyMap<EnvironmentId, boolean>>(new Map());
  const [shareConsent, setShareConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [outcomes, setOutcomes] = useState<ReadonlyArray<EnrollmentOutcome>>([]);
  const inFlight = useRef(false);
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      setOriginalHomes(setting.ids);
      setDraftHomes(setting.ids);
      setSyncChoices(new Map());
      setShareConsent(false);
      setOutcomes([]);
    }
  }
  const registry = useContext(RegistryContext);
  const persistSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "enroll home machines on a linked machine",
    reportFailure: false,
  });
  const setLoginSync = useAtomCommand(peerLinkEnvironment.setProviderLoginSync, {
    label: "set provider sign-ins for home enrollment",
    reportFailure: false,
  });

  const savedById = new Map(
    environments.map((environment) => [environment.environmentId, environment]),
  );
  // Link lists are read for the homes being chosen and the homes chosen before this edit, so a
  // removed home can still turn sign-in sending off. Reading writes nothing.
  const relevantHostIds = [
    ...new Set(
      [...draftHomes, ...savedIds].filter((environmentId) => savedById.has(environmentId)),
    ),
  ];
  const lists = useAtomValue(peerLinkListsAtom(environmentIdsKey(open ? relevantHostIds : [])));
  // Read when asked: these permissions follow each machine's session.
  const mayWriteSettings = (environmentId: EnvironmentId) =>
    registry.get(serverEnvironment.updateSettings.permissionAtom(environmentId));
  const maySetLoginSync = (environmentId: EnvironmentId) =>
    registry.get(peerLinkEnvironment.setProviderLoginSync.permissionAtom(environmentId));
  const linksByHost: ReadonlyArray<EnrollmentHostLinks> = relevantHostIds.map((hostId, index) => {
    const list = lists[index];
    const settled = list?._tag === "Success" && !list.waiting;
    return {
      hostId,
      hostLabel: savedById.get(hostId)?.label ?? hostId,
      canSetLoginSync: maySetLoginSync(hostId),
      state: settled
        ? ("loaded" as const)
        : list?._tag === "Failure"
          ? ("error" as const)
          : list?._tag === "Success"
            ? ("refreshing" as const)
            : ("loading" as const),
      links: settled ? list.value.links : [],
    };
  });
  const machineInputs = new Map<EnvironmentId, EnrollmentMachine>(
    environments.map((environment) => [
      environment.environmentId,
      {
        environmentId: environment.environmentId,
        label: environment.label,
        known: true,
        connected: environment.connection.phase === "connected",
        currentHomeIds: environment.serverConfig?.settings?.homeEnvironmentIds ?? null,
        canWriteSettings: mayWriteSettings(environment.environmentId),
      } satisfies EnrollmentMachine,
    ]),
  );
  for (const [environmentId, label] of linked) {
    if (!machineInputs.has(environmentId)) {
      machineInputs.set(environmentId, {
        environmentId,
        label,
        known: false,
        connected: false,
        currentHomeIds: null,
        canWriteSettings: false,
      });
    }
  }
  for (const hostLinks of linksByHost) {
    if (hostLinks.state !== "loaded") continue;
    for (const link of hostLinks.links) {
      if (!machineInputs.has(link.environmentId)) {
        machineInputs.set(link.environmentId, {
          environmentId: link.environmentId,
          label: link.label,
          known: false,
          connected: false,
          currentHomeIds: null,
          canWriteSettings: false,
        });
      }
    }
  }
  for (const environmentId of [...draftHomes, ...savedIds]) {
    if (!machineInputs.has(environmentId)) {
      machineInputs.set(environmentId, {
        environmentId,
        label: environmentId,
        known: false,
        connected: false,
        currentHomeIds: null,
        canWriteSettings: false,
      });
    }
  }
  const enrollmentMachines = [...machineInputs.values()];
  const enrollmentInput = {
    machines: enrollmentMachines,
    selectedHomes: draftHomes,
    previouslyChosenHomes: savedIds,
    linksByHost,
    shareConsent,
  };
  // A target sign-ins are not already sent to stays excluded in home mode until the owner
  // deliberately un-excludes it here; with no saved homes, consent alone may include it.
  const defaultExcluded = new Set(
    defaultExcludedSyncTargets({ linksByHost, previouslyChosenHomes: originalHomes }),
  );
  const basePlan = planHomeEnrollment({ ...enrollmentInput, excludedSyncTargets: [] });
  const excludedIds = basePlan.targets
    .filter(
      (target) =>
        syncChoices.get(target.environmentId) ?? defaultExcluded.has(target.environmentId),
    )
    .map((target) => target.environmentId);
  const plan =
    excludedIds.length === 0
      ? basePlan
      : planHomeEnrollment({ ...enrollmentInput, excludedSyncTargets: excludedIds });
  const primaryId = primary?.environmentId ?? null;
  const primaryChanged = !sameEnvironmentIds(draftHomes, setting.ids);
  const edited = () => setOutcomes([]);

  const save = async () => {
    if (inFlight.current || busy || !setting.available) return;
    inFlight.current = true;
    setBusy(true);
    setOutcomes([]);
    const done: EnrollmentOutcome[] = [];
    const record = (key: string, label: string, ok: boolean) => done.push({ key, label, ok });
    const settingsOk = new Map<EnvironmentId, boolean>();
    for (const item of plan.settings) {
      if (item.kind === "already") settingsOk.set(item.environmentId, true);
      if (item.kind === "blocked") settingsOk.set(item.environmentId, false);
    }
    const writeSettings = async (environmentId: EnvironmentId, label: string) => {
      if (!mayWriteSettings(environmentId)) {
        record(`settings:${environmentId}`, label, false);
        settingsOk.set(environmentId, false);
        return false;
      }
      const result = await persistSettings({
        environmentId,
        input: { patch: { homeEnvironmentIds: draftHomes } },
      });
      const ok = result._tag === "Success" && !isAtomCommandInterrupted(result);
      record(`settings:${environmentId}`, label, ok);
      settingsOk.set(environmentId, ok);
      return ok;
    };
    const runSync = async (
      hostId: EnvironmentId,
      targetId: EnvironmentId,
      label: string,
      enabled: boolean,
    ) => {
      if (!maySetLoginSync(hostId)) {
        record(`sync:${hostId}:${targetId}`, label, false);
        return false;
      }
      const result = await setLoginSync({
        environmentId: hostId,
        input: { environmentId: targetId, enabled },
      });
      const ok = result._tag === "Success" && !isAtomCommandInterrupted(result);
      record(`sync:${hostId}:${targetId}`, label, ok);
      return ok;
    };
    let primaryOk = true;
    const applyPlan = async () => {
      const currentLists = registry.get(peerLinkListsAtom(environmentIdsKey(relevantHostIds)));
      const settledHosts = new Set(
        relevantHostIds.filter((_, index) => {
          const current = currentLists[index];
          const preview = linksByHost[index];
          return (
            preview !== undefined &&
            current?._tag === "Success" &&
            !current.waiting &&
            matchesEnrollmentPreview(preview, current.value.links)
          );
        }),
      );
      // Turn exclusions and former senders off first, and await each one.
      const failedDisableHosts = new Set<EnvironmentId>();
      for (const item of plan.syncDisable) {
        if (!settledHosts.has(item.hostId)) {
          record(`sync:${item.hostId}:${item.targetId}`, item.targetLabel, false);
          failedDisableHosts.add(item.hostId);
          continue;
        }
        if (!(await runSync(item.hostId, item.targetId, item.targetLabel, false))) {
          failedDisableHosts.add(item.hostId);
        }
      }
      for (const item of plan.syncBlocked.filter((blocked) => !blocked.enabled)) {
        failedDisableHosts.add(item.hostId);
      }
      // An empty roster restores legacy sending. Clear a former sender only after
      // confirming its outgoing opt-ins have been turned off.
      const mayClear = (id: EnvironmentId) =>
        draftHomes.length > 0 ||
        !savedIds.includes(id) ||
        (settledHosts.has(id) && !failedDisableHosts.has(id));
      // The primary roster goes through the same awaited scoped RPC as every other machine.
      if (primaryId !== null) {
        if (!mayClear(primaryId)) {
          primaryOk = false;
          record(`settings:${primaryId}`, primary?.label ?? primaryId, false);
        } else if (primaryChanged) {
          primaryOk = await writeSettings(primaryId, primary?.label ?? primaryId);
        } else if (
          plan.settings.find((item) => item.environmentId === primaryId)?.kind === "blocked"
        ) {
          primaryOk = false;
        } else {
          settingsOk.set(primaryId, true);
        }
      } else if (primaryChanged) {
        primaryOk = false;
        record("settings:primary", gt`This app's server`, false);
      }
      const eligible = new Set([...draftHomes, ...savedIds]);
      for (const host of linksByHost) {
        if (!settledHosts.has(host.hostId)) continue;
        for (const link of host.links) {
          if (link.access === "full-access") eligible.add(link.environmentId);
        }
      }
      for (const item of plan.settings) {
        if (item.kind !== "write" || item.environmentId === primaryId) continue;
        if (!eligible.has(item.environmentId) || !mayClear(item.environmentId)) {
          record(`settings:${item.environmentId}`, item.label, false);
          continue;
        }
        await writeSettings(item.environmentId, item.label);
      }
      // Enables are dependent work: only when the roster and every turn-off succeeded for
      // both ends of this link.
      for (const item of plan.syncEnable) {
        const dependent =
          primaryOk &&
          settledHosts.has(item.hostId) &&
          settingsOk.get(item.hostId) === true &&
          settingsOk.get(item.targetId) === true &&
          !failedDisableHosts.has(item.hostId);
        if (!dependent) {
          record(`sync:${item.hostId}:${item.targetId}`, item.targetLabel, false);
          continue;
        }
        await runSync(item.hostId, item.targetId, item.targetLabel, true);
      }
    };
    await applyPlan()
      .catch(() => {
        primaryOk = false;
        record("save", gt`Home enrollment`, false);
      })
      .finally(() => {
        inFlight.current = false;
        setBusy(false);
      });
    setOutcomes(done);
    const pendingLinkHosts =
      plan.loadingHosts.length + plan.refreshingHosts.length + plan.uncertainHosts.length;
    const hasBlocked =
      plan.settings.some((item) => item.kind === "blocked") ||
      plan.syncBlocked.length > 0 ||
      (pendingLinkHosts > 0 &&
        (shareConsent || syncChoices.size > 0 || savedIds.some((id) => !draftHomes.includes(id))));
    if (primaryOk && !hasBlocked && done.every((outcome) => outcome.ok)) onOpenChange(false);
  };

  const saved = new Set(environments.map((environment) => environment.environmentId));
  const machines = [
    ...environments.map((environment) => ({
      environmentId: environment.environmentId,
      label: environment.label,
      environment,
    })),
    ...Array.from(linked, ([environmentId, label]) => ({
      environmentId,
      label,
      environment: null,
    })).filter((machine) => !saved.has(machine.environmentId)),
  ];
  const known = new Set(machines.map((machine) => machine.environmentId));
  const chosen = new Set(draftHomes);
  // Chosen first, in row order, then the rest as listed; a chosen id no longer known stays, so
  // it can be removed.
  const rows = [
    ...draftHomes.map(
      (environmentId) =>
        machines.find((machine) => machine.environmentId === environmentId) ?? {
          environmentId,
          label: environmentId,
          environment: null,
        },
    ),
    ...machines.filter((machine) => !chosen.has(machine.environmentId)),
  ];
  const editable = setting.available;
  const excludedSet = new Set(excludedIds);
  const setTargetExcluded = (targetId: EnvironmentId, excluded: boolean) => {
    edited();
    setSyncChoices((current) => new Map(current).set(targetId, excluded));
  };

  // One compact line per machine; individual link changes sit in expandable details.
  interface MachinePreview {
    readonly label: string;
    settingsText: string | null;
    settingsKind: "write" | "already" | "blocked" | null;
    readonly parts: string[];
    readonly linkLines: Map<EnvironmentId, string>;
  }
  const previews = new Map<EnvironmentId, MachinePreview>();
  const previewFor = (environmentId: EnvironmentId, label: string) => {
    const existing = previews.get(environmentId);
    if (existing !== undefined) return existing;
    const created: MachinePreview = {
      label: environmentId === primaryId ? `${label} (${gt`this app`})` : label,
      settingsText: null,
      settingsKind: null,
      parts: [],
      linkLines: new Map(),
    };
    previews.set(environmentId, created);
    return created;
  };
  if (primaryChanged && primaryId !== null && primary !== null) {
    previewFor(primaryId, primary.label).parts.push(gt`update home list`);
  }
  const primaryUnavailable = primaryChanged && primaryId === null;
  const sendingTo = new Map<EnvironmentId, string[]>();
  const stoppingTo = new Map<EnvironmentId, string[]>();
  const receivingFrom = new Map<EnvironmentId, string[]>();
  const pushTo = (map: Map<EnvironmentId, string[]>, key: EnvironmentId, value: string) =>
    map.set(key, [...(map.get(key) ?? []), value]);
  for (const item of plan.settings) {
    const preview = previewFor(item.environmentId, item.label);
    preview.settingsKind = item.kind;
    if (item.kind === "write") {
      if (item.environmentId !== primaryId) preview.parts.push(gt`update home list`);
    } else if (item.kind === "already") {
      preview.parts.push(gt`home list already saved`);
    } else {
      preview.settingsText = settingsBlockedText(item.reason, item.label, gt);
    }
  }
  for (const item of plan.syncEnable) {
    pushTo(sendingTo, item.hostId, item.targetLabel);
    pushTo(receivingFrom, item.targetId, item.hostLabel);
    previewFor(item.hostId, item.hostLabel).linkLines.set(
      item.targetId,
      gt`Send provider sign-ins from ${{ host: item.hostLabel }} to ${{ target: item.targetLabel }}`,
    );
  }
  for (const item of plan.syncDisable) {
    pushTo(stoppingTo, item.hostId, item.targetLabel);
    previewFor(item.hostId, item.hostLabel).linkLines.set(
      item.targetId,
      gt`Stop sending provider sign-ins from ${{ host: item.hostLabel }} to ${{ target: item.targetLabel }}`,
    );
  }
  for (const item of plan.syncBlocked) {
    previewFor(item.hostId, item.hostLabel).linkLines.set(item.targetId, syncBlockedText(item, gt));
  }
  for (const [hostId, targets] of sendingTo) {
    previewFor(hostId, previews.get(hostId)?.label ?? hostId).parts.push(
      gt`start sending sign-ins to ${{ targets: targets.join(", ") }}`,
    );
  }
  for (const [hostId, targets] of stoppingTo) {
    previewFor(hostId, previews.get(hostId)?.label ?? hostId).parts.push(
      gt`stop sending sign-ins to ${{ targets: targets.join(", ") }}`,
    );
  }
  for (const [targetId, hosts] of receivingFrom) {
    previewFor(targetId, previews.get(targetId)?.label ?? targetId).parts.push(
      gt`receive sign-ins from ${{ hosts: hosts.join(", ") }}`,
    );
  }
  const machinePreviews = [...previews.entries()].filter(
    ([, preview]) =>
      preview.settingsText !== null ||
      (preview.parts.length > 0 &&
        !(preview.settingsKind === "already" && preview.parts.length === 1)),
  );

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && busy) return;
        onOpenChange(next);
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>
            <T>Home machines</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Home machines are the ones you work from. Only they start agent links and send
              provider sign-ins, and only over links where you turn that on. Every other machine is
              a worker that only receives links. Choosing changes no existing link, sign-in or
              access until you save.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {!setting.available ? (
            <p className="mb-2 text-xs text-muted-foreground">
              {m(PRIMARY_SETTINGS_UNAVAILABLE_MESSAGE)}
            </p>
          ) : null}
          {rows.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              <T>Add an environment first. Machines this app saves or links to are listed here.</T>
            </p>
          ) : (
            <ul className="-mx-3 sm:-mx-4">
              {rows.map(({ environmentId, label, environment }) => {
                const home = chosen.has(environmentId);
                const index = draftHomes.indexOf(environmentId);
                return (
                  <li key={environmentId}>
                    <EnvironmentRow
                      kind={
                        environment
                          ? resolveEnvironmentMachineKind(environment.serverConfig)
                          : "server"
                      }
                      label={label}
                      subtitle={
                        !known.has(environmentId) ? (
                          gt`Not found in this app or its links`
                        ) : environment ? (
                          <EnvironmentTransportLabel environment={environment} />
                        ) : (
                          gt`Known only through a link`
                        )
                      }
                    >
                      <div className="flex items-center gap-1">
                        {home ? (
                          <>
                            <Button
                              size="icon-xs"
                              variant="ghost"
                              aria-label={gt`Move ${{ label }} left in the home row`}
                              disabled={!editable || busy || index <= 0}
                              onClick={() => {
                                edited();
                                setDraftHomes(moveHomeEnvironment(draftHomes, environmentId, -1));
                              }}
                            >
                              <ArrowUpIcon aria-hidden />
                            </Button>
                            <Button
                              size="icon-xs"
                              variant="ghost"
                              aria-label={gt`Move ${{ label }} right in the home row`}
                              disabled={!editable || busy || index >= draftHomes.length - 1}
                              onClick={() => {
                                edited();
                                setDraftHomes(moveHomeEnvironment(draftHomes, environmentId, 1));
                              }}
                            >
                              <ArrowDownIcon aria-hidden />
                            </Button>
                          </>
                        ) : null}
                        <Switch
                          aria-label={gt`${{ label }} is a home machine`}
                          checked={home}
                          disabled={!editable || busy}
                          onCheckedChange={(next) => {
                            edited();
                            setDraftHomes(toggleHomeEnvironment(draftHomes, environmentId, next));
                          }}
                        />
                      </div>
                    </EnvironmentRow>
                  </li>
                );
              })}
            </ul>
          )}
          {plan.targets.length > 0 ? (
            <div className="mt-4 space-y-2">
              <label className="flex cursor-pointer items-start gap-2.5 text-sm has-data-disabled:cursor-default">
                <Checkbox
                  checked={shareConsent}
                  disabled={busy || !editable}
                  onCheckedChange={(checked) => {
                    edited();
                    setShareConsent(Boolean(checked));
                  }}
                />
                <span className="min-w-0 space-y-0.5">
                  <span className="block font-medium text-foreground">
                    <T>Also send provider sign-ins to these machines</T>
                  </span>
                  <span className="block text-xs text-muted-foreground">
                    <T>
                      Choosing a home doesn’t share sign-ins. Only homes can send them over
                      full-access links. Turn off Don’t sync for each machine you want to include.
                    </T>
                  </span>
                </span>
              </label>
              <ul className="space-y-1.5">
                {plan.targets.map((target) => (
                  <li key={target.environmentId} className="flex items-center gap-2">
                    <span className="min-w-0 flex-1 truncate text-sm">
                      {target.label}
                      {target.currentlySyncing ? (
                        <span className="text-muted-foreground">
                          {" "}
                          · <T>sign-ins on now</T>
                        </span>
                      ) : savedIds.length > 0 ? (
                        <span className="text-muted-foreground">
                          {" "}
                          · <T>off now</T>
                        </span>
                      ) : null}
                    </span>
                    <span className="flex shrink-0 items-center gap-2">
                      <span className="text-xs text-muted-foreground">
                        <T>Don’t sync</T>
                      </span>
                      <Switch
                        aria-label={gt`Don’t sync sign-ins to ${{ label: target.label }}`}
                        checked={excludedSet.has(target.environmentId)}
                        disabled={busy || !editable}
                        onCheckedChange={(next) =>
                          setTargetExcluded(target.environmentId, Boolean(next))
                        }
                      />
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          <div className="mt-4 space-y-2">
            <p className="text-sm font-medium text-foreground">
              <T>What saving will change</T>
            </p>
            <p className="text-xs text-muted-foreground">
              <T>
                Saving updates each named machine’s own settings with this same home list. It
                creates no new links and grants no new access.
              </T>
            </p>
            {draftHomes.length === 0 && savedIds.length > 0 ? (
              <p className="text-xs text-muted-foreground">
                <T>Removing the last home lets every machine start links again.</T>
              </p>
            ) : null}
            {machinePreviews.length === 0 &&
            plan.loadingHosts.length === 0 &&
            plan.refreshingHosts.length === 0 &&
            plan.uncertainHosts.length === 0 &&
            !primaryUnavailable ? (
              <p className="text-sm text-muted-foreground" role="status">
                <T>Nothing will change.</T>
              </p>
            ) : (
              <ul className="space-y-2 text-sm">
                {machinePreviews.map(([environmentId, preview]) => (
                  <li key={environmentId}>
                    {preview.settingsText !== null ? (
                      <span className="text-muted-foreground">
                        <span className="font-medium text-foreground">{preview.label}</span> ·{" "}
                        {preview.settingsText}
                      </span>
                    ) : (
                      <span>
                        <span className="font-medium">{preview.label}</span> ·{" "}
                        {preview.parts.join(" · ")}
                      </span>
                    )}
                    {preview.linkLines.size > 0 ? (
                      <details>
                        <summary className="cursor-pointer text-xs text-muted-foreground">
                          {gt`Link changes for ${{ label: preview.label }}`}
                        </summary>
                        <ul className="mt-1 space-y-0.5 pl-4">
                          {Array.from(preview.linkLines, ([targetId, line]) => (
                            <li key={targetId}>{line}</li>
                          ))}
                        </ul>
                      </details>
                    ) : null}
                  </li>
                ))}
                {primaryUnavailable ? (
                  <li className="text-muted-foreground">
                    {gt`Can't save on this app's server here`}
                  </li>
                ) : null}
                {plan.loadingHosts.map((host) => (
                  <li key={host.environmentId} className="text-muted-foreground">
                    {gt`Reading links from ${{ label: host.label }}. Link changes will wait.`}
                  </li>
                ))}
                {plan.refreshingHosts.map((host) => (
                  <li key={host.environmentId} className="text-muted-foreground">
                    {gt`Refreshing links from ${{ label: host.label }}. Link changes will wait.`}
                  </li>
                ))}
                {plan.uncertainHosts.map((host) => (
                  <li key={host.environmentId} className="text-muted-foreground">
                    {gt`Couldn’t read links from ${{ label: host.label }}. Link changes will be skipped.`}
                  </li>
                ))}
              </ul>
            )}
            {outcomes.length > 0 ? (
              <div className="space-y-1">
                <ul className="space-y-1 text-sm" role="status">
                  {outcomes.map((outcome) => (
                    <li key={outcome.key}>
                      {outcome.ok
                        ? gt`Updated ${{ label: outcome.label }}`
                        : gt`Couldn't update ${{ label: outcome.label }}`}
                    </li>
                  ))}
                </ul>
                {outcomes.some((outcome) => !outcome.ok) ? (
                  <p className="text-xs text-muted-foreground">
                    <T>Some machines weren’t updated. Fix the problem and save again to retry.</T>
                  </p>
                ) : null}
              </div>
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter>
          {draftHomes.length > 0 ? (
            <Button
              variant="ghost"
              disabled={!editable || busy}
              onClick={() => {
                edited();
                setDraftHomes([]);
              }}
            >
              <T>Clear home machines</T>
            </Button>
          ) : null}
          <DialogClose disabled={busy} render={<Button variant="outline" type="button" />}>
            <T>Cancel</T>
          </DialogClose>
          <Button disabled={!editable || busy} onClick={() => void save()}>
            {busy ? gt`Saving…` : gt`Save home machines`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
