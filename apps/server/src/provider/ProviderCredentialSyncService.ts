// oxlint-disable effecttsgo/node-builtin-import -- credential files, the macOS keychain, and official installers are OS processes and files.
import {
  PROVIDER_SYNC_PEER_APPLY_PATH,
  PROVIDER_SYNC_PEER_PREPARE_PATH,
  PROVIDER_SYNC_PEER_REQUEST_INSTANCE_PATH,
  PROVIDER_DISPLAY_NAMES,
  ProviderSyncApplyResponse,
  ProviderSyncPrepareResponse,
  ProviderSyncRequestResponse,
  defaultInstanceIdForDriver,
  resolveProviderInstanceEnabled,
  isUnconfiguredDefaultInstanceEnabled,
  peerLinkProviderLoginSync,
  homeOffersProviderSignIns,
  resolveProviderInstanceSyncToLinkedMachines,
  isSecretReference,
  EnvironmentId,
  type PeerLink,
  type ProviderCredentialSyncStatusItem,
  type ProviderInstanceConfig,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderSyncDriverCredentials,
  type ProviderSyncInstance,
  type ProviderSyncEnvelope,
  type ProviderSyncPayload,
  type ProviderSyncReason,
  type ProviderSyncDeliveryItem,
  isProviderSyncReason,
  type ProviderSyncInstancePullRequest,
  type ProviderSyncInstancePushRequest,
  type ProviderSyncInstancePushResult,
  type ServerSettings as ServerSettingsValue,
} from "@t3tools/contracts";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { ChildProcessSpawner } from "effect/process";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { AcpRegistryCatalog } from "@t3tools/provider-acp-registry/server/AcpRegistrySupport";
import { AcpRegistrySettings } from "@t3tools/provider-acp-registry/settings";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import { ensureManagedPeerCliInstalled, type ManagedPeerCliDriver } from "./managedPeerCli.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";
import { providerSyncEntryFor, type ProviderSyncEntry } from "./providerCredentialMap.ts";
import {
  makeProviderSyncInstaller,
  resolveProviderInstall,
  type ProviderInstallHooks,
} from "./providerSyncInstaller.ts";
import * as AntigravityInstallation from "./AntigravityInstallation.ts";
import * as CodexInstallation from "./CodexInstallation.ts";
import * as ProviderCredentialStore from "./ProviderCredentialStore.ts";
import {
  applyProviderCredentials,
  canSyncCredentialsToPeer,
  credentialDigest,
  credentialWatchTargets,
  decryptProviderSyncPayload,
  decodeProviderSyncProvenance,
  dropProviderSyncProvenance,
  emptyProviderSyncProvenance,
  encryptProviderSyncPayload,
  findSyncedRecord,
  localCredentialChangedAtMs,
  makeProviderPushLedger,
  makeProviderRefusalLedger,
  makeProviderSyncReceiver,
  makeNodeKeychainAccess,
  makeNodeProviderCredentialFs,
  mergeSyncedRecords,
  partitionSyncKeychainEntries,
  providerAccountKey,
  providerSecretSlotInstanceId,
  isProviderSecretSlot,
  CREDENTIAL_STORE_SERVICE_PREFIX,
  SETTINGS_SECRET_SERVICE_PREFIX,
  readProviderCredentials,
  secretConfigSkeleton,
  recordProviderSyncProvenance,
  removeSyncedCredentialsDetailed,
  shouldApplyIncomingCredential,
  shouldEnsureInstalledOnPeer,
  staleProviderSyncDrivers,
  type ProviderSyncProvenance,
  type ProviderSyncProvenanceEntry,
  type ProviderSyncReceiver,
  type SyncedCredentialRecord,
} from "./providerCredentialSync.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSettings from "../serverSettings.ts";
import { mapSettingsSecretValues, SECRET_REDACTED } from "../settingsSecrets.ts";

const INSTALL_TIMEOUT_MS = 600_000;
/** One request to a peer; a sleeping or unreachable machine must never hold a sync (or an unlink) open. */
const PEER_REQUEST_TIMEOUT = "10 seconds";
// A backup stands in only after every home above it has been silent here this long; heartbeats
// come every resync, so three missed passes are needed. A backup's own check must be this fresh.
const FAILOVER_LEASE_MS = 15 * 60_000;
const FAILOVER_CHECK_MAX_AGE_MS = 2 * 60_000;
/** Keychain items and API keys have no file to watch; a cheap re-read catches their changes. */
const RESYNC_INTERVAL = "5 minutes";
/** A first sync answered in the settings action stays bounded; the ordinary pass owns retries. */
const TARGETED_SYNC_TIMEOUT = "5 seconds";

type SyncRequirements = HttpClient.HttpClient | Digest.Digest | ServerSecretStore.ServerSecretStore;

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const configRecord = (instance: ProviderInstanceConfig): Readonly<Record<string, unknown>> =>
  isRecord(instance.config) ? instance.config : {};

const configString = (instance: ProviderInstanceConfig, key: string): string | undefined => {
  const value = configRecord(instance)[key];
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
};

const configValuePresent = (instance: ProviderInstanceConfig, key: string): boolean => {
  const value = configRecord(instance)[key];
  return value !== undefined && value !== "";
};

const acpAgentId = (instance: ProviderInstanceConfig): string | undefined =>
  instance.driver === "acpRegistry" ? configString(instance, "agentId") : undefined;

const entryForInstance = (instance: ProviderInstanceConfig): ProviderSyncEntry =>
  providerSyncEntryFor(instance.driver, acpAgentId(instance));

// Only the driver's own allowlisted sign-in variables travel, and only as stored sensitive values.
const syncedEnvironmentNames = (instance: ProviderInstanceConfig): ReadonlyArray<string> => {
  const allowed = entryForInstance(instance).secretEnvironment ?? [];
  return (instance.environment ?? [])
    .filter((variable) => variable.sensitive && allowed.includes(variable.name))
    .map((variable) => variable.name);
};

const providerEnvironmentSecretSlot = (instanceId: string, name: string): string => {
  const segment = (value: string) => Buffer.from(value, "utf8").toString("base64url");
  return `provider-env-${segment(instanceId)}-${segment(name)}`;
};

const isProviderInstanceId = Schema.is(ProviderInstanceId);
const isProviderDriverKind = Schema.is(ProviderDriverKind);

const INSTANCE_PROVENANCE_PREFIX = "instance:";
const provenanceKeyForInstance = (instanceId: ProviderInstanceId): string =>
  `${INSTANCE_PROVENANCE_PREFIX}${instanceId}`;
const instanceIdFromProvenanceKey = (key: string): ProviderInstanceId | undefined => {
  if (!key.startsWith(INSTANCE_PROVENANCE_PREFIX)) return undefined;
  const raw = key.slice(INSTANCE_PROVENANCE_PREFIX.length);
  return isProviderInstanceId(raw) ? raw : undefined;
};

// Mirrors provider metadata without importing every driver into this service's module graph.
const DRIVERS_WITHOUT_DEFAULT_INSTANCE: ReadonlySet<string> = new Set([
  "acpRegistry",
  "opencode",
  "opendesign",
]);

type LogicalInstanceEntries = ReadonlyArray<readonly [ProviderInstanceId, ProviderInstanceConfig]>;

const configuredInstanceEntries = (settings: Pick<ServerSettingsValue, "providerInstances">) =>
  Object.entries(settings.providerInstances).map(
    ([id, instance]) => [ProviderInstanceId.make(id), instance] as const,
  );

const implicitDefaultInstanceForId = (
  settings: Pick<ServerSettingsValue, "providerInstances" | "removedProviderInstanceIds">,
  instanceId: ProviderInstanceId,
): ProviderInstanceConfig | undefined => {
  if (!isProviderDriverKind(instanceId)) return undefined;
  const driver = instanceId as unknown as ProviderDriverKind;
  if (
    DRIVERS_WITHOUT_DEFAULT_INSTANCE.has(driver) ||
    defaultInstanceIdForDriver(driver) !== instanceId ||
    settings.removedProviderInstanceIds.includes(instanceId)
  ) {
    return undefined;
  }
  return { driver };
};

const logicalInstancesForDriver = (
  settings: Pick<ServerSettingsValue, "providerInstances" | "removedProviderInstanceIds">,
  driver: ProviderDriverKind,
): LogicalInstanceEntries => {
  const entries = configuredInstanceEntries(settings).filter(
    ([, instance]) => instance.driver === driver,
  );
  const defaultId = defaultInstanceIdForDriver(driver);
  if (
    !DRIVERS_WITHOUT_DEFAULT_INSTANCE.has(driver) &&
    !settings.removedProviderInstanceIds.includes(defaultId) &&
    !entries.some(([instanceId]) => instanceId === defaultId)
  ) {
    entries.push([defaultId, { driver }]);
  }
  return entries;
};

const credentialLocationEnvironmentNames = (entry: ProviderSyncEntry): ReadonlySet<string> => {
  const names = new Set(["HOME", "USERPROFILE"]);
  for (const file of entry.credentialFiles) {
    if (file.envDir !== undefined) names.add(file.envDir.toUpperCase());
  }
  for (const item of entry.keychain) {
    if (item.fileFallback?.envDir !== undefined) names.add(item.fileFallback.envDir.toUpperCase());
  }
  return names;
};

const hasCredentialLocationOverride = (
  instance: ProviderInstanceConfig,
  entry: ProviderSyncEntry,
): boolean => {
  if (configValuePresent(instance, "homePath")) return true;
  if (configValuePresent(instance, "shadowHomePath")) return true;
  if (configValuePresent(instance, "serverUrl")) return true;
  const pathNames = credentialLocationEnvironmentNames(entry);
  return (instance.environment ?? []).some((variable) =>
    pathNames.has(variable.name.toUpperCase()),
  );
};

const isSyncedSecretMarker = (value: unknown): boolean =>
  value === SECRET_REDACTED ||
  (isRecord(value) &&
    Object.values(value).length > 0 &&
    Object.values(value).every((entry) => entry === SECRET_REDACTED));

const syncedSecretConfig = (config: Readonly<Record<string, unknown>> | undefined) =>
  Object.fromEntries(
    Object.entries(config ?? {}).filter(([, value]) => isSyncedSecretMarker(value)),
  );

const providerConfigSecretSlotPrefix = (
  instanceId: string,
  driver: string,
  field: string,
): string => {
  const segment = (value: string) => Buffer.from(value, "utf8").toString("base64url");
  return `provider-config-${segment(instanceId)}-${segment(driver)}-${segment(field)}`;
};

const unsafeAcpRegistryInstance = (instance: ProviderInstanceConfig): boolean => {
  if (instance.driver !== "acpRegistry") return false;
  const config = configRecord(instance);
  const commandArgs = config.commandArgs;
  const source = config.source;
  return (
    acpAgentId(instance) === undefined ||
    configValuePresent(instance, "commandPath") ||
    configValuePresent(instance, "authMethodId") ||
    (commandArgs !== undefined && (!Array.isArray(commandArgs) || commandArgs.length > 0)) ||
    (source !== undefined && source !== "" && source !== "registry")
  );
};

interface InstanceSyncSafety {
  readonly entry: ProviderSyncEntry;
  readonly hardBlocked: boolean;
  readonly singleIdentity: boolean;
  readonly ambientCredentials: boolean;
  readonly scopedCredentials: boolean;
}

const usesDefaultAmbientCredentialStore = (candidate: ProviderInstanceConfig): boolean => {
  const candidateEntry = entryForInstance(candidate);
  const candidateAuthMethod = configString(candidate, "authMethod");
  return (
    resolveProviderInstanceEnabled(candidate) &&
    !hasCredentialLocationOverride(candidate, candidateEntry) &&
    configString(candidate, "setupMode") !== "managed" &&
    !configValuePresent(candidate, "apiEndpoint") &&
    !configValuePresent(candidate, "accountsDirectory") &&
    (candidateAuthMethod === undefined || candidateAuthMethod === "oauth-personal") &&
    !unsafeAcpRegistryInstance(candidate) &&
    (candidate.environment ?? []).length === 0 &&
    !configValuePresent(candidate, "binaryPath") &&
    !configValuePresent(candidate, "launchArgs")
  );
};

const instanceSyncSafety = (
  settings: Pick<ServerSettingsValue, "providerInstances" | "removedProviderInstanceIds">,
  instanceId: ProviderInstanceId,
  instance: ProviderInstanceConfig,
): InstanceSyncSafety => {
  const entry = entryForInstance(instance);
  const authMethod = configString(instance, "authMethod");
  const hardBlocked =
    hasCredentialLocationOverride(instance, entry) ||
    configString(instance, "setupMode") === "managed" ||
    configValuePresent(instance, "apiEndpoint") ||
    configValuePresent(instance, "accountsDirectory") ||
    (authMethod !== undefined && authMethod !== "oauth-personal") ||
    unsafeAcpRegistryInstance(instance);
  const identityInstances =
    instance.driver === "acpRegistry"
      ? configuredInstanceEntries(settings).filter(
          ([, candidate]) =>
            candidate.driver === instance.driver && acpAgentId(candidate) === acpAgentId(instance),
        )
      : logicalInstancesForDriver(settings, instance.driver);
  // Count only enabled instances that actually share the driver's default ambient store so
  // isolated accounts (custom homes, endpoints, managed shadow homes, API-key instances, or
  // disabled duplicates) never block the default instance from syncing.
  const ambientInstances = identityInstances.filter(([, candidate]) =>
    usesDefaultAmbientCredentialStore(candidate),
  );
  const singleIdentity = ambientInstances.length === 1 && ambientInstances[0]?.[0] === instanceId;
  const hasAmbientCredentials = entry.credentialFiles.length > 0 || entry.keychain.length > 0;
  // Environment and launch customizations can redirect or replace the CLI's own sign-in even
  // when they do not name one of the credential paths we know. Scoped secrets remain exact.
  const ambientIdentityCustomized =
    (instance.environment ?? []).length > 0 ||
    configValuePresent(instance, "binaryPath") ||
    configValuePresent(instance, "launchArgs");
  return {
    entry,
    hardBlocked,
    singleIdentity,
    ambientCredentials:
      hasAmbientCredentials && !hardBlocked && singleIdentity && !ambientIdentityCustomized,
    scopedCredentials: !hardBlocked,
  };
};

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodePrepare = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ProviderSyncPrepareResponse),
);
const decodeApply = Schema.decodeUnknownEffect(Schema.fromJsonString(ProviderSyncApplyResponse));
const decodeRequest = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ProviderSyncRequestResponse),
);
const decodeAcpSettings = Schema.decodeUnknownEffect(AcpRegistrySettings);

export class ProviderCredentialSyncError extends Schema.TaggedError<ProviderCredentialSyncError>()(
  "ProviderCredentialSyncError",
  {
    message: Schema.String,
  },
) {}

const syncError = (message: string) => new ProviderCredentialSyncError({ message });

const payloadHasDuplicateDrivers = (
  providers: ReadonlyArray<ProviderSyncDriverCredentials>,
): boolean => {
  const seen = new Set<string>();
  for (const provider of providers) {
    if (seen.has(provider.driver)) return true;
    seen.add(provider.driver);
  }
  return false;
};

export class ProviderCredentialSync extends Context.Service<
  ProviderCredentialSync,
  {
    /** Pushes credentials (and install checks) to every linked full-access machine. Counts pushed providers. */
    readonly syncNow: Effect.Effect<{ readonly providersSynced: number }>;
    /**
     * Runs one bounded first sync to one explicitly enabled target. None means the
     * target is unsupported or the attempt did not finish; zero means it finished
     * without a verified sign-in transfer.
     */
    readonly syncNowToLinkedMachine: (
      environmentId: EnvironmentId,
      expectedLinkedAt?: PeerLink["linkedAt"],
    ) => Effect.Effect<
      Option.Option<{
        readonly providersSynced: number;
        readonly providersDeclined?: number;
        readonly providersPending?: number;
        readonly noShareableAccounts?: boolean;
        readonly providers?: ReadonlyArray<ProviderSyncDeliveryItem>;
      }>
    >;
    /** Removes one provider's synced credentials from every linked full-access machine. */
    readonly removeFromLinkedMachines: (
      instanceId: ProviderInstanceId,
    ) => Effect.Effect<{ readonly removedFromMachines: number }>;
    /** Asks one machine to remove the credentials this machine sent it, before it is unlinked. Bounded by a timeout. */
    readonly removeFromPeer: (
      environmentId: string,
    ) => Effect.Effect<{ readonly removedFromMachines: number }>;
    readonly status: Effect.Effect<ReadonlyArray<ProviderCredentialSyncStatusItem>>;
    /** Asks every linked full-access machine to push its providers here; counts only accepted pulls that did not report failure. */
    readonly requestSyncFromLinkedMachines: (
      request: ProviderSyncInstancePullRequest,
    ) => Effect.Effect<{ readonly machinesAsked: number }>;
    /**
     * Pushes one exact sign-in from this enrolled home to one consenting full-access linked machine.
     */
    readonly pushInstanceToLinkedMachine: (
      request: ProviderSyncInstancePushRequest,
    ) => Effect.Effect<ProviderSyncInstancePushResult>;
    /** Answers a linked machine's pull request: pushes only when this machine's link to it allows logins. */
    readonly handlePeerSyncRequest: (
      sourceEnvironmentId: string,
      request: ProviderSyncInstancePullRequest,
    ) => Effect.Effect<{ readonly accepted: boolean; readonly completed: boolean }>;
    /** Receiver side for the peer routes: prepare an encrypted handoff. */
    readonly peerPrepare: (
      senderEnvironmentId: string,
    ) => Effect.Effect<ProviderSyncPrepareResponse, ProviderCredentialSyncError>;
    /** Receiver side: decrypt and apply a sync or removal from a full-access peer. */
    readonly peerReceive: (
      envelope: ProviderSyncEnvelope,
      sender: { readonly environmentId: string; readonly sessionId: string },
    ) => Effect.Effect<ProviderSyncApplyResponse, ProviderCredentialSyncError>;
  }
>()("t3/provider/ProviderCredentialSyncService/ProviderCredentialSync") {}

const runInstallCommand = (argv: ReadonlyArray<string>): Effect.Effect<boolean> =>
  argv.length === 0
    ? Effect.succeed(false)
    : Effect.callback<boolean>((resume) => {
        const child = NodeChildProcess.spawn(argv[0] as string, argv.slice(1), { stdio: "ignore" });
        child.on("error", () => resume(Effect.succeed(false)));
        child.on("close", (code: number | null) => resume(Effect.succeed(code === 0)));
        return Effect.sync(() => {
          child.kill("SIGKILL");
        });
      }).pipe(
        Effect.timeout(`${INSTALL_TIMEOUT_MS} millis`),
        Effect.orElseSucceed(() => false),
      );

const waitForManagedInstall = Effect.fn("ProviderCredentialSync.waitForManagedInstall")(
  (state: Effect.Effect<{ readonly phase: string }>) =>
    Effect.gen(function* () {
      for (let attempt = 0; attempt < INSTALL_TIMEOUT_MS / 1_000; attempt += 1) {
        const current = yield* state.pipe(Effect.option);
        if (Option.isSome(current)) {
          if (current.value.phase === "succeeded") return true;
          if (current.value.phase === "failed" || current.value.phase === "cancelled") return false;
        }
        yield* Effect.sleep("1 second");
      }
      return false;
    }),
);

const make = Effect.fn("ProviderCredentialSync.make")(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const settings = yield* ServerSettings.ServerSettingsService;
  const peerLinksOption = yield* Effect.serviceOption(PeerLinks.PeerLinks);
  const environmentAuth = yield* Effect.serviceOption(EnvironmentAuth.EnvironmentAuth);
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const codexInstallation = yield* Effect.serviceOption(CodexInstallation.CodexInstallation);
  const antigravityInstallation = yield* Effect.serviceOption(
    AntigravityInstallation.AntigravityInstallation,
  );
  const acpCatalog = yield* Effect.serviceOption(AcpRegistryCatalog);
  const scope = yield* Effect.scope;
  const platform = yield* HostProcess.Platform;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const hostUsername = yield* HostProcess.Username;
  const username = hostUsername?.trim() ?? "";
  if (username.length === 0) {
    return yield* syncError("The operating-system username is unavailable for credential sync.");
  }
  const hostEnvironment = { ...(yield* HostProcess.Environment) };
  const secretStoreService = yield* ServerSecretStore.ServerSecretStore;
  const capturedHttp = yield* Effect.serviceOption(HttpClient.HttpClient);
  const capturedDigest = yield* Effect.serviceOption(Digest.Digest);
  const capturedSecrets = yield* Effect.serviceOption(ServerSecretStore.ServerSecretStore);
  const capturedCliFs = yield* Effect.serviceOption(FileSystem.FileSystem);
  const capturedCliPath = yield* Effect.serviceOption(Path.Path);
  const capturedCliSpawner = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner);
  const hostArch = yield* HostProcess.Architecture;
  const providerRegistry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
  const provenanceLock = yield* Semaphore.make(1);
  const syncLock = yield* Semaphore.make(1);

  // The service surface runs with the requirements captured at layer build, so
  // callers (routes, WebSocket handlers) need no extra context of their own.
  let requirementContext = Context.empty() as Context.Context<SyncRequirements>;
  if (Option.isSome(capturedHttp)) {
    requirementContext = Context.add(requirementContext, HttpClient.HttpClient, capturedHttp.value);
  }
  if (Option.isSome(capturedDigest)) {
    requirementContext = Context.add(requirementContext, Digest.Digest, capturedDigest.value);
  }
  if (Option.isSome(capturedSecrets)) {
    requirementContext = Context.add(
      requirementContext,
      ServerSecretStore.ServerSecretStore,
      capturedSecrets.value,
    );
  }
  const withCapturedRequirements = <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, Exclude<R, SyncRequirements>> =>
    effect.pipe(Effect.provideContext(requirementContext));
  const fs = makeNodeProviderCredentialFs(platform);
  const keychain = makeNodeKeychainAccess(platform);
  const receivers = new Map<string, ProviderSyncReceiver>();
  const provenancePath = NodePath.join(config.stateDir, "provider-sync.json");
  const pushLedger = makeProviderPushLedger();
  const providerInstall = yield* makeProviderSyncInstaller(fs);
  // Per destination, exact instances whose CLI a completed push left uninstalled.
  // While any remain, an unchanged credential digest must not suppress the next push.
  const installsPending = new Map<string, ReadonlySet<string>>();
  // Per destination, providers whose offered material a completed push did not
  // deliver (declined, refused, or unanswered). While any remain, an unchanged
  // digest must not suppress their retry.
  const deliveriesPending = new Map<string, ReadonlySet<string>>();
  const hasCredentials = (provider: ProviderSyncDriverCredentials) =>
    provider.files.length > 0 || provider.keychain.length > 0;
  const providerRetryKey = (provider: ProviderSyncDriverCredentials) =>
    `${provider.driver}:${provider.instance?.instanceId ?? ""}`;
  const refusals = makeProviderRefusalLedger(config.stateDir, fs);
  const reconcilePendingKeys = (input: {
    readonly previous: ReadonlySet<string> | undefined;
    readonly current: ReadonlyArray<ProviderSyncDriverCredentials>;
    readonly outgoing: ReadonlyArray<ProviderSyncDriverCredentials>;
    readonly latestPending: ReadonlyArray<string>;
  }) => {
    const next = new Set<string>(input.previous ?? []);
    const currentKeys = new Set(input.current.map(providerRetryKey));
    for (const key of next) {
      if (!currentKeys.has(key)) next.delete(key);
    }
    const latestPending = new Set(input.latestPending);
    for (const provider of input.outgoing) {
      const key = providerRetryKey(provider);
      if (latestPending.has(key)) next.add(key);
      else next.delete(key);
    }
    return next;
  };

  const syncPaths = () => ({
    stateDir: config.stateDir,
    homeDir: homeDirectory,
    baseDir: config.baseDir,
    platform,
    username,
    env: hostEnvironment as Readonly<Record<string, string | undefined>>,
  });

  // A nonempty home roster makes only its listed machines credential sources:
  // this machine may send (and trigger installs) only while enrolled, and may
  // take sync only from an enrolled sender. An empty roster keeps the legacy
  // behavior for everyone; unknown settings fail closed.
  const rosterAllows = (
    environmentId: string,
    roster: ReadonlyArray<EnvironmentId> | undefined,
  ): boolean =>
    roster !== undefined &&
    (roster.length === 0 || roster.some((id) => String(id) === environmentId));

  type SignInSourcePolicy =
    | { readonly kind: "linked" }
    | { readonly kind: "off" }
    | {
        readonly kind: "home";
        readonly environmentId: string;
        readonly backups: ReadonlyArray<string>;
      }
    | { readonly kind: "invalid" };

  const signInSourcePolicy = (current: ServerSettingsValue | undefined): SignInSourcePolicy => {
    if (current === undefined) return { kind: "invalid" };
    const source: unknown = (current as { readonly providerSignInSource?: unknown })
      .providerSignInSource;
    if (source === undefined) return { kind: "linked" };
    if (!isRecord(source)) return { kind: "invalid" };
    if (source.mode === "linked") return { kind: "linked" };
    if (source.mode === "off") return { kind: "off" };
    if (
      source.mode === "home" &&
      typeof source.environmentId === "string" &&
      source.environmentId.length > 0
    ) {
      const environmentId = source.environmentId;
      const backups = Array.isArray(source.backups)
        ? [
            ...new Set(
              source.backups.filter(
                (id): id is string =>
                  typeof id === "string" && id.length > 0 && id !== environmentId,
              ),
            ),
          ]
        : [];
      return { kind: "home", environmentId, backups };
    }
    return { kind: "invalid" };
  };

  // 0 for the chosen home, 1.. for its backups in order; undefined for any other machine.
  const sourceRank = (
    current: ServerSettingsValue | undefined,
    environmentId: string,
  ): number | undefined => {
    if (!rosterAllows(environmentId, current?.homeEnvironmentIds)) return undefined;
    const policy = signInSourcePolicy(current);
    if (policy.kind !== "home") return undefined;
    if (policy.environmentId === environmentId) return 0;
    const index = policy.backups.indexOf(environmentId);
    return index < 0 ? undefined : index + 1;
  };

  /** The homes ranked above a backup sender, or undefined when the sender is no backup here. */
  const failoverAbove = (
    current: ServerSettingsValue | undefined,
    environmentId: string,
  ): ReadonlyArray<string> | undefined => {
    const rank = sourceRank(current, environmentId);
    const policy = signInSourcePolicy(current);
    if (rank === undefined || rank === 0 || policy.kind !== "home") return undefined;
    return [policy.environmentId, ...policy.backups.slice(0, rank - 1)];
  };

  const takesBackCopy = (
    current: ServerSettingsValue,
    entry: ProviderSyncProvenanceEntry,
    sender: string,
    rank: number,
  ) =>
    entry.sourceEnvironmentId !== sender &&
    ((rank === 0 && entry.stoodInFor?.includes(sender) === true) ||
      (sourceRank(current, entry.sourceEnvironmentId) ?? -1) > rank);

  // Authenticated contact from each sender, in memory. A restart counts as contact from everyone,
  // so a backup never stands in before a full lease has passed here.
  const startedAtMs = yield* Clock.currentTimeMillis;
  const lastContactMs = new Map<string, number>();
  const heardFromRecently = (environmentIds: ReadonlyArray<string>, nowMs: number) =>
    environmentIds.some((id) => nowMs - (lastContactMs.get(id) ?? startedAtMs) < FAILOVER_LEASE_MS);

  type FailoverState = "standing-in" | "primary-active" | "primary-unknown";
  const failoverState = (
    current: ServerSettingsValue | undefined,
    senderEnvironmentId: string,
    check: ProviderSyncPayload["failover"] | undefined,
    nowMs: number,
  ): FailoverState | undefined => {
    const above = failoverAbove(current, senderEnvironmentId);
    if (above === undefined) return undefined;
    if (heardFromRecently(above, nowMs)) return "primary-active";
    if (
      check === undefined ||
      nowMs - check.checkedAtMs > FAILOVER_CHECK_MAX_AGE_MS ||
      check.checkedAtMs - nowMs > FAILOVER_CHECK_MAX_AGE_MS ||
      !above.every((id) => check.unreachable.some((unreachable) => String(unreachable) === id))
    )
      return "primary-unknown";
    return "standing-in";
  };

  const acceptsSignInsFrom = (
    current: ServerSettingsValue | undefined,
    environmentId: string,
  ): boolean => {
    if (!rosterAllows(environmentId, current?.homeEnvironmentIds)) return false;
    const policy = signInSourcePolicy(current);
    if (policy.kind === "linked") return true;
    if (policy.kind === "home") return policy.environmentId === environmentId;
    return false;
  };

  const refusalStatus = (current: ServerSettingsValue | undefined) =>
    signInSourcePolicy(current).kind === "invalid" ? ("error" as const) : ("opted-out" as const);

  const refusalReason = (
    current: ServerSettingsValue | undefined,
    senderEnvironmentId: string,
  ): ProviderSyncReason => {
    if (!rosterAllows(senderEnvironmentId, current?.homeEnvironmentIds)) return "not-a-home";
    return signInSourcePolicy(current).kind === "home" ? "other-home" : "sign-ins-off";
  };

  const canActAsHomeSource = Effect.gen(function* () {
    const [descriptor, current] = yield* Effect.all([
      environment.getDescriptor.pipe(Effect.option),
      settings.getSettings.pipe(Effect.option),
    ]);
    if (Option.isNone(descriptor) || Option.isNone(current)) return false;
    return rosterAllows(String(descriptor.value.environmentId), current.value.homeEnvironmentIds);
  });

  // One home-wide choice covers every worker that lists this home, including ones linked later;
  // a link's own switch still works alone. Unknown settings fall back to the link's switch.
  const signInLinkPolicy = Effect.gen(function* () {
    const [descriptor, current] = yield* Effect.all([
      environment.getDescriptor.pipe(Effect.option),
      settings.getSettings.pipe(Effect.option),
    ]);
    return (link: Pick<PeerLink, "providerLoginSync" | "environmentId">): boolean =>
      peerLinkProviderLoginSync(link) ||
      (Option.isSome(current) &&
        Option.isSome(descriptor) &&
        homeOffersProviderSignIns(
          current.value,
          descriptor.value.environmentId,
          link.environmentId,
        ));
  });

  // Instance id to account digest, for the accounts this machine's providers report signed in.
  const liveAccountKeys = Effect.gen(function* () {
    if (Option.isNone(providerRegistry)) return new Map<string, string>();
    const providers = yield* providerRegistry.value.getProviders;
    return new Map(
      providers.flatMap((provider) => {
        const key = providerAccountKey(provider.driver, provider.auth);
        return key === undefined ? [] : [[String(provider.instanceId), key] as const];
      }),
    );
  });

  const secretChangedAtMs = (name: string) =>
    fs.mtimeMs(NodePath.join(config.secretsDir, `${name}.bin`));

  const readProvenance = Effect.gen(function* () {
    const text = yield* Effect.try({
      try: () => NodeFS.readFileSync(provenancePath, "utf8"),
      catch: () => syncError("Could not read provider sync provenance."),
    }).pipe(Effect.option);
    if (Option.isNone(text)) return emptyProviderSyncProvenance();
    return decodeProviderSyncProvenance(text.value);
  });

  const writeProvenance = Effect.fn("ProviderCredentialSync.writeProvenance")(
    (provenance: ProviderSyncProvenance) =>
      Effect.gen(function* () {
        const encoded = yield* encodeJson(provenance).pipe(Effect.option);
        if (Option.isNone(encoded)) {
          return yield* syncError("Could not encode provider sync provenance.");
        }
        yield* Effect.try({
          try: () => fs.writeFile0600(provenancePath, Buffer.from(encoded.value, "utf8")),
          catch: () => syncError("Could not record provider sync provenance."),
        });
      }),
  );

  const secretEntry = (input: {
    readonly service: string;
    readonly account: string;
    readonly name: string;
    readonly bytes: Uint8Array;
    readonly synced: ReadonlyArray<SyncedCredentialRecord> | undefined;
  }) => ({
    service: input.service,
    account: input.account,
    valueBase64: Buffer.from(input.bytes).toString("base64"),
    updatedAtMs: Math.floor(
      localCredentialChangedAtMs({
        digest: credentialDigest(input.bytes),
        changedAtMs: secretChangedAtMs(input.name),
        record: findSyncedRecord(input.synced, { kind: "secret", name: input.name }),
      }),
    ),
  });

  const hasValue = (bytes: Uint8Array) => Buffer.from(bytes).toString("utf8").trim().length > 0;

  const readSecretStoreCredentials = Effect.fn("ProviderCredentialSync.readSecretStoreCredentials")(
    function* (
      entry: ProviderSyncEntry,
      instanceId: string,
      synced: ReadonlyArray<SyncedCredentialRecord> | undefined,
    ) {
      if (entry.credentialStoreNamespace === undefined) return [];
      const store = yield* ProviderCredentialStore.make(entry.credentialStoreNamespace, instanceId);
      const got = yield* store.get.pipe(Effect.option);
      const bytes = Option.isSome(got) ? got.value : Option.none<Uint8Array>();
      if (Option.isNone(bytes) || !hasValue(bytes.value)) return [];
      return [
        secretEntry({
          service: `${CREDENTIAL_STORE_SERVICE_PREFIX}${entry.credentialStoreNamespace}`,
          account: instanceId,
          name: store.binding.key,
          bytes: bytes.value,
          synced,
        }),
      ];
    },
  );

  const providerSecretSlotInfo = (current: ServerSettingsValue, instanceId: string) => {
    const slots = new Map<string, { readonly externalReference: boolean }>();
    mapSettingsSecretValues(current, (value, secretName) => {
      if (providerSecretSlotInstanceId(secretName, [instanceId]) === instanceId) {
        slots.set(secretName, { externalReference: isSecretReference(value) });
      }
      return value;
    });
    const instance = current.providerInstances[instanceId as ProviderInstanceId];
    if (instance !== undefined) {
      const names = syncedEnvironmentNames(instance);
      for (const variable of instance.environment ?? []) {
        if (!names.includes(variable.name)) continue;
        slots.set(providerEnvironmentSecretSlot(instanceId, variable.name), {
          externalReference: typeof variable.value !== "string",
        });
      }
    }
    return slots;
  };

  const providerSecretSlotNames = (
    current: ServerSettingsValue,
    instanceId: string,
  ): ReadonlySet<string> => new Set(providerSecretSlotInfo(current, instanceId).keys());

  const publishSettingsSecrets = Effect.fn("ProviderCredentialSync.publishSettingsSecrets")(
    function* () {
      yield* settings.refreshSettingsSecrets.pipe(
        Effect.tapError((error) =>
          Effect.logWarning("provider sync settings refresh failed", {
            operation: error.operation,
          }),
        ),
        Effect.mapError(() => syncError("Could not refresh provider sign-ins.")),
      );
    },
  );

  // API keys held as settings secrets (OpenDesign Go key, Antigravity Gemini key):
  // non-empty values only, each stamped with when it really changed here.
  const settingsSecretEntriesForInstance = Effect.fn(
    "ProviderCredentialSync.settingsSecretEntries",
  )(function* (
    instanceId: ProviderInstanceId,
    synced: ReadonlyArray<SyncedCredentialRecord> | undefined,
  ) {
    const current = yield* settings.getSettings.pipe(Effect.option);
    if (Option.isNone(current)) return [];
    const entries: Array<ProviderSyncDriverCredentials["keychain"][number]> = [];
    for (const [slotName, slot] of providerSecretSlotInfo(current.value, instanceId)) {
      if (slot.externalReference) continue;
      const got = yield* secretStoreService.get(slotName).pipe(Effect.option);
      const bytes = Option.isSome(got) ? got.value : Option.none<Uint8Array>();
      if (Option.isNone(bytes) || !hasValue(bytes.value)) continue;
      entries.push(
        secretEntry({
          service: `${SETTINGS_SECRET_SERVICE_PREFIX}${slotName}`,
          account: instanceId,
          name: slotName,
          bytes: bytes.value,
          synced,
        }),
      );
    }
    return entries;
  });

  const syncInstanceOf = Effect.fn("ProviderCredentialSync.syncInstanceOf")(function* (
    instanceId: ProviderInstanceId,
    instance: ProviderInstanceConfig,
  ) {
    const current = yield* settings.getSettings.pipe(Effect.option);
    const agentId = acpAgentId(instance);
    const secretConfig = Option.isSome(current)
      ? secretConfigSkeleton(current.value, instanceId)
      : undefined;
    const secretEnvironment = syncedEnvironmentNames(instance);
    return {
      instanceId,
      driver: instance.driver,
      ...(instance.displayName === undefined ? {} : { displayName: instance.displayName }),
      ...(instance.accentColor === undefined ? {} : { accentColor: instance.accentColor }),
      enabled: resolveProviderInstanceEnabled(instance),
      ...(instance.syncToLinkedMachines === undefined
        ? {}
        : { syncToLinkedMachines: instance.syncToLinkedMachines }),
      ...(instance.usageAccess === undefined ? {} : { usageAccess: instance.usageAccess }),
      ...(agentId === undefined ? {} : { agentId }),
      ...(secretConfig === undefined ? {} : { secretConfig }),
      ...(secretEnvironment.length === 0 ? {} : { secretEnvironment }),
    } satisfies ProviderSyncInstance;
  });

  const snapshotForInstance = Effect.fn("ProviderCredentialSync.snapshot")(function* (
    instanceId: ProviderInstanceId,
    instance: ProviderInstanceConfig,
    provenance: ProviderSyncProvenance,
    options: {
      readonly entry: ProviderSyncEntry;
      readonly includeAmbient: boolean;
      readonly includeScoped: boolean;
      readonly singleIdentity: boolean;
    },
  ) {
    const provenanceKey = provenanceKeyForInstance(instanceId);
    const previous =
      provenance.incoming[provenanceKey] ??
      (options.singleIdentity ? provenance.incoming[instance.driver] : undefined);
    const synced = previous?.synced;
    const base = options.includeAmbient
      ? readProviderCredentials(options.entry, syncPaths(), fs, keychain, synced)
      : { files: [], keychain: [] };
    const secretStore = options.includeScoped
      ? yield* readSecretStoreCredentials(options.entry, instanceId, synced).pipe(
          Effect.orElseSucceed(() => []),
        )
      : [];
    const settingsSecrets = options.includeScoped
      ? yield* settingsSecretEntriesForInstance(instanceId, synced).pipe(
          Effect.orElseSucceed(() => []),
        )
      : [];
    return {
      driver: instance.driver,
      instance: yield* syncInstanceOf(instanceId, instance),
      files: base.files,
      keychain: [...base.keychain, ...secretStore, ...settingsSecrets],
    };
  });

  const postToPeer = Effect.fn("ProviderCredentialSync.postToPeer")(function* (
    url: string,
    token: string,
    path: string,
    body: unknown,
  ) {
    const http = yield* HttpClient.HttpClient;
    const encoded = yield* encodeJson(body);
    return yield* http
      .execute(
        HttpClientRequest.post(`${url.replace(/\/$/, "")}${path}`).pipe(
          HttpClientRequest.setHeaders({
            accept: "application/json",
            authorization: `Bearer ${token}`,
          }),
          HttpClientRequest.setBody(HttpBody.text(encoded, "application/json")),
        ),
      )
      .pipe(
        Effect.flatMap((response) =>
          response.text.pipe(Effect.map((text) => ({ status: response.status, text }))),
        ),
        Effect.timeout(PEER_REQUEST_TIMEOUT),
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      );
  });

  // Only a link that finds no address answering as the peer says it is down; an expired, replaced,
  // disabled or slow link says nothing either way.
  const reachability = (environmentId: EnvironmentId) =>
    Option.isNone(peerLinksOption)
      ? Effect.succeed("unknown" as const)
      : peerLinksOption.value.resolve(environmentId).pipe(
          Effect.timeout(PEER_REQUEST_TIMEOUT),
          Effect.match({
            onSuccess: () => "up" as const,
            onFailure: (error) =>
              error._tag === "PeerLinkError" && error.reason === "unreachable"
                ? ("down" as const)
                : ("unknown" as const),
          }),
        );

  const sendBatch = Effect.fn("ProviderCredentialSync.sendBatch")(function* (input: {
    readonly environmentId: EnvironmentId;
    readonly expectedLinkedAt?: PeerLink["linkedAt"];
    readonly payload: ProviderSyncPayload;
    readonly eligibilityOnly?: boolean;
  }) {
    if (Option.isNone(peerLinksOption)) return null;
    const resolved = yield* peerLinksOption.value
      .resolve(input.environmentId)
      .pipe(Effect.timeout(PEER_REQUEST_TIMEOUT), Effect.option);
    if (Option.isNone(resolved)) return null;
    const prepared = yield* postToPeer(
      resolved.value.url,
      resolved.value.token,
      PROVIDER_SYNC_PEER_PREPARE_PATH,
      {},
    ).pipe(Effect.option);
    if (Option.isNone(prepared) || prepared.value.status !== 200) return null;
    const receiver = yield* decodePrepare(prepared.value.text).pipe(Effect.option);
    if (Option.isNone(receiver)) return null;
    const needsExactInstanceIdentity =
      input.payload.action === "remove" ||
      payloadHasDuplicateDrivers(input.payload.providers) ||
      input.payload.providers.some(
        (provider) =>
          provider.driver === "acpRegistry" ||
          provider.files.length > 0 ||
          provider.keychain.length > 0,
      );
    if (needsExactInstanceIdentity && receiver.value.exactInstanceIdentity !== true) return null;
    const above = input.payload.action === "sync" ? (receiver.value.failoverAbove ?? []) : [];
    const agreesWithWorker = (current: ServerSettingsValue) =>
      current.providerSignInBackups === true &&
      current.providerSignInsToWorkers === true &&
      current.homeEnvironmentIds[above.length] === input.payload.sourceEnvironmentId &&
      above.every((id, index) => current.homeEnvironmentIds[index] === id);
    // A worker that was offline can still name this machine as a backup after the owner
    // changed the order or turned backups off. Check both before and after reaching the homes.
    let standby: ProviderSyncReason | undefined;
    let failover: ProviderSyncPayload["failover"];
    if (above.length && (input.eligibilityOnly || input.payload.providers.some(hasCredentials))) {
      if (!Option.exists(yield* settings.getSettings.pipe(Effect.option), agreesWithWorker)) {
        standby = "backup-changed";
      } else if (receiver.value.acceptsSignIns === false) {
        standby = "primary-active";
      } else {
        const reach = yield* Effect.forEach(above, reachability, { concurrency: "unbounded" });
        if (reach.every((state) => state === "down")) {
          failover = { unreachable: above, checkedAtMs: yield* Clock.currentTimeMillis };
        } else {
          standby = reach.includes("up") ? "primary-active" : "primary-unknown";
        }
      }
    }
    const accountKeys = yield* liveAccountKeys;
    // Last recheck before the encrypted push: a worker (even with a stale opted-in
    // link) sends nothing, not even install tells. Explicit removals are not syncs
    // and keep flowing so a previous sender can always take its credentials back.
    if (input.payload.action === "sync") {
      const maySendAsSource = yield* canActAsHomeSource;
      if (!maySendAsSource) return null;
    }
    // Sent only under the home-wide choice, not the link's own switch.
    let homeWideOnly = false;
    // The owner may have turned off sharing, or the instance's credential identity may
    // have become ambiguous, while this peer was preparing the transfer.
    if (input.payload.action === "sync") {
      const current = yield* peerLinksOption.value
        .get(input.environmentId)
        .pipe(Effect.option, Effect.map(Option.flatten));
      homeWideOnly = Option.isSome(current) && !peerLinkProviderLoginSync(current.value);
      if (
        Option.isNone(current) ||
        current.value.access !== "full-access" ||
        current.value.relinkRequired ||
        (input.expectedLinkedAt &&
          !DateTime.Equivalence(current.value.linkedAt, input.expectedLinkedAt)) ||
        (input.payload.providers.some(hasCredentials) &&
          !(yield* signInLinkPolicy)(current.value)) ||
        DateTime.isLessThanOrEqualTo(current.value.expiresAt, yield* DateTime.now)
      )
        return null;
      const currentSettings = yield* settings.getSettings.pipe(Effect.option);
      if (Option.isNone(currentSettings)) return null;
      // The roster can arrive before the worker's source choice. A separate home must
      // never seed the account while the new worker still accepts any linked sender.
      const waitingForOrder =
        !above.length &&
        receiver.value.acceptsSignIns !== false &&
        receiver.value.pinnedSender !== true &&
        currentSettings.value.providerSignInBackups &&
        currentSettings.value.providerSignInsToWorkers &&
        currentSettings.value.homeEnvironmentIds.indexOf(input.payload.sourceEnvironmentId) > 0 &&
        !currentSettings.value.homeEnvironmentIds.includes(input.environmentId);
      if (waitingForOrder || (failover && !agreesWithWorker(currentSettings.value))) {
        standby = "backup-changed";
        failover = undefined;
      }
      for (const provider of input.payload.providers) {
        const incoming = provider.instance;
        if (incoming === undefined || incoming.driver !== provider.driver) return null;
        const configuredInstance = currentSettings.value.providerInstances[incoming.instanceId];
        const instance =
          configuredInstance ??
          implicitDefaultInstanceForId(currentSettings.value, incoming.instanceId);
        if (
          instance === undefined ||
          instance.driver !== incoming.driver ||
          !resolveProviderInstanceEnabled(instance) ||
          !resolveProviderInstanceSyncToLinkedMachines(instance) ||
          (incoming.driver !== "acpRegistry" && incoming.agentId !== undefined) ||
          (incoming.driver === "acpRegistry" && acpAgentId(instance) !== incoming.agentId)
        ) {
          return null;
        }
        const safety = instanceSyncSafety(currentSettings.value, incoming.instanceId, instance);
        if (safety.hardBlocked) return null;
        if (!hasCredentials(provider)) continue;
        const partitioned = partitionSyncKeychainEntries(provider.keychain);
        const hasAmbientMaterial = provider.files.length > 0 || partitioned.keychain.length > 0;
        if (
          (hasAmbientMaterial && !safety.ambientCredentials) ||
          (!hasAmbientMaterial && !safety.scopedCredentials)
        ) {
          return null;
        }
      }
    }
    // A former home may still have an outgoing grant. Honor the receiver's
    // preference before transfer, including on retries, while allowing install
    // notices and provenance-checked removals. The receiver rechecks on apply.
    const withheld = new Set(
      input.payload.action === "sync" && receiver.value.acceptsSignIns === false
        ? input.payload.providers.filter((p) => input.eligibilityOnly || hasCredentials(p))
        : [],
    );
    // The home-wide choice reaches only machines whose own home list names this one; a legacy
    // or other-fleet machine (or an older one that cannot say) needs the link's own switch.
    const outsideFleet = new Set(
      input.payload.action === "sync" && homeWideOnly && receiver.value.listsSender !== true
        ? input.payload.providers.filter(
            (p) => !withheld.has(p) && (input.eligibilityOnly || hasCredentials(p)),
          )
        : [],
    );
    for (const provider of outsideFleet) withheld.add(provider);
    if (standby !== undefined) {
      for (const provider of input.payload.providers) {
        if (input.eligibilityOnly || hasCredentials(provider)) withheld.add(provider);
      }
    }
    const providers = input.payload.providers
      .filter((p) => !withheld.has(p))
      .map((provider) => {
        const accountKey =
          provider.instance === undefined
            ? undefined
            : accountKeys.get(String(provider.instance.instanceId));
        return accountKey === undefined || !hasCredentials(provider)
          ? provider
          : { ...provider, accountKey };
      });
    // Complete even an empty exchange to release the peer's bounded preparation slot.
    const envelope = encryptProviderSyncPayload(
      { ...input.payload, providers, ...(failover === undefined ? {} : { failover }) },
      receiver.value.publicKey,
      receiver.value.handoffId,
    );
    const applied = yield* postToPeer(
      resolved.value.url,
      resolved.value.token,
      PROVIDER_SYNC_PEER_APPLY_PATH,
      envelope,
    ).pipe(Effect.option);
    if (Option.isNone(applied) || applied.value.status !== 200) return null;
    const decoded = yield* decodeApply(applied.value.text).pipe(Effect.option);
    if (Option.isNone(decoded)) return null;
    // A result that omits a provider, answers for the wrong instance, or cannot be
    // attributed to one instance among duplicate drivers is not completion. A result
    // without an instance id (an older receiver) counts only when one provider for
    // its driver is still unmatched, so it is never guessed among siblings.
    const unmatched = [...providers];
    const delivered: Array<string> = [];
    const installPending: Array<string> = [];
    const declined = [...withheld].map(providerRetryKey);
    const undelivered = [...declined];
    const kept = new Map<string, ProviderSyncDriverCredentials>();
    const outsideFleetKeys = new Set([...outsideFleet].map(providerRetryKey));
    const decline = receiver.value.declineReason;
    const refused = decline === "not-a-home" || decline === "other-home" ? decline : "sign-ins-off";
    const reasons = new Map<string, ProviderSyncReason>(
      declined.map(
        (key) => [key, outsideFleetKeys.has(key) ? "outside-fleet" : (standby ?? refused)] as const,
      ),
    );
    for (const result of decoded.value.results) {
      const matches = unmatched.filter(
        (provider) =>
          provider.driver === result.driver &&
          (result.instanceId === undefined || result.instanceId === provider.instance?.instanceId),
      );
      const provider = matches[0];
      if (matches.length !== 1 || provider === undefined) return null;
      unmatched.splice(unmatched.indexOf(provider), 1);
      const reason = isProviderSyncReason(result.reason)
        ? result.reason
        : !result.installed && result.installAttempted
          ? "installing"
          : undefined;
      if (reason !== undefined) reasons.set(providerRetryKey(provider), reason);
      if (input.payload.action === "remove") {
        if (result.status !== "removed") return null;
        continue;
      }
      if (result.status === "removed") return null;
      if (result.status === "opted-out") {
        const key = providerRetryKey(provider);
        declined.push(key);
        if (
          hasCredentials(provider) &&
          (result.keptNewerLocal || result.skippedNewerLocalFiles.length > 0)
        )
          kept.set(key, provider);
      }
      if (!result.installed && result.installAttempted)
        installPending.push(providerRetryKey(provider));
      // A credential-bearing provider is delivered only on "synced"; an install
      // tell converges on the manual-install answers and retries on refusal.
      if (hasCredentials(provider)) {
        if (result.status === "synced") {
          delivered.push(providerRetryKey(provider));
        } else if (!kept.has(providerRetryKey(provider))) {
          undelivered.push(providerRetryKey(provider));
        }
      } else if (result.status === "opted-out" || result.status === "error") {
        undelivered.push(providerRetryKey(provider));
      }
    }
    if (unmatched.length > 0) return null;
    if (!refusals.record(input.environmentId, declined, delivered, kept)) {
      yield* Effect.logWarning(
        "Could not save sign-in refusals. Automatic sign-in delivery is paused.",
      );
    }
    return {
      providersSynced: delivered.length,
      installPending,
      undelivered,
      declined,
      reasons,
      reclaim: receiver.value.reclaim === true,
    };
  });

  const pushToPeer = Effect.fn("ProviderCredentialSync.pushToPeer")(function* (input: {
    readonly environmentId: EnvironmentId;
    readonly expectedLinkedAt?: PeerLink["linkedAt"];
    readonly payload: ProviderSyncPayload;
    readonly explicitRequest?: boolean;
  }) {
    const pending = deliveriesPending.get(String(input.environmentId));
    if (input.payload.action !== "sync") return yield* sendBatch(input);
    const retries = input.payload.providers.filter(
      (provider) =>
        hasCredentials(provider) &&
        (pending?.has(providerRetryKey(provider)) ||
          refusals.has(input.environmentId, providerRetryKey(provider))),
    );
    if (!retries.length) return yield* sendBatch(input);

    // Only the peer can tell us it now accepts a previously refused account.
    // Use the same encrypted, exact-instance check as an install retry, without any credentials.
    const check = yield* sendBatch({
      ...input,
      eligibilityOnly: true,
      payload: {
        ...input.payload,
        providers: retries.map((provider) => ({ ...provider, files: [], keychain: [] })),
      },
    });
    if (!check) return null;
    // An empty eligibility reply proves the switch is on, never that a newer
    // local sign-in was removed. An exact manual request still checks both ends.
    const providers = input.payload.providers.filter((provider) => {
      const key = providerRetryKey(provider);
      if (check.undelivered.includes(key)) return false;
      if (
        !input.explicitRequest &&
        hasCredentials(provider) &&
        refusals.blocksAutomaticOffer(input.environmentId, key, provider)
      ) {
        check.declined.push(key);
        if (!check.reasons.has(key)) check.reasons.set(key, "declined-earlier");
        return false;
      }
      return true;
    });
    if (!providers.length) return check;
    const sent = yield* sendBatch({ ...input, payload: { ...input.payload, providers } });
    if (!sent) return null;
    return {
      ...sent,
      undelivered: [...check.undelivered, ...sent.undelivered],
      declined: [...check.declined, ...sent.declined],
      reasons: new Map([...check.reasons, ...sent.reasons]),
    };
  });

  const instancesWithImplicitDefaults = (
    current: ServerSettingsValue,
  ): ReadonlyArray<readonly [ProviderInstanceId, ProviderInstanceConfig]> => {
    const entries = configuredInstanceEntries(current);
    for (const driverName of Object.keys(PROVIDER_DISPLAY_NAMES)) {
      if (!isProviderDriverKind(driverName)) continue;
      const driver = ProviderDriverKind.make(driverName);
      const instanceId = defaultInstanceIdForDriver(driver);
      if (
        isUnconfiguredDefaultInstanceEnabled(instanceId) &&
        !entries.some(([id]) => id === instanceId)
      ) {
        const implicit = implicitDefaultInstanceForId(current, instanceId);
        if (implicit !== undefined) entries.push([instanceId, implicit]);
      }
    }
    return entries;
  };

  const enabledInstances = Effect.fn("ProviderCredentialSync.enabledInstances")(function* () {
    const current = yield* settings.getSettings.pipe(Effect.option);
    if (Option.isNone(current)) {
      return [] as ReadonlyArray<readonly [ProviderInstanceId, ProviderInstanceConfig]>;
    }
    return instancesWithImplicitDefaults(current.value).filter(([, instance]) =>
      resolveProviderInstanceEnabled(instance),
    );
  });

  const instanceConfigFromSync = (
    incoming: ProviderSyncInstance,
    secretConfig = syncedSecretConfig(incoming.secretConfig),
  ): ProviderInstanceConfig => {
    const agentId = incoming.agentId;
    const config = {
      ...secretConfig,
      ...(agentId === undefined ? {} : { agentId }),
    };
    return {
      driver: incoming.driver,
      ...(incoming.displayName === undefined ? {} : { displayName: incoming.displayName }),
      ...(incoming.accentColor === undefined ? {} : { accentColor: incoming.accentColor }),
      ...(incoming.enabled === undefined ? {} : { enabled: incoming.enabled }),
      ...(incoming.syncToLinkedMachines === undefined
        ? {}
        : { syncToLinkedMachines: incoming.syncToLinkedMachines }),
      ...(incoming.usageAccess === undefined ? {} : { usageAccess: incoming.usageAccess }),
      ...(Object.keys(config).length === 0 ? {} : { config }),
    };
  };

  const resolveIncomingTarget = Effect.fn("ProviderCredentialSync.resolveIncomingTarget")(
    function* (
      credentials: ProviderSyncDriverCredentials,
      options: { readonly allowCreate: boolean },
    ) {
      const incoming = credentials.instance;
      if (incoming === undefined || incoming.driver !== credentials.driver) return undefined;
      const current = yield* settings.getSettings.pipe(Effect.option);
      if (Option.isNone(current)) return undefined;
      if (incoming.driver !== "acpRegistry" && incoming.agentId !== undefined) return undefined;

      const existing = current.value.providerInstances[incoming.instanceId];
      if (existing !== undefined) {
        if (existing.driver !== incoming.driver) return undefined;
        if (
          incoming.driver === "acpRegistry" &&
          (incoming.agentId === undefined || acpAgentId(existing) !== incoming.agentId)
        ) {
          return undefined;
        }
        return {
          current: current.value,
          instanceId: incoming.instanceId,
          instance: existing,
        } as const;
      }

      if (current.value.removedProviderInstanceIds.includes(incoming.instanceId)) return undefined;
      const defaultId = defaultInstanceIdForDriver(incoming.driver);
      if (
        incoming.instanceId === defaultId &&
        !DRIVERS_WITHOUT_DEFAULT_INSTANCE.has(incoming.driver) &&
        !options.allowCreate
      ) {
        return {
          current: current.value,
          instanceId: incoming.instanceId,
          instance: { driver: incoming.driver },
        } as const;
      }
      if (!options.allowCreate) return undefined;

      const candidate = instanceConfigFromSync(incoming);
      if (incoming.driver === "acpRegistry") {
        if (incoming.agentId === undefined) return undefined;
        const decoded = yield* decodeAcpSettings(configRecord(candidate)).pipe(Effect.option);
        if (
          Option.isNone(decoded) ||
          decoded.value.agentId !== incoming.agentId ||
          decoded.value.source !== "registry" ||
          decoded.value.commandPath.length > 0 ||
          decoded.value.commandArgs.length > 0
        ) {
          return undefined;
        }
      }
      const prospective = {
        ...current.value,
        providerInstances: {
          ...current.value.providerInstances,
          [incoming.instanceId]: candidate,
        },
      };
      const safety = instanceSyncSafety(prospective, incoming.instanceId, candidate);
      const hasAmbientMaterial =
        credentials.files.length > 0 ||
        partitionSyncKeychainEntries(credentials.keychain).keychain.length > 0;
      if (safety.hardBlocked || (hasAmbientMaterial && !safety.ambientCredentials)) {
        return undefined;
      }
      return {
        current: prospective,
        instanceId: incoming.instanceId,
        instance: candidate,
      } as const;
    },
  );

  const fullAccessLinks = Effect.fn("ProviderCredentialSync.fullAccessLinks")(function* () {
    if (Option.isNone(peerLinksOption)) return [];
    const links = yield* peerLinksOption.value.list.pipe(Effect.option);
    if (Option.isNone(links)) return [];
    return links.value.filter(
      (link) => link.access === "full-access" && !link.relinkRequired && link.status !== "expired",
    );
  });

  const buildProvidersForLink = Effect.fnUntraced(function* (input: {
    readonly instances: ReadonlyArray<readonly [ProviderInstanceId, ProviderInstanceConfig]>;
    readonly machineLoginSync: boolean;
    readonly snapshotFor: (
      instanceId: ProviderInstanceId,
      instance: ProviderInstanceConfig,
      options: {
        readonly entry: ProviderSyncEntry;
        readonly includeAmbient: boolean;
        readonly includeScoped: boolean;
        readonly singleIdentity: boolean;
      },
    ) => Effect.Effect<
      ProviderSyncDriverCredentials,
      never,
      Digest.Digest | ServerSecretStore.ServerSecretStore
    >;
    readonly drivers?: ReadonlySet<string>;
    readonly instanceId?: ProviderInstanceId;
  }) {
    const current = yield* settings.getSettings.pipe(Effect.option);
    if (Option.isNone(current)) return [] as Array<ProviderSyncDriverCredentials>;
    const providers: Array<ProviderSyncDriverCredentials> = [];
    for (const [instanceId, instance] of input.instances) {
      if (input.instanceId !== undefined && instanceId !== input.instanceId) continue;
      if (input.drivers !== undefined && !input.drivers.has(instance.driver)) continue;
      const safety = instanceSyncSafety(current.value, instanceId, instance);
      if (safety.hardBlocked) continue;
      const syncEnabled = resolveProviderInstanceSyncToLinkedMachines(instance);
      if (!shouldEnsureInstalledOnPeer({ access: "full-access", syncEnabled })) continue;
      if (
        canSyncCredentialsToPeer({
          access: "full-access",
          syncEnabled,
          machineLoginSync: input.machineLoginSync,
          entry: safety.entry,
        })
      ) {
        const snapshot = yield* input.snapshotFor(instanceId, instance, {
          entry: safety.entry,
          includeAmbient: safety.ambientCredentials,
          includeScoped: safety.scopedCredentials,
          singleIdentity: safety.singleIdentity,
        });
        const implicitDefault =
          current.value.providerInstances[instanceId] === undefined &&
          instanceId === defaultInstanceIdForDriver(instance.driver);
        // A sibling means the CLI is in use, but its sign-in may belong to another account.
        // Probe the installation without sending ambiguous credentials.
        if (
          implicitDefault &&
          safety.singleIdentity &&
          snapshot.files.length === 0 &&
          snapshot.keychain.length === 0
        ) {
          continue;
        }
        providers.push(snapshot);
      } else {
        if (current.value.providerInstances[instanceId] === undefined) continue;
        providers.push({
          driver: instance.driver,
          instance: yield* syncInstanceOf(instanceId, instance),
          files: [],
          keychain: [],
        });
      }
    }
    return providers;
  });

  const makeSnapshotCache = (provenance: ProviderSyncProvenance) => {
    const snapshots = new Map<ProviderInstanceId, ProviderSyncDriverCredentials>();
    return Effect.fnUntraced(function* (
      instanceId: ProviderInstanceId,
      instance: ProviderInstanceConfig,
      options: {
        readonly entry: ProviderSyncEntry;
        readonly includeAmbient: boolean;
        readonly includeScoped: boolean;
        readonly singleIdentity: boolean;
      },
    ) {
      const cached = snapshots.get(instanceId);
      if (cached !== undefined) return cached;
      const snapshot = yield* snapshotForInstance(instanceId, instance, provenance, options);
      snapshots.set(instanceId, snapshot);
      return snapshot;
    });
  };

  // Sign-ins report every outcome; an install tell reports only a setup that went wrong.
  const deliveryItems = (
    outgoing: ReadonlyArray<ProviderSyncDriverCredentials>,
    pushed: {
      readonly installPending: ReadonlyArray<string>;
      readonly undelivered: ReadonlyArray<string>;
      readonly declined: ReadonlyArray<string>;
      readonly reasons: ReadonlyMap<string, ProviderSyncReason>;
    },
  ): Array<ProviderSyncDeliveryItem> =>
    outgoing.flatMap((provider) => {
      const instanceId = provider.instance?.instanceId;
      if (instanceId === undefined) return [];
      const key = providerRetryKey(provider);
      const reason = pushed.reasons.get(key);
      const outcome = pushed.declined.includes(key)
        ? ("declined" as const)
        : pushed.undelivered.includes(key) ||
            (!hasCredentials(provider) && pushed.installPending.includes(key))
          ? ("pending" as const)
          : ("synced" as const);
      if (
        !hasCredentials(provider) &&
        reason !== "install-failed" &&
        (outcome !== "pending" || reason === "sign-in-here")
      ) {
        return [];
      }
      return [
        {
          instanceId,
          driver: provider.driver,
          outcome,
          ...(reason === undefined ? {} : { reason }),
        },
      ];
    });

  // Only what changed since a link last took it is sent, so watching busy
  // credential folders never turns into a push per prompt.
  const syncLinksNow = Effect.fn("ProviderCredentialSync.syncLinksNow")(function* (input: {
    readonly links: ReadonlyArray<PeerLink>;
    readonly forceReceipt?: boolean;
    readonly periodic?: boolean;
  }) {
    // A worker stays silent: no peer contact, no secret reads, no install tells.
    const maySendAsSource = yield* canActAsHomeSource;
    if (!maySendAsSource)
      return {
        providersSynced: 0,
        providersDeclined: 0,
        providersPending: 0,
        items: [],
        completed: false,
      };
    const [instances, descriptor, provenance, now] = yield* Effect.all([
      enabledInstances(),
      environment.getDescriptor.pipe(Effect.option),
      readProvenance,
      DateTime.now,
    ]);
    const sendsSignIns = yield* signInLinkPolicy;
    const links = input.links.filter(
      (link) =>
        link.access === "full-access" &&
        !link.relinkRequired &&
        DateTime.isGreaterThan(link.expiresAt, now) &&
        (input.forceReceipt !== true || sendsSignIns(link)),
    );
    if (Option.isNone(descriptor) || links.length === 0) {
      return {
        providersSynced: 0,
        providersDeclined: 0,
        providersPending: 0,
        items: [],
        completed: false,
      };
    }
    if (instances.length === 0)
      return {
        providersSynced: 0,
        providersDeclined: 0,
        providersPending: 0,
        items: [],
        completed: true,
      };
    const snapshotFor = makeSnapshotCache(provenance);
    // A primary can miss the entire interval when a backup was enabled. Check for a handback
    // on the periodic pass even then, never on each credential directory notification.
    const heartbeat =
      input.periodic &&
      Option.exists(
        yield* settings.getSettings.pipe(Effect.option),
        (current) =>
          current.providerSignInBackups === true ||
          current.homeEnvironmentIds[0] === descriptor.value.environmentId,
      );
    const counts = yield* Effect.forEach(
      links,
      (link) =>
        Effect.gen(function* () {
          // A machine with logins turned off still gets install tells, never credentials.
          const providers = yield* buildProvidersForLink({
            instances,
            machineLoginSync: sendsSignIns(link),
            snapshotFor,
          });
          const envKey = String(link.environmentId);
          const pendingInstalls = installsPending.get(envKey);
          const pendingDeliveries = deliveriesPending.get(envKey);
          const batch = pushLedger.prepare(link, providers);
          const outgoing = providers.flatMap((provider) => {
            const key = providerRetryKey(provider);
            if (input.forceReceipt || batch.changed.has(provider) || pendingDeliveries?.has(key)) {
              return [provider];
            }
            // A pending CLI installation does not need another copy of the sign-in.
            return pendingInstalls?.has(key) ? [{ ...provider, files: [], keychain: [] }] : [];
          });
          if (outgoing.length === 0) {
            installsPending.delete(envKey);
            deliveriesPending.delete(envKey);
            if (providers.length === 0) pushLedger.forget(link.environmentId);
            else batch.record();
            if (heartbeat && sendsSignIns(link)) {
              const beat = yield* pushToPeer({
                environmentId: link.environmentId,
                expectedLinkedAt: link.linkedAt,
                payload: {
                  action: "sync",
                  exactInstanceIdentity: true,
                  sourceEnvironmentId: descriptor.value.environmentId,
                  sourceLabel: descriptor.value.label,
                  providers: [],
                },
              });
              // The worker holds a backup's copy: send every sign-in again on the next pass.
              if (beat?.reclaim === true) pushLedger.forget(link.environmentId);
            }
            return {
              providersSynced: 0,
              providersDeclined: 0,
              providersPending: 0,
              items: [],
              completed: true,
            };
          }
          const pushed = yield* pushToPeer({
            environmentId: link.environmentId,
            expectedLinkedAt: link.linkedAt,
            payload: {
              action: "sync",
              exactInstanceIdentity: true,
              sourceEnvironmentId: descriptor.value.environmentId,
              sourceLabel: descriptor.value.label,
              providers: outgoing,
            },
          });
          if (pushed === null)
            return {
              providersSynced: 0,
              providersDeclined: 0,
              providersPending: 0,
              items: [],
              completed: false,
            };
          batch.record();
          if (pushed.reclaim === true) pushLedger.forget(link.environmentId);
          const nextInstalls = reconcilePendingKeys({
            previous: pendingInstalls,
            current: providers,
            outgoing,
            latestPending: pushed.installPending,
          });
          const nextDeliveries = reconcilePendingKeys({
            previous: pendingDeliveries,
            current: providers,
            outgoing,
            latestPending: pushed.undelivered,
          });
          if (nextInstalls.size === 0) installsPending.delete(envKey);
          else installsPending.set(envKey, nextInstalls);
          if (nextDeliveries.size === 0) deliveriesPending.delete(envKey);
          else deliveriesPending.set(envKey, nextDeliveries);
          const offered = outgoing.filter(hasCredentials);
          const providersDeclined = offered.filter((p) =>
            pushed.declined.includes(providerRetryKey(p)),
          ).length;
          return {
            providersSynced: pushed.providersSynced,
            providersDeclined,
            providersPending: Math.max(
              0,
              offered.length - pushed.providersSynced - providersDeclined,
            ),
            items: deliveryItems(outgoing, pushed),
            completed: true,
          };
        }),
      { concurrency: 4 },
    );
    const providersSynced = counts.reduce((sum, count) => sum + count.providersSynced, 0);
    yield* Effect.logDebug("Provider credentials synced to linked machines.", {
      providers: providersSynced,
    });
    return {
      providersSynced,
      providersDeclined: counts.reduce((sum, count) => sum + count.providersDeclined, 0),
      providersPending: counts.reduce((sum, count) => sum + count.providersPending, 0),
      items: counts.flatMap((count) => count.items),
      completed: counts.every((count) => count.completed),
    };
  });

  const syncNow = Effect.fn("ProviderCredentialSync.syncNow")(function* (periodic = false) {
    // Keep the worker check before listing: list probes peers, and a worker must stay silent.
    const maySendAsSource = yield* canActAsHomeSource;
    if (!maySendAsSource) return { providersSynced: 0 };
    const links = yield* fullAccessLinks();
    const result = yield* syncLinksNow({ links, periodic });
    return { providersSynced: result.providersSynced };
  });

  const syncNowToLinkedMachineOnce = Effect.fnUntraced(function* (
    environmentId: EnvironmentId,
    expectedLinkedAt?: PeerLink["linkedAt"],
  ) {
    if (Option.isNone(peerLinksOption)) return Option.none<{ providersSynced: number }>();
    const targetLink = yield* peerLinksOption.value
      .get(environmentId)
      .pipe(Effect.option, Effect.map(Option.flatten));
    if (
      Option.isNone(targetLink) ||
      (expectedLinkedAt && !DateTime.Equivalence(targetLink.value.linkedAt, expectedLinkedAt))
    )
      return Option.none<{ providersSynced: number }>();
    const result = yield* syncLinksNow({
      links: [targetLink.value],
      forceReceipt: true,
    });
    return result.completed
      ? Option.some({
          providersSynced: result.providersSynced,
          ...(result.providersDeclined > 0 ? { providersDeclined: result.providersDeclined } : {}),
          ...(result.providersPending > 0 ? { providersPending: result.providersPending } : {}),
          ...(!result.providersSynced && !result.providersDeclined && !result.providersPending
            ? { noShareableAccounts: true }
            : {}),
          ...(result.items.length > 0 ? { providers: result.items } : {}),
        })
      : Option.none<{ providersSynced: number }>();
  });
  const syncNowEffect = syncLock.withPermits(1)(syncNow());

  const requestSyncFromLinkedMachines = Effect.fn(
    "ProviderCredentialSync.requestSyncFromLinkedMachines",
  )(function* (request: ProviderSyncInstancePullRequest) {
    if (Option.isNone(peerLinksOption)) return { machinesAsked: 0 };
    const current = yield* settings.getSettings.pipe(Effect.option);
    if (Option.isNone(current)) return { machinesAsked: 0 };
    const policy = signInSourcePolicy(current.value);
    if (policy.kind === "off" || policy.kind === "invalid") return { machinesAsked: 0 };
    const peerLinks = peerLinksOption.value;
    const links = (yield* fullAccessLinks()).filter((link) =>
      acceptsSignInsFrom(current.value, String(link.environmentId)),
    );
    const asked = yield* Effect.forEach(
      links,
      (link) =>
        Effect.gen(function* () {
          const resolved = yield* peerLinks
            .resolve(link.environmentId)
            .pipe(Effect.timeout(PEER_REQUEST_TIMEOUT), Effect.option);
          if (Option.isNone(resolved)) return false;
          const response = yield* postToPeer(
            resolved.value.url,
            resolved.value.token,
            PROVIDER_SYNC_PEER_REQUEST_INSTANCE_PATH,
            { instanceId: request.instanceId, driver: request.driver },
          ).pipe(Effect.option);
          if (Option.isNone(response) || response.value.status !== 200) return false;
          const decoded = yield* decodeRequest(response.value.text).pipe(Effect.option);
          // An exact pull is complete only on an explicit completion: a peer that
          // omits it (an older one, reached only if it somehow answers this route)
          // is never assumed to have sent this one instance.
          return (
            Option.isSome(decoded) && decoded.value.accepted && decoded.value.completed === true
          );
        }),
      { concurrency: 4 },
    );
    return { machinesAsked: asked.filter(Boolean).length };
  });

  const pushExactInstanceToPeer = Effect.fn("ProviderCredentialSync.pushExactInstanceToPeer")(
    function* (input: {
      readonly environmentId: EnvironmentId;
      readonly request: ProviderSyncInstancePullRequest;
      readonly expectedLinkedAt: PeerLink["linkedAt"];
    }) {
      const [instances, descriptor, provenance] = yield* Effect.all([
        enabledInstances(),
        environment.getDescriptor.pipe(Effect.option),
        readProvenance,
      ]);
      if (Option.isNone(descriptor) || instances.length === 0) return "denied" as const;
      // The driver must belong to the named instance here; a mismatched or unknown
      // identity is refused rather than widened to that driver's other instances.
      const exactInstance = instances.find(
        ([instanceId, instance]) =>
          instanceId === input.request.instanceId && instance.driver === input.request.driver,
      );
      if (
        exactInstance === undefined ||
        !resolveProviderInstanceSyncToLinkedMachines(exactInstance[1])
      ) {
        return "denied" as const;
      }
      const providers = yield* buildProvidersForLink({
        instances,
        machineLoginSync: true,
        snapshotFor: makeSnapshotCache(provenance),
        instanceId: input.request.instanceId,
      });
      if (providers.length === 0) return "denied" as const;
      const hasCredentialMaterial = providers.some(
        (provider) => provider.files.length > 0 || provider.keychain.length > 0,
      );
      // A manual transfer is a sign-in transfer, not an install-tell scan: an empty
      // signed-out snapshot must fail honestly instead of letting the receiver report "synced".
      if (!hasCredentialMaterial) return "no-credential" as const;
      const pushed = yield* pushToPeer({
        environmentId: input.environmentId,
        expectedLinkedAt: input.expectedLinkedAt,
        explicitRequest: true,
        payload: {
          action: "sync",
          exactInstanceIdentity: true,
          sourceEnvironmentId: descriptor.value.environmentId,
          sourceLabel: descriptor.value.label,
          providers,
        },
      });
      if (pushed === null) return "delivery-failed" as const;
      // A row request cannot clear pending installs or deliveries for other
      // providers on this machine; for the exact provider it did answer, its
      // completed result is authoritative either way.
      const retryKey = String(input.environmentId);
      const updateExactPending = (
        pendingByMachine: Map<string, ReadonlySet<string>>,
        latestPending: ReadonlyArray<string>,
      ) => {
        const pending = new Set<string>(pendingByMachine.get(retryKey));
        const latest = new Set(latestPending);
        for (const provider of providers) {
          const key = providerRetryKey(provider);
          if (latest.has(key)) pending.add(key);
          else pending.delete(key);
        }
        if (pending.size === 0) pendingByMachine.delete(retryKey);
        else pendingByMachine.set(retryKey, pending);
      };
      updateExactPending(installsPending, pushed.installPending);
      updateExactPending(deliveriesPending, pushed.undelivered);
      const [delivery] = deliveryItems(providers, pushed);
      if (delivery?.reason !== undefined) return delivery;
      return pushed.providersSynced > 0 ? ("completed" as const) : ("delivery-failed" as const);
    },
  );

  const pushInstanceToLinkedMachine = Effect.fn(
    "ProviderCredentialSync.pushInstanceToLinkedMachine",
  )(function* (request: ProviderSyncInstancePushRequest) {
    if (Option.isNone(peerLinksOption)) return { outcome: "unavailable" as const };
    const peerLinks = peerLinksOption.value;
    const targetLinkOption = yield* peerLinks
      .get(request.targetEnvironmentId)
      .pipe(Effect.option, Effect.map(Option.flatten));
    if (Option.isNone(targetLinkOption)) return { outcome: "denied" as const };
    const targetLink = targetLinkOption.value;
    const now = yield* DateTime.now;
    if (
      targetLink.environmentId !== request.targetEnvironmentId ||
      targetLink.relinkRequired ||
      targetLink.access !== "full-access" ||
      DateTime.isLessThanOrEqualTo(targetLink.expiresAt, now) ||
      !(yield* signInLinkPolicy)(targetLink)
    ) {
      return { outcome: "denied" as const };
    }
    // Only an enrolled home source sends in home mode; a worker refuses before
    // any credential is read, whatever its stale outgoing link allows.
    const maySendAsSource = yield* canActAsHomeSource;
    if (!maySendAsSource) return { outcome: "denied" as const };
    const pushed = yield* pushExactInstanceToPeer({
      environmentId: targetLink.environmentId,
      expectedLinkedAt: targetLink.linkedAt,
      request: { instanceId: request.instanceId, driver: request.driver },
    });
    if (pushed === "completed") return { outcome: "completed" as const };
    if (pushed === "denied") return { outcome: "denied" as const };
    if (pushed === "no-credential") return { outcome: "unavailable" as const, noSignIn: true };
    if (typeof pushed === "object") {
      return {
        outcome: pushed.outcome === "synced" ? ("completed" as const) : ("unavailable" as const),
        delivery: pushed,
      };
    }
    return { outcome: "unavailable" as const };
  });

  const handlePeerSyncRequest = Effect.fn("ProviderCredentialSync.handlePeerSyncRequest")(
    function* (sourceEnvironmentId: string, request: ProviderSyncInstancePullRequest) {
      const refused = { accepted: false, completed: false } as const;
      if (Option.isNone(peerLinksOption)) return refused;
      const links = yield* fullAccessLinks();
      const link = links.find(
        (candidate) => String(candidate.environmentId) === sourceEnvironmentId,
      );
      // This machine's owner decides per destination: logins off for the asking machine
      // means no push.
      if (link === undefined || !(yield* signInLinkPolicy)(link)) return refused;
      // Only an enrolled home source answers a pull; a worker refuses before
      // any credential is read, whatever its stale outgoing link allows.
      const maySendAsSource = yield* canActAsHomeSource;
      if (!maySendAsSource) return refused;
      const pushed = yield* pushExactInstanceToPeer({
        environmentId: link.environmentId,
        expectedLinkedAt: link.linkedAt,
        request,
      });
      return {
        accepted: pushed !== "denied" && pushed !== "no-credential",
        completed:
          pushed === "completed" || (typeof pushed === "object" && pushed.outcome === "synced"),
      };
    },
  );

  const allDriversPayload = Effect.fn("ProviderCredentialSync.allDriversPayload")(function* () {
    const current = yield* settings.getSettings.pipe(Effect.option);
    if (Option.isNone(current)) return [] as Array<ProviderSyncDriverCredentials>;
    return yield* Effect.forEach(
      instancesWithImplicitDefaults(current.value),
      ([instanceId, instance]) =>
        Effect.map(syncInstanceOf(instanceId, instance), (syncInstance) => ({
          driver: instance.driver,
          instance: syncInstance,
          files: [],
          keychain: [],
        })),
    );
  });

  const pushRemoval = Effect.fn("ProviderCredentialSync.pushRemoval")(function* (
    environmentId: EnvironmentId,
    providers: ReadonlyArray<ProviderSyncDriverCredentials>,
  ) {
    const descriptor = yield* environment.getDescriptor.pipe(Effect.option);
    if (Option.isNone(descriptor) || providers.length === 0) return false;
    pushLedger.forget(environmentId);
    installsPending.delete(String(environmentId));
    deliveriesPending.delete(String(environmentId));
    const pushed = yield* pushToPeer({
      environmentId,
      payload: {
        action: "remove",
        exactInstanceIdentity: true,
        sourceEnvironmentId: descriptor.value.environmentId,
        sourceLabel: descriptor.value.label,
        providers,
      },
    });
    return pushed !== null;
  });

  const removeFromLinkedMachines = Effect.fn("ProviderCredentialSync.removeFromLinkedMachines")(
    function* (instanceId: ProviderInstanceId) {
      const [current, links] = yield* Effect.all([
        settings.getSettings.pipe(Effect.option),
        fullAccessLinks(),
      ]);
      const existing = Option.isSome(current)
        ? (current.value.providerInstances[instanceId] ??
          implicitDefaultInstanceForId(current.value, instanceId))
        : undefined;
      if (existing === undefined) return { removedFromMachines: 0 };

      let instance = existing;
      if (instance.syncToLinkedMachines !== false) {
        const updated = yield* settings
          .updateProviderInstance(
            {
              operation: "upsert",
              instanceId,
              instance: { ...instance, syncToLinkedMachines: false },
            },
            {},
          )
          .pipe(Effect.option);
        if (Option.isNone(updated)) return { removedFromMachines: 0 };
        const stored = updated.value.providerInstances[instanceId];
        if (stored?.syncToLinkedMachines !== false) return { removedFromMachines: 0 };
        instance = stored;
      }

      const payloadInstance = yield* syncInstanceOf(instanceId, instance);
      const removed = yield* Effect.forEach(
        links,
        (link) =>
          pushRemoval(link.environmentId, [
            { driver: instance.driver, instance: payloadInstance, files: [], keychain: [] },
          ]),
        { concurrency: 4 },
      );
      return { removedFromMachines: removed.filter(Boolean).length };
    },
  );

  const removeFromPeer = Effect.fn("ProviderCredentialSync.removeFromPeer")(function* (
    environmentId: string,
  ) {
    const removed = yield* pushRemoval(
      environmentId as EnvironmentId,
      yield* allDriversPayload(),
    ).pipe(
      Effect.timeout(PEER_REQUEST_TIMEOUT),
      Effect.orElseSucceed(() => false),
    );
    return { removedFromMachines: removed ? 1 : 0 };
  });

  const runTessManagedInstall = Effect.fn("ProviderCredentialSync.runTessManagedInstall")(
    function* (driver: string) {
      if (driver === "codex") {
        if (Option.isNone(codexInstallation)) return false;
        const started = yield* codexInstallation.value.start.pipe(Effect.option);
        if (Option.isNone(started)) return false;
        return yield* waitForManagedInstall(codexInstallation.value.state);
      }
      if (Option.isNone(antigravityInstallation)) return false;
      const started = yield* antigravityInstallation.value.start.pipe(Effect.option);
      if (Option.isNone(started)) return false;
      return yield* waitForManagedInstall(antigravityInstallation.value.state);
    },
  );

  const runAcpRegistryInstall = Effect.fn("ProviderCredentialSync.runAcpRegistryInstall")(
    function* (instance: ProviderInstanceConfig) {
      if (Option.isNone(acpCatalog)) return false;
      if (configValuePresent(instance, "commandPath")) return false;
      if (configString(instance, "source") === "local") return false;
      const decoded = yield* decodeAcpSettings(configRecord(instance)).pipe(Effect.option);
      if (Option.isNone(decoded) || decoded.value.agentId.length === 0) return false;
      const action = yield* acpCatalog.value.updateAction(decoded.value).pipe(Effect.option);
      if (Option.isNone(action) || action.value === undefined) return false;
      const outcome = yield* action.value.run.pipe(
        Effect.timeout(`${INSTALL_TIMEOUT_MS} millis`),
        Effect.option,
      );
      return Option.isSome(outcome) && outcome.value.exitCode === 0;
    },
  );

  // A verified download needs all four process services; without one the
  // managed install reports unavailable rather than pretending it ran.
  const runManagedPeerCliInstall = (driver: ManagedPeerCliDriver): Effect.Effect<boolean> => {
    if (
      Option.isNone(capturedHttp) ||
      Option.isNone(capturedCliFs) ||
      Option.isNone(capturedCliPath) ||
      Option.isNone(capturedCliSpawner)
    ) {
      return Effect.succeed(false);
    }
    const managedCliContext = Context.add(
      Context.add(
        Context.add(
          Context.add(Context.empty(), HttpClient.HttpClient, capturedHttp.value),
          FileSystem.FileSystem,
          capturedCliFs.value,
        ),
        Path.Path,
        capturedCliPath.value,
      ),
      ChildProcessSpawner.ChildProcessSpawner,
      capturedCliSpawner.value,
    );
    return ensureManagedPeerCliInstalled({
      driver,
      baseDir: config.baseDir,
      platform,
      arch: hostArch,
    }).pipe(
      Effect.provideContext(managedCliContext),
      Effect.timeout(`${INSTALL_TIMEOUT_MS} millis`),
      Effect.orElseSucceed(() => false),
    );
  };

  const installHooks: ProviderInstallHooks = {
    runCommand: runInstallCommand,
    runTessManaged: runTessManagedInstall,
    runAcpRegistry: runAcpRegistryInstall,
    runManagedPeerCli: runManagedPeerCliInstall,
  };

  /**
   * Receiver-side refresh fan-out, always forked into the service scope so no
   * request waits on it. An absent registry is logged rather than silently
   * skipped.
   */
  const schedulePostSyncRefresh = (
    instanceIds: ReadonlySet<ProviderInstanceId | undefined>,
  ): Effect.Effect<void> =>
    (Option.isNone(providerRegistry)
      ? Effect.logWarning(
          "ProviderCredentialSync: provider registry unavailable; synced credential changes cannot refresh providers.",
        )
      : Effect.forEach(
          [...instanceIds],
          (instanceId) => providerRegistry.value.reloadSecretsAndRefresh(instanceId),
          { discard: true },
        )
    ).pipe(
      Effect.catchCause(() =>
        Effect.logWarning("Could not refresh the provider after a sign-in changed."),
      ),
      Effect.forkIn(scope),
      Effect.asVoid,
    );

  /**
   * Verified install check that never holds the sender's request open: one
   * shared attempt per actual CLI, believed only when the same detection
   * that gates it finds the binary.
   */
  const ensurePeerCliInstalled = Effect.fn("ProviderCredentialSync.ensureInstalled")(
    function* (input: {
      readonly entry: ProviderSyncEntry;
      readonly instance: ProviderInstanceConfig | undefined;
    }) {
      const paths = syncPaths();
      const configuredBinaryPath =
        input.instance === undefined ? undefined : configString(input.instance, "binaryPath");
      return yield* providerInstall.ensure({
        entry: input.entry,
        resolved: resolveProviderInstall({
          entry: input.entry,
          instance: input.instance,
          agentId: input.instance === undefined ? undefined : acpAgentId(input.instance),
          hooks: installHooks,
        }),
        detection: {
          ...paths,
          ...(paths.env.PATH === undefined ? {} : { pathEnv: paths.env.PATH }),
          ...(configuredBinaryPath === undefined ? {} : { binaryPath: configuredBinaryPath }),
        },
        // A verified install changes what the host offers; the registry rebuild
        // only touches instances still missing their CLI and runs inside the
        // install fiber, off this request's path.
        onVerifiedInstall: Option.isNone(providerRegistry)
          ? Effect.logWarning(
              "ProviderCredentialSync: provider registry unavailable; a verified install cannot refresh providers.",
            )
          : providerRegistry.value.rebuildMissingAndRefresh,
      });
    },
  );

  const syncedRecordMarker = (record: SyncedCredentialRecord): string => {
    const { location } = record;
    return location.kind === "file"
      ? location.path
      : location.kind === "keychain"
        ? `${location.service}:${location.account}`
        : location.name;
  };

  /** Removes what a sender wrote here, only while it still holds the sender's bytes. */
  const removeSyncedFrom = Effect.fn("ProviderCredentialSync.removeSyncedFrom")(function* (
    entry: ProviderSyncProvenanceEntry,
  ) {
    const removals: Array<{
      readonly record: SyncedCredentialRecord;
      readonly outcome: "removed" | "not-matching" | "failed";
      readonly marker: string;
    }> = removeSyncedCredentialsDetailed({ records: entry.synced, fs, keychain }).map(
      (removal) => ({ ...removal, marker: syncedRecordMarker(removal.record) }),
    );
    for (const record of entry.synced) {
      if (record.location.kind !== "secret") continue;
      const name = record.location.name;
      const current = yield* secretStoreService
        .get(name)
        .pipe(Effect.matchCause({ onFailure: () => undefined, onSuccess: (value) => value }));
      if (
        current === undefined ||
        Option.isNone(current) ||
        credentialDigest(current.value) !== record.digest
      ) {
        removals.push({
          record,
          outcome: current === undefined ? "failed" : "not-matching",
          marker: name,
        });
        continue;
      }
      const removedSecret = yield* secretStoreService
        .remove(name)
        .pipe(Effect.matchCause({ onFailure: () => false, onSuccess: () => true }));
      removals.push({
        record,
        outcome: removedSecret ? "removed" : "failed",
        marker: name,
      });
    }
    return removals;
  });

  /** The receiver's instance for synced API keys, created or completed so its provider reads them. */
  const ensureSyncedInstance = Effect.fn("ProviderCredentialSync.ensureSyncedInstance")(function* (
    incoming: ProviderSyncInstance,
    slotNames: ReadonlyArray<string>,
  ) {
    const current = yield* settings.getSettings.pipe(Effect.option);
    if (Option.isNone(current)) return false;
    const existing = current.value.providerInstances[incoming.instanceId];
    const incomingSecretConfig = syncedSecretConfig(incoming.secretConfig);
    // This machine's own allowlist decides which variables a sender may fill in.
    const allowedEnvironment = (
      providerSyncEntryFor(incoming.driver, incoming.agentId).secretEnvironment ?? []
    ).filter((name) => incoming.secretEnvironment?.includes(name) === true);
    const existingEnvironment = existing?.environment ?? [];
    const addedEnvironment = allowedEnvironment
      .filter((name) => !existingEnvironment.some((variable) => variable.name === name))
      .map((name) => ({ name, value: "", sensitive: true, valueRedacted: true }));
    const validationInstance = {
      ...instanceConfigFromSync(incoming, incomingSecretConfig),
      config: {
        ...(existing === undefined ? {} : configRecord(existing)),
        ...incomingSecretConfig,
      },
      ...(existingEnvironment.length + addedEnvironment.length === 0
        ? {}
        : { environment: [...existingEnvironment, ...addedEnvironment] }),
    };
    const validationSettings = {
      ...current.value,
      providerInstances: {
        ...current.value.providerInstances,
        [incoming.instanceId]: validationInstance,
      },
    };
    const legitimateSlots = providerSecretSlotNames(validationSettings, incoming.instanceId);
    if (slotNames.some((name) => !legitimateSlots.has(name))) return false;
    const secretConfig = Object.fromEntries(
      Object.entries(incomingSecretConfig).filter(([field]) => {
        const prefix = providerConfigSecretSlotPrefix(incoming.instanceId, incoming.driver, field);
        return slotNames.some((name) => name === prefix || name.startsWith(`${prefix}-`));
      }),
    );
    const environment = addedEnvironment.filter((variable) =>
      slotNames.includes(providerEnvironmentSecretSlot(incoming.instanceId, variable.name)),
    );
    if (existing === undefined) {
      const created = instanceConfigFromSync(incoming, secretConfig);
      const updated = yield* settings
        .updateProviderInstance(
          {
            operation: "upsert",
            instanceId: incoming.instanceId,
            instance: environment.length === 0 ? created : { ...created, environment },
            fromSync: true,
          },
          {},
        )
        .pipe(Effect.option);
      return (
        Option.isSome(updated) && updated.value.providerInstances[incoming.instanceId] !== undefined
      );
    }
    // An empty setting has a slot name too. It needs the redacted marker or a save clears the slot.
    const existingConfig = configRecord(existing);
    const missing = Object.entries(secretConfig).filter(
      ([field]) => existingConfig[field] === undefined || existingConfig[field] === "",
    );
    if (missing.length === 0 && environment.length === 0) return true;
    const updated = yield* settings
      .updateProviderInstance(
        {
          operation: "upsert",
          instanceId: incoming.instanceId,
          instance: {
            ...existing,
            config: { ...existingConfig, ...Object.fromEntries(missing) },
            ...(environment.length === 0
              ? {}
              : { environment: [...existingEnvironment, ...environment] }),
          },
        },
        {},
      )
      .pipe(Effect.option);
    return Option.isSome(updated);
  });

  const legacySecretMatchesInstance = Effect.fn(
    "ProviderCredentialSync.legacySecretMatchesInstance",
  )(function* (input: {
    readonly driver: string;
    readonly agentId?: string | undefined;
    readonly instanceId: ProviderInstanceId;
    readonly name: string;
  }) {
    if (isProviderSecretSlot(input.name)) {
      return providerSecretSlotInstanceId(input.name, [input.instanceId]) === input.instanceId;
    }
    const namespace = providerSyncEntryFor(input.driver, input.agentId).credentialStoreNamespace;
    if (namespace === undefined) return false;
    const store = yield* ProviderCredentialStore.make(namespace, input.instanceId).pipe(
      Effect.option,
    );
    return Option.isSome(store) && store.value.binding.key === input.name;
  });

  /** Writes one secret-store value when it is newer than what this machine holds. */
  const applySecret = Effect.fn("ProviderCredentialSync.applySecret")(function* (input: {
    readonly name: string;
    readonly valueBase64: string;
    readonly updatedAtMs: number;
    readonly synced: ReadonlyArray<SyncedCredentialRecord> | undefined;
    readonly yieldSynced?: boolean;
  }) {
    const bytes = Buffer.from(input.valueBase64, "base64");
    const current = yield* secretStoreService
      .get(input.name)
      .pipe(Effect.matchCause({ onFailure: () => undefined, onSuccess: (value) => value }));
    // An unreadable existing secret is not absence: never overwrite what cannot be compared.
    if (current === undefined) return { decision: "unusable" as const, record: undefined };
    const local = Option.isSome(current) && current.value.length > 0 ? current.value : null;
    const digest = credentialDigest(bytes);
    const decision = shouldApplyIncomingCredential({
      local:
        local === null
          ? null
          : {
              digest: credentialDigest(local),
              changedAtMs: localCredentialChangedAtMs({
                digest: credentialDigest(local),
                changedAtMs: secretChangedAtMs(input.name),
                record: findSyncedRecord(input.synced, { kind: "secret", name: input.name }),
                yieldSynced: input.yieldSynced,
              }),
            },
      incoming: { digest, updatedAtMs: input.updatedAtMs, usable: hasValue(bytes) },
    });
    if (decision !== "apply") {
      return {
        decision,
        record:
          decision === "same"
            ? ({
                location: { kind: "secret", name: input.name },
                digest,
                updatedAtMs: input.updatedAtMs,
              } satisfies SyncedCredentialRecord)
            : undefined,
      };
    }
    const written = yield* secretStoreService
      .set(input.name, bytes)
      .pipe(Effect.matchCause({ onFailure: () => false, onSuccess: () => true }));
    return {
      decision,
      record: written
        ? ({
            location: { kind: "secret", name: input.name },
            digest,
            updatedAtMs: input.updatedAtMs,
          } satisfies SyncedCredentialRecord)
        : undefined,
    };
  });

  const resolveRemovalTarget = Effect.fn("ProviderCredentialSync.resolveRemovalTarget")(function* (
    credentials: ProviderSyncDriverCredentials,
  ) {
    const exact = yield* resolveIncomingTarget(credentials, { allowCreate: false });
    if (exact !== undefined) return exact;
    if (credentials.instance !== undefined) return undefined;
    const current = yield* settings.getSettings.pipe(Effect.option);
    if (Option.isNone(current)) return undefined;
    const candidates = logicalInstancesForDriver(current.value, credentials.driver);
    if (candidates.length !== 1) return undefined;
    const [instanceId, instance] = candidates[0]!;
    const safety = instanceSyncSafety(current.value, instanceId, instance);
    if (safety.hardBlocked) return undefined;
    return {
      current: current.value,
      instanceId,
      instance,
    } as const;
  });

  const peerReceive = Effect.fn("ProviderCredentialSync.peerReceive")(function* (
    envelope: ProviderSyncEnvelope,
    sender: { readonly environmentId: string; readonly sessionId: string },
  ) {
    const nowMs = yield* Clock.currentTimeMillis;
    for (const [handoffId, receiver] of receivers) {
      if (receiver.expiresAtMs <= nowMs) receivers.delete(handoffId);
    }
    const receiver = receivers.get(envelope.handoffId);
    if (receiver === undefined || receiver.expiresAtMs <= nowMs) {
      return yield* syncError("The provider sync receiver is unknown or expired.");
    }
    receivers.delete(envelope.handoffId);
    const payload = yield* Effect.try({
      try: () => decryptProviderSyncPayload(envelope, receiver.privateKey),
      catch: () => syncError("The provider sync payload could not be opened."),
    });
    if (payload.sourceEnvironmentId !== sender.environmentId) {
      return yield* syncError("The provider sync sender did not match its link.");
    }

    // A backup home counts as this machine's source only while it stands in for every home above it.
    const accepts = (current: ServerSettingsValue | undefined) =>
      acceptsSignInsFrom(current, sender.environmentId) ||
      failoverState(current, sender.environmentId, payload.failover, nowMs) === "standing-in";
    const refusal = (current: ServerSettingsValue | undefined): ProviderSyncReason => {
      const state = failoverState(current, sender.environmentId, payload.failover, nowMs);
      return state === "primary-active" || state === "primary-unknown"
        ? state
        : refusalReason(current, sender.environmentId);
    };

    const paths = syncPaths();
    const provenance = yield* readProvenance;
    let nextProvenance: ProviderSyncProvenance = provenance;
    const results = [];
    const noFiles: ReadonlyArray<string> = [];
    // Instances whose credentials this payload actually wrote or removed; an
    // undefined member means the change cannot be attributed to one instance.
    const refreshInstanceIds = new Set<ProviderInstanceId | undefined>();
    let settingsSecretMaterializationNeeded = false;
    const receiverSettings = yield* settings.getSettings.pipe(Effect.option);
    const homeRoster = Option.isSome(receiverSettings)
      ? receiverSettings.value.homeEnvironmentIds
      : undefined;
    const senderMaySync = rosterAllows(sender.environmentId, homeRoster);
    const signInSourceAllowed = Option.isSome(receiverSettings)
      ? accepts(receiverSettings.value)
      : false;
    // The sender id here is the authenticated link identity, already matched
    // against the payload above. Outside the enrolled sources a sync is refused
    // whole: nothing is applied and no install is triggered. Removals fall
    // through to the per-provider provenance checks below.
    if (payload.action !== "remove" && !senderMaySync) {
      for (const credentials of payload.providers) {
        results.push({
          driver: credentials.driver,
          ...(credentials.instance?.driver === credentials.driver
            ? { instanceId: credentials.instance.instanceId }
            : {}),
          status: "error" as const,
          installAttempted: false,
          installed: false,
          appliedFiles: noFiles,
          skippedNewerLocalFiles: noFiles,
          removedFiles: noFiles,
          reason: "not-a-home" satisfies ProviderSyncReason,
        });
      }
      return { results };
    }
    for (const credentials of payload.providers) {
      const resultInstanceId =
        credentials.instance?.driver === credentials.driver
          ? credentials.instance.instanceId
          : undefined;
      const offersCredentials = hasCredentials(credentials);
      if (payload.action === "remove") {
        // Removal never installs anything and only takes back records whose identity is exact.
        const incoming = credentials.instance;
        const validExactInstance =
          incoming !== undefined &&
          incoming.driver === credentials.driver &&
          (credentials.driver === "acpRegistry"
            ? incoming.agentId !== undefined
            : incoming.agentId === undefined);
        const target = yield* resolveRemovalTarget(credentials);
        const exactInstanceId =
          incoming !== undefined && validExactInstance ? incoming.instanceId : target?.instanceId;
        const exactKey =
          exactInstanceId === undefined ? undefined : provenanceKeyForInstance(exactInstanceId);
        const exactEntry = exactKey === undefined ? undefined : nextProvenance.incoming[exactKey];
        const exactFromSender =
          exactEntry !== undefined &&
          exactEntry.sourceEnvironmentId === payload.sourceEnvironmentId;
        const currentSettings = yield* settings.getSettings.pipe(Effect.option);
        let exactIdentityMismatch = false;
        if (incoming !== undefined && validExactInstance && target === undefined) {
          if (Option.isNone(currentSettings)) {
            exactIdentityMismatch = true;
          } else {
            const existing = currentSettings.value.providerInstances[incoming.instanceId];
            exactIdentityMismatch =
              existing !== undefined &&
              (existing.driver !== incoming.driver ||
                (incoming.driver === "acpRegistry" && acpAgentId(existing) !== incoming.agentId));
          }
        }
        const exactProvenanceUsable = exactFromSender && !exactIdentityMismatch;
        const malformedExactInstance = incoming !== undefined && !validExactInstance;
        const removalSecretInstance = (() => {
          if (incoming !== undefined && validExactInstance) {
            const agentId = incoming.agentId;
            return {
              instanceId: incoming.instanceId,
              ...(agentId === undefined ? {} : { agentId }),
            } as const;
          }
          if (incoming === undefined && target !== undefined) {
            const agentId = acpAgentId(target.instance);
            return {
              instanceId: target.instanceId,
              ...(agentId === undefined ? {} : { agentId }),
            } as const;
          }
          return undefined;
        })();
        const removalSecretAgentId = removalSecretInstance?.agentId;
        let removalError = malformedExactInstance || exactIdentityMismatch;
        let removedFiles: Array<string> = [];
        const entries: Array<{
          readonly key: string;
          readonly previous: ProviderSyncProvenanceEntry;
          readonly legacyBacked: boolean;
        }> = [];
        if (
          !malformedExactInstance &&
          exactKey !== undefined &&
          exactEntry !== undefined &&
          exactProvenanceUsable
        ) {
          entries.push({ key: exactKey, previous: exactEntry, legacyBacked: false });
        }

        const legacyEntry = nextProvenance.incoming[credentials.driver];
        const legacyFromSender =
          !malformedExactInstance &&
          !exactIdentityMismatch &&
          legacyEntry !== undefined &&
          legacyEntry.sourceEnvironmentId === payload.sourceEnvironmentId;
        // A sender outside the enrolled sources may only revoke what it
        // previously sent here; anything else is refused, not a silent no-op.
        // An enrolled home likewise cannot take back another home's copy.
        if (!senderMaySync && !exactFromSender && !legacyFromSender) removalError = true;
        if (
          (exactEntry !== undefined || legacyEntry !== undefined) &&
          !exactFromSender &&
          !legacyFromSender
        ) {
          removalError = true;
        }
        const safety =
          target === undefined
            ? undefined
            : instanceSyncSafety(target.current, target.instanceId, target.instance);
        if (legacyFromSender && legacyEntry !== undefined) {
          entries.push({ key: credentials.driver, previous: legacyEntry, legacyBacked: true });
        }

        const removedLocations = new Set<string>();
        for (const { key, previous, legacyBacked } of entries) {
          // Exact instance provenance is digest-bound identity evidence even if ambient
          // ownership later becomes ambiguous; driver-wide legacy provenance is not.
          const removable: Array<SyncedCredentialRecord> = [];
          for (const record of previous.synced) {
            if (!legacyBacked) {
              removable.push(record);
              continue;
            }
            if (record.location.kind !== "secret") {
              if (safety?.ambientCredentials === true) removable.push(record);
              continue;
            }
            // A legacy driver-wide key does not say which sibling a scoped secret belonged
            // to. Take it only when the slot or binding names the exact instance this removal
            // names, or the sole instance an old driver-wide removal unambiguously means.
            if (
              record.location.kind === "secret" &&
              (removalSecretInstance === undefined ||
                !(yield* legacySecretMatchesInstance({
                  driver: credentials.driver,
                  ...(removalSecretAgentId === undefined ? {} : { agentId: removalSecretAgentId }),
                  instanceId: removalSecretInstance.instanceId,
                  name: record.location.name,
                })))
            ) {
              continue;
            }
            removable.push(record);
          }
          removalError = removalError || removable.length !== previous.synced.length;
          const removalOutcomes = new Map<
            SyncedCredentialRecord,
            "removed" | "not-matching" | "failed"
          >();
          if (removable.length > 0) {
            for (const removal of yield* removeSyncedFrom({ ...previous, synced: removable })) {
              removalOutcomes.set(removal.record, removal.outcome);
              if (removal.outcome === "removed") removedLocations.add(removal.marker);
              if (
                removal.outcome !== "failed" &&
                removal.record.location.kind === "secret" &&
                isProviderSecretSlot(removal.record.location.name)
              ) {
                settingsSecretMaterializationNeeded = true;
              }
              if (removal.outcome === "failed") removalError = true;
            }
          }
          if (!removalError) {
            nextProvenance = dropProviderSyncProvenance(nextProvenance, key);
          } else {
            // Keep only records still owned but not removed. Bytes already gone or
            // changed are no longer the sender's and leave the ledger.
            const stillSynced = previous.synced.filter((record) => {
              const outcome = removalOutcomes.get(record);
              return outcome === undefined || outcome === "failed";
            });
            nextProvenance =
              stillSynced.length === 0
                ? dropProviderSyncProvenance(nextProvenance, key)
                : recordProviderSyncProvenance(nextProvenance, key, {
                    ...previous,
                    syncedAtMs: nowMs,
                    synced: stillSynced,
                  });
          }
        }
        removedFiles = [...removedLocations];
        if (removedFiles.length > 0) refreshInstanceIds.add(exactInstanceId);
        results.push({
          driver: credentials.driver,
          ...(resultInstanceId === undefined ? {} : { instanceId: resultInstanceId }),
          status: removalError ? ("error" as const) : ("removed" as const),
          installAttempted: false,
          installed: false,
          appliedFiles: noFiles,
          skippedNewerLocalFiles: noFiles,
          removedFiles,
        });
        continue;
      }

      // The receiving preference narrows sign-in sources without blocking
      // credential-free install tells; removals above keep their provenance flow.
      if (offersCredentials && !signInSourceAllowed) {
        results.push({
          driver: credentials.driver,
          ...(resultInstanceId === undefined ? {} : { instanceId: resultInstanceId }),
          status: refusalStatus(Option.getOrUndefined(receiverSettings)),
          installAttempted: false,
          installed: false,
          appliedFiles: noFiles,
          skippedNewerLocalFiles: noFiles,
          removedFiles: noFiles,
          reason: refusal(Option.getOrUndefined(receiverSettings)) satisfies ProviderSyncReason,
        });
        continue;
      }

      if (offersCredentials && payload.exactInstanceIdentity !== true) {
        results.push({
          driver: credentials.driver,
          ...(resultInstanceId === undefined ? {} : { instanceId: resultInstanceId }),
          status: "error" as const,
          installAttempted: false,
          installed: false,
          appliedFiles: noFiles,
          skippedNewerLocalFiles: noFiles,
          removedFiles: noFiles,
          reason: "needs-update" satisfies ProviderSyncReason,
        });
        continue;
      }

      const target = yield* resolveIncomingTarget(credentials, { allowCreate: true });
      if (target === undefined) {
        // Removing a provider here is a choice to report, not a failure to retry.
        const removedHere =
          credentials.instance !== undefined &&
          Option.isSome(receiverSettings) &&
          receiverSettings.value.removedProviderInstanceIds.includes(
            credentials.instance.instanceId,
          ) &&
          receiverSettings.value.providerInstances[credentials.instance.instanceId] === undefined;
        results.push({
          driver: credentials.driver,
          ...(resultInstanceId === undefined ? {} : { instanceId: resultInstanceId }),
          status: removedHere ? ("opted-out" as const) : ("error" as const),
          installAttempted: false,
          installed: false,
          appliedFiles: noFiles,
          skippedNewerLocalFiles: noFiles,
          removedFiles: noFiles,
          reason: removedHere ? "removed-here" : ("instance-mismatch" satisfies ProviderSyncReason),
        });
        continue;
      }
      const { instanceId, instance } = target;
      const safety = instanceSyncSafety(target.current, instanceId, instance);
      const entry = safety.entry;
      const syncEnabled = resolveProviderInstanceSyncToLinkedMachines(instance);
      const enabled = resolveProviderInstanceEnabled(instance);

      if (safety.hardBlocked) {
        results.push({
          driver: credentials.driver,
          ...(resultInstanceId === undefined ? {} : { instanceId: resultInstanceId }),
          status: "error" as const,
          installAttempted: false,
          installed: false,
          appliedFiles: noFiles,
          skippedNewerLocalFiles: noFiles,
          removedFiles: noFiles,
          reason: "custom-sign-in" satisfies ProviderSyncReason,
        });
        continue;
      }
      if (!syncEnabled || !enabled) {
        results.push({
          driver: credentials.driver,
          ...(resultInstanceId === undefined ? {} : { instanceId: resultInstanceId }),
          status: "opted-out" as const,
          installAttempted: false,
          installed: false,
          appliedFiles: noFiles,
          skippedNewerLocalFiles: noFiles,
          removedFiles: noFiles,
          reason: enabled ? "sync-off-here" : ("turned-off-here" satisfies ProviderSyncReason),
        });
        continue;
      }

      const partitioned = partitionSyncKeychainEntries(credentials.keychain);
      const incomingInstance = credentials.instance;
      if (incomingInstance === undefined) {
        results.push({
          driver: credentials.driver,
          ...(resultInstanceId === undefined ? {} : { instanceId: resultInstanceId }),
          status: "error" as const,
          installAttempted: false,
          installed: false,
          appliedFiles: noFiles,
          skippedNewerLocalFiles: noFiles,
          removedFiles: noFiles,
          reason: "instance-mismatch" satisfies ProviderSyncReason,
        });
        continue;
      }
      const slotItems = partitioned.settingsSecrets.filter(
        (item) =>
          isProviderSecretSlot(item.slotName) &&
          providerSecretSlotInstanceId(item.slotName, [instanceId]) === instanceId,
      );
      const mismatchedScoped =
        partitioned.credentialStore.some(
          (item) =>
            entry.credentialStoreNamespace === undefined ||
            item.namespace !== entry.credentialStoreNamespace ||
            item.account !== instanceId,
        ) ||
        partitioned.settingsSecrets.some(
          (item) =>
            !isProviderSecretSlot(item.slotName) ||
            providerSecretSlotInstanceId(item.slotName, [instanceId]) !== instanceId,
        );
      if (mismatchedScoped) {
        results.push({
          driver: credentials.driver,
          ...(resultInstanceId === undefined ? {} : { instanceId: resultInstanceId }),
          status: "error" as const,
          installAttempted: false,
          installed: false,
          appliedFiles: noFiles,
          skippedNewerLocalFiles: noFiles,
          removedFiles: noFiles,
          reason: "instance-mismatch" satisfies ProviderSyncReason,
        });
        continue;
      }
      if (offersCredentials && !accepts(target.current)) {
        results.push({
          driver: credentials.driver,
          ...(resultInstanceId === undefined ? {} : { instanceId: resultInstanceId }),
          status: refusalStatus(target.current),
          installAttempted: false,
          installed: false,
          appliedFiles: noFiles,
          skippedNewerLocalFiles: noFiles,
          removedFiles: noFiles,
          reason: refusal(target.current) satisfies ProviderSyncReason,
        });
        continue;
      }
      const instanceReady = yield* ensureSyncedInstance(
        incomingInstance,
        slotItems.map((item) => item.slotName),
      );
      if (!instanceReady) {
        results.push({
          driver: credentials.driver,
          ...(resultInstanceId === undefined ? {} : { instanceId: resultInstanceId }),
          status: "error" as const,
          installAttempted: false,
          installed: false,
          appliedFiles: noFiles,
          skippedNewerLocalFiles: noFiles,
          removedFiles: noFiles,
          reason: "setup-failed" satisfies ProviderSyncReason,
        });
        continue;
      }

      const latestSettings = yield* settings.getSettings.pipe(Effect.option);
      const latestInstance = Option.isSome(latestSettings)
        ? latestSettings.value.providerInstances[instanceId]
        : undefined;
      if (
        Option.isNone(latestSettings) ||
        latestInstance === undefined ||
        latestInstance.driver !== incomingInstance.driver ||
        (incomingInstance.driver !== "acpRegistry" && incomingInstance.agentId !== undefined) ||
        (incomingInstance.driver === "acpRegistry" &&
          acpAgentId(latestInstance) !== incomingInstance.agentId)
      ) {
        results.push({
          driver: credentials.driver,
          ...(resultInstanceId === undefined ? {} : { instanceId: resultInstanceId }),
          status: "error" as const,
          installAttempted: false,
          installed: false,
          appliedFiles: noFiles,
          skippedNewerLocalFiles: noFiles,
          removedFiles: noFiles,
          reason: "changed-during-setup" satisfies ProviderSyncReason,
        });
        continue;
      }
      if (offersCredentials && !accepts(latestSettings.value)) {
        results.push({
          driver: credentials.driver,
          ...(resultInstanceId === undefined ? {} : { instanceId: resultInstanceId }),
          status: refusalStatus(latestSettings.value),
          installAttempted: false,
          installed: false,
          appliedFiles: noFiles,
          skippedNewerLocalFiles: noFiles,
          removedFiles: noFiles,
          reason: refusal(latestSettings.value) satisfies ProviderSyncReason,
        });
        continue;
      }
      const referencedSlots = providerSecretSlotInfo(latestSettings.value, instanceId);
      // A vault reference is not the local slot this payload carries; writing beside it
      // would report a sign-in the provider cannot read.
      if (
        slotItems.some((item) => referencedSlots.get(item.slotName)?.externalReference !== false)
      ) {
        results.push({
          driver: credentials.driver,
          ...(resultInstanceId === undefined ? {} : { instanceId: resultInstanceId }),
          status: "error" as const,
          installAttempted: false,
          installed: false,
          appliedFiles: noFiles,
          skippedNewerLocalFiles: noFiles,
          removedFiles: noFiles,
          reason: "vault-reference" satisfies ProviderSyncReason,
        });
        continue;
      }
      const activeSafety = instanceSyncSafety(latestSettings.value, instanceId, latestInstance);
      const activeEntry = activeSafety.entry;
      if (activeSafety.hardBlocked) {
        results.push({
          driver: credentials.driver,
          ...(resultInstanceId === undefined ? {} : { instanceId: resultInstanceId }),
          status: "error" as const,
          installAttempted: false,
          installed: false,
          appliedFiles: noFiles,
          skippedNewerLocalFiles: noFiles,
          removedFiles: noFiles,
          reason: "custom-sign-in" satisfies ProviderSyncReason,
        });
        continue;
      }
      if (
        !resolveProviderInstanceSyncToLinkedMachines(latestInstance) ||
        !resolveProviderInstanceEnabled(latestInstance)
      ) {
        results.push({
          driver: credentials.driver,
          ...(resultInstanceId === undefined ? {} : { instanceId: resultInstanceId }),
          status: "opted-out" as const,
          installAttempted: false,
          installed: false,
          appliedFiles: noFiles,
          skippedNewerLocalFiles: noFiles,
          removedFiles: noFiles,
          reason: resolveProviderInstanceEnabled(latestInstance)
            ? "sync-off-here"
            : ("turned-off-here" satisfies ProviderSyncReason),
        });
        continue;
      }

      const install = yield* ensurePeerCliInstalled({
        entry: activeEntry,
        instance: latestInstance,
      });
      const { installed, installAttempted } = install;
      const installReason: ProviderSyncReason | undefined = installed
        ? undefined
        : installAttempted && !install.installFailed
          ? "installing"
          : installAttempted
            ? "install-failed"
            : undefined;

      if (activeEntry.support !== "synced") {
        const unexpectedCredentials =
          credentials.files.length > 0 || credentials.keychain.length > 0;
        results.push({
          driver: credentials.driver,
          ...(resultInstanceId === undefined ? {} : { instanceId: resultInstanceId }),
          status: unexpectedCredentials
            ? ("error" as const)
            : installed || installAttempted
              ? ("sign-in-here" as const)
              : ("install-failed" as const),
          installAttempted,
          installed,
          appliedFiles: noFiles,
          skippedNewerLocalFiles: noFiles,
          removedFiles: noFiles,
          reason: (unexpectedCredentials
            ? "instance-mismatch"
            : installed
              ? "sign-in-here"
              : (installReason ?? "install-failed")) satisfies ProviderSyncReason,
        });
        continue;
      }

      const droppedAmbient =
        !activeSafety.ambientCredentials &&
        (credentials.files.length > 0 || partitioned.keychain.length > 0);
      if (droppedAmbient) {
        results.push({
          driver: credentials.driver,
          ...(resultInstanceId === undefined ? {} : { instanceId: resultInstanceId }),
          status: "error" as const,
          installAttempted,
          installed,
          appliedFiles: noFiles,
          skippedNewerLocalFiles: noFiles,
          removedFiles: noFiles,
          reason: activeSafety.singleIdentity
            ? "custom-sign-in"
            : ("shared-sign-in" satisfies ProviderSyncReason),
        });
        continue;
      }
      if (offersCredentials) {
        // Installation can outlive the receiver's choice of homes or accounts.
        const current = yield* settings.getSettings.pipe(
          Effect.option,
          Effect.map(Option.getOrUndefined),
        );
        const instance = current?.providerInstances[instanceId];
        const declined =
          !accepts(current) ||
          (instance !== undefined &&
            (!resolveProviderInstanceSyncToLinkedMachines(instance) ||
              !resolveProviderInstanceEnabled(instance)));
        if (
          declined ||
          !current ||
          !instance ||
          !NodeUtil.isDeepStrictEqual(instance, latestInstance) ||
          (activeSafety.ambientCredentials &&
            !instanceSyncSafety(current, instanceId, instance).ambientCredentials)
        ) {
          results.push({
            driver: credentials.driver,
            ...(resultInstanceId === undefined ? {} : { instanceId: resultInstanceId }),
            status: declined ? refusalStatus(current) : ("error" as const),
            installAttempted,
            installed,
            appliedFiles: noFiles,
            skippedNewerLocalFiles: noFiles,
            removedFiles: noFiles,
            reason: declined
              ? refusal(current)
              : ("changed-during-setup" satisfies ProviderSyncReason),
          });
          continue;
        }
      }

      const provenanceKey = provenanceKeyForInstance(instanceId);
      const exactPrevious = nextProvenance.incoming[provenanceKey];
      const legacyPrevious = activeSafety.singleIdentity
        ? nextProvenance.incoming[credentials.driver]
        : undefined;
      const previous = exactPrevious ?? legacyPrevious;
      const fromThisSender = previous?.sourceEnvironmentId === payload.sourceEnvironmentId;
      const synced =
        exactPrevious !== undefined &&
        legacyPrevious !== undefined &&
        exactPrevious.sourceEnvironmentId === payload.sourceEnvironmentId &&
        legacyPrevious.sourceEnvironmentId === payload.sourceEnvironmentId
          ? mergeSyncedRecords(legacyPrevious.synced, exactPrevious.synced)
          : previous?.synced;
      // A backup's copy needs the account this machine already holds, never one it cannot name.
      if (offersCredentials && !acceptsSignInsFrom(latestSettings.value, sender.environmentId)) {
        const expected =
          (yield* liveAccountKeys).get(String(instanceId)) ?? exactPrevious?.accountKey;
        if (expected === undefined || credentials.accountKey !== expected) {
          results.push({
            driver: credentials.driver,
            ...(resultInstanceId === undefined ? {} : { instanceId: resultInstanceId }),
            status: "opted-out" as const,
            installAttempted,
            installed,
            appliedFiles: noFiles,
            skippedNewerLocalFiles: noFiles,
            removedFiles: noFiles,
            reason: "other-account" satisfies ProviderSyncReason,
          });
          continue;
        }
      }
      // A higher-ranked home takes back what a backup wrote, unless it changed here since.
      const senderRank = sourceRank(latestSettings.value, payload.sourceEnvironmentId);
      const yieldSynced =
        previous !== undefined &&
        senderRank !== undefined &&
        takesBackCopy(latestSettings.value, previous, payload.sourceEnvironmentId, senderRank);
      const outcome = applyProviderCredentials({
        entry: activeEntry,
        credentials: {
          ...credentials,
          files: activeSafety.ambientCredentials ? credentials.files : [],
          keychain: activeSafety.ambientCredentials ? partitioned.keychain : [],
        },
        paths,
        fs,
        keychain,
        synced,
        yieldSynced,
      });
      const written: Array<SyncedCredentialRecord> = [...outcome.written];
      const ownershipRecords: Array<SyncedCredentialRecord> = [
        ...outcome.written,
        ...outcome.unchangedRecords,
      ];
      // Every offered item must land exactly once: applied, verified identical,
      // kept because a local copy is newer, or refused. Only then may this
      // provider report "synced".
      let keptLocal = outcome.skippedNewerLocalFiles.length;
      const droppedEmptyKeychainEntries =
        credentials.keychain.length -
        (partitioned.settingsSecrets.length +
          partitioned.credentialStore.length +
          partitioned.keychain.length);
      let undelivered =
        droppedEmptyKeychainEntries +
        outcome.rejectedFiles.length +
        Math.max(
          0,
          credentials.files.length +
            partitioned.keychain.length -
            (outcome.appliedFiles.length +
              outcome.appliedKeychain.length +
              outcome.skippedNewerLocalFiles.length +
              outcome.rejectedFiles.length +
              outcome.unchanged.length),
        );
      const countApplied = (applied: {
        readonly decision: ReturnType<typeof shouldApplyIncomingCredential>;
        readonly record: SyncedCredentialRecord | undefined;
      }) => {
        if (applied.record !== undefined) {
          ownershipRecords.push(applied.record);
          if (applied.decision === "apply") written.push(applied.record);
        } else if (applied.decision === "local-newer") {
          keptLocal += 1;
        } else if (applied.decision !== "same") {
          undelivered += 1;
        }
      };
      if (activeSafety.scopedCredentials && activeEntry.credentialStoreNamespace !== undefined) {
        const store = yield* ProviderCredentialStore.make(
          activeEntry.credentialStoreNamespace,
          instanceId,
        ).pipe(Effect.option);
        for (const item of partitioned.credentialStore) {
          if (
            item.namespace !== activeEntry.credentialStoreNamespace ||
            item.account !== instanceId ||
            Option.isNone(store)
          ) {
            undelivered += 1;
            continue;
          }
          countApplied(
            yield* applySecret({
              name: store.value.binding.key,
              valueBase64: item.valueBase64,
              updatedAtMs: item.updatedAtMs,
              synced,
              yieldSynced,
            }),
          );
        }
      } else {
        undelivered += partitioned.credentialStore.length;
      }
      if (activeSafety.scopedCredentials) {
        for (const item of slotItems) {
          const applied = yield* applySecret({
            name: item.slotName,
            valueBase64: item.valueBase64,
            updatedAtMs: item.updatedAtMs,
            synced,
            yieldSynced,
          });
          if (applied.decision === "apply" || applied.decision === "same") {
            settingsSecretMaterializationNeeded = true;
          }
          countApplied(applied);
        }
      } else {
        undelivered += slotItems.length;
      }
      if (written.length > 0) refreshInstanceIds.add(instanceId);
      const accountKey =
        credentials.accountKey ?? (fromThisSender ? previous?.accountKey : undefined);
      const stoodInFor = failoverAbove(latestSettings.value, payload.sourceEnvironmentId);
      if (ownershipRecords.length > 0 || fromThisSender) {
        nextProvenance = recordProviderSyncProvenance(nextProvenance, provenanceKey, {
          sourceEnvironmentId: payload.sourceEnvironmentId,
          sourceLabel: payload.sourceLabel,
          syncedAtMs: written.length > 0 || previous === undefined ? nowMs : previous.syncedAtMs,
          senderSessionId: sender.sessionId,
          synced: mergeSyncedRecords(fromThisSender ? (synced ?? []) : [], ownershipRecords),
          ...(accountKey === undefined ? {} : { accountKey }),
          ...(stoodInFor === undefined ? {} : { stoodInFor }),
        });
        if (legacyPrevious?.sourceEnvironmentId === payload.sourceEnvironmentId) {
          nextProvenance = dropProviderSyncProvenance(nextProvenance, credentials.driver);
        }
      }
      results.push({
        driver: credentials.driver,
        ...(resultInstanceId === undefined ? {} : { instanceId: resultInstanceId }),
        status:
          undelivered > 0
            ? ("error" as const)
            : keptLocal > 0
              ? ("opted-out" as const)
              : ("synced" as const),
        installAttempted,
        installed,
        appliedFiles: [...outcome.appliedFiles],
        ...(keptLocal > 0 ? { keptNewerLocal: true } : {}),
        skippedNewerLocalFiles: [...outcome.skippedNewerLocalFiles],
        removedFiles: noFiles,
        ...(undelivered > 0
          ? {
              reason: (outcome.rejectedKeychain.length > 0
                ? "keychain-failed"
                : "write-failed") satisfies ProviderSyncReason,
            }
          : keptLocal > 0
            ? { reason: "kept-newer-local" satisfies ProviderSyncReason }
            : installReason === undefined
              ? {}
              : { reason: installReason }),
      });
    }
    // A provider rebuild must see the new key, even when the settings file didn't change.
    if (settingsSecretMaterializationNeeded) yield* publishSettingsSecrets();
    if (nextProvenance !== provenance) yield* writeProvenance(nextProvenance);
    // Credential writes/removals refresh the touched instances off the request
    // path; an unchanged payload collects nothing and triggers none.
    if (refreshInstanceIds.size > 0) yield* schedulePostSyncRefresh(refreshInstanceIds);
    return { results };
  });

  const peerPrepare = Effect.fn("ProviderCredentialSync.peerPrepare")(function* (
    senderEnvironmentId: string,
  ) {
    const current = yield* settings.getSettings.pipe(Effect.option);
    const nowMs = yield* Clock.currentTimeMillis;
    const currentValue = Option.getOrUndefined(current);
    const above = failoverAbove(currentValue, senderEnvironmentId);
    // Read before this contact counts, so a backup's own prepare never vouches for itself.
    const acceptsSignIns =
      currentValue !== undefined &&
      (acceptsSignInsFrom(currentValue, senderEnvironmentId) ||
        (above !== undefined && !heardFromRecently(above, nowMs)));
    lastContactMs.set(senderEnvironmentId, nowMs);
    const listsSender =
      currentValue !== undefined &&
      currentValue.homeEnvironmentIds.some((id) => String(id) === senderEnvironmentId);
    const senderRank = sourceRank(currentValue, senderEnvironmentId);
    const reclaim =
      senderRank !== undefined &&
      currentValue !== undefined &&
      Object.values((yield* readProvenance).incoming).some((entry) =>
        takesBackCopy(currentValue, entry, senderEnvironmentId, senderRank),
      );
    for (const [handoffId, receiver] of receivers) {
      if (receiver.expiresAtMs <= nowMs) receivers.delete(handoffId);
    }
    if (receivers.size >= 64) {
      return yield* syncError("Too many pending provider syncs.");
    }
    const receiver = makeProviderSyncReceiver(nowMs);
    receivers.set(receiver.handoffId, receiver);
    return {
      ...receiver.prepareResponse,
      exactInstanceIdentity: true,
      acceptsSignIns,
      ...(!acceptsSignIns && above === undefined
        ? { declineReason: refusalReason(currentValue, senderEnvironmentId) }
        : {}),
      listsSender,
      ...(senderRank === 0 &&
      currentValue?.providerSignInSource?.mode === "home" &&
      (currentValue.providerSignInSource.backups?.length ?? 0) === 0
        ? { pinnedSender: true }
        : {}),
      ...(above === undefined ? {} : { failoverAbove: above.map((id) => EnvironmentId.make(id)) }),
      ...(reclaim ? { reclaim } : {}),
    };
  }, withCapturedRequirements);

  const status = Effect.fn("ProviderCredentialSync.status")(function* () {
    const [instances, links, current] = yield* Effect.all([
      enabledInstances(),
      fullAccessLinks(),
      settings.getSettings.pipe(Effect.option),
    ]);
    const provenance = yield* readProvenance;
    const items: Array<ProviderCredentialSyncStatusItem> = [];
    for (const [instanceId, instance] of instances) {
      const entry = entryForInstance(instance);
      const exact = provenance.incoming[provenanceKeyForInstance(instanceId)];
      const safety = Option.isSome(current)
        ? instanceSyncSafety(current.value, instanceId, instance)
        : undefined;
      const legacy =
        exact === undefined && safety?.singleIdentity === true
          ? provenance.incoming[instance.driver]
          : undefined;
      const incoming = exact ?? legacy;
      items.push({
        instanceId,
        driver: instance.driver,
        syncEnabled: resolveProviderInstanceSyncToLinkedMachines(instance),
        support: entry.support,
        ...(entry.signInReason === undefined ? {} : { signInReason: entry.signInReason }),
        ...(incoming === undefined
          ? {}
          : {
              sourceLabel: incoming.sourceLabel,
              syncedAt: DateTime.formatIso(DateTime.makeUnsafe(incoming.syncedAtMs)),
            }),
        fullAccessMachines: links.length,
      });
    }
    return items;
  });

  // A sender that unlinked while this machine was off could not take its
  // credentials back. Only a sender with no link here and no live link
  // session here is gone; one that links one way only keeps its session.
  const purgeStaleProvenance = Effect.fn("ProviderCredentialSync.purgeStale")(function* () {
    if (Option.isNone(environmentAuth) || Option.isNone(peerLinksOption)) return;
    const provenance = yield* readProvenance;
    if (Object.keys(provenance.incoming).length === 0) return;
    const [links, sessions] = yield* Effect.all([
      peerLinksOption.value.list,
      environmentAuth.value.listSessions(),
    ]);
    const stale = staleProviderSyncDrivers(provenance, {
      linkedEnvironmentIds: new Set(links.map((link) => String(link.environmentId))),
      activeSessionIds: new Set(sessions.map((session) => String(session.sessionId))),
    });
    if (stale.length === 0) return;
    const current = yield* settings.getSettings.pipe(Effect.option);
    if (Option.isNone(current)) return;
    let settingsSecretMaterializationNeeded = false;
    let next = provenance;
    for (const key of stale) {
      const entry = next.incoming[key];
      if (entry === undefined) {
        next = dropProviderSyncProvenance(next, key);
        continue;
      }
      let removable = false;
      let removableInstanceId: ProviderInstanceId | undefined;
      const exactInstanceId = instanceIdFromProvenanceKey(key);
      if (exactInstanceId !== undefined) {
        removable = true;
        removableInstanceId = exactInstanceId;
      } else if (isProviderDriverKind(key)) {
        const candidates = logicalInstancesForDriver(current.value, key);
        if (candidates.length === 1) {
          const [instanceId, instance] = candidates[0]!;
          removableInstanceId = instanceId;
          const safety = instanceSyncSafety(current.value, instanceId, instance);
          let recordsRemovable = !safety.hardBlocked;
          const agentId = acpAgentId(instance);
          for (const record of entry.synced) {
            if (!recordsRemovable) break;
            if (record.location.kind === "secret") {
              recordsRemovable = yield* legacySecretMatchesInstance({
                driver: key,
                ...(agentId === undefined ? {} : { agentId }),
                instanceId,
                name: record.location.name,
              });
            } else {
              recordsRemovable = safety.ambientCredentials;
            }
          }
          removable = recordsRemovable;
        }
      }
      if (!removable) continue;
      const removals = yield* removeSyncedFrom(entry);
      for (const removal of removals) {
        if (
          removal.outcome !== "failed" &&
          removal.record.location.kind === "secret" &&
          isProviderSecretSlot(removal.record.location.name)
        ) {
          settingsSecretMaterializationNeeded = true;
        }
      }
      const removed = removals.flatMap((removal) =>
        removal.outcome === "removed" ? [removal.marker] : [],
      );
      if (removed.length > 0) yield* schedulePostSyncRefresh(new Set([removableInstanceId]));
      const stillSynced = entry.synced.filter((record) => {
        const removal = removals.find((candidate) => candidate.record === record);
        return removal?.outcome === "failed";
      });
      next =
        stillSynced.length === 0
          ? dropProviderSyncProvenance(next, key)
          : recordProviderSyncProvenance(next, key, { ...entry, synced: stillSynced });
    }
    if (settingsSecretMaterializationNeeded) yield* publishSettingsSecrets();
    if (next !== provenance) yield* writeProvenance(next);
  });

  const watchCredentialChanges = Effect.fn("ProviderCredentialSync.watch")(function* () {
    const [instances, current] = yield* Effect.all([
      enabledInstances(),
      settings.getSettings.pipe(Effect.option),
    ]);
    if (Option.isNone(current)) return;
    const watchedEntries = instances.flatMap(([instanceId, instance]) => {
      const safety = instanceSyncSafety(current.value, instanceId, instance);
      return safety.ambientCredentials ? [safety.entry] : [];
    });
    const namesByDir = credentialWatchTargets(watchedEntries, syncPaths());
    if (namesByDir.size === 0) return;
    yield* Stream.callback<string>((queue) =>
      Effect.gen(function* () {
        const watchers: Array<NodeFS.FSWatcher> = [];
        for (const [dir, names] of namesByDir) {
          if (!NodeFS.existsSync(dir)) continue;
          // CLIs write logs and sessions beside their credentials; only the credential file counts.
          const watcher = yield* Effect.try({
            try: () =>
              NodeFS.watch(dir, { persistent: false }, (_event, filename) => {
                if (filename !== null && names.has(String(filename))) {
                  Queue.offerUnsafe(queue, dir);
                }
              }),
            catch: () => syncError("Could not watch a provider credential directory."),
          }).pipe(Effect.option);
          if (Option.isSome(watcher)) watchers.push(watcher.value);
        }
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            for (const watcher of watchers) watcher.close();
          }),
        );
      }),
    ).pipe(
      Stream.debounce("2 seconds"),
      Stream.runForEach(() => syncNowEffect.pipe(Effect.ignore)),
      Effect.forkIn(scope),
    );
  });

  const syncSavedSignIns = Effect.fn("ProviderCredentialSync.syncSavedSignIns")(function* () {
    if (Option.isNone(peerLinksOption) || !(yield* canActAsHomeSource)) return;
    // Listing probes every machine. Read stored grants so a save contacts only sign-in recipients.
    const peers = peerLinksOption.value;
    const sendsSignIns = yield* signInLinkPolicy;
    const links: PeerLink[] = [];
    for (const { environmentId } of yield* peers.names) {
      const stored = yield* peers
        .get(environmentId)
        .pipe(Effect.option, Effect.map(Option.flatten));
      if (Option.isSome(stored) && sendsSignIns(stored.value)) {
        links.push(stored.value);
      }
    }
    if (links.length > 0) yield* syncLinksNow({ links });
  });

  const providerCredentialSaves = yield* settings.subscribeProviderCredentialSaves;
  yield* providerCredentialSaves.pipe(
    Stream.debounce("2 seconds"),
    Stream.runForEach(() =>
      syncLock
        .withPermits(1)(syncSavedSignIns())
        .pipe(
          withCapturedRequirements,
          Effect.catchDefect(() => Effect.void),
          Effect.ignore,
        ),
    ),
    Effect.forkScoped,
  );

  yield* provenanceLock
    .withPermits(1)(purgeStaleProvenance())
    .pipe(
      withCapturedRequirements,
      Effect.catchDefect(() => Effect.void),
      Effect.ignore,
      Effect.forkScoped,
    );
  yield* syncLock
    .withPermits(1)(syncNow(true))
    .pipe(
      withCapturedRequirements,
      Effect.catchDefect(() => Effect.void),
      Effect.ignore,
      Effect.repeat(Schedule.spaced(RESYNC_INTERVAL)),
      Effect.forkScoped,
    );
  yield* watchCredentialChanges().pipe(Effect.ignore);

  const removeFromLinkedMachinesBoundary = Effect.fn(
    "ProviderCredentialSync.removeFromLinkedMachines",
  )((instanceId: ProviderInstanceId) =>
    withCapturedRequirements(syncLock.withPermits(1)(removeFromLinkedMachines(instanceId))),
  );
  const removeFromPeerBoundary = Effect.fn("ProviderCredentialSync.removeFromPeer")(
    (environmentId: string) =>
      withCapturedRequirements(syncLock.withPermits(1)(removeFromPeer(environmentId))),
  );
  const requestSyncBoundary = Effect.fn("ProviderCredentialSync.requestSyncFromLinkedMachines")(
    (request: ProviderSyncInstancePullRequest) =>
      withCapturedRequirements(requestSyncFromLinkedMachines(request)),
  );
  // A slow periodic pass can occupy the lock longer than the settings response budget.
  // Keep one activation in the service scope per link and re-read consent after acquiring the lock.
  const activations = new Map<
    string,
    Fiber.Fiber<
      Option.Option<{
        readonly providersSynced: number;
        readonly providersDeclined?: number;
        readonly providersPending?: number;
        readonly noShareableAccounts?: boolean;
        readonly providers?: ReadonlyArray<ProviderSyncDeliveryItem>;
      }>
    >
  >();
  const syncNowToLinkedMachineBoundary = Effect.fn("ProviderCredentialSync.syncNowToLinkedMachine")(
    function* (environmentId: EnvironmentId, expectedLinkedAt?: PeerLink["linkedAt"]) {
      if (Option.isNone(peerLinksOption)) return Option.none();
      const key =
        environmentId + ":" + (expectedLinkedAt ? DateTime.toEpochMillis(expectedLinkedAt) : "");
      let active = activations.get(key);
      if (!active) {
        const run = syncNowToLinkedMachineOnce(environmentId, expectedLinkedAt).pipe(
          Effect.timeoutOption(TARGETED_SYNC_TIMEOUT),
          Effect.map(Option.flatten),
          syncLock.withPermits(1),
          withCapturedRequirements,
        );
        active = yield* Effect.forkIn(run, scope);
        activations.set(key, active);
        active.addObserver(() => activations.delete(key));
      }
      return yield* Fiber.join(active).pipe(
        Effect.timeoutOption(TARGETED_SYNC_TIMEOUT),
        Effect.map(Option.flatten),
      );
    },
  );
  const pushInstanceBoundary = Effect.fn("ProviderCredentialSync.pushInstanceToLinkedMachine")(
    (request: ProviderSyncInstancePushRequest) =>
      withCapturedRequirements(syncLock.withPermits(1)(pushInstanceToLinkedMachine(request))),
  );
  const handlePeerSyncRequestBoundary = Effect.fn("ProviderCredentialSync.handlePeerSyncRequest")(
    (sourceEnvironmentId: string, request: ProviderSyncInstancePullRequest) =>
      withCapturedRequirements(
        syncLock.withPermits(1)(handlePeerSyncRequest(sourceEnvironmentId, request)),
      ),
  );
  const peerReceiveBoundary = Effect.fn("ProviderCredentialSync.peerReceive")(
    (
      envelope: ProviderSyncEnvelope,
      sender: { readonly environmentId: string; readonly sessionId: string },
    ) => withCapturedRequirements(provenanceLock.withPermits(1)(peerReceive(envelope, sender))),
  );

  return ProviderCredentialSync.of({
    syncNow: withCapturedRequirements(syncNowEffect),
    syncNowToLinkedMachine: syncNowToLinkedMachineBoundary,
    removeFromLinkedMachines: removeFromLinkedMachinesBoundary,
    removeFromPeer: removeFromPeerBoundary,
    status: withCapturedRequirements(status()),
    requestSyncFromLinkedMachines: requestSyncBoundary,
    pushInstanceToLinkedMachine: pushInstanceBoundary,
    handlePeerSyncRequest: handlePeerSyncRequestBoundary,
    peerPrepare,
    peerReceive: peerReceiveBoundary,
  });
});

export const layer = Layer.effect(ProviderCredentialSync, make());
