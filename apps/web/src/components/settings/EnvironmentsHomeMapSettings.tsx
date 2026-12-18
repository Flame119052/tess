import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  type EnvironmentId,
  peerLinkProviderLoginSync,
  requiredScopesForServerSettingsPatch,
  resolveEnvironmentMachineKind,
} from "@t3tools/contracts";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import { T, useGT, useMessages } from "gt-react";
import { ArrowDownIcon, ArrowUpIcon } from "lucide-react";
import { type ReactNode, useContext, useRef, useState } from "react";

import {
  PRIMARY_SETTINGS_UNAVAILABLE_MESSAGE,
  usePrimarySettings,
  usePrimarySettingsAvailable,
} from "~/hooks/useSettings";
import { usePrimaryEnvironment, useEnvironments } from "~/state/environments";
import { environmentSession, sessionHasScope } from "~/state/session";
import { Atom } from "effect/reactivity";
import { environmentAtomList, environmentIdsKey } from "~/state/environmentAtomList";
import { peerLinkEnvironment, peerLinkListsAtom, useLinkedEnvironments } from "~/state/peerLinks";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { toastManager } from "../ui/toast";
import {
  ProviderSignInRoutes,
  sharingNeedsAttention,
  sharingReceipt,
} from "./ProviderSignInRoutes";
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
  signInChoice,
  sameHomeIds,
  sameRoute,
  type SignInChoice,
  type SignInRoute,
  matchesEnrollmentPreview,
  enrollmentNeedsRetry,
  chosenHomeLinksPending,
  planAllWorkers,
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
}

export function useHomeEnvironmentSetting(): HomeEnvironmentSetting {
  return {
    ids: usePrimarySettings((settings) => settings.homeEnvironmentIds),
    available: usePrimarySettingsAvailable(),
  };
}

export interface HomeEditor {
  readonly section: "homes" | "sign-ins";
  readonly initialHomes?: ReadonlyArray<EnvironmentId>;
}

const scopes = requiredScopesForServerSettingsPatch({ homeEnvironmentIds: [] });
const canSaveHomes = Atom.family((id: EnvironmentId) =>
  Atom.make((get) => {
    const session = get(environmentSession.sessionStateAtom(id));
    return (
      get(serverEnvironment.updateSettings.permissionAtom(id)) &&
      scopes.every((scope) => sessionHasScope(session, scope))
    );
  }),
);
export const canSaveHomesList = environmentAtomList("homes:can-save", canSaveHomes);
export const canShareList = environmentAtomList(
  "homes:can-share",
  peerLinkEnvironment.setProviderLoginSync.permissionAtom,
);

/**
 * Home mode's link rule as saved, for every link flow: which machines may start agent links and
 * send provider sign-ins over them. Null with no home chosen.
 */
export function useHomeLinkPolicy(): HomeLinkPolicy {
  return homeLinkPolicy(usePrimarySettings((settings) => settings.homeEnvironmentIds));
}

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
  if (item.reason === "source-restricted")
    return gt`Choose a source for ${{ machine: item.targetLabel }} in Provider sign-ins.`;
  if (item.reason === "link-changed")
    return gt`The link from ${{ host: item.hostLabel }} to ${{ target: item.targetLabel }} changed. Review it again.`;
  return gt`Check the connection and permissions for ${{ host: item.hostLabel }} → ${{ target: item.targetLabel }}.`;
};

interface EnrollmentOutcome {
  readonly key: string;
  readonly label: string;
  readonly ok: boolean;
  readonly message?: string;
  readonly attention?: boolean;
}

export function HomeEnvironmentsDialog({
  editor,
  onClose,
  setting,
  renderLink,
  renderRecovery,
}: {
  readonly editor: HomeEditor;
  readonly onClose: () => void;
  readonly setting: HomeEnvironmentSetting;
  readonly renderLink: (hostId: EnvironmentId, busy: boolean) => ReactNode;
  readonly renderRecovery: (route: SignInRoute, busy: boolean) => ReactNode;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environments } = useEnvironments();
  const primary = usePrimaryEnvironment();
  const linked = useLinkedEnvironments(primary?.environmentId ?? null);
  // Keep the previous senders in the retry plan even after the primary has accepted a new list.
  const [originalHomes] = useState(setting.ids);
  const savedIds = [...new Set([...originalHomes, ...setting.ids])];
  const [draftHomes, setDraftHomes] = useState(editor.initialHomes ?? setting.ids);
  const [section, setSection] = useState(editor.section);
  const [syncChoices, setSyncChoices] = useState<ReadonlyArray<SignInChoice>>([]);
  const [busy, setBusy] = useState(false);
  const [allWorkersDraft, setAllWorkersDraft] = useState<boolean | null>(null);
  const [backupsDraft, setBackupsDraft] = useState<boolean | null>(null);
  const [outcomes, setOutcomes] = useState<ReadonlyArray<EnrollmentOutcome>>([]);
  const inFlight = useRef(false);
  const selectedSection = useRef<HTMLButtonElement>(null);
  const registry = useContext(RegistryContext);
  const syncProvidersNow = useAtomCommand(peerLinkEnvironment.syncProvidersNow, {
    label: "send sign-ins to every worker now",
    reportFailure: false,
  });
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
  const hostKey = environmentIdsKey(relevantHostIds);
  const lists = useAtomValue(peerLinkListsAtom(hostKey));
  const savePermissions = useAtomValue(
    canSaveHomesList(
      environmentIdsKey(environments.map((environment) => environment.environmentId)),
    ),
  );
  const sharePermissions = useAtomValue(canShareList(hostKey));
  const mayWriteSettings = (id: EnvironmentId) => registry.get(canSaveHomes(id));
  const maySetLoginSync = (id: EnvironmentId) =>
    registry.get(peerLinkEnvironment.setProviderLoginSync.permissionAtom(id));
  const linksByHost: ReadonlyArray<EnrollmentHostLinks> = relevantHostIds.map((hostId, index) => {
    const list = lists[index];
    const settled = list?._tag === "Success" && !list.waiting;
    return {
      hostId,
      hostLabel: savedById.get(hostId)?.label ?? hostId,
      canSetLoginSync: sharePermissions[index] === true,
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
    environments.map((environment, index) => [
      environment.environmentId,
      {
        environmentId: environment.environmentId,
        label: environment.label,
        known: true,
        connected: environment.connection.phase === "connected",
        currentHomeIds: environment.serverConfig?.settings?.homeEnvironmentIds ?? null,
        signInSource: environment.serverConfig?.settings?.providerSignInSource,
        canWriteSettings: savePermissions[index] === true,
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
  const plan = planHomeEnrollment({
    machines: enrollmentMachines,
    selectedHomes: draftHomes,
    previouslyChosenHomes: savedIds,
    linksByHost,
    signInChoices: syncChoices,
  });
  const chosenHosts = draftHomes.map(
    (hostId) =>
      linksByHost.find((host) => host.hostId === hostId) ?? {
        hostId,
        hostLabel: machineInputs.get(hostId)?.label ?? hostId,
        links: [],
        canSetLoginSync: false,
        state: "error" as const,
      },
  );
  const machineLabel = (id: EnvironmentId | undefined) =>
    id === undefined ? "" : (machineInputs.get(id)?.label ?? id);
  const primaryId = primary?.environmentId ?? null;
  const primaryChanged = !sameHomeIds(draftHomes, setting.ids);
  const allWorkersPlan = planAllWorkers(
    draftHomes,
    environments.map((environment) => ({
      environmentId: environment.environmentId,
      supported:
        environment.serverConfig?.environment.capabilities.providerSignInsToWorkers === true,
      enabled: environment.serverConfig?.settings?.providerSignInsToWorkers === true,
    })),
    allWorkersDraft,
  );
  const allWorkers = allWorkersPlan.value;
  const allWorkersSupported = allWorkersPlan.supported;
  const allWorkersWrites = allWorkersPlan.writes;
  // Backups ride on the home-wide choice and need a second home; losing either turns them off.
  const backupHomes = environments.map((environment) => ({
    environmentId: environment.environmentId,
    supported: environment.serverConfig?.environment.capabilities.providerSignInBackups === true,
    enabled: environment.serverConfig?.settings?.providerSignInBackups === true,
  }));
  const backupsChoice = planAllWorkers(draftHomes, backupHomes, backupsDraft);
  const backupsOffered = backupsChoice.supported && draftHomes.length >= 2;
  const backupsPlan = planAllWorkers(
    draftHomes,
    backupHomes,
    backupsOffered && allWorkers ? backupsChoice.value : false,
  );
  const backups = backupsPlan.value;
  const backupsWrites = backupsPlan.writes;
  const edited = () => setOutcomes([]);

  const save = async () => {
    if (inFlight.current || busy || !editable || readingLinks) return;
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
      const ok =
        result._tag === "Success" &&
        !isAtomCommandInterrupted(result) &&
        sameHomeIds(result.value.homeEnvironmentIds, draftHomes);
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
      const preview = linksByHost.find((host) => host.hostId === hostId);
      const link = preview?.links.find((link) => link.environmentId === targetId);
      const key = `sync:${hostId}:${targetId}`;
      const pair = `${preview?.hostLabel ?? hostId} → ${label}`;
      if (!link || !maySetLoginSync(hostId)) {
        record(key, pair, false);
        return false;
      }
      const result = await setLoginSync({
        environmentId: hostId,
        input: { environmentId: targetId, enabled, expectedLinkedAt: link.linkedAt },
      });
      if (result._tag !== "Success" || isAtomCommandInterrupted(result)) {
        record(key, pair, false);
        return false;
      }
      const ok =
        result.value.link.environmentId === targetId &&
        result.value.link.providerLoginSync === enabled;
      if (ok && enabled) {
        const message = sharingReceipt(gt, label, result.value);
        done.push({
          key,
          label: pair,
          ok,
          message,
          attention: sharingNeedsAttention(result.value),
        });
      } else record(key, pair, ok);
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
        if (!primaryOk || !eligible.has(item.environmentId) || !mayClear(item.environmentId)) {
          record(`settings:${item.environmentId}`, item.label, false);
          continue;
        }
        await writeSettings(item.environmentId, item.label);
      }
      // Save the backup role with the grant so a new backup cannot push as a main home first.
      for (const id of new Set([...allWorkersWrites, ...backupsWrites])) {
        const label = machineLabel(id);
        const sharingChanged = allWorkersWrites.includes(id);
        const backupsChanged = backupsWrites.includes(id);
        if (!primaryOk || settingsOk.get(id) === false || !mayWriteSettings(id)) {
          record(`sharing:${id}`, label, false);
          continue;
        }
        const result = await persistSettings({
          environmentId: id,
          input: {
            patch: {
              ...(sharingChanged ? { providerSignInsToWorkers: allWorkers } : {}),
              ...(backupsChanged ? { providerSignInBackups: backups } : {}),
            },
          },
        });
        const saved =
          result._tag === "Success" &&
          !isAtomCommandInterrupted(result) &&
          (!sharingChanged || result.value.providerSignInsToWorkers === allWorkers) &&
          (!backupsChanged || result.value.providerSignInBackups === backups);
        record(`sharing:${id}`, label, saved);
        if (saved && allWorkers) void syncProvidersNow({ environmentId: id, input: {} });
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
        record("save", gt`Your machines`, false);
      })
      .finally(() => {
        inFlight.current = false;
        setBusy(false);
      });
    setOutcomes(done);
    const pending = enrollmentNeedsRetry(
      plan,
      primaryChanged,
      savedIds.filter((id) => !draftHomes.includes(id)),
    );
    if (primaryOk && !pending && done.length > 0 && done.every((outcome) => outcome.ok)) {
      const messages = done.flatMap((item) => (item.message ? [item.message] : []));
      toastManager.add({
        type: done.some((item) => item.attention) ? "info" : "success",
        title: messages.length === 1 ? messages[0]! : gt`Changes saved`,
        ...(messages.length > 1 ? { description: messages.join(" · ") } : {}),
      });
      onClose();
    }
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
  const editable =
    setting.available && primary?.connection.phase === "connected" && primary.serverConfig != null;
  const change = (route: SignInRoute, enabled: boolean) => {
    edited();
    setSyncChoices((current) => {
      const remaining = current.filter((choice) => !sameRoute(choice, route));
      if (peerLinkProviderLoginSync(route.link) === enabled) return remaining;
      return [...remaining, signInChoice(route, enabled)];
    });
  };
  const writeLabels = new Map<EnvironmentId, string>();
  for (const item of plan.settings) {
    if (item.kind === "write") writeLabels.set(item.environmentId, item.label);
  }
  if (primaryChanged && primary) writeLabels.set(primary.environmentId, primary.label);
  const alerts = [
    ...new Set([
      ...plan.settings.flatMap((item) =>
        item.kind === "blocked" ? [settingsBlockedText(item.reason, item.label, gt)] : [],
      ),
      ...plan.syncBlocked.map((item) => syncBlockedText(item, gt)),
      ...[...plan.uncertainHosts, ...plan.loadingHosts, ...plan.refreshingHosts]
        .filter((host) => !draftHomes.includes(host.environmentId))
        .map((host) => gt`Check links from ${{ label: host.label }} before removing this machine.`),
    ]),
  ];
  const hasChanges =
    writeLabels.size > 0 ||
    plan.syncEnable.length > 0 ||
    plan.syncDisable.length > 0 ||
    allWorkersWrites.length > 0 ||
    backupsWrites.length > 0;
  const readingLinks = chosenHomeLinksPending(plan, draftHomes);
  const setHomes = (ids: ReadonlyArray<EnvironmentId>) => {
    edited();
    setDraftHomes(ids);
    setSyncChoices((current) => current.filter((choice) => ids.includes(choice.hostId)));
  };
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !busy) onClose();
      }}
    >
      <DialogPopup initialFocus={selectedSection}>
        <DialogHeader>
          <DialogTitle>
            <T>Machine sharing</T>
          </DialogTitle>
          <DialogDescription>
            {section === "homes"
              ? gt`Choose the computers you work from. Only your machines can start links. Sign-in sharing is separate.`
              : gt`Choose which machines get supported provider sign-ins from each of your machines. Each switch works in one direction.`}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="mb-3 overflow-x-auto">
            <ToggleGroup
              variant="segmented"
              aria-label={gt`Machine sharing`}
              value={[section]}
              onValueChange={(values) => {
                const next = values[0];
                if (next === "homes" || next === "sign-ins") setSection(next);
              }}
            >
              <Toggle
                value="homes"
                ref={section === "homes" ? selectedSection : undefined}
              >{gt`Your machines`}</Toggle>
              <Toggle
                value="sign-ins"
                ref={section === "sign-ins" ? selectedSection : undefined}
              >{gt`Provider sign-ins`}</Toggle>
            </ToggleGroup>
          </div>
          {!setting.available ? (
            <p className="mb-2 text-xs text-muted-foreground">
              {m(PRIMARY_SETTINGS_UNAVAILABLE_MESSAGE)}
            </p>
          ) : null}
          {section === "sign-ins" && allWorkersSupported ? (
            <label className="mb-3 flex items-start justify-between gap-3 text-sm">
              <span className="min-w-0">
                <span className="block font-medium">{gt`Share sign-ins with every remote server`}</span>
                <span className="block text-xs text-muted-foreground">
                  {gt`Includes remote servers linked later. Each one can still turn off sign-ins or a provider.`}
                </span>
              </span>
              <Switch
                checked={allWorkers}
                disabled={!editable || busy}
                onCheckedChange={(checked) => {
                  edited();
                  setAllWorkersDraft(Boolean(checked));
                }}
                aria-label={gt`Share sign-ins with every remote server`}
              />
            </label>
          ) : null}
          {section === "sign-ins" && allWorkersSupported && allWorkers && backupsOffered ? (
            <label className="mb-3 flex items-start justify-between gap-3 text-sm">
              <span className="min-w-0">
                <span className="block font-medium">{gt`Use your other machines as backups`}</span>
                <span className="block text-xs text-muted-foreground">
                  {gt`Remote servers get sign-ins from ${{ main: machineLabel(draftHomes[0]) }}. While it is unreachable, the next machine in your list stands in for the same account and gives way when it returns.`}
                </span>
              </span>
              <Switch
                checked={backups}
                disabled={!editable || busy}
                onCheckedChange={(checked) => {
                  edited();
                  setBackupsDraft(Boolean(checked));
                }}
                aria-label={gt`Use your other machines as backups`}
              />
            </label>
          ) : null}
          {section === "sign-ins" ? (
            <ProviderSignInRoutes
              coverage={(route) => {
                if (!allWorkersSupported || !allWorkers || allWorkersWrites.length > 0) return null;
                if (draftHomes.includes(route.targetId)) return "home";
                // Mirrors the server: only a worker whose own list names this home is covered.
                const list = machineInputs.get(route.targetId)?.currentHomeIds;
                if (list == null) return null;
                if (list.length === 0) return "joining";
                return list.includes(route.hostId) ? "worker" : "outside";
              }}
              hosts={chosenHosts}
              routes={plan.routes}
              disabled={!editable || busy}
              chooseHomes={() => setSection("homes")}
              change={change}
              renderLink={(hostId) => renderLink(hostId, busy || !editable)}
              renderRecovery={(route) => renderRecovery(route, busy || !editable)}
              refresh={(id) =>
                registry.refresh(peerLinkEnvironment.list({ environmentId: id, input: {} }))
              }
            />
          ) : rows.length === 0 ? (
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
                        {home && backups ? (
                          <span className="me-1 text-xs text-muted-foreground">
                            {index === 0 ? gt`Main` : gt`Backup ${{ rank: index }}`}
                          </span>
                        ) : null}
                        {home ? (
                          <>
                            <Button
                              size="icon-xs"
                              variant="ghost"
                              aria-label={gt`Move ${{ label }} up`}
                              disabled={!editable || busy || index <= 0}
                              onClick={() => {
                                edited();
                                setHomes(moveHomeEnvironment(draftHomes, environmentId, -1));
                              }}
                            >
                              <ArrowUpIcon aria-hidden />
                            </Button>
                            <Button
                              size="icon-xs"
                              variant="ghost"
                              aria-label={gt`Move ${{ label }} down`}
                              disabled={!editable || busy || index >= draftHomes.length - 1}
                              onClick={() => {
                                edited();
                                setHomes(moveHomeEnvironment(draftHomes, environmentId, 1));
                              }}
                            >
                              <ArrowDownIcon aria-hidden />
                            </Button>
                          </>
                        ) : null}
                        <Switch
                          aria-label={gt`${{ label }} is your machine`}
                          checked={home}
                          disabled={!editable || busy || (!home && environment === null)}
                          onCheckedChange={(next) => {
                            edited();
                            setHomes(toggleHomeEnvironment(draftHomes, environmentId, next));
                          }}
                        />
                      </div>
                    </EnvironmentRow>
                  </li>
                );
              })}
            </ul>
          )}
          {section === "homes" && draftHomes.length > 0 ? (
            <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
              <Button
                variant="ghost-muted"
                size="xs"
                disabled={!editable || busy}
                onClick={() => setHomes([])}
              >{gt`Clear your machines`}</Button>
              <Button
                size="xs"
                variant="outline"
                onClick={() => setSection("sign-ins")}
              >{gt`Choose who receives sign-ins`}</Button>
            </div>
          ) : null}
          {draftHomes.length === 0 && savedIds.length > 0 ? (
            <p className="mt-3 text-xs text-warning">
              <T>Clearing the last of your machines lets every machine start links again.</T>
            </p>
          ) : null}
          {hasChanges ? (
            <div className="mt-3 space-y-1 border-t border-border/60 pt-3 text-xs text-muted-foreground">
              <p className="font-medium text-foreground">
                <T>What will change</T>
              </p>
              {writeLabels.size > 0 ? (
                <p>{gt`Update the list of your machines on ${{ machines: [...writeLabels.values()].join(", ") }}`}</p>
              ) : null}
              {backupsWrites.length > 0 ? (
                <p>
                  {backups
                    ? gt`Remote servers get sign-ins from ${{ main: machineLabel(draftHomes[0]) }}, then ${{ backups: draftHomes.slice(1).map(machineLabel).join(", ") }} while it is down`
                    : gt`Remote servers get sign-ins from your main machine only`}
                </p>
              ) : null}
              {plan.syncDisable.map((item) => (
                <p
                  key={JSON.stringify([item.hostId, item.targetId])}
                >{gt`Stop sending provider sign-ins from ${{ host: item.hostLabel }} to ${{ target: item.targetLabel }}`}</p>
              ))}
              {plan.syncEnable.map((item) => (
                <p
                  key={JSON.stringify([item.hostId, item.targetId])}
                >{gt`Send provider sign-ins from ${{ host: item.hostLabel }} to ${{ target: item.targetLabel }}`}</p>
              ))}
            </div>
          ) : null}
          {alerts.length > 0 ? (
            <details
              className="mt-3 text-xs text-muted-foreground"
              open={outcomes.length > 0 || plan.syncBlocked.length > 0}
            >
              <summary className="cursor-pointer font-medium text-warning">
                {gt`Needs attention`} · {alerts.length}
              </summary>
              <ul className="mt-1 list-disc space-y-1 pl-4">
                {alerts.map((alert) => (
                  <li key={alert}>{alert}</li>
                ))}
              </ul>
              <Button
                size="xs"
                variant="outline"
                disabled={busy}
                onClick={() => {
                  for (const id of relevantHostIds) {
                    registry.refresh(peerLinkEnvironment.list({ environmentId: id, input: {} }));
                  }
                }}
              >{gt`Refresh`}</Button>
              {plan.syncBlocked.length > 0 ? (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={busy}
                  onClick={() => {
                    edited();
                    setSyncChoices((current) =>
                      current.filter(
                        (choice) => !plan.syncBlocked.some((blocked) => sameRoute(blocked, choice)),
                      ),
                    );
                  }}
                >{gt`Discard unavailable changes`}</Button>
              ) : null}
            </details>
          ) : null}
          {outcomes.length > 0 ? (
            <div role="status" className="mt-3 space-y-1 text-xs">
              {outcomes.map((outcome) => (
                <p
                  key={outcome.key}
                  className={outcome.ok ? "text-muted-foreground" : "text-destructive"}
                >
                  {outcome.message ??
                    (outcome.ok
                      ? gt`Updated ${{ label: outcome.label }}`
                      : gt`Couldn't update ${{ label: outcome.label }}`)}
                </p>
              ))}
              {outcomes.some((outcome) => !outcome.ok) ? (
                <p>
                  <T>Check the connection and Tess version, then save again to retry.</T>
                </p>
              ) : null}
            </div>
          ) : null}
        </DialogPanel>
        <DialogFooter>
          <DialogClose disabled={busy} render={<Button variant="outline" type="button" />}>
            {outcomes.length > 0 ? gt`Close` : gt`Cancel`}
          </DialogClose>
          <Button
            disabled={!editable || busy || readingLinks || !hasChanges}
            onClick={() => void save()}
          >
            {busy ? gt`Saving…` : readingLinks ? gt`Reading links…` : gt`Save changes`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
