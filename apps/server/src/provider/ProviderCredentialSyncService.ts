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
  resolveProviderInstanceSyncToLinkedMachines,
  type EnvironmentId,
  type ProviderCredentialSyncStatusItem,
  type ProviderInstanceConfig,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderSyncDriverCredentials,
  type ProviderSyncInstance,
  type ProviderSyncEnvelope,
  type ProviderSyncPayload,
  type ProviderSyncInstancePullRequest,
  type ServerSettings as ServerSettingsValue,
} from "@t3tools/contracts";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { AcpRegistryCatalog } from "@t3tools/provider-acp-registry/server/AcpRegistrySupport";
import { AcpRegistrySettings } from "@t3tools/provider-acp-registry/settings";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import { providerSyncEntryFor, type ProviderSyncEntry } from "./providerCredentialMap.ts";
import * as AntigravityInstallation from "./AntigravityInstallation.ts";
import * as CodexInstallation from "./CodexInstallation.ts";
import * as ProviderCredentialStore from "./ProviderCredentialStore.ts";
import {
  applyProviderCredentials,
  canSyncCredentialsToPeer,
  credentialDigest,
  credentialWatchTargets,
  decryptProviderSyncPayload,
  detectProviderBinary,
  decodeProviderSyncProvenance,
  dropProviderSyncProvenance,
  emptyProviderSyncProvenance,
  encryptProviderSyncPayload,
  findSyncedRecord,
  localCredentialChangedAtMs,
  makeProviderPushLedger,
  makeProviderSyncReceiver,
  makeNodeKeychainAccess,
  makeNodeProviderCredentialFs,
  mergeSyncedRecords,
  partitionSyncKeychainEntries,
  providerSecretSlotInstanceId,
  isProviderSecretSlot,
  CREDENTIAL_STORE_SERVICE_PREFIX,
  SETTINGS_SECRET_SERVICE_PREFIX,
  readProviderCredentials,
  secretConfigSkeleton,
  recordProviderSyncProvenance,
  removeSyncedCredentials,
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
/** Keychain items and API keys have no file to watch; a cheap re-read catches their changes. */
const RESYNC_INTERVAL = "5 minutes";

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
  const singleIdentity = identityInstances.length === 1 && identityInstances[0]?.[0] === instanceId;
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

export class ProviderCredentialSync extends Context.Service<
  ProviderCredentialSync,
  {
    /** Pushes credentials (and install checks) to every linked full-access machine. Counts pushed providers. */
    readonly syncNow: Effect.Effect<{ readonly providersSynced: number }>;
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
    /** Answers a linked machine's pull request: pushes only when this machine's link to it allows logins. */
    readonly handlePeerSyncRequest: (
      sourceEnvironmentId: string,
      request: ProviderSyncInstancePullRequest,
    ) => Effect.Effect<{ readonly accepted: boolean; readonly completed: boolean }>;
    /** Receiver side for the peer routes: prepare an encrypted handoff. */
    readonly peerPrepare: Effect.Effect<ProviderSyncPrepareResponse, ProviderCredentialSyncError>;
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
  const installsRunning = new Set<string>();

  const syncPaths = () => ({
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

  const canActAsHomeSource = Effect.gen(function* () {
    const [descriptor, current] = yield* Effect.all([
      environment.getDescriptor.pipe(Effect.option),
      settings.getSettings.pipe(Effect.option),
    ]);
    if (Option.isNone(descriptor) || Option.isNone(current)) return false;
    return rosterAllows(String(descriptor.value.environmentId), current.value.homeEnvironmentIds);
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
        if (Option.isNone(encoded)) return;
        yield* Effect.try({
          try: () => fs.writeFile0600(provenancePath, Buffer.from(encoded.value, "utf8")),
          catch: () => syncError("Could not record provider sync provenance."),
        }).pipe(Effect.ignore);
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

  const providerSecretSlotNames = (
    current: ServerSettingsValue,
    instanceId: string,
  ): ReadonlySet<string> => {
    const slotNames = new Set<string>();
    mapSettingsSecretValues(current, (value, secretName) => {
      if (providerSecretSlotInstanceId(secretName, [instanceId]) === instanceId) {
        slotNames.add(secretName);
      }
      return value;
    });
    return slotNames;
  };

  // API keys held as settings secrets (OpenDesign Cloud key, Antigravity Gemini key):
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
    for (const slotName of providerSecretSlotNames(current.value, instanceId)) {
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
      );
  });

  /** Count of providers the peer took, or null when the push did not complete. */
  const pushToPeer = Effect.fn("ProviderCredentialSync.pushToPeer")(function* (input: {
    readonly environmentId: EnvironmentId;
    readonly payload: ProviderSyncPayload;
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
      input.payload.providers.some(
        (provider) =>
          provider.driver === "acpRegistry" ||
          provider.files.length > 0 ||
          provider.keychain.length > 0,
      );
    if (needsExactInstanceIdentity && receiver.value.exactInstanceIdentity !== true) return null;
    // Last recheck before the encrypted push: a worker (even with a stale opted-in
    // link) sends nothing, not even install tells. Explicit removals are not syncs
    // and keep flowing so a previous sender can always take its credentials back.
    if (input.payload.action === "sync") {
      const maySendAsSource = yield* canActAsHomeSource;
      if (!maySendAsSource) return null;
    }
    // The owner may have turned off sharing, or the instance's credential identity may
    // have become ambiguous, while this peer was preparing the transfer.
    const credentialProviders = input.payload.providers.filter(
      (provider) => provider.files.length > 0 || provider.keychain.length > 0,
    );
    if (input.payload.action === "sync" && credentialProviders.length > 0) {
      const current = yield* peerLinksOption.value
        .get(input.environmentId)
        .pipe(Effect.option, Effect.map(Option.flatten));
      if (
        Option.isNone(current) ||
        current.value.access !== "full-access" ||
        !peerLinkProviderLoginSync(current.value) ||
        DateTime.isLessThanOrEqualTo(current.value.expiresAt, yield* DateTime.now)
      )
        return null;
      const currentSettings = yield* settings.getSettings.pipe(Effect.option);
      if (Option.isNone(currentSettings)) return null;
      for (const provider of credentialProviders) {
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
        const partitioned = partitionSyncKeychainEntries(provider.keychain);
        const hasAmbientMaterial = provider.files.length > 0 || partitioned.keychain.length > 0;
        if (
          safety.hardBlocked ||
          (hasAmbientMaterial && !safety.ambientCredentials) ||
          (!hasAmbientMaterial && !safety.scopedCredentials)
        ) {
          return null;
        }
      }
    }
    const envelope = encryptProviderSyncPayload(
      input.payload,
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
    const unmatched = input.payload.providers.map((provider) => ({
      driver: provider.driver,
      instanceId: provider.instance?.instanceId,
    }));
    for (const result of decoded.value.results) {
      if (result.instanceId !== undefined) {
        const index = unmatched.findIndex(
          (entry) => entry.instanceId === result.instanceId && entry.driver === result.driver,
        );
        if (index < 0) return null;
        unmatched.splice(index, 1);
        continue;
      }
      const matches = unmatched.filter((entry) => entry.driver === result.driver);
      if (matches.length !== 1) return null;
      unmatched.splice(unmatched.indexOf(matches[0]!), 1);
    }
    if (unmatched.length > 0) return null;
    if (
      decoded.value.results.some(
        (result) => result.status === "error" || result.status === "install-failed",
      )
    ) {
      return null;
    }
    return decoded.value.results.filter((result) => result.status === "synced").length;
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

  const instanceConfigFromSync = (incoming: ProviderSyncInstance): ProviderInstanceConfig => {
    const secretConfig = syncedSecretConfig(incoming.secretConfig);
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
      const hasAmbientCredentials =
        safety.entry.credentialFiles.length > 0 || safety.entry.keychain.length > 0;
      if (safety.hardBlocked || (hasAmbientCredentials && !safety.ambientCredentials)) {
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
    return links.value.filter((link) => link.access === "full-access" && link.status !== "expired");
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
        const hasAmbientCredentials =
          safety.entry.credentialFiles.length > 0 || safety.entry.keychain.length > 0;
        const ambientIdentityBlocked =
          input.machineLoginSync &&
          syncEnabled &&
          hasAmbientCredentials &&
          !safety.ambientCredentials;
        const implicitDefault =
          current.value.providerInstances[instanceId] === undefined &&
          instanceId === defaultInstanceIdForDriver(instance.driver);
        // An identity-unsafe ambient-only provider is refused, not sent as an empty
        // success; scoped material may still ride because it is instance-bound.
        if (
          ambientIdentityBlocked &&
          snapshot.files.length === 0 &&
          snapshot.keychain.length === 0
        ) {
          continue;
        }
        // An unwritten default must not install a CLI the person never used; it matters
        // only once it actually has credential material.
        if (implicitDefault && snapshot.files.length === 0 && snapshot.keychain.length === 0) {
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

  // Only what changed since a link last took it is sent, so watching busy
  // credential folders never turns into a push per prompt.
  const syncNow = Effect.fn("ProviderCredentialSync.syncNow")(function* () {
    // A worker stays silent: no peer contact, no secret reads, no install tells.
    const maySendAsSource = yield* canActAsHomeSource;
    if (!maySendAsSource) return { providersSynced: 0 };
    const [instances, links, descriptor, provenance] = yield* Effect.all([
      enabledInstances(),
      fullAccessLinks(),
      environment.getDescriptor.pipe(Effect.option),
      readProvenance,
    ]);
    if (Option.isNone(descriptor) || links.length === 0 || instances.length === 0) {
      return { providersSynced: 0 };
    }
    const snapshotFor = makeSnapshotCache(provenance);
    const counts = yield* Effect.forEach(
      links,
      (link) =>
        Effect.gen(function* () {
          // A machine with logins turned off still gets install tells, never credentials.
          const providers = yield* buildProvidersForLink({
            instances,
            machineLoginSync: peerLinkProviderLoginSync(link),
            snapshotFor,
          });
          if (providers.length === 0) return 0;
          if (pushLedger.isUnchanged(link, providers)) return 0;
          const pushed = yield* pushToPeer({
            environmentId: link.environmentId,
            payload: {
              action: "sync",
              exactInstanceIdentity: true,
              sourceEnvironmentId: descriptor.value.environmentId,
              sourceLabel: descriptor.value.label,
              providers,
            },
          });
          if (pushed === null) return 0;
          pushLedger.record(link, providers);
          return pushed;
        }),
      { concurrency: 4 },
    );
    const providersSynced = counts.reduce((sum, count) => sum + count, 0);
    yield* Effect.logDebug("Provider credentials synced to linked machines.", {
      providers: providersSynced,
    });
    return { providersSynced };
  });
  const syncNowEffect = syncLock.withPermits(1)(syncNow());

  const requestSyncFromLinkedMachines = Effect.fn(
    "ProviderCredentialSync.requestSyncFromLinkedMachines",
  )(function* (request: ProviderSyncInstancePullRequest) {
    if (Option.isNone(peerLinksOption)) return { machinesAsked: 0 };
    const peerLinks = peerLinksOption.value;
    const links = yield* fullAccessLinks();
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
      if (link === undefined || !peerLinkProviderLoginSync(link)) return refused;
      // Only an enrolled home source answers a pull; a worker refuses before
      // any credential is read, whatever its stale outgoing link allows.
      const maySendAsSource = yield* canActAsHomeSource;
      if (!maySendAsSource) return refused;
      const [instances, descriptor, provenance] = yield* Effect.all([
        enabledInstances(),
        environment.getDescriptor.pipe(Effect.option),
        readProvenance,
      ]);
      if (Option.isNone(descriptor) || instances.length === 0) return refused;
      // The driver must belong to the named instance here; a mismatched or unknown
      // identity is refused rather than widened to that driver's other instances.
      const exactInstance = instances.find(
        ([instanceId, instance]) =>
          instanceId === request.instanceId && instance.driver === request.driver,
      );
      if (exactInstance === undefined) return refused;
      const providers = yield* buildProvidersForLink({
        instances,
        machineLoginSync: true,
        snapshotFor: makeSnapshotCache(provenance),
        instanceId: request.instanceId,
      });
      if (providers.length === 0) return refused;
      const hasCredentialMaterial = providers.some(
        (provider) => provider.files.length > 0 || provider.keychain.length > 0,
      );
      // A pull is a sign-in transfer, not an install-tell scan: an empty signed-out
      // snapshot must fail honestly instead of letting the receiver report "synced".
      if (!hasCredentialMaterial) return refused;
      const pushed = yield* pushToPeer({
        environmentId: link.environmentId,
        payload: {
          action: "sync",
          exactInstanceIdentity: true,
          sourceEnvironmentId: descriptor.value.environmentId,
          sourceLabel: descriptor.value.label,
          providers,
        },
      });
      return { accepted: true, completed: pushed !== null && pushed > 0 };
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

  const runInstaller = Effect.fn("ProviderCredentialSync.runInstaller")(function* (input: {
    readonly entry: ProviderSyncEntry;
    readonly instance: ProviderInstanceConfig | undefined;
  }) {
    const { entry, instance } = input;
    if (entry.installer.kind === "manual") return false;
    if (entry.installer.kind === "command") {
      if (
        entry.driver === "codex" &&
        instance !== undefined &&
        configString(instance, "setupMode") === "managed"
      ) {
        return yield* runTessManagedInstall("codex");
      }
      return yield* runInstallCommand(entry.installer.argv);
    }
    if (entry.installer.kind === "tessManaged") return yield* runTessManagedInstall(entry.driver);
    if (entry.installer.kind === "acpRegistry") {
      if (instance === undefined) return false;
      return yield* runAcpRegistryInstall(instance);
    }
    return false;
  });

  /**
   * Starts a missing CLI's install without holding the sender's request open.
   * Reports whether it was already there and whether an install started.
   */
  const ensureInstalledInBackground = Effect.fn("ProviderCredentialSync.ensureInstalled")(
    function* (input: {
      readonly entry: ProviderSyncEntry;
      readonly instance: ProviderInstanceConfig | undefined;
    }) {
      const paths = syncPaths();
      const configuredBinaryPath =
        input.instance === undefined ? undefined : configString(input.instance, "binaryPath");
      const detection = detectProviderBinary(
        input.entry,
        {
          ...paths,
          ...(paths.env.PATH === undefined ? {} : { pathEnv: paths.env.PATH }),
          ...(configuredBinaryPath === undefined ? {} : { binaryPath: configuredBinaryPath }),
        },
        fs,
      );
      if (detection.found !== null || detection.notApplicable) {
        return { installed: true, installAttempted: false };
      }
      if (input.entry.installer.kind === "manual") {
        return { installed: false, installAttempted: false };
      }
      if (!installsRunning.has(input.entry.driver)) {
        installsRunning.add(input.entry.driver);
        yield* runInstaller(input).pipe(
          Effect.ignore,
          Effect.ensuring(Effect.sync(() => installsRunning.delete(input.entry.driver))),
          Effect.forkIn(scope),
        );
      }
      return { installed: false, installAttempted: true };
    },
  );

  /** Removes what a sender wrote here, only while it still holds the sender's bytes. */
  const removeSyncedFrom = Effect.fn("ProviderCredentialSync.removeSyncedFrom")(function* (
    entry: ProviderSyncProvenanceEntry,
  ) {
    const removed = [...removeSyncedCredentials({ records: entry.synced, fs, keychain })];
    for (const record of entry.synced) {
      if (record.location.kind !== "secret") continue;
      const name = record.location.name;
      const current = yield* secretStoreService.get(name).pipe(Effect.option);
      if (
        Option.isNone(current) ||
        Option.isNone(current.value) ||
        credentialDigest(current.value.value) !== record.digest
      ) {
        continue;
      }
      const removedSecret = yield* secretStoreService.remove(name).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
      if (removedSecret) removed.push(name);
    }
    return removed;
  });

  /** The receiver's instance for synced API keys, created or completed so its provider reads them. */
  const ensureSyncedInstance = Effect.fn("ProviderCredentialSync.ensureSyncedInstance")(function* (
    incoming: ProviderSyncInstance,
    slotNames: ReadonlyArray<string>,
  ) {
    const current = yield* settings.getSettings.pipe(Effect.option);
    if (Option.isNone(current)) return false;
    const existing = current.value.providerInstances[incoming.instanceId];
    const secretConfig = syncedSecretConfig(incoming.secretConfig);
    if (existing === undefined) {
      const updated = yield* settings
        .updateProviderInstance(
          {
            operation: "upsert",
            instanceId: incoming.instanceId,
            instance: instanceConfigFromSync(incoming),
            fromSync: true,
          },
          {},
        )
        .pipe(Effect.option);
      return (
        Option.isSome(updated) && updated.value.providerInstances[incoming.instanceId] !== undefined
      );
    }
    const referenced = providerSecretSlotNames(current.value, incoming.instanceId);
    if (slotNames.every((name) => referenced.has(name))) return true;
    const existingConfig = configRecord(existing);
    const missing = Object.entries(secretConfig).filter(
      ([field]) => existingConfig[field] === undefined || existingConfig[field] === "",
    );
    if (missing.length === 0) return true;
    const updated = yield* settings
      .updateProviderInstance(
        {
          operation: "upsert",
          instanceId: incoming.instanceId,
          instance: { ...existing, config: { ...existingConfig, ...Object.fromEntries(missing) } },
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
  }) {
    const bytes = Buffer.from(input.valueBase64, "base64");
    const current = yield* secretStoreService.get(input.name).pipe(Effect.option);
    const local =
      Option.isSome(current) && Option.isSome(current.value) && current.value.value.length > 0
        ? current.value.value
        : null;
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
              }),
            },
      incoming: { digest, updatedAtMs: input.updatedAtMs, usable: hasValue(bytes) },
    });
    if (decision !== "apply") return undefined;
    const written = yield* secretStoreService.set(input.name, bytes).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    return written
      ? ({
          location: { kind: "secret", name: input.name },
          digest,
          updatedAtMs: input.updatedAtMs,
        } satisfies SyncedCredentialRecord)
      : undefined;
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

    const paths = syncPaths();
    const provenance = yield* readProvenance;
    let nextProvenance: ProviderSyncProvenance = provenance;
    const results = [];
    const noFiles: ReadonlyArray<string> = [];
    const receiverSettings = yield* settings.getSettings.pipe(Effect.option);
    const homeRoster = Option.isSome(receiverSettings)
      ? receiverSettings.value.homeEnvironmentIds
      : undefined;
    const senderMaySync = rosterAllows(sender.environmentId, homeRoster);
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
        });
      }
      return { results };
    }
    for (const credentials of payload.providers) {
      const resultInstanceId =
        credentials.instance?.driver === credentials.driver
          ? credentials.instance.instanceId
          : undefined;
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
        if (!senderMaySync && !exactFromSender && !legacyFromSender) removalError = true;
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
          if (removable.length > 0) {
            for (const removed of yield* removeSyncedFrom({ ...previous, synced: removable })) {
              removedLocations.add(removed);
            }
          }
          if (!removalError) {
            nextProvenance = dropProviderSyncProvenance(nextProvenance, key);
          }
        }
        removedFiles = [...removedLocations];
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

      if (
        (credentials.files.length > 0 || credentials.keychain.length > 0) &&
        payload.exactInstanceIdentity !== true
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
        });
        continue;
      }

      const target = yield* resolveIncomingTarget(credentials, { allowCreate: true });
      if (target === undefined) {
        results.push({
          driver: credentials.driver,
          ...(resultInstanceId === undefined ? {} : { instanceId: resultInstanceId }),
          status: "error" as const,
          installAttempted: false,
          installed: false,
          appliedFiles: noFiles,
          skippedNewerLocalFiles: noFiles,
          removedFiles: noFiles,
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
        });
        continue;
      }
      const referencedSlots = providerSecretSlotNames(latestSettings.value, instanceId);
      if (slotItems.some((item) => !referencedSlots.has(item.slotName))) {
        results.push({
          driver: credentials.driver,
          ...(resultInstanceId === undefined ? {} : { instanceId: resultInstanceId }),
          status: "error" as const,
          installAttempted: false,
          installed: false,
          appliedFiles: noFiles,
          skippedNewerLocalFiles: noFiles,
          removedFiles: noFiles,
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
        });
        continue;
      }

      const { installed, installAttempted } = yield* ensureInstalledInBackground({
        entry: activeEntry,
        instance: latestInstance,
      });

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
        });
        continue;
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
      });
      const written: Array<SyncedCredentialRecord> = [...outcome.written];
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
            continue;
          }
          const record = yield* applySecret({
            name: store.value.binding.key,
            valueBase64: item.valueBase64,
            updatedAtMs: item.updatedAtMs,
            synced,
          });
          if (record !== undefined) written.push(record);
        }
      }
      if (activeSafety.scopedCredentials) {
        for (const item of slotItems) {
          const record = yield* applySecret({
            name: item.slotName,
            valueBase64: item.valueBase64,
            updatedAtMs: item.updatedAtMs,
            synced,
          });
          if (record !== undefined) written.push(record);
        }
      }
      if (written.length > 0 || fromThisSender) {
        nextProvenance = recordProviderSyncProvenance(nextProvenance, provenanceKey, {
          sourceEnvironmentId: payload.sourceEnvironmentId,
          sourceLabel: payload.sourceLabel,
          syncedAtMs: written.length > 0 || previous === undefined ? nowMs : previous.syncedAtMs,
          senderSessionId: sender.sessionId,
          synced: mergeSyncedRecords(fromThisSender ? (synced ?? []) : [], written),
        });
        if (legacyPrevious?.sourceEnvironmentId === payload.sourceEnvironmentId) {
          nextProvenance = dropProviderSyncProvenance(nextProvenance, credentials.driver);
        }
      }
      results.push({
        driver: credentials.driver,
        ...(resultInstanceId === undefined ? {} : { instanceId: resultInstanceId }),
        status: "synced" as const,
        installAttempted,
        installed,
        appliedFiles: [...outcome.appliedFiles],
        skippedNewerLocalFiles: [...outcome.skippedNewerLocalFiles],
        removedFiles: noFiles,
      });
    }
    if (nextProvenance !== provenance) yield* writeProvenance(nextProvenance);
    return { results };
  });

  const peerPrepare = Effect.fn("ProviderCredentialSync.peerPrepare")(function* () {
    const nowMs = yield* Clock.currentTimeMillis;
    for (const [handoffId, receiver] of receivers) {
      if (receiver.expiresAtMs <= nowMs) receivers.delete(handoffId);
    }
    if (receivers.size >= 64) {
      return yield* syncError("Too many pending provider syncs.");
    }
    const receiver = makeProviderSyncReceiver(nowMs);
    receivers.set(receiver.handoffId, receiver);
    return { ...receiver.prepareResponse, exactInstanceIdentity: true };
  });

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
    let next = provenance;
    for (const key of stale) {
      const entry = next.incoming[key];
      if (entry === undefined) {
        next = dropProviderSyncProvenance(next, key);
        continue;
      }
      let removable = false;
      const exactInstanceId = instanceIdFromProvenanceKey(key);
      if (exactInstanceId !== undefined) {
        removable = true;
      } else if (isProviderDriverKind(key)) {
        const candidates = logicalInstancesForDriver(current.value, key);
        if (candidates.length === 1) {
          const [instanceId, instance] = candidates[0]!;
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
      yield* removeSyncedFrom(entry);
      next = dropProviderSyncProvenance(next, key);
    }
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

  yield* provenanceLock
    .withPermits(1)(purgeStaleProvenance())
    .pipe(
      withCapturedRequirements,
      Effect.catchDefect(() => Effect.void),
      Effect.ignore,
      Effect.forkScoped,
    );
  yield* syncNowEffect.pipe(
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
    removeFromLinkedMachines: removeFromLinkedMachinesBoundary,
    removeFromPeer: removeFromPeerBoundary,
    status: withCapturedRequirements(status()),
    requestSyncFromLinkedMachines: requestSyncBoundary,
    handlePeerSyncRequest: handlePeerSyncRequestBoundary,
    peerPrepare: withCapturedRequirements(peerPrepare()),
    peerReceive: peerReceiveBoundary,
  });
});

export const layer = Layer.effect(ProviderCredentialSync, make());
