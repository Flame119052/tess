import {
  AuthProvidersManageScope,
  type EnvironmentId,
  type ProviderSyncDeliveryItem,
} from "@t3tools/contracts";
import { planProviderSignInSync } from "@t3tools/client-runtime/state/peerLinks";
import { useGT } from "gt-react";
import { useNavigate } from "@tanstack/react-router";
import { useSyncExternalStore } from "react";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { peerLinkEnvironment } from "../../state/peerLinks";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { toastManager } from "../ui/toast";
import {
  deliveryExplanation,
  deliveryNeedsAction,
  deliveryProviderName,
} from "../settings/providerDelivery";
import {
  deliverProviderSignInSync,
  providerSignInSharingSettingsRoute,
  providerSignInSyncFeedback,
  providerSignInSyncKey,
  providerSignInSyncPendingSnapshot,
  subscribeProviderSignInSyncPending,
  type ProviderSignInSyncOutcome,
  type ProviderSignInSyncTarget,
} from "./useProviderSignInSync.logic";

export type { ProviderSignInSyncTarget } from "./useProviderSignInSync.logic";

/** Whether this row's sign-in sync is in flight, updated as attempts start and settle. */
export function useProviderSignInSyncPending() {
  const pending = useSyncExternalStore(
    subscribeProviderSignInSyncPending,
    providerSignInSyncPendingSnapshot,
    providerSignInSyncPendingSnapshot,
  );
  return (entry: ProviderSignInSyncTarget) => {
    const key = providerSignInSyncKey(entry);
    return key !== null && pending.has(key);
  };
}

/** Brings one account's sign-in to its own machine from a linked home, then rescans only that account. */
export function useProviderSignInSync() {
  const gt = useGT();
  const navigate = useNavigate();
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
  return async (entry: ProviderSignInSyncTarget) => {
    const environmentId = entry.environmentId as EnvironmentId;
    const reportSyncOutcome = (outcome: ProviderSignInSyncOutcome | ProviderSyncDeliveryItem) => {
      const destination = appAtomRegistry
        .get(environmentPresentations.presentationsWithProvidersAtom)
        .get(environmentId)?.entry.target.label;
      if (typeof outcome === "object") {
        toastManager.add({
          type: deliveryNeedsAction(outcome) ? "error" : "info",
          title: [deliveryProviderName(outcome), destination].filter(Boolean).join(" · "),
          description: deliveryExplanation(gt, outcome),
        });
        return;
      }
      const feedback = providerSignInSyncFeedback(outcome);
      toastManager.add({
        type: feedback.type,
        title: feedback.title,
        description:
          outcome === "completed" && destination
            ? gt`This account’s sign-in was updated on ${{ machine: destination }}.`
            : feedback.description,
        ...(feedback.actionLabel === null
          ? {}
          : {
              actionProps: {
                children: feedback.actionLabel,
                onClick: () => {
                  void navigate(providerSignInSharingSettingsRoute);
                },
              },
            }),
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
          providerSignInSource: presentation.serverConfig?.settings.providerSignInSource ?? null,
          canManageProviders: readEnvironmentScope(
            candidateEnvironmentId,
            AuthProvidersManageScope,
          ),
        })),
      });
    };
    const outcome = await deliverProviderSignInSync(entry, {
      readPlan,
      syncFromLinked: async ({ environmentId, instanceId, driver }) => {
        const result = await syncSignInFromLinked({
          environmentId,
          input: { instanceId, driver },
        });
        return result._tag === "Success"
          ? { kind: "success", machinesAsked: result.value.machinesAsked }
          : { kind: "error" };
      },
      pushFromHome: async ({ homeEnvironmentId, targetEnvironmentId, instanceId, driver }) => {
        const result = await pushSignInToLinked({
          environmentId: homeEnvironmentId,
          input: { targetEnvironmentId, instanceId, driver },
        });
        return result._tag === "Success" ? { kind: "success", ...result.value } : { kind: "error" };
      },
      refreshDestination: ({ environmentId, instanceId }) => {
        // Reload secrets and scan only the row's instance. `fresh` keeps this scan from
        // joining an ordinary scan that may have read the provider before the sign-in arrived.
        void refreshProviders({
          environmentId,
          input: { instanceId, fresh: true, reloadSecrets: true },
        });
      },
    });
    if (outcome !== null) reportSyncOutcome(outcome);
  };
}
