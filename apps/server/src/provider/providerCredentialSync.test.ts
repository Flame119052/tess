// oxlint-disable effecttsgo/node-builtin-import -- temp-home fixtures use node fs directly.
import { describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  ServerSettingsError,
  EnvironmentId,
  type ExecutionEnvironmentCapabilities,
  type ExecutionEnvironmentDescriptor,
  PROVIDER_SYNC_PEER_APPLY_PATH,
  PROVIDER_SYNC_PEER_GATHER_PATH,
  PROVIDER_SYNC_PEER_PREPARE_PATH,
  PROVIDER_SYNC_PEER_REQUEST_INSTANCE_PATH,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstanceConfig,
  type PeerLink,
  PeerLinkError,
  type ServerProvider,
  type ProviderSyncDeliveryItem,
  type PeerLinkSummary,
  ProviderSyncEnvelope,
  type ProviderSignInSource,
  type ProviderSyncPayload,
  type ServerSettings,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import { noLinks } from "../peer/PeerLinks.testkit.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import { mapSettingsSecretValues, SECRET_REDACTED } from "../settingsSecrets.ts";
import { managedPeerCliPlatformKey } from "./managedPeerCli.ts";
import { providerSyncEntryFor } from "./providerCredentialMap.ts";
import * as ProviderCredentialSyncService from "./ProviderCredentialSyncService.ts";
import * as ProviderInstallation from "./providerInstallation.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";
import {
  applyProviderCredentials,
  canSyncCredentialsToPeer,
  credentialDigest,
  credentialWatchTargets,
  decodeProviderSyncProvenance,
  decryptProviderSyncPayload,
  detectProviderBinary,
  emptyProviderSyncProvenance,
  encryptProviderSyncPayload,
  ensureProviderBinary,
  isUsableCredential,
  keychainWriteCommand,
  localCredentialChangedAtMs,
  makeProviderPushLedger,
  makeProviderRefusalLedger,
  makeProviderSyncReceiver,
  makeNodeProviderCredentialFs,
  ProviderCredentialFileSystem,
  providerBinaryCandidateDirs,
  parseKeychainModifiedAtMs,
  partitionSyncKeychainEntries,
  providerSecretSlotInstanceId,
  readProviderCredentials,
  recordProviderSyncProvenance,
  removeSyncedCredentials,
  removeSyncedCredentialsDetailed,
  secretConfigSkeleton,
  shouldApplyIncomingCredential,
  shouldEnsureInstalledOnPeer,
  staleProviderSyncDrivers,
  CREDENTIAL_STORE_SERVICE_PREFIX,
  SETTINGS_SECRET_SERVICE_PREFIX,
  type KeychainAccess,
  type ProviderSyncPaths,
} from "./providerCredentialSync.ts";

const SECRET = "sk-test-secret-value-12345";
const fs = makeNodeProviderCredentialFs("linux");
const FIXED_NOW = 1_700_000_000_000;
const SECRET_BASE64 = Buffer.from(SECRET, "utf8").toString("base64");
const decodeProviderSyncEnvelope = Schema.decodeUnknownSync(ProviderSyncEnvelope);

const tempDir = (): string => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "provider-sync-"));

const cleanup = (dir: string): void => {
  NodeFS.rmSync(dir, { recursive: true, force: true });
};

const writeExecutable = (path: string): void => {
  NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
  NodeFS.writeFileSync(path, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
};

type TestPaths = ProviderSyncPaths & { readonly pathEnv?: string };

const pathsFor = (root: string, overrides: Partial<TestPaths> = {}): TestPaths => ({
  homeDir: NodePath.join(root, "home"),
  baseDir: NodePath.join(root, "t3"),
  platform: "linux",
  username: "krish",
  env: {},
  ...overrides,
});

const codexAuth = (token: string) => JSON.stringify({ tokens: { access_token: token } });

/** Only executables under the test root count, so a CLI installed on this machine never leaks in. */
const rootedFs = (root: string): typeof fs => ({
  ...fs,
  isExecutableFile: (path) => path.startsWith(root) && fs.isExecutableFile(path),
  hasExecutableUnder: (dir, names) => dir.startsWith(root) && fs.hasExecutableUnder(dir, names),
});

const noKeychain: KeychainAccess = {
  read: () => ({ status: "missing" }),
  write: () => false,
  remove: () => false,
};

const testCapabilities = {
  repositoryIdentity: true,
  mcpModeLimitHeader: true,
  linkFence: true,
} satisfies ExecutionEnvironmentCapabilities;

const receiverDescriptor = {
  environmentId: EnvironmentId.make("receiver"),
  label: "receiver",
  platform: { os: "linux", arch: "x64" },
  serverVersion: "0.0.0-test",
  capabilities: testCapabilities,
} satisfies ExecutionEnvironmentDescriptor;

const exactInstancePrepareResponse = (receiver: ReturnType<typeof makeProviderSyncReceiver>) => ({
  ...receiver.prepareResponse,
  exactInstanceIdentity: true,
});

const peerLinkFixture = (
  environmentId: string,
  options: {
    readonly access?: PeerLink["access"];
    readonly status?: PeerLinkSummary["status"];
    readonly providerLoginSync?: boolean;
  } = {},
): { readonly stored: PeerLink; readonly summary: PeerLinkSummary } => {
  const expired = options.status === "expired";
  const stored: PeerLink = {
    environmentId: EnvironmentId.make(environmentId),
    label: environmentId,
    urls: [`http://${environmentId}.test`],
    access: options.access ?? "full-access",
    linkedAt: DateTime.makeUnsafe(
      expired ? "1969-12-31T00:00:00.000Z" : "2026-01-01T00:00:00.000Z",
    ),
    expiresAt: DateTime.makeUnsafe(
      expired ? "1960-01-02T00:00:00.000Z" : "2100-01-01T00:00:00.000Z",
    ),
    lastReachedAt: null,
    lastError: null,
    ...(options.providerLoginSync === undefined
      ? {}
      : { providerLoginSync: options.providerLoginSync }),
  };
  return {
    stored,
    summary: { ...stored, status: options.status ?? "reachable" },
  };
};

interface ProviderSyncSeenRequest {
  readonly origin: string;
  readonly path: string;
  readonly file?: string;
  readonly body: unknown;
}

const makeProviderSyncServiceHarness = (input: {
  readonly links: ReadonlyArray<{ readonly stored: PeerLink; readonly summary: PeerLinkSummary }>;
  readonly answer: (
    request: ProviderSyncSeenRequest,
    context: { readonly settingsRef: Ref.Ref<ServerSettings> },
  ) => Effect.Effect<Response>;
  readonly homeDir?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly secretStoreValues?: Readonly<Record<string, string>>;
  readonly failSecretRemoves?: ReadonlyArray<string>;
  readonly failSecretGets?: ReadonlyArray<string>;
  readonly initialSettings?: ServerSettings;
  readonly afterSettingsRead?: (current: ServerSettings) => ServerSettings;
  readonly persistedSettings?: boolean;
  readonly failSettings?: boolean;
  readonly stateBaseDir?: string;
  readonly environmentId?: string;
  readonly providerRegistry?: Layer.Layer<ProviderRegistry.ProviderRegistry>;
  readonly providerInstallation?: Layer.Layer<ProviderInstallation.ProviderInstallation>;
  /** What a linked machine offers this machine's gather; empty when a test only tests pushes. */
  readonly gather?: (request: ProviderSyncSeenRequest) => Response;
}) =>
  Effect.gen(function* () {
    const initialLinkListRead = yield* Deferred.make<boolean>();
    const linksRef = yield* Ref.make(input.links);
    const resolveFailuresRef = yield* Ref.make<ReadonlyMap<string, "unreachable" | "expired">>(
      new Map(),
    );
    const settingsRef = yield* Ref.make<ServerSettings>(
      input.initialSettings ?? { ...DEFAULT_SERVER_SETTINGS },
    );
    const requests = yield* Ref.make<ReadonlyArray<ProviderSyncSeenRequest>>([]);
    const secretsRef = yield* Ref.make(
      new Map<string, Uint8Array>(
        Object.entries(input.secretStoreValues ?? {}).map(
          ([name, value]) => [name, new TextEncoder().encode(value)] as const,
        ),
      ),
    );
    const settingsRefreshCount = yield* Ref.make(0);

    const settingsBase = yield* ServerSettingsService.ServerSettingsService.pipe(
      Effect.provide(ServerSettingsService.layerTest()),
    );
    const settingsLayer = Layer.succeed(ServerSettingsService.ServerSettingsService, {
      ...settingsBase,
      getSettings:
        input.failSettings === true
          ? Effect.fail(
              new ServerSettingsError({
                settingsPath: "<memory>",
                operation: "read-file",
                cause: new Error("settings unavailable"),
              }),
            )
          : Ref.modify(settingsRef, (current) => [
              current,
              input.afterSettingsRead?.(current) ?? current,
            ]),
      refreshSettingsSecrets: Ref.update(settingsRefreshCount, (count) => count + 1),
      updateProviderInstance: (mutation) =>
        Ref.modify(settingsRef, (current) => {
          const next = ServerSettingsService.applyProviderInstanceMutation(current, mutation);
          return [next, next];
        }),
    });
    const listReads = yield* Ref.make(0);
    const peerLinksLayer = Layer.succeed(PeerLinks.PeerLinks, {
      ...noLinks,
      names: Ref.get(linksRef).pipe(
        Effect.map((links) =>
          links.map(({ stored }) => ({ environmentId: stored.environmentId, label: stored.label })),
        ),
      ),
      list: Ref.get(linksRef).pipe(
        Effect.tap(() => Ref.update(listReads, (value) => value + 1)),
        Effect.tap(() => Deferred.succeed(initialLinkListRead, true).pipe(Effect.ignore)),
        Effect.map((links) => links.map(({ summary }) => summary)),
      ),
      get: (environmentId) =>
        Ref.get(linksRef).pipe(
          Effect.map((links) =>
            Option.fromNullishOr(
              links.find(({ stored }) => stored.environmentId === environmentId)?.stored,
            ),
          ),
        ),
      resolve: (environmentId) =>
        Effect.gen(function* () {
          const failure = (yield* Ref.get(resolveFailuresRef)).get(String(environmentId));
          if (failure !== undefined) {
            return yield* new PeerLinkError({
              reason: failure,
              message: `${environmentId} ${failure}`,
            });
          }
          const links = yield* Ref.get(linksRef);
          const found = links.find(({ stored }) => stored.environmentId === environmentId);
          if (found === undefined) {
            return yield* Effect.die(new Error("unexpected peer resolution"));
          }
          return {
            link: found.stored,
            url: found.stored.urls[0] ?? `http://${String(environmentId)}.test`,
            token: `token-${String(environmentId)}`,
            capabilities: testCapabilities,
          };
        }),
    });
    const secretStoreLayer = Layer.succeed(ServerSecretStore.ServerSecretStore, {
      get: (name) =>
        input.failSecretGets?.includes(name) === true
          ? Effect.fail(
              new ServerSecretStore.SecretStoreReadError({
                resource: name,
                cause: new Error("simulated secret read failure"),
              }),
            )
          : Ref.get(secretsRef).pipe(
              Effect.map((secrets) =>
                input.secretStoreValues === undefined && !secrets.has(name)
                  ? Option.some(new TextEncoder().encode(SECRET))
                  : Option.fromNullishOr(secrets.get(name)),
              ),
            ),
      set: (name, value) => Ref.update(secretsRef, (secrets) => new Map(secrets).set(name, value)),
      create: (name, value) =>
        Ref.update(secretsRef, (secrets) => new Map(secrets).set(name, value)),
      getOrCreateRandom: () => Effect.die(new Error("unexpected random secret")),
      remove: (name) =>
        input.failSecretRemoves?.includes(name) === true
          ? Effect.fail(
              new ServerSecretStore.SecretStoreRemoveError({
                resource: name,
                cause: new Error("simulated secret removal failure"),
              }),
            )
          : Ref.update(secretsRef, (secrets) => {
              const next = new Map(secrets);
              next.delete(name);
              return next;
            }),
    });
    const environmentId = EnvironmentId.make(input.environmentId ?? "receiver");
    const environmentLayer = Layer.succeed(ServerEnvironment.ServerEnvironment, {
      getEnvironmentId: Effect.succeed(environmentId),
      getDescriptor: Effect.succeed({
        ...receiverDescriptor,
        environmentId,
        label: input.environmentId ?? "receiver",
      }),
    });
    const requestRedirectPolicies: Array<string | undefined> = [];
    const http = HttpClient.make((request, _url, _signal, fiber) =>
      Effect.gen(function* () {
        requestRedirectPolicies.push(
          Context.getOrUndefined(fiber.context, FetchHttpClient.RequestInit)?.redirect,
        );
        const url = new URL(request.url);
        const body =
          request.body._tag === "Uint8Array"
            ? JSON.parse(new TextDecoder().decode(request.body.body))
            : undefined;
        const seen: ProviderSyncSeenRequest = {
          origin: url.origin,
          path: url.pathname,
          ...(url.searchParams.has("file") ? { file: url.searchParams.get("file")! } : {}),
          body,
        };
        yield* Ref.update(requests, (current) => [...current, seen]);
        const webResponse =
          seen.path !== PROVIDER_SYNC_PEER_GATHER_PATH
            ? yield* input.answer(seen, { settingsRef })
            : (input.gather?.(seen) ?? Response.json({ instances: [] }));
        return HttpClientResponse.fromWeb(request, webResponse);
      }),
    );

    return {
      initialLinkListRead,
      listReads,
      linksRef,
      resolveFailuresRef,
      settingsRef,
      requests,
      requestRedirectPolicies,
      secretsRef,
      settingsRefreshCount,
      layer: ProviderCredentialSyncService.layer.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            input.persistedSettings
              ? ServerSettingsService.layer.pipe(
                  Layer.provideMerge(ServerSecretStore.layer),
                  Layer.provide(ManagedPolicy.layerTest()),
                  Layer.provide(Layer.fresh(SqlitePersistence.layerMemory)),
                )
              : Layer.mergeAll(settingsLayer, secretStoreLayer),
            peerLinksLayer,
            environmentLayer,
            Layer.succeed(HostProcess.Platform, "linux"),
            Layer.succeed(
              HostProcess.HomeDirectory,
              input.homeDir ?? NodePath.join(NodeOS.tmpdir(), "t3-provider-sync-missing-home"),
            ),
            Layer.succeed(HostProcess.Username, "sync-user"),
            Layer.succeed(HostProcess.Environment, input.env ?? {}),
            // Only executables inside the test root answer, so a CLI installed on the host
            // running these tests never changes what the machine under test finds.
            ...(input.homeDir === undefined
              ? []
              : [
                  Layer.succeed(
                    ProviderCredentialFileSystem,
                    rootedFs(NodePath.dirname(input.homeDir)),
                  ),
                ]),
            Layer.succeed(HttpClient.HttpClient, http),
            ...(input.providerRegistry === undefined ? [] : [input.providerRegistry]),
            ...(input.providerInstallation === undefined ? [] : [input.providerInstallation]),
          ),
        ),
        Layer.provideMerge(
          ServerConfig.layerTest(
            process.cwd(),
            input.stateBaseDir ?? { prefix: "t3-provider-sync-service-" },
          ),
        ),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    };
  });

const buildProviderSyncService = (
  harness: Effect.Success<ReturnType<typeof makeProviderSyncServiceHarness>>,
) =>
  Layer.build(harness.layer).pipe(
    Effect.map((context) =>
      Context.get(context, ProviderCredentialSyncService.ProviderCredentialSync),
    ),
  );

const writeCredential = (path: string, contents: string, mtimeMs?: number): void => {
  NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
  NodeFS.writeFileSync(path, contents, { mode: 0o600 });
  if (mtimeMs !== undefined) {
    NodeFS.utimesSync(path, mtimeMs / 1_000, mtimeMs / 1_000);
  }
};

describe("provider binary detection", () => {
  it.effect("finds an installed CLI in ~/.local/bin and never reinstalls over it", () =>
    Effect.gen(function* () {
      const root = tempDir();
      try {
        const paths = pathsFor(root);
        writeExecutable(NodePath.join(paths.homeDir, ".local/bin", "codex"));
        const entry = providerSyncEntryFor("codex");
        const detection = detectProviderBinary(entry, paths, fs);
        expect(detection.found).toContain(".local/bin");
        let installs = 0;
        const ensured = yield* ensureProviderBinary({
          entry,
          detection: paths,
          fs,
          install: Effect.sync(() => {
            installs += 1;
            return true;
          }),
        });
        expect(ensured.installedBefore).toBe(true);
        expect(ensured.installAttempted).toBe(false);
        expect(installs).toBe(0);
      } finally {
        cleanup(root);
      }
    }),
  );

  it("finds a CLI on PATH, in pnpm/bun global dirs, and in Tess's own tools dir", () => {
    const root = tempDir();
    try {
      const entry = providerSyncEntryFor("codex");
      const binDir = NodePath.join(root, "custom-bin");
      writeExecutable(NodePath.join(binDir, "codex"));
      expect(
        detectProviderBinary(entry, pathsFor(root, { pathEnv: binDir }), rootedFs(root)).found,
      ).toBe(NodePath.join(binDir, "codex"));

      const pnpmHome = NodePath.join(root, "pnpm-home");
      writeExecutable(NodePath.join(pnpmHome, "codex"));
      expect(
        detectProviderBinary(
          entry,
          pathsFor(root, { env: { PNPM_HOME: pnpmHome } }),
          rootedFs(root),
        ).found,
      ).toBe(NodePath.join(pnpmHome, "codex"));

      const bunHome = NodePath.join(root, ".bun");
      writeExecutable(NodePath.join(bunHome, "bin", "codex"));
      expect(detectProviderBinary(entry, pathsFor(root, {}), rootedFs(root)).found).toBeNull();
      expect(
        detectProviderBinary(
          entry,
          pathsFor(root, { env: { BUN_INSTALL: bunHome } }),
          rootedFs(root),
        ).found,
      ).toBe(NodePath.join(bunHome, "bin", "codex"));

      const paths = pathsFor(root);
      writeExecutable(NodePath.join(paths.baseDir, "tools", "codex", "versions", "1.0.0", "codex"));
      expect(detectProviderBinary(entry, paths, rootedFs(root)).found).toContain(
        NodePath.join("tools", "codex"),
      );
    } finally {
      cleanup(root);
    }
  });

  it("checks the configured binaryPath and lists Homebrew and bun candidate dirs", () => {
    const root = tempDir();
    try {
      const custom = NodePath.join(root, "elsewhere", "my-codex");
      writeExecutable(custom);
      const entry = providerSyncEntryFor("codex");
      expect(detectProviderBinary(entry, { ...pathsFor(root), binaryPath: custom }, fs).found).toBe(
        custom,
      );

      const darwinDirs = providerBinaryCandidateDirs(entry, pathsFor(root, { platform: "darwin" }));
      expect(darwinDirs).toContain("/opt/homebrew/bin");
      expect(darwinDirs).toContain(NodePath.join(root, "home", ".bun", "bin"));
      expect(darwinDirs).toContain(NodePath.join(root, "home", ".local", "bin"));
    } finally {
      cleanup(root);
    }
  });

  it.effect("runs the installer exactly once when the CLI is truly missing", () =>
    Effect.gen(function* () {
      const root = tempDir();
      try {
        const paths = pathsFor(root);
        const entry = providerSyncEntryFor("codex");
        expect(detectProviderBinary(entry, paths, rootedFs(root)).found).toBeNull();
        let installs = 0;
        const ensured = yield* ensureProviderBinary({
          entry,
          detection: paths,
          fs: rootedFs(root),
          install: Effect.sync(() => {
            installs += 1;
            writeExecutable(NodePath.join(paths.homeDir, ".local", "bin", "codex"));
            return true;
          }),
        });
        expect(installs).toBe(1);
        expect(ensured.installAttempted).toBe(true);
        expect(ensured.installedAfter).toBe(true);
      } finally {
        cleanup(root);
      }
    }),
  );
});

describe("provider refusal history", () => {
  it("persists only hashes and clears just the delivered destination and account", () => {
    const root = tempDir();
    try {
      const file = NodePath.join(root, "provider-sync-refusals.json");
      const initial = makeProviderRefusalLedger(root, fs);
      expect(initial.record("studio", [], ["cursor:work"])).toBe(true);
      expect(NodeFS.existsSync(file)).toBe(false);
      initial.record("studio", ["cursor:work", "cursor:personal"], []);
      initial.record("office", ["cursor:work"], []);
      const stored = NodeFS.readFileSync(file, "utf8");
      expect(stored).toMatch(/^\["[0-9a-f]{64}","[0-9a-f]{64}","[0-9a-f]{64}"\]$/);
      const restored = makeProviderRefusalLedger(root, fs);
      expect(restored.has("studio", "cursor:work")).toBe(true);
      expect(restored.has("office", "cursor:personal")).toBe(false);
      restored.record("studio", [], ["cursor:work"]);
      const next = makeProviderRefusalLedger(root, fs);
      expect(next.has("studio", "cursor:work")).toBe(false);
      expect(next.has("studio", "cursor:personal")).toBe(true);
      expect(next.has("office", "cursor:work")).toBe(true);
    } finally {
      cleanup(root);
    }
  });

  it("checks first when history is unreadable or corrupt and leaves that history untouched", () => {
    const root = tempDir();
    try {
      const file = NodePath.join(root, "provider-sync-refusals.json");
      writeCredential(file, '["incomplete"]');
      const ledger = makeProviderRefusalLedger(root, fs);
      expect(ledger.has("studio", "cursor:work")).toBe(true);
      ledger.record("studio", [], ["cursor:work"]);
      expect(NodeFS.readFileSync(file, "utf8")).toBe('["incomplete"]');
      const unavailable = makeProviderRefusalLedger(root, {
        ...fs,
        readFile: () => ({ status: "unreadable" }),
      });
      expect(unavailable.has("office", "codex:personal")).toBe(true);
    } finally {
      cleanup(root);
    }
  });

  it("checks every subsequent offer if the history could not be saved", () => {
    const ledger = makeProviderRefusalLedger("unused", {
      ...fs,
      readFile: () => ({ status: "missing" }),
      writeFile0600: () => {
        throw new Error("disk unavailable");
      },
    });
    expect(ledger.record("studio", ["cursor:work"], [])).toBe(false);
    expect(ledger.has("studio", "cursor:work")).toBe(true);
    expect(ledger.has("other", "codex:personal")).toBe(true);
  });
});

describe("provider credential copy", () => {
  it("compares a Mistral key before attempting to edit unrelated local settings", () => {
    const root = tempDir();
    try {
      const entry = providerSyncEntryFor("mistral");
      const paths = pathsFor(root);
      const file = NodePath.join(paths.homeDir, ".vibe", ".env");
      const mixed = "MISTRAL_API_KEY=local\nOTHER=`literal`\n";
      writeCredential(file, mixed, 2000);
      const template = readProviderCredentials(entry, paths, fs, noKeychain, undefined).files[0]!;
      const offer = (value: string, updatedAtMs: number) =>
        applyProviderCredentials({
          entry,
          credentials: {
            driver: ProviderDriverKind.make("mistral"),
            files: [
              {
                ...template,
                updatedAtMs,
                bytesBase64: Buffer.from(`MISTRAL_API_KEY=${value}\n`).toString("base64"),
              },
            ],
            keychain: [],
          },
          paths,
          fs,
          keychain: noKeychain,
          synced: undefined,
        });
      expect(offer("local", 3000)).toMatchObject({
        unchanged: [file],
        rejectedFiles: [],
        written: [],
      });
      expect(offer("remote", 1000)).toMatchObject({
        skippedNewerLocalFiles: [file],
        rejectedFiles: [],
        written: [],
      });
      expect(offer("remote", 3000)).toMatchObject({ rejectedFiles: [file], written: [] });
      expect(NodeFS.readFileSync(file, "utf8")).toBe(mixed);
      expect(NodeFS.statSync(file).mtimeMs).toBe(2000);
    } finally {
      cleanup(root);
    }
  });

  it("overwrites a newer local sign-in only when another account held it", () => {
    const root = tempDir();
    try {
      const entry = providerSyncEntryFor("mistral");
      const paths = pathsFor(root);
      const local = NodePath.join(paths.homeDir, ".vibe", ".env");
      writeCredential(local, "MISTRAL_API_KEY=other-account\n", 3000);
      const snapshot = readProviderCredentials(entry, paths, fs, noKeychain, undefined);
      const template = snapshot.files[0]!;
      const offer = (replaceLocal: boolean) =>
        applyProviderCredentials({
          entry,
          credentials: {
            driver: ProviderDriverKind.make("mistral"),
            files: [
              {
                ...template,
                updatedAtMs: 1000,
                bytesBase64: Buffer.from("MISTRAL_API_KEY=source-account\n").toString("base64"),
              },
            ],
            keychain: [],
          },
          paths,
          fs,
          keychain: noKeychain,
          synced: undefined,
          replaceLocal,
        });
      expect(offer(false)).toMatchObject({
        skippedNewerLocalFiles: [local],
        replacedLocal: [],
        appliedFiles: [],
      });
      expect(offer(true)).toMatchObject({ appliedFiles: [local], replacedLocal: [local] });
      expect(NodeFS.readFileSync(local, "utf8")).toBe("MISTRAL_API_KEY=source-account\n");
    } finally {
      cleanup(root);
    }
  });

  it("shares only the Mistral sign-in and never removes other settings", () => {
    const source = tempDir();
    const target = tempDir();
    try {
      const entry = providerSyncEntryFor("mistral");
      const paths = pathsFor(target);
      const local = NodePath.join(paths.homeDir, ".vibe", ".env");
      const sourceFile = NodePath.join(pathsFor(source).homeDir, ".vibe", ".env");
      const retained = "# keep here\r\nLOCAL_OPTION=enabled\r\n";
      writeCredential(local, retained);
      writeCredential(
        sourceFile,
        "# source only\nMISTRAL_API_KEY='fake-mistral'\nUNRELATED=private\n",
      );
      const snapshot = readProviderCredentials(entry, pathsFor(source), fs, noKeychain, undefined);
      const file = snapshot.files[0]!;
      expect(Buffer.from(file.bytesBase64, "base64").toString("utf8")).toBe(
        "MISTRAL_API_KEY=fake-mistral\n",
      );
      const apply = (content: string) =>
        applyProviderCredentials({
          entry,
          credentials: {
            driver: ProviderDriverKind.make("mistral"),
            files: [{ ...file, bytesBase64: Buffer.from(content).toString("base64") }],
            keychain: [],
          },
          paths,
          fs,
          keychain: noKeychain,
          synced: undefined,
        });
      const result = apply("MISTRAL_API_KEY=fake-mistral\nOTHER_SOURCE=private\n");
      expect(result.appliedFiles).toEqual([local]);
      expect(NodeFS.readFileSync(local, "utf8")).toBe(
        retained + "MISTRAL_API_KEY=fake-mistral\r\n",
      );
      expect(apply("MISTRAL_API_KEY=fake-mistral\n").unchanged).toEqual([local]);
      NodeFS.appendFileSync(local, "LATER=local\r\n");
      expect(
        removeSyncedCredentials({ records: result.written, fs, keychain: noKeychain }),
      ).toEqual([local]);
      expect(NodeFS.readFileSync(local, "utf8")).toBe(retained + "LATER=local\r\n");

      const another = apply("MISTRAL_API_KEY=another\n");
      expect(another.written).toHaveLength(1);
      writeCredential(local, "MISTRAL_API_KEY=changed-on-worker\n");
      expect(
        removeSyncedCredentials({ records: another.written, fs, keychain: noKeychain }),
      ).toEqual([]);
      expect(NodeFS.readFileSync(local, "utf8")).toBe("MISTRAL_API_KEY=changed-on-worker\n");
      const ambiguous = "MISTRAL_API_KEY=a\nMISTRAL_API_KEY=b\n";
      writeCredential(local, ambiguous);
      expect(apply("MISTRAL_API_KEY=unsafe\n").rejectedFiles).toEqual([local]);
      expect(NodeFS.readFileSync(local, "utf8")).toBe(ambiguous);
      const localExpression = 'MISTRAL_API_KEY="literal#custom"\n';
      writeCredential(local, localExpression);
      expect(apply("MISTRAL_API_KEY=unsafe\n").rejectedFiles).toEqual([local]);
      expect(NodeFS.readFileSync(local, "utf8")).toBe(localExpression);
      writeCredential(local, "MISTRAL_API_KEY=\n");
      expect(apply("MISTRAL_API_KEY=first\n").appliedFiles).toEqual([local]);
    } finally {
      cleanup(source);
      cleanup(target);
    }
  });

  it("stamps a Mistral key by its own change time when unrelated Vibe settings change", () => {
    const root = tempDir();
    try {
      const entry = providerSyncEntryFor("mistral");
      const paths = { ...pathsFor(root), stateDir: NodePath.join(root, "state") };
      const file = NodePath.join(paths.homeDir, ".vibe", ".env");
      writeCredential(file, "MISTRAL_API_KEY=source-key\nOTHER=first\n", 1_000);
      const first = readProviderCredentials(entry, paths, fs, noKeychain, undefined);
      expect(first.files[0]?.updatedAtMs).toBe(1_000);

      writeCredential(file, "MISTRAL_API_KEY=source-key\nOTHER=edited\n", 5_000);
      const reread = readProviderCredentials(entry, paths, fs, noKeychain, undefined);
      expect(Buffer.from(reread.files[0]!.bytesBase64, "base64").toString("utf8")).toBe(
        "MISTRAL_API_KEY=source-key\n",
      );
      expect(reread.files[0]?.updatedAtMs).toBe(1_000);

      const cacheFile = NodePath.join(paths.stateDir, "provider-credential-key-times.json");
      expect(NodeFS.statSync(cacheFile).mode & 0o777).toBe(0o600);
      const cacheText = NodeFS.readFileSync(cacheFile, "utf8");
      expect(cacheText).not.toContain("source-key");
      expect(cacheText).not.toContain("OTHER");

      writeCredential(file, "MISTRAL_API_KEY=real-change\nOTHER=edited\n", 6_000);
      const changed = readProviderCredentials(entry, paths, fs, noKeychain, undefined);
      expect(changed.files[0]?.updatedAtMs).toBe(6_000);

      writeCredential(file, "MISTRAL_API_KEY=source-key\nOTHER=edited\n", 7_000);
      const rolledBack = readProviderCredentials(entry, paths, fs, noKeychain, [
        {
          location: { kind: "file", path: file, field: "MISTRAL_API_KEY" },
          digest: credentialDigest(Buffer.from("MISTRAL_API_KEY=source-key\n")),
          updatedAtMs: 1_000,
        },
      ]);
      expect(rolledBack.files[0]?.updatedAtMs).toBe(7_000);
    } finally {
      cleanup(root);
    }
  });

  it("uses the Mistral key time instead of the Vibe file time when applying credentials", () => {
    const observedRoot = tempDir();
    const provenanceRoot = tempDir();
    const legacyRoot = tempDir();
    try {
      const entry = providerSyncEntryFor("mistral");
      const offerTo = (
        targetPaths: ProviderSyncPaths,
        value: string,
        updatedAtMs: number,
        synced?: Parameters<typeof applyProviderCredentials>[0]["synced"],
      ) =>
        applyProviderCredentials({
          entry,
          credentials: {
            driver: ProviderDriverKind.make("mistral"),
            files: [
              {
                relativePath: ".env",
                bytesBase64: Buffer.from(`MISTRAL_API_KEY=${value}\n`).toString("base64"),
                updatedAtMs,
              },
            ],
            keychain: [],
          },
          paths: targetPaths,
          fs,
          keychain: noKeychain,
          synced,
        });

      const observedPaths = {
        ...pathsFor(observedRoot),
        stateDir: NodePath.join(observedRoot, "state"),
      };
      const observedFile = NodePath.join(observedPaths.homeDir, ".vibe", ".env");
      writeCredential(observedFile, "MISTRAL_API_KEY=local-key\nOTHER=keep\n", 1_000);
      readProviderCredentials(entry, observedPaths, fs, noKeychain, undefined);
      writeCredential(observedFile, "MISTRAL_API_KEY=local-key\nOTHER=edited\n", 5_000);
      const applied = offerTo(observedPaths, "remote-key", 2_000);
      expect(applied.appliedFiles).toEqual([observedFile]);
      expect(NodeFS.readFileSync(observedFile, "utf8")).toBe(
        "MISTRAL_API_KEY=remote-key\nOTHER=edited\n",
      );

      writeCredential(observedFile, "MISTRAL_API_KEY=real-local-edit\nOTHER=edited\n", 6_000);
      readProviderCredentials(entry, observedPaths, fs, noKeychain, undefined);
      const skipped = offerTo(observedPaths, "older-remote", 2_000);
      expect(skipped.skippedNewerLocalFiles).toEqual([observedFile]);
      expect(NodeFS.readFileSync(observedFile, "utf8")).toBe(
        "MISTRAL_API_KEY=real-local-edit\nOTHER=edited\n",
      );

      const provenanceWritePaths = {
        ...pathsFor(provenanceRoot),
        stateDir: NodePath.join(provenanceRoot, "state-write"),
      };
      const provenanceReadPaths = {
        ...pathsFor(provenanceRoot),
        stateDir: NodePath.join(provenanceRoot, "state-read"),
      };
      const provenanceFile = NodePath.join(provenanceWritePaths.homeDir, ".vibe", ".env");
      const original = offerTo(provenanceWritePaths, "provenance-key", 1_000);
      expect(original.written[0]?.location).toMatchObject({
        kind: "file",
        path: provenanceFile,
        field: "MISTRAL_API_KEY",
      });
      writeCredential(provenanceFile, "MISTRAL_API_KEY=provenance-key\nOTHER=local\n", 5_000);
      const newer = offerTo(provenanceReadPaths, "newer-remote", 2_000, original.written);
      expect(newer.appliedFiles).toEqual([provenanceFile]);

      const legacyPaths = {
        ...pathsFor(legacyRoot),
        stateDir: NodePath.join(legacyRoot, "state"),
      };
      const legacyFile = NodePath.join(legacyPaths.homeDir, ".vibe", ".env");
      writeCredential(legacyFile, "MISTRAL_API_KEY=legacy-local\nOTHER=edited\n", 5_000);
      const legacy = offerTo(legacyPaths, "newer-remote", 2_000, [
        {
          location: { kind: "file", path: legacyFile },
          digest: credentialDigest(Buffer.from("MISTRAL_API_KEY=legacy-local\n")),
          updatedAtMs: 1_000,
        },
      ]);
      expect(legacy.skippedNewerLocalFiles).toEqual([legacyFile]);
      expect(NodeFS.readFileSync(legacyFile, "utf8")).toBe(
        "MISTRAL_API_KEY=legacy-local\nOTHER=edited\n",
      );
    } finally {
      cleanup(observedRoot);
      cleanup(provenanceRoot);
      cleanup(legacyRoot);
    }
  });

  it("copies Codex auth.json between temp homes at 0600", () => {
    const source = tempDir();
    const target = tempDir();
    try {
      const entry = providerSyncEntryFor("codex");
      const sourcePaths = pathsFor(source);
      const targetPaths = pathsFor(target);
      writeCredential(
        NodePath.join(sourcePaths.homeDir, ".codex", "auth.json"),
        JSON.stringify({ tokens: { access_token: SECRET } }),
      );
      const snapshot = readProviderCredentials(entry, sourcePaths, fs, noKeychain, undefined);
      expect(snapshot.files).toHaveLength(1);
      const outcome = applyProviderCredentials({
        entry,
        credentials: { driver: ProviderDriverKind.make("codex"), ...snapshot },
        paths: targetPaths,
        fs: fs,
        keychain: noKeychain,
        synced: undefined,
      });
      const targetFile = NodePath.join(targetPaths.homeDir, ".codex", "auth.json");
      expect(outcome.appliedFiles).toEqual([targetFile]);
      expect(NodeFS.readFileSync(targetFile, "utf8")).toContain(SECRET);
      expect(NodeFS.statSync(targetFile).mode & 0o777).toBe(0o600);
    } finally {
      cleanup(source);
      cleanup(target);
    }
  });

  it("copies OpenCode auth.json honoring each machine's XDG_DATA_HOME", () => {
    const source = tempDir();
    const target = tempDir();
    try {
      const entry = providerSyncEntryFor("opencode");
      const sourceData = NodePath.join(source, "xdg-data");
      const targetData = NodePath.join(target, "xdg-data");
      const sourcePaths = pathsFor(source, { env: { XDG_DATA_HOME: sourceData } });
      const targetPaths = pathsFor(target, { env: { XDG_DATA_HOME: targetData } });
      writeCredential(
        NodePath.join(sourceData, "opencode", "auth.json"),
        JSON.stringify({ opencode: { key: SECRET } }),
      );
      const snapshot = readProviderCredentials(entry, sourcePaths, fs, noKeychain, undefined);
      const outcome = applyProviderCredentials({
        entry,
        credentials: { driver: ProviderDriverKind.make("opencode"), ...snapshot },
        paths: targetPaths,
        fs: fs,
        keychain: noKeychain,
        synced: undefined,
      });
      const targetFile = NodePath.join(targetData, "opencode", "auth.json");
      expect(outcome.appliedFiles).toEqual([targetFile]);
      expect(NodeFS.readFileSync(targetFile, "utf8")).toContain(SECRET);
    } finally {
      cleanup(source);
      cleanup(target);
    }
  });

  it("tells a Keychain refusal apart from a file that could not be written", () => {
    const target = tempDir();
    try {
      const entry = providerSyncEntryFor("claudeAgent");
      const credential = JSON.stringify({ claudeAiOauth: { accessToken: SECRET } });
      const lockedKeychain: KeychainAccess = {
        read: () => ({ status: "missing" }),
        write: () => false,
        remove: () => false,
      };
      const outcome = applyProviderCredentials({
        entry,
        credentials: {
          driver: ProviderDriverKind.make("claudeAgent"),
          files: [],
          keychain: [
            {
              service: "Claude Code-credentials",
              account: "local-user",
              valueBase64: Buffer.from(credential, "utf8").toString("base64"),
              updatedAtMs: FIXED_NOW,
            },
          ],
        },
        paths: pathsFor(target, { platform: "darwin", username: "local-user" }),
        fs,
        keychain: lockedKeychain,
        synced: undefined,
      });
      expect(outcome.rejectedKeychain).toEqual(["Claude Code-credentials:local-user"]);
      expect(outcome.rejectedFiles).toEqual(["Claude Code-credentials:local-user"]);

      const unsafePath = applyProviderCredentials({
        entry,
        credentials: {
          driver: ProviderDriverKind.make("claudeAgent"),
          files: [{ relativePath: "../outside.json", bytesBase64: "e30=", updatedAtMs: FIXED_NOW }],
          keychain: [],
        },
        paths: pathsFor(target),
        fs,
        keychain: lockedKeychain,
        synced: undefined,
      });
      expect(unsafePath.rejectedFiles).toEqual(["../outside.json"]);
      expect(unsafePath.rejectedKeychain).toEqual([]);
    } finally {
      cleanup(target);
    }
  });

  it("carries a macOS Keychain credential to a Linux file and back", () => {
    const source = tempDir();
    const target = tempDir();
    try {
      const entry = providerSyncEntryFor("claudeAgent");
      const credential = JSON.stringify({ claudeAiOauth: { accessToken: SECRET } });
      const macKeychain: KeychainAccess = {
        read: (service, account) =>
          service === "Claude Code-credentials" && account === "krish"
            ? { status: "found" as const, item: { value: credential, modifiedAtMs: 1_000 } }
            : { status: "missing" as const },
        write: () => false,
        remove: () => false,
      };
      const macPaths = pathsFor(source, { platform: "darwin" });
      const snapshot = readProviderCredentials(entry, macPaths, fs, macKeychain, undefined);
      expect(snapshot.keychain).toHaveLength(1);

      const linuxPaths = pathsFor(target, { username: "linux-user" });
      const applied = applyProviderCredentials({
        entry,
        credentials: { driver: ProviderDriverKind.make("claudeAgent"), ...snapshot },
        paths: linuxPaths,
        fs: fs,
        keychain: noKeychain,
        synced: undefined,
      });
      const linuxFile = NodePath.join(linuxPaths.homeDir, ".claude", ".credentials.json");
      expect(applied.appliedFiles).toContain(linuxFile);
      expect(NodeFS.readFileSync(linuxFile, "utf8")).toContain(SECRET);

      // And the reverse: Linux file snapshot into a Mac keychain.
      let written: { service: string; account: string; value: string } | undefined;
      const macWrite: KeychainAccess = {
        read: () => ({ status: "missing" }),
        write: (service, account, value) => {
          written = { service, account, value };
          return true;
        },
        remove: () => false,
      };
      const differentMac = applyProviderCredentials({
        entry,
        credentials: { driver: ProviderDriverKind.make("claudeAgent"), ...snapshot },
        paths: pathsFor(target, { platform: "darwin", username: "local-user" }),
        fs,
        keychain: macWrite,
        synced: undefined,
      });
      expect(differentMac.appliedKeychain).toEqual(["Claude Code-credentials:local-user"]);
      expect(written?.account).toBe("local-user");
      const fileSnapshot = readProviderCredentials(entry, linuxPaths, fs, noKeychain, undefined);
      const backToMac = applyProviderCredentials({
        entry,
        credentials: {
          driver: ProviderDriverKind.make("claudeAgent"),
          files: [],
          keychain: [
            {
              service: "Claude Code-credentials",
              account: "krish",
              valueBase64: Buffer.from(credential).toString("base64"),
              updatedAtMs: 2_000,
            },
          ],
        },
        paths: macPaths,
        fs: fs,
        keychain: macWrite,
        synced: undefined,
      });
      expect(backToMac.appliedKeychain).toEqual(["Claude Code-credentials:krish"]);
      expect(written?.value).toBe(credential);
      expect(fileSnapshot.files).toHaveLength(1);
    } finally {
      cleanup(source);
      cleanup(target);
    }
  });

  it("lets the newest credential win in both directions", () => {
    const root = tempDir();
    try {
      const entry = providerSyncEntryFor("codex");
      const paths = pathsFor(root);
      const targetFile = NodePath.join(paths.homeDir, ".codex", "auth.json");
      const now = FIXED_NOW;
      writeCredential(targetFile, codexAuth("newer-local"), now + 60_000);
      const incoming = {
        driver: ProviderDriverKind.make("codex"),
        files: [
          {
            relativePath: "auth.json",
            bytesBase64: Buffer.from(codexAuth("older-incoming")).toString("base64"),
            updatedAtMs: now,
          },
        ],
        keychain: [],
      };
      const skipped = applyProviderCredentials({
        entry,
        credentials: incoming,
        paths,
        fs: fs,
        keychain: noKeychain,
        synced: undefined,
      });
      expect(skipped.appliedFiles).toEqual([]);
      expect(skipped.skippedNewerLocalFiles).toEqual([targetFile]);
      expect(NodeFS.readFileSync(targetFile, "utf8")).toBe(codexAuth("newer-local"));

      const applied = applyProviderCredentials({
        entry,
        credentials: {
          ...incoming,
          files: [
            {
              relativePath: "auth.json",
              bytesBase64: Buffer.from(codexAuth("older-incoming")).toString("base64"),
              updatedAtMs: now + 120_000,
            },
          ],
        },
        paths,
        fs: fs,
        keychain: noKeychain,
        synced: undefined,
      });
      expect(applied.appliedFiles).toEqual([targetFile]);
      expect(NodeFS.readFileSync(targetFile, "utf8")).toBe(codexAuth("older-incoming"));
    } finally {
      cleanup(root);
    }
  });

  it("rejects unmapped and traversing credential paths", () => {
    const root = tempDir();
    try {
      const entry = providerSyncEntryFor("codex");
      const paths = pathsFor(root);
      const outcome = applyProviderCredentials({
        entry,
        credentials: {
          driver: ProviderDriverKind.make("codex"),
          files: [
            {
              relativePath: "../evil.json",
              bytesBase64: Buffer.from(SECRET).toString("base64"),
              updatedAtMs: 1,
            },
            {
              relativePath: "unknown/auth.json",
              bytesBase64: Buffer.from(SECRET).toString("base64"),
              updatedAtMs: 1,
            },
          ],
          keychain: [],
        },
        paths,
        fs: fs,
        keychain: noKeychain,
        synced: undefined,
      });
      expect(outcome.appliedFiles).toEqual([]);
      expect(outcome.rejectedFiles).toEqual(["../evil.json", "unknown/auth.json"]);
      expect(NodeFS.existsSync(NodePath.join(paths.homeDir, "evil.json"))).toBe(false);
    } finally {
      cleanup(root);
    }
  });
});

describe("provider sync gating", () => {
  it("never sends credentials to a below-full-access peer", () => {
    const entry = providerSyncEntryFor("codex");
    expect(canSyncCredentialsToPeer({ access: "full-access", syncEnabled: true, entry })).toBe(
      false,
    );
    for (const access of ["read-only", "approval-required", "auto-accept-edits", "auto"]) {
      expect(
        canSyncCredentialsToPeer({ access, syncEnabled: true, machineLoginSync: true, entry }),
      ).toBe(false);
      expect(shouldEnsureInstalledOnPeer({ access, syncEnabled: true })).toBe(false);
    }
  });

  it("withholds credentials from a machine with logins turned off, but still tells it to install", () => {
    const entry = providerSyncEntryFor("codex");
    expect(
      canSyncCredentialsToPeer({
        access: "full-access",
        syncEnabled: true,
        machineLoginSync: false,
        entry,
      }),
    ).toBe(false);
    expect(
      canSyncCredentialsToPeer({
        access: "full-access",
        syncEnabled: true,
        machineLoginSync: true,
        entry,
      }),
    ).toBe(true);
    expect(shouldEnsureInstalledOnPeer({ access: "full-access", syncEnabled: true })).toBe(true);
  });

  it("stops syncing when the provider is opted out, and never copies sign-in-here providers", () => {
    const codex = providerSyncEntryFor("codex");
    expect(
      canSyncCredentialsToPeer({
        access: "full-access",
        syncEnabled: false,
        machineLoginSync: true,
        entry: codex,
      }),
    ).toBe(false);
    expect(shouldEnsureInstalledOnPeer({ access: "full-access", syncEnabled: false })).toBe(false);
    const fx = providerSyncEntryFor("fx");
    expect(fx.support).toBe("sign-in-here");
    expect(
      canSyncCredentialsToPeer({
        access: "full-access",
        syncEnabled: true,
        machineLoginSync: true,
        entry: fx,
      }),
    ).toBe(false);
  });
});

describe("unlink and provenance", () => {
  it("reads a damaged provenance file as empty instead of handing back broken entries", () => {
    const damaged = JSON.stringify({
      version: 2,
      incoming: { codex: { sourceEnvironmentId: "env-sender" } },
    });
    expect(decodeProviderSyncProvenance(damaged)).toEqual(emptyProviderSyncProvenance());
    expect(decodeProviderSyncProvenance("{not json")).toEqual(emptyProviderSyncProvenance());

    const written = recordProviderSyncProvenance(emptyProviderSyncProvenance(), "codex", {
      sourceEnvironmentId: "env-sender",
      sourceLabel: "Mac",
      syncedAtMs: 1,
      senderSessionId: "session-1",
      synced: [{ location: { kind: "file", path: "/a" }, digest: "d", updatedAtMs: 1 }],
    });
    expect(decodeProviderSyncProvenance(JSON.stringify(written))).toEqual(written);
  });

  it("takes back only what the sender wrote, and keeps a sign-in made here since", () => {
    const root = tempDir();
    try {
      const entry = providerSyncEntryFor("codex");
      const paths = pathsFor(root);
      const targetFile = NodePath.join(paths.homeDir, ".codex", "auth.json");
      const outcome = applyProviderCredentials({
        entry,
        credentials: {
          driver: ProviderDriverKind.make("codex"),
          files: [
            {
              relativePath: "auth.json",
              bytesBase64: Buffer.from(codexAuth(SECRET)).toString("base64"),
              updatedAtMs: FIXED_NOW,
            },
          ],
          keychain: [],
        },
        paths,
        fs,
        keychain: noKeychain,
        synced: undefined,
      });
      expect(outcome.written).toHaveLength(1);

      writeCredential(targetFile, codexAuth("signed-in-here"));
      expect(
        removeSyncedCredentials({ records: outcome.written, fs, keychain: noKeychain }),
      ).toEqual([]);
      expect(NodeFS.readFileSync(targetFile, "utf8")).toBe(codexAuth("signed-in-here"));

      writeCredential(targetFile, codexAuth(SECRET));
      expect(
        removeSyncedCredentials({ records: outcome.written, fs, keychain: noKeychain }),
      ).toEqual([targetFile]);
      expect(NodeFS.existsSync(targetFile)).toBe(false);
    } finally {
      cleanup(root);
    }
  });

  it("cleans its temporary file when an atomic credential write fails", () => {
    const root = tempDir();
    try {
      const targetFile = NodePath.join(root, "home", ".codex", "auth.json");
      NodeFS.mkdirSync(targetFile, { recursive: true });
      expect(() => fs.writeFile0600(targetFile, Buffer.from(codexAuth(SECRET), "utf8"))).toThrow();
      expect(
        NodeFS.readdirSync(NodePath.dirname(targetFile)).filter((name) =>
          name.startsWith("auth.json.tmp-"),
        ),
      ).toEqual([]);
    } finally {
      cleanup(root);
    }
  });

  it("refuses to overwrite or remove a credential file whose bytes cannot be read", () => {
    const root = tempDir();
    try {
      const paths = pathsFor(root);
      const targetFile = NodePath.join(paths.homeDir, ".codex", "auth.json");
      const local = codexAuth("unreadable-local");
      writeCredential(targetFile, local, FIXED_NOW - 1_000);
      const unreadableFs = {
        ...fs,
        readFile: (path: string) =>
          path === targetFile ? { status: "unreadable" as const } : fs.readFile(path),
      };
      const outcome = applyProviderCredentials({
        entry: providerSyncEntryFor("codex"),
        credentials: {
          driver: ProviderDriverKind.make("codex"),
          files: [
            {
              relativePath: "auth.json",
              bytesBase64: Buffer.from(codexAuth(SECRET)).toString("base64"),
              updatedAtMs: FIXED_NOW,
            },
          ],
          keychain: [],
        },
        paths,
        fs: unreadableFs,
        keychain: noKeychain,
        synced: undefined,
      });
      expect(outcome.appliedFiles).toEqual([]);
      expect(outcome.rejectedFiles).toEqual([targetFile]);
      expect(NodeFS.readFileSync(targetFile, "utf8")).toBe(local);

      const removals = removeSyncedCredentialsDetailed({
        records: [
          {
            location: { kind: "file", path: targetFile },
            digest: credentialDigest(Buffer.from(local, "utf8")),
            updatedAtMs: FIXED_NOW - 1_000,
          },
        ],
        fs: unreadableFs,
        keychain: noKeychain,
      });
      expect(removals.map(({ outcome: removalOutcome }) => removalOutcome)).toEqual(["failed"]);
      expect(NodeFS.readFileSync(targetFile, "utf8")).toBe(local);
    } finally {
      cleanup(root);
    }
  });

  it("refuses to overwrite or remove a keychain credential whose read fails", () => {
    const root = tempDir();
    try {
      const credential = JSON.stringify({ claudeAiOauth: { accessToken: SECRET } });
      let writes = 0;
      const failingKeychain: KeychainAccess = {
        read: () => ({ status: "error" }),
        write: () => {
          writes += 1;
          return true;
        },
        remove: () => true,
      };
      const outcome = applyProviderCredentials({
        entry: providerSyncEntryFor("claudeAgent"),
        credentials: {
          driver: ProviderDriverKind.make("claudeAgent"),
          files: [],
          keychain: [
            {
              service: "Claude Code-credentials",
              account: "sync-user",
              valueBase64: Buffer.from(credential).toString("base64"),
              updatedAtMs: FIXED_NOW,
            },
          ],
        },
        paths: pathsFor(root, { platform: "darwin", username: "sync-user" }),
        fs,
        keychain: failingKeychain,
        synced: undefined,
      });
      expect(outcome.appliedKeychain).toEqual([]);
      expect(outcome.rejectedFiles).toEqual(["Claude Code-credentials:sync-user"]);
      expect(writes).toBe(0);

      const removals = removeSyncedCredentialsDetailed({
        records: [
          {
            location: {
              kind: "keychain",
              service: "Claude Code-credentials",
              account: "sync-user",
            },
            digest: credentialDigest(Buffer.from(credential, "utf8")),
            updatedAtMs: FIXED_NOW,
          },
        ],
        fs,
        keychain: failingKeychain,
      });
      expect(removals.map(({ outcome: removalOutcome }) => removalOutcome)).toEqual(["failed"]);
    } finally {
      cleanup(root);
    }
  });

  it("treats a failed credential-file removal as failed instead of throwing", () => {
    const bytes = Buffer.from(codexAuth(SECRET), "utf8");
    const throwingFs = {
      ...fs,
      readFile: () => ({ status: "present" as const, bytes }),
      removeFile: () => {
        throw new Error("simulated removal failure");
      },
    };
    expect(() =>
      removeSyncedCredentials({
        records: [
          {
            location: { kind: "file", path: "/credential" },
            digest: credentialDigest(bytes),
            updatedAtMs: FIXED_NOW,
          },
        ],
        fs: throwingFs,
        keychain: noKeychain,
      }),
    ).not.toThrow();
  });

  it("never removes a credential this machine did not take from a peer", () => {
    const root = tempDir();
    try {
      const paths = pathsFor(root);
      const ownFile = NodePath.join(paths.homeDir, ".codex", "auth.json");
      writeCredential(ownFile, codexAuth("own"));
      expect(removeSyncedCredentials({ records: [], fs, keychain: noKeychain })).toEqual([]);
      expect(NodeFS.existsSync(ownFile)).toBe(true);
    } finally {
      cleanup(root);
    }
  });

  it("keeps a one-way sender's credentials across a restart while its link session lives", () => {
    const provenance = recordProviderSyncProvenance(emptyProviderSyncProvenance(), "codex", {
      sourceEnvironmentId: "env-mac",
      sourceLabel: "Mac",
      syncedAtMs: 1_000,
      senderSessionId: "session-mac",
      synced: [],
    });
    const noLinkBack = new Set<string>();
    expect(
      staleProviderSyncDrivers(provenance, {
        linkedEnvironmentIds: noLinkBack,
        activeSessionIds: new Set(["session-mac"]),
      }),
    ).toEqual([]);
    expect(
      staleProviderSyncDrivers(provenance, {
        linkedEnvironmentIds: new Set(["env-mac"]),
        activeSessionIds: new Set(),
      }),
    ).toEqual([]);
    expect(
      staleProviderSyncDrivers(provenance, {
        linkedEnvironmentIds: noLinkBack,
        activeSessionIds: new Set(),
      }),
    ).toEqual(["codex"]);
  });
});

describe("encrypted sync envelope and secret hygiene", () => {
  it("round-trips a payload and keeps secrets out of ciphertext and error text", () => {
    const receiver = makeProviderSyncReceiver(FIXED_NOW);
    const payload = {
      action: "sync" as const,
      sourceEnvironmentId: "env-a" as never,
      sourceLabel: "iMac",
      providers: [
        {
          driver: ProviderDriverKind.make("codex") as never,
          files: [
            {
              relativePath: "auth.json",
              bytesBase64: Buffer.from(JSON.stringify({ token: SECRET })).toString("base64"),
              updatedAtMs: 1_000,
            },
          ],
          keychain: [],
        },
      ],
    };
    const envelope = encryptProviderSyncPayload(
      payload,
      receiver.prepareResponse.publicKey,
      receiver.handoffId,
    );
    const serialized = JSON.stringify(envelope);
    expect(serialized).not.toContain(SECRET);
    expect(serialized).not.toContain(
      Buffer.from(JSON.stringify({ token: SECRET })).toString("base64"),
    );
    const decoded = decryptProviderSyncPayload(envelope, receiver.privateKey);
    expect(decoded.providers[0]?.files[0]?.relativePath).toBe("auth.json");

    const tampered = { ...envelope, ciphertextBase64: Buffer.from("tampered").toString("base64") };
    expect(() => decryptProviderSyncPayload(tampered, receiver.privateKey)).toThrow();
    let message = "";
    try {
      decryptProviderSyncPayload(tampered, receiver.privateKey);
    } catch (cause) {
      message = cause instanceof Error ? cause.message : String(cause);
    }
    expect(message).not.toContain(SECRET);
  });

  it("keeps secret values out of apply outcomes", () => {
    const root = tempDir();
    try {
      const entry = providerSyncEntryFor("codex");
      const paths = pathsFor(root);
      const outcome = applyProviderCredentials({
        entry,
        credentials: {
          driver: ProviderDriverKind.make("codex"),
          files: [
            {
              relativePath: "auth.json",
              bytesBase64: Buffer.from(SECRET).toString("base64"),
              updatedAtMs: 1,
            },
          ],
          keychain: [],
        },
        paths,
        fs: fs,
        keychain: noKeychain,
        synced: undefined,
      });
      const serialized = JSON.stringify(outcome);
      expect(serialized).not.toContain(SECRET);
      expect(serialized).not.toContain(SECRET_BASE64);
      expect(SECRET_BASE64).toBe(Buffer.from(SECRET).toString("base64"));
    } finally {
      cleanup(root);
    }
  });
});

describe("sync keychain partitioning", () => {
  it("separates settings secrets and credential-store entries and drops empties", () => {
    const slot = `provider-config-${Buffer.from("opendesign", "utf8").toString("base64url")}-${Buffer.from("opendesign", "utf8").toString("base64url")}-${Buffer.from("apiKey", "utf8").toString("base64url")}`;
    const partitioned = partitionSyncKeychainEntries([
      {
        service: `tess-settings-secret:${slot}`,
        account: "opendesign",
        valueBase64: Buffer.from("sk-live").toString("base64"),
        updatedAtMs: 10,
      },
      {
        service: `tess-settings-secret:${slot}`,
        account: "opendesign",
        valueBase64: "",
        updatedAtMs: 20,
      },
      {
        service: "tess-credential-store:cursor",
        account: "cursor",
        valueBase64: Buffer.from("cursor-key").toString("base64"),
        updatedAtMs: 5,
      },
      {
        service: "Claude Code-credentials",
        account: "krish",
        valueBase64: Buffer.from("claude-json").toString("base64"),
        updatedAtMs: 7,
      },
    ]);
    expect(partitioned.settingsSecrets).toEqual([
      { slotName: slot, valueBase64: Buffer.from("sk-live").toString("base64"), updatedAtMs: 10 },
    ]);
    expect(partitioned.credentialStore).toEqual([
      {
        namespace: "cursor",
        account: "cursor",
        valueBase64: Buffer.from("cursor-key").toString("base64"),
        updatedAtMs: 5,
      },
    ]);
    expect(partitioned.keychain.map((entry) => entry.service)).toEqual(["Claude Code-credentials"]);
  });
});

describe("provider secret slot ownership", () => {
  it("parses the instance a settings-secret slot belongs to", () => {
    const segment = (value: string) => Buffer.from(value, "utf8").toString("base64url");
    const envSlot = `provider-env-${segment("codex")}-${segment("OPENAI_API_KEY")}`;
    const configSlot = `provider-config-${segment("claudeAgent")}-${segment("claudeAgent")}-${segment("apiKey")}`;
    expect(providerSecretSlotInstanceId(envSlot, ["codex", "claudeAgent"])).toBe("codex");
    expect(providerSecretSlotInstanceId(configSlot, ["codex", "claudeAgent"])).toBe("claudeAgent");
    expect(providerSecretSlotInstanceId(envSlot, ["opencode"])).toBeUndefined();
    expect(providerSecretSlotInstanceId("tess-connector-x", ["codex"])).toBeUndefined();
  });
});

describe("no ping-pong between linked machines", () => {
  it("keeps the sender's change time and never rewrites equal bytes", () => {
    const mac = tempDir();
    const box = tempDir();
    try {
      const entry = providerSyncEntryFor("codex");
      const macPaths = pathsFor(mac);
      const boxPaths = pathsFor(box);
      const macFile = NodePath.join(macPaths.homeDir, ".codex", "auth.json");
      const boxFile = NodePath.join(boxPaths.homeDir, ".codex", "auth.json");
      writeCredential(macFile, codexAuth(SECRET), FIXED_NOW);

      const fromMac = readProviderCredentials(entry, macPaths, fs, noKeychain, undefined);
      applyProviderCredentials({
        entry,
        credentials: { driver: ProviderDriverKind.make("codex"), ...fromMac },
        paths: boxPaths,
        fs,
        keychain: noKeychain,
        synced: undefined,
      });
      expect(NodeFS.statSync(boxFile).mtimeMs).toBe(FIXED_NOW);

      const fromBox = readProviderCredentials(entry, boxPaths, fs, noKeychain, undefined);
      expect(fromBox.files[0]?.updatedAtMs).toBe(FIXED_NOW);
      // The Mac touched the file since without changing it: still nothing to write back.
      writeCredential(macFile, codexAuth(SECRET), FIXED_NOW + 5_000);
      const echo = applyProviderCredentials({
        entry,
        credentials: { driver: ProviderDriverKind.make("codex"), ...fromBox },
        paths: macPaths,
        fs,
        keychain: noKeychain,
        synced: undefined,
      });
      expect(echo.appliedFiles).toEqual([]);
      expect(echo.written).toEqual([]);
      expect(NodeFS.statSync(macFile).mtimeMs).toBe(FIXED_NOW + 5_000);
    } finally {
      cleanup(mac);
      cleanup(box);
    }
  });

  it("sends a link an unchanged payload once, and everything again after a re-link", () => {
    const ledger = makeProviderPushLedger();
    const link = { environmentId: "env-box", linkedAt: "2026-12-01T00:00:00.000Z" };
    const providers = [
      {
        driver: ProviderDriverKind.make("codex"),
        files: [{ relativePath: "auth.json", bytesBase64: SECRET_BASE64, updatedAtMs: 1 }],
        keychain: [],
      },
    ];
    const initial = ledger.prepare(link, providers);
    expect(initial.changed.size).toBe(1);
    expect(ledger.prepare(link, providers).changed.size).toBe(1);
    initial.record();
    expect(ledger.prepare(link, providers).changed.size).toBe(0);
    const replacement = {
      ...providers[0]!,
      files: [{ ...providers[0]!.files[0]!, updatedAtMs: 2 }],
    };
    expect(ledger.prepare(link, [replacement]).changed.has(replacement)).toBe(true);
    const relinked = { ...link, linkedAt: "2026-12-02T00:00:00.000Z" };
    expect(ledger.prepare(relinked, providers).changed.size).toBe(1);
    ledger.forget("env-box");
    expect(ledger.prepare(link, providers).changed.size).toBe(1);
  });

  it("watches only the credential file, not the sessions and logs beside it", () => {
    const root = tempDir();
    try {
      const paths = pathsFor(root);
      const targets = credentialWatchTargets(
        [providerSyncEntryFor("codex"), providerSyncEntryFor("claudeAgent")],
        paths,
      );
      expect([...(targets.get(NodePath.join(paths.homeDir, ".codex")) ?? [])]).toEqual([
        "auth.json",
      ]);
      expect([...(targets.get(NodePath.join(paths.homeDir, ".claude")) ?? [])]).toEqual([
        ".credentials.json",
      ]);
    } finally {
      cleanup(root);
    }
  });
});

describe("the newest real change wins", () => {
  it("stamps a Keychain credential with its own change time, not the time it was read", () => {
    expect(
      parseKeychainModifiedAtMs(
        '    "mdat"<timedate>=0x32303236313231303132333435365A00  "20261210123456Z\\000"\n',
      ),
    ).toBe(Date.UTC(2026, 11, 10, 12, 34, 56));
    expect(parseKeychainModifiedAtMs("no date here")).toBeNull();

    const root = tempDir();
    try {
      const entry = providerSyncEntryFor("claudeAgent");
      const credential = JSON.stringify({ claudeAiOauth: { accessToken: SECRET } });
      const snapshot = readProviderCredentials(
        entry,
        pathsFor(root, { platform: "darwin" }),
        fs,
        {
          ...noKeychain,
          read: () => ({
            status: "found",
            item: { value: credential, modifiedAtMs: 5_000 },
          }),
        },
        undefined,
      );
      expect(snapshot.keychain[0]?.updatedAtMs).toBe(5_000);
    } finally {
      cleanup(root);
    }
  });

  it("keeps a peer's time on bytes it sent, and a local edit's own time after", () => {
    const record = {
      location: { kind: "secret" as const, name: "slot" },
      digest: credentialDigest(Buffer.from("key-from-peer")),
      updatedAtMs: 1_000,
    };
    expect(
      localCredentialChangedAtMs({
        digest: credentialDigest(Buffer.from("key-from-peer")),
        changedAtMs: 9_000,
        record,
      }),
    ).toBe(1_000);
    expect(
      localCredentialChangedAtMs({
        digest: credentialDigest(Buffer.from("key-edited-here")),
        changedAtMs: 9_000,
        record,
      }),
    ).toBe(9_000);
  });

  it("keeps a local API key changed after the incoming one", () => {
    const local = { digest: credentialDigest(Buffer.from("local")), changedAtMs: 2_000 };
    const incoming = (updatedAtMs: number, value = "incoming") => ({
      digest: credentialDigest(Buffer.from(value)),
      updatedAtMs,
      usable: true,
    });
    expect(shouldApplyIncomingCredential({ local, incoming: incoming(1_500) })).toBe("local-newer");
    expect(shouldApplyIncomingCredential({ local, incoming: incoming(2_500) })).toBe("apply");
    expect(shouldApplyIncomingCredential({ local, incoming: incoming(9_000, "local") })).toBe(
      "same",
    );
    expect(
      shouldApplyIncomingCredential({
        local: null,
        incoming: { ...incoming(9_000), usable: false },
      }),
    ).toBe("unusable");
  });

  it("never lets a signed-out or broken credential win, however new", () => {
    const root = tempDir();
    try {
      const codex = providerSyncEntryFor("codex");
      const paths = pathsFor(root);
      const targetFile = NodePath.join(paths.homeDir, ".codex", "auth.json");
      writeCredential(targetFile, codexAuth(SECRET), FIXED_NOW);
      const signedOut = JSON.stringify({ OPENAI_API_KEY: null, tokens: null });
      const outcome = applyProviderCredentials({
        entry: codex,
        credentials: {
          driver: ProviderDriverKind.make("codex"),
          files: [
            {
              relativePath: "auth.json",
              bytesBase64: Buffer.from(signedOut).toString("base64"),
              updatedAtMs: FIXED_NOW + 60_000,
            },
          ],
          keychain: [],
        },
        paths,
        fs,
        keychain: noKeychain,
        synced: undefined,
      });
      expect(outcome.appliedFiles).toEqual([]);
      expect(outcome.rejectedFiles).toEqual([targetFile]);
      expect(NodeFS.readFileSync(targetFile, "utf8")).toBe(codexAuth(SECRET));

      writeCredential(targetFile, signedOut, FIXED_NOW + 60_000);
      expect(readProviderCredentials(codex, paths, fs, noKeychain, undefined).files).toEqual([]);

      const claude = Buffer.from(JSON.stringify({ claudeAiOauth: {} }));
      expect(isUsableCredential("claudeAgent", ".credentials.json", claude)).toBe(false);
      expect(isUsableCredential("codex", "auth.json", Buffer.from("not json"))).toBe(false);
      expect(isUsableCredential("devin", "credentials.toml", Buffer.from("token = 'x'"))).toBe(
        false,
      );
      expect(
        isUsableCredential("devin", "credentials.toml", Buffer.from("api_server_url = 'x'")),
      ).toBe(false);
      expect(
        isUsableCredential("devin", "credentials.toml", Buffer.from("windsurf_api_key = 'x'")),
      ).toBe(true);
      expect(isUsableCredential("mistral", ".env", Buffer.from("OTHER_KEY=x"))).toBe(false);
      expect(isUsableCredential("mistral", ".env", Buffer.from("MISTRAL_API_KEY=x"))).toBe(true);
    } finally {
      cleanup(root);
    }
  });

  it("puts a Linux Claude credential file into the Mac Keychain, where Claude reads it", () => {
    const root = tempDir();
    try {
      const entry = providerSyncEntryFor("claudeAgent");
      const credential = JSON.stringify({ claudeAiOauth: { accessToken: SECRET } });
      const writes: Array<string> = [];
      const outcome = applyProviderCredentials({
        entry,
        credentials: {
          driver: ProviderDriverKind.make("claudeAgent"),
          files: [
            {
              relativePath: ".credentials.json",
              bytesBase64: Buffer.from(credential).toString("base64"),
              updatedAtMs: 1_000,
            },
          ],
          keychain: [],
        },
        paths: pathsFor(root, { platform: "darwin" }),
        fs,
        keychain: {
          ...noKeychain,
          write: (service, account) => {
            writes.push(`${service}:${account}`);
            return true;
          },
        },
        synced: undefined,
      });
      expect(writes).toEqual(["Claude Code-credentials:krish"]);
      expect(outcome.appliedFiles).toEqual([]);
      expect(NodeFS.existsSync(NodePath.join(root, "home", ".claude", ".credentials.json"))).toBe(
        false,
      );
    } finally {
      cleanup(root);
    }
  });
});

describe("synced API keys", () => {
  it("land in a settings slot the receiving machine's provider reads", () => {
    const instanceId = ProviderInstanceId.make("gemini");
    const sender: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [instanceId]: {
          driver: ProviderDriverKind.make("antigravity"),
          config: { authMethod: "apiKey", apiKey: "gemini-key-123" },
        },
      },
    };
    const skeleton = secretConfigSkeleton(sender, instanceId);
    expect(skeleton).toEqual({ apiKey: SECRET_REDACTED });

    const slots = (settings: ServerSettings) => {
      const names: Array<string> = [];
      mapSettingsSecretValues(settings, (value, secretName) => {
        if (providerSecretSlotInstanceId(secretName, [instanceId]) === instanceId) {
          names.push(secretName);
        }
        return value;
      });
      return names;
    };
    const bare: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: { [instanceId]: { driver: ProviderDriverKind.make("antigravity") } },
    };
    expect(slots(bare)).toEqual([]);
    const withSkeleton: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [instanceId]: { driver: ProviderDriverKind.make("antigravity"), config: skeleton },
      },
    };
    expect(slots(withSkeleton)).toEqual(slots(sender));
  });
});

describe("macOS Keychain writes", () => {
  it("send the secret in hex on stdin, never on a command line", () => {
    const command = keychainWriteCommand("Claude Code-credentials", "krish", SECRET);
    expect(command).not.toContain(SECRET);
    expect(command).toContain(Buffer.from(SECRET, "utf8").toString("hex"));
    expect(command?.startsWith('add-generic-password -U -s "Claude Code-credentials"')).toBe(true);
    expect(keychainWriteCommand('evil" -w "x', "krish", SECRET)).toBeNull();
  });
});

describe("ProviderCredentialSyncService peer sign-in transfers", () => {
  const cursorInstanceId = ProviderInstanceId.make("cursor");
  const cursorSettings = (): ServerSettings => ({
    ...DEFAULT_SERVER_SETTINGS,
    providerInstances: {
      [cursorInstanceId]: {
        driver: ProviderDriverKind.make("cursor"),
        enabled: true,
      },
    },
  });
  // The harness machine is "receiver"; a roster without it makes it a worker.
  const homeCursorSettings = (): ServerSettings => ({
    ...cursorSettings(),
    homeEnvironmentIds: [EnvironmentId.make("receiver")],
  });
  const workerCursorSettings = (): ServerSettings => ({
    ...cursorSettings(),
    homeEnvironmentIds: [EnvironmentId.make("home-machine")],
  });
  const syncedCursorResult = {
    driver: "cursor",
    status: "synced",
    installAttempted: false,
    installed: true,
    appliedFiles: [],
    skippedNewerLocalFiles: [],
    removedFiles: [],
  };

  it.effect("syncs only the explicitly enabled target and counts only credential deliveries", () =>
    Effect.gen(function* () {
      const receiver = makeProviderSyncReceiver(0);
      const target = peerLinkFixture("worker", { providerLoginSync: true });
      const other = peerLinkFixture("other", { providerLoginSync: true });
      const fxInstanceId = ProviderInstanceId.make("fx");
      const harness = yield* makeProviderSyncServiceHarness({
        links: [],
        answer: (request) =>
          Effect.sync(() => {
            if (request.path === PROVIDER_SYNC_PEER_PREPARE_PATH) {
              return Response.json(exactInstancePrepareResponse(receiver));
            }
            if (request.path !== PROVIDER_SYNC_PEER_APPLY_PATH) {
              throw new Error(`unexpected provider-sync path ${request.path}`);
            }
            const payload = decryptProviderSyncPayload(
              decodeProviderSyncEnvelope(request.body),
              receiver.privateKey,
            );
            return Response.json({
              results: payload.providers.map((provider) => ({
                ...syncedCursorResult,
                status: provider.driver === "fx" ? "opted-out" : "synced",
                driver: provider.driver,
                instanceId: provider.instance?.instanceId,
              })),
            });
          }),
      });
      const service = yield* buildProviderSyncService(harness);
      yield* Deferred.await(harness.initialLinkListRead);
      yield* Ref.set(harness.settingsRef, {
        ...homeCursorSettings(),
        providerInstances: {
          ...homeCursorSettings().providerInstances,
          [fxInstanceId]: { driver: ProviderDriverKind.make("fx"), enabled: true },
        },
      });
      yield* Ref.set(harness.linksRef, [target, other]);

      expect(
        yield* service.syncNowToLinkedMachine(target.stored.environmentId, DateTime.makeUnsafe(0)),
      ).toEqual(Option.none());
      expect(yield* Ref.get(harness.requests)).toHaveLength(0);
      const result = yield* service.syncNowToLinkedMachine(
        target.stored.environmentId,
        target.stored.linkedAt,
      );

      expect(result).toEqual(
        Option.some({
          providersSynced: 1,
          providers: [{ instanceId: cursorInstanceId, driver: "cursor", outcome: "synced" }],
        }),
      );
      const requests = yield* Ref.get(harness.requests);
      expect(requests.map(({ path }) => path)).toEqual([
        PROVIDER_SYNC_PEER_PREPARE_PATH,
        PROVIDER_SYNC_PEER_APPLY_PATH,
      ]);
      expect(new Set(requests.map(({ origin }) => origin))).toEqual(
        new Set(["http://worker.test"]),
      );
      const payload = decryptProviderSyncPayload(
        decodeProviderSyncEnvelope(requests[1]!.body),
        receiver.privateKey,
      );
      const cursor = payload.providers.find((provider) => provider.driver === "cursor");
      const fx = payload.providers.find((provider) => provider.driver === "fx");
      expect(cursor?.keychain.length).toBeGreaterThan(0);
      expect(fx?.files).toEqual([]);
      expect(fx?.keychain).toEqual([]);
      yield* Ref.set(harness.requests, []);
      const enabledAgain = yield* service.syncNowToLinkedMachine(EnvironmentId.make("worker"));
      expect(enabledAgain).toEqual(
        Option.some({
          providersSynced: 1,
          providers: [{ instanceId: cursorInstanceId, driver: "cursor", outcome: "synced" }],
        }),
      );
      expect((yield* Ref.get(harness.requests)).map(({ path }) => path)).toEqual([
        PROVIDER_SYNC_PEER_PREPARE_PATH,
        PROVIDER_SYNC_PEER_APPLY_PATH,
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    {
      name: "the target is opted out",
      access: "full-access" as const,
      loginSync: false,
      worker: false,
    },
    {
      name: "the target is not full-access",
      access: "read-only" as const,
      loginSync: true,
      worker: false,
    },
    {
      name: "this machine is not an enrolled home",
      access: "full-access" as const,
      loginSync: true,
      worker: true,
    },
  ])("withholds the targeted first sync when $name", ({ access, loginSync, worker }) =>
    Effect.gen(function* () {
      const harness = yield* makeProviderSyncServiceHarness({
        links: [],
        answer: () => Effect.die(new Error("a withheld targeted sync must not contact a peer")),
      });
      const service = yield* buildProviderSyncService(harness);
      yield* Deferred.await(harness.initialLinkListRead);
      yield* Ref.set(harness.settingsRef, worker ? workerCursorSettings() : homeCursorSettings());
      yield* Ref.set(harness.linksRef, [
        peerLinkFixture("worker", {
          access,
          providerLoginSync: loginSync,
        }),
      ]);

      expect(yield* service.syncNowToLinkedMachine(EnvironmentId.make("worker"))).toEqual(
        Option.none(),
      );
      expect(yield* Ref.get(harness.requests)).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("withholds sign-ins at preparation on first delivery and retries until allowed", () =>
    Effect.gen(function* () {
      const receiver = makeProviderSyncReceiver(0);
      const sizes: number[] = [];
      let allowed = false;
      const harness = yield* makeProviderSyncServiceHarness({
        links: [],
        answer: (request) =>
          Effect.sync(() => {
            if (request.path === PROVIDER_SYNC_PEER_PREPARE_PATH) {
              return Response.json({
                ...exactInstancePrepareResponse(receiver),
                acceptsSignIns: allowed,
              });
            }
            const payload = decryptProviderSyncPayload(
              decodeProviderSyncEnvelope(request.body),
              receiver.privateKey,
            );
            sizes.push(
              payload.providers.reduce((count, p) => count + p.files.length + p.keychain.length, 0),
            );
            return Response.json({ results: payload.providers.map(() => syncedCursorResult) });
          }),
      });
      const service = yield* buildProviderSyncService(harness);
      yield* Deferred.await(harness.initialLinkListRead);
      yield* Ref.set(harness.settingsRef, homeCursorSettings());
      yield* Ref.set(harness.linksRef, [peerLinkFixture("worker", { providerLoginSync: true })]);
      const first = yield* service.syncNowToLinkedMachine(EnvironmentId.make("worker"));
      const second = yield* service.syncNow;
      expect(sizes).toEqual([0, 0]);
      expect(first).toEqual(
        Option.some({
          providersSynced: 0,
          providersDeclined: 1,
          providers: [
            {
              instanceId: cursorInstanceId,
              driver: "cursor",
              outcome: "declined",
              reason: "sign-ins-off",
            },
          ],
        }),
      );
      expect(second).toMatchObject({ providersSynced: 0 });
      allowed = true;
      expect(yield* service.syncNow).toMatchObject({ providersSynced: 1 });
      expect(sizes).toEqual([0, 0, 0, 1]);
    }).pipe(Effect.scoped),
  );

  it.effect("names a receiver refusal separately from an empty source", () =>
    Effect.gen(function* () {
      const receiver = makeProviderSyncReceiver(0);
      const harness = yield* makeProviderSyncServiceHarness({
        links: [],
        answer: (request) =>
          Effect.succeed(
            Response.json(
              request.path === PROVIDER_SYNC_PEER_PREPARE_PATH
                ? exactInstancePrepareResponse(receiver)
                : { results: [{ ...syncedCursorResult, status: "opted-out" }] },
            ),
          ),
      });
      const service = yield* buildProviderSyncService(harness);
      yield* Deferred.await(harness.initialLinkListRead);
      yield* Ref.set(harness.settingsRef, homeCursorSettings());
      yield* Ref.set(harness.linksRef, [peerLinkFixture("worker", { providerLoginSync: true })]);

      expect(yield* service.syncNowToLinkedMachine(EnvironmentId.make("worker"))).toEqual(
        Option.some({
          providersSynced: 0,
          providersDeclined: 1,
          providers: [{ instanceId: cursorInstanceId, driver: "cursor", outcome: "declined" }],
        }),
      );
      expect((yield* Ref.get(harness.requests)).map(({ path }) => path)).toEqual([
        PROVIDER_SYNC_PEER_PREPARE_PATH,
        PROVIDER_SYNC_PEER_APPLY_PATH,
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "reports a retryable delivery failure instead of implying there was nothing to sync",
    () =>
      Effect.gen(function* () {
        const receiver = makeProviderSyncReceiver(0);
        const harness = yield* makeProviderSyncServiceHarness({
          links: [],
          answer: (request) =>
            Effect.succeed(
              Response.json(
                request.path === PROVIDER_SYNC_PEER_PREPARE_PATH
                  ? exactInstancePrepareResponse(receiver)
                  : { results: [{ ...syncedCursorResult, status: "error" }] },
              ),
            ),
        });
        const service = yield* buildProviderSyncService(harness);
        yield* Deferred.await(harness.initialLinkListRead);
        yield* Ref.set(harness.settingsRef, homeCursorSettings());
        yield* Ref.set(harness.linksRef, [peerLinkFixture("worker", { providerLoginSync: true })]);

        expect(yield* service.syncNowToLinkedMachine(EnvironmentId.make("worker"))).toEqual(
          Option.some({
            providersSynced: 0,
            providersPending: 1,
            providers: [{ instanceId: cursorInstanceId, driver: "cursor", outcome: "pending" }],
          }),
        );
        expect((yield* Ref.get(harness.requests)).map(({ path }) => path)).toEqual([
          PROVIDER_SYNC_PEER_PREPARE_PATH,
          PROVIDER_SYNC_PEER_APPLY_PATH,
        ]);
      }).pipe(Effect.scoped),
  );

  it.effect("names the receiver's reason per provider, and ignores reasons it does not know", () =>
    Effect.gen(function* () {
      const receiver = makeProviderSyncReceiver(0);
      const reasons = ["shared-sign-in", "a-reason-from-a-newer-tess"];
      const harness = yield* makeProviderSyncServiceHarness({
        links: [],
        answer: (request) =>
          Effect.succeed(
            Response.json(
              request.path === PROVIDER_SYNC_PEER_PREPARE_PATH
                ? exactInstancePrepareResponse(receiver)
                : {
                    results: [{ ...syncedCursorResult, status: "error", reason: reasons.shift() }],
                  },
            ),
          ),
      });
      const service = yield* buildProviderSyncService(harness);
      yield* Deferred.await(harness.initialLinkListRead);
      yield* Ref.set(harness.settingsRef, homeCursorSettings());
      yield* Ref.set(harness.linksRef, [peerLinkFixture("worker", { providerLoginSync: true })]);

      expect(yield* service.syncNowToLinkedMachine(EnvironmentId.make("worker"))).toEqual(
        Option.some({
          providersSynced: 0,
          providersPending: 1,
          providers: [
            {
              instanceId: cursorInstanceId,
              driver: "cursor",
              outcome: "pending",
              reason: "shared-sign-in",
            },
          ],
        }),
      );
      const next = yield* service.syncNowToLinkedMachine(EnvironmentId.make("worker"));
      expect(Option.getOrThrow(next).providers).toEqual([
        { instanceId: cursorInstanceId, driver: "cursor", outcome: "pending" },
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("omits the count when the target does not complete a transfer", () =>
    Effect.gen(function* () {
      const receiver = makeProviderSyncReceiver(0);
      const harness = yield* makeProviderSyncServiceHarness({
        links: [],
        answer: (request) =>
          Effect.succeed(
            request.path === PROVIDER_SYNC_PEER_PREPARE_PATH
              ? Response.json(exactInstancePrepareResponse(receiver))
              : Response.json({ error: "failed" }, { status: 500 }),
          ),
      });
      const service = yield* buildProviderSyncService(harness);
      yield* Deferred.await(harness.initialLinkListRead);
      yield* Ref.set(harness.settingsRef, homeCursorSettings());
      yield* Ref.set(harness.linksRef, [peerLinkFixture("worker", { providerLoginSync: true })]);

      expect(yield* service.syncNowToLinkedMachine(EnvironmentId.make("worker"))).toEqual(
        Option.none(),
      );
      expect((yield* Ref.get(harness.requests)).map(({ path }) => path)).toEqual([
        PROVIDER_SYNC_PEER_PREPARE_PATH,
        PROVIDER_SYNC_PEER_APPLY_PATH,
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("finishes a queued activation when a slow unrelated pass releases the sync lock", () =>
    Effect.gen(function* () {
      const receiver = makeProviderSyncReceiver(0);
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const sent = yield* Deferred.make<void>();
      const harness = yield* makeProviderSyncServiceHarness({
        links: [],
        answer: (request) =>
          Effect.gen(function* () {
            if (request.path === PROVIDER_SYNC_PEER_PREPARE_PATH)
              return Response.json(exactInstancePrepareResponse(receiver));
            if (request.origin === "http://slow.test") {
              yield* Deferred.succeed(started, undefined);
              yield* Deferred.await(release);
            } else {
              yield* Deferred.succeed(sent, undefined);
            }
            return Response.json({ results: [syncedCursorResult] });
          }),
      });
      const service = yield* buildProviderSyncService(harness);
      yield* Deferred.await(harness.initialLinkListRead);
      yield* Ref.set(harness.settingsRef, homeCursorSettings());
      const slow = peerLinkFixture("slow", { providerLoginSync: true });
      yield* Ref.set(harness.linksRef, [slow]);
      const inFlight = yield* service.syncNow.pipe(Effect.forkChild);
      yield* Deferred.await(started);
      yield* Ref.set(harness.linksRef, [
        slow,
        peerLinkFixture("worker", { providerLoginSync: true }),
      ]);
      const queued = yield* service
        .syncNowToLinkedMachine(EnvironmentId.make("worker"))
        .pipe(Effect.forkChild);
      yield* TestClock.adjust("5 seconds");
      expect(yield* Fiber.join(queued)).toEqual(Option.none());
      expect(yield* Deferred.isDone(sent)).toBe(false);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(inFlight);
      yield* TestClock.adjust("1 second");
      expect(yield* Deferred.isDone(sent)).toBe(true);
      expect(
        (yield* Ref.get(harness.requests)).filter((item) => item.origin === "http://worker.test"),
      ).toHaveLength(2);
    }).pipe(Effect.scoped),
  );

  it.effect("bounds a targeted first sync the peer leaves unanswered", () =>
    Effect.gen(function* () {
      const receiver = makeProviderSyncReceiver(0);
      const applyStarted = yield* Deferred.make<boolean>();
      const harness = yield* makeProviderSyncServiceHarness({
        links: [],
        answer: (request) => {
          if (request.path === PROVIDER_SYNC_PEER_PREPARE_PATH) {
            return Effect.succeed(Response.json(exactInstancePrepareResponse(receiver)));
          }
          if (request.path === PROVIDER_SYNC_PEER_APPLY_PATH) {
            return Effect.gen(function* () {
              yield* Deferred.succeed(applyStarted, true);
              return yield* Effect.never;
            });
          }
          return Effect.die(new Error(`unexpected provider-sync path ${request.path}`));
        },
      });
      const service = yield* buildProviderSyncService(harness);
      yield* Deferred.await(harness.initialLinkListRead);
      yield* Ref.set(harness.settingsRef, homeCursorSettings());
      yield* Ref.set(harness.linksRef, [peerLinkFixture("worker", { providerLoginSync: true })]);

      const fiber = yield* service
        .syncNowToLinkedMachine(EnvironmentId.make("worker"))
        .pipe(Effect.forkChild);
      yield* Deferred.await(applyStarted);
      yield* TestClock.adjust("5 seconds");

      expect(yield* Fiber.join(fiber)).toEqual(Option.none());
    }).pipe(Effect.scoped),
  );

  it.effect("refuses redirects while contacting a provider-sync peer", () =>
    Effect.gen(function* () {
      const receiver = makeProviderSyncReceiver(0);
      const harness = yield* makeProviderSyncServiceHarness({
        links: [],
        answer: (request) =>
          Effect.succeed(
            Response.json(
              request.path === PROVIDER_SYNC_PEER_PREPARE_PATH
                ? exactInstancePrepareResponse(receiver)
                : { results: [syncedCursorResult] },
            ),
          ),
      });
      const service = yield* buildProviderSyncService(harness);
      yield* Deferred.await(harness.initialLinkListRead);
      yield* Ref.set(harness.settingsRef, homeCursorSettings());
      yield* Ref.set(harness.linksRef, [peerLinkFixture("worker", { providerLoginSync: true })]);
      yield* service.syncNow;
      expect((yield* Ref.get(harness.requests)).map((request) => request.path)).toEqual([
        PROVIDER_SYNC_PEER_GATHER_PATH,
        PROVIDER_SYNC_PEER_PREPARE_PATH,
        PROVIDER_SYNC_PEER_APPLY_PATH,
      ]);
      expect(harness.requestRedirectPolicies).toEqual(["error", "error", "error"]);
    }).pipe(Effect.scoped),
  );

  it.effect("retains a successful sign-in when a sibling tool needs a manual install", () =>
    Effect.gen(function* () {
      const receiver = makeProviderSyncReceiver(0);
      const harness = yield* makeProviderSyncServiceHarness({
        links: [],
        secretStoreValues: {
          [`provider-auth-${credentialDigest(new TextEncoder().encode("6:cursorcursor"))}`]:
            "fixture-cursor-key",
        },
        answer: (request) =>
          Effect.succeed(
            Response.json(
              request.path === PROVIDER_SYNC_PEER_PREPARE_PATH
                ? exactInstancePrepareResponse(receiver)
                : {
                    results: [
                      syncedCursorResult,
                      {
                        ...syncedCursorResult,
                        driver: "fx",
                        installed: false,
                        status: "install-failed",
                      },
                    ],
                  },
            ),
          ),
      });
      const service = yield* buildProviderSyncService(harness);
      yield* Deferred.await(harness.initialLinkListRead);
      yield* Ref.set(harness.settingsRef, {
        ...homeCursorSettings(),
        providerInstances: {
          ...homeCursorSettings().providerInstances,
          [ProviderInstanceId.make("fx")]: { driver: ProviderDriverKind.make("fx"), enabled: true },
        },
      });
      yield* Ref.set(harness.linksRef, [peerLinkFixture("worker", { providerLoginSync: true })]);
      expect(yield* service.syncNow).toMatchObject({ providersSynced: 1 });
      expect(yield* service.syncNow).toMatchObject({ providersSynced: 0 });
      expect((yield* Ref.get(harness.requests)).map((r) => r.path)).toEqual([
        PROVIDER_SYNC_PEER_GATHER_PATH,
        PROVIDER_SYNC_PEER_PREPARE_PATH,
        PROVIDER_SYNC_PEER_APPLY_PATH,
        PROVIDER_SYNC_PEER_GATHER_PATH,
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("rechecks only pending installs without resending sign-in material", () =>
    Effect.gen(function* () {
      const receiver = makeProviderSyncReceiver(0);
      let pushes = 0;
      const harness = yield* makeProviderSyncServiceHarness({
        links: [],
        secretStoreValues: {
          [`provider-auth-${credentialDigest(new TextEncoder().encode("6:cursorcursor"))}`]:
            "fixture-cursor-key",
        },
        answer: (request) =>
          Effect.sync(() => {
            if (request.path === PROVIDER_SYNC_PEER_PREPARE_PATH)
              return Response.json(exactInstancePrepareResponse(receiver));
            const waiting = ++pushes === 1;
            const muse = {
              ...syncedCursorResult,
              driver: "muse",
              status: "sign-in-here",
              installed: !waiting,
              installAttempted: waiting,
            };
            return Response.json({ results: waiting ? [syncedCursorResult, muse] : [muse] });
          }),
      });
      const service = yield* buildProviderSyncService(harness);
      yield* Deferred.await(harness.initialLinkListRead);
      yield* Ref.set(harness.settingsRef, {
        ...homeCursorSettings(),
        providerInstances: {
          ...homeCursorSettings().providerInstances,
          [ProviderInstanceId.make("muse")]: {
            driver: ProviderDriverKind.make("muse"),
            enabled: true,
          },
        },
      });
      yield* Ref.set(harness.linksRef, [peerLinkFixture("worker", { providerLoginSync: true })]);
      expect(yield* service.syncNow).toMatchObject({ providersSynced: 1 });
      expect(yield* service.syncNow).toMatchObject({ providersSynced: 0 });
      const requests = (yield* Ref.get(harness.requests)).filter(
        (request) => request.path !== PROVIDER_SYNC_PEER_GATHER_PATH,
      );
      expect(requests).toHaveLength(4);
      const sent = decryptProviderSyncPayload(
        decodeProviderSyncEnvelope(requests[1]!.body),
        receiver.privateKey,
      );
      expect(sent.providers.find((p) => p.driver === "cursor")?.keychain).toHaveLength(1);
      const retry = decryptProviderSyncPayload(
        decodeProviderSyncEnvelope(requests[3]!.body),
        receiver.privateKey,
      );
      expect(
        retry.providers.map(({ driver, files, keychain }) => ({ driver, files, keychain })),
      ).toEqual([{ driver: "muse", files: [], keychain: [] }]);
      yield* service.syncNow;
      expect(pushes).toBe(2);
    }).pipe(Effect.scoped),
  );

  it.effect("checks a refused account without credentials after the sender restarts", () =>
    Effect.gen(function* () {
      const root = tempDir();
      const receiver = makeProviderSyncReceiver(0);
      const worker = peerLinkFixture("worker", { providerLoginSync: true });
      const round = Effect.fnUntraced(function* (consent: boolean) {
        const harness = yield* makeProviderSyncServiceHarness({
          stateBaseDir: root,
          links: [],
          answer: (request) =>
            Effect.sync(() => {
              if (request.path === PROVIDER_SYNC_PEER_PREPARE_PATH)
                return Response.json(exactInstancePrepareResponse(receiver));
              return Response.json({
                results: [{ ...syncedCursorResult, status: consent ? "synced" : "opted-out" }],
              });
            }),
        });
        const service = yield* buildProviderSyncService(harness);
        yield* Deferred.await(harness.initialLinkListRead);
        yield* Ref.set(harness.settingsRef, homeCursorSettings());
        yield* Ref.set(harness.linksRef, [worker]);
        const result = yield* service.syncNow;
        expect(result.providersSynced).toBe(consent ? 1 : 0);
        return (yield* Ref.get(harness.requests))
          .filter((request) => request.path === PROVIDER_SYNC_PEER_APPLY_PATH)
          .map((request) => {
            const { providers } = decryptProviderSyncPayload(
              decodeProviderSyncEnvelope(request.body),
              receiver.privateKey,
            );
            expect(providers).toHaveLength(1);
            return providers[0]!.keychain.length + providers[0]!.files.length;
          });
      });
      try {
        yield* Effect.scoped(round(false));
        expect(yield* Effect.scoped(round(false))).toEqual([0]);
        expect(yield* Effect.scoped(round(true))).toEqual([0, 1]);
      } finally {
        cleanup(root);
      }
    }),
  );

  it.effect(
    "keeps automatic offers empty if prior refusals are unreadable and allows an exact request",
    () =>
      Effect.gen(function* () {
        const root = tempDir();
        try {
          const file = NodePath.join(root, "userdata", "provider-sync-refusals.json");
          writeCredential(file, '["incomplete"]');
          const receiver = makeProviderSyncReceiver(0);
          const offered: number[] = [];
          const harness = yield* makeProviderSyncServiceHarness({
            stateBaseDir: root,
            links: [],
            answer: (request) =>
              Effect.sync(() => {
                if (request.path === PROVIDER_SYNC_PEER_PREPARE_PATH)
                  return Response.json(exactInstancePrepareResponse(receiver));
                const { providers } = decryptProviderSyncPayload(
                  decodeProviderSyncEnvelope(request.body),
                  receiver.privateKey,
                );
                offered.push(providers[0]!.keychain.length);
                return Response.json({ results: [syncedCursorResult] });
              }),
          });
          const service = yield* buildProviderSyncService(harness);
          yield* Deferred.await(harness.initialLinkListRead);
          yield* Ref.set(harness.settingsRef, homeCursorSettings());
          yield* Ref.set(harness.linksRef, [
            peerLinkFixture("worker", { providerLoginSync: true }),
          ]);
          expect(yield* service.syncNow).toMatchObject({ providersSynced: 0 });
          expect(offered).toEqual([0]);
          expect(
            yield* service.pushInstanceToLinkedMachine({
              targetEnvironmentId: EnvironmentId.make("worker"),
              instanceId: cursorInstanceId,
              driver: ProviderDriverKind.make("cursor"),
            }),
          ).toEqual({ outcome: "completed" });
          // An exact request sends once; the probe belongs to the automatic path.
          expect(offered).toEqual([0, 1]);
          expect(NodeFS.readFileSync(file, "utf8")).toBe('["incomplete"]');
        } finally {
          cleanup(root);
        }
      }),
  );

  it.effect(
    "never resends an unchanged offer after a newer local sign-in wins, even on restart",
    () =>
      Effect.gen(function* () {
        const root = tempDir();
        const receiver = makeProviderSyncReceiver(0);
        const worker = peerLinkFixture("worker", { providerLoginSync: true });
        const offered: number[] = [];
        const round = Effect.fnUntraced(function* (rotate: boolean) {
          const harness = yield* makeProviderSyncServiceHarness({
            stateBaseDir: root,
            links: [],
            answer: (request) =>
              Effect.sync(() => {
                if (request.path === PROVIDER_SYNC_PEER_PREPARE_PATH)
                  return Response.json(exactInstancePrepareResponse(receiver));
                const { providers } = decryptProviderSyncPayload(
                  decodeProviderSyncEnvelope(request.body),
                  receiver.privateKey,
                );
                const size = providers[0]!.keychain.length;
                offered.push(size);
                const decline = size > 0 && !rotate;
                return Response.json({
                  results: [
                    {
                      ...syncedCursorResult,
                      status: decline ? "opted-out" : "synced",
                      ...(decline ? { keptNewerLocal: true } : {}),
                    },
                  ],
                });
              }),
          });
          const service = yield* buildProviderSyncService(harness);
          yield* Deferred.await(harness.initialLinkListRead);
          if (rotate) {
            const slot = `provider-auth-${credentialDigest(new TextEncoder().encode("6:cursorcursor"))}`;
            yield* Ref.set(
              harness.secretsRef,
              new Map([[slot, new TextEncoder().encode("rotated")]]),
            );
          }
          yield* Ref.set(harness.settingsRef, homeCursorSettings());
          yield* Ref.set(harness.linksRef, [worker]);
          expect((yield* service.syncNow).providersSynced).toBe(rotate ? 1 : 0);
          yield* service.syncNow;
        });
        try {
          yield* Effect.scoped(round(false));
          yield* Effect.scoped(round(false));
          expect(offered.filter((size) => size > 0)).toEqual([1]);
          yield* Effect.scoped(round(true));
          expect(offered.filter((size) => size > 0)).toEqual([1, 1]);
        } finally {
          cleanup(root);
        }
      }),
  );

  it.effect("sends no credential material on retry until the receiver opts back in", () =>
    Effect.gen(function* () {
      const receiver = makeProviderSyncReceiver(0);
      let pushes = 0;
      const harness = yield* makeProviderSyncServiceHarness({
        links: [],
        answer: (request) =>
          Effect.sync(() => {
            if (request.path === PROVIDER_SYNC_PEER_PREPARE_PATH)
              return Response.json(exactInstancePrepareResponse(receiver));
            const declined = ++pushes <= 2;
            return Response.json({
              results: [{ ...syncedCursorResult, status: declined ? "opted-out" : "synced" }],
            });
          }),
      });
      const service = yield* buildProviderSyncService(harness);
      yield* Deferred.await(harness.initialLinkListRead);
      yield* Ref.set(harness.settingsRef, homeCursorSettings());
      yield* Ref.set(harness.linksRef, [peerLinkFixture("worker", { providerLoginSync: true })]);
      expect(yield* service.syncNow).toMatchObject({ providersSynced: 0 });
      expect(yield* service.syncNow).toMatchObject({ providersSynced: 0 });
      expect(yield* service.syncNow).toMatchObject({ providersSynced: 1 });
      expect(yield* service.syncNow).toMatchObject({ providersSynced: 0 });
      const requests = (yield* Ref.get(harness.requests)).filter(
        (request) => request.path !== PROVIDER_SYNC_PEER_GATHER_PATH,
      );
      expect(requests.map((r) => r.path)).toEqual([
        PROVIDER_SYNC_PEER_PREPARE_PATH,
        PROVIDER_SYNC_PEER_APPLY_PATH,
        PROVIDER_SYNC_PEER_PREPARE_PATH,
        PROVIDER_SYNC_PEER_APPLY_PATH,
        PROVIDER_SYNC_PEER_PREPARE_PATH,
        PROVIDER_SYNC_PEER_APPLY_PATH,
        PROVIDER_SYNC_PEER_PREPARE_PATH,
        PROVIDER_SYNC_PEER_APPLY_PATH,
      ]);
      for (const request of [requests[3]!, requests[5]!]) {
        const probe = decryptProviderSyncPayload(
          decodeProviderSyncEnvelope(request.body),
          receiver.privateKey,
        );
        expect(probe.providers).toHaveLength(1);
        expect(probe.providers[0]?.files).toEqual([]);
        expect(probe.providers[0]?.keychain).toEqual([]);
      }
      const retry = decryptProviderSyncPayload(
        decodeProviderSyncEnvelope(requests[7]!.body),
        receiver.privateKey,
      );
      expect(retry.providers).toHaveLength(1);
      expect(retry.providers[0]?.keychain).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect.each([true, false])(
    "releases a refused sign-in after an exact push lands (kept local: %s)",
    (keptNewerLocal) =>
      Effect.gen(function* () {
        const receiver = makeProviderSyncReceiver(0);
        let applies = 0;
        const harness = yield* makeProviderSyncServiceHarness({
          links: [],
          secretStoreValues: {
            [`provider-auth-${credentialDigest(new TextEncoder().encode("6:cursorcursor"))}`]:
              "fixture-cursor-key",
          },
          answer: (request) =>
            Effect.sync(() => {
              if (request.path === PROVIDER_SYNC_PEER_PREPARE_PATH) {
                return Response.json(exactInstancePrepareResponse(receiver));
              }
              if (request.path !== PROVIDER_SYNC_PEER_APPLY_PATH) {
                throw new Error(`unexpected provider-sync path ${request.path}`);
              }
              applies += 1;
              return Response.json({
                results: [
                  {
                    ...syncedCursorResult,
                    status: applies === 1 ? "opted-out" : "synced",
                    ...(applies === 1 && keptNewerLocal ? { keptNewerLocal } : {}),
                  },
                ],
              });
            }),
        });
        const service = yield* buildProviderSyncService(harness);
        yield* Deferred.await(harness.initialLinkListRead);
        yield* Ref.set(harness.settingsRef, homeCursorSettings());
        yield* Ref.set(harness.linksRef, [peerLinkFixture("worker", { providerLoginSync: true })]);

        expect(yield* service.syncNow).toMatchObject({ providersSynced: 0 });
        expect(applies).toBe(1);
        expect(
          yield* service.pushInstanceToLinkedMachine({
            targetEnvironmentId: EnvironmentId.make("worker"),
            instanceId: cursorInstanceId,
            driver: ProviderDriverKind.make("cursor"),
          }),
        ).toEqual({ outcome: "completed" });
        // An explicit push is consent: it sends once, without the eligibility probe the
        // automatic path uses, and its answer releases the refusal.
        expect(applies).toBe(2);
        expect(yield* service.syncNow).toMatchObject({ providersSynced: 0 });
        expect(applies).toBe(2);
      }).pipe(Effect.scoped),
  );

  it.effect("an explicit sync offers a kept sign-in again, without a probe first", () =>
    Effect.gen(function* () {
      const receiver = makeProviderSyncReceiver(0);
      const offered: Array<number> = [];
      const harness = yield* makeProviderSyncServiceHarness({
        links: [],
        secretStoreValues: {
          [`provider-auth-${credentialDigest(new TextEncoder().encode("6:cursorcursor"))}`]:
            "fixture-cursor-key",
        },
        answer: (request) =>
          Effect.sync(() => {
            if (request.path === PROVIDER_SYNC_PEER_PREPARE_PATH) {
              return Response.json(exactInstancePrepareResponse(receiver));
            }
            const { providers } = decryptProviderSyncPayload(
              decodeProviderSyncEnvelope(request.body),
              receiver.privateKey,
            );
            offered.push(providers[0]!.keychain.length);
            return Response.json({
              results: [{ ...syncedCursorResult, status: "opted-out", keptNewerLocal: true }],
            });
          }),
      });
      const service = yield* buildProviderSyncService(harness);
      yield* Deferred.await(harness.initialLinkListRead);
      yield* Ref.set(harness.settingsRef, homeCursorSettings());
      yield* Ref.set(harness.linksRef, [peerLinkFixture("worker", { providerLoginSync: true })]);

      expect(yield* service.syncNow).toMatchObject({ providersSynced: 0 });
      expect(offered).toEqual([1]);
      // The refusal record keeps automatic passes from offering it again.
      expect(yield* service.syncNow).toMatchObject({ providersSynced: 0 });
      expect(offered).toEqual([1]);
      // A person asking for this machine sends the sign-in again, in one round trip.
      const explicit = yield* service.syncNowToLinkedMachine(EnvironmentId.make("worker"));
      expect(Option.isSome(explicit)).toBe(true);
      expect(Option.getOrUndefined(explicit)?.providersDeclined).toBe(1);
      expect(offered).toEqual([1, 1]);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "records a credential-free row for every provider on a machine that keeps sign-ins away",
    () =>
      Effect.gen(function* () {
        const receiver = makeProviderSyncReceiver(0);
        const offered: Array<number> = [];
        const harness = yield* makeProviderSyncServiceHarness({
          links: [],
          secretStoreValues: {
            [`provider-auth-${credentialDigest(new TextEncoder().encode("6:cursorcursor"))}`]:
              "fixture-cursor-key",
          },
          answer: (request) =>
            Effect.sync(() => {
              if (request.path === PROVIDER_SYNC_PEER_PREPARE_PATH) {
                return Response.json(exactInstancePrepareResponse(receiver));
              }
              const { providers } = decryptProviderSyncPayload(
                decodeProviderSyncEnvelope(request.body),
                receiver.privateKey,
              );
              offered.push(providers.reduce((count, p) => count + p.keychain.length, 0));
              return Response.json({ results: providers.map(() => syncedCursorResult) });
            }),
        });
        const service = yield* buildProviderSyncService(harness);
        yield* Deferred.await(harness.initialLinkListRead);
        yield* Ref.set(harness.settingsRef, homeCursorSettings());
        yield* Ref.set(harness.linksRef, [peerLinkFixture("worker", { providerLoginSync: false })]);

        const result = yield* service.syncNow;
        // Nothing secret crosses the link, and the receipt still names the provider.
        expect(offered).toEqual([0]);
        expect(result.machines).toEqual([
          {
            environmentId: "worker",
            label: "worker",
            instanceId: cursorInstanceId,
            driver: "cursor",
            outcome: "skipped",
            reason: "sign-ins-off",
            updatedAt: expect.any(String),
          },
        ]);
      }).pipe(Effect.scoped),
  );

  it.effect("probes only the duplicate instance still missing its CLI", () =>
    Effect.gen(function* () {
      const root = tempDir();
      const codexDriver = ProviderDriverKind.make("codex");
      const codexInstanceId = ProviderInstanceId.make("codex");
      const codexWorkInstanceId = ProviderInstanceId.make("codex_work");
      try {
        writeCredential(
          NodePath.join(root, "home", ".codex", "auth.json"),
          codexAuth(SECRET),
          FIXED_NOW,
        );
        const receiver = makeProviderSyncReceiver(0);
        let applies = 0;
        const resultFor = (instanceId: string, installed: boolean, installAttempted: boolean) => ({
          ...syncedCursorResult,
          driver: "codex",
          instanceId,
          installed,
          installAttempted,
        });
        const harness = yield* makeProviderSyncServiceHarness({
          links: [],
          homeDir: NodePath.join(root, "home"),
          answer: (request) =>
            Effect.sync(() => {
              if (request.path === PROVIDER_SYNC_PEER_PREPARE_PATH) {
                return Response.json(exactInstancePrepareResponse(receiver));
              }
              if (request.path !== PROVIDER_SYNC_PEER_APPLY_PATH) {
                throw new Error(`unexpected provider-sync path ${request.path}`);
              }
              applies += 1;
              const payload = decryptProviderSyncPayload(
                decodeProviderSyncEnvelope(request.body),
                receiver.privateKey,
              );
              const probes = payload.providers.map((provider) => ({
                instanceId: provider.instance?.instanceId,
                files: provider.files.length,
                keychain: provider.keychain.length,
              }));
              if (applies === 1) {
                expect(probes).toEqual([
                  { instanceId: "codex", files: 0, keychain: 0 },
                  { instanceId: "codex_work", files: 0, keychain: 0 },
                ]);
                return Response.json({
                  results: [resultFor("codex", true, false), resultFor("codex_work", false, true)],
                });
              }
              if (applies === 2) {
                expect(probes).toEqual([{ instanceId: "codex_work", files: 0, keychain: 0 }]);
                return Response.json({ results: [resultFor("codex_work", true, false)] });
              }
              throw new Error("duplicate install probes did not converge");
            }),
        });
        const service = yield* buildProviderSyncService(harness);
        yield* Deferred.await(harness.initialLinkListRead);
        yield* Ref.set(harness.settingsRef, {
          ...DEFAULT_SERVER_SETTINGS,
          homeEnvironmentIds: [EnvironmentId.make("receiver")],
          providerInstances: {
            [codexInstanceId]: { driver: codexDriver, enabled: true },
            [codexWorkInstanceId]: { driver: codexDriver, enabled: true },
          },
        });
        yield* Ref.set(harness.linksRef, [peerLinkFixture("worker", { providerLoginSync: true })]);

        expect(yield* service.syncNow).toMatchObject({ providersSynced: 0 });
        expect(applies).toBe(1);
        expect(yield* service.syncNow).toMatchObject({ providersSynced: 0 });
        expect(applies).toBe(2);
        expect(yield* service.syncNow).toMatchObject({ providersSynced: 0 });
        expect(applies).toBe(2);
      } finally {
        cleanup(root);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("probes an implicit default instance when a sibling makes its identity ambiguous", () =>
    Effect.gen(function* () {
      const root = tempDir();
      const codexDriver = ProviderDriverKind.make("codex");
      const codexWorkInstanceId = ProviderInstanceId.make("codex_work");
      try {
        writeCredential(
          NodePath.join(root, "home", ".codex", "auth.json"),
          codexAuth(SECRET),
          FIXED_NOW,
        );
        const receiver = makeProviderSyncReceiver(0);
        let probes: ReadonlyArray<{
          readonly instanceId: string | undefined;
          readonly files: number;
          readonly keychain: number;
        }> = [];
        const harness = yield* makeProviderSyncServiceHarness({
          links: [],
          homeDir: NodePath.join(root, "home"),
          answer: (request) =>
            Effect.sync(() => {
              if (request.path === PROVIDER_SYNC_PEER_PREPARE_PATH) {
                return Response.json(exactInstancePrepareResponse(receiver));
              }
              if (request.path !== PROVIDER_SYNC_PEER_APPLY_PATH) {
                throw new Error(`unexpected provider-sync path ${request.path}`);
              }
              const payload = decryptProviderSyncPayload(
                decodeProviderSyncEnvelope(request.body),
                receiver.privateKey,
              );
              probes = payload.providers.map((provider) => ({
                instanceId: provider.instance?.instanceId,
                files: provider.files.length,
                keychain: provider.keychain.length,
              }));
              return Response.json({
                results: payload.providers.map((provider) => ({
                  ...syncedCursorResult,
                  driver: provider.driver,
                  instanceId: provider.instance?.instanceId,
                  installed: true,
                  installAttempted: false,
                })),
              });
            }),
        });
        const service = yield* buildProviderSyncService(harness);
        yield* Deferred.await(harness.initialLinkListRead);
        yield* Ref.set(harness.settingsRef, {
          ...DEFAULT_SERVER_SETTINGS,
          homeEnvironmentIds: [EnvironmentId.make("receiver")],
          providerInstances: {
            [codexWorkInstanceId]: { driver: codexDriver, enabled: true },
          },
        });
        yield* Ref.set(harness.linksRef, [peerLinkFixture("worker", { providerLoginSync: true })]);

        expect(yield* service.syncNow).toMatchObject({ providersSynced: 0 });
        expect(
          probes.toSorted((left, right) =>
            String(left.instanceId).localeCompare(String(right.instanceId)),
          ),
        ).toEqual([
          { instanceId: "codex", files: 0, keychain: 0 },
          { instanceId: "codex_work", files: 0, keychain: 0 },
        ]);
      } finally {
        cleanup(root);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("retries only the declined provider, not siblings that already landed", () =>
    Effect.gen(function* () {
      const receiver = makeProviderSyncReceiver(0);
      const root = tempDir();
      try {
        writeCredential(
          NodePath.join(root, "home", ".codex", "auth.json"),
          codexAuth(SECRET),
          FIXED_NOW,
        );
        const codexDriver = ProviderDriverKind.make("codex");
        const codexInstanceId = ProviderInstanceId.make("codex");
        let pushes = 0;
        const harness = yield* makeProviderSyncServiceHarness({
          links: [],
          homeDir: NodePath.join(root, "home"),
          answer: (request) =>
            Effect.sync(() => {
              if (request.path === PROVIDER_SYNC_PEER_PREPARE_PATH)
                return Response.json(exactInstancePrepareResponse(receiver));
              const declined = ++pushes === 1;
              return Response.json({
                results: [
                  { ...syncedCursorResult, status: declined ? "opted-out" : "synced" },
                  ...(declined ? [{ ...syncedCursorResult, driver: "codex" }] : []),
                ],
              });
            }),
        });
        const service = yield* buildProviderSyncService(harness);
        yield* Deferred.await(harness.initialLinkListRead);
        yield* Ref.set(harness.settingsRef, {
          ...homeCursorSettings(),
          providerInstances: {
            ...homeCursorSettings().providerInstances,
            [codexInstanceId]: { driver: codexDriver, enabled: true },
          },
        });
        yield* Ref.set(harness.linksRef, [peerLinkFixture("worker", { providerLoginSync: true })]);
        expect(yield* service.syncNow).toMatchObject({ providersSynced: 1 });
        expect(yield* service.syncNow).toMatchObject({ providersSynced: 1 });
        expect(yield* service.syncNow).toMatchObject({ providersSynced: 0 });
        const requests = (yield* Ref.get(harness.requests)).filter(
          (request) => request.path !== PROVIDER_SYNC_PEER_GATHER_PATH,
        );
        const probe = decryptProviderSyncPayload(
          decodeProviderSyncEnvelope(requests[3]!.body),
          receiver.privateKey,
        );
        expect(probe.providers).toHaveLength(1);
        expect(probe.providers[0]?.keychain).toEqual([]);
        const retry = decryptProviderSyncPayload(
          decodeProviderSyncEnvelope(requests[5]!.body),
          receiver.privateKey,
        );
        expect(retry.providers).toHaveLength(1);
        expect(String(retry.providers[0]?.driver)).toBe("cursor");
        expect(retry.providers[0]?.keychain).toHaveLength(1);
        expect(pushes).toBe(3);
      } finally {
        cleanup(root);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("acknowledges a pull only after the requested push completes", () =>
    Effect.gen(function* () {
      const source = peerLinkFixture("source", { providerLoginSync: true });
      const receiver = makeProviderSyncReceiver(0);
      const applyStarted = yield* Deferred.make<boolean>();
      const finishApply = yield* Deferred.make<boolean>();
      const harness = yield* makeProviderSyncServiceHarness({
        // Keep the startup scan's link list empty, then link the asker once that scan has read it.
        links: [],
        answer: (request) => {
          if (request.path === PROVIDER_SYNC_PEER_PREPARE_PATH) {
            return Effect.succeed(Response.json(exactInstancePrepareResponse(receiver)));
          }
          if (request.path === PROVIDER_SYNC_PEER_APPLY_PATH) {
            return Effect.gen(function* () {
              yield* Deferred.succeed(applyStarted, true);
              yield* Deferred.await(finishApply);
              return Response.json({ results: [syncedCursorResult] });
            });
          }
          return Effect.die(new Error(`unexpected provider-sync path ${request.path}`));
        },
      });
      const service = yield* buildProviderSyncService(harness);
      yield* Deferred.await(harness.initialLinkListRead);
      yield* Ref.set(harness.settingsRef, cursorSettings());
      yield* Ref.set(harness.linksRef, [source]);

      const fiber = yield* service
        .handlePeerSyncRequest("source", {
          instanceId: cursorInstanceId,
          driver: ProviderDriverKind.make("cursor"),
        })
        .pipe(Effect.forkChild);
      yield* Deferred.await(applyStarted);
      expect(fiber.pollUnsafe()).toBeUndefined();
      yield* Deferred.succeed(finishApply, true);

      expect(yield* Fiber.join(fiber)).toEqual({ accepted: true, completed: true });
      const requests = yield* Ref.get(harness.requests);
      expect(requests.map(({ path }) => path)).toEqual([
        PROVIDER_SYNC_PEER_PREPARE_PATH,
        PROVIDER_SYNC_PEER_APPLY_PATH,
      ]);
      const envelope = decodeProviderSyncEnvelope(requests[1]!.body);
      expect(envelope.handoffId).toBe(receiver.handoffId);
      const payload = decryptProviderSyncPayload(envelope, receiver.privateKey);
      expect(payload.providers).toHaveLength(1);
      expect(String(payload.providers[0]?.driver)).toBe("cursor");
      expect(payload.providers[0]?.keychain.map((item) => item.valueBase64)).toEqual([
        SECRET_BASE64,
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("reports a failed requested push instead of claiming completion", () =>
    Effect.gen(function* () {
      const source = peerLinkFixture("source", { providerLoginSync: true });
      const receiver = makeProviderSyncReceiver(0);
      const harness = yield* makeProviderSyncServiceHarness({
        links: [],
        answer: (request) => {
          if (request.path === PROVIDER_SYNC_PEER_PREPARE_PATH) {
            return Effect.succeed(Response.json(exactInstancePrepareResponse(receiver)));
          }
          if (request.path === PROVIDER_SYNC_PEER_APPLY_PATH) {
            return Effect.succeed(Response.json({ error: "failed" }, { status: 500 }));
          }
          return Effect.die(new Error(`unexpected provider-sync path ${request.path}`));
        },
      });
      const service = yield* buildProviderSyncService(harness);
      yield* Deferred.await(harness.initialLinkListRead);
      yield* Ref.set(harness.settingsRef, cursorSettings());
      yield* Ref.set(harness.linksRef, [source]);

      expect(
        yield* service.handlePeerSyncRequest("source", {
          instanceId: cursorInstanceId,
          driver: ProviderDriverKind.make("cursor"),
        }),
      ).toEqual({
        accepted: true,
        completed: false,
      });
      const requests = yield* Ref.get(harness.requests);
      expect(requests.map(({ path }) => path)).toEqual([
        PROVIDER_SYNC_PEER_PREPARE_PATH,
        PROVIDER_SYNC_PEER_APPLY_PATH,
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("does not claim completion when the apply response omits a provider", () =>
    Effect.gen(function* () {
      const source = peerLinkFixture("source", { providerLoginSync: true });
      const receiver = makeProviderSyncReceiver(0);
      const harness = yield* makeProviderSyncServiceHarness({
        links: [],
        answer: (request) => {
          if (request.path === PROVIDER_SYNC_PEER_PREPARE_PATH) {
            return Effect.succeed(Response.json(exactInstancePrepareResponse(receiver)));
          }
          if (request.path === PROVIDER_SYNC_PEER_APPLY_PATH) {
            return Effect.succeed(Response.json({ results: [] }));
          }
          return Effect.die(new Error(`unexpected provider-sync path ${request.path}`));
        },
      });
      const service = yield* buildProviderSyncService(harness);
      yield* Deferred.await(harness.initialLinkListRead);
      yield* Ref.set(harness.settingsRef, cursorSettings());
      yield* Ref.set(harness.linksRef, [source]);

      expect(
        yield* service.handlePeerSyncRequest("source", {
          instanceId: cursorInstanceId,
          driver: ProviderDriverKind.make("cursor"),
        }),
      ).toEqual({
        accepted: true,
        completed: false,
      });
    }).pipe(Effect.scoped),
  );

  it.effect("sends to every worker under the home-wide choice, never to another home", () =>
    Effect.gen(function* () {
      const saved = peerLinkFixture("worker", { providerLoginSync: false });
      const worker = {
        stored: { ...saved.stored, providerLoginSyncInherited: true },
        summary: { ...saved.summary, providerLoginSyncInherited: true },
      };
      const otherHome = peerLinkFixture("other-home");
      const legacy = peerLinkFixture("legacy");
      const receiver = makeProviderSyncReceiver(0);
      const harness = yield* makeProviderSyncServiceHarness({
        links: [],
        answer: (request) => {
          if (request.path === PROVIDER_SYNC_PEER_PREPARE_PATH) {
            // Only the worker's own home list names this home; the legacy machine has none.
            return Effect.succeed(
              Response.json({
                ...exactInstancePrepareResponse(receiver),
                ...(request.origin.includes("worker") ? { listsSender: true } : {}),
              }),
            );
          }
          if (request.path === PROVIDER_SYNC_PEER_APPLY_PATH) {
            return Effect.succeed(Response.json({ results: [] }));
          }
          return Effect.die(new Error(`unexpected provider-sync path ${request.path}`));
        },
      });
      const service = yield* buildProviderSyncService(harness);
      yield* Deferred.await(harness.initialLinkListRead);
      const home = {
        ...cursorSettings(),
        homeEnvironmentIds: [EnvironmentId.make("receiver"), EnvironmentId.make("other-home")],
      };
      yield* Ref.set(harness.linksRef, [worker, otherHome, legacy]);
      const ask = (from: string) =>
        service.handlePeerSyncRequest(from, {
          instanceId: cursorInstanceId,
          driver: ProviderDriverKind.make("cursor"),
        });

      // Off: a link without its own switch gets nothing.
      yield* Ref.set(harness.settingsRef, home);
      expect((yield* ask("worker")).accepted).toBe(false);

      yield* Ref.set(harness.settingsRef, { ...home, providerSignInsToWorkers: true });
      expect((yield* ask("worker")).accepted).toBe(true);
      expect((yield* ask("other-home")).accepted).toBe(false);
      // A full-access machine outside the fleet never gets sign-ins from the home-wide choice.
      const sentProviders = (origin: string) =>
        Ref.get(harness.requests).pipe(
          Effect.map((requests) =>
            requests
              .filter(
                (request) =>
                  request.origin.includes(origin) && request.path === PROVIDER_SYNC_PEER_APPLY_PATH,
              )
              .flatMap(
                (request) =>
                  decryptProviderSyncPayload(
                    decodeProviderSyncEnvelope(request.body),
                    receiver.privateKey,
                  ).providers,
              ),
          ),
        );
      yield* ask("legacy");
      expect(yield* sentProviders("legacy")).toEqual([]);
      expect((yield* sentProviders("worker")).length).toBeGreaterThan(0);
    }).pipe(Effect.scoped),
  );

  it.effect("does not apply a pull after sharing to the asker is turned off", () =>
    Effect.gen(function* () {
      const source = peerLinkFixture("source", { providerLoginSync: true });
      const receiver = makeProviderSyncReceiver(0);
      // The listing happened before the owner turned sharing off; the re-read sees it off.
      const outOfDateLink = {
        stored: { ...source.stored, providerLoginSync: false },
        summary: source.summary,
      };
      const harness = yield* makeProviderSyncServiceHarness({
        links: [],
        answer: (request) => {
          if (request.path === PROVIDER_SYNC_PEER_PREPARE_PATH) {
            return Effect.succeed(Response.json(exactInstancePrepareResponse(receiver)));
          }
          return Effect.die(new Error(`unexpected provider-sync path ${request.path}`));
        },
      });
      const service = yield* buildProviderSyncService(harness);
      yield* Deferred.await(harness.initialLinkListRead);
      yield* Ref.set(harness.settingsRef, cursorSettings());
      yield* Ref.set(harness.linksRef, [outOfDateLink]);

      expect(
        yield* service.handlePeerSyncRequest("source", {
          instanceId: cursorInstanceId,
          driver: ProviderDriverKind.make("cursor"),
        }),
      ).toEqual({
        accepted: true,
        completed: false,
      });
      const requests = yield* Ref.get(harness.requests);
      expect(requests.map(({ path }) => path)).not.toContain(PROVIDER_SYNC_PEER_APPLY_PATH);
    }).pipe(Effect.scoped),
  );

  it.effect("counts every full-access machine in status so existing copies stay removable", () =>
    Effect.gen(function* () {
      const destination = peerLinkFixture("destination", { providerLoginSync: false });
      const harness = yield* makeProviderSyncServiceHarness({
        links: [destination],
        answer: () => Effect.die(new Error("status must not contact a peer")),
      });
      const service = yield* buildProviderSyncService(harness);
      yield* Deferred.await(harness.initialLinkListRead);
      yield* Ref.set(harness.settingsRef, cursorSettings());

      const { providers } = yield* service.status;
      expect(
        providers.find((item) => item.instanceId === cursorInstanceId)?.fullAccessMachines,
      ).toBe(1);
    }).pipe(Effect.scoped),
  );

  it.effect("refuses a pull when the asked provider has no sign-in to send", () =>
    Effect.gen(function* () {
      const source = peerLinkFixture("source", { providerLoginSync: true });
      const harness = yield* makeProviderSyncServiceHarness({
        links: [],
        secretStoreValues: {},
        answer: () => Effect.die(new Error("an empty sign-in pull must not contact the peer")),
      });
      const service = yield* buildProviderSyncService(harness);
      yield* Deferred.await(harness.initialLinkListRead);
      yield* Ref.set(harness.settingsRef, cursorSettings());
      yield* Ref.set(harness.linksRef, [source]);

      expect(
        yield* service.handlePeerSyncRequest("source", {
          instanceId: cursorInstanceId,
          driver: ProviderDriverKind.make("cursor"),
        }),
      ).toEqual({
        accepted: false,
        completed: false,
      });
      expect(yield* Ref.get(harness.requests)).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "withholds credentials and removal from a receiver without exact-instance support",
    () =>
      Effect.gen(function* () {
        const source = peerLinkFixture("source", { providerLoginSync: true });
        const receiver = makeProviderSyncReceiver(0);
        const harness = yield* makeProviderSyncServiceHarness({
          links: [],
          answer: (request) => {
            if (request.path === PROVIDER_SYNC_PEER_PREPARE_PATH) {
              return Effect.succeed(Response.json(receiver.prepareResponse));
            }
            return Effect.die(new Error(`unexpected provider-sync path ${request.path}`));
          },
        });
        const service = yield* buildProviderSyncService(harness);
        yield* Deferred.await(harness.initialLinkListRead);
        yield* Ref.set(harness.settingsRef, cursorSettings());
        yield* Ref.set(harness.linksRef, [source]);

        expect(
          yield* service.handlePeerSyncRequest("source", {
            instanceId: cursorInstanceId,
            driver: ProviderDriverKind.make("cursor"),
          }),
        ).toEqual({
          accepted: true,
          completed: false,
        });
        expect(yield* service.removeFromLinkedMachines(cursorInstanceId)).toMatchObject({
          removedFromMachines: 0,
        });
        const requests = yield* Ref.get(harness.requests);
        expect(requests.map(({ path }) => path)).toEqual([
          PROVIDER_SYNC_PEER_PREPARE_PATH,
          PROVIDER_SYNC_PEER_PREPARE_PATH,
        ]);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "withholds duplicate install probes from a receiver without exact-instance support",
    () =>
      Effect.gen(function* () {
        const root = tempDir();
        const codexDriver = ProviderDriverKind.make("codex");
        const codexInstanceId = ProviderInstanceId.make("codex");
        const codexWorkInstanceId = ProviderInstanceId.make("codex_work");
        try {
          writeCredential(
            NodePath.join(root, "home", ".codex", "auth.json"),
            codexAuth(SECRET),
            FIXED_NOW,
          );
          const receiver = makeProviderSyncReceiver(0);
          const harness = yield* makeProviderSyncServiceHarness({
            links: [],
            homeDir: NodePath.join(root, "home"),
            initialSettings: {
              ...DEFAULT_SERVER_SETTINGS,
              homeEnvironmentIds: [EnvironmentId.make("receiver")],
              providerInstances: {
                [codexInstanceId]: { driver: codexDriver, enabled: true },
                [codexWorkInstanceId]: { driver: codexDriver, enabled: true },
              },
            },
            answer: (request) => {
              if (request.path === PROVIDER_SYNC_PEER_PREPARE_PATH) {
                return Effect.succeed(Response.json(receiver.prepareResponse));
              }
              if (request.path === PROVIDER_SYNC_PEER_APPLY_PATH) {
                return Effect.succeed(Response.json({ results: [] }));
              }
              return Effect.die(new Error(`unexpected provider-sync path ${request.path}`));
            },
          });
          const service = yield* buildProviderSyncService(harness);
          yield* Deferred.await(harness.initialLinkListRead);
          yield* Ref.set(harness.linksRef, [
            peerLinkFixture("worker", { providerLoginSync: true }),
          ]);

          expect(yield* service.syncNow).toMatchObject({ providersSynced: 0 });
          expect(
            (yield* Ref.get(harness.requests))
              .map((request) => request.path)
              .filter((path) => path !== PROVIDER_SYNC_PEER_GATHER_PATH),
          ).toEqual([PROVIDER_SYNC_PEER_PREPARE_PATH]);
        } finally {
          cleanup(root);
        }
      }).pipe(Effect.scoped),
  );

  it.effect(
    "refuses a pull the owner did not enable for the asker, without contacting the peer",
    () =>
      Effect.gen(function* () {
        const source = peerLinkFixture("source", { providerLoginSync: false });
        const harness = yield* makeProviderSyncServiceHarness({
          links: [],
          answer: () => Effect.die(new Error("a refused pull must not contact the peer")),
        });
        const service = yield* buildProviderSyncService(harness);
        yield* Deferred.await(harness.initialLinkListRead);
        yield* Ref.set(harness.settingsRef, cursorSettings());
        yield* Ref.set(harness.linksRef, [source]);

        expect(
          yield* service.handlePeerSyncRequest("source", {
            instanceId: cursorInstanceId,
            driver: ProviderDriverKind.make("cursor"),
          }),
        ).toEqual({
          accepted: false,
          completed: false,
        });
        expect(yield* Ref.get(harness.requests)).toEqual([]);
      }).pipe(Effect.scoped),
  );

  it.effect("stays silent on periodic sync as a worker despite a stale opted-in link", () =>
    Effect.gen(function* () {
      const source = peerLinkFixture("source", { providerLoginSync: true });
      const harness = yield* makeProviderSyncServiceHarness({
        links: [],
        answer: () => Effect.die(new Error("a worker sync must not contact a peer")),
      });
      const service = yield* buildProviderSyncService(harness);
      yield* Deferred.await(harness.initialLinkListRead);
      yield* Ref.set(harness.settingsRef, workerCursorSettings());
      yield* Ref.set(harness.linksRef, [source]);

      expect(yield* service.syncNow).toMatchObject({ providersSynced: 0 });
      expect(yield* Ref.get(harness.requests)).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("refuses a manual pull as a worker without contacting the peer", () =>
    Effect.gen(function* () {
      const source = peerLinkFixture("source", { providerLoginSync: true });
      const harness = yield* makeProviderSyncServiceHarness({
        links: [],
        answer: () => Effect.die(new Error("a worker pull must not contact a peer")),
      });
      const service = yield* buildProviderSyncService(harness);
      yield* Deferred.await(harness.initialLinkListRead);
      yield* Ref.set(harness.settingsRef, workerCursorSettings());
      yield* Ref.set(harness.linksRef, [source]);

      expect(
        yield* service.handlePeerSyncRequest("source", {
          instanceId: cursorInstanceId,
          driver: ProviderDriverKind.make("cursor"),
        }),
      ).toEqual({
        accepted: false,
        completed: false,
      });
      expect(yield* Ref.get(harness.requests)).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("fails closed on periodic sync when settings are unavailable", () =>
    Effect.gen(function* () {
      const source = peerLinkFixture("source", { providerLoginSync: true });
      const harness = yield* makeProviderSyncServiceHarness({
        links: [source],
        failSettings: true,
        answer: () => Effect.die(new Error("unavailable settings must not contact a peer")),
      });
      const service = yield* buildProviderSyncService(harness);

      expect(yield* service.syncNow).toMatchObject({ providersSynced: 0 });
      expect(yield* Ref.get(harness.requests)).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("still sends an explicitly requested removal as a worker", () =>
    Effect.gen(function* () {
      const source = peerLinkFixture("source", { providerLoginSync: true });
      const receiver = makeProviderSyncReceiver(0);
      const harness = yield* makeProviderSyncServiceHarness({
        links: [],
        initialSettings: {
          ...workerCursorSettings(),
          providerInstances: {
            [cursorInstanceId]: {
              driver: ProviderDriverKind.make("cursor"),
              enabled: true,
              syncToLinkedMachines: true,
            },
          },
        },
        answer: (request) => {
          if (request.path === PROVIDER_SYNC_PEER_PREPARE_PATH) {
            return Effect.succeed(Response.json(exactInstancePrepareResponse(receiver)));
          }
          if (request.path === PROVIDER_SYNC_PEER_APPLY_PATH) {
            return Effect.succeed(
              Response.json({
                results: [
                  {
                    driver: "cursor",
                    status: "removed",
                    installAttempted: false,
                    installed: true,
                    appliedFiles: [],
                    skippedNewerLocalFiles: [],
                    removedFiles: [],
                  },
                ],
              }),
            );
          }
          return Effect.die(new Error(`unexpected provider-sync path ${request.path}`));
        },
      });
      const service = yield* buildProviderSyncService(harness);
      // No link-list read to await: the worker startup sync stays silent before listing.
      yield* Ref.set(harness.linksRef, [source]);

      expect(yield* service.removeFromLinkedMachines(cursorInstanceId)).toMatchObject({
        removedFromMachines: 1,
      });
      const requests = yield* Ref.get(harness.requests);
      const apply = requests.find((request) => request.path === PROVIDER_SYNC_PEER_APPLY_PATH);
      expect(apply).toBeDefined();
      const payload = decryptProviderSyncPayload(
        decodeProviderSyncEnvelope(apply!.body),
        receiver.privateKey,
      );
      expect(payload.action).toBe("remove");
    }).pipe(Effect.scoped),
  );

  it.effect("counts only accepted pulls that did not fail, and asks no unintended peer", () =>
    Effect.gen(function* () {
      const answers = new Map([
        ["http://refused.test", { accepted: false }],
        ["http://failed.test", { accepted: true, completed: false }],
        ["http://completed.test", { accepted: true, completed: true }],
        ["http://legacy.test", { accepted: true }],
        ["http://reverse-off.test", { accepted: true, completed: true }],
      ]);
      const links = [
        peerLinkFixture("refused", { providerLoginSync: true }),
        peerLinkFixture("failed", { providerLoginSync: true }),
        peerLinkFixture("completed", { providerLoginSync: true }),
        peerLinkFixture("legacy", { providerLoginSync: true }),
        // This machine's send toggle does not govern pulls in the reverse direction.
        peerLinkFixture("reverse-off", { providerLoginSync: false }),
        peerLinkFixture("malformed", { providerLoginSync: true }),
        peerLinkFixture("unavailable", { providerLoginSync: true }),
        peerLinkFixture("limited", { access: "approval-required" }),
        peerLinkFixture("expired", { status: "expired", providerLoginSync: true }),
      ];
      const harness = yield* makeProviderSyncServiceHarness({
        links,
        answer: (request) => {
          if (request.path !== PROVIDER_SYNC_PEER_REQUEST_INSTANCE_PATH) {
            return Effect.die(new Error(`unexpected provider-sync path ${request.path}`));
          }
          if (request.origin === "http://unavailable.test") {
            return Effect.succeed(
              Response.json({ accepted: true, completed: true }, { status: 500 }),
            );
          }
          return Effect.succeed(Response.json(answers.get(request.origin) ?? {}));
        },
      });
      const service = yield* buildProviderSyncService(harness);

      expect(
        yield* service.requestSyncFromLinkedMachines({
          instanceId: ProviderInstanceId.make("codex"),
          driver: ProviderDriverKind.make("codex"),
        }),
      ).toEqual({ machinesAsked: 2 });
      const requests = yield* Ref.get(harness.requests);
      expect(requests.map(({ origin }) => origin).sort()).toEqual(
        [
          "http://refused.test",
          "http://failed.test",
          "http://completed.test",
          "http://legacy.test",
          "http://reverse-off.test",
          "http://malformed.test",
          "http://unavailable.test",
        ].sort(),
      );
      expect(requests.map(({ body }) => body)).toEqual(
        Array.from({ length: requests.length }, () => ({
          instanceId: "codex",
          driver: "codex",
        })),
      );
    }).pipe(Effect.scoped),
  );

  it.effect("pulls only the named instance when a driver has duplicates", () =>
    Effect.gen(function* () {
      const cursorWorkInstanceId = ProviderInstanceId.make("cursor_work");
      const source = peerLinkFixture("source", { providerLoginSync: true });
      const receiver = makeProviderSyncReceiver(0);
      const harness = yield* makeProviderSyncServiceHarness({
        links: [],
        answer: (request) => {
          if (request.path === PROVIDER_SYNC_PEER_PREPARE_PATH) {
            return Effect.succeed(Response.json(exactInstancePrepareResponse(receiver)));
          }
          if (request.path === PROVIDER_SYNC_PEER_APPLY_PATH) {
            return Effect.succeed(
              Response.json({
                results: [{ ...syncedCursorResult, instanceId: "cursor_work" }],
              }),
            );
          }
          return Effect.die(new Error(`unexpected provider-sync path ${request.path}`));
        },
      });
      const service = yield* buildProviderSyncService(harness);
      yield* Deferred.await(harness.initialLinkListRead);
      yield* Ref.set(harness.settingsRef, {
        ...cursorSettings(),
        providerInstances: {
          [cursorInstanceId]: { driver: ProviderDriverKind.make("cursor"), enabled: true },
          [cursorWorkInstanceId]: { driver: ProviderDriverKind.make("cursor"), enabled: true },
        },
      });
      yield* Ref.set(harness.linksRef, [source]);

      expect(
        yield* service.handlePeerSyncRequest("source", {
          instanceId: cursorWorkInstanceId,
          driver: ProviderDriverKind.make("cursor"),
        }),
      ).toEqual({ accepted: true, completed: true });
      const requests = yield* Ref.get(harness.requests);
      const apply = requests.find((request) => request.path === PROVIDER_SYNC_PEER_APPLY_PATH);
      expect(apply).toBeDefined();
      const payload = decryptProviderSyncPayload(
        decodeProviderSyncEnvelope(apply!.body),
        receiver.privateKey,
      );
      expect(payload.providers).toHaveLength(1);
      expect(payload.providers[0]?.instance?.instanceId).toBe(cursorWorkInstanceId);
    }).pipe(Effect.scoped),
  );

  it.effect("refuses an unknown or driver-mismatched instance without contacting the peer", () =>
    Effect.gen(function* () {
      const source = peerLinkFixture("source", { providerLoginSync: true });
      const harness = yield* makeProviderSyncServiceHarness({
        links: [],
        answer: () => Effect.die(new Error("an unknown instance pull must not contact the peer")),
      });
      const service = yield* buildProviderSyncService(harness);
      yield* Deferred.await(harness.initialLinkListRead);
      yield* Ref.set(harness.settingsRef, cursorSettings());
      yield* Ref.set(harness.linksRef, [source]);

      expect(
        yield* service.handlePeerSyncRequest("source", {
          instanceId: ProviderInstanceId.make("missing"),
          driver: ProviderDriverKind.make("cursor"),
        }),
      ).toEqual({ accepted: false, completed: false });
      expect(
        yield* service.handlePeerSyncRequest("source", {
          instanceId: cursorInstanceId,
          driver: ProviderDriverKind.make("codex"),
        }),
      ).toEqual({ accepted: false, completed: false });
      expect(yield* Ref.get(harness.requests)).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("does not claim completion when the apply result answers for another instance", () =>
    Effect.gen(function* () {
      const source = peerLinkFixture("source", { providerLoginSync: true });
      const receiver = makeProviderSyncReceiver(0);
      const harness = yield* makeProviderSyncServiceHarness({
        links: [],
        answer: (request) => {
          if (request.path === PROVIDER_SYNC_PEER_PREPARE_PATH) {
            return Effect.succeed(Response.json(exactInstancePrepareResponse(receiver)));
          }
          if (request.path === PROVIDER_SYNC_PEER_APPLY_PATH) {
            return Effect.succeed(
              Response.json({ results: [{ ...syncedCursorResult, instanceId: "other" }] }),
            );
          }
          return Effect.die(new Error(`unexpected provider-sync path ${request.path}`));
        },
      });
      const service = yield* buildProviderSyncService(harness);
      yield* Deferred.await(harness.initialLinkListRead);
      yield* Ref.set(harness.settingsRef, cursorSettings());
      yield* Ref.set(harness.linksRef, [source]);

      expect(
        yield* service.handlePeerSyncRequest("source", {
          instanceId: cursorInstanceId,
          driver: ProviderDriverKind.make("cursor"),
        }),
      ).toEqual({ accepted: true, completed: false });
    }).pipe(Effect.scoped),
  );

  it.effect("does not guess unlabeled apply results among duplicate instances", () =>
    Effect.gen(function* () {
      const cursorWorkInstanceId = ProviderInstanceId.make("cursor_work");
      const receiver = makeProviderSyncReceiver(0);
      let applies = 0;
      const harness = yield* makeProviderSyncServiceHarness({
        links: [],
        answer: (request) =>
          Effect.sync(() => {
            if (request.path === PROVIDER_SYNC_PEER_PREPARE_PATH) {
              return Response.json(exactInstancePrepareResponse(receiver));
            }
            if (request.path !== PROVIDER_SYNC_PEER_APPLY_PATH) {
              throw new Error(`unexpected provider-sync path ${request.path}`);
            }
            applies += 1;
            return Response.json({
              results: [
                { ...syncedCursorResult, status: "synced" },
                { ...syncedCursorResult, status: "opted-out" },
              ],
            });
          }),
      });
      const service = yield* buildProviderSyncService(harness);
      yield* Deferred.await(harness.initialLinkListRead);
      yield* Ref.set(harness.settingsRef, {
        ...homeCursorSettings(),
        providerInstances: {
          [cursorInstanceId]: { driver: ProviderDriverKind.make("cursor"), enabled: true },
          [cursorWorkInstanceId]: { driver: ProviderDriverKind.make("cursor"), enabled: true },
        },
      });
      yield* Ref.set(harness.linksRef, [peerLinkFixture("worker", { providerLoginSync: true })]);

      expect(yield* service.syncNow).toMatchObject({ providersSynced: 0 });
      expect(applies).toBe(1);
      expect(yield* service.syncNow).toMatchObject({ providersSynced: 0 });
      expect(applies).toBe(2);
    }).pipe(Effect.scoped),
  );

  it.effect("pushes only the row's instance from an enrolled home to the chosen target", () =>
    Effect.gen(function* () {
      const cursorWorkInstanceId = ProviderInstanceId.make("cursor_work");
      const target = peerLinkFixture("worker", { providerLoginSync: true });
      const unrelated = peerLinkFixture("unrelated", { providerLoginSync: true });
      const receiver = makeProviderSyncReceiver(0);
      const harness = yield* makeProviderSyncServiceHarness({
        links: [],
        answer: (request) => {
          if (request.path === PROVIDER_SYNC_PEER_PREPARE_PATH) {
            return Effect.succeed(Response.json(exactInstancePrepareResponse(receiver)));
          }
          if (request.path === PROVIDER_SYNC_PEER_APPLY_PATH) {
            return Effect.succeed(
              Response.json({
                results: [{ ...syncedCursorResult, instanceId: "cursor_work" }],
              }),
            );
          }
          return Effect.die(new Error(`unexpected provider-sync path ${request.path}`));
        },
      });
      const service = yield* buildProviderSyncService(harness);
      yield* Deferred.await(harness.initialLinkListRead);
      // The one-way worker shape this answers: with no outgoing link,
      // the exact pull has nobody to ask.
      expect(
        yield* service.requestSyncFromLinkedMachines({
          instanceId: cursorWorkInstanceId,
          driver: ProviderDriverKind.make("cursor"),
        }),
      ).toEqual({ machinesAsked: 0 });
      yield* Ref.set(harness.settingsRef, {
        ...homeCursorSettings(),
        providerInstances: {
          [cursorInstanceId]: { driver: ProviderDriverKind.make("cursor"), enabled: true },
          [cursorWorkInstanceId]: { driver: ProviderDriverKind.make("cursor"), enabled: true },
        },
      });
      yield* Ref.set(harness.linksRef, [target, unrelated]);

      expect(
        yield* service.pushInstanceToLinkedMachine({
          targetEnvironmentId: target.stored.environmentId,
          instanceId: cursorWorkInstanceId,
          driver: ProviderDriverKind.make("cursor"),
        }),
      ).toEqual({ outcome: "completed" });
      const requests = yield* Ref.get(harness.requests);
      expect(requests.map(({ path }) => path)).toEqual([
        PROVIDER_SYNC_PEER_PREPARE_PATH,
        PROVIDER_SYNC_PEER_APPLY_PATH,
      ]);
      expect(requests.map(({ origin }) => origin)).toEqual([
        "http://worker.test",
        "http://worker.test",
      ]);
      const payload = decryptProviderSyncPayload(
        decodeProviderSyncEnvelope(requests[1]!.body),
        receiver.privateKey,
      );
      expect(payload.exactInstanceIdentity).toBe(true);
      expect(payload.providers).toHaveLength(1);
      expect(payload.providers[0]?.instance?.instanceId).toBe(cursorWorkInstanceId);
    }).pipe(Effect.scoped),
  );

  it.effect("refuses a direct push from a worker before reading or sending a sign-in", () =>
    Effect.gen(function* () {
      const target = peerLinkFixture("worker", { providerLoginSync: true });
      const harness = yield* makeProviderSyncServiceHarness({
        links: [],
        answer: () => Effect.die(new Error("a worker push must not contact the peer")),
      });
      const service = yield* buildProviderSyncService(harness);
      yield* Deferred.await(harness.initialLinkListRead);
      yield* Ref.set(harness.settingsRef, workerCursorSettings());
      yield* Ref.set(harness.linksRef, [target]);

      expect(
        yield* service.pushInstanceToLinkedMachine({
          targetEnvironmentId: target.stored.environmentId,
          instanceId: cursorInstanceId,
          driver: ProviderDriverKind.make("cursor"),
        }),
      ).toEqual({ outcome: "denied" });
      expect(yield* Ref.get(harness.requests)).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "refuses missing, limited, expired, and opted-out push targets before peer contact",
    () =>
      Effect.gen(function* () {
        const target = peerLinkFixture("worker", { providerLoginSync: true });
        const harness = yield* makeProviderSyncServiceHarness({
          links: [],
          answer: () => Effect.die(new Error("a refused push must not contact the peer")),
        });
        const service = yield* buildProviderSyncService(harness);
        yield* Deferred.await(harness.initialLinkListRead);
        yield* Ref.set(harness.settingsRef, homeCursorSettings());
        const request = {
          targetEnvironmentId: target.stored.environmentId,
          instanceId: cursorInstanceId,
          driver: ProviderDriverKind.make("cursor"),
        };

        expect(yield* service.pushInstanceToLinkedMachine(request)).toEqual({ outcome: "denied" });
        yield* Ref.set(harness.linksRef, [peerLinkFixture("worker", { providerLoginSync: false })]);
        expect(yield* service.pushInstanceToLinkedMachine(request)).toEqual({ outcome: "denied" });
        yield* Ref.set(harness.linksRef, [
          peerLinkFixture("worker", { access: "approval-required", providerLoginSync: true }),
        ]);
        expect(yield* service.pushInstanceToLinkedMachine(request)).toEqual({ outcome: "denied" });
        yield* Ref.set(harness.linksRef, [
          peerLinkFixture("worker", { status: "expired", providerLoginSync: true }),
        ]);
        expect(yield* service.pushInstanceToLinkedMachine(request)).toEqual({ outcome: "denied" });
        const changed = peerLinkFixture("worker", { providerLoginSync: true });
        yield* Ref.set(harness.linksRef, [
          {
            stored: { ...changed.stored, relinkRequired: true },
            summary: { ...changed.summary, relinkRequired: true },
          },
        ]);
        expect(yield* service.pushInstanceToLinkedMachine(request)).toEqual({ outcome: "denied" });
        expect(yield* Ref.get(harness.requests)).toEqual([]);
      }).pipe(Effect.scoped),
  );

  it.effect("refuses wrong, disabled, and withheld direct-push instances before peer contact", () =>
    Effect.gen(function* () {
      const target = peerLinkFixture("worker", { providerLoginSync: true });
      const harness = yield* makeProviderSyncServiceHarness({
        links: [],
        answer: () => Effect.die(new Error("a wrong instance push must not contact the peer")),
      });
      const service = yield* buildProviderSyncService(harness);
      yield* Deferred.await(harness.initialLinkListRead);
      yield* Ref.set(harness.settingsRef, homeCursorSettings());
      yield* Ref.set(harness.linksRef, [target]);

      expect(
        yield* service.pushInstanceToLinkedMachine({
          targetEnvironmentId: target.stored.environmentId,
          instanceId: ProviderInstanceId.make("missing"),
          driver: ProviderDriverKind.make("cursor"),
        }),
      ).toEqual({ outcome: "denied" });
      expect(
        yield* service.pushInstanceToLinkedMachine({
          targetEnvironmentId: target.stored.environmentId,
          instanceId: cursorInstanceId,
          driver: ProviderDriverKind.make("codex"),
        }),
      ).toEqual({ outcome: "denied" });
      yield* Ref.set(harness.settingsRef, {
        ...homeCursorSettings(),
        providerInstances: {
          [cursorInstanceId]: {
            driver: ProviderDriverKind.make("cursor"),
            enabled: true,
            syncToLinkedMachines: false,
          },
        },
      });
      expect(
        yield* service.pushInstanceToLinkedMachine({
          targetEnvironmentId: target.stored.environmentId,
          instanceId: cursorInstanceId,
          driver: ProviderDriverKind.make("cursor"),
        }),
      ).toEqual({ outcome: "denied" });
      yield* Ref.set(harness.settingsRef, {
        ...homeCursorSettings(),
        providerInstances: {
          [cursorInstanceId]: {
            driver: ProviderDriverKind.make("cursor"),
            enabled: false,
            syncToLinkedMachines: true,
          },
        },
      });
      expect(
        yield* service.pushInstanceToLinkedMachine({
          targetEnvironmentId: target.stored.environmentId,
          instanceId: cursorInstanceId,
          driver: ProviderDriverKind.make("cursor"),
        }),
      ).toEqual({ outcome: "denied" });
      expect(yield* Ref.get(harness.requests)).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps the worker's reason on a single account retry", () =>
    Effect.gen(function* () {
      const target = peerLinkFixture("worker", { providerLoginSync: true });
      const receiver = makeProviderSyncReceiver(0);
      const harness = yield* makeProviderSyncServiceHarness({
        links: [],
        answer: (request) =>
          Effect.succeed(
            Response.json(
              request.path === PROVIDER_SYNC_PEER_PREPARE_PATH
                ? exactInstancePrepareResponse(receiver)
                : {
                    results: [
                      {
                        ...syncedCursorResult,
                        instanceId: cursorInstanceId,
                        status: "opted-out",
                        reason: "sync-off-here",
                      },
                    ],
                  },
            ),
          ),
      });
      const service = yield* buildProviderSyncService(harness);
      yield* Deferred.await(harness.initialLinkListRead);
      yield* Ref.set(harness.settingsRef, homeCursorSettings());
      yield* Ref.set(harness.linksRef, [target]);
      expect(
        yield* service.pushInstanceToLinkedMachine({
          targetEnvironmentId: target.stored.environmentId,
          instanceId: cursorInstanceId,
          driver: ProviderDriverKind.make("cursor"),
        }),
      ).toMatchObject({
        outcome: "unavailable",
        delivery: {
          driver: "cursor",
          instanceId: cursorInstanceId,
          outcome: "declined",
          reason: "sync-off-here",
        },
      });
    }).pipe(Effect.scoped),
  );

  it.effect("reports unavailable rather than sending an empty direct push", () =>
    Effect.gen(function* () {
      const target = peerLinkFixture("worker", { providerLoginSync: true });
      const harness = yield* makeProviderSyncServiceHarness({
        links: [],
        secretStoreValues: {},
        answer: () => Effect.die(new Error("an empty sign-in push must not contact the peer")),
      });
      const service = yield* buildProviderSyncService(harness);
      yield* Deferred.await(harness.initialLinkListRead);
      yield* Ref.set(harness.settingsRef, homeCursorSettings());
      yield* Ref.set(harness.linksRef, [target]);

      expect(
        yield* service.pushInstanceToLinkedMachine({
          targetEnvironmentId: target.stored.environmentId,
          instanceId: cursorInstanceId,
          driver: ProviderDriverKind.make("cursor"),
        }),
      ).toEqual({ outcome: "unavailable", noSignIn: true });
      expect(yield* Ref.get(harness.requests)).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("does not complete a direct push for a wrong-instance apply result", () =>
    Effect.gen(function* () {
      const target = peerLinkFixture("worker", { providerLoginSync: true });
      const receiver = makeProviderSyncReceiver(0);
      const harness = yield* makeProviderSyncServiceHarness({
        links: [],
        answer: (request) => {
          if (request.path === PROVIDER_SYNC_PEER_PREPARE_PATH) {
            return Effect.succeed(Response.json(exactInstancePrepareResponse(receiver)));
          }
          if (request.path === PROVIDER_SYNC_PEER_APPLY_PATH) {
            return Effect.succeed(
              Response.json({ results: [{ ...syncedCursorResult, instanceId: "other" }] }),
            );
          }
          return Effect.die(new Error(`unexpected provider-sync path ${request.path}`));
        },
      });
      const service = yield* buildProviderSyncService(harness);
      yield* Deferred.await(harness.initialLinkListRead);
      yield* Ref.set(harness.settingsRef, homeCursorSettings());
      yield* Ref.set(harness.linksRef, [target]);

      expect(
        yield* service.pushInstanceToLinkedMachine({
          targetEnvironmentId: target.stored.environmentId,
          instanceId: cursorInstanceId,
          driver: ProviderDriverKind.make("cursor"),
        }),
      ).toEqual({ outcome: "unavailable" });
      const requests = yield* Ref.get(harness.requests);
      expect(requests.map(({ path }) => path)).toEqual([
        PROVIDER_SYNC_PEER_PREPARE_PATH,
        PROVIDER_SYNC_PEER_APPLY_PATH,
      ]);
    }).pipe(Effect.scoped),
  );
});

describe("ProviderCredentialSyncService instance identity", () => {
  const codexDriver = ProviderDriverKind.make("codex");
  const codexInstanceId = ProviderInstanceId.make("codex");
  const codexWorkInstanceId = ProviderInstanceId.make("codex_work");
  const senderEnvironmentId = EnvironmentId.make("sender");

  const codexSettings = (
    providerInstances: ServerSettings["providerInstances"],
  ): ServerSettings => ({
    ...DEFAULT_SERVER_SETTINGS,
    providerInstances,
  });

  const codexSettingsWithSignInSource = (
    providerSignInSource: ProviderSignInSource,
    providerInstances: ServerSettings["providerInstances"] = {},
    overrides: Partial<ServerSettings> = {},
  ): ServerSettings => ({
    ...codexSettings(providerInstances),
    providerSignInSource,
    ...overrides,
  });

  const pullPayloadForSettings = (input: {
    readonly settings: ServerSettings;
    readonly homeDir: string;
    readonly driver?: ProviderDriverKind;
    readonly instanceId?: ProviderInstanceId;
  }) =>
    Effect.gen(function* () {
      const driver = input.driver ?? codexDriver;
      const source = peerLinkFixture("source", { providerLoginSync: true });
      const receiver = makeProviderSyncReceiver(0);
      const harness = yield* makeProviderSyncServiceHarness({
        links: [],
        homeDir: input.homeDir,
        secretStoreValues: {},
        answer: (request) => {
          if (request.path === PROVIDER_SYNC_PEER_PREPARE_PATH) {
            return Effect.succeed(Response.json(exactInstancePrepareResponse(receiver)));
          }
          if (request.path === PROVIDER_SYNC_PEER_APPLY_PATH) {
            return Effect.succeed(Response.json({ results: [{ ...syncedCodexResult, driver }] }));
          }
          return Effect.die(new Error(`unexpected provider-sync path ${request.path}`));
        },
      });
      const service = yield* buildProviderSyncService(harness);
      yield* Deferred.await(harness.initialLinkListRead);
      yield* Ref.set(harness.settingsRef, input.settings);
      yield* Ref.set(harness.linksRef, [source]);

      yield* service.handlePeerSyncRequest("source", {
        instanceId: input.instanceId ?? ProviderInstanceId.make(String(driver)),
        driver,
      });
      const requests = yield* Ref.get(harness.requests);
      const apply = requests.find((request) => request.path === PROVIDER_SYNC_PEER_APPLY_PATH);
      if (apply === undefined) return undefined;
      const envelope = decodeProviderSyncEnvelope(apply.body);
      return decryptProviderSyncPayload(envelope, receiver.privateKey);
    });

  const syncedCodexResult = {
    driver: "codex",
    status: "synced",
    installAttempted: false,
    installed: true,
    appliedFiles: [],
    skippedNewerLocalFiles: [],
    removedFiles: [],
  };

  const writeCodexCredential = (homeDir: string, token = SECRET): void => {
    writeCredential(NodePath.join(homeDir, ".codex", "auth.json"), codexAuth(token), FIXED_NOW);
  };

  const receivePayload = (
    service: Effect.Success<ReturnType<typeof buildProviderSyncService>>,
    payload: ProviderSyncPayload,
    options?: { readonly omitSenderProof?: boolean },
  ) =>
    Effect.gen(function* () {
      const prepared = yield* service.peerPrepare(payload.sourceEnvironmentId);
      const wirePayload =
        options?.omitSenderProof === true
          ? payload
          : ({ exactInstanceIdentity: true, ...payload } satisfies ProviderSyncPayload);
      const envelope = encryptProviderSyncPayload(
        wirePayload,
        prepared.publicKey,
        prepared.handoffId,
      );
      return yield* service.peerReceive(envelope, {
        environmentId: String(payload.sourceEnvironmentId),
        sessionId: "sender-session",
      });
    });

  const codexWireInstance = (instanceId: ProviderInstanceId = codexInstanceId) => ({
    instanceId,
    driver: codexDriver,
    enabled: true,
  });

  const codexSyncPayload = (
    instanceId: ProviderInstanceId = codexInstanceId,
  ): ProviderSyncPayload => ({
    action: "sync",
    sourceEnvironmentId: senderEnvironmentId,
    sourceLabel: "Sender",
    providers: [
      {
        driver: codexDriver,
        instance: codexWireInstance(instanceId),
        files: [
          {
            relativePath: "auth.json",
            bytesBase64: Buffer.from(codexAuth(SECRET), "utf8").toString("base64"),
            updatedAtMs: FIXED_NOW,
          },
        ],
        keychain: [],
      },
    ],
  });

  const codexRemovePayload = (
    instanceId: ProviderInstanceId = codexInstanceId,
  ): ProviderSyncPayload => ({
    action: "remove",
    sourceEnvironmentId: senderEnvironmentId,
    sourceLabel: "Sender",
    providers: [
      {
        driver: codexDriver,
        instance: codexWireInstance(instanceId),
        files: [],
        keychain: [],
      },
    ],
  });

  const makeReceiveHarness = (input: {
    readonly root: string;
    readonly homeDir?: string;
    readonly settings?: ServerSettings;
    readonly stateBaseDir?: string;
    readonly environmentId?: string;
    readonly failSettings?: boolean;
    readonly failSecretRemoves?: ReadonlyArray<string>;
    readonly failSecretGets?: ReadonlyArray<string>;
    readonly providerRegistry?: Layer.Layer<ProviderRegistry.ProviderRegistry>;
    readonly providerInstallation?: Layer.Layer<ProviderInstallation.ProviderInstallation>;
    readonly answer?: (
      request: ProviderSyncSeenRequest,
      context: { readonly settingsRef: Ref.Ref<ServerSettings> },
    ) => Effect.Effect<Response>;
  }) =>
    makeProviderSyncServiceHarness({
      links: [],
      homeDir: input.homeDir ?? NodePath.join(input.root, "home"),
      env: { PATH: NodePath.join(input.root, "bin") },
      secretStoreValues: {},
      ...(input.settings === undefined ? {} : { initialSettings: input.settings }),
      ...(input.failSettings === undefined ? {} : { failSettings: input.failSettings }),
      ...(input.failSecretRemoves === undefined
        ? {}
        : { failSecretRemoves: input.failSecretRemoves }),
      ...(input.failSecretGets === undefined ? {} : { failSecretGets: input.failSecretGets }),
      stateBaseDir: input.stateBaseDir ?? NodePath.join(input.root, "state"),
      ...(input.environmentId === undefined ? {} : { environmentId: input.environmentId }),
      ...(input.providerRegistry === undefined ? {} : { providerRegistry: input.providerRegistry }),
      ...(input.providerInstallation === undefined
        ? {}
        : { providerInstallation: input.providerInstallation }),
      answer:
        input.answer ?? (() => Effect.die(new Error("direct peer receive must not use peer HTTP"))),
    });

  it.effect(
    "mirrors local sign-in profiles without transferring accounts or enabling API billing",
    () =>
      Effect.gen(function* () {
        const root = tempDir();
        const mini = ProviderDriverKind.make("minimaxCode");
        const nexus = ProviderDriverKind.make("nexus");
        const miniId = ProviderInstanceId.make("minimax-cn");
        const qoder = ProviderDriverKind.make("qoder");
        const qoderId = ProviderInstanceId.make("local-qoder");
        const nexusId = ProviderInstanceId.make("nexus");
        try {
          writeExecutable(NodePath.join(root, "bin", "mcode"));
          writeExecutable(NodePath.join(root, "bin", "opencode"));
          writeExecutable(NodePath.join(root, "bin", "qodercli"));
          const receiver = yield* makeReceiveHarness({ root, settings: codexSettings({}) });
          const service = yield* buildProviderSyncService(receiver);
          const source = codexSettings({
            [miniId]: {
              driver: mini,
              enabled: true,
              config: { region: "cn", billing: "api", binaryPath: "/local/mcode" },
            },
            [nexusId]: { driver: nexus, enabled: true },
            [qoderId]: { driver: qoder, enabled: true },
          });
          for (const [driver, instanceId] of [
            [mini, miniId],
            [nexus, nexusId],
            [qoder, qoderId],
          ] as const) {
            const payload = yield* pullPayloadForSettings({
              driver,
              instanceId,
              settings: { ...source, homeEnvironmentIds: [EnvironmentId.make("receiver")] },
              homeDir: NodePath.join(root, "sender"),
            });
            expect(payload?.providers).toEqual([
              {
                driver,
                instance: {
                  driver,
                  instanceId,
                  enabled: true,
                  ...(driver === mini ? { miniMaxRegion: "cn" } : {}),
                },
                files: [],
                keychain: [],
              },
            ]);
            if (!payload) return;
            const response = yield* receivePayload(service, {
              ...payload,
              sourceEnvironmentId: senderEnvironmentId,
            });
            expect(response.results[0]).toMatchObject({
              status: "sign-in-here",
              installed: true,
              installAttempted: false,
            });
          }
          expect((yield* Ref.get(receiver.settingsRef)).providerInstances).toMatchObject({
            [miniId]: {
              driver: mini,
              enabled: true,
              config: { region: "cn", billing: "subscription" },
            },
            [nexusId]: { driver: nexus, enabled: true },
            [qoderId]: { driver: qoder, enabled: true },
          });
        } finally {
          cleanup(root);
        }
      }).pipe(Effect.scoped),
  );

  it.effect(
    "keeps local account settings and refuses conflicting or credential-bearing profiles",
    () =>
      Effect.gen(function* () {
        const root = tempDir();
        try {
          writeExecutable(NodePath.join(root, "bin", "mcode"));
          const driver = ProviderDriverKind.make("minimaxCode");
          const existingId = ProviderInstanceId.make("existing-account");
          const blockedId = ProviderInstanceId.make("disabled-account");
          const local = { driver, enabled: true, config: { region: "global", billing: "api" } };
          const settings = codexSettings({
            [existingId]: local,
            [blockedId]: { ...local, enabled: false },
            [codexWorkInstanceId]: { driver: codexDriver, enabled: true },
          });
          const receiver = yield* makeReceiveHarness({ root, settings });
          const service = yield* buildProviderSyncService(receiver);
          const request = (instanceId: ProviderInstanceId) => ({
            driver,
            instance: { instanceId, driver, enabled: true, miniMaxRegion: "cn" as const },
            files: [],
            keychain: [],
          });
          const credentials = request(ProviderInstanceId.make("bad-profile"));
          const response = yield* receivePayload(service, {
            action: "sync",
            sourceEnvironmentId: senderEnvironmentId,
            sourceLabel: "Sender",
            providers: [
              request(existingId),
              request(blockedId),
              request(codexWorkInstanceId),
              request(codexInstanceId),
              {
                ...credentials,
                instance: { ...credentials.instance, secretEnvironment: ["API_KEY"] },
              },
            ],
          });
          expect(response.results.map((result) => result.reason)).toEqual([
            "sign-in-here",
            "turned-off-here",
            "instance-mismatch",
            "instance-mismatch",
            "instance-mismatch",
          ]);
          expect((yield* Ref.get(receiver.settingsRef)).providerInstances).toEqual(
            settings.providerInstances,
          );
        } finally {
          cleanup(root);
        }
      }).pipe(Effect.scoped),
  );

  const writeLegacyCodexProvenance = (input: {
    readonly stateBaseDir: string;
    readonly credentialPath: string;
  }): void => {
    const provenancePath = NodePath.join(input.stateBaseDir, "userdata", "provider-sync.json");
    NodeFS.mkdirSync(NodePath.dirname(provenancePath), { recursive: true });
    NodeFS.writeFileSync(
      provenancePath,
      JSON.stringify({
        version: 2,
        incoming: {
          codex: {
            sourceEnvironmentId: String(senderEnvironmentId),
            sourceLabel: "Sender",
            syncedAtMs: FIXED_NOW,
            senderSessionId: "sender-session",
            synced: [
              {
                location: { kind: "file", path: input.credentialPath },
                digest: credentialDigest(Buffer.from(codexAuth(SECRET), "utf8")),
                updatedAtMs: FIXED_NOW,
              },
            ],
          },
        },
      }),
      { mode: 0o600 },
    );
  };

  it.effect("sends the ambient Codex credential only for the unambiguous default instance", () =>
    Effect.gen(function* () {
      const homeDir = tempDir();
      try {
        writeCodexCredential(homeDir);
        const payload = yield* pullPayloadForSettings({
          homeDir,
          settings: codexSettings({}),
        });
        expect(payload?.exactInstanceIdentity).toBe(true);
        expect(payload?.providers).toHaveLength(1);
        expect(payload?.providers[0]?.files).toHaveLength(1);
        expect(payload?.providers[0]?.files[0]?.bytesBase64).toBe(
          Buffer.from(codexAuth(SECRET), "utf8").toString("base64"),
        );
      } finally {
        cleanup(homeDir);
      }
    }).pipe(Effect.scoped),
  );

  it.effect(
    "never sends ambient Codex credentials for custom or managed credential identities",
    () =>
      Effect.gen(function* () {
        const cases: ReadonlyArray<readonly [string, (homeDir: string) => ProviderInstanceConfig]> =
          [
            [
              "homePath",
              (homeDir) => ({
                driver: codexDriver,
                enabled: true,
                config: { homePath: NodePath.join(homeDir, "custom-codex-home") },
              }),
            ],
            [
              "shadowHomePath",
              (homeDir) => ({
                driver: codexDriver,
                enabled: true,
                config: { shadowHomePath: NodePath.join(homeDir, "shadow-codex-home") },
              }),
            ],
            [
              "CODEX_HOME override",
              () => ({
                driver: codexDriver,
                enabled: true,
                environment: [{ name: "CODEX_HOME", value: "inline-home", sensitive: false }],
              }),
            ],
            [
              "credential environment override",
              () => ({
                driver: codexDriver,
                enabled: true,
                environment: [{ name: "OPENAI_API_KEY", value: "inline-key", sensitive: true }],
              }),
            ],
            [
              "binaryPath",
              () => ({
                driver: codexDriver,
                enabled: true,
                config: { binaryPath: "/opt/codex-wrapper" },
              }),
            ],
            [
              "launchArgs",
              () => ({
                driver: codexDriver,
                enabled: true,
                config: { launchArgs: "--profile work" },
              }),
            ],
            [
              "managed setup",
              () => ({
                driver: codexDriver,
                enabled: true,
                config: { setupMode: "managed" },
              }),
            ],
          ];
        for (const [, instanceFor] of cases) {
          const homeDir = tempDir();
          try {
            writeCodexCredential(homeDir);
            const payload = yield* pullPayloadForSettings({
              homeDir,
              settings: codexSettings({
                [codexInstanceId]: instanceFor(homeDir),
              }),
            });
            expect(payload).toBeUndefined();
          } finally {
            cleanup(homeDir);
          }
        }
      }).pipe(Effect.scoped),
  );

  it.effect("never sends ambient Devin credentials for a pooled-account identity", () =>
    Effect.gen(function* () {
      const homeDir = tempDir();
      const devinDriver = ProviderDriverKind.make("devin");
      const devinInstanceId = ProviderInstanceId.make("devin");
      try {
        writeCredential(
          NodePath.join(homeDir, ".local/share/devin/credentials.toml"),
          "windsurf_api_key = 'pooled-account-token'",
          FIXED_NOW,
        );
        const payload = yield* pullPayloadForSettings({
          homeDir,
          driver: devinDriver,
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            providerInstances: {
              [devinInstanceId]: {
                driver: devinDriver,
                enabled: true,
                config: { accountsDirectory: NodePath.join(homeDir, "devin-accounts") },
              },
            },
          },
        });
        expect(payload).toBeUndefined();
      } finally {
        cleanup(homeDir);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("never sends host OpenCode credentials for an external server identity", () =>
    Effect.gen(function* () {
      const homeDir = tempDir();
      const openCodeDriver = ProviderDriverKind.make("opencode");
      try {
        writeCredential(
          NodePath.join(homeDir, ".local/share/opencode/auth.json"),
          JSON.stringify({ openai: { type: "api", key: SECRET } }),
          FIXED_NOW,
        );
        const payload = yield* pullPayloadForSettings({
          homeDir,
          driver: openCodeDriver,
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            providerInstances: {
              [ProviderInstanceId.make("opencode")]: {
                driver: openCodeDriver,
                enabled: true,
                config: { serverUrl: "https://opencode.example.test" },
              },
            },
          },
        });
        expect(payload).toBeUndefined();
      } finally {
        cleanup(homeDir);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("sends a sole custom OpenCode instance's unambiguous host sign-in exactly", () =>
    Effect.gen(function* () {
      const homeDir = tempDir();
      const openCodeDriver = ProviderDriverKind.make("opencode");
      const openCodeWorkInstanceId = ProviderInstanceId.make("opencode_work");
      try {
        writeCredential(
          NodePath.join(homeDir, ".local/share/opencode/auth.json"),
          JSON.stringify({ openai: { type: "api", key: SECRET } }),
          FIXED_NOW,
        );
        const payload = yield* pullPayloadForSettings({
          homeDir,
          driver: openCodeDriver,
          instanceId: openCodeWorkInstanceId,
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            providerInstances: {
              [openCodeWorkInstanceId]: {
                driver: openCodeDriver,
                enabled: true,
              },
            },
          },
        });
        expect(payload?.providers[0]?.instance?.instanceId).toBe(openCodeWorkInstanceId);
        expect(payload?.providers[0]?.files[0]?.relativePath).toBe("opencode/auth.json");
      } finally {
        cleanup(homeDir);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("sends no ambient Codex credential when more than one instance can own it", () =>
    Effect.gen(function* () {
      for (const explicitDefault of [false, true]) {
        const homeDir = tempDir();
        try {
          writeCodexCredential(homeDir);
          const payload = yield* pullPayloadForSettings({
            homeDir,
            settings: codexSettings({
              ...(explicitDefault
                ? { [codexInstanceId]: { driver: codexDriver, enabled: true } }
                : {}),
              [codexWorkInstanceId]: { driver: codexDriver, enabled: true },
            }),
          });
          expect(payload).toBeUndefined();
        } finally {
          cleanup(homeDir);
        }
      }
    }).pipe(Effect.scoped),
  );

  it.effect(
    "treats enabled siblings with only non-credential launch settings as sharing the ambient Codex credential",
    () =>
      Effect.gen(function* () {
        const cases: ReadonlyArray<readonly [string, ProviderInstanceConfig]> = [
          [
            "OPENAI_BASE_URL",
            {
              driver: codexDriver,
              enabled: true,
              environment: [
                { name: "OPENAI_BASE_URL", value: "http://127.0.0.1:8317/v1", sensitive: false },
              ],
            },
          ],
          [
            "binaryPath",
            {
              driver: codexDriver,
              enabled: true,
              config: { binaryPath: "/opt/codex-wrapper" },
            },
          ],
          [
            "launchArgs",
            {
              driver: codexDriver,
              enabled: true,
              config: { launchArgs: "--profile work" },
            },
          ],
        ];
        for (const [label, sibling] of cases) {
          const homeDir = tempDir();
          try {
            writeCodexCredential(homeDir);
            const payload = yield* pullPayloadForSettings({
              homeDir,
              settings: codexSettings({
                [codexInstanceId]: { driver: codexDriver, enabled: true },
                [ProviderInstanceId.make("codex_work")]: sibling,
              }),
            });
            expect(payload, label).toBeUndefined();
          } finally {
            cleanup(homeDir);
          }
        }
      }).pipe(Effect.scoped),
  );

  it.effect(
    "sends the ambient Codex credential when extra instances are isolated, managed, or disabled",
    () =>
      Effect.gen(function* () {
        const homeDir = tempDir();
        try {
          writeCodexCredential(homeDir);
          const hubId = ProviderInstanceId.make("codex_hub");
          const managedId = ProviderInstanceId.make("codex_managed");
          const disabledId = ProviderInstanceId.make("codex_disabled");
          const payload = yield* pullPayloadForSettings({
            homeDir,
            settings: codexSettings({
              [codexInstanceId]: { driver: codexDriver, enabled: true },
              [hubId]: {
                driver: codexDriver,
                enabled: true,
                config: { homePath: NodePath.join(homeDir, ".codex_hub") },
                environment: [
                  { name: "OPENAI_BASE_URL", value: "http://127.0.0.1:8317/v1", sensitive: false },
                ],
              },
              [managedId]: {
                driver: codexDriver,
                enabled: true,
                config: { setupMode: "managed" },
              },
              [disabledId]: {
                driver: codexDriver,
                enabled: false,
              },
            }),
          });
          expect(payload?.providers).toHaveLength(1);
          expect(payload?.providers[0]?.instance?.instanceId).toBe(codexInstanceId);
          expect(payload?.providers[0]?.files[0]?.relativePath).toBe("auth.json");
        } finally {
          cleanup(homeDir);
        }
      }).pipe(Effect.scoped),
  );

  it.effect("keeps explicit opt-outs enforced even when extra instances are isolated", () =>
    Effect.gen(function* () {
      const homeDir = tempDir();
      try {
        writeCodexCredential(homeDir);
        const hubId = ProviderInstanceId.make("codex_hub");
        const payload = yield* pullPayloadForSettings({
          homeDir,
          settings: codexSettings({
            [codexInstanceId]: {
              driver: codexDriver,
              enabled: true,
              syncToLinkedMachines: false,
            },
            [hubId]: {
              driver: codexDriver,
              enabled: true,
              config: { homePath: NodePath.join(homeDir, ".codex_hub") },
            },
          }),
        });
        expect(payload).toBeUndefined();
      } finally {
        cleanup(homeDir);
      }
    }).pipe(Effect.scoped),
  );

  it.effect(
    "sends the ambient Devin credential when a second Devin instance uses a pooled accounts directory",
    () =>
      Effect.gen(function* () {
        const homeDir = tempDir();
        const devinDriver = ProviderDriverKind.make("devin");
        const devinDefault = ProviderInstanceId.make("devin");
        const devinPool = ProviderInstanceId.make("devin_pool");
        try {
          writeCredential(
            NodePath.join(homeDir, ".local/share/devin/credentials.toml"),
            `windsurf_api_key = "${SECRET}"\n`,
            FIXED_NOW,
          );
          const payload = yield* pullPayloadForSettings({
            homeDir,
            driver: devinDriver,
            instanceId: devinDefault,
            settings: {
              ...DEFAULT_SERVER_SETTINGS,
              providerInstances: {
                [devinDefault]: { driver: devinDriver, enabled: true },
                [devinPool]: {
                  driver: devinDriver,
                  enabled: true,
                  config: { accountsDirectory: NodePath.join(homeDir, ".devin-pool") },
                },
              },
            },
          });
          expect(payload?.providers).toHaveLength(1);
          expect(payload?.providers[0]?.instance?.instanceId).toBe(devinDefault);
          expect(payload?.providers[0]?.files[0]?.relativePath).toBe("credentials.toml");
        } finally {
          cleanup(homeDir);
        }
      }).pipe(Effect.scoped),
  );

  it.effect("sends a safe registry ACP sign-in only with its exact agent identity", () =>
    Effect.gen(function* () {
      const homeDir = tempDir();
      const registryDriver = ProviderDriverKind.make("acpRegistry");
      const registryInstanceId = ProviderInstanceId.make("acpRegistry_glm");
      try {
        writeCredential(
          NodePath.join(homeDir, ".config/glm-acp-agent/credentials.json"),
          JSON.stringify({ token: SECRET }),
          FIXED_NOW,
        );
        const payload = yield* pullPayloadForSettings({
          homeDir,
          driver: registryDriver,
          instanceId: registryInstanceId,
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            providerInstances: {
              [registryInstanceId]: {
                driver: registryDriver,
                enabled: true,
                config: { source: "registry", agentId: "glm-acp-agent" },
              },
            },
          },
        });
        expect(payload?.providers[0]?.instance).toMatchObject({
          instanceId: registryInstanceId,
          agentId: "glm-acp-agent",
        });
        expect(payload?.providers[0]?.files[0]?.relativePath).toBe(
          "glm-acp-agent/credentials.json",
        );
      } finally {
        cleanup(homeDir);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("does not send an unsafe custom ACP registry instance", () =>
    Effect.gen(function* () {
      const source = peerLinkFixture("source", { providerLoginSync: true });
      const registryDriver = ProviderDriverKind.make("acpRegistry");
      const harness = yield* makeProviderSyncServiceHarness({
        links: [],
        initialSettings: {
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: {
            [ProviderInstanceId.make("acpRegistry_local")]: {
              driver: registryDriver,
              enabled: true,
              config: { source: "local", agentId: "glm-acp-agent", commandPath: "/tmp/agent" },
            },
          },
        },
        secretStoreValues: {},
        answer: () => Effect.die(new Error("unsafe ACP instance reached a peer")),
      });
      const service = yield* buildProviderSyncService(harness);
      yield* Deferred.await(harness.initialLinkListRead);
      yield* Ref.set(harness.linksRef, [source]);
      expect(
        yield* service.handlePeerSyncRequest("source", {
          instanceId: ProviderInstanceId.make("acpRegistry_local"),
          driver: registryDriver,
        }),
      ).toEqual({
        accepted: false,
        completed: false,
      });
      expect(yield* Ref.get(harness.requests)).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("receives credentials into the exact unambiguous default instance", () =>
    Effect.gen(function* () {
      const root = tempDir();
      try {
        writeExecutable(NodePath.join(root, "bin", "codex"));
        const harness = yield* makeReceiveHarness({ root });
        const service = yield* buildProviderSyncService(harness);
        expect((yield* service.peerPrepare(senderEnvironmentId)).exactInstanceIdentity).toBe(true);
        const response = yield* receivePayload(service, codexSyncPayload());
        expect(response.results[0]?.status).toBe("synced");
        expect(
          NodeFS.readFileSync(NodePath.join(root, "home", ".codex", "auth.json"), "utf8"),
        ).toBe(codexAuth(SECRET));
      } finally {
        cleanup(root);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("records sender provenance for an unchanged exact credential", () =>
    Effect.gen(function* () {
      const root = tempDir();
      const stateBaseDir = NodePath.join(root, "state");
      const credentialPath = NodePath.join(root, "home", ".codex", "auth.json");
      try {
        writeExecutable(NodePath.join(root, "bin", "codex"));
        writeCredential(credentialPath, codexAuth(SECRET), FIXED_NOW);
        const harness = yield* makeReceiveHarness({ root, stateBaseDir });
        const service = yield* buildProviderSyncService(harness);
        const response = yield* receivePayload(service, codexSyncPayload());
        expect(response.results[0]?.status).toBe("synced");
        const provenancePath = NodePath.join(stateBaseDir, "userdata", "provider-sync.json");
        const provenance = JSON.parse(NodeFS.readFileSync(provenancePath, "utf8")) as {
          incoming: {
            "instance:codex"?: {
              synced: Array<{ location: { kind: string; path?: string }; digest: string }>;
            };
          };
        };
        expect(provenance.incoming["instance:codex"]?.synced).toEqual([
          {
            location: { kind: "file", path: credentialPath },
            digest: credentialDigest(Buffer.from(codexAuth(SECRET), "utf8")),
            updatedAtMs: FIXED_NOW,
          },
        ]);
      } finally {
        cleanup(root);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("fails a credential sync whose provenance cannot be recorded", () =>
    Effect.gen(function* () {
      const root = tempDir();
      const stateBaseDir = NodePath.join(root, "state");
      try {
        writeExecutable(NodePath.join(root, "bin", "codex"));
        NodeFS.mkdirSync(NodePath.join(stateBaseDir, "userdata", "provider-sync.json"), {
          recursive: true,
        });
        const harness = yield* makeReceiveHarness({ root, stateBaseDir });
        const service = yield* buildProviderSyncService(harness);
        const outcome = yield* receivePayload(service, codexSyncPayload()).pipe(Effect.result);
        expect(outcome._tag).toBe("Failure");
        expect(NodeFS.existsSync(NodePath.join(root, "home", ".codex", "auth.json"))).toBe(true);
      } finally {
        cleanup(root);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("refuses exact-looking ambient credentials without sender ownership proof", () =>
    Effect.gen(function* () {
      const root = tempDir();
      try {
        writeExecutable(NodePath.join(root, "bin", "codex"));
        const harness = yield* makeReceiveHarness({ root });
        const service = yield* buildProviderSyncService(harness);
        const response = yield* receivePayload(service, codexSyncPayload(), {
          omitSenderProof: true,
        });
        expect(response.results[0]?.status).toBe("error");
        expect(NodeFS.existsSync(NodePath.join(root, "home", ".codex", "auth.json"))).toBe(false);
      } finally {
        cleanup(root);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("refuses a mismatched Codex instance instead of creating an ambient owner", () =>
    Effect.gen(function* () {
      const root = tempDir();
      try {
        writeExecutable(NodePath.join(root, "bin", "codex"));
        const harness = yield* makeReceiveHarness({ root });
        const service = yield* buildProviderSyncService(harness);
        const response = yield* receivePayload(service, codexSyncPayload(codexWorkInstanceId));
        expect(response.results[0]?.status).toBe("error");
        expect(NodeFS.existsSync(NodePath.join(root, "home", ".codex", "auth.json"))).toBe(false);

        const legacyPayload = codexSyncPayload();
        const { instance: _omit, ...legacyProvider } = legacyPayload.providers[0]!;
        const legacyResponse = yield* receivePayload(service, {
          ...legacyPayload,
          providers: [legacyProvider],
        });
        expect(legacyResponse.results[0]?.status).toBe("error");
        expect(NodeFS.existsSync(NodePath.join(root, "home", ".codex", "auth.json"))).toBe(false);
      } finally {
        cleanup(root);
      }
    }).pipe(Effect.scoped),
  );

  it.effect(
    "does not apply exact incoming ambient credentials once local ownership is ambiguous",
    () =>
      Effect.gen(function* () {
        const root = tempDir();
        try {
          writeExecutable(NodePath.join(root, "bin", "codex"));
          const harness = yield* makeReceiveHarness({
            root,
            settings: codexSettings({
              [codexInstanceId]: { driver: codexDriver, enabled: true },
              [codexWorkInstanceId]: { driver: codexDriver, enabled: true },
            }),
          });
          const service = yield* buildProviderSyncService(harness);
          const response = yield* receivePayload(service, codexSyncPayload());
          expect(response.results[0]?.status).toBe("error");
          // The sender can name why: a sibling account shares the CLI's one sign-in file.
          expect(response.results[0]?.reason).toBe("shared-sign-in");
          expect(NodeFS.existsSync(NodePath.join(root, "home", ".codex", "auth.json"))).toBe(false);
        } finally {
          cleanup(root);
        }
      }).pipe(Effect.scoped),
  );

  it.effect("does not resurrect a tombstoned instance or write its credential", () =>
    Effect.gen(function* () {
      const root = tempDir();
      try {
        writeExecutable(NodePath.join(root, "bin", "codex"));
        const harness = yield* makeReceiveHarness({
          root,
          settings: {
            ...codexSettings({}),
            removedProviderInstanceIds: [codexInstanceId],
          },
        });
        const service = yield* buildProviderSyncService(harness);
        const response = yield* receivePayload(service, codexSyncPayload());
        // Removing it here was a choice: report it, and never recreate it.
        expect(response.results[0]?.status).toBe("opted-out");
        expect(response.results[0]?.reason).toBe("removed-here");
        expect(NodeFS.existsSync(NodePath.join(root, "home", ".codex", "auth.json"))).toBe(false);
        expect(
          (yield* Ref.get(harness.settingsRef)).providerInstances[codexInstanceId],
        ).toBeUndefined();
      } finally {
        cleanup(root);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("does not apply exact incoming credentials to a custom local credential home", () =>
    Effect.gen(function* () {
      const root = tempDir();
      try {
        writeExecutable(NodePath.join(root, "bin", "codex"));
        const harness = yield* makeReceiveHarness({
          root,
          settings: codexSettings({
            [codexInstanceId]: {
              driver: codexDriver,
              enabled: true,
              config: { homePath: NodePath.join(root, "custom-codex-home") },
            },
          }),
        });
        const service = yield* buildProviderSyncService(harness);
        const response = yield* receivePayload(service, codexSyncPayload());
        expect(response.results[0]?.status).toBe("error");
        expect(NodeFS.existsSync(NodePath.join(root, "home", ".codex", "auth.json"))).toBe(false);
      } finally {
        cleanup(root);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("reports an unusable incoming credential as refused, not synced", () =>
    Effect.gen(function* () {
      const root = tempDir();
      try {
        writeExecutable(NodePath.join(root, "bin", "codex"));
        const harness = yield* makeReceiveHarness({ root });
        const service = yield* buildProviderSyncService(harness);
        const payload = codexSyncPayload();
        const response = yield* receivePayload(service, {
          ...payload,
          providers: [
            {
              ...payload.providers[0]!,
              files: [
                {
                  relativePath: "auth.json",
                  bytesBase64: Buffer.from("not json").toString("base64"),
                  updatedAtMs: FIXED_NOW,
                },
              ],
            },
          ],
        });
        expect(response.results[0]?.status).toBe("error");
        expect(NodeFS.existsSync(NodePath.join(root, "home", ".codex", "auth.json"))).toBe(false);
      } finally {
        cleanup(root);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("reports an empty scoped credential as refused, not delivered", () =>
    Effect.gen(function* () {
      const root = tempDir();
      const cursorDriver = ProviderDriverKind.make("cursor");
      const cursorInstanceId = ProviderInstanceId.make("cursor");
      const secretName = `provider-auth-${credentialDigest(new TextEncoder().encode("6:cursorcursor"))}`;
      try {
        const harness = yield* makeReceiveHarness({
          root,
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            providerInstances: {
              [cursorInstanceId]: { driver: cursorDriver, enabled: true },
            },
          },
        });
        const service = yield* buildProviderSyncService(harness);
        const response = yield* receivePayload(service, {
          action: "sync",
          sourceEnvironmentId: senderEnvironmentId,
          sourceLabel: "Sender",
          providers: [
            {
              driver: cursorDriver,
              instance: { instanceId: cursorInstanceId, driver: cursorDriver, enabled: true },
              files: [],
              keychain: [
                {
                  service: `${CREDENTIAL_STORE_SERVICE_PREFIX}cursor`,
                  account: "cursor",
                  valueBase64: "",
                  updatedAtMs: FIXED_NOW,
                },
              ],
            },
          ],
        });
        expect(response.results[0]?.status).toBe("error");
        expect((yield* Ref.get(harness.secretsRef)).has(secretName)).toBe(false);
      } finally {
        cleanup(root);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("reports a kept-newer local credential as opted-out, preserving it", () =>
    Effect.gen(function* () {
      const root = tempDir();
      try {
        writeExecutable(NodePath.join(root, "bin", "codex"));
        const harness = yield* makeReceiveHarness({ root });
        const service = yield* buildProviderSyncService(harness);
        const credentialPath = NodePath.join(root, "home", ".codex", "auth.json");
        writeCredential(credentialPath, codexAuth("local-newer"), FIXED_NOW + 60_000);
        const response = yield* receivePayload(service, codexSyncPayload());
        expect(response.results[0]?.status).toBe("opted-out");
        expect(response.results[0]?.skippedNewerLocalFiles).toEqual([credentialPath]);
        expect(response.results[0]).toMatchObject({ keptNewerLocal: true });
        expect(NodeFS.readFileSync(credentialPath, "utf8")).toBe(codexAuth("local-newer"));
      } finally {
        cleanup(root);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("reports a scoped secret declined for a newer local value as not synced", () =>
    Effect.gen(function* () {
      const root = tempDir();
      const stateBaseDir = NodePath.join(root, "state");
      const cursorDriver = ProviderDriverKind.make("cursor");
      const cursorInstanceId = ProviderInstanceId.make("cursor");
      const secretName = `provider-auth-${credentialDigest(new TextEncoder().encode("6:cursorcursor"))}`;
      writeCredential(
        NodePath.join(stateBaseDir, "userdata", "secrets", `${secretName}.bin`),
        "local-cursor-key",
        FIXED_NOW + 60_000,
      );
      try {
        const harness = yield* makeReceiveHarness({
          root,
          stateBaseDir,
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            providerInstances: {
              [cursorInstanceId]: { driver: cursorDriver, enabled: true },
            },
          },
        });
        yield* Ref.update(harness.secretsRef, (secrets) =>
          new Map(secrets).set(secretName, new TextEncoder().encode("local-cursor-key")),
        );
        const service = yield* buildProviderSyncService(harness);
        const response = yield* receivePayload(service, {
          action: "sync",
          sourceEnvironmentId: senderEnvironmentId,
          sourceLabel: "Sender",
          providers: [
            {
              driver: cursorDriver,
              instance: { instanceId: cursorInstanceId, driver: cursorDriver, enabled: true },
              files: [],
              keychain: [
                {
                  service: `${CREDENTIAL_STORE_SERVICE_PREFIX}cursor`,
                  account: "cursor",
                  valueBase64: Buffer.from("incoming-cursor-key", "utf8").toString("base64"),
                  updatedAtMs: FIXED_NOW,
                },
              ],
            },
          ],
        });
        expect(response.results[0]?.status).toBe("opted-out");
        expect(response.results[0]).toMatchObject({ keptNewerLocal: true });
        expect(new TextDecoder().decode((yield* Ref.get(harness.secretsRef)).get(secretName))).toBe(
          "local-cursor-key",
        );
      } finally {
        cleanup(root);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("reports synced for an empty install-only notification", () =>
    Effect.gen(function* () {
      const root = tempDir();
      try {
        writeExecutable(NodePath.join(root, "bin", "codex"));
        const harness = yield* makeReceiveHarness({ root });
        const service = yield* buildProviderSyncService(harness);
        const payload = codexSyncPayload();
        const response = yield* receivePayload(service, {
          ...payload,
          providers: [{ ...payload.providers[0]!, files: [], keychain: [] }],
        });
        expect(response.results[0]?.status).toBe("synced");
      } finally {
        cleanup(root);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("applies a credential once an opted-out instance re-enables sync", () =>
    Effect.gen(function* () {
      const root = tempDir();
      try {
        writeExecutable(NodePath.join(root, "bin", "codex"));
        const harness = yield* makeReceiveHarness({
          root,
          settings: codexSettings({
            [codexInstanceId]: {
              driver: codexDriver,
              enabled: true,
              syncToLinkedMachines: false,
            },
          }),
        });
        const service = yield* buildProviderSyncService(harness);
        const credentialPath = NodePath.join(root, "home", ".codex", "auth.json");
        expect((yield* receivePayload(service, codexSyncPayload())).results[0]?.status).toBe(
          "opted-out",
        );
        expect(NodeFS.existsSync(credentialPath)).toBe(false);
        yield* Ref.update(harness.settingsRef, (current) => ({
          ...current,
          providerInstances: {
            [codexInstanceId]: {
              driver: codexDriver,
              enabled: true,
              syncToLinkedMachines: true,
            },
          },
        }));
        expect((yield* receivePayload(service, codexSyncPayload())).results[0]?.status).toBe(
          "synced",
        );
        expect(NodeFS.existsSync(credentialPath)).toBe(true);
      } finally {
        cleanup(root);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("removes exact synced credentials even after ownership later becomes ambiguous", () =>
    Effect.gen(function* () {
      const root = tempDir();
      try {
        writeExecutable(NodePath.join(root, "bin", "codex"));
        const harness = yield* makeReceiveHarness({ root });
        const service = yield* buildProviderSyncService(harness);
        expect((yield* receivePayload(service, codexSyncPayload())).results[0]?.status).toBe(
          "synced",
        );
        const credentialPath = NodePath.join(root, "home", ".codex", "auth.json");
        expect(NodeFS.existsSync(credentialPath)).toBe(true);

        expect((yield* receivePayload(service, codexRemovePayload())).results[0]?.status).toBe(
          "removed",
        );
        expect(NodeFS.existsSync(credentialPath)).toBe(false);

        expect((yield* receivePayload(service, codexSyncPayload())).results[0]?.status).toBe(
          "synced",
        );
        expect(NodeFS.existsSync(credentialPath)).toBe(true);
        yield* Ref.update(harness.settingsRef, (current) => ({
          ...current,
          providerInstances: {
            ...current.providerInstances,
            [codexWorkInstanceId]: { driver: codexDriver, enabled: true },
          },
        }));
        expect((yield* receivePayload(service, codexRemovePayload())).results[0]?.status).toBe(
          "removed",
        );
        expect(NodeFS.existsSync(credentialPath)).toBe(false);
      } finally {
        cleanup(root);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("migrates legacy removal provenance only for a single unambiguous identity", () =>
    Effect.gen(function* () {
      for (const multiple of [false, true]) {
        const root = tempDir();
        try {
          writeExecutable(NodePath.join(root, "bin", "codex"));
          const credentialPath = NodePath.join(root, "home", ".codex", "auth.json");
          writeCredential(credentialPath, codexAuth(SECRET), FIXED_NOW);
          const stateBaseDir = NodePath.join(root, "state");
          writeLegacyCodexProvenance({ stateBaseDir, credentialPath });
          const harness = yield* makeReceiveHarness({
            root,
            stateBaseDir,
            ...(multiple
              ? {
                  settings: codexSettings({
                    [codexInstanceId]: { driver: codexDriver, enabled: true },
                    [codexWorkInstanceId]: { driver: codexDriver, enabled: true },
                  }),
                }
              : {}),
          });
          const service = yield* buildProviderSyncService(harness);
          const response = yield* receivePayload(service, codexRemovePayload());
          expect(response.results[0]?.status).toBe(multiple ? "error" : "removed");
          expect(NodeFS.existsSync(credentialPath)).toBe(multiple);
          const stored = JSON.parse(
            NodeFS.readFileSync(
              NodePath.join(stateBaseDir, "userdata", "provider-sync.json"),
              "utf8",
            ),
          ) as { incoming: Record<string, unknown> };
          expect(stored.incoming.codex !== undefined).toBe(multiple);
        } finally {
          cleanup(root);
        }
      }
    }).pipe(Effect.scoped),
  );

  it.effect("removes legacy instance-bound secrets only for the exact instance they name", () =>
    Effect.gen(function* () {
      for (const slotInstanceId of [codexInstanceId, codexWorkInstanceId]) {
        const root = tempDir();
        const stateBaseDir = NodePath.join(root, "state");
        const segment = (value: string) => Buffer.from(value, "utf8").toString("base64url");
        const secretName = `provider-config-${segment(String(slotInstanceId))}-${segment("codex")}-${segment("apiKey")}`;
        const secretBytes = new TextEncoder().encode(SECRET);
        const exactOwner = slotInstanceId === codexInstanceId;
        try {
          const credentialPath = NodePath.join(root, "home", ".codex", "auth.json");
          writeLegacyCodexProvenance({ stateBaseDir, credentialPath });
          const provenancePath = NodePath.join(stateBaseDir, "userdata", "provider-sync.json");
          const provenance = JSON.parse(NodeFS.readFileSync(provenancePath, "utf8")) as {
            incoming: { codex: { synced: Array<unknown> } };
          };
          provenance.incoming.codex.synced = [
            {
              location: { kind: "secret", name: secretName },
              digest: credentialDigest(secretBytes),
              updatedAtMs: FIXED_NOW,
            },
          ];
          NodeFS.writeFileSync(provenancePath, JSON.stringify(provenance), { mode: 0o600 });
          const harness = yield* makeReceiveHarness({
            root,
            stateBaseDir,
            settings: codexSettings({
              [codexInstanceId]: { driver: codexDriver, enabled: true },
              [codexWorkInstanceId]: { driver: codexDriver, enabled: true },
            }),
          });
          const service = yield* buildProviderSyncService(harness);
          yield* Ref.update(harness.secretsRef, (secrets) =>
            new Map(secrets).set(secretName, secretBytes),
          );

          const response = yield* receivePayload(service, codexRemovePayload());
          expect(response.results[0]?.status).toBe(exactOwner ? "removed" : "error");
          expect((yield* Ref.get(harness.secretsRef)).has(secretName)).toBe(!exactOwner);
          const stored = JSON.parse(NodeFS.readFileSync(provenancePath, "utf8")) as {
            incoming: Record<string, unknown>;
          };
          expect(stored.incoming.codex !== undefined).toBe(!exactOwner);
        } finally {
          cleanup(root);
        }
      }
    }).pipe(Effect.scoped),
  );

  it.effect("driver-wide legacy removal takes scoped secrets only for a sole identity", () =>
    Effect.gen(function* () {
      for (const multiple of [false, true]) {
        const root = tempDir();
        const stateBaseDir = NodePath.join(root, "state");
        const segment = (value: string) => Buffer.from(value, "utf8").toString("base64url");
        const secretName = `provider-config-${segment(String(codexInstanceId))}-${segment("codex")}-${segment("apiKey")}`;
        const secretBytes = new TextEncoder().encode(SECRET);
        try {
          const credentialPath = NodePath.join(root, "home", ".codex", "auth.json");
          writeLegacyCodexProvenance({ stateBaseDir, credentialPath });
          const provenancePath = NodePath.join(stateBaseDir, "userdata", "provider-sync.json");
          const provenance = JSON.parse(NodeFS.readFileSync(provenancePath, "utf8")) as {
            incoming: { codex: { synced: Array<unknown> } };
          };
          provenance.incoming.codex.synced = [
            {
              location: { kind: "secret", name: secretName },
              digest: credentialDigest(secretBytes),
              updatedAtMs: FIXED_NOW,
            },
          ];
          NodeFS.writeFileSync(provenancePath, JSON.stringify(provenance), { mode: 0o600 });
          const harness = yield* makeReceiveHarness({
            root,
            stateBaseDir,
            settings: codexSettings(
              multiple
                ? {
                    [codexInstanceId]: { driver: codexDriver, enabled: true },
                    [codexWorkInstanceId]: { driver: codexDriver, enabled: true },
                  }
                : {
                    [codexInstanceId]: { driver: codexDriver, enabled: true },
                  },
            ),
          });
          const service = yield* buildProviderSyncService(harness);
          yield* Ref.update(harness.secretsRef, (secrets) =>
            new Map(secrets).set(secretName, secretBytes),
          );
          const exactRemoval = codexRemovePayload();
          const { instance: _omit, ...legacyProvider } = exactRemoval.providers[0]!;
          const response = yield* receivePayload(service, {
            ...exactRemoval,
            providers: [legacyProvider],
          });

          expect(response.results[0]?.status).toBe(multiple ? "error" : "removed");
          expect((yield* Ref.get(harness.secretsRef)).has(secretName)).toBe(multiple);
          const stored = JSON.parse(NodeFS.readFileSync(provenancePath, "utf8")) as {
            incoming: Record<string, unknown>;
          };
          expect(stored.incoming.codex !== undefined).toBe(multiple);
        } finally {
          cleanup(root);
        }
      }
    }).pipe(Effect.scoped),
  );

  it.effect("trims removal provenance to the records a partial removal left behind", () =>
    Effect.gen(function* () {
      const root = tempDir();
      const stateBaseDir = NodePath.join(root, "state");
      const segment = (value: string) => Buffer.from(value, "utf8").toString("base64url");
      const secretName = `provider-config-${segment(String(codexWorkInstanceId))}-${segment("codex")}-${segment("apiKey")}`;
      const secretBytes = new TextEncoder().encode(SECRET);
      const provenancePath = NodePath.join(stateBaseDir, "userdata", "provider-sync.json");
      try {
        const credentialPath = NodePath.join(root, "home", ".codex", "auth.json");
        writeLegacyCodexProvenance({ stateBaseDir, credentialPath });
        writeCredential(credentialPath, codexAuth(SECRET), FIXED_NOW);
        const provenance = JSON.parse(NodeFS.readFileSync(provenancePath, "utf8")) as {
          incoming: { codex: { synced: Array<unknown> } };
        };
        provenance.incoming.codex.synced.push({
          location: { kind: "secret", name: secretName },
          digest: credentialDigest(secretBytes),
          updatedAtMs: FIXED_NOW,
        });
        NodeFS.writeFileSync(provenancePath, JSON.stringify(provenance), { mode: 0o600 });
        const harness = yield* makeReceiveHarness({
          root,
          stateBaseDir,
          settings: codexSettings({
            [codexInstanceId]: { driver: codexDriver, enabled: true },
          }),
        });
        const service = yield* buildProviderSyncService(harness);
        yield* Ref.update(harness.secretsRef, (secrets) =>
          new Map(secrets).set(secretName, secretBytes),
        );

        const first = yield* receivePayload(service, codexRemovePayload());
        expect(first.results[0]?.status).toBe("error");
        expect(NodeFS.existsSync(credentialPath)).toBe(false);
        expect((yield* Ref.get(harness.secretsRef)).has(secretName)).toBe(true);
        // The removed file's record is gone; the sibling instance's secret stays on record.
        const stored = JSON.parse(NodeFS.readFileSync(provenancePath, "utf8")) as {
          incoming: { codex?: { synced: Array<unknown> } };
        };
        expect(stored.incoming.codex?.synced).toEqual([
          {
            location: { kind: "secret", name: secretName },
            digest: credentialDigest(secretBytes),
            updatedAtMs: FIXED_NOW,
          },
        ]);

        const second = yield* receivePayload(service, codexRemovePayload());
        expect(second.results[0]?.status).toBe("error");
        expect(second.results[0]?.removedFiles).toEqual([]);
      } finally {
        cleanup(root);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("creates and enables an absent default instance for an exact scoped sign-in", () =>
    Effect.gen(function* () {
      const root = tempDir();
      const cursorDriver = ProviderDriverKind.make("cursor");
      const cursorInstanceId = ProviderInstanceId.make("cursor");
      const storeKey = `provider-auth-${credentialDigest(new TextEncoder().encode(`6:cursor${cursorInstanceId}`))}`;
      try {
        const harness = yield* makeReceiveHarness({ root });
        const service = yield* buildProviderSyncService(harness);
        const response = yield* receivePayload(service, {
          action: "sync",
          sourceEnvironmentId: senderEnvironmentId,
          sourceLabel: "Sender",
          providers: [
            {
              driver: cursorDriver,
              instance: {
                instanceId: cursorInstanceId,
                driver: cursorDriver,
                enabled: true,
              },
              files: [],
              keychain: [
                {
                  service: `${CREDENTIAL_STORE_SERVICE_PREFIX}cursor`,
                  account: cursorInstanceId,
                  valueBase64: Buffer.from("cursor-secret", "utf8").toString("base64"),
                  updatedAtMs: FIXED_NOW,
                },
              ],
            },
          ],
        });
        expect(response.results[0]?.status).toBe("synced");
        const settings = yield* Ref.get(harness.settingsRef);
        expect(settings.providerInstances[cursorInstanceId]?.enabled).toBe(true);
        const secrets = yield* Ref.get(harness.secretsRef);
        expect(new TextDecoder().decode(secrets.get(storeKey))).toBe("cursor-secret");
      } finally {
        cleanup(root);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("completes removal as a no-op for an exact instance it never took", () =>
    Effect.gen(function* () {
      const root = tempDir();
      const cursorDriver = ProviderDriverKind.make("cursor");
      const missingInstanceId = ProviderInstanceId.make("cursor_never_synced");
      try {
        const harness = yield* makeReceiveHarness({ root });
        const service = yield* buildProviderSyncService(harness);
        const response = yield* receivePayload(service, {
          action: "remove",
          sourceEnvironmentId: senderEnvironmentId,
          sourceLabel: "Sender",
          providers: [
            {
              driver: cursorDriver,
              instance: {
                instanceId: missingInstanceId,
                driver: cursorDriver,
                enabled: true,
              },
              files: [],
              keychain: [],
            },
          ],
        });
        expect(response.results[0]?.status).toBe("removed");
        expect(
          (yield* Ref.get(harness.settingsRef)).providerInstances[missingInstanceId],
        ).toBeUndefined();
      } finally {
        cleanup(root);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("refuses sync from a sender outside the home roster without installing", () =>
    Effect.gen(function* () {
      const root = tempDir();
      try {
        const harness = yield* makeReceiveHarness({
          root,
          settings: {
            ...codexSettings({}),
            homeEnvironmentIds: [EnvironmentId.make("home-machine")],
          },
        });
        const service = yield* buildProviderSyncService(harness);
        const response = yield* receivePayload(service, codexSyncPayload());
        expect(response.results[0]).toMatchObject({
          status: "error",
          installAttempted: false,
          installed: false,
        });
        expect(NodeFS.existsSync(NodePath.join(root, "home", ".codex", "auth.json"))).toBe(false);
        expect(
          (yield* Ref.get(harness.settingsRef)).providerInstances[codexInstanceId],
        ).toBeUndefined();
      } finally {
        cleanup(root);
      }
    }).pipe(Effect.scoped),
  );

  it.effect.each(["roster", "account", "source", "instance"] as const)(
    "checks the %s again just before saving a sign-in after installation",
    (change) =>
      Effect.gen(function* () {
        const root = tempDir();
        try {
          const homeDir = NodePath.join(root, "home");
          writeExecutable(NodePath.join(root, "bin", "codex"));
          const replacement = EnvironmentId.make("replacement");
          const harness = yield* makeProviderSyncServiceHarness({
            homeDir,
            env: { PATH: NodePath.join(root, "bin") },
            links: [],
            answer: () => Effect.die(new Error("unexpected call")),
            initialSettings: { ...codexSettings({}), homeEnvironmentIds: [senderEnvironmentId] },
            // Change the receiver after it takes the saved instance snapshot for
            // installation, before it re-reads the settings for the write.
            afterSettingsRead: (current) => {
              const instance = current.providerInstances[codexInstanceId];
              if (!instance) return current;
              if (change === "roster") return { ...current, homeEnvironmentIds: [replacement] };
              if (change === "source") return { ...current, providerSignInSource: { mode: "off" } };
              if (change === "instance") return { ...current, providerInstances: {} };
              return {
                ...current,
                providerInstances: {
                  [codexInstanceId]: { ...instance, syncToLinkedMachines: false },
                },
              };
            },
          });
          const service = yield* buildProviderSyncService(harness);
          const response = yield* receivePayload(service, codexSyncPayload());
          expect(NodeFS.existsSync(NodePath.join(homeDir, ".codex", "auth.json"))).toBe(false);
          expect(response.results[0]).toMatchObject({
            status: change === "instance" ? "error" : "opted-out",
            installed: true,
            appliedFiles: [],
          });
        } finally {
          cleanup(root);
        }
      }).pipe(Effect.scoped),
  );

  it.effect("accepts sync from an enrolled home sender", () =>
    Effect.gen(function* () {
      const root = tempDir();
      try {
        writeExecutable(NodePath.join(root, "bin", "codex"));
        const harness = yield* makeReceiveHarness({
          root,
          settings: {
            ...codexSettings({}),
            homeEnvironmentIds: [senderEnvironmentId],
          },
        });
        const service = yield* buildProviderSyncService(harness);
        const response = yield* receivePayload(service, codexSyncPayload());
        expect(response.results[0]?.status).toBe("synced");
        expect(
          NodeFS.readFileSync(NodePath.join(root, "home", ".codex", "auth.json"), "utf8"),
        ).toBe(codexAuth(SECRET));
      } finally {
        cleanup(root);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("fails closed on receive when settings are unavailable", () =>
    Effect.gen(function* () {
      const root = tempDir();
      try {
        writeExecutable(NodePath.join(root, "bin", "codex"));
        const harness = yield* makeReceiveHarness({ root, failSettings: true });
        const service = yield* buildProviderSyncService(harness);
        const response = yield* receivePayload(service, codexSyncPayload());
        expect(response.results[0]).toMatchObject({
          status: "error",
          installAttempted: false,
          installed: false,
        });
        expect(NodeFS.existsSync(NodePath.join(root, "home", ".codex", "auth.json"))).toBe(false);
      } finally {
        cleanup(root);
      }
    }).pipe(Effect.scoped),
  );

  it.effect(
    "refuses fresh sync from a former sender but preserves its removal of what it sent",
    () =>
      Effect.gen(function* () {
        const root = tempDir();
        try {
          writeExecutable(NodePath.join(root, "bin", "codex"));
          const harness = yield* makeReceiveHarness({ root });
          const service = yield* buildProviderSyncService(harness);
          expect((yield* receivePayload(service, codexSyncPayload())).results[0]?.status).toBe(
            "synced",
          );
          const credentialPath = NodePath.join(root, "home", ".codex", "auth.json");
          expect(NodeFS.existsSync(credentialPath)).toBe(true);

          yield* Ref.update(harness.settingsRef, (current) => ({
            ...current,
            homeEnvironmentIds: [EnvironmentId.make("home-machine")],
          }));
          const refused = yield* receivePayload(service, codexSyncPayload());
          expect(refused.results[0]).toMatchObject({
            status: "error",
            installAttempted: false,
            installed: false,
          });
          expect(NodeFS.existsSync(credentialPath)).toBe(true);

          expect((yield* receivePayload(service, codexRemovePayload())).results[0]?.status).toBe(
            "removed",
          );
          expect(NodeFS.existsSync(credentialPath)).toBe(false);
        } finally {
          cleanup(root);
        }
      }).pipe(Effect.scoped),
  );

  it.effect("refuses removal under a configured roster from a sender that never sent it", () =>
    Effect.gen(function* () {
      const root = tempDir();
      try {
        writeExecutable(NodePath.join(root, "bin", "codex"));
        const credentialPath = NodePath.join(root, "home", ".codex", "auth.json");
        writeCredential(credentialPath, codexAuth(SECRET), FIXED_NOW);
        const stateBaseDir = NodePath.join(root, "state");
        writeLegacyCodexProvenance({ stateBaseDir, credentialPath });
        const provenancePath = NodePath.join(stateBaseDir, "userdata", "provider-sync.json");
        const provenance = JSON.parse(NodeFS.readFileSync(provenancePath, "utf8")) as {
          incoming: { codex: { sourceEnvironmentId: string } };
        };
        provenance.incoming.codex.sourceEnvironmentId = "other-sender";
        NodeFS.writeFileSync(provenancePath, JSON.stringify(provenance), { mode: 0o600 });
        const harness = yield* makeReceiveHarness({
          root,
          stateBaseDir,
          settings: {
            ...codexSettings({}),
            homeEnvironmentIds: [EnvironmentId.make("home-machine")],
          },
        });
        const service = yield* buildProviderSyncService(harness);
        const response = yield* receivePayload(service, codexRemovePayload());
        expect(response.results[0]?.status).toBe("error");
        expect(NodeFS.existsSync(credentialPath)).toBe(true);
      } finally {
        cleanup(root);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("keeps unremoved secret provenance when the secret store removal fails", () =>
    Effect.gen(function* () {
      const root = tempDir();
      const stateBaseDir = NodePath.join(root, "state");
      const secretName = "provider-secret-removal-failure";
      const secretBytes = new TextEncoder().encode(SECRET);
      const failingRemovals: Array<string> = [secretName];
      try {
        const provenancePath = NodePath.join(stateBaseDir, "userdata", "provider-sync.json");
        NodeFS.mkdirSync(NodePath.dirname(provenancePath), { recursive: true });
        NodeFS.writeFileSync(
          provenancePath,
          JSON.stringify({
            version: 2,
            incoming: {
              "instance:codex": {
                sourceEnvironmentId: String(senderEnvironmentId),
                sourceLabel: "Sender",
                syncedAtMs: FIXED_NOW,
                senderSessionId: "sender-session",
                synced: [
                  {
                    location: { kind: "secret", name: secretName },
                    digest: credentialDigest(secretBytes),
                    updatedAtMs: FIXED_NOW,
                  },
                ],
              },
            },
          }),
          { mode: 0o600 },
        );
        const harness = yield* makeReceiveHarness({
          root,
          stateBaseDir,
          settings: codexSettings({
            [codexInstanceId]: { driver: codexDriver, enabled: true },
          }),
          failSecretRemoves: failingRemovals,
        });
        const service = yield* buildProviderSyncService(harness);
        yield* Ref.update(harness.secretsRef, (secrets) =>
          new Map(secrets).set(secretName, secretBytes),
        );

        const failed = yield* receivePayload(service, codexRemovePayload());
        expect(failed.results[0]?.status).toBe("error");
        expect((yield* Ref.get(harness.secretsRef)).has(secretName)).toBe(true);
        const retained = JSON.parse(NodeFS.readFileSync(provenancePath, "utf8")) as {
          incoming: Record<string, { synced: Array<unknown> } | undefined>;
        };
        expect(retained.incoming["instance:codex"]?.synced).toHaveLength(1);

        failingRemovals.length = 0;
        const removed = yield* receivePayload(service, codexRemovePayload());
        expect(removed.results[0]?.status).toBe("removed");
        expect((yield* Ref.get(harness.secretsRef)).has(secretName)).toBe(false);
        const converged = JSON.parse(NodeFS.readFileSync(provenancePath, "utf8")) as {
          incoming: Record<string, unknown>;
        };
        expect(converged.incoming["instance:codex"]).toBeUndefined();
      } finally {
        cleanup(root);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("creates exact duplicate instances for credential-free install probes", () =>
    Effect.gen(function* () {
      const root = tempDir();
      const codexWorkInstanceId = ProviderInstanceId.make("codex_work");
      try {
        writeExecutable(NodePath.join(root, "bin", "codex"));
        const harness = yield* makeReceiveHarness({ root });
        const service = yield* buildProviderSyncService(harness);
        const response = yield* receivePayload(service, {
          action: "sync",
          sourceEnvironmentId: senderEnvironmentId,
          sourceLabel: "Sender",
          providers: [
            {
              driver: codexDriver,
              instance: codexWireInstance(codexInstanceId),
              files: [],
              keychain: [],
            },
            {
              driver: codexDriver,
              instance: codexWireInstance(codexWorkInstanceId),
              files: [],
              keychain: [],
            },
          ],
        });
        expect(response.results.map((result) => result.status)).toEqual(["synced", "synced"]);
        const settings = yield* Ref.get(harness.settingsRef);
        expect(settings.providerInstances[codexInstanceId]?.driver).toBe(codexDriver);
        expect(settings.providerInstances[codexWorkInstanceId]?.driver).toBe(codexDriver);
      } finally {
        cleanup(root);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("refuses removal by another enrolled home that did not send the credential", () =>
    Effect.gen(function* () {
      const root = tempDir();
      const otherHome = EnvironmentId.make("other-home");
      try {
        writeExecutable(NodePath.join(root, "bin", "codex"));
        const harness = yield* makeReceiveHarness({
          root,
          settings: {
            ...codexSettings({}),
            homeEnvironmentIds: [senderEnvironmentId, otherHome],
          },
        });
        const service = yield* buildProviderSyncService(harness);
        expect((yield* receivePayload(service, codexSyncPayload())).results[0]?.status).toBe(
          "synced",
        );
        const credentialPath = NodePath.join(root, "home", ".codex", "auth.json");
        expect(NodeFS.existsSync(credentialPath)).toBe(true);

        const response = yield* receivePayload(service, {
          ...codexRemovePayload(),
          sourceEnvironmentId: otherHome,
          sourceLabel: "Other home",
        });
        expect(response.results[0]?.status).toBe("error");
        expect(response.results[0]?.removedFiles).toEqual([]);
        expect(NodeFS.existsSync(credentialPath)).toBe(true);
      } finally {
        cleanup(root);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("keeps instance-scoped credentials exact when sibling instances exist", () =>
    Effect.gen(function* () {
      const root = tempDir();
      const cursorDriver = ProviderDriverKind.make("cursor");
      const cursorWorkInstanceId = ProviderInstanceId.make("cursor_work");
      const storeKey = (instanceId: string) =>
        `provider-auth-${credentialDigest(new TextEncoder().encode(`6:cursor${instanceId}`))}`;
      try {
        const harness = yield* makeReceiveHarness({
          root,
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            providerInstances: {
              [ProviderInstanceId.make("cursor")]: { driver: cursorDriver, enabled: true },
              [cursorWorkInstanceId]: { driver: cursorDriver, enabled: true },
            },
          },
        });
        const service = yield* buildProviderSyncService(harness);
        const credentialFor = (account: ProviderInstanceId, secret: string) => ({
          action: "sync" as const,
          sourceEnvironmentId: senderEnvironmentId,
          sourceLabel: "Sender",
          providers: [
            {
              driver: cursorDriver,
              instance: {
                instanceId: cursorWorkInstanceId,
                driver: cursorDriver,
                enabled: true,
              },
              files: [],
              keychain: [
                {
                  service: `${CREDENTIAL_STORE_SERVICE_PREFIX}cursor`,
                  account,
                  valueBase64: Buffer.from(secret, "utf8").toString("base64"),
                  updatedAtMs: FIXED_NOW,
                },
              ],
            },
          ],
        });
        const mismatched = yield* receivePayload(
          service,
          credentialFor(ProviderInstanceId.make("cursor"), "personal-cursor-secret"),
        );
        expect(mismatched.results[0]?.status).toBe("error");
        expect(yield* Ref.get(harness.secretsRef)).toEqual(new Map());

        const exact = yield* receivePayload(
          service,
          credentialFor(cursorWorkInstanceId, "work-cursor-secret"),
        );
        expect(exact.results[0]?.status).toBe("synced");
        const secrets = yield* Ref.get(harness.secretsRef);
        expect(new TextDecoder().decode(secrets.get(storeKey("cursor_work")))).toBe(
          "work-cursor-secret",
        );
        expect(secrets.has(storeKey("cursor"))).toBe(false);

        yield* Ref.update(harness.settingsRef, (current) => {
          const providerInstances = { ...current.providerInstances };
          delete providerInstances[cursorWorkInstanceId];
          return { ...current, providerInstances };
        });
        const removed = yield* receivePayload(service, {
          action: "remove",
          sourceEnvironmentId: senderEnvironmentId,
          sourceLabel: "Sender",
          providers: [
            {
              driver: cursorDriver,
              instance: {
                instanceId: cursorWorkInstanceId,
                driver: cursorDriver,
                enabled: true,
              },
              files: [],
              keychain: [],
            },
          ],
        });
        expect(removed.results[0]?.status).toBe("removed");
        expect((yield* Ref.get(harness.secretsRef)).has(storeKey("cursor_work"))).toBe(false);
      } finally {
        cleanup(root);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("creates a safe registry-backed ACP instance and rejects an agent-id mismatch", () =>
    Effect.gen(function* () {
      const root = tempDir();
      const registryInstanceId = ProviderInstanceId.make("acpRegistry_glm");
      const registryDriver = ProviderDriverKind.make("acpRegistry");
      try {
        const harness = yield* makeReceiveHarness({ root });
        const service = yield* buildProviderSyncService(harness);
        const payload: ProviderSyncPayload = {
          action: "sync",
          sourceEnvironmentId: senderEnvironmentId,
          sourceLabel: "Sender",
          providers: [
            {
              driver: registryDriver,
              instance: {
                instanceId: registryInstanceId,
                driver: registryDriver,
                enabled: true,
                agentId: "glm-acp-agent",
              },
              files: [
                {
                  relativePath: "glm-acp-agent/credentials.json",
                  bytesBase64: Buffer.from(JSON.stringify({ token: SECRET }), "utf8").toString(
                    "base64",
                  ),
                  updatedAtMs: FIXED_NOW,
                },
              ],
              keychain: [],
            },
          ],
        };
        const response = yield* receivePayload(service, payload);
        expect(response.results[0]?.status).toBe("synced");
        expect(
          NodeFS.existsSync(
            NodePath.join(root, "home", ".config", "glm-acp-agent", "credentials.json"),
          ),
        ).toBe(true);
        const settings = yield* Ref.get(harness.settingsRef);
        expect(settings.providerInstances[registryInstanceId]?.config).toMatchObject({
          agentId: "glm-acp-agent",
        });

        yield* Ref.update(harness.settingsRef, (current) => {
          const instance = current.providerInstances[registryInstanceId];
          if (instance === undefined) return current;
          return {
            ...current,
            providerInstances: {
              ...current.providerInstances,
              [registryInstanceId]: {
                ...instance,
                config: { ...(instance.config as Record<string, unknown>), agentId: "other-agent" },
              },
            },
          };
        });
        expect((yield* receivePayload(service, payload)).results[0]?.status).toBe("error");
        const removalPayload: ProviderSyncPayload = {
          ...payload,
          action: "remove",
          providers: [{ ...payload.providers[0]!, files: [], keychain: [] }],
        };
        expect((yield* receivePayload(service, removalPayload)).results[0]?.status).toBe("error");
        expect(
          NodeFS.existsSync(
            NodePath.join(root, "home", ".config", "glm-acp-agent", "credentials.json"),
          ),
        ).toBe(true);
      } finally {
        cleanup(root);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("applies settings secrets only to the exact instance they reference", () =>
    Effect.gen(function* () {
      const root = tempDir();
      const antigravityDriver = ProviderDriverKind.make("antigravity");
      const antigravityInstanceId = ProviderInstanceId.make("antigravity");
      const antigravityWorkInstanceId = ProviderInstanceId.make("antigravity_work");
      const segment = (value: string) => Buffer.from(value, "utf8").toString("base64url");
      const slotFor = (instanceId: string) =>
        `provider-config-${segment(instanceId)}-${segment("antigravity")}-${segment("apiKey")}`;
      const payloadFor = (slotInstanceId: ProviderInstanceId): ProviderSyncPayload => ({
        action: "sync",
        sourceEnvironmentId: senderEnvironmentId,
        sourceLabel: "Sender",
        providers: [
          {
            driver: antigravityDriver,
            instance: {
              instanceId: antigravityWorkInstanceId,
              driver: antigravityDriver,
              enabled: true,
              secretConfig: { apiKey: SECRET_REDACTED },
            },
            files: [],
            keychain: [
              {
                service: `${SETTINGS_SECRET_SERVICE_PREFIX}${slotFor(slotInstanceId)}`,
                account: String(antigravityWorkInstanceId),
                valueBase64: Buffer.from("settings-secret", "utf8").toString("base64"),
                updatedAtMs: FIXED_NOW,
              },
            ],
          },
        ],
      });
      try {
        const harness = yield* makeReceiveHarness({
          root,
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            providerInstances: {
              [antigravityInstanceId]: { driver: antigravityDriver, enabled: true },
              [antigravityWorkInstanceId]: { driver: antigravityDriver, enabled: true },
            },
          },
        });
        const service = yield* buildProviderSyncService(harness);
        const mismatched = yield* receivePayload(service, payloadFor(antigravityInstanceId));
        expect(mismatched.results[0]?.status).toBe("error");
        expect(yield* Ref.get(harness.secretsRef)).toEqual(new Map());

        const exact = yield* receivePayload(service, payloadFor(antigravityWorkInstanceId));
        expect(exact.results[0]?.status).toBe("synced");
        const secrets = yield* Ref.get(harness.secretsRef);
        expect(
          new TextDecoder().decode(secrets.get(slotFor(String(antigravityWorkInstanceId)))),
        ).toBe("settings-secret");
      } finally {
        cleanup(root);
      }
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    { initial: "missing", config: {} },
    { initial: "empty", config: { apiKey: "" } },
  ])(
    "reads an OpenDesign Go key from worker settings after sync and clears it after removal (initial $initial)",
    ({ config }) =>
      Effect.gen(function* () {
        const root = tempDir();
        try {
          writeExecutable(NodePath.join(root, "bin", "opencode"));
          const instanceId = ProviderInstanceId.make("opendesign");
          const driver = ProviderDriverKind.make("opendesign");
          const harness = yield* makeProviderSyncServiceHarness({
            links: [],
            persistedSettings: true,
            homeDir: NodePath.join(root, "home"),
            env: { PATH: NodePath.join(root, "bin") },
            answer: () => Effect.die(new Error("unexpected peer request")),
          });
          const context = yield* Layer.build(harness.layer);
          const service = Context.get(
            context,
            ProviderCredentialSyncService.ProviderCredentialSync,
          );
          const settings = Context.get(context, ServerSettingsService.ServerSettingsService);
          yield* settings.updateSettings({ homeEnvironmentIds: [senderEnvironmentId] });
          yield* settings.updateProviderInstance({
            operation: "upsert",
            instanceId,
            instance: { driver, enabled: true, config },
          });
          const account = settings.getSettings.pipe(
            Effect.map((value) => value.providerInstances[instanceId]?.config),
          );
          expect(yield* account).not.toMatchObject({ apiKey: SECRET });
          const slot = [
            "provider-config",
            ...[instanceId, driver, "apiKey"].map((s) => Buffer.from(s).toString("base64url")),
          ].join("-");
          const payload = (action: "sync" | "remove"): ProviderSyncPayload => ({
            action,
            sourceEnvironmentId: senderEnvironmentId,
            sourceLabel: "Sender",
            providers: [
              {
                driver,
                instance: {
                  instanceId,
                  driver,
                  enabled: true,
                  secretConfig: { apiKey: SECRET_REDACTED },
                },
                files: [],
                keychain:
                  action === "remove"
                    ? []
                    : [
                        {
                          service: SETTINGS_SECRET_SERVICE_PREFIX + slot,
                          account: instanceId,
                          valueBase64: Buffer.from(SECRET).toString("base64"),
                          updatedAtMs: FIXED_NOW,
                        },
                      ],
              },
            ],
          });
          const first = yield* receivePayload(service, payload("sync"));
          expect(first.results[0]?.status).toBe("synced");
          expect(yield* account).toMatchObject({ apiKey: SECRET });
          const settingsPath = Context.get(context, ServerConfig.ServerConfig).settingsPath;
          expect(NodeFS.readFileSync(settingsPath, "utf8")).not.toContain(SECRET);
          // An identical delivery and a removal only touch the secret, never rewrite settings.
          NodeFS.utimesSync(settingsPath, 1, 1);
          const again = yield* receivePayload(service, payload("sync"));
          expect(again.results[0]?.status).toBe("synced");
          expect(NodeFS.statSync(settingsPath).mtimeMs).toBe(1000);
          const removal = yield* receivePayload(service, payload("remove"));
          expect(removal.results[0]?.status).toBe("removed");
          expect(yield* account).not.toMatchObject({ apiKey: SECRET });
          expect(NodeFS.statSync(settingsPath).mtimeMs).toBe(1000);
        } finally {
          cleanup(root);
        }
      }).pipe(Effect.scoped),
  );

  it.effect("removes a synced settings secret and republishes its empty value", () =>
    Effect.gen(function* () {
      const root = tempDir();
      const antigravityDriver = ProviderDriverKind.make("antigravity");
      const instanceId = ProviderInstanceId.make("antigravity_work");
      const segment = (value: string) => Buffer.from(value, "utf8").toString("base64url");
      const slot = `provider-config-${segment(String(instanceId))}-${segment("antigravity")}-${segment("apiKey")}`;
      const instance = {
        instanceId,
        driver: antigravityDriver,
        enabled: true,
        secretConfig: { apiKey: SECRET_REDACTED },
      } as const;
      try {
        const harness = yield* makeReceiveHarness({
          root,
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            providerInstances: { [instanceId]: { driver: antigravityDriver, enabled: true } },
          },
        });
        const service = yield* buildProviderSyncService(harness);
        const synced = yield* receivePayload(service, {
          action: "sync",
          sourceEnvironmentId: senderEnvironmentId,
          sourceLabel: "Sender",
          providers: [
            {
              driver: antigravityDriver,
              instance,
              files: [],
              keychain: [
                {
                  service: `${SETTINGS_SECRET_SERVICE_PREFIX}${slot}`,
                  account: String(instanceId),
                  valueBase64: Buffer.from("settings-secret", "utf8").toString("base64"),
                  updatedAtMs: FIXED_NOW,
                },
              ],
            },
          ],
        });
        expect(synced.results[0]?.status).toBe("synced");
        expect(yield* Ref.get(harness.settingsRefreshCount)).toBe(1);
        expect((yield* Ref.get(harness.secretsRef)).has(slot)).toBe(true);

        const removed = yield* receivePayload(service, {
          action: "remove",
          sourceEnvironmentId: senderEnvironmentId,
          sourceLabel: "Sender",
          providers: [{ driver: antigravityDriver, instance, files: [], keychain: [] }],
        });
        expect(removed.results[0]?.status).toBe("removed");
        expect((yield* Ref.get(harness.secretsRef)).has(slot)).toBe(false);
        expect(yield* Ref.get(harness.settingsRefreshCount)).toBe(2);
      } finally {
        cleanup(root);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("does not claim a settings secret landed in an external secret reference", () =>
    Effect.gen(function* () {
      const root = tempDir();
      const antigravityDriver = ProviderDriverKind.make("antigravity");
      const instanceId = ProviderInstanceId.make("antigravity_work");
      const segment = (value: string) => Buffer.from(value, "utf8").toString("base64url");
      const slot = `provider-config-${segment(String(instanceId))}-${segment("antigravity")}-${segment("apiKey")}`;
      try {
        const harness = yield* makeReceiveHarness({
          root,
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            providerInstances: {
              [instanceId]: {
                driver: antigravityDriver,
                enabled: true,
                config: { apiKey: { provider: "onepass", reference: "Antigravity/key" } },
              },
            },
          },
        });
        const service = yield* buildProviderSyncService(harness);
        const result = yield* receivePayload(service, {
          action: "sync",
          sourceEnvironmentId: senderEnvironmentId,
          sourceLabel: "Sender",
          providers: [
            {
              driver: antigravityDriver,
              instance: {
                instanceId,
                driver: antigravityDriver,
                enabled: true,
                secretConfig: { apiKey: SECRET_REDACTED },
              },
              files: [],
              keychain: [
                {
                  service: `${SETTINGS_SECRET_SERVICE_PREFIX}${slot}`,
                  account: String(instanceId),
                  valueBase64: Buffer.from("settings-secret", "utf8").toString("base64"),
                  updatedAtMs: FIXED_NOW,
                },
              ],
            },
          ],
        });
        expect(result.results[0]?.status).toBe("error");
        expect(yield* Ref.get(harness.secretsRef)).toEqual(new Map());
      } finally {
        cleanup(root);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("does not materialize redacted config fields no secret value backs", () =>
    Effect.gen(function* () {
      const root = tempDir();
      const antigravityDriver = ProviderDriverKind.make("antigravity");
      const instanceId = ProviderInstanceId.make("antigravity_work");
      const segment = (value: string) => Buffer.from(value, "utf8").toString("base64url");
      const slot = `provider-config-${segment(String(instanceId))}-${segment("antigravity")}-${segment("apiKey")}`;
      try {
        const harness = yield* makeReceiveHarness({ root });
        const service = yield* buildProviderSyncService(harness);
        const result = yield* receivePayload(service, {
          action: "sync",
          sourceEnvironmentId: senderEnvironmentId,
          sourceLabel: "Sender",
          providers: [
            {
              driver: antigravityDriver,
              instance: {
                instanceId,
                driver: antigravityDriver,
                enabled: true,
                secretConfig: { apiKey: SECRET_REDACTED, binaryPath: SECRET_REDACTED },
              },
              files: [],
              keychain: [
                {
                  service: `${SETTINGS_SECRET_SERVICE_PREFIX}${slot}`,
                  account: String(instanceId),
                  valueBase64: Buffer.from("settings-secret", "utf8").toString("base64"),
                  updatedAtMs: FIXED_NOW,
                },
              ],
            },
          ],
        });
        expect(result.results[0]?.status).toBe("synced");
        const instance = (yield* Ref.get(harness.settingsRef)).providerInstances[instanceId];
        expect(instance?.config).toMatchObject({ apiKey: SECRET_REDACTED });
        expect(instance?.config).not.toHaveProperty("binaryPath");
      } finally {
        cleanup(root);
      }
    }).pipe(Effect.scoped),
  );

  it.effect(
    "refuses a settings secret slot outside the provider schema before creating an instance",
    () =>
      Effect.gen(function* () {
        const root = tempDir();
        const antigravityDriver = ProviderDriverKind.make("antigravity");
        const instanceId = ProviderInstanceId.make("antigravity_work");
        const segment = (value: string) => Buffer.from(value, "utf8").toString("base64url");
        const slotFor = (field: string) =>
          `provider-config-${segment(String(instanceId))}-${segment("antigravity")}-${segment(field)}`;
        try {
          const harness = yield* makeReceiveHarness({ root });
          const service = yield* buildProviderSyncService(harness);
          const result = yield* receivePayload(service, {
            action: "sync",
            sourceEnvironmentId: senderEnvironmentId,
            sourceLabel: "Sender",
            providers: [
              {
                driver: antigravityDriver,
                instance: {
                  instanceId,
                  driver: antigravityDriver,
                  enabled: true,
                  secretConfig: { apiKey: SECRET_REDACTED, binaryPath: SECRET_REDACTED },
                },
                files: [],
                keychain: ["apiKey", "binaryPath"].map((field) => ({
                  service: `${SETTINGS_SECRET_SERVICE_PREFIX}${slotFor(field)}`,
                  account: String(instanceId),
                  valueBase64: Buffer.from(`${field}-secret`, "utf8").toString("base64"),
                  updatedAtMs: FIXED_NOW,
                })),
              },
            ],
          });
          expect(result.results[0]?.status).toBe("error");
          expect(
            (yield* Ref.get(harness.settingsRef)).providerInstances[instanceId],
          ).toBeUndefined();
          expect(yield* Ref.get(harness.secretsRef)).toEqual(new Map());
        } finally {
          cleanup(root);
        }
      }).pipe(Effect.scoped),
  );

  it.effect("refuses a settings secret write when the existing secret cannot be read", () =>
    Effect.gen(function* () {
      const root = tempDir();
      const antigravityDriver = ProviderDriverKind.make("antigravity");
      const antigravityWorkInstanceId = ProviderInstanceId.make("antigravity_work");
      const segment = (value: string) => Buffer.from(value, "utf8").toString("base64url");
      const slot = `provider-config-${segment(String(antigravityWorkInstanceId))}-${segment("antigravity")}-${segment("apiKey")}`;
      try {
        const harness = yield* makeReceiveHarness({
          root,
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            providerInstances: {
              [antigravityWorkInstanceId]: { driver: antigravityDriver, enabled: true },
            },
          },
          failSecretGets: [slot],
        });
        const service = yield* buildProviderSyncService(harness);
        yield* Ref.update(harness.secretsRef, (secrets) =>
          new Map(secrets).set(slot, new TextEncoder().encode("existing-secret")),
        );
        const response = yield* receivePayload(service, {
          action: "sync",
          sourceEnvironmentId: senderEnvironmentId,
          sourceLabel: "Sender",
          providers: [
            {
              driver: antigravityDriver,
              instance: {
                instanceId: antigravityWorkInstanceId,
                driver: antigravityDriver,
                enabled: true,
                secretConfig: { apiKey: SECRET_REDACTED },
              },
              files: [],
              keychain: [
                {
                  service: `${SETTINGS_SECRET_SERVICE_PREFIX}${slot}`,
                  account: String(antigravityWorkInstanceId),
                  valueBase64: Buffer.from("incoming-secret", "utf8").toString("base64"),
                  updatedAtMs: FIXED_NOW,
                },
              ],
            },
          ],
        });

        expect(response.results[0]?.status).toBe("error");
        const secrets = yield* Ref.get(harness.secretsRef);
        expect(new TextDecoder().decode(secrets.get(slot))).toBe("existing-secret");
      } finally {
        cleanup(root);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("skips credential application for an unsafe custom ACP registry instance", () =>
    Effect.gen(function* () {
      const root = tempDir();
      const registryInstanceId = ProviderInstanceId.make("acpRegistry_glm");
      const registryDriver = ProviderDriverKind.make("acpRegistry");
      try {
        const harness = yield* makeReceiveHarness({
          root,
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            providerInstances: {
              [registryInstanceId]: {
                driver: registryDriver,
                enabled: true,
                config: {
                  agentId: "glm-acp-agent",
                  commandPath: NodePath.join(root, "custom-glm"),
                },
              },
            },
          },
        });
        const service = yield* buildProviderSyncService(harness);
        const response = yield* receivePayload(service, {
          action: "sync",
          sourceEnvironmentId: senderEnvironmentId,
          sourceLabel: "Sender",
          providers: [
            {
              driver: registryDriver,
              instance: {
                instanceId: registryInstanceId,
                driver: registryDriver,
                enabled: true,
                agentId: "glm-acp-agent",
              },
              files: [
                {
                  relativePath: "glm-acp-agent/credentials.json",
                  bytesBase64: Buffer.from(JSON.stringify({ token: SECRET }), "utf8").toString(
                    "base64",
                  ),
                  updatedAtMs: FIXED_NOW,
                },
              ],
              keychain: [],
            },
          ],
        });
        expect(response.results[0]?.status).toBe("error");
        expect(
          NodeFS.existsSync(
            NodePath.join(root, "home", ".config", "glm-acp-agent", "credentials.json"),
          ),
        ).toBe(false);
      } finally {
        cleanup(root);
      }
    }).pipe(Effect.scoped),
  );

  it.effect(
    "does not send a prepared ambient credential after sharing is disabled mid-transfer",
    () =>
      Effect.gen(function* () {
        const homeDir = tempDir();
        try {
          writeCodexCredential(homeDir);
          const source = peerLinkFixture("source", { providerLoginSync: true });
          const receiver = makeProviderSyncReceiver(0);
          const harness = yield* makeProviderSyncServiceHarness({
            links: [],
            homeDir,
            initialSettings: codexSettings({
              [codexInstanceId]: {
                driver: codexDriver,
                enabled: true,
                syncToLinkedMachines: true,
              },
            }),
            secretStoreValues: {},
            answer: (request, { settingsRef }) => {
              if (request.path === PROVIDER_SYNC_PEER_PREPARE_PATH) {
                return Effect.gen(function* () {
                  yield* Ref.update(settingsRef, (current) => {
                    const instance = current.providerInstances[codexInstanceId];
                    if (instance === undefined) return current;
                    return {
                      ...current,
                      providerInstances: {
                        ...current.providerInstances,
                        [codexInstanceId]: {
                          ...instance,
                          syncToLinkedMachines: false,
                        },
                      },
                    };
                  });
                  return Response.json(exactInstancePrepareResponse(receiver));
                });
              }
              if (request.path === PROVIDER_SYNC_PEER_APPLY_PATH) {
                return Effect.die(new Error("disabled instance credential reached the peer"));
              }
              return Effect.die(new Error(`unexpected provider-sync path ${request.path}`));
            },
          });
          const service = yield* buildProviderSyncService(harness);
          yield* Deferred.await(harness.initialLinkListRead);
          yield* Ref.set(harness.linksRef, [source]);
          expect(
            yield* service.handlePeerSyncRequest("source", {
              instanceId: codexInstanceId,
              driver: codexDriver,
            }),
          ).toEqual({
            accepted: true,
            completed: false,
          });
          const requests = yield* Ref.get(harness.requests);
          expect(requests.map((request) => request.path)).toEqual([
            PROVIDER_SYNC_PEER_PREPARE_PATH,
          ]);
        } finally {
          cleanup(homeDir);
        }
      }).pipe(Effect.scoped),
  );

  it.effect("does not push after the home roster changes mid-transfer", () =>
    Effect.gen(function* () {
      const homeDir = tempDir();
      try {
        writeCodexCredential(homeDir);
        const source = peerLinkFixture("source", { providerLoginSync: true });
        const receiver = makeProviderSyncReceiver(0);
        const harness = yield* makeProviderSyncServiceHarness({
          links: [],
          homeDir,
          initialSettings: {
            ...codexSettings({
              [codexInstanceId]: {
                driver: codexDriver,
                enabled: true,
                syncToLinkedMachines: true,
              },
            }),
            // This machine ("receiver") starts enrolled, then leaves the roster.
            homeEnvironmentIds: [EnvironmentId.make("receiver")],
          },
          secretStoreValues: {},
          answer: (request, { settingsRef }) => {
            if (request.path === PROVIDER_SYNC_PEER_PREPARE_PATH) {
              return Effect.gen(function* () {
                yield* Ref.update(settingsRef, (current) => ({
                  ...current,
                  homeEnvironmentIds: [EnvironmentId.make("home-machine")],
                }));
                return Response.json(exactInstancePrepareResponse(receiver));
              });
            }
            if (request.path === PROVIDER_SYNC_PEER_APPLY_PATH) {
              return Effect.die(new Error("a worker credential reached the peer"));
            }
            return Effect.die(new Error(`unexpected provider-sync path ${request.path}`));
          },
        });
        const service = yield* buildProviderSyncService(harness);
        yield* Deferred.await(harness.initialLinkListRead);
        yield* Ref.set(harness.linksRef, [source]);
        expect(
          yield* service.handlePeerSyncRequest("source", {
            instanceId: codexInstanceId,
            driver: codexDriver,
          }),
        ).toEqual({
          accepted: true,
          completed: false,
        });
        const requests = yield* Ref.get(harness.requests);
        expect(requests.map((request) => request.path)).toEqual([PROVIDER_SYNC_PEER_PREPARE_PATH]);
      } finally {
        cleanup(homeDir);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("disables future sharing before removal and keeps it disabled after restart", () =>
    Effect.gen(function* () {
      const source = peerLinkFixture("source", { providerLoginSync: true });
      const receiver = makeProviderSyncReceiver(0);
      const removalResult = {
        driver: "codex",
        status: "removed",
        installAttempted: false,
        installed: true,
        appliedFiles: [],
        skippedNewerLocalFiles: [],
        removedFiles: [],
      };
      const initialSettings = codexSettings({
        [codexInstanceId]: {
          driver: codexDriver,
          enabled: true,
          syncToLinkedMachines: true,
        },
      });
      const harness = yield* makeProviderSyncServiceHarness({
        links: [],
        initialSettings,
        secretStoreValues: {},
        answer: (request, { settingsRef }) => {
          if (request.path === PROVIDER_SYNC_PEER_PREPARE_PATH) {
            return Effect.succeed(Response.json(exactInstancePrepareResponse(receiver)));
          }
          if (request.path === PROVIDER_SYNC_PEER_APPLY_PATH) {
            return Effect.gen(function* () {
              const current = yield* Ref.get(settingsRef);
              expect(current.providerInstances[codexInstanceId]?.syncToLinkedMachines).toBe(false);
              return Response.json({ results: [removalResult] });
            });
          }
          return Effect.die(new Error(`unexpected provider-sync path ${request.path}`));
        },
      });
      const service = yield* buildProviderSyncService(harness);
      yield* Deferred.await(harness.initialLinkListRead);
      yield* Ref.set(harness.linksRef, [source]);

      expect(yield* service.removeFromLinkedMachines(codexInstanceId)).toMatchObject({
        removedFromMachines: 1,
      });
      const updated = yield* Ref.get(harness.settingsRef);
      expect(updated.providerInstances[codexInstanceId]?.syncToLinkedMachines).toBe(false);
      const requests = yield* Ref.get(harness.requests);
      const apply = requests.find((request) => request.path === PROVIDER_SYNC_PEER_APPLY_PATH);
      expect(apply).toBeDefined();
      const envelope = decodeProviderSyncEnvelope(apply!.body);
      const payload = decryptProviderSyncPayload(envelope, receiver.privateKey);
      expect(payload.action).toBe("remove");
      expect(payload.providers[0]?.instance?.instanceId).toBe(codexInstanceId);
      expect(payload.providers[0]?.instance?.syncToLinkedMachines).toBe(false);

      const restarted = yield* makeProviderSyncServiceHarness({
        links: [],
        initialSettings: updated,
        secretStoreValues: {},
        answer: () => Effect.die(new Error("a disabled instance must not resync after restart")),
      });
      const restartedService = yield* buildProviderSyncService(restarted);
      yield* Deferred.await(restarted.initialLinkListRead);
      yield* Ref.set(restarted.linksRef, [source]);
      expect(
        yield* restartedService.handlePeerSyncRequest("source", {
          instanceId: codexInstanceId,
          driver: codexDriver,
        }),
      ).toEqual({
        accepted: false,
        completed: false,
      });
      expect(yield* Ref.get(restarted.requests)).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("creates a disabled settings entry when removing an implicit default instance", () =>
    Effect.gen(function* () {
      const source = peerLinkFixture("source", { providerLoginSync: true });
      const receiver = makeProviderSyncReceiver(0);
      const harness = yield* makeProviderSyncServiceHarness({
        links: [],
        secretStoreValues: {},
        answer: (request) => {
          if (request.path === PROVIDER_SYNC_PEER_PREPARE_PATH) {
            return Effect.succeed(Response.json(exactInstancePrepareResponse(receiver)));
          }
          if (request.path === PROVIDER_SYNC_PEER_APPLY_PATH) {
            return Effect.succeed(
              Response.json({
                results: [
                  {
                    driver: "codex",
                    status: "removed",
                    installAttempted: false,
                    installed: true,
                    appliedFiles: [],
                    skippedNewerLocalFiles: [],
                    removedFiles: [],
                  },
                ],
              }),
            );
          }
          return Effect.die(new Error(`unexpected provider-sync path ${request.path}`));
        },
      });
      const service = yield* buildProviderSyncService(harness);
      yield* Deferred.await(harness.initialLinkListRead);
      yield* Ref.set(harness.linksRef, [source]);

      expect(yield* service.removeFromLinkedMachines(codexInstanceId)).toMatchObject({
        removedFromMachines: 1,
      });
      const settings = yield* Ref.get(harness.settingsRef);
      expect(settings.providerInstances[codexInstanceId]?.syncToLinkedMachines).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "answers a removal per machine and sends it again once an offline machine returns",
    () =>
      Effect.gen(function* () {
        const root = tempDir();
        try {
          const cursorInstance = ProviderInstanceId.make("cursor");
          const source = peerLinkFixture("source", { providerLoginSync: true });
          const offline = peerLinkFixture("offline", { providerLoginSync: true });
          const receiver = makeProviderSyncReceiver(0);
          const removals = yield* Ref.make<ReadonlyArray<string>>([]);
          const harness = yield* makeProviderSyncServiceHarness({
            links: [],
            homeDir: NodePath.join(root, "home"),
            secretStoreValues: {},
            answer: (request) =>
              Effect.gen(function* () {
                if (request.path === PROVIDER_SYNC_PEER_PREPARE_PATH) {
                  return Response.json(exactInstancePrepareResponse(receiver));
                }
                const payload = decryptProviderSyncPayload(
                  decodeProviderSyncEnvelope(request.body),
                  receiver.privateKey,
                );
                yield* Ref.update(removals, (current) => [
                  ...current,
                  `${new URL(request.origin).hostname}|${payload.action}`,
                ]);
                return Response.json({
                  results: payload.providers.map((provider) => ({
                    driver: provider.driver,
                    status: "removed",
                    installAttempted: false,
                    installed: true,
                    appliedFiles: [],
                    skippedNewerLocalFiles: [],
                    removedFiles: [],
                  })),
                });
              }),
          });
          const service = yield* buildProviderSyncService(harness);
          yield* Deferred.await(harness.initialLinkListRead);
          yield* Ref.set(harness.settingsRef, {
            ...DEFAULT_SERVER_SETTINGS,
            homeEnvironmentIds: [EnvironmentId.make("receiver")],
            providerInstances: {
              [cursorInstance]: { driver: ProviderDriverKind.make("cursor"), enabled: true },
            },
          });
          yield* Ref.set(harness.linksRef, [source, offline]);
          yield* Ref.set(harness.resolveFailuresRef, new Map([["offline", "unreachable"]]));

          const first = yield* service.removeFromLinkedMachines(cursorInstance);

          expect(first.removedFromMachines).toBe(1);
          expect(first.machines).toEqual([
            {
              environmentId: "source",
              label: "source",
              instanceId: cursorInstance,
              driver: "cursor",
              outcome: "removed",
              updatedAt: expect.any(String),
            },
            {
              environmentId: "offline",
              label: "offline",
              instanceId: cursorInstance,
              driver: "cursor",
              outcome: "pending",
              reason: "unreachable",
              updatedAt: expect.any(String),
            },
          ]);
          expect(yield* Ref.get(removals)).toEqual(["source.test|remove"]);

          // The machine comes back: the next sync hands it the removal it missed, once.
          yield* Ref.set(harness.resolveFailuresRef, new Map());
          yield* Ref.set(harness.requests, []);
          expect(yield* service.syncNow).toMatchObject({ providersSynced: 0 });
          expect(yield* Ref.get(removals)).toEqual(["source.test|remove", "offline.test|remove"]);
          expect(yield* service.syncNow).toMatchObject({ providersSynced: 0 });
          expect(yield* Ref.get(removals)).toHaveLength(2);
        } finally {
          cleanup(root);
        }
      }).pipe(Effect.scoped),
  );

  it.effect("refuses sign-in credentials and secret imports when sign-in source is off", () =>
    Effect.gen(function* () {
      const root = tempDir();
      const antigravityDriver = ProviderDriverKind.make("antigravity");
      const antigravityInstanceId = ProviderInstanceId.make("antigravity");
      const segment = (value: string) => Buffer.from(value, "utf8").toString("base64url");
      const slot = `provider-config-${segment(String(antigravityInstanceId))}-${segment("antigravity")}-${segment("apiKey")}`;
      try {
        writeExecutable(NodePath.join(root, "bin", "codex"));
        const harness = yield* makeReceiveHarness({
          root,
          settings: codexSettingsWithSignInSource({ mode: "off" }),
        });
        const service = yield* buildProviderSyncService(harness);
        expect((yield* service.peerPrepare(senderEnvironmentId)).acceptsSignIns).toBe(false);
        const response = yield* receivePayload(service, {
          action: "sync",
          sourceEnvironmentId: senderEnvironmentId,
          sourceLabel: "Sender",
          providers: [
            ...codexSyncPayload().providers,
            {
              driver: antigravityDriver,
              instance: {
                instanceId: antigravityInstanceId,
                driver: antigravityDriver,
                enabled: true,
                secretConfig: { apiKey: SECRET_REDACTED },
              },
              files: [],
              keychain: [
                {
                  service: SETTINGS_SECRET_SERVICE_PREFIX + slot,
                  account: antigravityInstanceId,
                  valueBase64: Buffer.from(SECRET).toString("base64"),
                  updatedAtMs: FIXED_NOW,
                },
              ],
            },
          ],
        });
        expect(response.results.map((result) => result.status)).toEqual(["opted-out", "opted-out"]);
        for (const result of response.results) {
          expect(result).toMatchObject({
            installAttempted: false,
            installed: false,
            appliedFiles: [],
            removedFiles: [],
          });
        }
        expect(NodeFS.existsSync(NodePath.join(root, "home", ".codex", "auth.json"))).toBe(false);
        expect(yield* Ref.get(harness.secretsRef)).toEqual(new Map());
        const settings = yield* Ref.get(harness.settingsRef);
        expect(settings.providerInstances[codexInstanceId]).toBeUndefined();
        expect(settings.providerInstances[antigravityInstanceId]).toBeUndefined();
      } finally {
        cleanup(root);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("accepts sign-in credentials from the pinned home source", () =>
    Effect.gen(function* () {
      const root = tempDir();
      try {
        writeExecutable(NodePath.join(root, "bin", "codex"));
        const harness = yield* makeReceiveHarness({
          root,
          settings: codexSettingsWithSignInSource(
            { mode: "home", environmentId: senderEnvironmentId },
            {},
            { homeEnvironmentIds: [senderEnvironmentId] },
          ),
        });
        const service = yield* buildProviderSyncService(harness);
        expect((yield* service.peerPrepare(senderEnvironmentId)).acceptsSignIns).toBe(true);
        const response = yield* receivePayload(service, codexSyncPayload());
        expect(response.results[0]?.status).toBe("synced");
        expect(
          NodeFS.readFileSync(NodePath.join(root, "home", ".codex", "auth.json"), "utf8"),
        ).toBe(codexAuth(SECRET));
      } finally {
        cleanup(root);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("refuses sign-in credentials from a home other than the pinned source", () =>
    Effect.gen(function* () {
      const root = tempDir();
      try {
        writeExecutable(NodePath.join(root, "bin", "codex"));
        const harness = yield* makeReceiveHarness({
          root,
          settings: codexSettingsWithSignInSource({
            mode: "home",
            environmentId: EnvironmentId.make("other-home"),
          }),
        });
        const service = yield* buildProviderSyncService(harness);
        expect((yield* service.peerPrepare(senderEnvironmentId)).acceptsSignIns).toBe(false);
        const response = yield* receivePayload(service, codexSyncPayload());
        expect(response.results[0]).toMatchObject({
          status: "opted-out",
          installAttempted: false,
          installed: false,
        });
        expect(NodeFS.existsSync(NodePath.join(root, "home", ".codex", "auth.json"))).toBe(false);
        expect(
          (yield* Ref.get(harness.settingsRef)).providerInstances[codexInstanceId],
        ).toBeUndefined();
      } finally {
        cleanup(root);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("keeps home roster checks alongside the pinned sign-in source", () =>
    Effect.gen(function* () {
      const root = tempDir();
      try {
        writeExecutable(NodePath.join(root, "bin", "codex"));
        const harness = yield* makeReceiveHarness({
          root,
          settings: codexSettingsWithSignInSource(
            { mode: "home", environmentId: senderEnvironmentId },
            {},
            { homeEnvironmentIds: [EnvironmentId.make("other-home")] },
          ),
        });
        const service = yield* buildProviderSyncService(harness);
        const response = yield* receivePayload(service, codexSyncPayload());
        expect(response.results[0]).toMatchObject({
          status: "error",
          installAttempted: false,
          installed: false,
        });
        expect(NodeFS.existsSync(NodePath.join(root, "home", ".codex", "auth.json"))).toBe(false);
      } finally {
        cleanup(root);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("keeps accepting linked senders in explicit linked sign-in mode", () =>
    Effect.gen(function* () {
      const root = tempDir();
      try {
        writeExecutable(NodePath.join(root, "bin", "codex"));
        const harness = yield* makeReceiveHarness({
          root,
          settings: codexSettingsWithSignInSource({ mode: "linked" }),
        });
        const service = yield* buildProviderSyncService(harness);
        const response = yield* receivePayload(service, codexSyncPayload());
        expect(response.results[0]?.status).toBe("synced");
      } finally {
        cleanup(root);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("keeps accepting linked senders when the sign-in source setting is absent", () =>
    Effect.gen(function* () {
      const root = tempDir();
      try {
        writeExecutable(NodePath.join(root, "bin", "codex"));
        const legacySettings = { ...codexSettings({}) };
        Reflect.deleteProperty(legacySettings, "providerSignInSource");
        const harness = yield* makeReceiveHarness({ root, settings: legacySettings });
        const service = yield* buildProviderSyncService(harness);
        const response = yield* receivePayload(service, codexSyncPayload());
        expect(response.results[0]?.status).toBe("synced");
      } finally {
        cleanup(root);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("fails closed on an unrecognized sign-in source policy", () =>
    Effect.gen(function* () {
      const root = tempDir();
      try {
        writeExecutable(NodePath.join(root, "bin", "codex"));
        const harness = yield* makeReceiveHarness({
          root,
          settings: codexSettingsWithSignInSource({
            mode: "all",
          } as unknown as ProviderSignInSource),
        });
        const service = yield* buildProviderSyncService(harness);
        const response = yield* receivePayload(service, codexSyncPayload());
        expect(response.results[0]).toMatchObject({
          status: "error",
          installAttempted: false,
          installed: false,
        });
        expect(NodeFS.existsSync(NodePath.join(root, "home", ".codex", "auth.json"))).toBe(false);
      } finally {
        cleanup(root);
      }
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    { name: "off", source: { mode: "off" } },
    {
      name: "a non-selected home",
      source: { mode: "home", environmentId: EnvironmentId.make("other-home") },
    },
  ] satisfies ReadonlyArray<{ readonly name: string; readonly source: ProviderSignInSource }>)(
    "keeps credential-free install-only notifications when sign-in source is $name",
    ({ source }) =>
      Effect.gen(function* () {
        const root = tempDir();
        try {
          writeExecutable(NodePath.join(root, "bin", "codex"));
          const harness = yield* makeReceiveHarness({
            root,
            settings: codexSettingsWithSignInSource(source, {
              [codexInstanceId]: { driver: codexDriver, enabled: true },
            }),
          });
          const service = yield* buildProviderSyncService(harness);
          const payload = codexSyncPayload();
          const response = yield* receivePayload(service, {
            ...payload,
            providers: [{ ...payload.providers[0]!, files: [], keychain: [] }],
          });
          expect(response.results[0]).toMatchObject({
            status: "synced",
            installAttempted: false,
            installed: true,
          });
          expect(NodeFS.existsSync(NodePath.join(root, "home", ".codex", "auth.json"))).toBe(false);
        } finally {
          cleanup(root);
        }
      }).pipe(Effect.scoped),
  );

  it.effect.each([
    { name: "off", source: { mode: "off" } },
    {
      name: "a non-selected home",
      source: { mode: "home", environmentId: EnvironmentId.make("other-home") },
    },
  ] satisfies ReadonlyArray<{ readonly name: string; readonly source: ProviderSignInSource }>)(
    "still removes credentials a sender sent after sign-in source switches to $name",
    ({ source }) =>
      Effect.gen(function* () {
        const root = tempDir();
        try {
          writeExecutable(NodePath.join(root, "bin", "codex"));
          const harness = yield* makeReceiveHarness({
            root,
            settings: codexSettings({
              [codexInstanceId]: { driver: codexDriver, enabled: true },
            }),
          });
          const service = yield* buildProviderSyncService(harness);
          const credentialPath = NodePath.join(root, "home", ".codex", "auth.json");
          expect((yield* receivePayload(service, codexSyncPayload())).results[0]?.status).toBe(
            "synced",
          );
          expect(NodeFS.existsSync(credentialPath)).toBe(true);

          yield* Ref.update(harness.settingsRef, (current) => ({
            ...current,
            providerSignInSource: source,
          }));
          const refused = yield* receivePayload(service, codexSyncPayload());
          expect(refused.results[0]).toMatchObject({
            status: "opted-out",
            installAttempted: false,
            installed: false,
          });
          expect(NodeFS.readFileSync(credentialPath, "utf8")).toBe(codexAuth(SECRET));

          expect((yield* receivePayload(service, codexRemovePayload())).results[0]?.status).toBe(
            "removed",
          );
          expect(NodeFS.existsSync(credentialPath)).toBe(false);
        } finally {
          cleanup(root);
        }
      }).pipe(Effect.scoped),
  );

  it.effect("asks no linked machine to push sign-ins when sign-in source is off", () =>
    Effect.gen(function* () {
      const source = peerLinkFixture("source", { providerLoginSync: true });
      const other = peerLinkFixture("other", { providerLoginSync: true });
      const harness = yield* makeProviderSyncServiceHarness({
        links: [],
        initialSettings: codexSettingsWithSignInSource({ mode: "off" }),
        secretStoreValues: {},
        answer: () => Effect.die(new Error("sign-in sync off must not contact a peer")),
      });
      const service = yield* buildProviderSyncService(harness);
      yield* Deferred.await(harness.initialLinkListRead);
      yield* Ref.set(harness.linksRef, [source, other]);

      expect(
        yield* service.requestSyncFromLinkedMachines({
          instanceId: codexInstanceId,
          driver: codexDriver,
        }),
      ).toEqual({ machinesAsked: 0 });
      expect(yield* Ref.get(harness.requests)).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("asks no linked machine when sign-in source settings are unavailable", () =>
    Effect.gen(function* () {
      const source = peerLinkFixture("source", { providerLoginSync: true });
      const harness = yield* makeProviderSyncServiceHarness({
        links: [source],
        failSettings: true,
        secretStoreValues: {},
        answer: () => Effect.die(new Error("unavailable settings must not contact a peer")),
      });
      const service = yield* buildProviderSyncService(harness);

      expect(
        yield* service.requestSyncFromLinkedMachines({
          instanceId: codexInstanceId,
          driver: codexDriver,
        }),
      ).toEqual({ machinesAsked: 0 });
      expect(yield* Ref.get(harness.requests)).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("asks only the pinned home to push sign-ins", () =>
    Effect.gen(function* () {
      const source = peerLinkFixture("source", { providerLoginSync: true });
      const other = peerLinkFixture("other", { providerLoginSync: true });
      const harness = yield* makeProviderSyncServiceHarness({
        links: [],
        initialSettings: codexSettingsWithSignInSource({
          mode: "home",
          environmentId: EnvironmentId.make("source"),
        }),
        secretStoreValues: {},
        answer: (request) => {
          if (request.path !== PROVIDER_SYNC_PEER_REQUEST_INSTANCE_PATH) {
            return Effect.die(new Error(`unexpected provider-sync path ${request.path}`));
          }
          return Effect.succeed(
            Response.json({
              accepted: true,
              completed: true,
            }),
          );
        },
      });
      const service = yield* buildProviderSyncService(harness);
      yield* Deferred.await(harness.initialLinkListRead);
      yield* Ref.set(harness.linksRef, [source, other]);

      expect(
        yield* service.requestSyncFromLinkedMachines({
          instanceId: codexInstanceId,
          driver: codexDriver,
        }),
      ).toEqual({ machinesAsked: 1 });
      const requests = yield* Ref.get(harness.requests);
      expect(requests.map(({ origin, path, body }) => ({ origin, path, body }))).toEqual([
        {
          origin: "http://source.test",
          path: PROVIDER_SYNC_PEER_REQUEST_INSTANCE_PATH,
          body: { instanceId: "codex", driver: "codex" },
        },
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("asks only receiving-roster homes to push sign-ins in linked mode", () =>
    Effect.gen(function* () {
      const source = peerLinkFixture("source", { providerLoginSync: true });
      const other = peerLinkFixture("other", { providerLoginSync: true });
      const harness = yield* makeProviderSyncServiceHarness({
        links: [],
        initialSettings: codexSettingsWithSignInSource(
          { mode: "linked" },
          {},
          {
            homeEnvironmentIds: [EnvironmentId.make("source"), EnvironmentId.make("receiver")],
          },
        ),
        secretStoreValues: {},
        answer: (request) => {
          if (request.path !== PROVIDER_SYNC_PEER_REQUEST_INSTANCE_PATH) {
            return Effect.die(new Error(`unexpected provider-sync path ${request.path}`));
          }
          return Effect.succeed(Response.json({ accepted: true, completed: true }));
        },
      });
      const service = yield* buildProviderSyncService(harness);
      yield* Deferred.await(harness.initialLinkListRead);
      yield* Ref.set(harness.linksRef, [source, other]);

      expect(
        yield* service.requestSyncFromLinkedMachines({
          instanceId: codexInstanceId,
          driver: codexDriver,
        }),
      ).toEqual({ machinesAsked: 1 });
      const requests = yield* Ref.get(harness.requests);
      expect(requests.map(({ origin }) => origin)).toEqual(["http://source.test"]);
    }).pipe(Effect.scoped),
  );

  it.effect("does not ask a pinned home excluded by the receiving roster", () =>
    Effect.gen(function* () {
      const source = peerLinkFixture("source", { providerLoginSync: true });
      const other = peerLinkFixture("other", { providerLoginSync: true });
      const harness = yield* makeProviderSyncServiceHarness({
        links: [],
        initialSettings: codexSettingsWithSignInSource(
          { mode: "home", environmentId: EnvironmentId.make("source") },
          {},
          { homeEnvironmentIds: [EnvironmentId.make("other")] },
        ),
        secretStoreValues: {},
        answer: () => Effect.die(new Error("an unenrolled pinned home must not be asked")),
      });
      const service = yield* buildProviderSyncService(harness);
      yield* Ref.set(harness.linksRef, [source, other]);

      expect(
        yield* service.requestSyncFromLinkedMachines({
          instanceId: codexInstanceId,
          driver: codexDriver,
        }),
      ).toEqual({ machinesAsked: 0 });
      expect(yield* Ref.get(harness.requests)).toEqual([]);
    }).pipe(Effect.scoped),
  );

  describe("primary and backup homes", () => {
    const studio = EnvironmentId.make("studio");
    const laptop = EnvironmentId.make("laptop");
    const codexId = ProviderInstanceId.make("codex");
    const codexDriver = ProviderDriverKind.make("codex");
    const codexInstances = { [codexId]: { driver: codexDriver, enabled: true } };
    const fleet = [studio, laptop];
    const mainOnly: ProviderSignInSource = { mode: "home", environmentId: studio };
    const signInsOff: ProviderSignInSource = { mode: "off" };
    const workerSource: ProviderSignInSource = {
      mode: "home",
      environmentId: studio,
      backups: [laptop],
    };

    // A registry whose Codex account the test can change, as a real sign-in would.
    const makeAccountRegistry = (email: string) =>
      Effect.gen(function* () {
        const emailRef = yield* Ref.make(email);
        const emptyContext = yield* Layer.build(ProviderRegistry.layerEmpty);
        const base = Context.get(emptyContext, ProviderRegistry.ProviderRegistry);
        const registry = ProviderRegistry.ProviderRegistry.of({
          ...base,
          getProviders: Ref.get(emailRef).pipe(
            Effect.map((current) => [
              {
                instanceId: codexId,
                driver: codexDriver,
                status: "ready",
                enabled: true,
                installed: true,
                auth: { status: "authenticated", email: current },
                checkedAt: "1970-01-01T00:00:00.000Z",
                version: "1.0.0",
                models: [],
                slashCommands: [],
                skills: [],
              } satisfies ServerProvider,
            ]),
          ),
          reloadSecretsAndRefresh: () => Effect.succeed([]),
          rebuildMissingAndRefresh: Effect.succeed([]),
        });
        return { emailRef, layer: Layer.succeed(ProviderRegistry.ProviderRegistry, registry) };
      });

    const deliverAs =
      (
        receiverService: Effect.Success<ReturnType<typeof buildProviderSyncService>>,
        environmentId: string,
        down?: Ref.Ref<boolean>,
      ) =>
      (request: ProviderSyncSeenRequest) =>
        Effect.gen(function* () {
          if (down !== undefined && (yield* Ref.get(down))) {
            return new Response("unavailable", { status: 503 });
          }
          if (request.path === PROVIDER_SYNC_PEER_PREPARE_PATH) {
            const prepared = yield* Effect.orDie(receiverService.peerPrepare(environmentId));
            return Response.json(prepared);
          }
          if (request.path === PROVIDER_SYNC_PEER_APPLY_PATH) {
            const result = yield* Effect.orDie(
              receiverService.peerReceive(decodeProviderSyncEnvelope(request.body), {
                environmentId,
                sessionId: `${environmentId}-session`,
              }),
            );
            return Response.json(result);
          }
          return yield* Effect.die(new Error(`unexpected provider-sync path ${request.path}`));
        });

    const makeFleet = (input: {
      readonly root: string;
      readonly workerSource?: ProviderSignInSource;
      readonly homes?: readonly EnvironmentId[];
    }) =>
      Effect.gen(function* () {
        const homes = input.homes ?? fleet;
        writeExecutable(NodePath.join(input.root, "bin", "codex"));
        const workerAccount = yield* makeAccountRegistry("primary@example.com");
        const workerHarness = yield* makeReceiveHarness({
          root: input.root,
          homeDir: NodePath.join(input.root, "worker-home"),
          stateBaseDir: NodePath.join(input.root, "worker-state"),
          environmentId: "worker",
          providerRegistry: workerAccount.layer,
          settings: {
            ...codexSettings(codexInstances),
            homeEnvironmentIds: homes,
            providerSignInSource: input.workerSource ?? workerSource,
          },
        });
        const worker = yield* buildProviderSyncService(workerHarness);
        const makeHome = (environmentId: EnvironmentId, token: string, mtimeMs: number) =>
          Effect.gen(function* () {
            const homeDir = NodePath.join(input.root, `${environmentId}-home`);
            writeCredential(
              NodePath.join(homeDir, ".codex", "auth.json"),
              codexAuth(token),
              mtimeMs,
            );
            const account = yield* makeAccountRegistry("primary@example.com");
            const down = yield* Ref.make(false);
            const harness = yield* makeProviderSyncServiceHarness({
              links: [],
              homeDir,
              environmentId: String(environmentId),
              stateBaseDir: NodePath.join(input.root, `${environmentId}-state`),
              providerRegistry: account.layer,
              initialSettings: {
                ...codexSettings(codexInstances),
                homeEnvironmentIds: homes,
                providerSignInsToWorkers: true,
                providerSignInBackups: true,
              },
              answer: deliverAs(worker, String(environmentId), down),
            });
            const service = yield* buildProviderSyncService(harness);
            yield* Deferred.await(harness.initialLinkListRead);
            yield* Ref.set(harness.linksRef, [
              peerLinkFixture("worker"),
              ...homes
                .filter((other) => other !== environmentId)
                .map((other) => peerLinkFixture(String(other))),
            ]);
            return { harness, service, account, down };
          });
        const backup = yield* makeHome(laptop, "laptop-copy-of-account", FIXED_NOW + 1_000);
        return { workerHarness, worker, workerAccount, backup, makeHome };
      });

    const workerAuth = (root: string) =>
      NodeFS.readFileSync(NodePath.join(root, "worker-home", ".codex", "auth.json"), "utf8");
    const workerHasAuth = (root: string) =>
      NodeFS.existsSync(NodePath.join(root, "worker-home", ".codex", "auth.json"));
    const reasonOf = (
      result: Option.Option<{ readonly providers?: ReadonlyArray<ProviderSyncDeliveryItem> }>,
    ) => Option.getOrUndefined(result)?.providers?.find((item) => item.driver === "codex");

    it.effect(
      "a backup stands in only while the main home is out of reach and silent, for the same account",
      () =>
        Effect.gen(function* () {
          const root = tempDir();
          try {
            const { backup, workerAccount, workerHarness } = yield* makeFleet({ root });
            const syncBackup = backup.service.syncNowToLinkedMachine(EnvironmentId.make("worker"));

            // Just started, the worker has not had a full lease without its main home.
            expect(reasonOf(yield* syncBackup)?.reason).toBe("primary-active");
            yield* TestClock.adjust("16 minutes");
            // The main home answers the backup, so it stays on standby.
            expect(reasonOf(yield* syncBackup)?.reason).toBe("primary-active");
            // A link that says nothing about the main home is no proof it is down.
            yield* Ref.set(backup.harness.resolveFailuresRef, new Map([["studio", "expired"]]));
            expect(reasonOf(yield* syncBackup)?.reason).toBe("primary-unknown");
            expect(workerHasAuth(root)).toBe(false);

            yield* Ref.set(backup.harness.resolveFailuresRef, new Map([["studio", "unreachable"]]));
            // Another account on the backup is never a stand-in for this one.
            yield* Ref.set(backup.account.emailRef, "someone-else@example.com");
            expect(reasonOf(yield* syncBackup)?.reason).toBe("other-account");
            expect(workerHasAuth(root)).toBe(false);
            yield* Ref.set(backup.account.emailRef, "primary@example.com");
            // The worker names no account it could match yet.
            yield* Ref.set(workerAccount.emailRef, "");
            expect(reasonOf(yield* syncBackup)?.reason).toBe("other-account");
            yield* Ref.set(workerAccount.emailRef, "primary@example.com");

            expect(reasonOf(yield* syncBackup)?.outcome).toBe("synced");
            expect(workerAuth(root)).toBe(codexAuth("laptop-copy-of-account"));

            // Turning backups off on the worker, or its sign-ins off, ends the stand-in at once.
            for (const source of [mainOnly, signInsOff]) {
              yield* Ref.update(workerHarness.settingsRef, (current) => ({
                ...current,
                providerSignInSource: source,
              }));
              expect(reasonOf(yield* syncBackup)?.reason).toBe(
                source.mode === "home" ? "other-home" : "sign-ins-off",
              );
            }
          } finally {
            cleanup(root);
          }
        }).pipe(Effect.scoped),
    );

    it.effect(
      "the main home's heartbeat keeps a backup on standby, and it takes its sign-in back after an outage",
      () =>
        Effect.gen(function* () {
          const root = tempDir();
          try {
            const { backup, makeHome } = yield* makeFleet({ root });
            const main = yield* makeHome(studio, "studio-copy-of-account", FIXED_NOW);
            const worker = EnvironmentId.make("worker");
            expect(reasonOf(yield* main.service.syncNowToLinkedMachine(worker))?.outcome).toBe(
              "synced",
            );
            expect(workerAuth(root)).toBe(codexAuth("studio-copy-of-account"));

            // The backup cannot reach the main home, but the worker still hears from it each pass.
            yield* Ref.set(backup.harness.resolveFailuresRef, new Map([["studio", "unreachable"]]));
            yield* TestClock.adjust("16 minutes");
            expect(reasonOf(yield* backup.service.syncNowToLinkedMachine(worker))?.reason).toBe(
              "primary-active",
            );

            // The main home goes quiet for a full lease: the backup stands in.
            yield* Ref.set(main.down, true);
            yield* Ref.set(main.harness.resolveFailuresRef, new Map([["worker", "unreachable"]]));
            yield* TestClock.adjust("16 minutes");
            expect(reasonOf(yield* backup.service.syncNowToLinkedMachine(worker))?.outcome).toBe(
              "synced",
            );
            expect(workerAuth(root)).toBe(codexAuth("laptop-copy-of-account"));

            // Back up, its next passes reclaim the unchanged copy.
            yield* Ref.set(main.down, false);
            yield* Ref.set(main.harness.resolveFailuresRef, new Map());
            yield* TestClock.adjust("11 minutes");
            expect(workerAuth(root)).toBe(codexAuth("studio-copy-of-account"));
          } finally {
            cleanup(root);
          }
        }).pipe(Effect.scoped),
    );

    it.effect.each([
      "on the worker",
      "everywhere",
      "while the main home was disconnected",
    ] as const)("automatically reclaims a stand-in after backups are disabled %s", (where) =>
      Effect.gen(function* () {
        const root = tempDir();
        try {
          const { backup, makeHome, workerHarness } = yield* makeFleet({ root });
          const main = yield* makeHome(studio, "studio-copy-of-account", FIXED_NOW);
          const worker = EnvironmentId.make("worker");
          if (where === "while the main home was disconnected") {
            yield* Ref.update(main.harness.settingsRef, (current) => ({
              ...current,
              providerSignInBackups: false,
            }));
          }
          yield* main.service.syncNowToLinkedMachine(worker);
          yield* Ref.set(main.down, true);
          yield* Ref.set(main.harness.resolveFailuresRef, new Map([["worker", "unreachable"]]));
          yield* Ref.set(backup.harness.resolveFailuresRef, new Map([["studio", "unreachable"]]));
          yield* TestClock.adjust("16 minutes");
          expect(reasonOf(yield* backup.service.syncNowToLinkedMachine(worker))?.outcome).toBe(
            "synced",
          );
          expect(workerAuth(root)).toBe(codexAuth("laptop-copy-of-account"));
          yield* Ref.update(workerHarness.settingsRef, (current) => ({
            ...current,
            providerSignInSource: mainOnly,
          }));
          if (where !== "on the worker") {
            for (const home of [main, backup]) {
              yield* Ref.update(home.harness.settingsRef, (current) => ({
                ...current,
                providerSignInBackups: false,
              }));
            }
          }
          yield* Ref.set(main.down, false);
          yield* Ref.set(main.harness.resolveFailuresRef, new Map());
          yield* TestClock.adjust("11 minutes");
          expect(workerAuth(root)).toBe(codexAuth("studio-copy-of-account"));
        } finally {
          cleanup(root);
        }
      }).pipe(Effect.scoped),
    );
    it.effect(
      "a sign-in changed on the worker during an outage stays when the main home returns",
      () =>
        Effect.gen(function* () {
          const root = tempDir();
          try {
            const { backup, makeHome } = yield* makeFleet({ root });
            const main = yield* makeHome(studio, "studio-copy-of-account", FIXED_NOW);
            const worker = EnvironmentId.make("worker");
            yield* main.service.syncNowToLinkedMachine(worker);
            yield* Ref.set(main.down, true);
            yield* Ref.set(backup.harness.resolveFailuresRef, new Map([["studio", "unreachable"]]));
            yield* TestClock.adjust("16 minutes");
            expect(reasonOf(yield* backup.service.syncNowToLinkedMachine(worker))?.outcome).toBe(
              "synced",
            );
            writeCredential(
              NodePath.join(root, "worker-home", ".codex", "auth.json"),
              codexAuth("signed-in-again-here"),
              FIXED_NOW + 5_000,
            );
            yield* Ref.set(main.down, false);
            yield* TestClock.adjust("11 minutes");
            expect(workerAuth(root)).toBe(codexAuth("signed-in-again-here"));

            // The worker kept its own sign-in on the main home's automatic pass.

            // An explicit request reaches the worker, whose own newer sign-in wins.
            expect(reasonOf(yield* main.service.syncNowToLinkedMachine(worker))?.reason).toBe(
              "kept-newer-local",
            );
            expect(workerAuth(root)).toBe(codexAuth("signed-in-again-here"));
          } finally {
            cleanup(root);
          }
        }).pipe(Effect.scoped),
    );

    it.effect("replaces a worker's sign-in when another account holds it, newer or not", () =>
      Effect.gen(function* () {
        const root = tempDir();
        try {
          const { workerAccount, makeHome } = yield* makeFleet({ root });
          const main = yield* makeHome(studio, "main-account", FIXED_NOW);
          yield* Ref.set(workerAccount.emailRef, "other@example.com");
          writeCredential(
            NodePath.join(root, "worker-home", ".codex", "auth.json"),
            codexAuth("worker-own-account"),
            FIXED_NOW + 60_000,
          );

          const result = yield* main.service.syncNowToLinkedMachine(EnvironmentId.make("worker"));

          expect(reasonOf(result)?.outcome).toBe("synced");
          expect(reasonOf(result)?.reason).toBe("account-replaced");
          expect(workerAuth(root)).toBe(codexAuth("main-account"));
        } finally {
          cleanup(root);
        }
      }).pipe(Effect.scoped),
    );

    it.effect(
      "replaces a newer local copy when the live probe cannot name the account but the record can",
      () =>
        Effect.gen(function* () {
          const root = tempDir();
          try {
            const { workerAccount, makeHome } = yield* makeFleet({ root });
            const main = yield* makeHome(studio, "main-own-account", FIXED_NOW);
            const worker = EnvironmentId.make("worker");
            expect(reasonOf(yield* main.service.syncNowToLinkedMachine(worker))?.outcome).toBe(
              "synced",
            );

            // The worker's own probe stops naming an account, and it signs in again locally.
            yield* Ref.set(workerAccount.emailRef, "");
            writeCredential(
              NodePath.join(root, "worker-home", ".codex", "auth.json"),
              codexAuth("worker-own-account"),
              FIXED_NOW + 60_000,
            );
            // The main home now holds a different account than the one the worker recorded.
            yield* Ref.set(main.account.emailRef, "other@example.com");

            const result = yield* main.service.syncNowToLinkedMachine(worker);

            expect(reasonOf(result)?.outcome).toBe("synced");
            expect(reasonOf(result)?.reason).toBe("account-replaced");
            expect(workerAuth(root)).toBe(codexAuth("main-own-account"));
          } finally {
            cleanup(root);
          }
        }).pipe(Effect.scoped),
    );

    it.effect("a backup cannot win an enrollment race before the worker receives its order", () =>
      Effect.gen(function* () {
        const root = tempDir();
        try {
          const { backup, workerHarness } = yield* makeFleet({
            root,
            workerSource: { mode: "linked" },
          });
          const send = backup.service.syncNowToLinkedMachine(EnvironmentId.make("worker"));
          expect(reasonOf(yield* send)?.reason).toBe("backup-changed");
          expect(workerHasAuth(root)).toBe(false);
          for (const choice of [{}, { backups: [] }]) {
            yield* Ref.update(workerHarness.settingsRef, (current) => ({
              ...current,
              providerSignInSource: { mode: "home" as const, environmentId: laptop, ...choice },
            }));
            expect(reasonOf(yield* send)?.outcome).toBe("synced");
          }
          expect(workerAuth(root)).toBe(codexAuth("laptop-copy-of-account"));
        } finally {
          cleanup(root);
        }
      }).pipe(Effect.scoped),
    );

    it.effect("a stale worker cannot reactivate a disabled or reordered backup", () =>
      Effect.gen(function* () {
        const root = tempDir();
        try {
          const { backup } = yield* makeFleet({ root });
          yield* TestClock.adjust("16 minutes");
          yield* Ref.set(backup.harness.resolveFailuresRef, new Map([["studio", "unreachable"]]));
          const syncBackup = backup.service.syncNowToLinkedMachine(EnvironmentId.make("worker"));
          expect(workerHasAuth(root)).toBe(false);
          for (const patch of [
            { providerSignInBackups: false },
            { providerSignInBackups: true, homeEnvironmentIds: [laptop, studio] },
          ]) {
            yield* Ref.update(backup.harness.settingsRef, (current) => ({ ...current, ...patch }));
            expect(reasonOf(yield* syncBackup)).toMatchObject({
              outcome: "declined",
              reason: "backup-changed",
            });
            expect(workerHasAuth(root)).toBe(false);
          }
        } finally {
          cleanup(root);
        }
      }).pipe(Effect.scoped),
    );

    it.effect(
      "a second backup waits for both higher homes, then gives way to the first backup",
      () =>
        Effect.gen(function* () {
          const root = tempDir();
          try {
            const spare = EnvironmentId.make("spare");
            const { backup, makeHome } = yield* makeFleet({
              root,
              homes: [studio, laptop, spare],
              workerSource: { mode: "home", environmentId: studio, backups: [laptop, spare] },
            });
            const second = yield* makeHome(spare, "second-backup", FIXED_NOW + 2_000);
            const worker = EnvironmentId.make("worker");
            const syncSecond = second.service.syncNowToLinkedMachine(worker);
            yield* Ref.set(backup.down, true);
            yield* TestClock.adjust("16 minutes");
            yield* Ref.set(second.harness.resolveFailuresRef, new Map([["studio", "unreachable"]]));
            expect(reasonOf(yield* syncSecond)?.reason).toBe("primary-active");
            expect(workerHasAuth(root)).toBe(false);
            yield* Ref.set(
              second.harness.resolveFailuresRef,
              new Map([
                ["studio", "unreachable"],
                ["laptop", "unreachable"],
              ]),
            );
            expect(reasonOf(yield* syncSecond)?.outcome).toBe("synced");
            expect(workerAuth(root)).toBe(codexAuth("second-backup"));
            yield* Ref.set(backup.down, false);
            yield* Ref.set(backup.harness.resolveFailuresRef, new Map([["studio", "unreachable"]]));
            expect(reasonOf(yield* backup.service.syncNowToLinkedMachine(worker))?.outcome).toBe(
              "synced",
            );
            expect(workerAuth(root)).toBe(codexAuth("laptop-copy-of-account"));
          } finally {
            cleanup(root);
          }
        }).pipe(Effect.scoped),
    );

    it.effect("a worker with one home and no backups never takes a second home's sign-in", () =>
      Effect.gen(function* () {
        const root = tempDir();
        try {
          const { backup } = yield* makeFleet({
            root,
            workerSource: mainOnly,
          });
          yield* Ref.set(backup.harness.resolveFailuresRef, new Map([["studio", "unreachable"]]));
          yield* TestClock.adjust("16 minutes");
          const result = yield* backup.service.syncNowToLinkedMachine(EnvironmentId.make("worker"));
          expect(reasonOf(result)?.reason).toBe("other-home");
          expect(workerHasAuth(root)).toBe(false);
        } finally {
          cleanup(root);
        }
      }).pipe(Effect.scoped),
    );
  });

  describe("receiver-side provider refresh", () => {
    const mistralDriver = ProviderDriverKind.make("mistral");
    const mistralInstanceId = ProviderInstanceId.make("mistral");
    const museDriver = ProviderDriverKind.make("muse");
    const museInstanceId = ProviderInstanceId.make("muse");

    /** A registry that records every refresh the sync service schedules. */
    const makeRegistryProbe = Effect.gen(function* () {
      const reloadCalls = yield* Queue.unbounded<ProviderInstanceId | undefined>();
      const rebuildCalls = yield* Queue.unbounded<null>();
      const emptyContext = yield* Layer.build(ProviderRegistry.layerEmpty);
      const base = Context.get(emptyContext, ProviderRegistry.ProviderRegistry);
      const registry = ProviderRegistry.ProviderRegistry.of({
        ...base,
        reloadSecretsAndRefresh: (instanceId) =>
          Queue.offer(reloadCalls, instanceId).pipe(Effect.as([])),
        rebuildMissingAndRefresh: Queue.offer(rebuildCalls, null).pipe(Effect.as([])),
      });
      return {
        reloadCalls,
        rebuildCalls,
        layer: Layer.succeed(ProviderRegistry.ProviderRegistry, registry),
      };
    });

    const wireInstance = (driver: ProviderDriverKind, instanceId: ProviderInstanceId) => ({
      instanceId,
      driver,
      enabled: true,
    });

    const MUSE_TEST_VERSION = "1.4.28-R10562.1";
    const MUSE_TEST_BINARY = new TextEncoder().encode("fake-muse-binary-bytes");
    const museManifest = () => ({
      version: MUSE_TEST_VERSION,
      checksum_algorithm: "sha256",
      artifacts: Object.fromEntries(
        (["x86_linux", "aarch64_linux", "x86_macos", "aarch64_macos"] as const).map(
          (platformKey) => [
            platformKey,
            {
              url: `https://lookaside.facebook.com/lookaside/muse/download/?channel=muse&version=${MUSE_TEST_VERSION}&file=muse-${platformKey.replaceAll("_", "-")}`,
              checksum: credentialDigest(MUSE_TEST_BINARY),
              size: MUSE_TEST_BINARY.length,
            },
          ],
        ),
      ),
    });

    it.effect("reloads secrets and refreshes the instance a peer write touched", () =>
      Effect.gen(function* () {
        const root = tempDir();
        try {
          const probe = yield* makeRegistryProbe;
          const harness = yield* makeReceiveHarness({
            root,
            settings: codexSettings({
              [mistralInstanceId]: {
                driver: mistralDriver,
                enabled: true,
                syncToLinkedMachines: true,
              },
            }),
            providerRegistry: probe.layer,
          });
          const service = yield* buildProviderSyncService(harness);
          const response = yield* receivePayload(service, {
            action: "sync",
            sourceEnvironmentId: senderEnvironmentId,
            sourceLabel: "Sender",
            providers: [
              {
                driver: mistralDriver,
                instance: wireInstance(mistralDriver, mistralInstanceId),
                files: [
                  {
                    relativePath: ".env",
                    bytesBase64: Buffer.from("MISTRAL_API_KEY=synced\n", "utf8").toString("base64"),
                    updatedAtMs: FIXED_NOW,
                  },
                ],
                keychain: [],
              },
            ],
          });
          expect(response.results[0]).toMatchObject({ driver: "mistral", status: "synced" });
          expect(yield* Queue.take(probe.reloadCalls)).toBe(mistralInstanceId);
          // A credential write triggers no missing-CLI rebuild.
          expect(Option.isNone(yield* Queue.poll(probe.rebuildCalls))).toBe(true);
        } finally {
          cleanup(root);
        }
      }).pipe(Effect.scoped),
    );

    it.effect("refreshes on a peer removal but not on an unchanged re-push", () =>
      Effect.gen(function* () {
        const root = tempDir();
        try {
          writeExecutable(NodePath.join(root, "bin", "codex"));
          const probe = yield* makeRegistryProbe;
          const harness = yield* makeReceiveHarness({
            root,
            settings: codexSettings({
              [codexInstanceId]: {
                driver: codexDriver,
                enabled: true,
                syncToLinkedMachines: true,
              },
            }),
            providerRegistry: probe.layer,
          });
          const service = yield* buildProviderSyncService(harness);

          const first = yield* receivePayload(service, codexSyncPayload());
          expect(first.results[0]).toMatchObject({ driver: "codex", status: "synced" });
          expect(yield* Queue.take(probe.reloadCalls)).toBe(codexInstanceId);

          // Same bytes again apply nothing, so nothing refreshes.
          const second = yield* receivePayload(service, codexSyncPayload());
          expect(second.results[0]).toMatchObject({ driver: "codex", status: "synced" });
          expect(Option.isNone(yield* Queue.poll(probe.reloadCalls))).toBe(true);
          expect(Option.isNone(yield* Queue.poll(probe.rebuildCalls))).toBe(true);

          const removed = yield* receivePayload(service, codexRemovePayload());
          expect(removed.results[0]).toMatchObject({ driver: "codex", status: "removed" });
          expect(yield* Queue.take(probe.reloadCalls)).toBe(codexInstanceId);
        } finally {
          cleanup(root);
        }
      }).pipe(Effect.scoped),
    );

    const deliverTo =
      (receiverService: Effect.Success<ReturnType<typeof buildProviderSyncService>>) =>
      (request: ProviderSyncSeenRequest) => {
        if (request.path === PROVIDER_SYNC_PEER_PREPARE_PATH) {
          return receiverService.peerPrepare(senderEnvironmentId).pipe(
            Effect.orDie,
            Effect.map((prepared) => Response.json(prepared)),
          );
        }
        if (request.path === PROVIDER_SYNC_PEER_APPLY_PATH) {
          const envelope = decodeProviderSyncEnvelope(request.body);
          return receiverService
            .peerReceive(envelope, {
              environmentId: String(senderEnvironmentId),
              sessionId: "sender-session",
            })
            .pipe(
              Effect.orDie,
              Effect.map((result) => Response.json(result)),
            );
        }
        return Effect.die(new Error(`unexpected provider-sync path ${request.path}`));
      };

    it.effect(
      "sends only the newest saved key on approved links without waiting for a periodic pass",
      () =>
        Effect.gen(function* () {
          const root = tempDir();
          try {
            const instanceId = ProviderInstanceId.make("opendesign");
            const driver = ProviderDriverKind.make("opendesign");
            const probe = yield* makeRegistryProbe;
            writeExecutable(NodePath.join(root, "bin", "opencode"));
            const worker = yield* makeProviderSyncServiceHarness({
              environmentId: "worker",
              links: [],
              persistedSettings: true,
              homeDir: NodePath.join(root, "worker"),
              stateBaseDir: NodePath.join(root, "worker-state"),
              env: { PATH: NodePath.join(root, "bin") },
              providerRegistry: probe.layer,
              answer: () => Effect.die(new Error("unexpected reverse sync")),
            });
            const workerContext = yield* Layer.build(worker.layer);
            const receiver = Context.get(
              workerContext,
              ProviderCredentialSyncService.ProviderCredentialSync,
            );
            const target = Context.get(workerContext, ServerSettingsService.ServerSettingsService);
            yield* target.updateSettings({ homeEnvironmentIds: [senderEnvironmentId] });
            const received: Array<ProviderInstanceId | undefined> = [];
            const harness = yield* makeProviderSyncServiceHarness({
              environmentId: String(senderEnvironmentId),
              links: [],
              persistedSettings: true,
              homeDir: NodePath.join(root, "source"),
              stateBaseDir: NodePath.join(root, "source-state"),
              answer: deliverTo({
                ...receiver,
                peerReceive: (...args) =>
                  receiver.peerReceive(...args).pipe(
                    Effect.tap(({ results }) =>
                      Effect.sync(() => {
                        for (const result of results) {
                          if (result.driver === driver) received.push(result.instanceId);
                        }
                      }),
                    ),
                  ),
              }),
            });
            const context = yield* Layer.build(harness.layer);
            const settings = Context.get(context, ServerSettingsService.ServerSettingsService);
            yield* Deferred.await(harness.initialLinkListRead);
            yield* settings.updateProviderInstance({
              operation: "upsert",
              instanceId,
              instance: {
                driver,
                enabled: true,
                syncToLinkedMachines: true,
                config: { apiKey: "", modelId: "test-model" },
              },
            });
            const reads = yield* Ref.get(harness.listReads);
            yield* Ref.set(harness.linksRef, [
              peerLinkFixture("worker", { providerLoginSync: true }),
              peerLinkFixture("revoked", { providerLoginSync: true }),
              peerLinkFixture("off", { providerLoginSync: false }),
              peerLinkFixture("sandbox", { access: "auto", providerLoginSync: true }),
              peerLinkFixture("expired", { status: "expired", providerLoginSync: true }),
            ]);
            expect(yield* Ref.get(harness.requests)).toEqual([]);

            const before = yield* settings.getSettings;
            yield* settings.updateProviderInstance({
              operation: "upsert",
              instanceId,
              instance: {
                ...before.providerInstances[instanceId]!,
                config: { apiKey: "saved-fixture-key", modelId: "test-model" },
              },
            });
            yield* TestClock.adjust("1 second");
            yield* settings.updateProviderInstance({
              operation: "upsert",
              instanceId,
              instance: {
                ...before.providerInstances[instanceId]!,
                config: { apiKey: "updated-fixture-key", modelId: "test-model" },
              },
            });
            yield* Ref.update(harness.linksRef, (links) =>
              links.map((link) =>
                link.stored.environmentId === "revoked"
                  ? peerLinkFixture("revoked", { providerLoginSync: false })
                  : link,
              ),
            );
            yield* TestClock.adjust("1999 millis");
            expect(yield* Ref.get(harness.requests)).toEqual([]);
            yield* TestClock.adjust("1 millis");
            expect(yield* Queue.take(probe.reloadCalls)).toBe(instanceId);
            // Join the same sync lock before counting requests to the other destinations.
            const sender = Context.get(
              context,
              ProviderCredentialSyncService.ProviderCredentialSync,
            );
            expect(yield* sender.syncNowToLinkedMachine(EnvironmentId.make("revoked"))).toEqual(
              Option.none(),
            );
            const requests = yield* Ref.get(harness.requests);
            expect(requests.map(({ origin }) => origin)).toEqual([
              "http://worker.test",
              "http://worker.test",
            ]);
            expect(yield* Ref.get(harness.listReads)).toBe(reads);
            expect(requests.map(({ path }) => path)).toEqual([
              PROVIDER_SYNC_PEER_PREPARE_PATH,
              PROVIDER_SYNC_PEER_APPLY_PATH,
            ]);
            expect((yield* target.getSettings).providerInstances[instanceId]?.config).toMatchObject(
              {
                apiKey: "updated-fixture-key",
              },
            );
            expect(JSON.stringify(requests)).not.toContain("updated-fixture-key");
            // Saving an unrelated, local-only key must not force another sign-in to this worker.
            yield* settings.updateProviderInstance({
              operation: "upsert",
              instanceId: ProviderInstanceId.make("opendesign_local_only"),
              instance: {
                driver,
                enabled: true,
                syncToLinkedMachines: false,
                config: { apiKey: "local-only-fixture-key", modelId: "test-model" },
              },
            });
            yield* TestClock.adjust("2 seconds");
            yield* sender.syncNowToLinkedMachine(EnvironmentId.make("revoked"));
            expect((yield* Ref.get(harness.requests)).length).toBe(requests.length);
            expect(
              (yield* target.getSettings).providerInstances[
                ProviderInstanceId.make("opendesign_local_only")
              ],
            ).toBeUndefined();
            expect(received).toEqual([instanceId]);

            const second = ProviderInstanceId.make("opendesign_work");
            yield* settings.updateProviderInstance({
              operation: "upsert",
              instanceId: second,
              instance: {
                driver,
                enabled: true,
                syncToLinkedMachines: true,
                config: { apiKey: "work-fixture-key", modelId: "test-model" },
              },
            });
            yield* TestClock.adjust("2 seconds");
            expect(yield* Queue.take(probe.reloadCalls)).toBe(second);
            yield* sender.syncNowToLinkedMachine(EnvironmentId.make("revoked"));
            expect(received).toEqual([instanceId, second]);
            expect(yield* Ref.get(worker.requests)).toEqual([]);
          } finally {
            cleanup(root);
          }
        }).pipe(Effect.scoped),
    );

    it.effect("delivers an OpenDesign Go key to the matching account on a one-way worker", () =>
      Effect.gen(function* () {
        const root = tempDir();
        const instanceId = ProviderInstanceId.make("opendesign");
        const driver = ProviderDriverKind.make("opendesign");
        const segment = (s: string) => Buffer.from(s).toString("base64url");
        const slot = [
          "provider-config",
          segment(instanceId),
          segment(driver),
          segment("apiKey"),
        ].join("-");
        const config = { apiKey: SECRET_REDACTED };
        const probe = yield* makeRegistryProbe;
        try {
          writeExecutable(NodePath.join(root, "bin", "opencode"));
          const worker = yield* makeReceiveHarness({
            root,
            environmentId: "worker",
            stateBaseDir: NodePath.join(root, "worker-state"),
            settings: {
              ...DEFAULT_SERVER_SETTINGS,
              homeEnvironmentIds: [senderEnvironmentId],
              providerInstances: { [instanceId]: { driver, enabled: true } },
            },
            providerRegistry: probe.layer,
          });
          const receiver = yield* buildProviderSyncService(worker);
          const home = yield* makeProviderSyncServiceHarness({
            environmentId: String(senderEnvironmentId),
            homeDir: NodePath.join(root, "source"),
            stateBaseDir: NodePath.join(root, "source-state"),
            links: [],
            initialSettings: {
              ...DEFAULT_SERVER_SETTINGS,
              homeEnvironmentIds: [senderEnvironmentId],
              providerInstances: { [instanceId]: { driver, enabled: true, config } },
            },
            secretStoreValues: { [slot]: SECRET },
            answer: deliverTo(receiver),
          });
          const sender = yield* buildProviderSyncService(home);
          yield* Deferred.await(home.initialLinkListRead);
          yield* Ref.set(home.linksRef, [peerLinkFixture("worker", { providerLoginSync: true })]);
          const result = yield* sender.pushInstanceToLinkedMachine({
            targetEnvironmentId: EnvironmentId.make("worker"),
            instanceId,
            driver,
          });
          expect(result).toEqual({ outcome: "completed" });
          const stored = (yield* Ref.get(worker.secretsRef)).get(slot);
          expect(new TextDecoder().decode(stored)).toBe(SECRET);
          const account = (yield* Ref.get(worker.settingsRef)).providerInstances[instanceId];
          expect(account?.config).toMatchObject(config);
          expect(JSON.stringify(yield* Ref.get(home.requests))).not.toContain(SECRET);
          expect(yield* Ref.get(worker.settingsRefreshCount)).toBe(1);
          expect(yield* Queue.take(probe.reloadCalls)).toBe(instanceId);
          expect(yield* receiver.syncNow).toMatchObject({ providersSynced: 0 });
        } finally {
          cleanup(root);
        }
      }).pipe(Effect.scoped),
    );

    it.effect(
      "carries only a Qoder personal access token setting, on save and on Sync now, and never a qodercli login",
      () =>
        Effect.gen(function* () {
          const root = tempDir();
          try {
            const instanceId = ProviderInstanceId.make("qoder");
            const driver = ProviderDriverKind.make("qoder");
            const tokenVariable = "QODER_PERSONAL_ACCESS_TOKEN";
            const probe = yield* makeRegistryProbe;
            writeExecutable(NodePath.join(root, "bin", "qodercli"));
            // A native qodercli login on the home must stay there.
            writeCredential(
              NodePath.join(root, "source", ".qoder", "auth.json"),
              '{"session":"native-qoder-session"}',
            );
            const worker = yield* makeProviderSyncServiceHarness({
              environmentId: "worker",
              links: [],
              persistedSettings: true,
              homeDir: NodePath.join(root, "worker"),
              stateBaseDir: NodePath.join(root, "worker-state"),
              env: { PATH: NodePath.join(root, "bin") },
              providerRegistry: probe.layer,
              answer: () => Effect.die(new Error("unexpected reverse sync")),
            });
            const workerContext = yield* Layer.build(worker.layer);
            const receiver = Context.get(
              workerContext,
              ProviderCredentialSyncService.ProviderCredentialSync,
            );
            const target = Context.get(workerContext, ServerSettingsService.ServerSettingsService);
            yield* target.updateSettings({ homeEnvironmentIds: [senderEnvironmentId] });
            const payloads: Array<string> = [];
            const harness = yield* makeProviderSyncServiceHarness({
              environmentId: String(senderEnvironmentId),
              links: [],
              persistedSettings: true,
              homeDir: NodePath.join(root, "source"),
              stateBaseDir: NodePath.join(root, "source-state"),
              answer: deliverTo({
                ...receiver,
                peerReceive: (envelope, sender) =>
                  receiver.peerReceive(envelope, sender).pipe(
                    Effect.tap(({ results }) =>
                      Effect.sync(() => {
                        payloads.push(JSON.stringify(results));
                      }),
                    ),
                  ),
              }),
            });
            const context = yield* Layer.build(harness.layer);
            const settings = Context.get(context, ServerSettingsService.ServerSettingsService);
            const sender = Context.get(
              context,
              ProviderCredentialSyncService.ProviderCredentialSync,
            );
            yield* Deferred.await(harness.initialLinkListRead);
            yield* Ref.set(harness.linksRef, [
              peerLinkFixture("worker", { providerLoginSync: true }),
            ]);
            const saveToken = (value: string, syncToLinkedMachines = true) =>
              settings.updateProviderInstance({
                operation: "upsert",
                instanceId,
                instance: {
                  driver,
                  enabled: true,
                  syncToLinkedMachines,
                  environment: [{ name: tokenVariable, value, sensitive: true }],
                },
              });
            const workerToken = Effect.map(
              target.getSettings,
              (current) =>
                current.providerInstances[instanceId]?.environment?.find(
                  (variable) => variable.name === tokenVariable,
                )?.value,
            );

            // Saving the token pushes it without waiting for a periodic pass.
            yield* saveToken("qoder-fixture-pat-one");
            yield* TestClock.adjust("2 seconds");
            expect(yield* Queue.take(probe.reloadCalls)).toBe(instanceId);
            expect(yield* workerToken).toBe("qoder-fixture-pat-one");
            const account = (yield* target.getSettings).providerInstances[instanceId];
            expect(account?.driver).toBe(driver);
            expect(account?.environment).toEqual([
              expect.objectContaining({ name: tokenVariable, sensitive: true }),
            ]);

            // A replaced token replaces the worker's copy.
            yield* saveToken("qoder-fixture-pat-two");
            yield* TestClock.adjust("2 seconds");
            expect(yield* Queue.take(probe.reloadCalls)).toBe(instanceId);
            expect(yield* workerToken).toBe("qoder-fixture-pat-two");

            // Sync now reports Qoder among the delivered accounts.
            const manual = yield* sender.syncNowToLinkedMachine(EnvironmentId.make("worker"));
            expect(Option.getOrThrow(manual).providers).toEqual(
              expect.arrayContaining([
                expect.objectContaining({ driver, instanceId, outcome: "synced" }),
              ]),
            );

            // Turning sharing off for the account keeps the next token on the home.
            yield* saveToken("qoder-fixture-pat-three", false);
            yield* TestClock.adjust("2 seconds");
            yield* sender.syncNowToLinkedMachine(EnvironmentId.make("worker"));
            expect(yield* workerToken).toBe("qoder-fixture-pat-two");

            expect(NodeFS.existsSync(NodePath.join(root, "worker", ".qoder"))).toBe(false);
            expect(payloads.join("\n")).not.toContain("native-qoder-session");
            expect(JSON.stringify(yield* Ref.get(harness.requests))).not.toContain(
              "qoder-fixture-pat",
            );
          } finally {
            cleanup(root);
          }
        }).pipe(Effect.scoped),
    );

    it.effect(
      "a fresh inbound-only worker accepts an exact home install and sign-in, then detects the CLI",
      () =>
        Effect.gen(function* () {
          const root = tempDir();
          const devinDriver = ProviderDriverKind.make("devin");
          const devinInstanceId = ProviderInstanceId.make("devin");
          const devinVersion = "3000.17.16";
          const architecture = yield* HostProcess.Architecture;
          const platformKey = managedPeerCliPlatformKey("devin", "linux", architecture);
          if (platformKey === null) throw new Error(`unsupported test arch ${architecture}`);
          const devinKeys = [
            "x86_64-unknown-linux",
            "aarch64-unknown-linux",
            "x86_64-apple-darwin",
            "aarch64-apple-darwin",
          ] as const;
          try {
            const archiveSource = NodePath.join(root, "archive-src");
            writeExecutable(NodePath.join(archiveSource, "bin", "devin"));
            const archive = NodePath.join(root, "devin.tar.gz");
            NodeChildProcess.execFileSync("tar", ["-czf", archive, "-C", archiveSource, "."]);
            const archiveBytes = NodeFS.readFileSync(archive);
            const artifactPath = (key: string) =>
              `/cli/${devinVersion}/devin-${devinVersion}-${key}.tar.gz`;
            const artifactUrl = (key: string) => `https://static.devin.ai${artifactPath(key)}`;
            const manifest = JSON.stringify({
              version: devinVersion,
              platforms: Object.fromEntries(
                devinKeys.map((key) => [
                  key,
                  { url: artifactUrl(key), sha256: credentialDigest(archiveBytes) },
                ]),
              ),
            });
            const senderHome = NodePath.join(root, "sender-home");
            const receiverHome = NodePath.join(root, "receiver-home");
            const senderStateBaseDir = NodePath.join(root, "sender-state");
            const receiverStateBaseDir = NodePath.join(root, "receiver-state");
            const credential = "windsurf_api_key = 'synthetic-session-token'\n";
            writeCredential(
              NodePath.join(senderHome, ".local", "share", "devin", "credentials.toml"),
              credential,
              FIXED_NOW,
            );

            const probe = yield* makeRegistryProbe;
            const receiverHarness = yield* makeReceiveHarness({
              root,
              homeDir: receiverHome,
              stateBaseDir: receiverStateBaseDir,
              environmentId: "worker",
              settings: {
                ...DEFAULT_SERVER_SETTINGS,
                homeEnvironmentIds: [senderEnvironmentId],
                providerInstances: {},
              },
              providerRegistry: probe.layer,
              answer: (request) => {
                if (
                  request.origin === "https://static.devin.ai" &&
                  request.path === "/cli/current/manifest.json"
                ) {
                  return Effect.succeed(new Response(manifest));
                }
                if (
                  request.origin === "https://static.devin.ai" &&
                  devinKeys.some((key) => artifactPath(key) === request.path)
                ) {
                  return Effect.succeed(new Response(archiveBytes));
                }
                return Effect.die(new Error(`unexpected HTTP ${request.origin}${request.path}`));
              },
            });
            const receiverService = yield* buildProviderSyncService(receiverHarness);
            const senderHarness = yield* makeProviderSyncServiceHarness({
              links: [],
              homeDir: senderHome,
              env: { PATH: NodePath.join(root, "sender-bin") },
              initialSettings: {
                ...DEFAULT_SERVER_SETTINGS,
                homeEnvironmentIds: [senderEnvironmentId],
                providerInstances: {
                  [devinInstanceId]: { driver: devinDriver, enabled: true },
                },
              },
              stateBaseDir: senderStateBaseDir,
              environmentId: String(senderEnvironmentId),
              answer: deliverTo(receiverService),
            });
            const senderService = yield* buildProviderSyncService(senderHarness);
            yield* Deferred.await(senderHarness.initialLinkListRead);
            yield* Ref.set(senderHarness.linksRef, [
              peerLinkFixture("worker", { providerLoginSync: true }),
            ]);

            expect(yield* senderService.syncNow).toMatchObject({ providersSynced: 1 });
            const credentialPath = NodePath.join(
              receiverHome,
              ".local",
              "share",
              "devin",
              "credentials.toml",
            );
            expect(NodeFS.readFileSync(credentialPath, "utf8")).toBe(credential);
            expect(
              (yield* Ref.get(receiverHarness.settingsRef)).providerInstances[devinInstanceId]
                ?.driver,
            ).toBe(devinDriver);
            expect(yield* receiverService.syncNow).toMatchObject({ providersSynced: 0 });

            expect(yield* Queue.take(probe.reloadCalls)).toBe(devinInstanceId);
            yield* Queue.take(probe.rebuildCalls);
            const expectedBinary = NodePath.join(
              receiverStateBaseDir,
              "tools",
              "devin",
              devinVersion,
              platformKey,
              "bin",
              "devin",
            );
            expect(NodeFS.existsSync(expectedBinary)).toBe(true);
            expect(NodeFS.statSync(expectedBinary).mode & 0o111).not.toBe(0);
            const detection = detectProviderBinary(
              providerSyncEntryFor("devin"),
              {
                homeDir: receiverHome,
                baseDir: receiverStateBaseDir,
                platform: "linux",
                username: "sync-user",
                env: { PATH: NodePath.join(root, "receiver-bin") },
                pathEnv: NodePath.join(root, "receiver-bin"),
              },
              rootedFs(root),
            );
            expect(detection.found).not.toBeNull();

            const workerLocalCredential = "windsurf_api_key = 'worker-local-edit'\n";
            writeCredential(credentialPath, workerLocalCredential, FIXED_NOW - 1_000);
            expect(yield* senderService.syncNow).toMatchObject({ providersSynced: 0 });
            expect(NodeFS.readFileSync(credentialPath, "utf8")).toBe(workerLocalCredential);
            const senderRequests = (yield* Ref.get(senderHarness.requests)).filter(
              (request) => request.path !== PROVIDER_SYNC_PEER_GATHER_PATH,
            );
            expect(senderRequests.map((request) => request.path)).toEqual([
              PROVIDER_SYNC_PEER_PREPARE_PATH,
              PROVIDER_SYNC_PEER_APPLY_PATH,
              PROVIDER_SYNC_PEER_PREPARE_PATH,
              PROVIDER_SYNC_PEER_APPLY_PATH,
            ]);
            expect(yield* senderService.syncNow).toMatchObject({ providersSynced: 0 });
            expect(
              (yield* Ref.get(senderHarness.requests)).filter(
                (request) => request.path !== PROVIDER_SYNC_PEER_GATHER_PATH,
              ).length,
            ).toBe(4);
            const peerSyncRequests = (yield* Ref.get(receiverHarness.requests)).filter((request) =>
              request.path.startsWith("/api/links/provider-sync"),
            );
            expect(peerSyncRequests).toEqual([]);
          } finally {
            cleanup(root);
          }
        }).pipe(Effect.scoped),
    );

    it.effect("says a provider is still installing while its CLI download runs", () =>
      Effect.gen(function* () {
        const root = tempDir();
        try {
          const downloadRequested = yield* Deferred.make<void>();
          const harness = yield* makeReceiveHarness({
            root,
            settings: codexSettings({
              [museInstanceId]: {
                driver: museDriver,
                enabled: true,
                syncToLinkedMachines: true,
              },
            }),
            answer: () =>
              Deferred.succeed(downloadRequested, undefined).pipe(Effect.andThen(Effect.never)),
          });
          const service = yield* buildProviderSyncService(harness);
          const response = yield* receivePayload(service, {
            action: "sync",
            sourceEnvironmentId: senderEnvironmentId,
            sourceLabel: "Sender",
            providers: [
              {
                driver: museDriver,
                instance: wireInstance(museDriver, museInstanceId),
                files: [],
                keychain: [],
              },
            ],
          });
          expect(response.results[0]).toMatchObject({
            driver: "muse",
            status: "sign-in-here",
            installAttempted: true,
            installed: false,
            reason: "installing",
          });
          yield* Deferred.await(downloadRequested);
        } finally {
          cleanup(root);
        }
      }).pipe(Effect.scoped),
    );

    it.effect(
      "installs a missing CLI through the instance's own route, never its own command",
      () =>
        Effect.gen(function* () {
          const root = tempDir();
          try {
            const starts = yield* Ref.make(0);
            const phase = yield* Ref.make<"verifying" | "succeeded">("verifying");
            const state = () =>
              Ref.get(phase).pipe(
                Effect.map((current) => ({
                  driver: codexDriver,
                  operationId: null,
                  phase: current,
                  downloadedBytes: 0,
                  totalBytes: null,
                  version: null,
                  installedVersion: null,
                  canRemove: false,
                  message: null,
                })),
              );
            const installation = ProviderInstallation.ProviderInstallation.of({
              canInstall: () => Effect.succeed(true),
              canRemove: () => Effect.succeed(false),
              start: () => Ref.update(starts, (count) => count + 1).pipe(Effect.andThen(state())),
              cancel: () => Effect.die(new Error("unexpected install cancel")),
              subscribe: () => Stream.empty,
              remove: () => Effect.die(new Error("unexpected install remove")),
            });
            const harness = yield* makeReceiveHarness({
              root,
              settings: codexSettings({
                [codexInstanceId]: {
                  driver: codexDriver,
                  enabled: true,
                  syncToLinkedMachines: true,
                },
              }),
              providerInstallation: Layer.succeed(
                ProviderInstallation.ProviderInstallation,
                installation,
              ),
            });
            const service = yield* buildProviderSyncService(harness);

            // The CLI is missing, so the answer is "installing" at once, not a waited-on install.
            expect((yield* receivePayload(service, codexSyncPayload())).results[0]).toMatchObject({
              status: "synced",
              installAttempted: true,
              installed: false,
              reason: "installing",
            });
            expect(yield* Ref.get(starts)).toBe(1);

            // The same offer once the route says the CLI is there: the sign-in is reported landed.
            yield* Ref.set(phase, "succeeded");
            expect((yield* receivePayload(service, codexSyncPayload())).results[0]).toMatchObject({
              status: "synced",
              installed: true,
              installAttempted: false,
            });
            expect(yield* Ref.get(starts)).toBe(2);
          } finally {
            cleanup(root);
          }
        }).pipe(Effect.scoped),
    );

    it.effect("rebuilds missing providers after a verified managed CLI install", () =>
      Effect.gen(function* () {
        const root = tempDir();
        try {
          const probe = yield* makeRegistryProbe;
          const harness = yield* makeReceiveHarness({
            root,
            settings: codexSettings({
              [museInstanceId]: {
                driver: museDriver,
                enabled: true,
                syncToLinkedMachines: true,
              },
            }),
            providerRegistry: probe.layer,
            answer: (request) => {
              if (
                request.origin === "https://api.meta.ai" &&
                request.path === "/muse-code/channels/muse-stable"
              ) {
                return Effect.succeed(
                  Response.json({
                    version: MUSE_TEST_VERSION,
                    channel: "muse-stable",
                    state: "public",
                    manifest_url: `https://lookaside.facebook.com/lookaside/muse/download/?channel=muse&version=${MUSE_TEST_VERSION}&file=manifest.json`,
                  }),
                );
              }
              if (
                request.origin === "https://lookaside.facebook.com" &&
                request.path === "/lookaside/muse/download/"
              ) {
                return Effect.succeed(
                  request.file === "manifest.json"
                    ? Response.json(museManifest())
                    : new Response(MUSE_TEST_BINARY),
                );
              }
              return Effect.die(new Error(`unexpected HTTP ${request.origin}${request.path}`));
            },
          });
          const service = yield* buildProviderSyncService(harness);
          const response = yield* receivePayload(service, {
            action: "sync",
            sourceEnvironmentId: senderEnvironmentId,
            sourceLabel: "Sender",
            providers: [
              {
                driver: museDriver,
                instance: wireInstance(museDriver, museInstanceId),
                files: [],
                keychain: [],
              },
            ],
          });
          expect(response.results[0]).toMatchObject({
            driver: "muse",
            status: "sign-in-here",
            installAttempted: true,
            installed: false,
          });
          // A verified install notifies the registry once, off the request path.
          yield* Queue.take(probe.rebuildCalls);
          // Sign-in-here syncs write no credentials, so no instance reload runs.
          expect(Option.isNone(yield* Queue.poll(probe.reloadCalls))).toBe(true);
        } finally {
          cleanup(root);
        }
      }).pipe(Effect.scoped),
    );

    it.effect("takes no sign-in over a link that opted out, even with home-wide sharing on", () =>
      Effect.gen(function* () {
        const root = tempDir();
        try {
          const receiver = EnvironmentId.make("receiver");
          const harness = yield* makeProviderSyncServiceHarness({
            links: [peerLinkFixture("sender", { providerLoginSync: false })],
            homeDir: NodePath.join(root, "home"),
            secretStoreValues: {},
            initialSettings: codexSettingsWithSignInSource(
              { mode: "linked" },
              {
                [codexInstanceId]: {
                  driver: codexDriver,
                  enabled: true,
                  syncToLinkedMachines: true,
                },
              },
              {
                providerSignInsToWorkers: true,
                homeEnvironmentIds: [receiver, senderEnvironmentId],
              },
            ),
            answer: () => Effect.die(new Error("direct peer receive must not use peer HTTP")),
          });
          const service = yield* buildProviderSyncService(harness);
          yield* Deferred.await(harness.initialLinkListRead);

          const refused = yield* receivePayload(service, codexSyncPayload());
          expect(refused.results[0]).toMatchObject({
            status: "opted-out",
            reason: "sign-ins-off",
          });
          expect(NodeFS.existsSync(NodePath.join(root, "home", ".codex", "auth.json"))).toBe(false);

          // The same link with no explicit opt-out accepts it, so the switch is the cause.
          yield* Ref.set(harness.linksRef, [peerLinkFixture("sender")]);
          const accepted = yield* receivePayload(service, codexSyncPayload());
          expect(accepted.results[0]?.status).toBe("synced");
        } finally {
          cleanup(root);
        }
      }).pipe(Effect.scoped),
    );
  });
});

describe("sync to many machines at once", () => {
  const cursorDriver = ProviderDriverKind.make("cursor");
  const syncedResult = {
    driver: "cursor",
    status: "synced",
    installAttempted: false,
    installed: true,
    appliedFiles: [],
    skippedNewerLocalFiles: [],
    removedFiles: [],
  };
  const instanceIds = Array.from({ length: 8 }, (_, index) =>
    ProviderInstanceId.make(`cursor_${index}`),
  );

  it.effect("answers four machines of eight providers in four prepares and four applies", () =>
    Effect.gen(function* () {
      const names = ["one", "two", "three", "four"];
      const receivers = new Map(
        names.map((name, index) => [name, makeProviderSyncReceiver(index)] as const),
      );
      const machines = names.map((name) => peerLinkFixture(name, { providerLoginSync: true }));
      const harness = yield* makeProviderSyncServiceHarness({
        links: [],
        answer: (request) =>
          Effect.sync(() => {
            const name = new URL(request.origin).hostname.replace(".test", "");
            const receiver = receivers.get(name)!;
            if (request.path === PROVIDER_SYNC_PEER_PREPARE_PATH) {
              return Response.json(exactInstancePrepareResponse(receiver));
            }
            if (request.path !== PROVIDER_SYNC_PEER_APPLY_PATH) {
              throw new Error(`unexpected provider-sync path ${request.path}`);
            }
            const { providers } = decryptProviderSyncPayload(
              decodeProviderSyncEnvelope(request.body),
              receiver.privateKey,
            );
            return Response.json({
              results: providers.map((provider) => ({
                ...syncedResult,
                instanceId: provider.instance?.instanceId,
              })),
            });
          }),
      });
      const service = yield* buildProviderSyncService(harness);
      yield* Deferred.await(harness.initialLinkListRead);
      yield* Ref.set(harness.settingsRef, {
        ...DEFAULT_SERVER_SETTINGS,
        homeEnvironmentIds: [EnvironmentId.make("receiver")],
        providerInstances: Object.fromEntries(
          instanceIds.map((instanceId) => [instanceId, { driver: cursorDriver, enabled: true }]),
        ),
      });
      yield* Ref.set(harness.linksRef, machines);

      const first = yield* service.syncNow;
      expect(first.providersSynced).toBe(names.length * instanceIds.length);
      // One batch per machine: the peer count bounds the round trips, not the provider count.
      const paths = (yield* Ref.get(harness.requests)).map((request) => request.path);
      expect(paths.filter((path) => path === PROVIDER_SYNC_PEER_PREPARE_PATH)).toHaveLength(
        names.length,
      );
      expect(paths.filter((path) => path === PROVIDER_SYNC_PEER_APPLY_PATH)).toHaveLength(
        names.length,
      );

      // Nothing changed: the next pass sends no credential or install, only the gather inventory.
      expect(yield* service.syncNow).toMatchObject({ providersSynced: 0 });
      expect(
        (yield* Ref.get(harness.requests)).filter(
          (request) => request.path !== PROVIDER_SYNC_PEER_GATHER_PATH,
        ),
      ).toHaveLength(names.length * 2);
      expect(first.machines).toHaveLength(names.length * instanceIds.length);
    }).pipe(Effect.scoped),
  );
});

describe("main home gather", () => {
  const codexId = ProviderInstanceId.make("codex");
  const codexDriver = ProviderDriverKind.make("codex");
  const receiverId = EnvironmentId.make("receiver");
  const workerId = EnvironmentId.make("worker");
  const backupId = EnvironmentId.make("backup");
  const accountA = "a".repeat(64);
  const accountB = "b".repeat(64);
  const syncedCodexResult = {
    driver: "codex",
    status: "synced",
    installAttempted: false,
    installed: true,
    appliedFiles: [],
    skippedNewerLocalFiles: [],
    removedFiles: [],
  };

  const codexInstances = { [codexId]: { driver: codexDriver, enabled: true } };

  const settingsFor = (input: {
    readonly source?: ProviderSignInSource;
    readonly homes?: ReadonlyArray<EnvironmentId>;
    readonly overrides?: Partial<ServerSettings>;
  }): ServerSettings => ({
    ...DEFAULT_SERVER_SETTINGS,
    providerInstances: codexInstances,
    providerSignInsToWorkers: true,
    providerSignInSource: input.source ?? { mode: "home", environmentId: receiverId },
    homeEnvironmentIds: input.homes ?? [receiverId],
    ...input.overrides,
  });

  const signedInRegistry = (material: string) =>
    Effect.gen(function* () {
      const emptyContext = yield* Layer.build(ProviderRegistry.layerEmpty);
      const base = Context.get(emptyContext, ProviderRegistry.ProviderRegistry);
      const registry = ProviderRegistry.ProviderRegistry.of({
        ...base,
        getProviders: Effect.succeed([
          {
            instanceId: codexId,
            driver: codexDriver,
            status: "ready",
            enabled: true,
            installed: true,
            auth: { status: "authenticated", email: material },
            checkedAt: "1970-01-01T00:00:00.000Z",
            version: "1.0.0",
            models: [],
            slashCommands: [],
            skills: [],
          } satisfies ServerProvider,
        ]),
        reloadSecretsAndRefresh: () => Effect.succeed([]),
        rebuildMissingAndRefresh: Effect.succeed([]),
      });
      return Layer.succeed(ProviderRegistry.ProviderRegistry, registry);
    });

  const gatherInventory = (
    entries: ReadonlyArray<{ readonly accountKey?: string; readonly signedInAtMs?: number }>,
  ) =>
    Response.json({
      instances: entries.map((entry) => ({
        instanceId: codexId,
        driver: codexDriver,
        signedInAtMs: entry.signedInAtMs ?? FIXED_NOW,
        ...(entry.accountKey === undefined ? {} : { accountKey: entry.accountKey }),
      })),
    });

  // A worker's own push, replayed into this machine exactly as the encrypted route would.
  const replayPushFrom = (
    service: Effect.Success<ReturnType<typeof buildProviderSyncService>>,
    environmentId: string,
    token: string,
    accountKey: string = accountA,
  ) =>
    Effect.gen(function* () {
      const payload: ProviderSyncPayload = {
        action: "sync",
        sourceEnvironmentId: EnvironmentId.make(environmentId),
        sourceLabel: environmentId,
        providers: [
          {
            driver: codexDriver,
            instance: { instanceId: codexId, driver: codexDriver, enabled: true },
            files: [
              {
                relativePath: "auth.json",
                bytesBase64: Buffer.from(codexAuth(token), "utf8").toString("base64"),
                updatedAtMs: FIXED_NOW,
              },
            ],
            keychain: [],
            accountKey,
          },
        ],
      };
      const prepared = yield* service.peerPrepare(environmentId);
      const envelope = encryptProviderSyncPayload(
        { exactInstanceIdentity: true, ...payload },
        prepared.publicKey,
        prepared.handoffId,
      );
      return yield* service.peerReceive(envelope, {
        environmentId,
        sessionId: `${environmentId}-session`,
      });
    });

  const answerFor = (input: {
    readonly serviceRef: Ref.Ref<
      Option.Option<Effect.Success<ReturnType<typeof buildProviderSyncService>>>
    >;
    readonly inventories: Readonly<Record<string, Response>>;
    readonly pulls?: Readonly<Record<string, string>>;
  }) => {
    const receiver = makeProviderSyncReceiver(0);
    const nameOf = (request: ProviderSyncSeenRequest) =>
      request.origin.replace("http://", "").replace(".test", "");
    const gather = (request: ProviderSyncSeenRequest) =>
      input.inventories[nameOf(request)] ?? Response.json({ instances: [] });
    const answer = (request: ProviderSyncSeenRequest) =>
      Effect.gen(function* () {
        if (request.path === PROVIDER_SYNC_PEER_REQUEST_INSTANCE_PATH) {
          const who = nameOf(request);
          const token = input.pulls?.[who];
          if (token === undefined) return Response.json({ accepted: false, completed: false });
          const service = Option.getOrThrow(yield* Ref.get(input.serviceRef));
          const applied = yield* replayPushFrom(service, who, token).pipe(Effect.orDie);
          return Response.json({
            accepted: true,
            completed: applied.results.every((result) => result.status === "synced"),
          });
        }
        if (request.path === PROVIDER_SYNC_PEER_PREPARE_PATH) {
          return Response.json(exactInstancePrepareResponse(receiver));
        }
        if (request.path === PROVIDER_SYNC_PEER_APPLY_PATH) {
          return Response.json({ results: [{ ...syncedCodexResult, driver: "codex" }] });
        }
        return yield* Effect.die(new Error(`unexpected provider-sync path ${request.path}`));
      });
    return { answer, gather };
  };

  const serviceRefOf = () =>
    Ref.make<Option.Option<Effect.Success<ReturnType<typeof buildProviderSyncService>>>>(
      Option.none(),
    );

  it.effect("fills a gap on the main home from a worker", () => {
    const root = tempDir();
    return Effect.gen(function* () {
      try {
        writeExecutable(NodePath.join(root, "bin", "codex"));
        const serviceRef = yield* serviceRefOf();
        const harness = yield* makeProviderSyncServiceHarness({
          links: [],
          homeDir: NodePath.join(root, "home"),
          env: { PATH: NodePath.join(root, "bin") },
          secretStoreValues: {},
          initialSettings: settingsFor({}),
          ...answerFor({
            serviceRef,
            inventories: { worker: gatherInventory([{ accountKey: accountA }]) },
            pulls: { worker: "worker-token" },
          }),
        });
        const service = yield* buildProviderSyncService(harness);
        yield* Ref.set(serviceRef, Option.some(service));
        yield* Deferred.await(harness.initialLinkListRead);
        yield* Ref.set(harness.linksRef, [peerLinkFixture("worker", { providerLoginSync: true })]);

        const result = yield* service.syncNow;

        expect(result.gathered).toEqual([
          {
            environmentId: workerId,
            label: "worker",
            instanceId: codexId,
            driver: codexDriver,
            outcome: "gathered",
            reason: "gathered-from",
          },
        ]);
        expect(
          NodeFS.readFileSync(NodePath.join(root, "home", ".codex", "auth.json"), "utf8"),
        ).toBe(codexAuth("worker-token"));
        const paths = (yield* Ref.get(harness.requests)).map((request) => request.path);
        expect(paths).toContain(PROVIDER_SYNC_PEER_GATHER_PATH);
        expect(paths).toContain(PROVIDER_SYNC_PEER_REQUEST_INSTANCE_PATH);
      } finally {
        cleanup(root);
      }
    }).pipe(Effect.scoped);
  });

  it.effect("keeps the main home's own account instead of gathering", () => {
    const root = tempDir();
    return Effect.gen(function* () {
      try {
        writeExecutable(NodePath.join(root, "bin", "codex"));
        writeCredential(
          NodePath.join(root, "home", ".codex", "auth.json"),
          codexAuth("local-token"),
          FIXED_NOW,
        );
        const registry = yield* signedInRegistry("me@example.com");
        const serviceRef = yield* serviceRefOf();
        const harness = yield* makeProviderSyncServiceHarness({
          links: [],
          homeDir: NodePath.join(root, "home"),
          env: { PATH: NodePath.join(root, "bin") },
          secretStoreValues: {},
          providerRegistry: registry,
          initialSettings: settingsFor({}),
          ...answerFor({
            serviceRef,
            inventories: { worker: gatherInventory([{ accountKey: accountB }]) },
          }),
        });
        const service = yield* buildProviderSyncService(harness);
        yield* Ref.set(serviceRef, Option.some(service));
        yield* Deferred.await(harness.initialLinkListRead);
        yield* Ref.set(harness.linksRef, [peerLinkFixture("worker", { providerLoginSync: true })]);

        const result = yield* service.syncNow;

        expect(result.gathered).toEqual([
          {
            environmentId: workerId,
            label: "worker",
            instanceId: codexId,
            driver: codexDriver,
            outcome: "kept-local",
          },
        ]);
        const paths = (yield* Ref.get(harness.requests)).map((request) => request.path);
        expect(paths).not.toContain(PROVIDER_SYNC_PEER_REQUEST_INSTANCE_PATH);
        expect(
          NodeFS.readFileSync(NodePath.join(root, "home", ".codex", "auth.json"), "utf8"),
        ).toBe(codexAuth("local-token"));
      } finally {
        cleanup(root);
      }
    }).pipe(Effect.scoped);
  });

  it.effect("prefers a backup home over a newer worker and names the other account", () => {
    const root = tempDir();
    return Effect.gen(function* () {
      try {
        writeExecutable(NodePath.join(root, "bin", "codex"));
        const serviceRef = yield* serviceRefOf();
        const harness = yield* makeProviderSyncServiceHarness({
          links: [],
          homeDir: NodePath.join(root, "home"),
          env: { PATH: NodePath.join(root, "bin") },
          secretStoreValues: {},
          initialSettings: settingsFor({
            source: { mode: "home", environmentId: receiverId, backups: [backupId] },
            homes: [receiverId, backupId, workerId],
          }),
          ...answerFor({
            serviceRef,
            inventories: {
              backup: gatherInventory([{ accountKey: accountA, signedInAtMs: FIXED_NOW }]),
              worker: gatherInventory([{ accountKey: accountB, signedInAtMs: FIXED_NOW + 60_000 }]),
            },
            pulls: { backup: "backup-token" },
          }),
        });
        const service = yield* buildProviderSyncService(harness);
        yield* Ref.set(serviceRef, Option.some(service));
        yield* Deferred.await(harness.initialLinkListRead);
        yield* Ref.set(harness.linksRef, [
          peerLinkFixture("backup", { providerLoginSync: true }),
          peerLinkFixture("worker", { providerLoginSync: true }),
        ]);

        const result = yield* service.syncNow;

        expect(result.gathered).toEqual([
          {
            environmentId: backupId,
            label: "backup",
            instanceId: codexId,
            driver: codexDriver,
            outcome: "gathered",
            reason: "gathered-from",
          },
          {
            environmentId: workerId,
            label: "worker",
            instanceId: codexId,
            driver: codexDriver,
            outcome: "conflict",
            reason: "other-account",
          },
        ]);
        expect(
          NodeFS.readFileSync(NodePath.join(root, "home", ".codex", "auth.json"), "utf8"),
        ).toBe(codexAuth("backup-token"));
        const pulls = (yield* Ref.get(harness.requests)).filter(
          (request) => request.path === PROVIDER_SYNC_PEER_REQUEST_INSTANCE_PATH,
        );
        expect(pulls.map((request) => request.origin)).toEqual(["http://backup.test"]);
        const row = result.machines.find(
          (machine) => String(machine.environmentId) === "worker" && machine.instanceId === codexId,
        );
        expect(row?.outcome).toBe("skipped");
        expect(row?.reason).toBe("other-account");
      } finally {
        cleanup(root);
      }
    }).pipe(Effect.scoped);
  });

  it.effect("never gathers from a machine whose sign-ins were turned off", () => {
    const root = tempDir();
    return Effect.gen(function* () {
      try {
        writeExecutable(NodePath.join(root, "bin", "codex"));
        const serviceRef = yield* serviceRefOf();
        const harness = yield* makeProviderSyncServiceHarness({
          links: [],
          homeDir: NodePath.join(root, "home"),
          env: { PATH: NodePath.join(root, "bin") },
          secretStoreValues: {},
          initialSettings: settingsFor({}),
          ...answerFor({
            serviceRef,
            inventories: { worker: gatherInventory([{ accountKey: accountA }]) },
            pulls: { worker: "worker-token" },
          }),
        });
        const service = yield* buildProviderSyncService(harness);
        yield* Ref.set(serviceRef, Option.some(service));
        yield* Deferred.await(harness.initialLinkListRead);
        yield* Ref.set(harness.linksRef, [
          peerLinkFixture("worker", { providerLoginSync: true }),
          peerLinkFixture("en", { providerLoginSync: false }),
        ]);

        const result = yield* service.syncNow;

        expect(result.gathered).toContainEqual({
          environmentId: EnvironmentId.make("en"),
          label: "en",
          outcome: "skipped",
          reason: "sign-ins-off",
        });
        const asked = (yield* Ref.get(harness.requests))
          .filter((request) => request.path === PROVIDER_SYNC_PEER_GATHER_PATH)
          .map((request) => request.origin);
        expect(asked).toEqual(["http://worker.test"]);
      } finally {
        cleanup(root);
      }
    }).pipe(Effect.scoped);
  });

  it.effect("marks an offline machine and still gathers from the one that answers", () => {
    const root = tempDir();
    return Effect.gen(function* () {
      try {
        writeExecutable(NodePath.join(root, "bin", "codex"));
        const serviceRef = yield* serviceRefOf();
        const harness = yield* makeProviderSyncServiceHarness({
          links: [],
          homeDir: NodePath.join(root, "home"),
          env: { PATH: NodePath.join(root, "bin") },
          secretStoreValues: {},
          initialSettings: settingsFor({}),
          ...answerFor({
            serviceRef,
            inventories: { worker: gatherInventory([{ accountKey: accountA }]) },
            pulls: { worker: "worker-token" },
          }),
        });
        const service = yield* buildProviderSyncService(harness);
        yield* Ref.set(serviceRef, Option.some(service));
        yield* Deferred.await(harness.initialLinkListRead);
        yield* Ref.set(harness.linksRef, [
          peerLinkFixture("offline", { providerLoginSync: true }),
          peerLinkFixture("worker", { providerLoginSync: true }),
        ]);
        yield* Ref.set(harness.resolveFailuresRef, new Map([["offline", "unreachable"]]));

        const result = yield* service.syncNow;

        expect(result.gathered).toContainEqual({
          environmentId: EnvironmentId.make("offline"),
          label: "offline",
          outcome: "unreachable",
          reason: "unreachable",
        });
        expect(
          result.gathered?.some(
            (entry) => String(entry.environmentId) === "worker" && entry.outcome === "gathered",
          ),
        ).toBe(true);
        const origins = (yield* Ref.get(harness.requests)).map((request) => request.origin);
        expect(origins).not.toContain("http://offline.test");
      } finally {
        cleanup(root);
      }
    }).pipe(Effect.scoped);
  });

  const workerGatherHarness = (root: string) =>
    Effect.gen(function* () {
      writeExecutable(NodePath.join(root, "bin", "codex"));
      writeCredential(
        NodePath.join(root, "home", ".codex", "auth.json"),
        codexAuth("worker-token"),
        FIXED_NOW,
      );
      const registry = yield* signedInRegistry("worker@example.com");
      const receiver = makeProviderSyncReceiver(0);
      const harness = yield* makeProviderSyncServiceHarness({
        links: [],
        homeDir: NodePath.join(root, "home"),
        env: { PATH: NodePath.join(root, "bin") },
        secretStoreValues: {},
        environmentId: "worker",
        providerRegistry: registry,
        initialSettings: settingsFor({
          source: { mode: "home", environmentId: EnvironmentId.make("studio") },
          homes: [EnvironmentId.make("studio")],
        }),
        answer: (request) => {
          if (request.path === PROVIDER_SYNC_PEER_PREPARE_PATH) {
            return Effect.succeed(Response.json(exactInstancePrepareResponse(receiver)));
          }
          if (request.path === PROVIDER_SYNC_PEER_APPLY_PATH) {
            return Effect.succeed(Response.json({ results: [{ ...syncedCodexResult }] }));
          }
          return Effect.die(new Error(`unexpected provider-sync path ${request.path}`));
        },
      });
      const service = yield* buildProviderSyncService(harness);
      // A worker stays silent at startup, so there is no link-list read to await first.
      yield* Ref.set(harness.linksRef, [
        peerLinkFixture("studio", { providerLoginSync: true }),
        peerLinkFixture("stranger", { providerLoginSync: true }),
      ]);
      return { harness, service };
    });

  it.effect("a worker refuses its main home's pull until it has offered that sign-in", () => {
    const root = tempDir();
    return Effect.gen(function* () {
      try {
        const { harness, service } = yield* workerGatherHarness(root);

        const before = (yield* Ref.get(harness.requests)).length;
        expect(
          yield* service.handlePeerSyncRequest("studio", {
            instanceId: codexId,
            driver: codexDriver,
          }),
        ).toEqual({ accepted: false, completed: false });
        expect(yield* Ref.get(harness.requests)).toHaveLength(before);

        // Only the machine this one lists first may ask for its sign-ins.
        expect(yield* service.handlePeerGatherRequest("stranger")).toEqual({ instances: [] });
        expect(
          yield* service.handlePeerSyncRequest("stranger", {
            instanceId: codexId,
            driver: codexDriver,
          }),
        ).toEqual({ accepted: false, completed: false });
        expect(yield* Ref.get(harness.requests)).toHaveLength(before);
      } finally {
        cleanup(root);
      }
    }).pipe(Effect.scoped);
  });

  it.effect("a worker refuses a gather ask that has expired", () => {
    const root = tempDir();
    return Effect.gen(function* () {
      try {
        const { harness, service } = yield* workerGatherHarness(root);
        expect((yield* service.handlePeerGatherRequest("studio")).instances).toHaveLength(1);
        yield* TestClock.adjust("3 minutes");

        expect(
          yield* service.handlePeerSyncRequest("studio", {
            instanceId: codexId,
            driver: codexDriver,
          }),
        ).toEqual({ accepted: false, completed: false });
        expect(yield* Ref.get(harness.requests)).toHaveLength(0);
      } finally {
        cleanup(root);
      }
    }).pipe(Effect.scoped);
  });

  it.effect("a worker answers one gather ask once, then closes the door", () => {
    const root = tempDir();
    return Effect.gen(function* () {
      try {
        const { harness, service } = yield* workerGatherHarness(root);
        expect((yield* service.handlePeerGatherRequest("studio")).instances).toHaveLength(1);

        expect(
          yield* service.handlePeerSyncRequest("studio", {
            instanceId: codexId,
            driver: codexDriver,
          }),
        ).toEqual({ accepted: true, completed: true });
        const answered = (yield* Ref.get(harness.requests)).length;
        expect(answered).toBeGreaterThan(0);

        // The ask was spent by that transfer; a replay finds no standing door.
        expect(
          yield* service.handlePeerSyncRequest("studio", {
            instanceId: codexId,
            driver: codexDriver,
          }),
        ).toEqual({ accepted: false, completed: false });
        expect(yield* Ref.get(harness.requests)).toHaveLength(answered);
      } finally {
        cleanup(root);
      }
    }).pipe(Effect.scoped);
  });

  it.effect("binds a gather push to the account it offered and spends the ask once", () => {
    const root = tempDir();
    return Effect.gen(function* () {
      try {
        writeExecutable(NodePath.join(root, "bin", "codex"));
        const serviceRef = yield* serviceRefOf();
        const harness = yield* makeProviderSyncServiceHarness({
          links: [],
          homeDir: NodePath.join(root, "home"),
          env: { PATH: NodePath.join(root, "bin") },
          secretStoreValues: {},
          initialSettings: settingsFor({}),
          ...answerFor({
            serviceRef,
            inventories: { worker: gatherInventory([{ accountKey: accountA }]) },
          }),
        });
        const service = yield* buildProviderSyncService(harness);
        yield* Ref.set(serviceRef, Option.some(service));
        yield* Deferred.await(harness.initialLinkListRead);
        yield* Ref.set(harness.linksRef, [peerLinkFixture("worker", { providerLoginSync: true })]);

        // The pull never lands, so the ask is still standing, pinned to account A.
        const result = yield* service.syncNow;
        expect(result.gathered?.[0]?.outcome).toBe("skipped");
        const authPath = NodePath.join(root, "home", ".codex", "auth.json");

        const otherAccount = yield* replayPushFrom(service, "worker", "other-token", accountB);
        expect(otherAccount.results[0]?.status).not.toBe("synced");
        expect(NodeFS.existsSync(authPath)).toBe(false);

        const answering = yield* replayPushFrom(service, "worker", "worker-token", accountA);
        expect(answering.results[0]?.status).toBe("synced");
        expect(NodeFS.readFileSync(authPath, "utf8")).toBe(codexAuth("worker-token"));

        const replayed = yield* replayPushFrom(service, "worker", "replay-token", accountA);
        expect(replayed.results[0]?.status).not.toBe("synced");
        expect(NodeFS.readFileSync(authPath, "utf8")).toBe(codexAuth("worker-token"));
      } finally {
        cleanup(root);
      }
    }).pipe(Effect.scoped);
  });

  it.effect("keeps an unprobeable local sign-in instead of gathering over it", () => {
    const root = tempDir();
    return Effect.gen(function* () {
      try {
        writeExecutable(NodePath.join(root, "bin", "codex"));
        writeCredential(
          NodePath.join(root, "home", ".codex", "auth.json"),
          codexAuth("local-token"),
          FIXED_NOW,
        );
        const serviceRef = yield* serviceRefOf();
        const harness = yield* makeProviderSyncServiceHarness({
          links: [],
          homeDir: NodePath.join(root, "home"),
          env: { PATH: NodePath.join(root, "bin") },
          secretStoreValues: {},
          initialSettings: settingsFor({}),
          ...answerFor({
            serviceRef,
            inventories: { worker: gatherInventory([{ accountKey: accountB }]) },
            pulls: { worker: "worker-token" },
          }),
        });
        const service = yield* buildProviderSyncService(harness);
        yield* Ref.set(serviceRef, Option.some(service));
        yield* Deferred.await(harness.initialLinkListRead);
        yield* Ref.set(harness.linksRef, [peerLinkFixture("worker", { providerLoginSync: true })]);

        const result = yield* service.syncNow;

        // The account cannot be named here, but the sign-in is real and must not be replaced.
        expect(result.gathered).toEqual([
          {
            environmentId: workerId,
            label: "worker",
            instanceId: codexId,
            driver: codexDriver,
            outcome: "kept-local",
          },
        ]);
        const paths = (yield* Ref.get(harness.requests)).map((request) => request.path);
        expect(paths).not.toContain(PROVIDER_SYNC_PEER_REQUEST_INSTANCE_PATH);
        expect(
          NodeFS.readFileSync(NodePath.join(root, "home", ".codex", "auth.json"), "utf8"),
        ).toBe(codexAuth("local-token"));
      } finally {
        cleanup(root);
      }
    }).pipe(Effect.scoped);
  });
});

describe("provider sync review fixes", () => {
  const cursorId = ProviderInstanceId.make("cursor");
  const cursorDriver = ProviderDriverKind.make("cursor");
  const museId = ProviderInstanceId.make("muse");
  const museDriver = ProviderDriverKind.make("muse");
  const receiverId = EnvironmentId.make("receiver");
  const synced = {
    status: "synced",
    installAttempted: false,
    installed: true,
    appliedFiles: [],
    skippedNewerLocalFiles: [],
    removedFiles: [],
  };
  const museWaiting = {
    ...synced,
    driver: "muse",
    status: "sign-in-here",
    installAttempted: true,
    installed: false,
    reason: "installing",
  };

  const settings = (overrides: Partial<ServerSettings> = {}): ServerSettings => ({
    ...DEFAULT_SERVER_SETTINGS,
    homeEnvironmentIds: [receiverId],
    providerInstances: {
      [cursorId]: { driver: cursorDriver, enabled: true, syncToLinkedMachines: true },
      [museId]: { driver: museDriver, enabled: true, syncToLinkedMachines: true },
    },
    ...overrides,
  });

  const museOnly = (): ServerSettings =>
    settings({
      providerInstances: {
        [museId]: { driver: museDriver, enabled: true, syncToLinkedMachines: true },
      },
    });

  const cursorSecret = () => ({
    [`provider-auth-${credentialDigest(new TextEncoder().encode("6:cursorcursor"))}`]:
      "fixture-cursor-key",
  });

  it.effect("shows only rows for current providers and links, and names an unlabeled machine", () =>
    Effect.gen(function* () {
      const root = tempDir();
      try {
        const base = peerLinkFixture("worker", { providerLoginSync: true });
        const receiver = makeProviderSyncReceiver(0);
        const harness = yield* makeProviderSyncServiceHarness({
          links: [],
          stateBaseDir: NodePath.join(root, "state"),
          secretStoreValues: cursorSecret(),
          initialSettings: settings({
            providerInstances: {
              [cursorId]: { driver: cursorDriver, enabled: true, syncToLinkedMachines: true },
            },
          }),
          answer: (request) =>
            Effect.succeed(
              Response.json(
                request.path === PROVIDER_SYNC_PEER_PREPARE_PATH
                  ? exactInstancePrepareResponse(receiver)
                  : { results: [{ ...synced, driver: "cursor", instanceId: cursorId }] },
              ),
            ),
        });
        const service = yield* buildProviderSyncService(harness);
        yield* Deferred.await(harness.initialLinkListRead);
        // A link whose label is empty must not cost the persisted row its place.
        yield* Ref.set(harness.linksRef, [
          { stored: { ...base.stored, label: "" }, summary: { ...base.summary, label: "" } },
        ]);

        yield* service.syncNow;

        const status = yield* service.status;
        expect(status.machines).toHaveLength(1);
        expect(status.machines[0]?.label).toBe("worker");
        expect(
          NodeFS.readFileSync(
            NodePath.join(root, "state", "userdata", "provider-sync-machines.json"),
            "utf8",
          ),
        ).toContain('"label":"worker"');

        // The link is gone: its rows no longer describe anything Settings can act on.
        yield* Ref.set(harness.linksRef, []);
        expect(yield* service.syncNow).toMatchObject({ machines: [] });
        expect((yield* service.status).machines).toEqual([]);
      } finally {
        cleanup(root);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("keeps a good row for a provider this pass never offered when a machine is down", () =>
    Effect.gen(function* () {
      const receiver = makeProviderSyncReceiver(0);
      let pushes = 0;
      const harness = yield* makeProviderSyncServiceHarness({
        links: [],
        secretStoreValues: cursorSecret(),
        initialSettings: settings(),
        answer: (request) =>
          Effect.sync(() => {
            if (request.path === PROVIDER_SYNC_PEER_PREPARE_PATH) {
              return Response.json(exactInstancePrepareResponse(receiver));
            }
            pushes += 1;
            return Response.json({
              results:
                pushes === 1
                  ? [
                      { ...synced, driver: "cursor", instanceId: cursorId },
                      { ...museWaiting, instanceId: museId },
                    ]
                  : [{ ...museWaiting, instanceId: museId }],
            });
          }),
      });
      const service = yield* buildProviderSyncService(harness);
      yield* Deferred.await(harness.initialLinkListRead);
      yield* Ref.set(harness.linksRef, [peerLinkFixture("worker", { providerLoginSync: true })]);

      yield* service.syncNow;
      const rowOf = (driver: string) =>
        Effect.map(service.status, (status) =>
          status.machines.find((machine) => String(machine.driver) === driver),
        );
      expect((yield* rowOf("cursor"))?.outcome).toBe("synced");
      expect((yield* rowOf("muse"))?.outcome).toBe("installing");

      // Only the pending install is offered now, and the machine cannot be reached.
      yield* Ref.set(harness.resolveFailuresRef, new Map([["worker", "unreachable"]]));
      yield* service.syncNow;

      // The provider this pass did not send keeps the row that still describes it.
      expect((yield* rowOf("cursor"))?.outcome).toBe("synced");
      expect((yield* rowOf("muse"))?.outcome).toBe("failed");
      expect((yield* rowOf("muse"))?.reason).toBe("unreachable");
    }).pipe(Effect.scoped),
  );

  it.effect(
    "keeps a pending removal visible, finishes it after full access, and drops an unlinked one",
    () =>
      Effect.gen(function* () {
        const receiver = makeProviderSyncReceiver(0);
        let removalAnswers = 0;
        const harness = yield* makeProviderSyncServiceHarness({
          links: [],
          secretStoreValues: cursorSecret(),
          initialSettings: settings({
            providerInstances: {
              [cursorId]: { driver: cursorDriver, enabled: true, syncToLinkedMachines: true },
            },
          }),
          answer: (request) =>
            Effect.sync(() => {
              if (request.path === PROVIDER_SYNC_PEER_PREPARE_PATH) {
                return Response.json(exactInstancePrepareResponse(receiver));
              }
              removalAnswers += 1;
              return Response.json({
                results: [{ ...synced, driver: "cursor", instanceId: cursorId, status: "removed" }],
              });
            }),
        });
        const service = yield* buildProviderSyncService(harness);
        yield* Deferred.await(harness.initialLinkListRead);
        const base = peerLinkFixture("worker", { providerLoginSync: true });
        yield* Ref.set(harness.linksRef, [base]);
        yield* Ref.set(harness.resolveFailuresRef, new Map([["worker", "unreachable"]]));

        const removal = yield* service.removeFromLinkedMachines(cursorId);
        expect(removal.machines[0]?.outcome).toBe("pending");
        expect((yield* service.status).pendingRemovals).toHaveLength(1);

        // The link is no longer full access, so the ordinary pass never retried it.
        yield* Ref.set(harness.linksRef, [
          {
            stored: { ...base.stored, access: "read-only" },
            summary: { ...base.summary, access: "read-only" },
          },
        ]);
        yield* Ref.set(harness.resolveFailuresRef, new Map());
        yield* service.syncNow;
        expect((yield* service.status).pendingRemovals).toEqual([]);
        // The removal went out through the retire pass; the first attempt never reached a peer.
        expect(removalAnswers).toBe(1);
      }).pipe(Effect.scoped),
  );

  it.effect("drops a pending removal when its machine is no longer linked", () =>
    Effect.gen(function* () {
      const harness = yield* makeProviderSyncServiceHarness({
        links: [],
        secretStoreValues: cursorSecret(),
        initialSettings: settings({
          providerInstances: {
            [cursorId]: { driver: cursorDriver, enabled: true, syncToLinkedMachines: true },
          },
        }),
        answer: () => Effect.succeed(new Response("unavailable", { status: 503 })),
      });
      const service = yield* buildProviderSyncService(harness);
      yield* Deferred.await(harness.initialLinkListRead);
      yield* Ref.set(harness.linksRef, [peerLinkFixture("worker", { providerLoginSync: true })]);
      yield* Ref.set(harness.resolveFailuresRef, new Map([["worker", "unreachable"]]));

      yield* service.removeFromLinkedMachines(cursorId);
      expect((yield* service.status).pendingRemovals).toHaveLength(1);

      yield* Ref.set(harness.linksRef, []);
      yield* Ref.set(harness.resolveFailuresRef, new Map());
      yield* service.syncNow;
      expect((yield* service.status).pendingRemovals).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("checks back on one pending install once, even across repeated syncs", () =>
    Effect.gen(function* () {
      const receiver = makeProviderSyncReceiver(0);
      const harness = yield* makeProviderSyncServiceHarness({
        links: [],
        initialSettings: museOnly(),
        answer: (request) => {
          if (request.path === PROVIDER_SYNC_PEER_PREPARE_PATH) {
            return Effect.succeed(Response.json(exactInstancePrepareResponse(receiver)));
          }
          return Effect.succeed(
            Response.json({ results: [{ ...museWaiting, driver: "muse", instanceId: museId }] }),
          );
        },
      });
      const service = yield* buildProviderSyncService(harness);
      yield* Deferred.await(harness.initialLinkListRead);
      yield* Ref.set(harness.linksRef, [peerLinkFixture("worker", { providerLoginSync: true })]);

      yield* service.syncNow;
      // A second click before the first loop wakes must not start a second loop.
      yield* service.syncNow;
      const prepares = () =>
        Effect.map(
          Ref.get(harness.requests),
          (requests) =>
            requests.filter((request) => request.path === PROVIDER_SYNC_PEER_PREPARE_PATH).length,
        );
      expect(yield* prepares()).toBe(2);

      yield* Effect.yieldNow;
      yield* TestClock.adjust("2 minutes");
      // Twelve follow-up attempts, not twenty-four.
      expect(yield* prepares()).toBe(14);
    }).pipe(Effect.scoped),
  );

  it.effect("stops reporting a pending install once the follow-up pass lands it", () =>
    Effect.gen(function* () {
      const receiver = makeProviderSyncReceiver(0);
      let applies = 0;
      const harness = yield* makeProviderSyncServiceHarness({
        links: [],
        initialSettings: museOnly(),
        answer: (request) =>
          Effect.sync(() => {
            if (request.path === PROVIDER_SYNC_PEER_PREPARE_PATH) {
              return Response.json(exactInstancePrepareResponse(receiver));
            }
            applies += 1;
            return Response.json({
              results:
                applies === 1
                  ? [{ ...museWaiting, driver: "muse", instanceId: museId }]
                  : [{ ...synced, driver: "muse", instanceId: museId }],
            });
          }),
      });
      const service = yield* buildProviderSyncService(harness);
      yield* Deferred.await(harness.initialLinkListRead);
      yield* Ref.set(harness.linksRef, [peerLinkFixture("worker", { providerLoginSync: true })]);

      yield* service.syncNow;
      yield* Effect.yieldNow;
      yield* TestClock.adjust("10 seconds");
      const status = yield* service.status;
      const muse = status.machines.find((machine) => String(machine.driver) === "muse");
      // An install-only provider has no sign-in to call synced; not installing is the answer.
      expect(muse?.outcome).toBe("skipped");
      expect(applies).toBe(2);
    }).pipe(Effect.scoped),
  );

  it.effect("stops checking back when the link is gone", () =>
    Effect.gen(function* () {
      const receiver = makeProviderSyncReceiver(0);
      const harness = yield* makeProviderSyncServiceHarness({
        links: [],
        initialSettings: museOnly(),
        answer: (request) =>
          Effect.succeed(
            Response.json(
              request.path === PROVIDER_SYNC_PEER_PREPARE_PATH
                ? exactInstancePrepareResponse(receiver)
                : { results: [{ ...museWaiting, driver: "muse", instanceId: museId }] },
            ),
          ),
      });
      const service = yield* buildProviderSyncService(harness);
      yield* Deferred.await(harness.initialLinkListRead);
      yield* Ref.set(harness.linksRef, [peerLinkFixture("worker", { providerLoginSync: true })]);

      yield* service.syncNow;
      const prepares = () =>
        Effect.map(
          Ref.get(harness.requests),
          (requests) =>
            requests.filter((request) => request.path === PROVIDER_SYNC_PEER_PREPARE_PATH).length,
        );
      expect(yield* prepares()).toBe(1);

      yield* Ref.set(harness.linksRef, []);
      yield* Effect.yieldNow;
      yield* TestClock.adjust("1 minute");
      expect(yield* prepares()).toBe(1);
    }).pipe(Effect.scoped),
  );

  it.effect("reports an old peer that cannot gather as needing an update", () =>
    Effect.gen(function* () {
      const harness = yield* makeProviderSyncServiceHarness({
        links: [],
        initialSettings: settings({ providerInstances: {} }),
        answer: () => Effect.die(new Error("no push expected")),
        gather: () => new Response("missing", { status: 404 }),
      });
      const service = yield* buildProviderSyncService(harness);
      yield* Deferred.await(harness.initialLinkListRead);
      yield* Ref.set(harness.linksRef, [peerLinkFixture("worker", { providerLoginSync: true })]);

      const result = yield* service.syncNow;

      expect(result.gathered).toEqual([
        {
          environmentId: EnvironmentId.make("worker"),
          label: "worker",
          outcome: "skipped",
          reason: "needs-update",
        },
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("does not retry a failed install on the next ordinary pass", () =>
    Effect.gen(function* () {
      const receiver = makeProviderSyncReceiver(0);
      let applies = 0;
      const harness = yield* makeProviderSyncServiceHarness({
        links: [],
        initialSettings: museOnly(),
        answer: (request) =>
          Effect.sync(() => {
            if (request.path === PROVIDER_SYNC_PEER_PREPARE_PATH) {
              return Response.json(exactInstancePrepareResponse(receiver));
            }
            applies += 1;
            return Response.json({
              results: [
                {
                  ...museWaiting,
                  driver: "muse",
                  instanceId: museId,
                  reason: "install-failed",
                },
              ],
            });
          }),
      });
      const service = yield* buildProviderSyncService(harness);
      yield* Deferred.await(harness.initialLinkListRead);
      yield* Ref.set(harness.linksRef, [peerLinkFixture("worker", { providerLoginSync: true })]);

      yield* service.syncNow;
      const first = yield* service.status;
      const row = first.machines.find((machine) => String(machine.driver) === "muse");
      expect(row?.reason).toBe("install-failed");
      expect(applies).toBe(1);

      // Neither a second click nor a full follow-up window retries a finished failure.
      yield* service.syncNow;
      yield* Effect.yieldNow;
      yield* TestClock.adjust("2 minutes");
      yield* service.syncNow;
      expect(applies).toBe(1);
    }).pipe(Effect.scoped),
  );

  it.effect("stops retrying a removal a reachable machine keeps refusing", () =>
    Effect.gen(function* () {
      const harness = yield* makeProviderSyncServiceHarness({
        links: [],
        initialSettings: settings({
          providerInstances: {
            [cursorId]: { driver: cursorDriver, enabled: true, syncToLinkedMachines: true },
          },
        }),
        answer: () => Effect.succeed(new Response("unavailable", { status: 503 })),
      });
      const service = yield* buildProviderSyncService(harness);
      yield* Deferred.await(harness.initialLinkListRead);
      yield* Ref.set(harness.linksRef, [peerLinkFixture("worker", { providerLoginSync: true })]);

      yield* service.removeFromLinkedMachines(cursorId);
      expect((yield* service.status).pendingRemovals).toHaveLength(1);

      for (let attempt = 0; attempt < 4; attempt += 1) yield* service.syncNow;
      expect((yield* service.status).pendingRemovals).toHaveLength(1);

      yield* service.syncNow;
      expect((yield* service.status).pendingRemovals).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps retrying a removal for a machine that stays out of reach", () =>
    Effect.gen(function* () {
      const harness = yield* makeProviderSyncServiceHarness({
        links: [],
        initialSettings: settings({
          providerInstances: {
            [cursorId]: { driver: cursorDriver, enabled: true, syncToLinkedMachines: true },
          },
        }),
        answer: () => Effect.die(new Error("an unreachable peer is never contacted")),
      });
      const service = yield* buildProviderSyncService(harness);
      yield* Deferred.await(harness.initialLinkListRead);
      yield* Ref.set(harness.linksRef, [peerLinkFixture("worker", { providerLoginSync: true })]);
      yield* Ref.set(harness.resolveFailuresRef, new Map([["worker", "unreachable"]]));

      const removal = yield* service.removeFromLinkedMachines(cursorId);
      expect(removal.machines[0]).toMatchObject({ outcome: "pending", reason: "unreachable" });

      // Silence is not refusal: an offline machine's copy is still owed a removal.
      for (let attempt = 0; attempt < 6; attempt += 1) yield* service.syncNow;
      expect((yield* service.status).pendingRemovals).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("drops a pending removal when its link must be paired again", () =>
    Effect.gen(function* () {
      const base = peerLinkFixture("worker", { providerLoginSync: true });
      const harness = yield* makeProviderSyncServiceHarness({
        links: [],
        initialSettings: settings({
          providerInstances: {
            [cursorId]: { driver: cursorDriver, enabled: true, syncToLinkedMachines: true },
          },
        }),
        answer: () => Effect.succeed(new Response("unavailable", { status: 503 })),
      });
      const service = yield* buildProviderSyncService(harness);
      yield* Deferred.await(harness.initialLinkListRead);
      yield* Ref.set(harness.linksRef, [base]);
      yield* Ref.set(harness.resolveFailuresRef, new Map([["worker", "unreachable"]]));

      yield* service.removeFromLinkedMachines(cursorId);
      expect((yield* service.status).pendingRemovals).toHaveLength(1);

      const relink = { ...base.stored, relinkRequired: true };
      yield* Ref.set(harness.linksRef, [
        { stored: relink, summary: { ...base.summary, relinkRequired: true } },
      ]);
      yield* Ref.set(harness.resolveFailuresRef, new Map());
      yield* service.syncNow;

      expect((yield* service.status).pendingRemovals).toEqual([]);
    }).pipe(Effect.scoped),
  );
});
