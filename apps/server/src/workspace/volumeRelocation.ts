// oxlint-disable effecttsgo/node-builtin-import -- Synchronous workspace identity checks need diskutil and native device numbers before we choose a lease key.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isSameOrInsideProjectPath, normalizeProjectPathForComparison } from "@t3tools/shared/path";

export interface VolumeRelocationEntry {
  readonly volumeUuid: string;
  readonly mountNames: ReadonlyArray<string>;
}

export interface VolumeRelocationConfig {
  readonly version: 1;
  readonly volumes: ReadonlyArray<VolumeRelocationEntry>;
}

export type VolumeRelocationConfigParse =
  | { readonly ok: true; readonly value: VolumeRelocationConfig }
  | { readonly ok: false; readonly error: string };

export type PathKind = "directory" | "file" | "symlink" | "missing" | "other";

export interface VolumeInfo {
  readonly mountPoint: string | null;
  readonly device: number;
  readonly volumeUuid: string;
}

export interface VolumeRelocationProbe {
  readonly lstatKind: (path: string) => PathKind;
  /** Real location, keeping missing trailing components in place. */
  readonly realPath: (path: string) => string;
  readonly mountDevice: (path: string) => number;
  readonly volumeInfoForUuid: (volumeUuid: string) => VolumeInfo | null;
}

export type VolumeRelocationBlockReason =
  | "ambiguous-mapping"
  | "candidate-not-directory"
  | "invalid-mount"
  | "resolution-error"
  | "symlink"
  | "symlink-escapes-mount"
  | "unsafe-path"
  | "volume-not-mounted"
  | "wrong-volume";

export type VolumeRelocationResult =
  | { readonly status: "unchanged"; readonly path: string }
  | { readonly status: "relocated"; readonly path: string; readonly storedPath: string }
  | {
      readonly status: "blocked";
      readonly path: string;
      readonly reason: VolumeRelocationBlockReason;
    };

const VOLUME_UUID_PATTERN =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const NUMERIC_MOUNT_SUFFIX = /^(.+) [1-9]\d*$/;

const mountFamilyKey = (name: string) =>
  (NUMERIC_MOUNT_SUFFIX.exec(name)?.[1] ?? name).toLowerCase();

export function parseVolumeRelocationConfig(text: string): VolumeRelocationConfigParse {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, error: "Volume relocation config is not valid JSON." };
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, error: "Volume relocation config must be an object." };
  }
  const record = raw as Record<string, unknown>;
  if (record.version !== 1) {
    return { ok: false, error: "Volume relocation config version must be 1." };
  }
  if (!Array.isArray(record.volumes) || record.volumes.length === 0) {
    return { ok: false, error: "Volume relocation config needs a non-empty volumes list." };
  }

  const familyOwners = new Map<string, string>();
  const volumeUuids = new Set<string>();
  const volumes: Array<VolumeRelocationEntry> = [];
  for (const item of record.volumes) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      return { ok: false, error: "Each volume entry must be an object." };
    }
    const entry = item as Record<string, unknown>;
    if (typeof entry.volumeUuid !== "string" || !VOLUME_UUID_PATTERN.test(entry.volumeUuid)) {
      return { ok: false, error: "Each volume entry needs a valid volumeUuid." };
    }
    const volumeUuid = entry.volumeUuid;
    const volumeKey = volumeUuid.toLowerCase();
    if (volumeUuids.has(volumeKey)) {
      return { ok: false, error: "A volumeUuid is listed twice; refusing to guess." };
    }
    volumeUuids.add(volumeKey);
    if (
      !Array.isArray(entry.mountNames) ||
      entry.mountNames.length === 0 ||
      entry.mountNames.some(
        (name) =>
          typeof name !== "string" ||
          name.trim().length === 0 ||
          name !== name.trim() ||
          name === "." ||
          name === ".." ||
          name.includes("/") ||
          name.includes("\0"),
      )
    ) {
      return { ok: false, error: "Each volume entry needs valid mountNames." };
    }

    const mountNames: Array<string> = [];
    for (const name of entry.mountNames as Array<string>) {
      if (!mountNames.some((candidate) => candidate.toLowerCase() === name.toLowerCase())) {
        mountNames.push(name);
      }
      const family = mountFamilyKey(name);
      const previous = familyOwners.get(family);
      if (previous !== undefined && previous !== volumeKey) {
        return {
          ok: false,
          error: `Mount name family '${name}' is claimed by two volumes; refusing to guess.`,
        };
      }
      familyOwners.set(family, volumeKey);
    }
    volumes.push({ volumeUuid, mountNames });
  }
  return { ok: true, value: { version: 1, volumes } };
}

function splitVolumesPath(path: string): { readonly name: string; readonly rest: string } | null {
  if (!path.startsWith("/Volumes/")) return null;
  const remainder = path.slice("/Volumes/".length);
  const slash = remainder.indexOf("/");
  const name = slash === -1 ? remainder : remainder.slice(0, slash);
  if (name.length === 0) return null;
  return { name, rest: slash === -1 ? "" : remainder.slice(slash) };
}

const splitIsSafe = (path: string, split: { readonly name: string; readonly rest: string }) =>
  !path.includes("\0") &&
  split.name !== "." &&
  split.name !== ".." &&
  !split.rest.split("/").some((segment) => segment === "..");

const matchingVolumes = (config: VolumeRelocationConfig, mountName: string) => {
  const family = mountFamilyKey(mountName);
  return config.volumes.filter((volume) =>
    volume.mountNames.some((name) => mountFamilyKey(name) === family),
  );
};

const normalizeMountPoint = (mountPoint: string | null) => {
  if (mountPoint === null || mountPoint.length === 0 || mountPoint.includes("\0")) return null;
  const normalized = mountPoint.replace(/\/+$/, "");
  const split = splitVolumesPath(normalized);
  return split !== null && split.rest === "" && splitIsSafe(normalized, split) ? normalized : null;
};

const pathInside = (root: string, target: string) =>
  target === root || target.startsWith(root.endsWith("/") ? root : `${root}/`);

const targetBlockReason = (
  target: string,
  mountPoint: string,
  probe: VolumeRelocationProbe,
  kind: "directory" | "entry",
): Extract<
  VolumeRelocationBlockReason,
  "candidate-not-directory" | "symlink" | "symlink-escapes-mount"
> | null => {
  const mountKind = probe.lstatKind(mountPoint);
  if (mountKind === "symlink") return "symlink";
  if (mountKind !== "directory") return "candidate-not-directory";
  const targetKind = probe.lstatKind(target);
  if (targetKind === "symlink") return "symlink";
  if (
    targetKind !== "missing" &&
    targetKind !== "directory" &&
    !(kind === "entry" && targetKind === "file")
  )
    return "candidate-not-directory";
  if (!pathInside(probe.realPath(mountPoint), probe.realPath(target))) {
    return "symlink-escapes-mount";
  }
  return null;
};

export function resolveVolumeRelocatedPath(
  storedPath: string,
  input: {
    readonly config: VolumeRelocationConfig;
    readonly probe: VolumeRelocationProbe;
    readonly kind?: "directory" | "entry";
    readonly platform: string;
  },
): VolumeRelocationResult {
  if (input.platform !== "darwin") return { status: "unchanged", path: storedPath };
  const split = splitVolumesPath(storedPath);
  if (split === null) return { status: "unchanged", path: storedPath };
  if (!splitIsSafe(storedPath, split)) {
    return { status: "blocked", path: storedPath, reason: "unsafe-path" };
  }
  const matches = matchingVolumes(input.config, split.name);
  if (matches.length === 0) return { status: "unchanged", path: storedPath };
  if (matches.length > 1) {
    return { status: "blocked", path: storedPath, reason: "ambiguous-mapping" };
  }
  const entry = matches[0]!;

  let info: VolumeInfo | null = null;
  try {
    info = input.probe.volumeInfoForUuid(entry.volumeUuid);
  } catch {
    info = null;
  }
  const storedMount = `/Volumes/${split.name}`;
  if (
    info === null ||
    info.volumeUuid.toLowerCase() !== entry.volumeUuid.toLowerCase() ||
    info.mountPoint === null
  ) {
    const storedKind = input.probe.lstatKind(storedMount);
    return {
      status: "blocked",
      path: storedPath,
      reason:
        storedKind === "symlink"
          ? "symlink"
          : storedKind === "missing"
            ? "volume-not-mounted"
            : "wrong-volume",
    };
  }

  const mountPoint = normalizeMountPoint(info.mountPoint);
  if (mountPoint === null) {
    return { status: "blocked", path: storedPath, reason: "invalid-mount" };
  }
  const sameMount = mountPoint === storedMount;
  const target = sameMount ? storedPath : `${mountPoint}${split.rest}`;
  const blocked = targetBlockReason(target, mountPoint, input.probe, input.kind ?? "directory");
  if (blocked !== null) return { status: "blocked", path: storedPath, reason: blocked };
  let mountDevice: number;
  try {
    mountDevice = input.probe.mountDevice(mountPoint);
  } catch {
    return { status: "blocked", path: storedPath, reason: "resolution-error" };
  }
  if (mountDevice !== info.device) {
    return { status: "blocked", path: storedPath, reason: "wrong-volume" };
  }
  return sameMount
    ? { status: "unchanged", path: storedPath }
    : { status: "relocated", path: target, storedPath };
}

export function restoreStoredPathSpelling(
  operationalPath: string,
  resolution: VolumeRelocationResult,
): string {
  if (resolution.status !== "relocated") return operationalPath;
  if (operationalPath === resolution.path) return resolution.storedPath;
  return operationalPath.startsWith(`${resolution.path}/`)
    ? `${resolution.storedPath}${operationalPath.slice(resolution.path.length)}`
    : operationalPath;
}

export function volumeAwareProjectPathKey(
  value: string,
  input: { readonly config: VolumeRelocationConfig | null; readonly platform: string },
): string {
  const normalized = normalizeProjectPathForComparison(value);
  if (input.platform !== "darwin" || input.config === null) return normalized;
  const split = splitVolumesPath(normalized);
  if (split === null || !splitIsSafe(normalized, split)) return normalized;
  const matches = matchingVolumes(input.config, split.name);
  if (matches.length !== 1) return normalized;
  return `volume:${matches[0]!.volumeUuid.toLowerCase()}\0${split.rest}`;
}

export function isSameOrInsideVolumeAwarePath(
  root: string,
  candidate: string,
  input: { readonly config: VolumeRelocationConfig | null; readonly platform: string },
): boolean {
  const rootKey = volumeAwareProjectPathKey(root, input);
  const candidateKey = volumeAwareProjectPathKey(candidate, input);
  if (rootKey.startsWith("volume:") || candidateKey.startsWith("volume:")) {
    return (
      candidateKey === rootKey ||
      (rootKey.startsWith("volume:") &&
        candidateKey.startsWith("volume:") &&
        candidateKey.startsWith(`${rootKey}/`))
    );
  }
  return isSameOrInsideProjectPath(root, candidate);
}

function volumeRelocationConfigPath(
  env: NodeJS.ProcessEnv = HostProcess.Environment.defaultValue(),
): string {
  const override = env.T3CODE_VOLUME_RELOCATIONS_PATH;
  return override !== undefined && override.trim().length > 0
    ? override
    : NodePath.join(HostProcess.HomeDirectory.defaultValue(), ".t3", "volume-relocations.json");
}

const CONFIG_CACHE_TTL_MS = 5_000;
type ConfigRead = VolumeRelocationConfig | null | "invalid";
let configCache: {
  readonly path: string;
  readonly at: number;
  readonly config: ConfigRead;
} | null = null;

function loadVolumeRelocationConfigSync(
  configPath: string = volumeRelocationConfigPath(),
): ConfigRead {
  const now = performance.now();
  if (configCache?.path === configPath && now - configCache.at < CONFIG_CACHE_TTL_MS) {
    return configCache.config;
  }
  let config: ConfigRead;
  try {
    const parsed = parseVolumeRelocationConfig(NodeFS.readFileSync(configPath, "utf8"));
    config = parsed.ok ? parsed.value : "invalid";
  } catch (error) {
    config =
      error instanceof Error && "code" in error && error.code === "ENOENT" ? null : "invalid";
  }
  configCache = { path: configPath, at: now, config };
  return config;
}

const VOLUME_INFO_CACHE_TTL_MS = 60_000;
const VOLUME_RETRY_MS = 5_000;
const VOLUME_INFO_CACHE_MAX = 32;

const decodeXmlEntities = (value: string) =>
  value.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (entity, body: string) => {
    if (body === "amp") return "&";
    if (body === "lt") return "<";
    if (body === "gt") return ">";
    if (body === "quot") return '"';
    if (body === "apos") return "'";
    const codePoint = body.startsWith("#x")
      ? Number.parseInt(body.slice(2), 16)
      : Number.parseInt(body.slice(1), 10);
    return Number.isFinite(codePoint) ? String.fromCodePoint(codePoint) : entity;
  });

const plistString = (plist: string, key: string) => {
  const match = new RegExp(`<key>${key}</key>\\s*<string>([\\s\\S]*?)</string>`).exec(plist);
  return match?.[1] === undefined ? null : decodeXmlEntities(match[1]);
};

interface DiskutilVolumeInfoDependencies {
  readonly readPlist: (volumeUuid: string) => string;
  readonly deviceNumber: (devicePath: string) => number;
  readonly mountStats: (
    mountPoint: string,
  ) => { readonly device: number; readonly directory: boolean } | null;
  readonly now?: () => number;
}

/** Split for focused tests: production wires diskutil and the host filesystem once. */
export function makeDiskutilVolumeInfoLookup(
  dependencies: DiskutilVolumeInfoDependencies,
): (volumeUuid: string) => VolumeInfo | null {
  const volumeInfoCache = new Map<
    string,
    { readonly at: number; readonly info: VolumeInfo | null }
  >();
  const now = dependencies.now ?? (() => performance.now());
  const cacheVolumeInfo = (volumeUuid: string, info: VolumeInfo | null) => {
    volumeInfoCache.delete(volumeUuid);
    volumeInfoCache.set(volumeUuid, { at: now(), info });
    if (volumeInfoCache.size > VOLUME_INFO_CACHE_MAX) {
      const oldest = volumeInfoCache.keys().next().value;
      if (oldest !== undefined) volumeInfoCache.delete(oldest);
    }
  };

  return (volumeUuid) => {
    const key = volumeUuid.toLowerCase();
    const cached = volumeInfoCache.get(key);
    if (cached !== undefined) {
      const age = now() - cached.at;
      const point = cached.info?.mountPoint;
      if (point == null) {
        if (age < VOLUME_RETRY_MS) return cached.info;
      } else if (age < VOLUME_INFO_CACHE_TTL_MS) {
        // A changed device or a new mount name invalidates the cached mapping immediately.
        let mount: ReturnType<DiskutilVolumeInfoDependencies["mountStats"]> = null;
        try {
          mount = dependencies.mountStats(point);
        } catch {
          mount = null;
        }
        if (mount?.directory && mount.device === cached.info?.device) return cached.info;
      }
    }
    let info: VolumeInfo | null = null;
    try {
      const output = dependencies.readPlist(volumeUuid);
      const reportedUuid = plistString(output, "VolumeUUID");
      const deviceId = plistString(output, "DeviceIdentifier");
      if (
        reportedUuid?.toLowerCase() === key &&
        deviceId !== null &&
        /^disk[0-9]+(?:s[0-9]+)*$/.test(deviceId)
      ) {
        const mountPoint = plistString(output, "MountPoint");
        info = {
          mountPoint: mountPoint === null || mountPoint.length === 0 ? null : mountPoint,
          device: dependencies.deviceNumber(`/dev/${deviceId}`),
          volumeUuid: reportedUuid,
        };
      }
    } catch {
      info = null;
    }
    cacheVolumeInfo(key, info);
    return info;
  };
}

const diskutilVolumeInfo = makeDiskutilVolumeInfoLookup({
  readPlist: (volumeUuid) =>
    NodeChildProcess.execFileSync("/usr/sbin/diskutil", ["info", "-plist", volumeUuid], {
      timeout: 2_000,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }),
  deviceNumber: (devicePath) => NodeFS.statSync(devicePath).rdev,
  mountStats: (mountPoint) => {
    try {
      const stats = NodeFS.lstatSync(mountPoint, { throwIfNoEntry: false });
      return stats === undefined ? null : { device: stats.dev, directory: stats.isDirectory() };
    } catch {
      return null;
    }
  },
});

const realLocationSync = (target: string): string => {
  try {
    return NodeFS.realpathSync(target);
  } catch {
    const parent = NodePath.dirname(target);
    return parent === target
      ? target
      : NodePath.join(realLocationSync(parent), NodePath.basename(target));
  }
};

const nodeVolumeRelocationProbe: VolumeRelocationProbe = {
  lstatKind: (path) => {
    try {
      const stats = NodeFS.lstatSync(path);
      if (stats.isSymbolicLink()) return "symlink";
      return stats.isDirectory() ? "directory" : stats.isFile() ? "file" : "other";
    } catch (error) {
      const code =
        typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
      return code === "ENOENT" || code === "ENOTDIR" ? "missing" : "other";
    }
  },
  realPath: realLocationSync,
  mountDevice: (mount) => NodeFS.lstatSync(mount).dev,
  volumeInfoForUuid: diskutilVolumeInfo,
};

/** Resolve a stored path against the local trusted mapping. Never throws. */
export function resolveStoredPathSync(
  storedPath: string,
  kind: "directory" | "entry" = "directory",
): VolumeRelocationResult {
  try {
    if (HostProcess.Platform.defaultValue() !== "darwin" || !storedPath.startsWith("/Volumes/")) {
      return { status: "unchanged", path: storedPath };
    }
    const config = loadVolumeRelocationConfigSync();
    if (config === null) return { status: "unchanged", path: storedPath };
    if (config === "invalid")
      return { status: "blocked", path: storedPath, reason: "resolution-error" };
    return resolveVolumeRelocatedPath(storedPath, {
      config,
      probe: nodeVolumeRelocationProbe,
      kind,
      platform: HostProcess.Platform.defaultValue(),
    });
  } catch {
    return { status: "blocked", path: storedPath, reason: "resolution-error" };
  }
}

/** Relocated path when the pinned volume moved, otherwise the stored path. Display paths only. */
export function relocateStoredPathSync(storedPath: string): string {
  const result = resolveStoredPathSync(storedPath);
  return result.status === "relocated" ? result.path : storedPath;
}

export function volumeAwareProjectPathKeySync(value: string): string {
  if (HostProcess.Platform.defaultValue() !== "darwin" || !value.startsWith("/Volumes/")) {
    return normalizeProjectPathForComparison(value);
  }
  const config = loadVolumeRelocationConfigSync();
  return volumeAwareProjectPathKey(value, {
    config: config === "invalid" ? null : config,
    platform: HostProcess.Platform.defaultValue(),
  });
}

export function isSameOrInsideVolumeAwarePathSync(root: string, candidate: string): boolean {
  if (
    HostProcess.Platform.defaultValue() !== "darwin" ||
    (!root.startsWith("/Volumes/") && !candidate.startsWith("/Volumes/"))
  ) {
    return isSameOrInsideProjectPath(root, candidate);
  }
  const config = loadVolumeRelocationConfigSync();
  if (config === "invalid") return false;
  return isSameOrInsideVolumeAwarePath(root, candidate, {
    config,
    platform: HostProcess.Platform.defaultValue(),
  });
}

export function volumeRelocationBlockMessage(
  result: Extract<VolumeRelocationResult, { readonly status: "blocked" }>,
): string {
  const reasons: Record<VolumeRelocationBlockReason, string> = {
    "ambiguous-mapping": "its volume mapping is ambiguous",
    "candidate-not-directory": "its target is not a directory",
    "invalid-mount": "the pinned volume reported an invalid mount point",
    "resolution-error":
      "Tess could not verify the disk. Check the volume-relocations.json file and the disk connection",
    symlink: "it crosses a symbolic link",
    "symlink-escapes-mount": "a symbolic link leaves the pinned volume",
    "unsafe-path": "it contains path traversal",
    "volume-not-mounted": "the pinned volume is not mounted",
    "wrong-volume": "a different volume occupies its stored mount name",
  };
  return `${result.path} cannot be used because ${reasons[result.reason]}.`;
}
