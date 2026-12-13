import type { ProviderInstanceConfig } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

import type { ManagedPeerCliDriver } from "./managedPeerCli.ts";
import type { ProviderSyncEntry } from "./providerCredentialMap.ts";
import {
  customProviderBinary,
  detectProviderBinary,
  ensureProviderBinary,
  type ProviderCredentialFs,
  type ProviderSyncPaths,
} from "./providerCredentialSync.ts";

/**
 * Verified install orchestration for CLIs a synced provider needs on this
 * machine: one shared attempt per actual CLI, a completed attempt believed
 * only when the same binary detection that gates it finds the CLI.
 */

export interface ProviderInstallDetection extends ProviderSyncPaths {
  readonly pathEnv?: string;
  readonly binaryPath?: string;
}

/** Verified install state at answer time; nothing here waits on the install itself. */
export interface ProviderInstallOutcome {
  /** The CLI's binary checks out right now, or the provider has no CLI to install. */
  readonly installed: boolean;
  /** An install for this CLI is running, started by this or an earlier check. */
  readonly installAttempted: boolean;
  /** The last completed attempt left the CLI absent; the current attempt is a retry. */
  readonly installFailed: boolean;
}

/** The host install mechanisms the sync service knows how to invoke. */
export interface ProviderInstallHooks {
  /** Runs the map's official install command (plain argv, never a shell pipeline). */
  readonly runCommand: (argv: ReadonlyArray<string>) => Effect.Effect<boolean>;
  /** Starts Tess's own managed installer and waits for it (Codex managed mode, Antigravity). */
  readonly runTessManaged: (driver: string) => Effect.Effect<boolean>;
  /** Runs the ACP Registry's own install action for an instance. */
  readonly runAcpRegistry: (instance: ProviderInstanceConfig) => Effect.Effect<boolean>;
  /** Runs the managed peer CLI download (`kind: "local"` entries; Muse and Devin). */
  readonly runManagedPeerCli: (driver: ManagedPeerCliDriver) => Effect.Effect<boolean>;
}

export interface ResolvedProviderInstall {
  /**
   * Dedup identity of the CLI being installed — the actual binaries, not the
   * driver, so OpenCode and OpenDesign (same `opencode` CLI) share one
   * attempt. Entries naming no binaries get a per-mechanism fallback key.
   */
  readonly installKey: string;
  readonly install: Effect.Effect<boolean>;
}

const configString = (instance: ProviderInstanceConfig, key: string): string | undefined => {
  const config = instance.config;
  if (config === null || typeof config !== "object" || Array.isArray(config)) return undefined;
  const value = (config as Record<string, unknown>)[key];
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
};

/**
 * Turns a map entry's installer declaration into a runnable effect, or null
 * when there is no automatic installer (manual, or a `local` driver with no
 * managed installer). Hooks stay suspended so resolving never runs one.
 */
export const resolveProviderInstall = (input: {
  readonly entry: ProviderSyncEntry;
  readonly instance: ProviderInstanceConfig | undefined;
  readonly agentId?: string | undefined;
  readonly hooks: ProviderInstallHooks;
}): ResolvedProviderInstall | null => {
  const { entry, instance, hooks } = input;
  const cliKey = entry.binaries.length > 0 ? `cli:${entry.binaries.join(",")}` : null;
  const resolved = (fallback: string, install: Effect.Effect<boolean>) => ({
    installKey: cliKey ?? fallback,
    install,
  });
  const installer = entry.installer;
  switch (installer.kind) {
    case "manual":
      return null;
    case "command":
      // Codex's managed setup is Tess's own installer, not the npm command.
      if (
        entry.driver === "codex" &&
        instance !== undefined &&
        configString(instance, "setupMode") === "managed"
      ) {
        return resolved(
          "tessManaged:codex",
          Effect.suspend(() => hooks.runTessManaged("codex")),
        );
      }
      return resolved(
        `command:${installer.argv.join(" ")}`,
        Effect.suspend(() => hooks.runCommand(installer.argv)),
      );
    case "tessManaged":
      return resolved(
        `tessManaged:${entry.driver}`,
        Effect.suspend(() => hooks.runTessManaged(entry.driver)),
      );
    case "acpRegistry":
      return instance === undefined
        ? null
        : resolved(
            `acpRegistry:${input.agentId ?? "registry"}`,
            Effect.suspend(() => hooks.runAcpRegistry(instance)),
          );
    case "local": {
      // Only drivers with a managed download installer are attempted.
      const driver = entry.driver;
      if (driver !== "muse" && driver !== "devin") return null;
      return resolved(
        `local:${driver}`,
        Effect.suspend(() => hooks.runManagedPeerCli(driver)),
      );
    }
  }
  return null;
};

interface InstallAttempt {
  readonly running: boolean;
  /** The last completed attempt's verdict; meaningful only while `running` or until re-checked. */
  readonly failed: boolean;
  readonly done: Deferred.Deferred<void>;
}

export interface ProviderSyncInstaller {
  /**
   * Answers the CLI's verified state and keeps a needed install running in
   * the background; a slow installer never holds a peer's request open.
   */
  readonly ensure: (input: {
    readonly entry: ProviderSyncEntry;
    readonly detection: ProviderInstallDetection;
    readonly resolved: ResolvedProviderInstall | null;
    /**
     * Runs — serialized against other installs' callbacks and guarded against
     * defects — once the attempt it belongs to leaves a verified binary.
     */
    readonly onVerifiedInstall?: Effect.Effect<unknown>;
  }) => Effect.Effect<ProviderInstallOutcome>;
  /** Completes when every install started so far finishes; a test and shutdown seam. */
  readonly settled: Effect.Effect<void>;
}

export const makeProviderSyncInstaller = Effect.fn("ProviderSyncInstaller.make")(function* (
  fs: ProviderCredentialFs,
) {
  const scope = yield* Effect.scope;
  const attempts = new Map<string, InstallAttempt>();
  // Post-install callbacks (registry rebuilds) run one at a time.
  const refreshLock = yield* Semaphore.make(1);

  const ensure = Effect.fn("providerSyncInstaller.ensure")(function* (input: {
    readonly entry: ProviderSyncEntry;
    readonly detection: ProviderInstallDetection;
    readonly resolved: ResolvedProviderInstall | null;
    readonly onVerifiedInstall?: Effect.Effect<unknown>;
  }) {
    const before = detectProviderBinary(input.entry, input.detection, fs);
    if (before.found !== null || before.notApplicable) {
      const key = customProviderBinary(input.entry, input.detection.binaryPath)
        ? undefined
        : input.resolved?.installKey;
      const state = key === undefined ? undefined : attempts.get(key);
      // A CLI that shows up on its own clears a recorded failure.
      if (key !== undefined && state !== undefined && !state.running) {
        attempts.delete(key);
      }
      return {
        installed: true,
        installAttempted: false,
        installFailed: false,
      } satisfies ProviderInstallOutcome;
    }
    if (input.resolved === null || customProviderBinary(input.entry, input.detection.binaryPath)) {
      return {
        installed: false,
        installAttempted: false,
        installFailed: false,
      } satisfies ProviderInstallOutcome;
    }
    const key = input.resolved.installKey;
    const state = attempts.get(key);
    if (state?.running === true) {
      // Same actual CLI already installing (e.g. OpenCode alongside OpenDesign).
      return {
        installed: false,
        installAttempted: true,
        installFailed: state.failed,
      } satisfies ProviderInstallOutcome;
    }
    const previouslyFailed = state?.failed ?? false;
    const done = yield* Deferred.make<void>();
    attempts.set(key, { running: true, failed: previouslyFailed, done });
    const { entry, detection, resolved, onVerifiedInstall } = input;
    yield* ensureProviderBinary({
      entry,
      detection,
      fs,
      install: resolved.install,
    }).pipe(
      Effect.matchCauseEffect({
        onFailure: () =>
          Effect.sync(() => {
            attempts.set(key, { running: false, failed: true, done });
          }),
        onSuccess: Effect.fn("ProviderSyncInstaller.finish")(function* (outcome: {
          readonly installedAfter: boolean;
        }) {
          attempts.set(key, { running: false, failed: !outcome.installedAfter, done });
          // A failed refresh must leave the verified install intact.
          if (outcome.installedAfter && onVerifiedInstall !== undefined) {
            yield* refreshLock
              .withPermits(1)(onVerifiedInstall)
              .pipe(
                Effect.catchCause(() =>
                  Effect.logWarning("The provider installed but did not refresh."),
                ),
              );
          }
        }),
      }),
      Effect.ensuring(Deferred.succeed(done, undefined).pipe(Effect.ignore)),
      Effect.forkIn(scope),
    );
    return {
      installed: false,
      installAttempted: true,
      installFailed: previouslyFailed,
    } satisfies ProviderInstallOutcome;
  });

  // Suspended so the attempt list is captured when `settled` runs, not when
  // this object was built.
  const settled = Effect.suspend(() =>
    Effect.forEach(
      [...attempts.values()],
      (attempt) => (attempt.running ? Deferred.await(attempt.done) : Effect.void),
      { discard: true },
    ),
  );

  return { ensure, settled } satisfies ProviderSyncInstaller;
});
