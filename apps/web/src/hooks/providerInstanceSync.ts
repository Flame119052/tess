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
import { m } from "~/i18n/messages";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import type { AppRouter } from "~/router";
import { readEnvironment } from "~/state/environments";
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
}

const providerInstanceSyncTargetsAtom = Atom.make((get) =>
  [...get(environmentCatalog.catalogValueAtom).entries.keys()].flatMap((environmentId) => {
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
          } satisfies ProviderInstanceSyncTarget,
        ];
  }),
).pipe(Atom.withLabel("web-provider-instance-sync-targets"));

// One attempt per connection: a write that is refused must not be retried on every settings push.
const attemptedWrites = new Set<string>();

const writeKey = (generation: number, write: ProviderInstanceSyncWrite): string =>
  `${generation}\n${write.environmentId}\n${write.instanceId}`;

/** The target's settings as they are now, so a write never sends a state it has already moved past. */
function readTargetSettings(environmentId: EnvironmentId) {
  return appAtomRegistry.get(serverEnvironment.settingsValueAtom(environmentId));
}

/**
 * Switches on, in each writable environment, every provider instance another environment runs.
 * Resolves to the writes that landed, so a caller can name them; a second run with nothing left to
 * do resolves to an empty list.
 */
export async function syncProviderInstances(): Promise<ReadonlyArray<ProviderInstanceSyncWrite>> {
  const targets = appAtomRegistry.get(providerInstanceSyncTargetsAtom);
  // A single machine is its own source of truth, so there is nothing to compare it with.
  if (targets.length < 2) return [];

  const writable = new Set(
    targets.filter(({ writable }) => writable).map(({ environmentId }) => environmentId),
  );
  const generations = new Map(targets.map((target) => [target.environmentId, target.generation]));
  const writes = planProviderInstanceSync(targets, writable).filter((write) => {
    const key = writeKey(generations.get(write.environmentId) ?? 0, write);
    if (attemptedWrites.has(key)) return false;
    attemptedWrites.add(key);
    return true;
  });
  if (writes.length === 0) return [];

  const written: ProviderInstanceSyncWrite[] = [];
  await Promise.all(
    writes.map(async (write) => {
      const key = writeKey(generations.get(write.environmentId) ?? 0, write);
      const settings = readTargetSettings(write.environmentId);
      if (settings === null) return;
      // The target can have moved since the plan was made, so plan again against what it has now.
      const current = planProviderInstanceSync(
        targets.map((target) =>
          target.environmentId === write.environmentId
            ? {
                ...target,
                instances: settings.providerInstances,
                removedProviderInstanceIds: settings.removedProviderInstanceIds,
              }
            : target,
        ),
        writable,
      ).find(
        (candidate) =>
          candidate.environmentId === write.environmentId &&
          candidate.instanceId === write.instanceId,
      );
      if (current === undefined) return;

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
      else attemptedWrites.delete(key);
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
        title: m(msg("Providers added on {machine}", { machine })),
        description: m(
          msg("{providers}. Sign in there if it asks.", { providers: names.join(", ") }),
        ),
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
