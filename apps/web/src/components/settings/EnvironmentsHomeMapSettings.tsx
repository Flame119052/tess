import { type EnvironmentId, resolveEnvironmentMachineKind } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { ArrowDownIcon, ArrowUpIcon } from "lucide-react";
import { useState } from "react";

import {
  PRIMARY_SETTINGS_UNAVAILABLE_MESSAGE,
  usePrimarySettings,
  usePrimarySettingsAvailable,
  useUpdatePrimarySettings,
} from "~/hooks/useSettings";
import { usePrimaryEnvironment, useEnvironments } from "~/state/environments";
import { useLinkedEnvironments } from "~/state/peerLinks";
import { Button } from "../ui/button";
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

/**
 * Chooses the machines the owner works from. It changes only how Connections lays the fleet
 * out and which machines it offers to link from: no link, sign-in or access changes with it.
 */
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
  const { ids } = setting;
  const chosen = new Set(ids);
  // Chosen first, in row order, then the rest as listed; a chosen id no longer known stays, so
  // it can be removed.
  const rows = [
    ...ids.map(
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
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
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
              access.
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
                const index = ids.indexOf(environmentId);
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
                              disabled={!editable || index <= 0}
                              onClick={() =>
                                setting.save(moveHomeEnvironment(ids, environmentId, -1))
                              }
                            >
                              <ArrowUpIcon aria-hidden />
                            </Button>
                            <Button
                              size="icon-xs"
                              variant="ghost"
                              aria-label={gt`Move ${{ label }} right in the home row`}
                              disabled={!editable || index >= ids.length - 1}
                              onClick={() =>
                                setting.save(moveHomeEnvironment(ids, environmentId, 1))
                              }
                            >
                              <ArrowDownIcon aria-hidden />
                            </Button>
                          </>
                        ) : null}
                        <Switch
                          aria-label={gt`${{ label }} is a home machine`}
                          checked={home}
                          disabled={!editable}
                          onCheckedChange={(next) =>
                            setting.save(toggleHomeEnvironment(ids, environmentId, next))
                          }
                        />
                      </div>
                    </EnvironmentRow>
                  </li>
                );
              })}
            </ul>
          )}
        </DialogPanel>
        <DialogFooter>
          {ids.length > 0 ? (
            <Button variant="ghost" disabled={!editable} onClick={() => setting.save([])}>
              <T>Clear home machines</T>
            </Button>
          ) : null}
          <DialogClose render={<Button variant="outline" />}>
            <T>Done</T>
          </DialogClose>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
