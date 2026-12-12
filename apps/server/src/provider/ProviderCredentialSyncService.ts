// @effect-diagnostics nodeBuiltinImport:off -- credential files, the macOS keychain, and official installers are OS processes and files.
import {
  PROVIDER_SYNC_PEER_APPLY_PATH,
  PROVIDER_SYNC_PEER_PREPARE_PATH,
  PROVIDER_SYNC_PEER_REQUEST_PATH,
  ProviderSyncApplyResponse,
  ProviderSyncPrepareResponse,
  resolveProviderInstanceEnabled,
  peerLinkProviderLoginSync,
  resolveProviderInstanceSyncToLinkedMachines,
  type EnvironmentId,
  type ProviderCredentialSyncStatusItem,
  type ProviderInstanceConfig,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ProviderSyncDriverCredentials,
  type ProviderSyncInstance,
  type ProviderSyncEnvelope,
  type ProviderSyncPayload,
  type ServerSettings as ServerSettingsValue,
} from "@t3tools/contracts";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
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
import { mapSettingsSecretValues } from "../settingsSecrets.ts";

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
  return typeof value === "string" && value.length > 0 ? value : undefined;
};

const acpAgentId = (instance: ProviderInstanceConfig): string | undefined =>
  instance.driver === "acpRegistry" ? configString(instance, "agentId") : undefined;

const entryForInstance = (instance: ProviderInstanceConfig): ProviderSyncEntry =>
  providerSyncEntryFor(instance.driver, acpAgentId(instance));

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodePrepare = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ProviderSyncPrepareResponse),
);
const decodeApply = Schema.decodeUnknownEffect(Schema.fromJsonString(ProviderSyncApplyResponse));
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
    /** Asks every linked full-access machine to push its providers here (installs and, unless it turned logins off for this machine, credentials). */
    readonly requestSyncFromLinkedMachines: (
      drivers: ReadonlyArray<ProviderDriverKind>,
    ) => Effect.Effect<{ readonly machinesAsked: number }>;
    /** Answers a linked machine's pull request: pushes only when this machine's link to it allows logins. */
    readonly handlePeerSyncRequest: (
      sourceEnvironmentId: string,
      drivers: ReadonlyArray<ProviderDriverKind>,
    ) => Effect.Effect<{ readonly accepted: boolean }>;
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
    homeDir: NodeOS.homedir(),
    baseDir: config.baseDir,
    platform,
    username: NodeOS.userInfo().username,
    env: process.env as Readonly<Record<string, string | undefined>>,
  });

  const secretChangedAtMs = (name: string) =>
    fs.mtimeMs(NodePath.join(config.secretsDir, `${name}.bin`));

  const encodeJsonUnknown = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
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
        const encoded = yield* encodeJsonUnknown(provenance).pipe(Effect.option);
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
    const secretConfig = Option.isSome(current)
      ? secretConfigSkeleton(current.value, instanceId)
      : undefined;
    return {
      instanceId,
      driver: instance.driver,
      ...(instance.displayName === undefined ? {} : { displayName: instance.displayName }),
      ...(instance.accentColor === undefined ? {} : { accentColor: instance.accentColor }),
      ...(instance.enabled === undefined ? {} : { enabled: instance.enabled }),
      ...(instance.syncToLinkedMachines === undefined
        ? {}
        : { syncToLinkedMachines: instance.syncToLinkedMachines }),
      ...(instance.usageAccess === undefined ? {} : { usageAccess: instance.usageAccess }),
      ...(secretConfig === undefined ? {} : { secretConfig }),
    } satisfies ProviderSyncInstance;
  });

  const snapshotForInstance = Effect.fn("ProviderCredentialSync.snapshot")(function* (
    instanceId: ProviderInstanceId,
    instance: ProviderInstanceConfig,
    provenance: ProviderSyncProvenance,
  ) {
    const entry = entryForInstance(instance);
    const synced = provenance.incoming[instance.driver]?.synced;
    const base = readProviderCredentials(entry, syncPaths(), fs, keychain, synced);
    const secretStore = yield* readSecretStoreCredentials(entry, instanceId, synced).pipe(
      Effect.orElseSucceed(() => []),
    );
    const settingsSecrets = yield* settingsSecretEntriesForInstance(instanceId, synced).pipe(
      Effect.orElseSucceed(() => []),
    );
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
    // The owner may have turned off sharing while this peer was preparing the transfer.
    if (
      input.payload.action === "sync" &&
      input.payload.providers.some(
        (provider) =>
          provider.instance !== undefined ||
          provider.files.length > 0 ||
          provider.keychain.length > 0,
      )
    ) {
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
    return decoded.value.results.filter((result) => result.status === "synced").length;
  });

  const enabledInstances = Effect.fn("ProviderCredentialSync.enabledInstances")(function* () {
    const current = yield* settings.getSettings.pipe(Effect.option);
    if (Option.isNone(current)) {
      return [] as ReadonlyArray<readonly [ProviderInstanceId, ProviderInstanceConfig]>;
    }
    const entries = Object.entries(current.value.providerInstances) as Array<
      readonly [string, ProviderInstanceConfig]
    >;
    return entries.filter(([, instance]) =>
      resolveProviderInstanceEnabled(instance),
    ) as unknown as ReadonlyArray<readonly [ProviderInstanceId, ProviderInstanceConfig]>;
  });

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
    ) => Effect.Effect<
      ProviderSyncDriverCredentials,
      never,
      Digest.Digest | ServerSecretStore.ServerSecretStore
    >;
    readonly drivers?: ReadonlySet<string>;
  }) {
    const providers: Array<ProviderSyncDriverCredentials> = [];
    for (const [instanceId, instance] of input.instances) {
      if (input.drivers !== undefined && !input.drivers.has(instance.driver)) continue;
      const entry = entryForInstance(instance);
      const syncEnabled = resolveProviderInstanceSyncToLinkedMachines(instance);
      if (!shouldEnsureInstalledOnPeer({ access: "full-access", syncEnabled })) continue;
      if (
        canSyncCredentialsToPeer({
          access: "full-access",
          syncEnabled,
          machineLoginSync: input.machineLoginSync,
          entry,
        })
      ) {
        providers.push(yield* input.snapshotFor(instanceId, instance));
      } else {
        providers.push({ driver: instance.driver, files: [], keychain: [] });
      }
    }
    return providers;
  });

  const makeSnapshotCache = (provenance: ProviderSyncProvenance) => {
    const snapshots = new Map<ProviderInstanceId, ProviderSyncDriverCredentials>();
    return Effect.fnUntraced(function* (
      instanceId: ProviderInstanceId,
      instance: ProviderInstanceConfig,
    ) {
      const cached = snapshots.get(instanceId);
      if (cached !== undefined) return cached;
      const snapshot = yield* snapshotForInstance(instanceId, instance, provenance);
      snapshots.set(instanceId, snapshot);
      return snapshot;
    });
  };

  // Only what changed since a link last took it is sent, so watching busy
  // credential folders never turns into a push per prompt.
  const syncNow = Effect.fn("ProviderCredentialSync.syncNow")(function* () {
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
  )(function* (drivers: ReadonlyArray<ProviderDriverKind>) {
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
            PROVIDER_SYNC_PEER_REQUEST_PATH,
            { drivers: [...drivers] },
          ).pipe(Effect.option);
          return Option.isSome(response) && response.value.status === 200;
        }),
      { concurrency: 4 },
    );
    return { machinesAsked: asked.filter(Boolean).length };
  });

  const handlePeerSyncRequest = Effect.fn("ProviderCredentialSync.handlePeerSyncRequest")(
    function* (sourceEnvironmentId: string, drivers: ReadonlyArray<ProviderDriverKind>) {
      if (Option.isNone(peerLinksOption)) return { accepted: false };
      const links = yield* fullAccessLinks();
      const link = links.find(
        (candidate) => String(candidate.environmentId) === sourceEnvironmentId,
      );
      // The asking machine's own link flag decides: logins off here means no push, ever.
      if (link === undefined || !peerLinkProviderLoginSync(link)) return { accepted: false };
      const [instances, descriptor, provenance] = yield* Effect.all([
        enabledInstances(),
        environment.getDescriptor.pipe(Effect.option),
        readProvenance,
      ]);
      if (Option.isNone(descriptor) || instances.length === 0) return { accepted: false };
      const providers = yield* buildProvidersForLink({
        instances,
        machineLoginSync: true,
        snapshotFor: makeSnapshotCache(provenance),
        ...(drivers.length === 0 ? {} : { drivers: new Set(drivers.map(String)) }),
      });
      if (providers.length === 0) return { accepted: false };
      yield* pushToPeer({
        environmentId: link.environmentId,
        payload: {
          action: "sync",
          sourceEnvironmentId: descriptor.value.environmentId,
          sourceLabel: descriptor.value.label,
          providers,
        },
      }).pipe(Effect.ignore, Effect.forkIn(scope));
      return { accepted: true };
    },
  );

  const allDriversPayload = Effect.fn("ProviderCredentialSync.allDriversPayload")(function* () {
    const current = yield* settings.getSettings.pipe(Effect.option);
    if (Option.isNone(current)) return [];
    const drivers = new Set(
      Object.values(current.value.providerInstances).map((instance) => instance.driver),
    );
    return [...drivers].map((driver) => ({ driver, files: [], keychain: [] }));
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
      const instance = Option.isSome(current)
        ? current.value.providerInstances[instanceId]
        : undefined;
      if (instance === undefined) return { removedFromMachines: 0 };
      const removed = yield* Effect.forEach(
        links,
        (link) =>
          pushRemoval(link.environmentId, [{ driver: instance.driver, files: [], keychain: [] }]),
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
      if (configString(instance, "commandPath") !== undefined) return false;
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

  const instanceForDriver = Effect.fn("ProviderCredentialSync.instanceForDriver")(function* (
    driver: string,
  ) {
    const current = yield* settings.getSettings.pipe(Effect.option);
    if (Option.isNone(current)) return undefined;
    const entries = Object.entries(current.value.providerInstances).filter(
      ([, instance]) => instance.driver === driver,
    ) as Array<readonly [string, ProviderInstanceConfig]>;
    const found =
      entries.find(([, instance]) => resolveProviderInstanceEnabled(instance)) ?? entries[0];
    return found === undefined ? undefined : ([found[0] as ProviderInstanceId, found[1]] as const);
  });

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
      yield* secretStoreService.remove(name).pipe(Effect.ignore);
      removed.push(name);
    }
    return removed;
  });

  /** The receiver's instance for synced API keys, created or completed so its provider reads them. */
  const ensureSyncedInstance = Effect.fn("ProviderCredentialSync.ensureSyncedInstance")(function* (
    incoming: ProviderSyncInstance,
    slotNames: ReadonlyArray<string>,
  ) {
    const current = yield* settings.getSettings.pipe(Effect.option);
    if (Option.isNone(current)) return;
    const existing = current.value.providerInstances[incoming.instanceId];
    const secretConfig = incoming.secretConfig ?? {};
    if (existing === undefined) {
      yield* settings
        .updateProviderInstance(
          {
            operation: "upsert",
            instanceId: incoming.instanceId,
            instance: {
              driver: incoming.driver,
              ...(incoming.displayName === undefined ? {} : { displayName: incoming.displayName }),
              ...(incoming.accentColor === undefined ? {} : { accentColor: incoming.accentColor }),
              ...(incoming.enabled === undefined ? {} : { enabled: incoming.enabled }),
              ...(incoming.syncToLinkedMachines === undefined
                ? {}
                : { syncToLinkedMachines: incoming.syncToLinkedMachines }),
              ...(incoming.usageAccess === undefined ? {} : { usageAccess: incoming.usageAccess }),
              ...(Object.keys(secretConfig).length === 0 ? {} : { config: secretConfig }),
            },
            fromSync: true,
          },
          {},
        )
        .pipe(Effect.ignore);
      return;
    }
    const referenced = providerSecretSlotNames(current.value, incoming.instanceId);
    if (slotNames.every((name) => referenced.has(name))) return;
    const existingConfig = configRecord(existing);
    const missing = Object.entries(secretConfig).filter(
      ([field]) => existingConfig[field] === undefined || existingConfig[field] === "",
    );
    if (missing.length === 0) return;
    yield* settings
      .updateProviderInstance(
        {
          operation: "upsert",
          instanceId: incoming.instanceId,
          instance: { ...existing, config: { ...existingConfig, ...Object.fromEntries(missing) } },
        },
        {},
      )
      .pipe(Effect.ignore);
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
    for (const credentials of payload.providers) {
      const previous = nextProvenance.incoming[credentials.driver];
      const fromThisSender = previous?.sourceEnvironmentId === payload.sourceEnvironmentId;

      if (payload.action === "remove") {
        // Removal never installs anything and only takes back what this sender put here.
        const removedFiles =
          fromThisSender && previous !== undefined ? yield* removeSyncedFrom(previous) : [];
        if (fromThisSender) {
          nextProvenance = dropProviderSyncProvenance(nextProvenance, credentials.driver);
        }
        results.push({
          driver: credentials.driver,
          status: "removed" as const,
          installAttempted: false,
          installed: false,
          appliedFiles: noFiles,
          skippedNewerLocalFiles: noFiles,
          removedFiles,
        });
        continue;
      }

      const found = yield* instanceForDriver(credentials.driver);
      const instance = found?.[1];
      const entry =
        instance === undefined
          ? providerSyncEntryFor(credentials.driver)
          : entryForInstance(instance);
      const instanceId = found?.[0] ?? credentials.driver;
      const syncEnabled =
        instance === undefined ? true : resolveProviderInstanceSyncToLinkedMachines(instance);

      if (!syncEnabled) {
        results.push({
          driver: credentials.driver,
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
      const slotInstanceId = incomingInstance?.instanceId ?? instanceId;
      const slotItems = partitioned.settingsSecrets.filter(
        (item) =>
          isProviderSecretSlot(item.slotName) &&
          providerSecretSlotInstanceId(item.slotName, [slotInstanceId]) === slotInstanceId,
      );
      if (incomingInstance !== undefined) {
        yield* ensureSyncedInstance(
          incomingInstance,
          slotItems.map((item) => item.slotName),
        );
      }

      const { installed, installAttempted } = yield* ensureInstalledInBackground({
        entry,
        instance,
      });

      if (entry.support !== "synced") {
        results.push({
          driver: credentials.driver,
          status:
            installed || installAttempted ? ("sign-in-here" as const) : ("install-failed" as const),
          installAttempted,
          installed,
          appliedFiles: noFiles,
          skippedNewerLocalFiles: noFiles,
          removedFiles: noFiles,
        });
        continue;
      }

      const synced = previous?.synced;
      const outcome = applyProviderCredentials({
        entry,
        credentials: { ...credentials, keychain: partitioned.keychain },
        paths,
        fs,
        keychain,
        synced,
      });
      const written: Array<SyncedCredentialRecord> = [...outcome.written];
      if (entry.credentialStoreNamespace !== undefined) {
        const store = yield* ProviderCredentialStore.make(
          entry.credentialStoreNamespace,
          instanceId,
        ).pipe(Effect.option);
        for (const item of partitioned.credentialStore) {
          if (item.namespace !== entry.credentialStoreNamespace || Option.isNone(store)) continue;
          const record = yield* applySecret({
            name: store.value.binding.key,
            valueBase64: item.valueBase64,
            updatedAtMs: item.updatedAtMs,
            synced,
          });
          if (record !== undefined) written.push(record);
        }
      }
      for (const item of slotItems) {
        const record = yield* applySecret({
          name: item.slotName,
          valueBase64: item.valueBase64,
          updatedAtMs: item.updatedAtMs,
          synced,
        });
        if (record !== undefined) written.push(record);
      }
      if (written.length > 0 || fromThisSender) {
        nextProvenance = recordProviderSyncProvenance(nextProvenance, credentials.driver, {
          sourceEnvironmentId: payload.sourceEnvironmentId,
          sourceLabel: payload.sourceLabel,
          syncedAtMs: written.length > 0 || previous === undefined ? nowMs : previous.syncedAtMs,
          senderSessionId: sender.sessionId,
          synced: mergeSyncedRecords(fromThisSender ? (previous?.synced ?? []) : [], written),
        });
      }
      results.push({
        driver: credentials.driver,
        // Credentials landed; `installed`/`installAttempted` carry the CLI state separately.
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
    return receiver.prepareResponse;
  });

  const status = Effect.fn("ProviderCredentialSync.status")(function* () {
    const [instances, links] = yield* Effect.all([enabledInstances(), fullAccessLinks()]);
    const provenance = yield* readProvenance;
    const items: Array<ProviderCredentialSyncStatusItem> = [];
    for (const [instanceId, instance] of instances) {
      const entry = entryForInstance(instance);
      const incoming = provenance.incoming[instance.driver];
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
        fullAccessMachines: links.filter((link) => peerLinkProviderLoginSync(link)).length,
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
    let next = provenance;
    for (const driver of stale) {
      const entry = next.incoming[driver];
      if (entry !== undefined) yield* removeSyncedFrom(entry);
      next = dropProviderSyncProvenance(next, driver);
    }
    yield* writeProvenance(next);
  });

  const watchCredentialChanges = Effect.fn("ProviderCredentialSync.watch")(function* () {
    const instances = yield* enabledInstances();
    const namesByDir = credentialWatchTargets(
      instances.map(([, instance]) => entryForInstance(instance)),
      syncPaths(),
    );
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
    withCapturedRequirements(removeFromLinkedMachines(instanceId)),
  );
  const removeFromPeerBoundary = Effect.fn("ProviderCredentialSync.removeFromPeer")(
    (environmentId: string) => withCapturedRequirements(removeFromPeer(environmentId)),
  );
  const requestSyncBoundary = Effect.fn("ProviderCredentialSync.requestSyncFromLinkedMachines")(
    (drivers: ReadonlyArray<ProviderDriverKind>) =>
      withCapturedRequirements(requestSyncFromLinkedMachines(drivers)),
  );
  const handlePeerSyncRequestBoundary = Effect.fn("ProviderCredentialSync.handlePeerSyncRequest")(
    (sourceEnvironmentId: string, drivers: ReadonlyArray<ProviderDriverKind>) =>
      withCapturedRequirements(handlePeerSyncRequest(sourceEnvironmentId, drivers)),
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
