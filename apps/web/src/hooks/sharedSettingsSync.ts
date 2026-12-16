import {
  filterSharedServerReplay,
  planSharedSettingsReplay,
} from "@t3tools/client-runtime/state/shared-settings";
import {
  runAtomCommand,
  squashAtomCommandFailure,
  isAtomCommandInterrupted,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthSettingsWriteScope,
  SHARED_SERVER_SETTING_KEYS,
  type EnvironmentId,
  type ServerSettings,
  type ServerSettingsPatch,
  type SharedSettingRevision,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { environmentCatalog } from "~/connection/catalog";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { serverEnvironment } from "~/state/server";
import { environmentSession, sessionHasScope } from "~/state/session";

const snapshots = Atom.make((get) =>
  [...get(environmentCatalog.catalogValueAtom).entries.keys()].flatMap((environmentId) => {
    const state = Option.getOrNull(
      AsyncResult.value(get(environmentCatalog.stateAtom(environmentId))),
    );
    const config = get(serverEnvironment.configValueAtom(environmentId));
    if (
      state?.phase !== "connected" ||
      config?.environment.capabilities.sharedSettingsReplay !== true
    )
      return [];
    return [
      {
        environmentId,
        generation: state.generation,
        settings: config.settings,
        writable: sessionHasScope(
          get(environmentSession.sessionStateAtom(environmentId)),
          AuthSettingsWriteScope,
        ),
      },
    ];
  }),
);

type SyncMachine = {
  readonly environmentId: EnvironmentId;
  readonly generation: number;
  readonly settings: ServerSettings;
  readonly writable: boolean;
};
type SyncRequest = {
  readonly environmentId: EnvironmentId;
  readonly input: {
    readonly patch: ServerSettingsPatch;
    readonly sharedSettingsReplay: Readonly<Record<string, SharedSettingRevision>>;
  };
};

type SaveRequest = Parameters<typeof serverEnvironment.updateSettings.run>[1];

export async function saveSharedSettingsWrites<
  R extends
    | { readonly _tag: "Failure" }
    | { readonly _tag: "Success"; readonly value: ServerSettings },
>(
  origin: SaveRequest,
  legacy: ReadonlyArray<SaveRequest>,
  targets: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly settings: ServerSettings;
  }>,
  persist: (request: SaveRequest) => Promise<R>,
): Promise<Array<{ readonly request: SaveRequest; readonly result: R }>> {
  const result = await persist(origin);
  const outcomes = [{ request: origin, result }];
  if (result._tag === "Failure") return outcomes;
  const settings = result.value;
  const revisions = settings.sharedSettingsRevisions;
  const value = {
    ...Object.fromEntries(
      Object.keys(origin.input.patch).map((key) => [key, settings[key as keyof ServerSettings]]),
    ),
    ...(Object.hasOwn(origin.input.patch, "textGenerationModelSelection")
      ? {
          textGenerationModelSelection:
            settings.sharedSettingsTextGenerationSelection ?? settings.textGenerationModelSelection,
        }
      : {}),
  } as ServerSettingsPatch;
  const replay = targets.flatMap(({ environmentId, settings: target }) => {
    const patch = filterSharedServerReplay(value, revisions, target, settings);
    const available = Object.fromEntries(
      Object.entries(patch).filter(([key]) => revisions[key] !== undefined),
    );
    if (Object.keys(available).length === 0) return [];
    return [
      {
        environmentId,
        input: {
          patch: available as ServerSettingsPatch,
          sharedSettingsReplay: Object.fromEntries(
            Object.keys(available).map((key) => [key, revisions[key]!]),
          ),
        },
      },
    ];
  });
  const rest = await Promise.all(
    [...legacy, ...replay].map(async (request) => ({ request, result: await persist(request) })),
  );
  return [...outcomes, ...rest];
}

export function startSharedSettingsSync(overrides?: {
  readonly read: () => ReadonlyArray<SyncMachine>;
  readonly subscribe: (sync: () => void) => () => void;
  readonly send: (request: SyncRequest) => Promise<boolean>;
  readonly schedule: (sync: () => void) => () => void;
}): () => void {
  const read = overrides?.read ?? (() => appAtomRegistry.get(snapshots));
  const subscribe = overrides?.subscribe ?? ((sync) => appAtomRegistry.subscribe(snapshots, sync));
  const send =
    overrides?.send ??
    (async (request) => {
      const result = await runAtomCommand(
        appAtomRegistry,
        serverEnvironment.updateSettings,
        request,
        { reportFailure: false },
      );
      if (result._tag === "Success" || isAtomCommandInterrupted(result)) return true;
      const error = squashAtomCommandFailure(result);
      if (typeof error === "object" && error !== null && "_tag" in error) {
        if (error._tag === "EnvironmentAuthorizationError") return true;
        if (
          error._tag === "ServerSettingsError" &&
          "operation" in error &&
          error.operation !== "read-file" &&
          error.operation !== "write-file"
        )
          return true;
      }
      return false;
    });
  const schedule =
    overrides?.schedule ??
    ((sync) => {
      const timer = setTimeout(sync, 5_000);
      return () => clearTimeout(timer);
    });
  const attempted = new Map<string, string>();
  let stopped = false;
  let cancelRetry: (() => void) | undefined;
  const sync = () => {
    if (stopped) return;
    const machines = read();
    const routes = new Set<string>();
    for (const source of machines) {
      if (!source.writable) continue;
      const values = {
        ...Object.fromEntries(SHARED_SERVER_SETTING_KEYS.map((key) => [key, source.settings[key]])),
        textGenerationModelSelection:
          source.settings.sharedSettingsTextGenerationSelection ??
          source.settings.textGenerationModelSelection,
      } as ServerSettingsPatch;
      for (const target of machines) {
        if (source.environmentId === target.environmentId || !target.writable) continue;
        const route = JSON.stringify([source.environmentId, target.environmentId]);
        routes.add(route);
        const patch = filterSharedServerReplay(
          planSharedSettingsReplay(
            { patch: values, revisions: source.settings.sharedSettingsRevisions },
            {
              patch: {
                ...Object.fromEntries(
                  SHARED_SERVER_SETTING_KEYS.map((key) => [key, target.settings[key]]),
                ),
                textGenerationModelSelection:
                  target.settings.sharedSettingsTextGenerationSelection ??
                  target.settings.textGenerationModelSelection,
              } as ServerSettingsPatch,
              revisions: target.settings.sharedSettingsRevisions,
            },
          ),
          source.settings.sharedSettingsRevisions,
          target.settings,
          source.settings,
        );
        if (Object.keys(patch).length === 0) continue;
        const revisions = Object.fromEntries(
          Object.keys(patch).map((key) => [key, source.settings.sharedSettingsRevisions[key]!]),
        );
        const key = JSON.stringify([
          source.environmentId,
          target.environmentId,
          source.generation,
          target.generation,
          patch,
          revisions,
          target.settings.sharedSettingsRevisions,
        ]);
        if (attempted.get(route) === key) continue;
        attempted.set(route, key);
        void send({
          environmentId: target.environmentId,
          input: { patch, sharedSettingsReplay: revisions },
        })
          .catch(() => false)
          .then((success) => {
            if (success || stopped || attempted.get(route) !== key) return;
            attempted.delete(route);
            cancelRetry ??= schedule(() => {
              cancelRetry = undefined;
              sync();
            });
          });
      }
    }
    for (const route of attempted.keys()) if (!routes.has(route)) attempted.delete(route);
  };
  const unsubscribe = subscribe(sync);
  sync();
  return () => {
    stopped = true;
    cancelRetry?.();
    unsubscribe();
  };
}
