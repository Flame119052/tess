import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  requiredScopesForServerSettingsPatch,
  type EnvironmentId,
  type ProviderSignInSource,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import {
  makeWorkerAttempts,
  planWorkerRosters,
  planWorkerSources,
  sameHomeIds,
  sameSignInSource,
} from "~/components/settings/homeEnrollment.logic";
import { environmentCatalog } from "~/connection/catalog";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { peerLinkEnvironment } from "~/state/peerLinks";
import { primaryEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { serverEnvironment } from "~/state/server";
import { environmentSession, sessionHasScope } from "~/state/session";

const scopes = requiredScopesForServerSettingsPatch({
  homeEnvironmentIds: [],
  providerSignInSource: { mode: "linked" },
});

interface WorkerPlan {
  readonly environmentId: EnvironmentId;
  readonly linkedAt: string;
  readonly roster?: ReadonlyArray<EnvironmentId>;
  readonly source?: ProviderSignInSource;
}

// A JSON key, so pushes that change nothing about the plan leave it equal and never rerun it.
const workerRosterPlanAtom = Atom.make((get): string => {
  const primaryId = get(primaryEnvironmentIdAtom);
  if (primaryId === null) return "[]";
  const primarySettings = get(serverEnvironment.settingsValueAtom(primaryId));
  const roster = primarySettings?.homeEnvironmentIds ?? [];
  const allWorkers = primarySettings?.providerSignInsToWorkers === true;
  if (!roster.includes(primaryId)) return "[]";
  const links = Option.getOrNull(
    AsyncResult.value(get(peerLinkEnvironment.list({ environmentId: primaryId, input: {} }))),
  );
  const main = roster[0];
  const mainLinks =
    main === undefined
      ? null
      : main === primaryId
        ? links
        : Option.getOrNull(
            AsyncResult.value(get(peerLinkEnvironment.list({ environmentId: main, input: {} }))),
          );
  const ids = [...get(environmentCatalog.catalogValueAtom).entries.keys()];
  const machines = ids.map((environmentId) => {
    const connection = Option.getOrNull(
      AsyncResult.value(get(environmentCatalog.stateAtom(environmentId))),
    );
    const session = get(environmentSession.sessionStateAtom(environmentId));
    const settings = get(serverEnvironment.settingsValueAtom(environmentId));
    const config = get(serverEnvironment.configValueAtom(environmentId));
    return {
      environmentId,
      connected: connection?.phase === "connected",
      writable:
        get(serverEnvironment.updateSettings.permissionAtom(environmentId)) &&
        scopes.every((scope) => sessionHasScope(session, scope)),
      homeIds: settings?.homeEnvironmentIds ?? null,
      signInSource:
        settings === null || settings === undefined ? null : settings.providerSignInSource,
      supportsBackups: config?.environment.capabilities.providerSignInBackups === true,
    };
  });
  const planInput = {
    primaryId,
    roster,
    // Only the explicit home-wide choice enrolls workers; a home list alone enrolls nobody.
    allWorkers,
    backups: primarySettings?.providerSignInBackups === true,
    links: links?.links ?? null,
    mainLinks: mainLinks?.links ?? null,
    machines,
  };
  const rosterTargets = new Set(planWorkerRosters(planInput));
  const sources = new Map(
    planWorkerSources(planInput).map((item) => [item.environmentId, item.source] as const),
  );
  const targets = [...new Set([...rosterTargets, ...sources.keys()])].flatMap(
    (environmentId): ReadonlyArray<WorkerPlan> => {
      const link = links?.links.find((candidate) => candidate.environmentId === environmentId);
      const source = sources.get(environmentId);
      return link
        ? [
            {
              environmentId,
              linkedAt: DateTime.formatIso(link.linkedAt),
              ...(rosterTargets.has(environmentId) ? { roster } : {}),
              ...(source === undefined ? {} : { source }),
            },
          ]
        : [];
    },
  );
  return JSON.stringify({ primaryId, targets });
}).pipe(Atom.withLabel("web-worker-roster-plan"));

const attempts = makeWorkerAttempts();

const readPlan = () =>
  JSON.parse(appAtomRegistry.get(workerRosterPlanAtom)) as {
    readonly primaryId?: EnvironmentId;
    readonly targets?: ReadonlyArray<WorkerPlan>;
  };

const planKey = ({ environmentId, roster, source }: WorkerPlan) =>
  JSON.stringify([environmentId, roster ?? null, source ?? null]);

async function applyWorkerRosters(): Promise<void> {
  const { primaryId, targets } = readPlan();
  attempts.prune(new Set((targets ?? []).map(planKey)));
  if (primaryId === undefined || targets === undefined) return;
  let again = false;
  await Promise.all(
    targets.map(async (target) => {
      const { environmentId, linkedAt, roster, source } = target;
      const key = planKey(target);
      if (!attempts.begin(environmentId, key)) return;
      let retry = false;
      try {
        // The worker may have changed since this plan was read, an explicit Off for instance.
        if (!(readPlan().targets ?? []).some((current) => planKey(current) === key)) {
          retry = true;
          return;
        }
        const result = await runAtomCommand(
          appAtomRegistry,
          serverEnvironment.updateSettings,
          {
            environmentId,
            input: {
              patch: {
                ...(roster === undefined ? {} : { homeEnvironmentIds: roster }),
                ...(source === undefined ? {} : { providerSignInSource: source }),
              },
            },
          },
          { reportFailure: false },
        );
        // A lost connection may clear up; leave it to the next change of plan.
        if (result._tag !== "Success") {
          retry = true;
          return;
        }
        // An older worker drops what it does not know; it keeps its own, and is not asked again.
        if (roster !== undefined && !sameHomeIds(result.value.homeEnvironmentIds, roster)) return;
        if (source !== undefined && !sameSignInSource(result.value.providerSignInSource, source))
          return;
        // The worker's list is in place, so the home's gated push can deliver now, not at its next resync.
        await runAtomCommand(
          appAtomRegistry,
          peerLinkEnvironment.syncToMachine,
          {
            environmentId: primaryId,
            input: { environmentId, expectedLinkedAt: DateTime.makeUnsafe(linkedAt) },
          },
          { reportFailure: false },
        );
      } finally {
        if (attempts.finish(environmentId, key, retry)) again = true;
      }
    }),
  );
  if (again) await applyWorkerRosters();
}

/**
 * Gives a worker linked from this app's home the fleet's home list, and its main home and
 * backups when chosen, as soon as it connects, so a new or reconnected worker joins without
 * anyone saving the home list again.
 */
export function startHomeRosterSync(): () => void {
  const run = () => void applyWorkerRosters();
  const unsubscribe = appAtomRegistry.subscribe(workerRosterPlanAtom, run);
  run();
  return unsubscribe;
}
