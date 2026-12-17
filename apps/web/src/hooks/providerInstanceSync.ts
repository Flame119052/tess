import {
  planProviderInstanceSync,
  type ProviderInstanceSyncEnvironment,
  type ProviderInstanceSyncWrite,
} from "@t3tools/client-runtime/state/shared-settings";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  AuthProvidersManageScope,
  PROVIDER_DISPLAY_NAMES,
  type EnvironmentId,
  type ProviderDriverKind,
  type ProviderInstanceConfig,
  type ProviderInstanceConfigMap,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg } from "gt-react";

import { environmentCatalog } from "~/connection/catalog";
import { isHostedStaticApp } from "~/hostedPairing";
import { m } from "~/i18n/messages";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import type { AppRouter } from "~/router";
import { readEnvironment } from "~/state/environments";
import { primaryEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { serverEnvironment } from "~/state/server";
import { environmentSession, sessionHasScope } from "~/state/session";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { providerInstanceSyncBatch } from "./providerInstanceSyncBatch";

interface ProviderInstanceSyncTarget {
  readonly environmentId: EnvironmentId;
  readonly generation: number;
  /** Readable machines still seed the others; only these may be written to. */
  readonly writable: boolean;
  readonly instances: ProviderInstanceConfigMap;
  readonly removedProviderInstanceIds: ReadonlyArray<ProviderInstanceId>;
  /** This machine's own roster, from its loaded settings. */
  readonly homeEnvironmentIds: ReadonlyArray<EnvironmentId>;
  /** Drivers not known to be missing here; `null` until the machine reports its providers. */
  readonly runnableDrivers: ReadonlySet<ProviderDriverKind> | null;
}

interface ProviderInstanceSyncSnapshot {
  /** Connected, settings-loaded machines: the only possible sources and recipients. */
  readonly targets: ReadonlyArray<ProviderInstanceSyncTarget>;
  /** Targets plus unknown placeholders for connected machines whose settings have not loaded. */
  readonly environments: ReadonlyArray<ProviderInstanceSyncEnvironment>;
  readonly primaryEnvironmentId: EnvironmentId | null;
  /** Generation of the primary's live connection, or null when it is not a readable target. */
  readonly primaryGeneration: number | null;
  /** Primary's roster; `null` = desktop primary unavailable (gate), `undefined` = none (hosted). */
  readonly primaryHomeEnvironmentIds: ReadonlyArray<EnvironmentId> | null | undefined;
}

// A sorted driver list, so provider pushes that change only status or check times leave it
// equal and never replan. A turned-off provider reports `installed: false` without checking,
// so it counts as runnable: only a checked, missing, uninstallable CLI holds a copy back.
const runnableDriversKeyAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): string | null => {
    const providers = get(serverEnvironment.providersValueAtom(environmentId));
    if (providers === null) return null;
    const drivers = new Set(
      providers
        .filter((provider) => !provider.enabled || provider.installed || provider.setup?.canInstall)
        .map((provider) => String(provider.driver)),
    );
    return JSON.stringify([...drivers].toSorted());
  }).pipe(Atom.withLabel(`web-provider-instance-sync-runnable:${environmentId}`)),
);

const providerInstanceSyncTargetsAtom = Atom.make((get): ProviderInstanceSyncSnapshot => {
  const catalogIds = [...get(environmentCatalog.catalogValueAtom).entries.keys()];
  const connectedWithoutSettings: Array<EnvironmentId> = [];
  const targets = catalogIds.flatMap((environmentId) => {
    const generation = Option.match(
      AsyncResult.value(get(environmentCatalog.stateAtom(environmentId))),
      {
        onNone: () => null,
        onSome: (connection) => (connection.phase === "connected" ? connection.generation : null),
      },
    );
    const settings = get(serverEnvironment.settingsValueAtom(environmentId));
    const runnableKey = get(runnableDriversKeyAtom(environmentId));
    if (generation !== null && settings === null) connectedWithoutSettings.push(environmentId);
    return generation === null || settings === null
      ? []
      : [
          {
            environmentId,
            generation,
            writable: sessionHasScope(
              get(environmentSession.sessionStateAtom(environmentId)),
              AuthProvidersManageScope,
            ),
            instances: settings.providerInstances,
            removedProviderInstanceIds: settings.removedProviderInstanceIds,
            homeEnvironmentIds: settings.homeEnvironmentIds,
            runnableDrivers:
              runnableKey === null
                ? null
                : new Set(JSON.parse(runnableKey) as ReadonlyArray<ProviderDriverKind>),
          } satisfies ProviderInstanceSyncTarget,
        ];
  });
  // Connected machines whose settings have not loaded carry an unknown roster into the plan,
  // so they block the legacy mesh without ever seeding or receiving.
  const environments: ReadonlyArray<ProviderInstanceSyncEnvironment> = [
    ...targets,
    ...connectedWithoutSettings.map((environmentId): ProviderInstanceSyncEnvironment => ({
      environmentId,
      instances: {} as ProviderInstanceConfigMap,
      removedProviderInstanceIds: [],
      homeEnvironmentIds: null,
    })),
  ];
  // Tracked here so a primary change re-runs sync even when every target is otherwise unchanged.
  const primaryEnvironmentId = get(primaryEnvironmentIdAtom);
  const primary = targets.find((target) => target.environmentId === primaryEnvironmentId);
  return {
    targets,
    environments,
    primaryEnvironmentId,
    primaryGeneration: primary?.generation ?? null,
    primaryHomeEnvironmentIds:
      primary !== undefined ? primary.homeEnvironmentIds : isHostedStaticApp() ? undefined : null,
  };
}).pipe(Atom.withLabel("web-provider-instance-sync-targets"));

// One attempt per connection/roster/source state: unchanged state keeps the key stable,
// so a refused write is not retried on every settings push; a source change replans.
const attemptedWrites = new Set<string>();

const acpAgentId = (instance: ProviderInstanceConfig): string | undefined => {
  if (
    instance.driver !== "acpRegistry" ||
    instance.config === null ||
    typeof instance.config !== "object" ||
    Array.isArray(instance.config)
  ) {
    return undefined;
  }
  const agentId = (instance.config as { readonly agentId?: unknown }).agentId;
  return typeof agentId === "string" ? agentId : undefined;
};

const writeKey = (
  snapshot: ProviderInstanceSyncSnapshot,
  write: ProviderInstanceSyncWrite,
): string =>
  JSON.stringify({
    primary: snapshot.primaryEnvironmentId,
    primaryGeneration: snapshot.primaryGeneration,
    primaryRoster: snapshot.primaryHomeEnvironmentIds ?? null,
    target: write.environmentId,
    instanceId: write.instanceId,
    sources: snapshot.targets.map((target) => {
      const instance = target.instances[write.instanceId];
      return [
        target.environmentId,
        target.generation,
        target.homeEnvironmentIds,
        instance
          ? [
              instance.driver,
              instance.displayName,
              instance.enabled,
              instance.syncToLinkedMachines,
              acpAgentId(instance),
            ]
          : null,
      ];
    }),
  });

const writableIds = (snapshot: ProviderInstanceSyncSnapshot): Set<EnvironmentId> =>
  new Set(
    snapshot.targets.filter(({ writable }) => writable).map(({ environmentId }) => environmentId),
  );

/**
 * Resolves to the writes that landed. Desktop with no readable primary sends nothing;
 * a hosted client without one syncs only pairs whose settings are both known.
 */
export async function syncProviderInstances(): Promise<ReadonlyArray<ProviderInstanceSyncWrite>> {
  const snapshot = appAtomRegistry.get(providerInstanceSyncTargetsAtom);
  // A single machine is its own source of truth, so there is nothing to compare it with.
  if (snapshot.targets.length < 2 || snapshot.primaryHomeEnvironmentIds === null) return [];

  const writes = planProviderInstanceSync(snapshot.environments, writableIds(snapshot), {
    primaryHomeEnvironmentIds: snapshot.primaryHomeEnvironmentIds,
  }).filter((write) => {
    const key = writeKey(snapshot, write);
    if (attemptedWrites.has(key)) return false;
    attemptedWrites.add(key);
    return true;
  });
  if (writes.length === 0) return [];

  const written: ProviderInstanceSyncWrite[] = [];
  await Promise.all(
    writes.map(async (write) => {
      const plannedKey = writeKey(snapshot, write);
      // Re-read and replan against the current snapshot before issuing this write.
      const fresh = appAtomRegistry.get(providerInstanceSyncTargetsAtom);
      if (fresh.primaryHomeEnvironmentIds === null) {
        // Not authoritative any more; leave the write retryable for when the primary returns.
        attemptedWrites.delete(plannedKey);
        return;
      }
      const current = planProviderInstanceSync(fresh.environments, writableIds(fresh), {
        primaryHomeEnvironmentIds: fresh.primaryHomeEnvironmentIds,
      }).find(
        (candidate) =>
          candidate.environmentId === write.environmentId &&
          candidate.instanceId === write.instanceId,
      );
      if (current === undefined) return;

      const freshKey = writeKey(fresh, current);
      if (freshKey !== plannedKey) {
        if (attemptedWrites.has(freshKey)) return;
        attemptedWrites.add(freshKey);
      }

      const result = await runAtomCommand(
        appAtomRegistry,
        serverEnvironment.mutateProviderInstance,
        {
          environmentId: current.environmentId,
          input: {
            patch: {},
            providerInstanceMutation: {
              operation: "upsert",
              instanceId: current.instanceId,
              instance: current.instance,
              fromSync: true,
            },
          },
        },
        { reportFailure: false },
      );
      if (result._tag === "Success") {
        if (result.value.providerInstances[current.instanceId]?.enabled === true) {
          written.push(current);
        }
      }
      // A refusal or a lost connection may clear up, so leave that instance retryable.
      else {
        attemptedWrites.delete(plannedKey);
        attemptedWrites.delete(freshKey);
      }
    }),
  );
  return written;
}

const providerLabel = (instance: ProviderInstanceConfig, instanceId: ProviderInstanceId): string =>
  instance.displayName ?? PROVIDER_DISPLAY_NAMES[instance.driver] ?? instanceId;

/**
 * A provider added on a machine that is not the one being used cannot be checked from here, so
 * it says where the settings landed and offers that machine's provider settings.
 */
function announceProviderInstanceSync(
  router: AppRouter,
  written: ReadonlyArray<ProviderInstanceSyncWrite>,
): void {
  const byEnvironment = new Map<
    EnvironmentId,
    { readonly instanceId: ProviderInstanceId; readonly names: string[] }
  >();
  for (const write of written) {
    const entry = byEnvironment.get(write.environmentId) ?? {
      instanceId: write.instanceId,
      names: [],
    };
    entry.names.push(providerLabel(write.instance, write.instanceId));
    byEnvironment.set(write.environmentId, entry);
  }

  const targets = Array.from(byEnvironment, ([environmentId, { instanceId, names }]) => ({
    environmentId,
    machine: readEnvironment(environmentId)?.label ?? environmentId,
    instanceId,
    providers: names.sort().join(", "),
  })).sort((a, b) => a.machine.localeCompare(b.machine));
  const first = targets[0];
  if (!first) return;
  const sameAccounts = targets.every((target) => target.providers === first.providers);
  const machine = targets.map((target) => target.machine).join(", ");
  toastManager.add(
    stackedThreadToast({
      type: "info",
      title: sameAccounts
        ? m(msg`Provider settings copied to ${{ machine }}`)
        : m(msg("Provider settings copied")),
      description: sameAccounts
        ? first.providers
        : targets.map((target) => `${target.machine} · ${target.providers}`).join("\n"),
      ...(targets.length === 1
        ? {
            actionProps: {
              children: m(msg("Open")),
              onClick: () => {
                void router.navigate({
                  to: "/settings/providers",
                  search: { environmentId: first.environmentId, instanceId: first.instanceId },
                });
              },
            },
          }
        : {}),
    }),
  );
}

/** Keeps every connected environment's providers in step with the others, from startup onward. */
export function startProviderInstanceSync(router: AppRouter): () => void {
  const batch = providerInstanceSyncBatch(syncProviderInstances, (written) =>
    announceProviderInstanceSync(router, written),
  );
  const sync = () => void batch.run();
  const unsubscribe = appAtomRegistry.subscribe(providerInstanceSyncTargetsAtom, sync);
  sync();
  return () => {
    batch.stop();
    unsubscribe();
  };
}
