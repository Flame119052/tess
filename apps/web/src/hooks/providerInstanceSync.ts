import {
  planProviderInstanceSync,
  type ProviderInstanceSyncWrite,
} from "@t3tools/client-runtime/state/shared-settings";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  AuthProvidersManageScope,
  PROVIDER_DISPLAY_NAMES,
  type EnvironmentId,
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

interface ProviderInstanceSyncTarget {
  readonly environmentId: EnvironmentId;
  readonly generation: number;
  /** Readable machines still seed the others; only these may be written to. */
  readonly writable: boolean;
  readonly instances: ProviderInstanceConfigMap;
  readonly removedProviderInstanceIds: ReadonlyArray<ProviderInstanceId>;
  /** This machine's own roster; only the primary's is authoritative for the fleet. */
  readonly homeEnvironmentIds: ReadonlyArray<EnvironmentId>;
}

interface ProviderInstanceSyncSnapshot {
  readonly targets: ReadonlyArray<ProviderInstanceSyncTarget>;
  readonly primaryEnvironmentId: EnvironmentId | null;
  /** Generation of the primary's live connection, or null when it is not a readable target. */
  readonly primaryGeneration: number | null;
  /**
   * The primary's ordered roster, `[]` for a hosted client or an authoritative empty roster,
   * and `null` while a desktop client's primary settings are unavailable or unknown. Unknown
   * is not empty: assuming a legacy mesh before the primary loads could let a worker seed a
   * configured fleet. Subscribers re-run once the primary becomes a readable target.
   */
  readonly homeEnvironmentIds: ReadonlyArray<EnvironmentId> | null;
}

const providerInstanceSyncTargetsAtom = Atom.make((get): ProviderInstanceSyncSnapshot => {
  const targets = [...get(environmentCatalog.catalogValueAtom).entries.keys()].flatMap(
    (environmentId) => {
      const generation = Option.match(
        AsyncResult.value(get(environmentCatalog.stateAtom(environmentId))),
        {
          onNone: () => null,
          onSome: (connection) => (connection.phase === "connected" ? connection.generation : null),
        },
      );
      const settings = get(serverEnvironment.settingsValueAtom(environmentId));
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
            } satisfies ProviderInstanceSyncTarget,
          ];
    },
  );
  // Tracked here so a primary change re-runs sync even when every target is otherwise unchanged.
  const primaryEnvironmentId = get(primaryEnvironmentIdAtom);
  const primary = targets.find((target) => target.environmentId === primaryEnvironmentId);
  return {
    targets,
    primaryEnvironmentId,
    primaryGeneration: primary?.generation ?? null,
    homeEnvironmentIds: isHostedStaticApp()
      ? []
      : primary === undefined
        ? null
        : primary.homeEnvironmentIds,
  };
}).pipe(Atom.withLabel("web-provider-instance-sync-targets"));

// One attempt per connection: a write that is refused must not be retried on every settings push.
// The key carries the active primary and both generations, so a primary switch or reconnect
// re-evaluates instead of being blocked by an attempt made under the previous roster.
const attemptedWrites = new Set<string>();

const writeKey = (
  snapshot: ProviderInstanceSyncSnapshot,
  write: ProviderInstanceSyncWrite,
): string =>
  `${snapshot.primaryEnvironmentId ?? ""}\n${snapshot.primaryGeneration ?? ""}\n${
    snapshot.targets.find((target) => target.environmentId === write.environmentId)?.generation ??
    ""
  }\n${write.environmentId}\n${write.instanceId}`;

const writableIds = (snapshot: ProviderInstanceSyncSnapshot): Set<EnvironmentId> =>
  new Set(
    snapshot.targets.filter(({ writable }) => writable).map(({ environmentId }) => environmentId),
  );

/**
 * Switches on, in each writable environment, every provider instance another environment runs.
 * Resolves to the writes that landed, so a caller can name them; a second run with nothing left to
 * do resolves to an empty list. While the primary's roster is unknown on a non-hosted client,
 * nothing is sent; the subscription re-runs sync once the primary's settings are authoritative.
 */
export async function syncProviderInstances(): Promise<ReadonlyArray<ProviderInstanceSyncWrite>> {
  const snapshot = appAtomRegistry.get(providerInstanceSyncTargetsAtom);
  // A single machine is its own source of truth, so there is nothing to compare it with.
  if (snapshot.targets.length < 2 || snapshot.homeEnvironmentIds === null) return [];

  const writes = planProviderInstanceSync(snapshot.targets, writableIds(snapshot), {
    homeEnvironmentIds: snapshot.homeEnvironmentIds,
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
      // Everything can have moved since the plan was made — the primary, its roster, any
      // source's opt-out or switch, and the target itself — so re-read the whole snapshot
      // and plan again against what is current before issuing this write.
      const fresh = appAtomRegistry.get(providerInstanceSyncTargetsAtom);
      if (fresh.homeEnvironmentIds === null) {
        // Not authoritative any more; leave the write retryable for when the primary returns.
        attemptedWrites.delete(plannedKey);
        return;
      }
      const current = planProviderInstanceSync(fresh.targets, writableIds(fresh), {
        homeEnvironmentIds: fresh.homeEnvironmentIds,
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
 * A provider added on a machine that is not the one being used cannot be signed in from here, so
 * it says where it landed and offers that machine's provider settings, which ask for the sign-in.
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

  for (const [environmentId, { instanceId, names }] of byEnvironment) {
    const machine = readEnvironment(environmentId)?.label ?? environmentId;
    toastManager.add(
      stackedThreadToast({
        type: "info",
        title: m(msg`Providers added on ${{ machine }}`),
        description: m(msg`${{ providers: names.join(", ") }}. Sign in there if it asks.`),
        actionProps: {
          children: m(msg("Open")),
          onClick: () => {
            void router.navigate({
              to: "/settings/providers",
              search: { environmentId, instanceId },
            });
          },
        },
      }),
    );
  }
}

/** Keeps every connected environment's providers in step with the others, from startup onward. */
export function startProviderInstanceSync(router: AppRouter): () => void {
  const sync = () => {
    void syncProviderInstances().then((written) => {
      if (written.length > 0) announceProviderInstanceSync(router, written);
    });
  };
  const unsubscribe = appAtomRegistry.subscribe(providerInstanceSyncTargetsAtom, sync);
  sync();
  return unsubscribe;
}
