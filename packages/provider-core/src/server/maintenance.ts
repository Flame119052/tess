import type { ProviderDriverKind } from "@t3tools/contracts";
import type * as Effect from "effect/Effect";

export interface ProviderMaintenanceCapabilities {
  readonly provider: ProviderDriverKind;
  readonly packageName: string | null;
  readonly update: ProviderMaintenanceCommandAction | null;
  /**
   * An install T3 Code owns and replaces itself, such as an ACP Registry agent unpacked into
   * T3's tools directory. The runner runs it where an installer command would have run.
   */
  readonly selfUpdate?: ProviderSelfUpdateAction;
  /** undefined defers to npm; null means the installer could not determine the latest version. */
  readonly latestVersion?: string | null;
  /**
   * Deferred until update checks are enabled; `null` falls back to
   * `latestVersion`, then npm.
   */
  readonly lookupLatestVersion?: Effect.Effect<string | null>;
  /**
   * Fetches the installer metadata `lookupLatestVersion` reads. It writes to the host, so only an
   * explicit update check runs it, once per `key` for lookups that share an installation.
   */
  readonly refreshLatestVersionSource?: {
    readonly key: string;
    readonly run: Effect.Effect<void>;
  };
  /** Separates installer release channels that share an update command. */
  readonly latestVersionCacheKey?: string;
  /** Fail closed when the live version lookup cannot verify what an unpinned updater would install. */
  readonly requireVerifiedLatestVersion?: boolean;
  readonly compareVersions?: (current: string, latest: string) => number;
  /** Resolved executable path for advisories when no update command is proven. */
  readonly installPath?: string;
  /** Displayed for manual updates; never executed by T3 Code. */
  readonly manualCommand?: string;
  /** Why an owner-configured update command was refused; disables one-click updates. */
  readonly configuredUpdateError?: string;
  /** Updates a runtime T3 Code installed itself, used when there is no `update` command. */
  readonly managedUpdate?: ProviderMaintenanceManagedAction;
}

export interface ProviderMaintenanceManagedAction {
  readonly lockKey: string;
  /** Completes once the new runtime is installed. `onProgress` takes each step's status line. */
  readonly run: (
    onProgress: (message: string) => Effect.Effect<void>,
  ) => Effect.Effect<void, Error>;
}

export interface ProviderMaintenanceCommandAction {
  readonly command: string;
  readonly executable: string;
  readonly args: ReadonlyArray<string>;
  readonly lockKey: string;
  /** The provider's environment, including its PATH and custom home. */
  readonly env?: NodeJS.ProcessEnv;
}

/** What an installer reports, in the shape the update runner already understands. */
export interface ProviderSelfUpdateOutcome {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export interface ProviderSelfUpdateAction {
  /** Shown while it runs and in provider settings; T3 Code runs this work, not the shell. */
  readonly command: string;
  /** Serializes updates that replace the same install, like a command action's lock key. */
  readonly lockKey: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly run: Effect.Effect<ProviderSelfUpdateOutcome>;
}
