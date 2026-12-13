import { useAtomValue } from "@effect/atom-react";
import { isProviderWorkspaceSnapshotScanning } from "@t3tools/client-runtime/providerSkills";
import type { EnvironmentId, ModelSelection, ServerProvider } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { routingChecksForSelections } from "./draftRoutingModel";
import { providerWorkspaceSnapshotRefresh } from "./useProviderWorkspaceSnapshotRefresh";

type Scan = Parameters<typeof providerWorkspaceSnapshotRefresh>[0];

const scansPending = Atom.family((targets: readonly Scan[]) =>
  Atom.make((get) => {
    // Read every target before testing for pending work so independent scans start together.
    const states = targets.map((target) => get(providerWorkspaceSnapshotRefresh(target)));
    return states.some(
      (state) => state.requestInFlight || isProviderWorkspaceSnapshotScanning(state),
    );
  }),
);

export function useDraftRoutingReadiness(scans: readonly Scan[]) {
  const scanning = useAtomValue(scansPending(scans));
  const check = useAtomCommand(serverEnvironment.verifyRoutingProvider, { reportFailure: false });
  const refreshAccounts = async (
    environmentId: EnvironmentId,
    providers: readonly ServerProvider[],
    selections: readonly ModelSelection[],
    cwd: string | undefined,
  ) => {
    const signal = AbortSignal.timeout(15_000);
    const accounts = await Promise.all(
      routingChecksForSelections(providers, selections, cwd).map(async (input) => {
        const previous = providers.find((provider) => provider.instanceId === input.instanceId);
        const scopedSession =
          cwd && (previous?.driver === "devin" || previous?.driver === "acpRegistry");
        const result = await check(
          { environmentId, input: scopedSession ? { ...input, cwd } : input },
          { signal },
        );
        if (result._tag !== "Success" || result.value.providers.length !== 1) return [];
        const account = result.value.providers[0];
        return account &&
          account.instanceId === input.instanceId &&
          account.driver === previous?.driver
          ? [account]
          : [];
      }),
    );
    return accounts.some((account) => account.length === 0) ? [] : accounts.flat();
  };
  return { scanning, refreshAccounts };
}
