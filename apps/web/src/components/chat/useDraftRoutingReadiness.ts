import { useAtomValue } from "@effect/atom-react";
import { isProviderWorkspaceSnapshotScanning } from "@t3tools/client-runtime/providerSkills";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ModelSelection, ServerProvider } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { routingChecksForSelections } from "./draftRoutingModel";
import { providerWorkspaceSnapshotRefresh } from "./useProviderWorkspaceSnapshotRefresh";

type Scan = Parameters<typeof providerWorkspaceSnapshotRefresh>[0];
type RoutingCheck = (
  input: Parameters<typeof serverEnvironment.verifyRoutingProvider.run>[1],
  call: { readonly signal: AbortSignal },
) => Promise<AtomCommandResult<{ readonly providers: readonly ServerProvider[] }, unknown>>;

const scansPending = Atom.family((targets: readonly Scan[]) =>
  Atom.make((get) => {
    // Read every target before testing for pending work so independent scans start together.
    const states = targets.map((target) => get(providerWorkspaceSnapshotRefresh(target)));
    return states.some(
      (state) => state.requestInFlight || isProviderWorkspaceSnapshotScanning(state),
    );
  }),
);

export async function refreshRoutingAccounts(input: {
  readonly environmentId: EnvironmentId;
  readonly providers: readonly ServerProvider[];
  readonly selections: readonly ModelSelection[];
  readonly cwd: string | undefined;
  readonly check: RoutingCheck;
  readonly timeoutMs?: number | undefined;
}): Promise<readonly ServerProvider[]> {
  const signal = AbortSignal.timeout(input.timeoutMs ?? 15_000);
  const accounts = await Promise.all(
    routingChecksForSelections(input.providers, input.selections, input.cwd).map(
      async (checkInput) => {
        const previous = input.providers.find(
          (provider) => provider.instanceId === checkInput.instanceId,
        );
        const scopedSession =
          input.cwd && (previous?.driver === "devin" || previous?.driver === "acpRegistry");
        let result: AtomCommandResult<{ readonly providers: readonly ServerProvider[] }, unknown>;
        try {
          result = await input.check(
            {
              environmentId: input.environmentId,
              input: scopedSession ? { ...checkInput, cwd: input.cwd } : checkInput,
            },
            { signal },
          );
        } catch {
          return [];
        }
        if (result._tag !== "Success" || result.value.providers.length !== 1) return [];
        const account = result.value.providers[0];
        return account &&
          account.instanceId === checkInput.instanceId &&
          account.driver === previous?.driver
          ? [account]
          : [];
      },
    ),
  );
  return accounts.some((account) => account.length === 0) ? [] : accounts.flat();
}

export function useDraftRoutingReadiness(scans: readonly Scan[]) {
  const scanning = useAtomValue(scansPending(scans));
  const check = useAtomCommand(serverEnvironment.verifyRoutingProvider, { reportFailure: false });
  const refreshAccounts = (
    environmentId: EnvironmentId,
    providers: readonly ServerProvider[],
    selections: readonly ModelSelection[],
    cwd: string | undefined,
  ) => refreshRoutingAccounts({ environmentId, providers, selections, cwd, check });
  return { scanning, refreshAccounts };
}
