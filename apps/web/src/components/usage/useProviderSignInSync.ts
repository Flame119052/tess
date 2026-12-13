import {
  AuthProvidersManageScope,
  type EnvironmentId,
  ProviderInstanceId,
} from "@t3tools/contracts";
import { planProviderSignInSync } from "@t3tools/client-runtime/state/peerLinks";
import type { LimitNoticeEntry } from "@t3tools/shared/usageLimitsCopy";
import { useGT } from "gt-react";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { peerLinkEnvironment } from "../../state/peerLinks";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { toastManager } from "../ui/toast";

/** The machine, account and driver one sign-in sync is for. */
type ProviderSignInSyncTarget = Pick<LimitNoticeEntry, "environmentId" | "instanceId" | "driver">;

// One row operation may try several homes; overlapping clicks must not send twice.
const providerSignInSyncsInFlight = new Set<string>();

/** Brings one account's sign-in to its own machine from a linked home, then rescans only that account. */
export function useProviderSignInSync() {
  const gt = useGT();
  const syncSignInFromLinked = useAtomCommand(peerLinkEnvironment.syncSignInFromLinkedMachines, {
    label: "sync provider sign-in from linked machines",
    reportFailure: false,
  });
  const pushSignInToLinked = useAtomCommand(peerLinkEnvironment.pushSignInToLinkedMachine, {
    label: "push provider sign-in to linked machine",
    reportFailure: false,
  });
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
    label: "refresh provider limits after sign-in sync",
  });
  const requestSync = async (entry: ProviderSignInSyncTarget) => {
    const environmentId = entry.environmentId as EnvironmentId;
    const reportSyncFailure = (reason: "machine" | "sharing" | "delivery") => {
      const title =
        reason === "machine"
          ? gt`Check that the machine is online and you can manage its providers.`
          : reason === "sharing"
            ? gt`Check home machines and sign-in sharing in Settings → Connections.`
            : gt`No machine confirmed delivery. Check this account in Settings → Providers.`;
      toastManager.add({ type: "error", title });
    };
    if (entry.instanceId === undefined || entry.driver === undefined) {
      reportSyncFailure("delivery");
      return;
    }
    const instanceId = ProviderInstanceId.make(entry.instanceId);
    const driver = entry.driver;
    const syncKey = JSON.stringify([environmentId, instanceId, driver]);
    if (providerSignInSyncsInFlight.has(syncKey)) return;
    providerSignInSyncsInFlight.add(syncKey);
    const deliver = async () => {
      const refreshDestination = () => {
        // Reload secrets and scan only the row's instance. `fresh` keeps this scan from
        // joining an ordinary scan that may have read the provider before the sign-in arrived.
        void refreshProviders({
          environmentId,
          input: { instanceId, fresh: true, reloadSecrets: true },
        });
      };
      const readPlan = () => {
        const currentPresentations = appAtomRegistry.get(
          environmentPresentations.presentationsWithProvidersAtom,
        );
        return planProviderSignInSync({
          targetEnvironmentId: environmentId,
          machines: [...currentPresentations].map(([candidateEnvironmentId, presentation]) => ({
            environmentId: candidateEnvironmentId,
            available: presentation.connection.phase === "connected",
            homeEnvironmentIds: presentation.serverConfig?.settings.homeEnvironmentIds ?? null,
            canManageProviders: readEnvironmentScope(
              candidateEnvironmentId,
              AuthProvidersManageScope,
            ),
          })),
        });
      };
      const plan = readPlan();
      if (plan.kind === "unavailable") {
        reportSyncFailure("machine");
        return;
      }
      if (plan.kind === "legacy-pull") {
        const result = await syncSignInFromLinked({
          environmentId,
          input: { instanceId, driver },
        });
        if (result._tag !== "Success" || result.value.machinesAsked === 0) {
          reportSyncFailure("delivery");
          return;
        }
        refreshDestination();
        return;
      }
      let onlyDenied = true;
      for (const homeEnvironmentId of plan.candidates) {
        const freshPlan = readPlan();
        if (
          freshPlan.kind !== "home-push" ||
          !freshPlan.candidates.some((candidate) => candidate === homeEnvironmentId)
        ) {
          continue;
        }
        const result = await pushSignInToLinked({
          environmentId: homeEnvironmentId,
          input: { targetEnvironmentId: environmentId, instanceId, driver },
        });
        if (result._tag === "Success" && result.value.outcome === "completed") {
          refreshDestination();
          return;
        }
        if (result._tag !== "Success" || result.value.outcome !== "denied") onlyDenied = false;
      }
      reportSyncFailure(onlyDenied ? "sharing" : "delivery");
    };
    await deliver().finally(() => {
      providerSignInSyncsInFlight.delete(syncKey);
    });
  };
  return requestSync;
}
