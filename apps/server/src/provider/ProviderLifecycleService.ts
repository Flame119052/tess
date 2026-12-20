// oxlint-disable effecttsgo/node-builtin-import -- Codex home paths are compared synchronously, without an Effect runtime.
import * as NodePath from "node:path";

import {
  CodexSettings,
  ProviderDriverKind,
  type ProviderInstanceConfig,
  type ProviderInstanceConfigMap,
  type ProviderInstanceId,
  ProviderSetupError,
  type ProviderLifecycleDescribeInput,
  type ProviderLifecycleDescribeResult,
  type ProviderLifecycleLinkedResult,
  type ProviderLifecycleRemoveInput,
  type ProviderLifecycleRemoveResult,
  type ProviderLifecycleStepResult,
} from "@t3tools/contracts";
import * as AcpRegistrySupport from "@t3tools/provider-acp-registry/server/AcpRegistrySupport";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as HostProcess from "@t3tools/shared/HostProcess";

import * as ServerConfig from "../config.ts";
import * as Settings from "../serverSettings.ts";
import { resolveAntigravityInstanceDirectories } from "./antigravityAuthSupport.ts";
import { resolveManagedCodexHomeLayout } from "./CodexManagedHome.ts";
import { resolveCodexHomeLayout } from "./Drivers/CodexHomeLayout.ts";
import * as ProviderAuthService from "./ProviderAuthService.ts";
import { deriveProviderInstanceConfigMap } from "./ProviderInstanceRegistryHydration.ts";
import * as ProviderInstallation from "./providerInstallation.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";

const CODEX = "codex";
const ANTIGRAVITY = "antigravity";
const ACP_REGISTRY = "acpRegistry";

const configRecord = (config: unknown): Record<string, unknown> =>
  config !== null && typeof config === "object" ? (config as Record<string, unknown>) : {};

const stringConfig = (config: unknown, key: string): string | undefined => {
  const value = configRecord(config)[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
};

interface InstanceTarget {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly displayName: string;
  readonly config: unknown;
}

/** The local effects of a removal, in the order they must run. */
export type ProviderRemovalStep =
  | "sign-out"
  | "uninstall-install"
  | "remove-settings"
  | "remove-managed-binary"
  | "delete-local-data";

export const removalSteps = (input: {
  readonly canSignOut: boolean;
  readonly signOut: boolean;
  readonly canRemoveInstall: boolean;
  readonly uninstall: boolean;
  readonly sharedRuntime: boolean;
  readonly acpManagedAgentId: string | undefined;
  readonly hasOwnedData: boolean;
}): ReadonlyArray<ProviderRemovalStep> => {
  const steps: ProviderRemovalStep[] = [];
  if (input.signOut && input.canSignOut) steps.push("sign-out");
  // One managed CLI backs every instance of the driver, so the last one turns it off.
  if (
    input.uninstall &&
    input.canRemoveInstall &&
    input.acpManagedAgentId === undefined &&
    !input.sharedRuntime
  ) {
    steps.push("uninstall-install");
  }
  steps.push("remove-settings");
  // The managed ACP binary refuses while any instance still names its agent, so it goes after.
  if (input.uninstall && input.acpManagedAgentId !== undefined) {
    steps.push("remove-managed-binary");
  }
  if (input.uninstall && input.hasOwnedData && !input.sharedRuntime) {
    steps.push("delete-local-data");
  }
  return steps;
};

export interface ProviderRemovalStepRun {
  readonly outcome: "done" | "skipped";
  readonly detail?: string;
}

const failureDetail = (cause: Cause.Cause<unknown>): string => {
  const error = Cause.squash(cause);
  const detail =
    typeof error === "object" && error !== null && "detail" in error
      ? (error as { readonly detail?: unknown }).detail
      : undefined;
  if (typeof detail === "string" && detail.length > 0) return detail;
  return error instanceof Error && error.message.length > 0
    ? error.message
    : "The step did not finish.";
};

const summary = (results: ReadonlyArray<ProviderLifecycleStepResult>) => {
  const done = (step: ProviderRemovalStep) =>
    results.some((result) => result.step === step && result.outcome === "done");
  return {
    steps: results,
    removedFromSettings: done("remove-settings"),
    signedOut: done("sign-out"),
    uninstalled: done("uninstall-install") || done("remove-managed-binary"),
    deletedLocalData: done("delete-local-data"),
  };
};

/**
 * Runs every planned step, recording what happened even when one fails. The settings step is the
 * point of no return: when it fails the provider is still configured, so later steps are skipped.
 * `blocked` reports a failed preflight without running anything.
 */
export const executeRemovalSteps = Effect.fn("executeRemovalSteps")(function* <E>(
  steps: ReadonlyArray<ProviderRemovalStep>,
  run: (step: ProviderRemovalStep) => Effect.Effect<ProviderRemovalStepRun, E>,
  blocked?: string,
) {
  if (blocked !== undefined) {
    const results = steps.map<ProviderLifecycleStepResult>((step) =>
      step === "remove-settings"
        ? { step, outcome: "failed", detail: blocked }
        : { step, outcome: "skipped", detail: blocked },
    );
    return summary(results);
  }
  const results: ProviderLifecycleStepResult[] = [];
  let stopped = false;
  for (const step of steps) {
    if (stopped) {
      results.push({
        step,
        outcome: "skipped",
        detail: "The provider settings could not be removed, so this step did not run.",
      });
      continue;
    }
    const result = yield* run(step).pipe(
      Effect.map((outcome): ProviderLifecycleStepResult => ({ step, ...outcome })),
      Effect.catchCause((cause) =>
        Effect.succeed<ProviderLifecycleStepResult>({
          step,
          outcome: "failed",
          detail: failureDetail(cause),
        }),
      ),
    );
    results.push(result);
    if (step === "remove-settings" && result.outcome !== "done") stopped = true;
  }
  return summary(results);
});

export const usesManagedRuntime = (instance: {
  readonly driver: ProviderDriverKind;
  readonly config: unknown;
}): boolean => {
  if (instance.driver === CODEX) return stringConfig(instance.config, "setupMode") === "managed";
  if (instance.driver === ANTIGRAVITY) {
    return stringConfig(instance.config, "binaryPath") === undefined;
  }
  return false;
};

/** The shadow home Tess may delete, or undefined when it is the person's own or shared. */
export const ownedCodexShadowPath = (input: {
  readonly instanceId: ProviderInstanceId;
  readonly configuredShadowHomePath: string | undefined;
  readonly mode: "direct" | "authOverlay";
  readonly effectiveHomePath: string | undefined;
  readonly stateDir: string;
  readonly otherHomePaths: ReadonlyArray<string>;
  readonly realPaths?: ReadonlyMap<string, string>;
}): string | undefined => {
  const { effectiveHomePath, configuredShadowHomePath } = input;
  if (input.mode !== "authOverlay" || effectiveHomePath === undefined) return undefined;
  // The built-in slot's own Codex home is the person's; only a shadow home is Tess's.
  if (configuredShadowHomePath === undefined && input.instanceId === CODEX) return undefined;
  const normalized = (candidate: string) =>
    input.realPaths?.get(candidate) ?? NodePath.resolve(candidate);
  const root = normalized(effectiveHomePath);
  // Anything outside Tess's state dir (including a symlink that leads out) is not Tess's to delete.
  const relative = NodePath.relative(normalized(input.stateDir), root);
  const insideStateDir =
    relative.length > 0 && !relative.startsWith("..") && !NodePath.isAbsolute(relative);
  if (!insideStateDir) return undefined;
  if (input.otherHomePaths.some((other) => normalized(other) === root)) return undefined;
  return NodePath.resolve(effectiveHomePath);
};

/** Other instances on this machine whose uninstall would remove the same runtime. */
export const sharedRuntimeEntries = (input: {
  readonly instance: Pick<InstanceTarget, "instanceId" | "driver" | "config">;
  readonly candidates: ReadonlyArray<{
    readonly instanceId: ProviderInstanceId;
    readonly driverKind: ProviderDriverKind;
    readonly displayName?: string | undefined;
  }>;
  readonly configured: ProviderInstanceConfigMap;
}): Array<ProviderLifecycleDescribeResult["sharedRuntime"][number]> => {
  if (!usesManagedRuntime(input.instance)) return [];
  const siblings: Array<ProviderLifecycleDescribeResult["sharedRuntime"][number]> = [];
  for (const candidate of input.candidates) {
    if (candidate.instanceId === input.instance.instanceId) continue;
    if (candidate.driverKind !== input.instance.driver) continue;
    const entry: ProviderInstanceConfig | undefined = input.configured[candidate.instanceId];
    if (!usesManagedRuntime({ driver: candidate.driverKind, config: entry?.config })) continue;
    siblings.push({
      instanceId: candidate.instanceId,
      driver: candidate.driverKind,
      displayName: candidate.displayName ?? String(candidate.instanceId),
    });
  }
  return siblings;
};

const failure = (instanceId: ProviderInstanceId, operation: string, detail: string) =>
  new ProviderSetupError({ instanceId, operation, detail });

const EMPTY_CODEX_SETTINGS = Schema.decodeSync(CodexSettings)({});
const decodeCodexSettings = Schema.decodeEffect(CodexSettings);

export class ProviderLifecycleService extends Context.Service<
  ProviderLifecycleService,
  {
    readonly describe: (
      input: ProviderLifecycleDescribeInput,
    ) => Effect.Effect<ProviderLifecycleDescribeResult, ProviderSetupError>;
    readonly remove: (
      input: ProviderLifecycleRemoveInput,
    ) => Effect.Effect<ProviderLifecycleRemoveResult, ProviderSetupError>;
  }
>()("t3/provider/ProviderLifecycleService") {}

const make = Effect.gen(function* () {
  const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const providerAuth = yield* ProviderAuthService.ProviderAuthService;
  const installation = yield* ProviderInstallation.ProviderInstallation;
  const acpRegistry = yield* AcpRegistrySupport.AcpRegistryCatalog;
  const settings = yield* Settings.ServerSettingsService;
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const homeDirectory = yield* HostProcess.HomeDirectory;

  const target = Effect.fn("ProviderLifecycleService.target")(function* (
    instanceId: ProviderInstanceId,
  ) {
    const current = yield* settings.getSettings.pipe(
      Effect.mapError(
        (cause) =>
          new ProviderSetupError({
            instanceId,
            operation: "describe-removal",
            detail: "Could not read provider settings.",
            cause,
          }),
      ),
    );
    const configured = deriveProviderInstanceConfigMap(current)[instanceId];
    const instance = yield* registry.getInstance(instanceId);
    if (configured === undefined && instance === undefined) {
      return yield* failure(
        instanceId,
        "describe-removal",
        "This provider is no longer available.",
      );
    }
    return {
      instanceId,
      driver:
        configured?.driver ?? instance?.driverKind ?? ProviderDriverKind.make(String(instanceId)),
      displayName: configured?.displayName ?? instance?.displayName ?? String(instanceId),
      config: configured?.config,
    } satisfies InstanceTarget;
  });

  const acpManagedAgentId = (instance: Pick<InstanceTarget, "driver" | "config">) => {
    if (instance.driver !== ACP_REGISTRY) return undefined;
    if (stringConfig(instance.config, "source") === "local") return undefined;
    return stringConfig(instance.config, "agentId");
  };

  const codexHomeLayout = Effect.fn("ProviderLifecycleService.codexHomeLayout")(function* (
    instanceId: ProviderInstanceId,
    rawConfig: unknown,
  ) {
    const decoded = yield* decodeCodexSettings(rawConfig ?? {}).pipe(
      Effect.orElseSucceed(() => EMPTY_CODEX_SETTINGS),
    );
    return yield* (
      decoded.setupMode === "managed"
        ? resolveManagedCodexHomeLayout(config.stateDir, instanceId, decoded)
        : resolveCodexHomeLayout(decoded)
    ).pipe(
      Effect.provideService(Path.Path, path),
      Effect.provideService(HostProcess.HomeDirectory, homeDirectory),
    );
  });

  const otherCodexHomePaths = Effect.fn("ProviderLifecycleService.otherCodexHomePaths")(function* (
    instanceId: ProviderInstanceId,
  ) {
    const configured = deriveProviderInstanceConfigMap(
      yield* settings.getSettings.pipe(
        Effect.mapError(
          (cause) =>
            new ProviderSetupError({
              instanceId,
              operation: "describe-removal",
              detail: "Could not read provider settings.",
              cause,
            }),
        ),
      ),
    );
    const paths: string[] = [];
    for (const candidate of yield* registry.listInstances) {
      if (candidate.instanceId === instanceId || candidate.driverKind !== CODEX) continue;
      const layout = yield* codexHomeLayout(
        candidate.instanceId,
        configured[candidate.instanceId]?.config,
      );
      if (layout.mode === "authOverlay" && layout.effectiveHomePath !== undefined) {
        paths.push(layout.effectiveHomePath);
      }
    }
    return paths;
  });

  const ownedDataPaths = Effect.fn("ProviderLifecycleService.ownedDataPaths")(function* (
    instance: Pick<InstanceTarget, "instanceId" | "driver" | "config">,
  ) {
    if (instance.driver === ANTIGRAVITY) {
      const directories = yield* resolveAntigravityInstanceDirectories(
        config.stateDir,
        instance.instanceId,
      ).pipe(Effect.provideService(Path.Path, path), Effect.provideService(Digest.Digest, digest));
      return [directories.profile, directories.runtimeTemp];
    }
    if (instance.driver === CODEX) {
      const layout = yield* codexHomeLayout(instance.instanceId, instance.config);
      const configuredShadowHomePath = stringConfig(instance.config, "shadowHomePath");
      const otherHomePaths = yield* otherCodexHomePaths(instance.instanceId);
      const realPaths = new Map<string, string>();
      const realPathOrResolve = (candidate: string) =>
        fileSystem
          .realPath(candidate)
          .pipe(Effect.orElseSucceed(() => NodePath.resolve(candidate)));
      for (const candidate of [
        layout.effectiveHomePath,
        configuredShadowHomePath,
        config.stateDir,
        ...otherHomePaths,
      ]) {
        if (candidate === undefined) continue;
        realPaths.set(candidate, yield* realPathOrResolve(candidate));
      }
      const shadow = ownedCodexShadowPath({
        instanceId: instance.instanceId,
        configuredShadowHomePath,
        mode: layout.mode,
        effectiveHomePath: layout.effectiveHomePath,
        stateDir: config.stateDir,
        otherHomePaths,
        realPaths,
      });
      return shadow === undefined ? [] : [shadow];
    }
    return [];
  });

  const existingDataPaths = Effect.fn("ProviderLifecycleService.existingDataPaths")(function* (
    instance: Pick<InstanceTarget, "instanceId" | "driver" | "config">,
  ) {
    const candidates = yield* ownedDataPaths(instance);
    const existing: string[] = [];
    for (const candidate of candidates) {
      const present = yield* fileSystem
        .exists(candidate)
        .pipe(Effect.catchCause(() => Effect.succeed(false)));
      if (present) existing.push(candidate);
    }
    return existing;
  });

  const sharedRuntimeSiblings = Effect.fn("ProviderLifecycleService.sharedRuntimeSiblings")(
    function* (instance: InstanceTarget, configured: ProviderInstanceConfigMap) {
      return sharedRuntimeEntries({
        instance,
        candidates: yield* registry.listInstances,
        configured,
      });
    },
  );

  const managedBinaryAgentId = Effect.fn("ProviderLifecycleService.managedBinaryAgentId")(
    function* (instance: InstanceTarget) {
      const agentId = acpManagedAgentId(instance);
      if (agentId === undefined) return undefined;
      const present = yield* acpRegistry
        .hasManagedBinary({ agentId })
        .pipe(Effect.orElseSucceed(() => false));
      return present ? agentId : undefined;
    },
  );

  const describe = Effect.fn("ProviderLifecycleService.describe")(function* (
    input: ProviderLifecycleDescribeInput,
  ) {
    const instance = yield* target(input.instanceId);
    const configured = deriveProviderInstanceConfigMap(
      yield* settings.getSettings.pipe(
        Effect.mapError(
          (cause) =>
            new ProviderSetupError({
              instanceId: input.instanceId,
              operation: "describe-removal",
              detail: "Could not read provider settings.",
              cause,
            }),
        ),
      ),
    );
    const live = yield* registry.getInstance(input.instanceId);
    const snapshot = live === undefined ? undefined : yield* live.snapshot.getSnapshot;
    const binding = live?.auth?.credentialBinding;
    const sharedLogin =
      binding === undefined
        ? []
        : (yield* registry.listInstances)
            .filter(
              (candidate) =>
                candidate.instanceId !== input.instanceId &&
                candidate.auth?.credentialBinding?.key === binding.key &&
                candidate.auth.credentialBinding.owner === binding.owner,
            )
            .map((candidate) => ({
              instanceId: candidate.instanceId,
              driver: candidate.driverKind,
              displayName: candidate.displayName ?? String(candidate.instanceId),
            }));
    const canRemoveInstall = yield* installation.canRemove({ instanceId: input.instanceId });
    const dataPaths = yield* existingDataPaths(instance);
    const managedAgentId = yield* managedBinaryAgentId(instance);
    return {
      instanceId: input.instanceId,
      driver: instance.driver,
      displayName: instance.displayName,
      signedIn: snapshot?.auth.status === "authenticated" || snapshot?.auth.canLogout === true,
      canUninstall: canRemoveInstall || dataPaths.length > 0 || managedAgentId !== undefined,
      sharedLogin,
      sharedRuntime: yield* sharedRuntimeSiblings(instance, configured),
      linkedRemoval: "not-supported" as const,
      linkedMachines: [],
    };
  });

  const removeDataPaths = Effect.fn("ProviderLifecycleService.removeDataPaths")(function* (
    paths: ReadonlyArray<string>,
  ) {
    yield* Effect.forEach(paths, (target) => fileSystem.remove(target, { recursive: true }), {
      discard: true,
    });
  });

  const remove = Effect.fn("ProviderLifecycleService.remove")(function* (
    input: ProviderLifecycleRemoveInput,
  ) {
    const instance = yield* target(input.instanceId);
    const current = yield* settings.getSettings.pipe(
      Effect.mapError(
        (cause) =>
          new ProviderSetupError({
            instanceId: input.instanceId,
            operation: "remove",
            detail: "Could not read provider settings.",
            cause,
          }),
      ),
    );
    const configured = deriveProviderInstanceConfigMap(current);
    const live = yield* registry.getInstance(input.instanceId);
    const agentId = yield* managedBinaryAgentId(instance);
    const dataPaths = yield* existingDataPaths(instance);
    const settingsWritable = yield* Effect.gen(function* () {
      yield* fileSystem.access(path.dirname(config.settingsPath), { writable: true });
      if (yield* fileSystem.exists(config.settingsPath)) {
        yield* fileSystem.access(config.settingsPath, { writable: true });
      }
    }).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    const steps = removalSteps({
      canSignOut: live?.auth !== undefined,
      signOut: input.signOut === true,
      canRemoveInstall: yield* installation.canRemove({ instanceId: input.instanceId }),
      uninstall: input.uninstall === true,
      sharedRuntime: (yield* sharedRuntimeSiblings(instance, configured)).length > 0,
      acpManagedAgentId: agentId,
      hasOwnedData: dataPaths.length > 0,
    });
    const stepFailure = (detail: string) => (cause: unknown) =>
      new ProviderSetupError({
        instanceId: input.instanceId,
        operation: "remove",
        detail,
        cause,
      });
    const local = yield* executeRemovalSteps(
      steps,
      (step) => {
        switch (step) {
          case "sign-out":
            return providerAuth
              .logout({ instanceId: input.instanceId })
              .pipe(
                Effect.mapError(stepFailure("Could not sign out of the provider.")),
                Effect.as<ProviderRemovalStepRun>({ outcome: "done" }),
              );
          case "uninstall-install":
            return installation
              .remove({ instanceId: input.instanceId })
              .pipe(
                Effect.mapError(stepFailure("Could not uninstall the provider's CLI.")),
                Effect.as<ProviderRemovalStepRun>({ outcome: "done" }),
              );
          case "remove-settings":
            return settings
              .updateProviderInstance({
                operation: "remove",
                instanceId: input.instanceId,
              })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderSetupError({
                      instanceId: input.instanceId,
                      operation: "remove",
                      detail: "Could not remove the provider settings.",
                      cause,
                    }),
                ),
                Effect.as<ProviderRemovalStepRun>({ outcome: "done" }),
              );
          case "remove-managed-binary":
            if (agentId === undefined) {
              return Effect.succeed<ProviderRemovalStepRun>({ outcome: "skipped" });
            }
            return acpRegistry.uninstallManagedBinary({ agentId }).pipe(
              Effect.mapError(stepFailure("Could not remove the provider's downloaded agent.")),
              Effect.map((result): ProviderRemovalStepRun =>
                result.removed
                  ? { outcome: "done" }
                  : {
                      outcome: "skipped",
                      detail: "Another instance still uses this agent's managed binary.",
                    },
              ),
            );
          case "delete-local-data":
            return Effect.gen(function* () {
              // Settings are gone by now, so siblings and owned paths are read from the new state.
              const currentPaths = yield* existingDataPaths(instance);
              if (currentPaths.length === 0) {
                return { outcome: "skipped" } as const;
              }
              yield* removeDataPaths(currentPaths);
              return { outcome: "done" } as const;
            }).pipe(Effect.mapError(stepFailure("Could not delete the provider's local data.")));
        }
      },
      settingsWritable ? undefined : "The settings file is read-only, so nothing was changed.",
    );

    const linkedMachines: ProviderLifecycleLinkedResult[] = (
      input.linkedMachineEnvironmentIds ?? []
    ).map((environmentId) => ({
      environmentId,
      label: String(environmentId),
      outcome: "not-supported" as const,
      detail: "Removing providers on linked machines is not supported yet.",
    }));

    return { instanceId: input.instanceId, local, linkedMachines };
  });

  return ProviderLifecycleService.of({ describe, remove });
});

export const layer = Layer.effect(ProviderLifecycleService, make);
