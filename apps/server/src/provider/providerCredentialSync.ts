// oxlint-disable effecttsgo/node-builtin-import -- byte comparisons and atomic local file replacements use the Node APIs.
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
import * as NodeUtil from "node:util";
import * as Context from "effect/Context";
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
  readonly stateDir?: string;
}

export type ProviderCredentialFileRead =
  | { readonly status: "present"; readonly bytes: Uint8Array }
  | { readonly status: "missing" }
  | { readonly status: "unreadable" };

export interface ProviderCredentialFs {
  readonly isExecutableFile: (path: string) => boolean;
  readonly hasExecutableUnder: (dir: string, names: ReadonlyArray<string>) => boolean;
  readonly readFile: (path: string) => ProviderCredentialFileRead;
  readonly mtimeMs: (path: string) => number | null;
  readonly writeFile0600: (path: string, bytes: Uint8Array) => void;
  readonly setMtimeMs: (path: string, mtimeMs: number) => void;
  readonly removeFile: (path: string) => void;
}

/**
 * The file and executable probes this machine uses. Replaced in tests so a CLI installed on the
 * host running them never answers for the machine under test.
 */
export class ProviderCredentialFileSystem extends Context.Service<
  ProviderCredentialFileSystem,
  ProviderCredentialFs
>()("t3/provider/providerCredentialSync/ProviderCredentialFileSystem") {}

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
      return { status: "present" as const, bytes: NodeFS.readFileSync(path) };
    } catch (cause) {
      const code = (cause as { code?: unknown }).code;
      return {
        status:
          code === "ENOENT" || code === "ENOTDIR" ? ("missing" as const) : ("unreadable" as const),
      };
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
      try {
        NodeFS.writeFileSync(fd, bytes);
        NodeFS.fsyncSync(fd);
      } finally {
        NodeFS.closeSync(fd);
      }
      NodeFS.renameSync(temp, path);
      NodeFS.chmodSync(path, 0o600);
    } catch (error) {
      try {
        NodeFS.rmSync(temp, { force: true });
      } catch {
        // The original write failure is the useful error.
      }
      throw error;
    }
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

export type KeychainReadResult =
  | { readonly status: "found"; readonly item: KeychainItem }
  | { readonly status: "missing" }
  | { readonly status: "error" };

export interface KeychainAccess {
  readonly read: (service: string, account: string) => KeychainReadResult;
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
    if (platform !== "darwin") return { status: "missing" as const };
    let value: string;
    try {
      value = NodeChildProcess.execFileSync(
        "/usr/bin/security",
        ["find-generic-password", "-s", service, "-a", account, "-w"],
        { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] },
      ).replace(/\n$/, "");
    } catch (cause) {
      // macOS `security` exits 44 for errSecItemNotFound; every other failure is unreadable, not absence.
      return (cause as { status?: unknown }).status === 44
        ? { status: "missing" as const }
        : { status: "error" as const };
    }
    try {
      const attributes = NodeChildProcess.execFileSync(
        "/usr/bin/security",
        ["find-generic-password", "-s", service, "-a", account],
        { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] },
      );
      return {
        status: "found" as const,
        item: { value, modifiedAtMs: parseKeychainModifiedAtMs(attributes) },
      };
    } catch {
      return { status: "error" as const };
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

// A package installer cannot supply an owner's custom executable.
export const customProviderBinary = (entry: ProviderSyncEntry, binaryPath?: string) => {
  const configured = binaryPath?.trim();
  return configured && !entry.binaries.includes(configured) ? configured : undefined;
};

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
  const configured = customProviderBinary(entry, input.binaryPath);
  if (configured === undefined) {
    for (const name of entry.binaries) addName(name);
  } else {
    const expanded = configured.startsWith("~/")
      ? joinRelative(input.homeDir, configured.slice(2))
      : configured;
    if (expanded.includes("/") || expanded.includes("\\")) {
      checked.push(expanded);
      return {
        found: fs.isExecutableFile(expanded) ? expanded : null,
        notApplicable: false,
        checked,
      };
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
    if (input.install === null || customProviderBinary(input.entry, input.detection.binaryPath)) {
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

/**
 * A one-way digest of the account an instance is signed in to, equal across machines holding the
 * same account; undefined when the provider names no account.
 */
export const providerAccountKey = (
  driver: string,
  auth:
    | {
        readonly status: string;
        readonly email?: string | undefined;
        readonly profileId?: string | undefined;
        readonly workspaceId?: string | undefined;
      }
    | undefined,
): string | undefined => {
  if (auth?.status !== "authenticated") return undefined;
  const email = auth.email?.trim().toLowerCase() ?? "";
  const profileId = auth.profileId?.trim() ?? "";
  if (email === "" && profileId === "") return undefined;
  const workspaceId = auth.workspaceId?.trim() ?? "";
  return credentialDigest(
    Buffer.from(JSON.stringify(["tess-account-v1", driver, workspaceId, profileId, email])),
  );
};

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

// Vibe shares its sign-in file with arbitrary local settings. Only a single
// portable key may leave the host, including when an older peer sends a full file.
const mistralLogin = (bytes: Uint8Array): Uint8Array | null => {
  if (bytes.length > PROVIDER_CREDENTIAL_MAX_BYTES) return null;
  try {
    const text = Buffer.from(bytes).toString("utf8");
    if (text.match(/^[ \t]*(?:export[ \t]+)?MISTRAL_API_KEY[ \t]*=/gm)?.length !== 1) return null;
    const key = NodeUtil.parseEnv(text).MISTRAL_API_KEY;
    return key && /^[A-Za-z0-9_./=+~-]+$/.test(key)
      ? Buffer.from(`MISTRAL_API_KEY=${key}\n`)
      : null;
  } catch {
    return null;
  }
};

const editMistralLogin = (existing: Uint8Array, login: Uint8Array | null): Uint8Array | null => {
  const text = Buffer.from(existing).toString("utf8");
  if (!Buffer.from(text).equals(existing) || text.includes("\0")) return null;
  const lines = text.split(/(?<=\n)/);
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  let match: number | undefined;
  for (const [index, line] of lines.entries()) {
    const value = line.trim();
    if (value === "" || value.startsWith("#")) continue;
    // Leave duplicate assignments and multiline values to the local editor.
    const binding =
      /^(?:export[ \t]+)?([a-zA-Z_][a-zA-Z_0-9]*)[ \t]*=[ \t]*(?:"[^"]*"|'[^']*'|[^"'\x60#]*)(?:#.*)?$/.exec(
        value,
      );
    if (!binding) return null;
    if (binding[1] !== "MISTRAL_API_KEY") continue;
    if (match !== undefined) return null;
    if (
      !mistralLogin(existing) &&
      !/^(?:export\s+)?MISTRAL_API_KEY\s*=\s*(?:""|'')?\s*(?:#.*)?$/.test(value)
    ) {
      return null;
    }
    match = index;
  }
  const next = login === null ? "" : Buffer.from(login).toString("utf8").trimEnd() + eol;
  if (match === undefined)
    return Buffer.from(text + (text && !text.endsWith("\n") ? eol : "") + next);
  const line = lines[match]!;
  const comment = line.indexOf("#");
  lines[match] = next + (comment < 0 ? "" : line.slice(comment));
  return Buffer.from(lines.join(""));
};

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
  if (driver === "devin" && name === "credentials.toml") {
    for (const line of text.split("\n")) {
      const match = /^\s*([a-z_]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)')/.exec(line);
      if (
        match !== null &&
        match[1] === "windsurf_api_key" &&
        (match[2] ?? match[3] ?? "").trim().length > 0
      ) {
        return true;
      }
    }
    return false;
  }
  if (driver === "mistral" && name === ".env") return mistralLogin(bytes) !== null;
  if (name.endsWith(".json")) {
    const parsed = parseJsonObject(bytes);
    return parsed !== null && Object.keys(parsed).length > 0;
  }
  return true;
};

/** Where a credential this machine took from a peer was written, so only that one is ever removed. */
const SyncedCredentialLocation = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("file"),
    path: Schema.String,
    field: Schema.optionalKey(Schema.Literal("MISTRAL_API_KEY")),
  }),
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
  (a.kind === "file" && b.kind === "file" && a.path === b.path && a.field === b.field) ||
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
  /** Bytes still as a lower-ranked home wrote them give way to any copy from a higher one. */
  readonly yieldSynced?: boolean | undefined;
}): number =>
  input.record !== undefined && input.record.digest === input.digest
    ? input.yieldSynced === true
      ? 0
      : input.record.updatedAtMs
    : (input.changedAtMs ?? 0);

// A Vibe .env mtime describes every setting in the file. The cache records
// when each credential digest is known to have changed; it never stores the value.
const CredentialKeyTimestamp = Schema.Struct({
  digest: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
  updatedAtMs: Schema.Number,
});
const CredentialKeyTimestampCache = Schema.Struct({
  version: Schema.Literal(1),
  entries: Schema.Record(Schema.String, CredentialKeyTimestamp),
});
type CredentialKeyTimestampCache = typeof CredentialKeyTimestampCache.Type;
const decodeCredentialKeyTimestampCache = Schema.decodeUnknownOption(
  Schema.fromJsonString(CredentialKeyTimestampCache),
);

const credentialKeyTimestampFile = (paths: ProviderSyncPaths): string | undefined =>
  paths.stateDir !== undefined && paths.stateDir.length > 0 && NodePath.isAbsolute(paths.stateDir)
    ? NodePath.join(paths.stateDir, "provider-credential-key-times.json")
    : undefined;

const mistralKeyTimestampCacheKey = (path: string): string =>
  credentialDigest(Buffer.from(JSON.stringify(["mistral", path, "MISTRAL_API_KEY"])));

const readCredentialKeyTimestamps = (
  file: string | undefined,
  fs: ProviderCredentialFs,
): CredentialKeyTimestampCache["entries"] => {
  if (file === undefined) return {};
  let read: ProviderCredentialFileRead;
  try {
    read = fs.readFile(file);
  } catch {
    return {};
  }
  if (read.status !== "present") return {};
  const decoded = decodeCredentialKeyTimestampCache(Buffer.from(read.bytes).toString("utf8"));
  return Option.isSome(decoded) ? decoded.value.entries : {};
};

const rememberMistralKeyTimestamp = (input: {
  readonly paths: ProviderSyncPaths;
  readonly fs: ProviderCredentialFs;
  readonly path: string;
  readonly digest: string;
  readonly updatedAtMs: number;
}): void => {
  const file = credentialKeyTimestampFile(input.paths);
  if (file === undefined) return;
  const entries = readCredentialKeyTimestamps(file, input.fs);
  const key = mistralKeyTimestampCacheKey(input.path);
  const existing = entries[key];
  if (existing?.digest === input.digest && existing.updatedAtMs >= input.updatedAtMs) return;
  try {
    input.fs.writeFile0600(
      file,
      Buffer.from(
        JSON.stringify({
          version: 1,
          entries: {
            ...entries,
            [key]: { digest: input.digest, updatedAtMs: input.updatedAtMs },
          },
        }),
        "utf8",
      ),
    );
  } catch {
    // A cache failure must not reject the credential itself.
  }
};

const trackedFileCredentialChangedAtMs = (input: {
  readonly paths: ProviderSyncPaths;
  readonly fs: ProviderCredentialFs;
  readonly path: string;
  readonly digest: string;
  readonly changedAtMs: number | null;
  readonly record: SyncedCredentialRecord | undefined;
}): number => {
  const cached = readCredentialKeyTimestamps(credentialKeyTimestampFile(input.paths), input.fs)[
    mistralKeyTimestampCacheKey(input.path)
  ];
  const remember = (updatedAtMs: number) => {
    rememberMistralKeyTimestamp({
      paths: input.paths,
      fs: input.fs,
      path: input.path,
      digest: input.digest,
      updatedAtMs,
    });
    return updatedAtMs;
  };
  const rememberObservedChange = () =>
    input.changedAtMs === null ? 0 : remember(input.changedAtMs);
  if (cached !== undefined) {
    if (cached.digest !== input.digest) return rememberObservedChange();
    const provenance = input.record?.digest === input.digest ? input.record.updatedAtMs : 0;
    return remember(Math.max(cached.updatedAtMs, provenance));
  }
  if (input.record?.digest === input.digest) return remember(input.record.updatedAtMs);
  return rememberObservedChange();
};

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
 * mtime, a Keychain item's modification date, the time a peer sent it, or a
 * tracked per-key time for a credential embedded in a shared settings file.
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
    const read = fs.readFile(absolute);
    if (
      read.status !== "present" ||
      !isUsableCredential(entry.driver, spec.relativePath, read.bytes)
    )
      continue;
    const bytes =
      entry.driver === "mistral" && spec.relativePath === ".env"
        ? mistralLogin(read.bytes)
        : read.bytes;
    if (!bytes) continue;
    const changedAtMs = fs.mtimeMs(absolute);
    const updatedAtMs =
      entry.driver === "mistral" && spec.relativePath === ".env"
        ? trackedFileCredentialChangedAtMs({
            paths,
            fs,
            path: absolute,
            digest: credentialDigest(bytes),
            changedAtMs,
            record: findSyncedRecord(synced, {
              kind: "file",
              path: absolute,
              field: "MISTRAL_API_KEY",
            }),
          })
        : (changedAtMs ?? 0);
    files.push({
      relativePath: spec.relativePath,
      bytesBase64: Buffer.from(bytes).toString("base64"),
      updatedAtMs: Math.floor(updatedAtMs),
    });
  }
  const keychainEntries: ProviderSyncDriverCredentials["keychain"][number][] = [];
  if (paths.platform === "darwin") {
    for (const spec of entry.keychain) {
      const account = keychainAccount(spec.account, paths);
      const read = keychain.read(spec.service, account);
      if (read.status !== "found") continue;
      const { item } = read;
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
  /** Already-held items verified identical to what was offered. */
  readonly unchanged: ReadonlyArray<string>;
  /** Provenance records for those identical items: byte equality is ownership evidence. */
  readonly unchangedRecords: ReadonlyArray<SyncedCredentialRecord>;
  readonly appliedKeychain: ReadonlyArray<string>;
  /** Keychain items the Keychain itself refused to read or write; also listed in `rejectedFiles`. */
  readonly rejectedKeychain: ReadonlyArray<string>;
  /** Items overwritten although a newer local one existed, because it was another account. */
  readonly replacedLocal: ReadonlyArray<string>;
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
  readonly yieldSynced?: boolean;
  /**
   * The receiver is signed in as a different account than the sender. The
   * sender's account wins, so a newer local credential is replaced rather than
   * kept. Unusable incoming bytes are still refused.
   */
  readonly replaceLocal?: boolean;
}): ApplyCredentialsOutcome => {
  const appliedFiles: Array<string> = [];
  const skippedNewerLocalFiles: Array<string> = [];
  const rejectedFiles: Array<string> = [];
  const unchanged: Array<string> = [];
  const unchangedRecords: Array<SyncedCredentialRecord> = [];
  const appliedKeychain: Array<string> = [];
  const rejectedKeychain: Array<string> = [];
  const replacedLocal: Array<string> = [];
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
    const existingRead = input.fs.readFile(absolute);
    if (existingRead.status === "unreadable") {
      rejectedFiles.push(absolute);
      return;
    }
    const existing = existingRead.status === "present" ? existingRead.bytes : null;
    const isMistral = input.entry.driver === "mistral" && name === ".env";
    const incoming = isMistral ? mistralLogin(bytes) : bytes;
    if (!incoming) {
      rejectedFiles.push(absolute);
      return;
    }
    const local = isMistral && existing ? mistralLogin(existing) : existing;
    const location: SyncedCredentialLocation = isMistral
      ? { kind: "file", path: absolute, field: "MISTRAL_API_KEY" }
      : { kind: "file", path: absolute };
    const digest = credentialDigest(incoming);
    const localDigest = local === null ? null : credentialDigest(local);
    const fileChangedAtMs = input.fs.mtimeMs(absolute);
    const record = findSyncedRecord(input.synced, location);
    const localChangedAtMs =
      localDigest !== null && input.yieldSynced === true && record?.digest === localDigest
        ? 0
        : localDigest !== null && isMistral
          ? trackedFileCredentialChangedAtMs({
              paths: input.paths,
              fs: input.fs,
              path: absolute,
              digest: localDigest,
              changedAtMs: fileChangedAtMs,
              record: findSyncedRecord(input.synced, location),
            })
          : (fileChangedAtMs ?? 0);
    const decision = shouldApplyIncomingCredential({
      local: localDigest === null ? null : { digest: localDigest, changedAtMs: localChangedAtMs },
      incoming: {
        digest,
        updatedAtMs,
        usable: isUsableCredential(input.entry.driver, name, incoming),
      },
    });
    const applied = decision === "local-newer" && input.replaceLocal === true ? "apply" : decision;
    if (applied === "unusable") {
      rejectedFiles.push(absolute);
      return;
    }
    if (applied === "local-newer") {
      skippedNewerLocalFiles.push(absolute);
      return;
    }
    if (applied === "same") {
      unchanged.push(absolute);
      unchangedRecords.push({ location, digest, updatedAtMs });
      return;
    }
    if (decision === "local-newer") replacedLocal.push(absolute);
    const contents = isMistral
      ? editMistralLogin(existing ?? new Uint8Array(), incoming)
      : incoming;
    if (!contents) {
      rejectedFiles.push(absolute);
      return;
    }
    try {
      input.fs.writeFile0600(absolute, contents);
      input.fs.setMtimeMs(absolute, updatedAtMs);
    } catch {
      rejectedFiles.push(absolute);
      return;
    }
    if (isMistral) {
      rememberMistralKeyTimestamp({
        paths: input.paths,
        fs: input.fs,
        path: absolute,
        digest,
        updatedAtMs,
      });
    }
    appliedFiles.push(absolute);
    written.push({ location, digest, updatedAtMs });
  };

  const applyKeychainItem = (
    spec: ProviderSyncKeychainEntry,
    account: string,
    bytes: Uint8Array,
    updatedAtMs: number,
  ): void => {
    const key = `${spec.service}:${account}`;
    const location = { kind: "keychain" as const, service: spec.service, account };
    const existingRead = input.keychain.read(spec.service, account);
    if (existingRead.status === "error") {
      rejectedFiles.push(key);
      rejectedKeychain.push(key);
      return;
    }
    const existing = existingRead.status === "found" ? existingRead.item : null;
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
                yieldSynced: input.yieldSynced,
              }),
            },
      incoming: {
        digest,
        updatedAtMs,
        usable: isUsableCredential(input.entry.driver, spec.service, bytes),
      },
    });
    const applied = decision === "local-newer" && input.replaceLocal === true ? "apply" : decision;
    if (applied === "unusable") rejectedFiles.push(key);
    if (applied === "local-newer") skippedNewerLocalFiles.push(key);
    if (applied === "same") {
      unchanged.push(key);
      unchangedRecords.push({ location, digest, updatedAtMs });
    }
    if (applied !== "apply") return;
    if (decision === "local-newer") replacedLocal.push(key);
    if (input.keychain.write(spec.service, account, Buffer.from(bytes).toString("utf8"))) {
      appliedKeychain.push(key);
      written.push({ location, digest, updatedAtMs });
    } else {
      rejectedFiles.push(key);
      rejectedKeychain.push(key);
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
    } else {
      rejectedFiles.push(`${item.service}:${item.account}`);
    }
  }

  return {
    appliedFiles,
    skippedNewerLocalFiles,
    rejectedFiles,
    unchanged,
    unchangedRecords,
    appliedKeychain,
    rejectedKeychain,
    replacedLocal,
    written,
  };
};

export type SyncedCredentialRemovalOutcome = "removed" | "not-matching" | "failed";

export interface SyncedCredentialRemoval {
  readonly record: SyncedCredentialRecord;
  readonly outcome: SyncedCredentialRemovalOutcome;
}

/**
 * Removes credentials a peer sent, and only while they still hold the bytes
 * it sent: a sign-in made here since is the user's own and stays. A host
 * removal failure is reported per record; it must not become a request defect.
 * Secret-store records are left to the caller, which owns that store.
 */
export const removeSyncedCredentialsDetailed = (input: {
  readonly records: ReadonlyArray<SyncedCredentialRecord>;
  readonly fs: ProviderCredentialFs;
  readonly keychain: KeychainAccess;
}): ReadonlyArray<SyncedCredentialRemoval> => {
  const removals: Array<SyncedCredentialRemoval> = [];
  for (const record of input.records) {
    const { location } = record;
    if (location.kind === "file") {
      let current: ProviderCredentialFileRead;
      try {
        current = input.fs.readFile(location.path);
      } catch {
        removals.push({ record, outcome: "failed" });
        continue;
      }
      if (current.status === "unreadable") {
        removals.push({ record, outcome: "failed" });
        continue;
      }
      const existing = current.status === "present" ? current.bytes : null;
      const tracked = location.field && existing ? mistralLogin(existing) : existing;
      if (!existing || !tracked || credentialDigest(tracked) !== record.digest) {
        removals.push({ record, outcome: "not-matching" });
        continue;
      }
      try {
        const rest =
          location.field || NodePath.basename(location.path) === ".env"
            ? editMistralLogin(existing, null)
            : new Uint8Array();
        if (!rest) {
          removals.push({ record, outcome: "failed" });
          continue;
        }
        if (rest.length) input.fs.writeFile0600(location.path, rest);
        else input.fs.removeFile(location.path);
        removals.push({ record, outcome: "removed" });
      } catch {
        removals.push({ record, outcome: "failed" });
      }
    } else if (location.kind === "keychain") {
      let current: KeychainReadResult;
      try {
        current = input.keychain.read(location.service, location.account);
      } catch {
        removals.push({ record, outcome: "failed" });
        continue;
      }
      if (current.status === "error") {
        removals.push({ record, outcome: "failed" });
        continue;
      }
      if (
        current.status !== "found" ||
        credentialDigest(Buffer.from(current.item.value, "utf8")) !== record.digest
      ) {
        removals.push({ record, outcome: "not-matching" });
        continue;
      }
      let removed = false;
      try {
        removed = input.keychain.remove(location.service, location.account);
      } catch {
        removed = false;
      }
      removals.push({ record, outcome: removed ? "removed" : "failed" });
    }
  }
  return removals;
};

export const removeSyncedCredentials = (input: {
  readonly records: ReadonlyArray<SyncedCredentialRecord>;
  readonly fs: ProviderCredentialFs;
  readonly keychain: KeychainAccess;
}): ReadonlyArray<string> =>
  removeSyncedCredentialsDetailed(input).flatMap(({ record, outcome }) => {
    if (outcome !== "removed") return [];
    const { location } = record;
    return [
      location.kind === "file"
        ? location.path
        : location.kind === "keychain"
          ? `${location.service}:${location.account}`
          : location.name,
    ];
  });

const ProviderSyncProvenanceEntry = Schema.Struct({
  sourceEnvironmentId: Schema.String,
  sourceLabel: Schema.String,
  syncedAtMs: Schema.Number,
  /** The link session the sender pushed over; once it ends and no link remains, the sender is gone. */
  senderSessionId: Schema.optionalKey(Schema.String),
  synced: Schema.Array(SyncedCredentialRecord),
  /** The sender's account digest, so a backup home can prove it holds the same account. */
  accountKey: Schema.optionalKey(Schema.String),
  /** A worker can retire a backup mid-outage, before the main home takes its copy back. */
  stoodInFor: Schema.optionalKey(Schema.Array(Schema.String)),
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

const refusalHash = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
const decodeRefusals = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Array(Schema.Union([refusalHash, Schema.Tuple([refusalHash, refusalHash])])),
  ),
);

// A plain refusal needs a consent check. A newer local sign-in also blocks the
// identical automatic offer. Ignore timestamps and display changes in that comparison.
export const makeProviderRefusalLedger = (stateDir: string, fs: ProviderCredentialFs) => {
  const file = NodePath.join(stateDir, "provider-sync-refusals.json");
  const stored = fs.readFile(file);
  const keys =
    stored.status === "present"
      ? decodeRefusals(Buffer.from(stored.bytes).toString("utf8"))
      : stored.status === "missing"
        ? Option.some([])
        : Option.none();
  const refused = new Map<string, string | null>();
  if (Option.isSome(keys)) {
    for (const item of keys.value) {
      if (typeof item === "string") refused.set(item, null);
      else refused.set(item[0], item[1]);
    }
  }
  let probeAll = Option.isNone(keys);
  const digest = (destination: string, account: string) =>
    credentialDigest(Buffer.from(JSON.stringify([destination, account])));
  const offerHash = (id: string, provider: ProviderSyncDriverCredentials) =>
    credentialDigest(
      Buffer.from(
        JSON.stringify([
          id,
          provider.files
            .map((item) => JSON.stringify([item.relativePath, item.bytesBase64]))
            .toSorted(),
          provider.keychain
            .map((item) => JSON.stringify([item.service, item.account, item.valueBase64]))
            .toSorted(),
        ]),
      ),
    );
  return {
    has: (destination: string, account: string) =>
      probeAll || refused.has(digest(destination, account)),
    blocksAutomaticOffer: (
      destination: string,
      account: string,
      provider: ProviderSyncDriverCredentials,
    ) => {
      if (probeAll) return true;
      const id = digest(destination, account);
      const previous = refused.get(id);
      return previous != null && previous === offerHash(id, provider);
    },
    record: (
      destination: string,
      declined: readonly string[],
      delivered: readonly string[],
      kept?: ReadonlyMap<string, ProviderSyncDriverCredentials>,
    ) => {
      let changed = false;
      for (const account of declined) {
        const id = digest(destination, account);
        const provider = kept?.get(account);
        const value = provider ? offerHash(id, provider) : (refused.get(id) ?? null);
        if (refused.get(id) !== value) {
          refused.set(id, value);
          changed = true;
        }
      }
      for (const account of delivered) {
        if (refused.delete(digest(destination, account))) changed = true;
      }
      if (!changed || probeAll) return true;
      try {
        const rows = Array.from(refused, ([id, value]) => (value === null ? id : [id, value]));
        fs.writeFile0600(file, Buffer.from(JSON.stringify(rows)));
        return true;
      } catch {
        probeAll = true;
        return false;
      }
    },
  };
};

/**
 * Each digest covers one exact account, including its instance id. A new link or an explicit
 * opt-in needs a full delivery, while a settings save must not resend unrelated sign-ins.
 */
export const makeProviderPushLedger = () => {
  const pushed = new Map<string, ReadonlySet<string>>();
  return {
    prepare: (
      link: { readonly environmentId: string; readonly linkedAt: unknown },
      providers: ReadonlyArray<ProviderSyncDriverCredentials>,
    ) => {
      const key = `${link.environmentId}|${String(link.linkedAt)}`;
      const previous = pushed.get(key);
      const next = new Set<string>();
      const changed = new Set<ProviderSyncDriverCredentials>();
      for (const provider of providers) {
        const digest = credentialDigest(Buffer.from(JSON.stringify(provider), "utf8"));
        next.add(digest);
        if (!previous?.has(digest)) changed.add(provider);
      }
      return { changed, record: () => pushed.set(key, next) };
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
