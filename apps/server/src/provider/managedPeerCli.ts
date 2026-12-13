// oxlint-disable effecttsgo/node-builtin-import -- Effect has no incremental digest or atomic link.
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";

/** Fail-closed managed install of a missing Muse/Devin CLI (see tests for target layouts). */
export type ManagedPeerCliDriver = "muse" | "devin";

export class ManagedPeerCliError extends Schema.TaggedError<ManagedPeerCliError>()(
  "ManagedPeerCliError",
  { operation: Schema.String, detail: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message() {
    return this.detail;
  }
}

const cliError = (operation: string, detail: string, cause?: unknown) =>
  new ManagedPeerCliError({ operation, detail, ...(cause === undefined ? {} : { cause }) });
const isCliError = Schema.is(ManagedPeerCliError);
const wrapFailure = (operation: string, detail: string) => (cause: unknown) =>
  isCliError(cause) ? cause : cliError(operation, detail, cause);

const MUSE_CHANNEL_URL = "https://api.meta.ai/muse-code/channels/muse-stable";
const museManifestUrl = (version: string) =>
  `https://lookaside.facebook.com/lookaside/muse/download/?channel=muse&version=${version}&file=manifest.json`;
const DEVIN_MANIFEST_URL = "https://static.devin.ai/cli/current/manifest.json";
const MANIFEST_MAX_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_DOWNLOAD_BYTES = 1024 * 1024 * 1024;
const MAX_DOWNLOAD_BYTES_CEILING = 2 * 1024 * 1024 * 1024;
const MAX_TAR_ENTRIES = 10_000;
const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[A-Za-z0-9][A-Za-z0-9.-]*)?$/u;
const SHA256_PATTERN = /^[a-f0-9]{64}$/u;

const managedPeerCliBinaryName = (driver: ManagedPeerCliDriver): string =>
  driver === "muse" ? "muse" : "devin";

const PLATFORM_KEYS: Readonly<Record<ManagedPeerCliDriver, Readonly<Record<string, string>>>> = {
  muse: {
    "linux-x64": "x86_linux",
    "linux-arm64": "aarch64_linux",
    "darwin-x64": "x86_macos",
    "darwin-arm64": "aarch64_macos",
  },
  devin: {
    "linux-x64": "x86_64-unknown-linux",
    "linux-arm64": "aarch64-unknown-linux",
    "darwin-x64": "x86_64-apple-darwin",
    "darwin-arm64": "aarch64-apple-darwin",
  },
};

export const managedPeerCliPlatformKey = (
  driver: ManagedPeerCliDriver,
  platform: string,
  arch: string,
): string | null => PLATFORM_KEYS[driver][`${platform}-${arch}`] ?? null;

export interface ManagedPeerCliArtifact {
  readonly driver: ManagedPeerCliDriver;
  readonly version: string;
  readonly platformKey: string;
  readonly url: string;
  readonly sha256: string;
  readonly sizeBytes: number | null;
  readonly manifestUrl: string;
}

export const managedPeerCliTargetPath = (input: {
  readonly baseDir: string;
  readonly driver: ManagedPeerCliDriver;
  readonly version: string;
  readonly platformKey: string;
}): string => {
  const segments = [input.baseDir, "tools", input.driver, input.version];
  if (input.driver === "devin") segments.push(input.platformKey, "bin");
  return [...segments, managedPeerCliBinaryName(input.driver)].join("/");
};

const ArtifactFields = Schema.Struct({
  url: Schema.String,
  checksum: Schema.optional(Schema.String),
  sha256: Schema.optional(Schema.String),
  size: Schema.optional(Schema.Number),
});
const Manifest = Schema.Struct({
  version: Schema.String,
  checksum_algorithm: Schema.optional(Schema.String),
  artifacts: Schema.optional(Schema.Record(Schema.String, ArtifactFields)),
  platforms: Schema.optional(Schema.Record(Schema.String, ArtifactFields)),
});
const decodeManifest = Schema.decodeUnknownOption(Schema.fromJsonString(Manifest));
const decodeMuseChannel = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      channel: Schema.Literal("muse-stable"),
      state: Schema.Literal("public"),
      version: Schema.String,
      manifest_url: Schema.String,
    }),
  ),
);

const museArtifactUrlOk = (raw: string, version: string, platformKey: string): boolean => {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  return (
    url.protocol === "https:" &&
    url.hostname === "lookaside.facebook.com" &&
    url.username === "" &&
    url.password === "" &&
    (url.port === "" || url.port === "443") &&
    url.pathname === "/lookaside/muse/download/" &&
    url.hash === "" &&
    [...url.searchParams.entries()].length === 3 &&
    url.searchParams.get("channel") === "muse" &&
    url.searchParams.get("version") === version &&
    url.searchParams.get("file") === `muse-${platformKey.replaceAll("_", "-")}`
  );
};

export const resolveManagedPeerCliArtifact = (
  driver: ManagedPeerCliDriver,
  platform: string,
  arch: string,
  manifestText: string,
): ManagedPeerCliArtifact | null => {
  const platformKey = managedPeerCliPlatformKey(driver, platform, arch);
  if (platformKey === null) return null;
  const manifest = decodeManifest(manifestText);
  if (Option.isNone(manifest) || !VERSION_PATTERN.test(manifest.value.version)) return null;
  const { version } = manifest.value;
  if (driver === "muse") {
    if (manifest.value.checksum_algorithm !== "sha256") return null;
    const artifact = manifest.value.artifacts?.[platformKey];
    const sha256 = artifact?.checksum ?? "";
    const size = artifact?.size;
    if (
      artifact === undefined ||
      !SHA256_PATTERN.test(sha256) ||
      size === undefined ||
      !Number.isSafeInteger(size) ||
      size <= 0 ||
      size > DEFAULT_MAX_DOWNLOAD_BYTES ||
      !museArtifactUrlOk(artifact.url, version, platformKey)
    )
      return null;
    return {
      driver,
      version,
      platformKey,
      url: artifact.url,
      sha256,
      sizeBytes: size,
      manifestUrl: museManifestUrl(version),
    };
  }
  const artifact = manifest.value.platforms?.[platformKey];
  const sha256 = artifact?.sha256 ?? "";
  const url = `https://static.devin.ai/cli/${version}/devin-${version}-${platformKey}.tar.gz`;
  if (artifact === undefined || !SHA256_PATTERN.test(sha256) || artifact.url !== url) return null;
  return {
    driver,
    version,
    platformKey,
    url,
    sha256,
    sizeBytes: null,
    manifestUrl: DEVIN_MANIFEST_URL,
  };
};

export interface ManagedPeerCliTarEntry {
  readonly name: string;
  readonly type: "file" | "dir" | "other";
}

const tarMemberCandidate = (
  entries: ReadonlyArray<ManagedPeerCliTarEntry>,
  binaryName: string,
): { readonly extractName: string; readonly stagedPath: string } | null => {
  if (entries.length === 0 || entries.length > MAX_TAR_ENTRIES) return null;
  const files: Array<{ readonly extractName: string; readonly stagedPath: string }> = [];
  for (const entry of entries) {
    if (entry.type !== "file" && entry.type !== "dir") return null;
    let name = entry.name;
    while (name.startsWith("./")) name = name.slice(2);
    if (entry.type === "dir") name = name.replace(/\/$/u, "");
    if (entry.type === "dir" && (name === "" || name === ".")) continue;
    const parts = name.split("/");
    if (
      name.length === 0 ||
      name.startsWith("/") ||
      name.startsWith("-") ||
      name.includes("\\") ||
      name.includes("\0") ||
      parts.some((part) => part === "" || part === "." || part === ".." || part.includes(":"))
    )
      return null;
    if (entry.type === "file" && parts.at(-1) === binaryName) {
      files.push({ extractName: entry.name, stagedPath: name });
    }
  }
  return files.length === 1 ? (files[0] ?? null) : null;
};

export const managedPeerCliTarMember = (
  entries: ReadonlyArray<ManagedPeerCliTarEntry>,
  binaryName: string,
): string | null => tarMemberCandidate(entries, binaryName)?.stagedPath ?? null;

export interface ManagedPeerCliOptions {
  readonly driver: ManagedPeerCliDriver;
  readonly baseDir: string;
  readonly platform?: string;
  readonly arch?: string;
  readonly maxDownloadBytes?: number;
  readonly verifyInstalled?: (
    executablePath: string,
    version: string,
  ) => Effect.Effect<boolean, ManagedPeerCliError>;
  readonly listTarGz?: (
    archivePath: string,
  ) => Effect.Effect<ReadonlyArray<ManagedPeerCliTarEntry>, ManagedPeerCliError>;
  readonly extractTarMember?: (
    archivePath: string,
    destDir: string,
    member: string,
  ) => Effect.Effect<void, ManagedPeerCliError>;
}

type Requirements =
  | HttpClient.HttpClient
  | FileSystem.FileSystem
  | Path.Path
  | ChildProcessSpawner.ChildProcessSpawner;

const isSymlink = Effect.fn("ManagedPeerCli.isSymlink")(function* (candidate: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.readLink(candidate).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );
});

const assertRealParents = Effect.fn("ManagedPeerCli.assertRealParents")(function* (
  dirs: ReadonlyArray<string>,
) {
  for (const dir of dirs) {
    if (yield* isSymlink(dir)) {
      return yield* cliError("install", "A managed peer CLI directory is a symbolic link.");
    }
  }
});

const fetchManifestText = Effect.fn("ManagedPeerCli.fetchManifest")(function* (url: string) {
  const http = yield* HttpClient.HttpClient;
  const response = yield* http
    .execute(HttpClientRequest.get(url))
    .pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.mapError(wrapFailure("manifest", "Could not fetch the provider manifest.")),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    );
  let bytes = 0;
  const chunks = yield* response.stream.pipe(
    Stream.tap((chunk) =>
      Effect.gen(function* () {
        bytes += chunk.byteLength;
        if (bytes > MANIFEST_MAX_BYTES) {
          return yield* cliError("manifest", "The provider manifest is oversized.");
        }
      }),
    ),
    Stream.runCollect,
    Effect.mapError(wrapFailure("manifest", "Could not read the provider manifest.")),
  );
  return Buffer.concat(
    chunks.map((chunk) => Buffer.from(chunk)),
    bytes,
  ).toString("utf8");
});

const fetchRelease = Effect.fn("ManagedPeerCli.fetchRelease")(function* (
  driver: ManagedPeerCliDriver,
  platform: string,
  arch: string,
) {
  if (driver === "devin") {
    return resolveManagedPeerCliArtifact(
      driver,
      platform,
      arch,
      yield* fetchManifestText(DEVIN_MANIFEST_URL),
    );
  }
  const channel = decodeMuseChannel(yield* fetchManifestText(MUSE_CHANNEL_URL));
  if (Option.isNone(channel) || !VERSION_PATTERN.test(channel.value.version)) return null;
  const manifestUrl = museManifestUrl(channel.value.version);
  if (channel.value.manifest_url !== manifestUrl) return null;
  const artifact = resolveManagedPeerCliArtifact(
    driver,
    platform,
    arch,
    yield* fetchManifestText(manifestUrl),
  );
  return artifact?.version === channel.value.version ? artifact : null;
});

const downloadArtifact = Effect.fn("ManagedPeerCli.download")(function* (input: {
  readonly url: string;
  readonly dest: string;
  readonly sha256: string;
  readonly sizeBytes: number | null;
  readonly cap: number;
}) {
  const fs = yield* FileSystem.FileSystem;
  const http = yield* HttpClient.HttpClient;
  const response = yield* http
    .execute(HttpClientRequest.get(input.url))
    .pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.mapError(wrapFailure("download", "The provider CLI download failed.")),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    );
  const hash = NodeCrypto.createHash("sha256");
  let downloaded = 0;
  yield* response.stream.pipe(
    Stream.tap((chunk) =>
      Effect.gen(function* () {
        downloaded += chunk.byteLength;
        if (downloaded > input.cap) {
          return yield* cliError(
            "download",
            "The provider CLI download exceeded the expected size.",
          );
        }
        hash.update(chunk);
      }),
    ),
    Stream.run(fs.sink(input.dest, { flag: "wx", mode: 0o600 })),
    Effect.timeout("15 minutes"),
    Effect.mapError(wrapFailure("download", "The provider CLI download was interrupted.")),
  );
  if (
    (input.sizeBytes !== null && downloaded !== input.sizeBytes) ||
    hash.digest("hex") !== input.sha256
  ) {
    return yield* cliError(
      "download",
      "The provider CLI download failed its size or SHA-256 check. Nothing was installed.",
    );
  }
});

const runTar = Effect.fn("ManagedPeerCli.runTar")(function* (args: ReadonlyArray<string>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(ChildProcess.make("tar", [...args]));
  const [output, , exitCode] = yield* Effect.all(
    [
      child.stdout.pipe(Stream.decodeText(), Stream.mkString),
      Stream.runDrain(child.stderr),
      child.exitCode,
    ],
    { concurrency: "unbounded" },
  );
  if (exitCode !== 0)
    return yield* cliError("extract", "Could not unpack the provider CLI archive.");
  return output;
}, Effect.scoped);

const listTarGzDefault = Effect.fn("ManagedPeerCli.listTarGz")(function* (archive: string) {
  const names = (yield* runTar(["-tzf", archive])).replace(/\n$/u, "").split("\n");
  const types = (yield* runTar(["-tvzf", archive])).replace(/\n$/u, "").split("\n");
  if (names.length !== types.length) {
    return yield* cliError("extract", "The provider CLI archive listing is inconsistent.");
  }
  return names.map((name, index) => ({
    name,
    type: (types[index]?.[0] === "d"
      ? "dir"
      : types[index]?.[0] === "-"
        ? "file"
        : "other") as ManagedPeerCliTarEntry["type"],
  }));
});

const extractTarMemberDefault = Effect.fn("ManagedPeerCli.extractTarMember")(function* (input: {
  readonly archive: string;
  readonly destDir: string;
  readonly member: string;
}) {
  yield* runTar(["-xzf", input.archive, "-C", input.destDir, "--no-same-owner", input.member]);
});

const stageBinary = Effect.fn("ManagedPeerCli.stageBinary")(function* (input: {
  readonly driver: ManagedPeerCliDriver;
  readonly staging: string;
  readonly archivePath: string;
  readonly binaryName: string;
  readonly listTarGz?: ManagedPeerCliOptions["listTarGz"];
  readonly extractTarMember?: ManagedPeerCliOptions["extractTarMember"];
}) {
  if (input.driver === "muse") return input.archivePath;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const entries = yield* (input.listTarGz ?? listTarGzDefault)(input.archivePath);
  const candidate = tarMemberCandidate(entries, input.binaryName);
  if (candidate === null) {
    return yield* cliError(
      "extract",
      "The provider CLI archive does not contain exactly the expected binary.",
    );
  }
  const runtimeDir = path.join(input.staging, "runtime");
  yield* fs.makeDirectory(runtimeDir);
  yield* (
    input.extractTarMember ??
    ((archive: string, destDir: string, member: string) =>
      extractTarMemberDefault({ archive, destDir, member }))
  )(input.archivePath, runtimeDir, candidate.extractName);
  return path.join(runtimeDir, candidate.stagedPath);
});

const publishBinary = Effect.fn("ManagedPeerCli.publish")(function* (input: {
  readonly stagedBinary: string;
  readonly targetPath: string;
  readonly targetDir: string;
  readonly parents: ReadonlyArray<string>;
  readonly version: string;
  readonly verifyInstalled?: ManagedPeerCliOptions["verifyInstalled"];
}) {
  const fs = yield* FileSystem.FileSystem;
  yield* assertRealParents(input.parents);
  yield* fs.makeDirectory(input.targetDir, { recursive: true });
  yield* assertRealParents([...input.parents, input.targetDir]);
  if (yield* isSymlink(input.stagedBinary)) {
    return yield* cliError("verify", "The staged provider CLI is a symbolic link.");
  }
  const stagedStat = yield* Effect.tryPromise({
    try: () => NodeFSP.stat(input.stagedBinary),
    catch: (cause) => cliError("verify", "The staged provider CLI is missing.", cause),
  });
  if (
    !stagedStat.isFile() ||
    stagedStat.size === 0 ||
    stagedStat.size > DEFAULT_MAX_DOWNLOAD_BYTES
  ) {
    return yield* cliError("verify", "The staged provider CLI has an unexpected size.");
  }
  yield* fs.chmod(input.stagedBinary, 0o755);
  const identity = `${stagedStat.dev}:${stagedStat.ino}`;

  const publish = Effect.gen(function* () {
    yield* Effect.tryPromise({
      try: () => NodeFSP.link(input.stagedBinary, input.targetPath),
      catch: (cause) =>
        cliError(
          "install",
          (cause as { code?: unknown })?.code === "EEXIST"
            ? "The managed peer CLI target already exists. Refusing to overwrite it."
            : "Could not publish the provider CLI.",
          cause,
        ),
    });
    yield* Effect.tryPromise({
      try: () => NodeFSP.unlink(input.stagedBinary),
      catch: wrapFailure("install", "Could not unlink staged provider CLI."),
    }).pipe(Effect.ignore);
    const verified = yield* Effect.gen(function* () {
      if (yield* isSymlink(input.targetPath)) return false;
      const info = yield* fs.stat(input.targetPath).pipe(Effect.option);
      if (
        Option.isNone(info) ||
        info.value.type !== "File" ||
        Number(info.value.size) !== stagedStat.size ||
        (info.value.mode & 0o111) === 0
      )
        return false;
      const published = yield* Effect.tryPromise({
        try: () => NodeFSP.stat(input.targetPath),
        catch: wrapFailure("verify", "Could not stat published provider CLI."),
      }).pipe(Effect.option);
      if (
        Option.isNone(published) ||
        `${published.value.dev}:${published.value.ino}` !== identity
      ) {
        return false;
      }
      if (input.verifyInstalled === undefined) return true;
      return yield* input.verifyInstalled(input.targetPath, input.version);
    }).pipe(Effect.orElseSucceed(() => false));
    if (!verified) {
      const current = yield* Effect.tryPromise({
        try: () => NodeFSP.stat(input.targetPath),
        catch: wrapFailure("verify", "Could not stat for cleanup provider CLI."),
      }).pipe(Effect.option);
      if (Option.isSome(current) && `${current.value.dev}:${current.value.ino}` === identity) {
        yield* Effect.tryPromise({
          try: () => NodeFSP.unlink(input.targetPath),
          catch: wrapFailure("verify", "Could not unlink published provider CLI."),
        }).pipe(Effect.ignore);
      }
      return yield* cliError(
        "verify",
        "The installed provider CLI failed verification. Nothing was enabled.",
      );
    }
    return true;
  });
  return yield* Effect.uninterruptible(publish);
});

export const installManagedPeerCli = Effect.fn("ManagedPeerCli.install")(function* (
  options: ManagedPeerCliOptions,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (options.driver !== "muse" && options.driver !== "devin") {
    return yield* cliError("install", "Unsupported managed peer CLI driver.");
  }
  const platform = options.platform ?? (yield* HostProcess.Platform);
  const arch = options.arch ?? (yield* HostProcess.Architecture);
  const platformKey = managedPeerCliPlatformKey(options.driver, platform, arch);
  if (platformKey === null) {
    return yield* cliError("install", `No managed peer CLI is published for ${platform}-${arch}.`);
  }
  if (!path.isAbsolute(options.baseDir) || options.baseDir === path.sep) {
    return yield* cliError("install", "The managed peer CLI base directory is invalid.");
  }
  const maxDownloadBytes = options.maxDownloadBytes ?? DEFAULT_MAX_DOWNLOAD_BYTES;
  if (
    !Number.isSafeInteger(maxDownloadBytes) ||
    maxDownloadBytes <= 0 ||
    maxDownloadBytes > MAX_DOWNLOAD_BYTES_CEILING
  ) {
    return yield* cliError("install", "The managed peer CLI download limit is invalid.");
  }

  const toolsDir = path.join(options.baseDir, "tools");
  const driverDir = path.join(toolsDir, options.driver);
  yield* assertRealParents([path.join(options.baseDir, "tools"), driverDir]);
  const artifact = yield* fetchRelease(options.driver, platform, arch);
  if (artifact === null) {
    return yield* cliError(
      "manifest",
      "The provider manifest did not match the expected official release.",
    );
  }
  const binaryName = managedPeerCliBinaryName(options.driver);
  const targetPath = managedPeerCliTargetPath({
    baseDir: options.baseDir,
    driver: options.driver,
    version: artifact.version,
    platformKey: artifact.platformKey,
  });
  const versionDir = path.join(driverDir, artifact.version);
  const targetDir =
    options.driver === "devin" ? path.join(versionDir, artifact.platformKey, "bin") : versionDir;
  const parents =
    options.driver === "devin"
      ? [toolsDir, driverDir, versionDir, path.join(versionDir, artifact.platformKey), targetDir]
      : [toolsDir, driverDir, versionDir];
  if ((yield* isSymlink(targetPath)) || (yield* fs.exists(targetPath))) {
    return yield* cliError(
      "install",
      "The managed peer CLI target already exists. Refusing to overwrite it.",
    );
  }
  yield* fs.makeDirectory(driverDir, { recursive: true });
  yield* assertRealParents([toolsDir, driverDir]);

  const staging = yield* fs.makeTempDirectoryScoped({ directory: driverDir, prefix: ".install-" });
  const archivePath = path.join(staging, "download");
  yield* downloadArtifact({
    url: artifact.url,
    dest: archivePath,
    sha256: artifact.sha256,
    sizeBytes: artifact.sizeBytes,
    cap: artifact.sizeBytes ?? maxDownloadBytes,
  });
  const stagedBinary = yield* stageBinary({
    driver: options.driver,
    staging,
    archivePath,
    binaryName,
    listTarGz: options.listTarGz,
    extractTarMember: options.extractTarMember,
  });
  return yield* publishBinary({
    stagedBinary,
    targetPath,
    targetDir,
    parents,
    version: artifact.version,
    verifyInstalled: options.verifyInstalled,
  });
}, Effect.scoped);

export const ensureManagedPeerCliInstalled = (
  options: ManagedPeerCliOptions,
): Effect.Effect<boolean, never, Requirements> =>
  installManagedPeerCli(options).pipe(Effect.orElseSucceed(() => false));
