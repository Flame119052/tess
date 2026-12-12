// oxlint-disable effecttsgo/node-builtin-import -- temp-home fixtures use node fs directly.
import { describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  ServerSettingsError,
  EnvironmentId,
  type ExecutionEnvironmentCapabilities,
  type ExecutionEnvironmentDescriptor,
  PROVIDER_SYNC_PEER_APPLY_PATH,
  PROVIDER_SYNC_PEER_PREPARE_PATH,
  PROVIDER_SYNC_PEER_REQUEST_INSTANCE_PATH,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstanceConfig,
  type PeerLink,
  type PeerLinkSummary,
  ProviderSyncEnvelope,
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
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import { noLinks } from "../peer/PeerLinks.testkit.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import { mapSettingsSecretValues, SECRET_REDACTED } from "../settingsSecrets.ts";
import { providerSyncEntryFor } from "./providerCredentialMap.ts";
import * as ProviderCredentialSyncService from "./ProviderCredentialSyncService.ts";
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
  makeProviderSyncReceiver,
  makeNodeProviderCredentialFs,
  providerBinaryCandidateDirs,
  parseKeychainModifiedAtMs,
  partitionSyncKeychainEntries,
  providerSecretSlotInstanceId,
  readProviderCredentials,
  recordProviderSyncProvenance,
  removeSyncedCredentials,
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
  read: () => null,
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
    linkedAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
    expiresAt: DateTime.makeUnsafe(
      expired ? "2026-01-02T00:00:00.000Z" : "2100-01-01T00:00:00.000Z",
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
  readonly initialSettings?: ServerSettings;
  readonly failSettings?: boolean;
  readonly stateBaseDir?: string;
}) =>
  Effect.gen(function* () {
    const initialLinkListRead = yield* Deferred.make<boolean>();
    const linksRef = yield* Ref.make(input.links);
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
          : Ref.get(settingsRef),
      updateProviderInstance: (mutation) =>
        Ref.modify(settingsRef, (current) => {
          const next = ServerSettingsService.applyProviderInstanceMutation(current, mutation);
          return [next, next];
        }),
    });
    const peerLinksLayer = Layer.succeed(PeerLinks.PeerLinks, {
      ...noLinks,
      list: Ref.get(linksRef).pipe(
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
        Ref.get(secretsRef).pipe(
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
        Ref.update(secretsRef, (secrets) => {
          const next = new Map(secrets);
          next.delete(name);
          return next;
        }),
    });
    const environmentLayer = Layer.succeed(ServerEnvironment.ServerEnvironment, {
      getEnvironmentId: Effect.succeed(EnvironmentId.make("receiver")),
      getDescriptor: Effect.succeed(receiverDescriptor),
    });
    const http = HttpClient.make((request) =>
      Effect.gen(function* () {
        const url = new URL(request.url);
        const body =
          request.body._tag === "Uint8Array"
            ? JSON.parse(new TextDecoder().decode(request.body.body))
            : undefined;
        const seen: ProviderSyncSeenRequest = {
          origin: url.origin,
          path: url.pathname,
          body,
        };
        yield* Ref.update(requests, (current) => [...current, seen]);
        const webResponse = yield* input.answer(seen, { settingsRef });
        return HttpClientResponse.fromWeb(request, webResponse);
      }),
    );

    return {
      initialLinkListRead,
      linksRef,
      settingsRef,
      requests,
      secretsRef,
      layer: ProviderCredentialSyncService.layer.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            settingsLayer,
            peerLinksLayer,
            secretStoreLayer,
            environmentLayer,
            Layer.succeed(HostProcess.Platform, "linux"),
            Layer.succeed(
              HostProcess.HomeDirectory,
              input.homeDir ?? NodePath.join(NodeOS.tmpdir(), "t3-provider-sync-missing-home"),
            ),
            Layer.succeed(HostProcess.Username, "sync-user"),
            Layer.succeed(HostProcess.Environment, input.env ?? {}),
            Layer.succeed(HttpClient.HttpClient, http),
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

describe("provider credential copy", () => {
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

  it("carries a macOS Keychain credential to a Linux file and back", () => {
    const source = tempDir();
    const target = tempDir();
    try {
      const entry = providerSyncEntryFor("claudeAgent");
      const credential = JSON.stringify({ claudeAiOauth: { accessToken: SECRET } });
      const macKeychain: KeychainAccess = {
        read: (service, account) =>
          service === "Claude Code-credentials" && account === "krish"
            ? { value: credential, modifiedAtMs: 1_000 }
            : null,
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
        read: () => null,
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
    expect(ledger.isUnchanged(link, providers)).toBe(false);
    ledger.record(link, providers);
    expect(ledger.isUnchanged(link, providers)).toBe(true);
    expect(
      ledger.isUnchanged(link, [
        { ...providers[0]!, files: [{ ...providers[0]!.files[0]!, updatedAtMs: 2 }] },
      ]),
    ).toBe(false);
    expect(ledger.isUnchanged({ ...link, linkedAt: "2026-12-02T00:00:00.000Z" }, providers)).toBe(
      false,
    );
    ledger.forget("env-box");
    expect(ledger.isUnchanged(link, providers)).toBe(false);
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
        { ...noKeychain, read: () => ({ value: credential, modifiedAtMs: 5_000 }) },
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
        true,
      );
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

describe("ProviderCredentialSyncService peer pull requests", () => {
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

      const items = yield* service.status;
      expect(items.find((item) => item.instanceId === cursorInstanceId)?.fullAccessMachines).toBe(
        1,
      );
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
        expect(yield* service.removeFromLinkedMachines(cursorInstanceId)).toEqual({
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

      expect(yield* service.syncNow).toEqual({ providersSynced: 0 });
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

      expect(yield* service.syncNow).toEqual({ providersSynced: 0 });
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

      expect(yield* service.removeFromLinkedMachines(cursorInstanceId)).toEqual({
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
      const prepared = yield* service.peerPrepare;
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
        environmentId: String(senderEnvironmentId),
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
    readonly settings?: ServerSettings;
    readonly stateBaseDir?: string;
    readonly failSettings?: boolean;
  }) =>
    makeProviderSyncServiceHarness({
      links: [],
      homeDir: NodePath.join(input.root, "home"),
      env: { PATH: NodePath.join(input.root, "bin") },
      secretStoreValues: {},
      ...(input.settings === undefined ? {} : { initialSettings: input.settings }),
      ...(input.failSettings === undefined ? {} : { failSettings: input.failSettings }),
      ...(input.stateBaseDir === undefined ? {} : { stateBaseDir: input.stateBaseDir }),
      answer: () => Effect.die(new Error("direct peer receive must not use peer HTTP")),
    });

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
          "token = 'pooled-account-token'",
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
        expect((yield* service.peerPrepare).exactInstanceIdentity).toBe(true);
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
        expect(response.results[0]?.status).toBe("error");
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

      expect(yield* service.removeFromLinkedMachines(codexInstanceId)).toEqual({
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

      expect(yield* service.removeFromLinkedMachines(codexInstanceId)).toEqual({
        removedFromMachines: 1,
      });
      const settings = yield* Ref.get(harness.settingsRef);
      expect(settings.providerInstances[codexInstanceId]?.syncToLinkedMachines).toBe(false);
    }).pipe(Effect.scoped),
  );
});
