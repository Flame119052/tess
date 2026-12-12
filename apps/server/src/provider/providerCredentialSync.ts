// @effect-diagnostics nodeBuiltinImport:off -- provider credential files are plain OS files; sync reads and writes them directly.
import {
  ProviderSyncPayload,
  type ProviderSyncDriverCredentials,
  type ProviderInstanceId,
  type ServerSettings,
  type ProviderSyncEnvelope,
  type ProviderSyncPrepareResponse,
  type TessEntitySecretHandoffPublicKey,
} from "@t3tools/contracts";
import * as NodeCrypto from "node:crypto";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { mapSettingsSecrets, SECRET_REDACTED } from "../settingsSecrets.ts";
import type {
  ProviderSyncCredentialFile,
  ProviderSyncEntry,
  ProviderSyncKeychainEntry,
} from "./providerCredentialMap.ts";

const PROVIDER_CREDENTIAL_MAX_BYTES = 512 * 1024;
const PROVIDER_SYNC_INFO = "tess-provider-sync-v1";

const isSafeRelativePath = (value: string): boolean =>
  value.length > 0 &&
  !value.startsWith("/") &&
  !value.includes("\\") &&
  !value.includes("\0") &&
  value.split("/").every((segment) => segment.length > 0 && segment !== "." && segment !== "..");

const joinRelative = (root: string, relative: string): string =>
  NodePath.join(root, ...relative.split("/"));

export interface ProviderSyncPaths {
  readonly homeDir: string;
  readonly baseDir: string;
  readonly platform: string;
  readonly username: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}

export interface ProviderCredentialFs {
  readonly isExecutableFile: (path: string) => boolean;
  readonly hasExecutableUnder: (dir: string, names: ReadonlyArray<string>) => boolean;
  readonly readFile: (path: string) => Uint8Array | null;
  readonly mtimeMs: (path: string) => number | null;
  readonly writeFile0600: (path: string, bytes: Uint8Array) => void;
  readonly setMtimeMs: (path: string, mtimeMs: number) => void;
  readonly removeFile: (path: string) => void;
}

export const makeNodeProviderCredentialFs = (platform: string): ProviderCredentialFs => ({
  isExecutableFile: (path) => {
    try {
      const stats = NodeFS.statSync(path);
      if (!stats.isFile()) return false;
      return platform === "win32" || (stats.mode & 0o111) !== 0;
    } catch {
      return false;
    }
  },
  hasExecutableUnder: (dir, names) => {
    const visit = (current: string, depth: number): boolean => {
      let entries: Array<NodeFS.Dirent>;
      try {
        entries = NodeFS.readdirSync(current, { withFileTypes: true });
      } catch {
        return false;
      }
      for (const entry of entries) {
        const absolute = NodePath.join(current, entry.name);
        if (entry.isFile() && names.includes(entry.name)) {
          try {
            const stats = NodeFS.statSync(absolute);
            if (platform === "win32" || (stats.mode & 0o111) !== 0) return true;
          } catch {
            // Keep scanning; an unreadable candidate is not proof of install.
          }
        } else if (entry.isDirectory() && depth < 3) {
          if (visit(absolute, depth + 1)) return true;
        }
      }
      return false;
    };
    return visit(dir, 0);
  },
  readFile: (path) => {
    try {
      return NodeFS.readFileSync(path);
    } catch {
      return null;
    }
  },
  mtimeMs: (path) => {
    try {
      return NodeFS.statSync(path).mtimeMs;
    } catch {
      return null;
    }
  },
  writeFile0600: (path, bytes) => {
    const directory = NodePath.dirname(path);
    NodeFS.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const temp = `${path}.tmp-${process.pid}-${NodeCrypto.randomBytes(6).toString("hex")}`;
    const fd = NodeFS.openSync(temp, "w", 0o600);
    try {
      NodeFS.writeFileSync(fd, bytes);
      NodeFS.fsyncSync(fd);
    } finally {
      NodeFS.closeSync(fd);
    }
    NodeFS.renameSync(temp, path);
    NodeFS.chmodSync(path, 0o600);
  },
  setMtimeMs: (path, mtimeMs) => {
    const seconds = mtimeMs / 1_000;
    NodeFS.utimesSync(path, seconds, seconds);
  },
  removeFile: (path) => {
    NodeFS.rmSync(path, { force: true });
  },
});

export interface KeychainItem {
  readonly value: string;
  /** When the item last changed, from the Keychain's own modification date; null when unknown. */
  readonly modifiedAtMs: number | null;
}

export interface KeychainAccess {
  readonly read: (service: string, account: string) => KeychainItem | null;
  readonly write: (service: string, account: string, value: string) => boolean;
  readonly remove: (service: string, account: string) => boolean;
}

/** Parses the `mdat` attribute `security find-generic-password` prints, e.g. "20261210123456Z". */
export const parseKeychainModifiedAtMs = (attributes: string): number | null => {
  const match =
    /"mdat"<timedate>=(?:0x[0-9A-Fa-f]+\s+)?"(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z/.exec(
      attributes,
    );
  if (match === null) return null;
  const [, year, month, day, hour, minute, second] = match.map(Number);
  const ms = Date.UTC(year!, month! - 1, day!, hour!, minute!, second!);
  return Number.isFinite(ms) ? ms : null;
};

const isSafeSecurityArgument = (value: string): boolean =>
  value.length > 0 && !/["\\\n\r\0]/.test(value);

/**
 * The `security -i` command that stores a generic password. The value goes
 * in hex on stdin, so it never appears on a command line other processes can read.
 */
export const keychainWriteCommand = (
  service: string,
  account: string,
  value: string,
): string | null =>
  isSafeSecurityArgument(service) && isSafeSecurityArgument(account)
    ? `add-generic-password -U -s "${service}" -a "${account}" -X ${Buffer.from(value, "utf8").toString("hex")}\n`
    : null;

export const makeNodeKeychainAccess = (platform: string): KeychainAccess => ({
  read: (service, account) => {
    if (platform !== "darwin") return null;
    try {
      const value = NodeChildProcess.execFileSync(
        "/usr/bin/security",
        ["find-generic-password", "-s", service, "-a", account, "-w"],
        { encoding: "utf8", timeout: 10_000 },
      ).replace(/\n$/, "");
      const attributes = NodeChildProcess.execFileSync(
        "/usr/bin/security",
        ["find-generic-password", "-s", service, "-a", account],
        { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] },
      );
      return { value, modifiedAtMs: parseKeychainModifiedAtMs(attributes) };
    } catch {
      return null;
    }
  },
  write: (service, account, value) => {
    if (platform !== "darwin") return false;
    const command = keychainWriteCommand(service, account, value);
    if (command === null) return false;
    try {
      NodeChildProcess.execFileSync("/usr/bin/security", ["-i"], {
        input: command,
        encoding: "utf8",
        timeout: 10_000,
        stdio: ["pipe", "ignore", "ignore"],
      });
      return true;
    } catch {
      return false;
    }
  },
  remove: (service, account) => {
    if (platform !== "darwin") return false;
    try {
      NodeChildProcess.execFileSync(
        "/usr/bin/security",
        ["delete-generic-password", "-s", service, "-a", account],
        { encoding: "utf8", timeout: 10_000, stdio: "ignore" },
      );
      return true;
    } catch {
      return false;
    }
  },
});

const resolveCredentialFile = (
  spec: ProviderSyncCredentialFile,
  paths: ProviderSyncPaths,
): string => {
  if (!isSafeRelativePath(spec.relativePath) || !isSafeRelativePath(spec.envDirFallback)) {
    throw new Error("Unsafe provider credential path in the sync map.");
  }
  const envDir = spec.envDir === undefined ? undefined : paths.env[spec.envDir];
  const base =
    envDir !== undefined && envDir.length > 0 && NodePath.isAbsolute(envDir)
      ? envDir
      : joinRelative(paths.homeDir, spec.envDirFallback);
  return joinRelative(base, spec.relativePath);
};

const credentialFilePaths = (
  entry: ProviderSyncEntry,
  paths: ProviderSyncPaths,
): ReadonlyArray<string> => entry.credentialFiles.map((spec) => resolveCredentialFile(spec, paths));

const keychainAccount = (template: string, paths: ProviderSyncPaths): string =>
  template.split("{username}").join(paths.username);

/** Every directory a CLI could already be installed in, in check order. */
export const providerBinaryCandidateDirs = (
  entry: ProviderSyncEntry,
  input: ProviderSyncPaths & { readonly pathEnv?: string },
): ReadonlyArray<string> => {
  const dirs: Array<string> = [];
  const add = (dir: string | undefined) => {
    if (dir !== undefined && dir.length > 0 && !dirs.includes(dir)) dirs.push(dir);
  };
  for (const dir of (input.pathEnv ?? "").split(NodePath.delimiter)) add(dir);
  add(joinRelative(input.homeDir, ".local/bin"));
  if (input.platform === "darwin") {
    add("/opt/homebrew/bin");
    add("/usr/local/bin");
  } else if (input.platform !== "win32") {
    add("/home/linuxbrew/.linuxbrew/bin");
    add("/usr/local/bin");
  }
  add(
    input.env.npm_config_prefix === undefined
      ? undefined
      : NodePath.join(input.env.npm_config_prefix, "bin"),
  );
  add(joinRelative(input.homeDir, ".npm-global/bin"));
  add(input.env.PNPM_HOME ?? joinRelative(input.homeDir, ".local/share/pnpm"));
  add(NodePath.join(input.env.BUN_INSTALL ?? joinRelative(input.homeDir, ".bun"), "bin"));
  for (const dir of entry.ownInstallDirs) add(joinRelative(input.baseDir, dir));
  return dirs;
};

export interface ProviderBinaryDetection {
  readonly found: string | null;
  /** True when the provider has no CLI to look for (it runs inside Tess). */
  readonly notApplicable: boolean;
  readonly checked: ReadonlyArray<string>;
}

/**
 * Passive install check: file existence only, never a launched probe, and
 * never a reason to reinstall. A configured binaryPath is checked first.
 */
export const detectProviderBinary = (
  entry: ProviderSyncEntry,
  input: ProviderSyncPaths & { readonly pathEnv?: string; readonly binaryPath?: string },
  fs: ProviderCredentialFs,
): ProviderBinaryDetection => {
  const checked: Array<string> = [];
  const names: Array<string> = [];
  const addName = (name: string) => {
    if (name.length === 0 || names.includes(name)) return;
    names.push(name);
    if (input.platform === "win32" && !/\.(exe|cmd|bat)$/i.test(name)) names.push(`${name}.exe`);
  };
  for (const name of entry.binaries) addName(name);

  const configured = input.binaryPath?.trim();
  if (configured !== undefined && configured.length > 0) {
    const expanded = configured.startsWith("~/")
      ? joinRelative(input.homeDir, configured.slice(2))
      : configured;
    if (expanded.includes("/") || expanded.includes("\\")) {
      checked.push(expanded);
      if (fs.isExecutableFile(expanded)) return { found: expanded, notApplicable: false, checked };
    } else {
      addName(expanded);
    }
  }

  if (names.length === 0) return { found: null, notApplicable: true, checked };

  const dirs = providerBinaryCandidateDirs(entry, input);
  for (const dir of dirs) {
    let underOwnInstall = false;
    for (const own of entry.ownInstallDirs) {
      if (dir === joinRelative(input.baseDir, own)) underOwnInstall = true;
    }
    if (underOwnInstall) {
      checked.push(dir);
      if (fs.hasExecutableUnder(dir, names)) return { found: dir, notApplicable: false, checked };
      continue;
    }
    for (const name of names) {
      const candidate = NodePath.join(dir, name);
      checked.push(candidate);
      if (fs.isExecutableFile(candidate))
        return { found: candidate, notApplicable: false, checked };
    }
  }
  return { found: null, notApplicable: false, checked };
};

/**
 * Receiver-side install gate: an existing binary anywhere suppresses the
 * installer entirely; a truly missing one runs the injected installer once
 * and is re-checked. Outcomes carry paths and booleans only, never file bytes.
 */
export const ensureProviderBinary = Effect.fn("providerCredentialSync.ensureProviderBinary")(
  function* (input: {
    readonly entry: ProviderSyncEntry;
    readonly detection: ProviderSyncPaths & {
      readonly pathEnv?: string;
      readonly binaryPath?: string;
    };
    readonly fs: ProviderCredentialFs;
    /** Null when the provider has no automatic installer (manual installs are never attempted). */
    readonly install: Effect.Effect<boolean> | null;
  }) {
    const before = detectProviderBinary(input.entry, input.detection, input.fs);
    const installedBefore = before.found !== null || before.notApplicable;
    if (installedBefore) {
      return { installedBefore, installAttempted: false, installedAfter: true, detection: before };
    }
    if (input.install === null) {
      return { installedBefore, installAttempted: false, installedAfter: false, detection: before };
    }
    yield* input.install;
    const after = detectProviderBinary(input.entry, input.detection, input.fs);
    return {
      installedBefore,
      installAttempted: true,
      installedAfter: after.found !== null || after.notApplicable,
      detection: after,
    };
  },
);

export const canSyncCredentialsToPeer = (input: {
  readonly access: string;
  readonly syncEnabled: boolean;
  /** Only the owner can opt a destination into sign-in sharing. */
  readonly machineLoginSync?: boolean;
  readonly entry: ProviderSyncEntry;
}): boolean =>
  input.access === "full-access" &&
  input.syncEnabled &&
  input.machineLoginSync === true &&
  input.entry.support === "synced";

/** A missing CLI is still installed for sign-in-here providers; only credentials wait for a local sign-in. */
export const shouldEnsureInstalledOnPeer = (input: {
  readonly access: string;
  readonly syncEnabled: boolean;
}): boolean => input.access === "full-access" && input.syncEnabled;

export const credentialDigest = (bytes: Uint8Array): string =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");

const parseJsonObject = (bytes: Uint8Array): Readonly<Record<string, unknown>> | null => {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(bytes).toString("utf8"));
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Readonly<Record<string, unknown>>)
      : null;
  } catch {
    return null;
  }
};

const nonEmptyString = (value: unknown): boolean =>
  typeof value === "string" && value.trim().length > 0;

/**
 * Whether a credential can sign a CLI in. A logged-out, empty or corrupt
 * credential never crosses machines, however new it is: it would sign every
 * machine out.
 */
export const isUsableCredential = (driver: string, name: string, bytes: Uint8Array): boolean => {
  if (bytes.length === 0 || bytes.length > PROVIDER_CREDENTIAL_MAX_BYTES) return false;
  const text = Buffer.from(bytes).toString("utf8");
  if (text.trim().length === 0) return false;
  if (driver === "claudeAgent") {
    const oauth = parseJsonObject(bytes)?.claudeAiOauth;
    return (
      oauth !== null &&
      typeof oauth === "object" &&
      (nonEmptyString((oauth as Record<string, unknown>).accessToken) ||
        nonEmptyString((oauth as Record<string, unknown>).refreshToken))
    );
  }
  if (driver === "codex") {
    const auth = parseJsonObject(bytes);
    if (auth === null) return false;
    const tokens = auth.tokens;
    return (
      nonEmptyString(auth.OPENAI_API_KEY) ||
      (tokens !== null &&
        typeof tokens === "object" &&
        Object.values(tokens as Record<string, unknown>).some(nonEmptyString))
    );
  }
  if (name.endsWith(".json")) {
    const parsed = parseJsonObject(bytes);
    return parsed !== null && Object.keys(parsed).length > 0;
  }
  return true;
};

/** Where a credential this machine took from a peer was written, so only that one is ever removed. */
const SyncedCredentialLocation = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("file"), path: Schema.String }),
  Schema.Struct({
    kind: Schema.Literal("keychain"),
    service: Schema.String,
    account: Schema.String,
  }),
  Schema.Struct({ kind: Schema.Literal("secret"), name: Schema.String }),
]);
export type SyncedCredentialLocation = typeof SyncedCredentialLocation.Type;

const SyncedCredentialRecord = Schema.Struct({
  location: SyncedCredentialLocation,
  /** Digest of the bytes written; a later local sign-in changes it, and then the credential is the user's own. */
  digest: Schema.String,
  /** The sender's change time for these bytes. */
  updatedAtMs: Schema.Number,
});
export type SyncedCredentialRecord = typeof SyncedCredentialRecord.Type;

const sameLocation = (a: SyncedCredentialLocation, b: SyncedCredentialLocation): boolean =>
  (a.kind === "file" && b.kind === "file" && a.path === b.path) ||
  (a.kind === "keychain" &&
    b.kind === "keychain" &&
    a.service === b.service &&
    a.account === b.account) ||
  (a.kind === "secret" && b.kind === "secret" && a.name === b.name);

export const findSyncedRecord = (
  records: ReadonlyArray<SyncedCredentialRecord> | undefined,
  location: SyncedCredentialLocation,
): SyncedCredentialRecord | undefined =>
  records?.find((record) => sameLocation(record.location, location));

export const mergeSyncedRecords = (
  previous: ReadonlyArray<SyncedCredentialRecord>,
  next: ReadonlyArray<SyncedCredentialRecord>,
): ReadonlyArray<SyncedCredentialRecord> => [
  ...previous.filter((record) => findSyncedRecord(next, record.location) === undefined),
  ...next,
];

/**
 * When a credential really last changed here. Bytes still equal to what a peer
 * sent keep that peer's time, so writing them here never makes them look newer.
 */
export const localCredentialChangedAtMs = (input: {
  readonly digest: string;
  readonly changedAtMs: number | null;
  readonly record: SyncedCredentialRecord | undefined;
}): number =>
  input.record !== undefined && input.record.digest === input.digest
    ? input.record.updatedAtMs
    : (input.changedAtMs ?? 0);

/** Newest real change wins; equal bytes are never rewritten; an unusable credential never wins. */
export const shouldApplyIncomingCredential = (input: {
  readonly local: { readonly digest: string; readonly changedAtMs: number } | null;
  readonly incoming: {
    readonly digest: string;
    readonly updatedAtMs: number;
    readonly usable: boolean;
  };
}): "apply" | "same" | "local-newer" | "unusable" => {
  if (!input.incoming.usable) return "unusable";
  if (input.local === null) return "apply";
  if (input.local.digest === input.incoming.digest) return "same";
  return input.incoming.updatedAtMs > input.local.changedAtMs ? "apply" : "local-newer";
};

/**
 * Sender-side read. Each credential carries when it really changed: a file's
 * mtime, a Keychain item's modification date, or the time a peer sent it.
 */
export const readProviderCredentials = (
  entry: ProviderSyncEntry,
  paths: ProviderSyncPaths,
  fs: ProviderCredentialFs,
  keychain: KeychainAccess,
  synced: ReadonlyArray<SyncedCredentialRecord> | undefined,
): Omit<ProviderSyncDriverCredentials, "driver"> => {
  const files: ProviderSyncDriverCredentials["files"][number][] = [];
  for (const spec of entry.credentialFiles) {
    const absolute = resolveCredentialFile(spec, paths);
    const bytes = fs.readFile(absolute);
    if (bytes === null || !isUsableCredential(entry.driver, spec.relativePath, bytes)) continue;
    files.push({
      relativePath: spec.relativePath,
      bytesBase64: Buffer.from(bytes).toString("base64"),
      updatedAtMs: Math.floor(fs.mtimeMs(absolute) ?? 0),
    });
  }
  const keychainEntries: ProviderSyncDriverCredentials["keychain"][number][] = [];
  if (paths.platform === "darwin") {
    for (const spec of entry.keychain) {
      const account = keychainAccount(spec.account, paths);
      const item = keychain.read(spec.service, account);
      if (item === null) continue;
      const bytes = Buffer.from(item.value, "utf8");
      if (!isUsableCredential(entry.driver, spec.service, bytes)) continue;
      keychainEntries.push({
        service: spec.service,
        account: spec.account,
        valueBase64: bytes.toString("base64"),
        updatedAtMs: Math.floor(
          localCredentialChangedAtMs({
            digest: credentialDigest(bytes),
            changedAtMs: item.modifiedAtMs,
            record: findSyncedRecord(synced, {
              kind: "keychain",
              service: spec.service,
              account,
            }),
          }),
        ),
      });
    }
  }
  return { files, keychain: keychainEntries };
};

export interface ApplyCredentialsOutcome {
  readonly appliedFiles: ReadonlyArray<string>;
  readonly skippedNewerLocalFiles: ReadonlyArray<string>;
  readonly rejectedFiles: ReadonlyArray<string>;
  readonly appliedKeychain: ReadonlyArray<string>;
  /** What was written, to record as coming from the sender. */
  readonly written: ReadonlyArray<SyncedCredentialRecord>;
}

/**
 * Receiver-side apply. Only paths the receiver's own map resolves for this
 * driver are writable. A file keeps the sender's mtime, so a peer never sees
 * it as a newer change and sends it back.
 */
export const applyProviderCredentials = (input: {
  readonly entry: ProviderSyncEntry;
  readonly credentials: ProviderSyncDriverCredentials;
  readonly paths: ProviderSyncPaths;
  readonly fs: ProviderCredentialFs;
  readonly keychain: KeychainAccess;
  readonly synced: ReadonlyArray<SyncedCredentialRecord> | undefined;
}): ApplyCredentialsOutcome => {
  const appliedFiles: Array<string> = [];
  const skippedNewerLocalFiles: Array<string> = [];
  const rejectedFiles: Array<string> = [];
  const appliedKeychain: Array<string> = [];
  const written: Array<SyncedCredentialRecord> = [];

  const specsByRelativePath = new Map<string, ProviderSyncCredentialFile>();
  for (const spec of input.entry.credentialFiles) specsByRelativePath.set(spec.relativePath, spec);
  for (const spec of input.entry.keychain) {
    if (
      spec.fileFallback !== undefined &&
      !specsByRelativePath.has(spec.fileFallback.relativePath)
    ) {
      specsByRelativePath.set(spec.fileFallback.relativePath, spec.fileFallback);
    }
  }

  const writeNewestFile = (
    name: string,
    absolute: string,
    bytes: Uint8Array,
    updatedAtMs: number,
  ): void => {
    const existing = input.fs.readFile(absolute);
    const digest = credentialDigest(bytes);
    const decision = shouldApplyIncomingCredential({
      local:
        existing === null
          ? null
          : { digest: credentialDigest(existing), changedAtMs: input.fs.mtimeMs(absolute) ?? 0 },
      incoming: {
        digest,
        updatedAtMs,
        usable: isUsableCredential(input.entry.driver, name, bytes),
      },
    });
    if (decision === "unusable") {
      rejectedFiles.push(absolute);
      return;
    }
    if (decision === "local-newer") {
      skippedNewerLocalFiles.push(absolute);
      return;
    }
    if (decision === "same") return;
    input.fs.writeFile0600(absolute, bytes);
    input.fs.setMtimeMs(absolute, updatedAtMs);
    appliedFiles.push(absolute);
    written.push({ location: { kind: "file", path: absolute }, digest, updatedAtMs });
  };

  const applyKeychainItem = (
    spec: ProviderSyncKeychainEntry,
    account: string,
    bytes: Uint8Array,
    updatedAtMs: number,
  ): void => {
    const key = `${spec.service}:${account}`;
    const location = { kind: "keychain" as const, service: spec.service, account };
    const existing = input.keychain.read(spec.service, account);
    const existingDigest =
      existing === null ? null : credentialDigest(Buffer.from(existing.value, "utf8"));
    const digest = credentialDigest(bytes);
    const decision = shouldApplyIncomingCredential({
      local:
        existing === null || existingDigest === null
          ? null
          : {
              digest: existingDigest,
              changedAtMs: localCredentialChangedAtMs({
                digest: existingDigest,
                changedAtMs: existing.modifiedAtMs,
                record: findSyncedRecord(input.synced, location),
              }),
            },
      incoming: {
        digest,
        updatedAtMs,
        usable: isUsableCredential(input.entry.driver, spec.service, bytes),
      },
    });
    if (decision === "unusable") rejectedFiles.push(key);
    if (decision === "local-newer") skippedNewerLocalFiles.push(key);
    if (decision !== "apply") return;
    if (input.keychain.write(spec.service, account, Buffer.from(bytes).toString("utf8"))) {
      appliedKeychain.push(key);
      written.push({ location, digest, updatedAtMs });
    }
  };

  for (const file of input.credentials.files) {
    const spec = specsByRelativePath.get(file.relativePath);
    if (spec === undefined || !isSafeRelativePath(file.relativePath)) {
      rejectedFiles.push(file.relativePath);
      continue;
    }
    const bytes = Buffer.from(file.bytesBase64, "base64");
    // On a Mac the CLI reads this credential from the Keychain, not the file another OS keeps it in.
    const keychainSpec =
      input.paths.platform === "darwin"
        ? input.entry.keychain.find(
            (candidate) => candidate.fileFallback?.relativePath === file.relativePath,
          )
        : undefined;
    if (keychainSpec !== undefined) {
      applyKeychainItem(
        keychainSpec,
        keychainAccount(keychainSpec.account, input.paths),
        bytes,
        file.updatedAtMs,
      );
      continue;
    }
    writeNewestFile(
      file.relativePath,
      resolveCredentialFile(spec, input.paths),
      bytes,
      file.updatedAtMs,
    );
  }

  for (const item of input.credentials.keychain) {
    const spec = input.entry.keychain.find(
      (candidate) =>
        candidate.service === item.service &&
        (candidate.account === item.account ||
          keychainAccount(candidate.account, input.paths) === item.account),
    );
    if (spec === undefined) {
      rejectedFiles.push(`${item.service}:${item.account}`);
      continue;
    }
    const bytes = Buffer.from(item.valueBase64, "base64");
    if (input.paths.platform === "darwin") {
      applyKeychainItem(spec, keychainAccount(spec.account, input.paths), bytes, item.updatedAtMs);
    } else if (spec.fileFallback !== undefined) {
      writeNewestFile(
        spec.service,
        resolveCredentialFile(spec.fileFallback, input.paths),
        bytes,
        item.updatedAtMs,
      );
    }
  }

  return { appliedFiles, skippedNewerLocalFiles, rejectedFiles, appliedKeychain, written };
};

/**
 * Removes credentials a peer sent, and only while they still hold the bytes
 * it sent: a sign-in made here since is the user's own and stays.
 * Secret-store records are left to the caller, which owns that store.
 */
export const removeSyncedCredentials = (input: {
  readonly records: ReadonlyArray<SyncedCredentialRecord>;
  readonly fs: ProviderCredentialFs;
  readonly keychain: KeychainAccess;
}): ReadonlyArray<string> => {
  const removed: Array<string> = [];
  for (const record of input.records) {
    const { location } = record;
    if (location.kind === "file") {
      const current = input.fs.readFile(location.path);
      if (current === null || credentialDigest(current) !== record.digest) continue;
      input.fs.removeFile(location.path);
      removed.push(location.path);
    } else if (location.kind === "keychain") {
      const current = input.keychain.read(location.service, location.account);
      if (
        current === null ||
        credentialDigest(Buffer.from(current.value, "utf8")) !== record.digest
      ) {
        continue;
      }
      if (input.keychain.remove(location.service, location.account)) {
        removed.push(`${location.service}:${location.account}`);
      }
    }
  }
  return removed;
};

const ProviderSyncProvenanceEntry = Schema.Struct({
  sourceEnvironmentId: Schema.String,
  sourceLabel: Schema.String,
  syncedAtMs: Schema.Number,
  /** The link session the sender pushed over; once it ends and no link remains, the sender is gone. */
  senderSessionId: Schema.optionalKey(Schema.String),
  synced: Schema.Array(SyncedCredentialRecord),
});
export type ProviderSyncProvenanceEntry = typeof ProviderSyncProvenanceEntry.Type;

const ProviderSyncProvenance = Schema.Struct({
  version: Schema.Literal(2),
  incoming: Schema.Record(Schema.String, ProviderSyncProvenanceEntry),
});
export type ProviderSyncProvenance = typeof ProviderSyncProvenance.Type;

export const emptyProviderSyncProvenance = (): ProviderSyncProvenance => ({
  version: 2,
  incoming: {},
});

const decodeProvenanceJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(ProviderSyncProvenance),
);

export const decodeProviderSyncProvenance = (text: string): ProviderSyncProvenance =>
  Option.getOrElse(decodeProvenanceJson(text), emptyProviderSyncProvenance);

export const recordProviderSyncProvenance = (
  provenance: ProviderSyncProvenance,
  driver: string,
  entry: ProviderSyncProvenanceEntry,
): ProviderSyncProvenance => ({
  version: 2,
  incoming: { ...provenance.incoming, [driver]: entry },
});

export const dropProviderSyncProvenance = (
  provenance: ProviderSyncProvenance,
  driver: string,
): ProviderSyncProvenance => {
  const incoming = { ...provenance.incoming };
  delete incoming[driver];
  return { version: 2, incoming };
};

/**
 * Drivers whose sender is gone: no link here to it, and the link session it
 * pushed over has ended. A sender that links one way only still holds its
 * session here, so its credentials stay.
 */
export const staleProviderSyncDrivers = (
  provenance: ProviderSyncProvenance,
  present: {
    readonly linkedEnvironmentIds: ReadonlySet<string>;
    readonly activeSessionIds: ReadonlySet<string>;
  },
): ReadonlyArray<string> =>
  Object.entries(provenance.incoming)
    .filter(
      ([, entry]) =>
        entry.senderSessionId !== undefined &&
        !present.linkedEnvironmentIds.has(entry.sourceEnvironmentId) &&
        !present.activeSessionIds.has(entry.senderSessionId),
    )
    .map(([driver]) => driver);

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const isSecretMarker = (value: unknown): boolean =>
  value === SECRET_REDACTED ||
  (isRecord(value) &&
    Object.values(value).length > 0 &&
    Object.values(value).every((entry) => entry === SECRET_REDACTED));

/**
 * The secret fields of an instance's config, each holding only the stored-secret
 * marker. A receiving machine adds these so the API keys it stores are the ones
 * its provider reads.
 */
export const secretConfigSkeleton = (
  current: ServerSettings,
  instanceId: ProviderInstanceId,
): Readonly<Record<string, unknown>> | undefined => {
  const config = current.providerInstances[instanceId]?.config;
  if (!isRecord(config)) return undefined;
  const marked = mapSettingsSecrets(current, () => ({ value: "", redacted: true }))
    .providerInstances[instanceId]?.config;
  if (!isRecord(marked)) return undefined;
  const fields = Object.entries(marked).filter(
    ([field, value]) =>
      isSecretMarker(value) && config[field] !== "" && config[field] !== undefined,
  );
  return fields.length === 0 ? undefined : Object.fromEntries(fields);
};

/** Credential directories to watch, each with the only file names in it that matter. */
export const credentialWatchTargets = (
  entries: ReadonlyArray<ProviderSyncEntry>,
  paths: ProviderSyncPaths,
): ReadonlyMap<string, ReadonlySet<string>> => {
  const namesByDir = new Map<string, Set<string>>();
  for (const entry of entries) {
    for (const file of credentialFilePaths(entry, paths)) {
      const dir = NodePath.dirname(file);
      const names = namesByDir.get(dir) ?? new Set<string>();
      names.add(NodePath.basename(file));
      namesByDir.set(dir, names);
    }
  }
  return namesByDir;
};

/**
 * What each link last took. A link is keyed by when it was made, so linking
 * again sends everything again; an unchanged payload is never sent twice.
 */
export const makeProviderPushLedger = () => {
  const pushed = new Map<string, string>();
  const keyOf = (link: { readonly environmentId: string; readonly linkedAt: unknown }) =>
    `${link.environmentId}|${String(link.linkedAt)}`;
  const digestOf = (providers: ReadonlyArray<ProviderSyncDriverCredentials>) =>
    credentialDigest(Buffer.from(JSON.stringify(providers), "utf8"));
  return {
    isUnchanged: (
      link: { readonly environmentId: string; readonly linkedAt: unknown },
      providers: ReadonlyArray<ProviderSyncDriverCredentials>,
    ) => pushed.get(keyOf(link)) === digestOf(providers),
    record: (
      link: { readonly environmentId: string; readonly linkedAt: unknown },
      providers: ReadonlyArray<ProviderSyncDriverCredentials>,
    ) => {
      pushed.set(keyOf(link), digestOf(providers));
    },
    forget: (environmentId: string) => {
      for (const key of pushed.keys()) {
        if (key.startsWith(`${environmentId}|`)) pushed.delete(key);
      }
    },
  };
};

const SECRET_SLOT_SEGMENT = (value: string): string =>
  Buffer.from(value, "utf8").toString("base64url");

/**
 * The provider instance a settings-secret slot belongs to, matched against the
 * instance ids this machine knows (settingsSecrets encodes each segment).
 */
export const providerSecretSlotInstanceId = (
  secretName: string,
  instanceIds: Iterable<string>,
): string | undefined => {
  for (const instanceId of instanceIds) {
    const segment = SECRET_SLOT_SEGMENT(instanceId);
    if (
      secretName.startsWith(`provider-env-${segment}-`) ||
      secretName.startsWith(`provider-config-${segment}-`)
    ) {
      return instanceId;
    }
  }
  return undefined;
};

export const isProviderSecretSlot = (secretName: string): boolean =>
  secretName.startsWith("provider-env-") || secretName.startsWith("provider-config-");

export const SETTINGS_SECRET_SERVICE_PREFIX = "tess-settings-secret:";
export const CREDENTIAL_STORE_SERVICE_PREFIX = "tess-credential-store:";

/**
 * Splits a sync payload's keychain-shaped entries by carrier. Empty values are
 * dropped here so no path can overwrite a good credential with an empty one.
 */
export const partitionSyncKeychainEntries = (
  entries: ProviderSyncDriverCredentials["keychain"],
): {
  readonly settingsSecrets: ReadonlyArray<{
    readonly slotName: string;
    readonly valueBase64: string;
    readonly updatedAtMs: number;
  }>;
  readonly credentialStore: ReadonlyArray<{
    readonly namespace: string;
    readonly account: string;
    readonly valueBase64: string;
    readonly updatedAtMs: number;
  }>;
  readonly keychain: ProviderSyncDriverCredentials["keychain"];
} => {
  const settingsSecrets: Array<{
    slotName: string;
    valueBase64: string;
    updatedAtMs: number;
  }> = [];
  const credentialStore: Array<{
    namespace: string;
    account: string;
    valueBase64: string;
    updatedAtMs: number;
  }> = [];
  const keychain: Array<ProviderSyncDriverCredentials["keychain"][number]> = [];
  for (const entry of entries) {
    if (Buffer.from(entry.valueBase64, "base64").length === 0) continue;
    if (entry.service.startsWith(SETTINGS_SECRET_SERVICE_PREFIX)) {
      settingsSecrets.push({
        slotName: entry.service.slice(SETTINGS_SECRET_SERVICE_PREFIX.length),
        valueBase64: entry.valueBase64,
        updatedAtMs: entry.updatedAtMs,
      });
    } else if (entry.service.startsWith(CREDENTIAL_STORE_SERVICE_PREFIX)) {
      credentialStore.push({
        namespace: entry.service.slice(CREDENTIAL_STORE_SERVICE_PREFIX.length),
        account: entry.account,
        valueBase64: entry.valueBase64,
        updatedAtMs: entry.updatedAtMs,
      });
    } else {
      keychain.push(entry);
    }
  }
  return { settingsSecrets, credentialStore, keychain };
};

const providerSyncAad = (handoffId: string) =>
  Buffer.from(`tess-provider-sync:${handoffId}`, "utf8");

const providerSyncKey = (
  privateKey: NodeCrypto.KeyObject,
  publicKeyJwk: TessEntitySecretHandoffPublicKey,
  handoffId: string,
): Buffer =>
  Buffer.from(
    NodeCrypto.hkdfSync(
      "sha256",
      NodeCrypto.diffieHellman({
        privateKey,
        publicKey: NodeCrypto.createPublicKey({ key: publicKeyJwk, format: "jwk" }),
      }),
      Buffer.from(handoffId, "utf8"),
      Buffer.from(PROVIDER_SYNC_INFO, "utf8"),
      32,
    ),
  );

export interface ProviderSyncReceiver {
  readonly handoffId: string;
  readonly prepareResponse: ProviderSyncPrepareResponse;
  readonly privateKey: NodeCrypto.KeyObject;
  readonly expiresAtMs: number;
}

export const makeProviderSyncReceiver = (nowMs: number): ProviderSyncReceiver => {
  const pair = NodeCrypto.generateKeyPairSync("x25519");
  const handoffId = NodeCrypto.randomUUID();
  const publicKey = pair.publicKey.export({ format: "jwk" }) as TessEntitySecretHandoffPublicKey;
  return {
    handoffId,
    prepareResponse: { handoffId, publicKey },
    privateKey: pair.privateKey,
    expiresAtMs: nowMs + 120_000,
  };
};

export const encryptProviderSyncPayload = (
  payload: ProviderSyncPayload,
  targetPublicKey: TessEntitySecretHandoffPublicKey,
  handoffId: string,
): ProviderSyncEnvelope => {
  const ephemeral = NodeCrypto.generateKeyPairSync("x25519");
  const key = providerSyncKey(ephemeral.privateKey, targetPublicKey, handoffId);
  const nonce = NodeCrypto.randomBytes(12);
  const cipher = NodeCrypto.createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(providerSyncAad(handoffId));
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify(payload), "utf8"),
    cipher.final(),
  ]);
  return {
    handoffId,
    ephemeralPublicKey: ephemeral.publicKey.export({
      format: "jwk",
    }) as TessEntitySecretHandoffPublicKey,
    nonceBase64: nonce.toString("base64"),
    ciphertextBase64: ciphertext.toString("base64"),
    tagBase64: cipher.getAuthTag().toString("base64"),
  };
};

const decodeProviderSyncPayload = Schema.decodeUnknownSync(ProviderSyncPayload);

export const decryptProviderSyncPayload = (
  envelope: ProviderSyncEnvelope,
  receiverPrivateKey: NodeCrypto.KeyObject,
): ProviderSyncPayload => {
  const key = providerSyncKey(receiverPrivateKey, envelope.ephemeralPublicKey, envelope.handoffId);
  const decipher = NodeCrypto.createDecipheriv(
    "aes-256-gcm",
    key,
    Buffer.from(envelope.nonceBase64, "base64"),
  );
  decipher.setAAD(providerSyncAad(envelope.handoffId));
  decipher.setAuthTag(Buffer.from(envelope.tagBase64, "base64"));
  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(envelope.ciphertextBase64, "base64")),
    decipher.final(),
  ]).toString("utf8");
  return decodeProviderSyncPayload(JSON.parse(plaintext));
};
