// @effect-diagnostics nodeBuiltinImport:off -- temp-home fixtures use node fs directly.
import { describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerSettings,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { mapSettingsSecretValues, SECRET_REDACTED } from "../settingsSecrets.ts";
import { providerSyncEntryFor } from "./providerCredentialMap.ts";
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
  type KeychainAccess,
  type ProviderSyncPaths,
} from "./providerCredentialSync.ts";

const SECRET = "sk-test-secret-value-12345";
const fs = makeNodeProviderCredentialFs("linux");
const FIXED_NOW = 1_700_000_000_000;
const SECRET_BASE64 = Buffer.from(SECRET, "utf8").toString("base64");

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
