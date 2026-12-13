import { describe, expect, it } from "vite-plus/test";

import {
  isSameOrInsideVolumeAwarePath,
  makeDiskutilVolumeInfoLookup,
  parseVolumeRelocationConfig,
  resolveVolumeRelocatedPath,
  restoreStoredPathSpelling,
  volumeAwareProjectPathKey,
  type VolumeRelocationConfig,
  type VolumeRelocationProbe,
} from "./volumeRelocation.ts";

const UUID = "11111111-2222-3333-4444-555555555555";
const OTHER_UUID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const CONFIG: VolumeRelocationConfig = {
  version: 1,
  volumes: [{ volumeUuid: UUID, mountNames: ["DellSSD", "DellSSD 1"] }],
};

function probe(input: {
  readonly mountPoint?: string | null;
  readonly volumeUuid?: string;
  readonly kinds?: Readonly<Record<string, "directory" | "file" | "symlink" | "missing" | "other">>;
  readonly realPaths?: Readonly<Record<string, string>>;
}): VolumeRelocationProbe {
  const volumeUuid = input.volumeUuid ?? UUID;
  const mountPoint = input.mountPoint ?? null;
  return {
    lstatKind: (target) => {
      if (input.kinds?.[target] !== undefined) return input.kinds[target];
      if (mountPoint !== null && (target === mountPoint || target.startsWith(`${mountPoint}/`)))
        return "directory";
      return "missing";
    },
    mountDevice: () => 123,
    realPath: (target) => input.realPaths?.[target] ?? target,
    volumeInfoForUuid: (requested) =>
      requested.toLowerCase() === volumeUuid.toLowerCase() && mountPoint !== null
        ? { mountPoint, device: 123, volumeUuid }
        : null,
  };
}

const resolve = (
  storedPath: string,
  fake: VolumeRelocationProbe,
  config: VolumeRelocationConfig = CONFIG,
) =>
  resolveVolumeRelocatedPath(storedPath, {
    config,
    probe: fake,
    platform: "darwin",
  });

describe("Mac volume relocation", () => {
  it("never chooses an unrelated case-sensitive mount or a dangling alias", () => {
    const mountPoint = "/Volumes/dellssd";
    expect(resolve("/Volumes/DellSSD/repo", probe({ mountPoint }))).toMatchObject({
      status: "relocated",
      path: "/Volumes/dellssd/repo",
    });
    expect(
      resolve(
        "/Volumes/DellSSD/repo",
        probe({
          mountPoint: "/Volumes/DellSSD 1",
          realPaths: { "/Volumes/DellSSD 1/repo": "/Volumes/DellSSD 2/repo" },
        }),
      ),
    ).toMatchObject({ status: "blocked", reason: "symlink-escapes-mount" });
  });

  it("fails closed instead of throwing when the mount device cannot be read", () => {
    expect(
      resolve("/Volumes/DellSSD/repo", {
        ...probe({ mountPoint: "/Volumes/DellSSD" }),
        mountDevice: () => {
          throw new Error("cannot stat mount");
        },
      }),
    ).toMatchObject({ status: "blocked", reason: "resolution-error" });
  });

  it("refuses a different disk that took over the pin's cached mount point", () => {
    const mounted = probe({ mountPoint: "/Volumes/DellSSD" });
    expect(
      resolve("/Volumes/DellSSD/repo", {
        ...mounted,
        volumeInfoForUuid: () => ({
          volumeUuid: UUID,
          mountPoint: "/Volumes/DellSSD",
          device: 123,
        }),
        mountDevice: () => 999,
      }),
    ).toMatchObject({ status: "blocked", reason: "wrong-volume" });
  });

  it("reproduces the bug: a stored DellSSD path resolves when the image mounts as DellSSD 1", () => {
    const result = resolve(
      "/Volumes/DellSSD/t3code/repo",
      probe({ mountPoint: "/Volumes/DellSSD 1" }),
    );
    expect(result).toEqual({
      status: "relocated",
      path: "/Volumes/DellSSD 1/t3code/repo",
      storedPath: "/Volumes/DellSSD/t3code/repo",
    });
  });

  it("handles the reverse spelling on a later mount", () => {
    const result = resolve(
      "/Volumes/DellSSD 1/t3code/repo",
      probe({ mountPoint: "/Volumes/DellSSD" }),
    );
    expect(result).toEqual({
      status: "relocated",
      path: "/Volumes/DellSSD/t3code/repo",
      storedPath: "/Volumes/DellSSD 1/t3code/repo",
    });
  });

  it("is unchanged when the stored mount is the pinned volume", () => {
    expect(
      resolve("/Volumes/DellSSD/t3code/repo", probe({ mountPoint: "/Volumes/DellSSD" })),
    ).toEqual({ status: "unchanged", path: "/Volumes/DellSSD/t3code/repo" });
  });

  it("accepts any future numeric suffix only after UUID verification", () => {
    const result = resolve(
      "/Volumes/DellSSD/t3code/repo",
      probe({ mountPoint: "/Volumes/DellSSD 12" }),
    );
    expect(result).toEqual({
      status: "relocated",
      path: "/Volumes/DellSSD 12/t3code/repo",
      storedPath: "/Volumes/DellSSD/t3code/repo",
    });
  });

  it("never infers identity from a numeric suffix or mount name", () => {
    const result = resolve("/Volumes/DellSSD 12/t3code/repo", probe({ mountPoint: null }));
    expect(result).toMatchObject({ status: "blocked", reason: "volume-not-mounted" });
  });

  it("fails closed when a different volume occupies the stored name and the pinned volume is absent", () => {
    const result = resolve(
      "/Volumes/DellSSD/t3code/repo",
      probe({ mountPoint: null, kinds: { "/Volumes/DellSSD": "directory" } }),
    );
    expect(result).toMatchObject({ status: "blocked", reason: "wrong-volume" });
  });

  it("relocates away from a wrong-volume occupant to the pinned volume", () => {
    const result = resolve(
      "/Volumes/DellSSD/t3code/repo",
      probe({
        mountPoint: "/Volumes/DellSSD 1",
        kinds: { "/Volumes/DellSSD": "directory" },
      }),
    );
    expect(result).toMatchObject({
      status: "relocated",
      path: "/Volumes/DellSSD 1/t3code/repo",
    });
  });

  it("allows a missing leaf so restore can recreate it", () => {
    const result = resolve(
      "/Volumes/DellSSD/t3code/missing-worktree",
      probe({
        mountPoint: "/Volumes/DellSSD 1",
        kinds: { "/Volumes/DellSSD 1/t3code/missing-worktree": "missing" },
      }),
    );
    expect(result).toMatchObject({
      status: "relocated",
      path: "/Volumes/DellSSD 1/t3code/missing-worktree",
    });
  });

  it("can open a file under its relocated parent but never use the file as a workspace", () => {
    const path = "/Volumes/DellSSD 1/repo/file.txt";
    const stored = "/Volumes/DellSSD/repo/file.txt";
    const input = {
      config: CONFIG,
      platform: "darwin",
      probe: probe({ mountPoint: "/Volumes/DellSSD 1", kinds: { [path]: "file" } }),
    };
    expect(resolveVolumeRelocatedPath(stored, { ...input, kind: "entry" })).toEqual({
      status: "relocated",
      path,
      storedPath: stored,
    });
    expect(resolveVolumeRelocatedPath(stored, input)).toMatchObject({
      status: "blocked",
      reason: "candidate-not-directory",
    });
    expect(
      resolveVolumeRelocatedPath(stored, {
        ...input,
        kind: "entry",
        probe: probe({ mountPoint: "/Volumes/DellSSD 1", kinds: { [path]: "symlink" } }),
      }),
    ).toMatchObject({ status: "blocked", reason: "symlink" });
  });

  it("fails closed when the target is a file or another non-directory", () => {
    for (const kind of ["file", "other"] as const) {
      const result = resolve(
        "/Volumes/DellSSD/t3code/repo",
        probe({
          mountPoint: "/Volumes/DellSSD 1",
          kinds: { "/Volumes/DellSSD 1/t3code/repo": kind },
        }),
      );
      expect(result).toMatchObject({ status: "blocked", reason: "candidate-not-directory" });
    }
  });

  it("fails closed when the mount or target is a symlink", () => {
    for (const target of ["/Volumes/DellSSD 1", "/Volumes/DellSSD 1/t3code/repo"]) {
      const result = resolve(
        "/Volumes/DellSSD/t3code/repo",
        probe({ mountPoint: "/Volumes/DellSSD 1", kinds: { [target]: "symlink" } }),
      );
      expect(result).toMatchObject({ status: "blocked", reason: "symlink" });
    }
  });

  it("fails closed when an intermediate symlink escapes the pinned volume", () => {
    const target = "/Volumes/DellSSD 1/t3code/repo";
    const result = resolve(
      "/Volumes/DellSSD/t3code/repo",
      probe({
        mountPoint: "/Volumes/DellSSD 1",
        kinds: { [target]: "missing" },
        realPaths: { [target]: "/Volumes/OtherShare/t3code/repo" },
      }),
    );
    expect(result).toMatchObject({ status: "blocked", reason: "symlink-escapes-mount" });
  });

  it("refuses path traversal before touching a mount", () => {
    const result = resolve(
      "/Volumes/DellSSD/../OtherShare/repo",
      probe({ mountPoint: "/Volumes/DellSSD 1" }),
    );
    expect(result).toMatchObject({ status: "blocked", reason: "unsafe-path" });
  });

  it("refuses a mount point outside the volume root or below a volume name", () => {
    for (const mountPoint of ["/tmp/DellSSD", "/Volumes/DellSSD 1/nested"]) {
      const result = resolve("/Volumes/DellSSD/t3code/repo", probe({ mountPoint }));
      expect(result).toMatchObject({ status: "blocked", reason: "invalid-mount" });
    }
  });

  it("does not touch paths outside /Volumes, other platforms, or unmapped volumes", () => {
    for (const [storedPath, platform] of [
      ["/Users/someone/repo", "darwin"],
      ["/Volumes/DellSSD/t3code/repo", "linux"],
      ["/Volumes/OtherDisk/repo", "darwin"],
    ] as const) {
      expect(
        resolveVolumeRelocatedPath(storedPath, {
          config: CONFIG,
          probe: probe({ mountPoint: null }),
          platform,
        }),
      ).toEqual({ status: "unchanged", path: storedPath });
    }
  });

  it("rejects duplicate volume families instead of guessing", () => {
    const bad = parseVolumeRelocationConfig(
      JSON.stringify({
        version: 1,
        volumes: [
          { volumeUuid: UUID, mountNames: ["DellSSD"] },
          { volumeUuid: OTHER_UUID, mountNames: ["DellSSD 12"] },
        ],
      }),
    );
    expect(bad.ok).toBe(false);
  });

  it("rejects malformed mount names and duplicate volume UUIDs", () => {
    for (const volumes of [
      [{ volumeUuid: UUID, mountNames: ["DellSSD/../evil"] }],
      [
        { volumeUuid: UUID, mountNames: ["DellSSD"] },
        { volumeUuid: UUID, mountNames: ["OtherDisk"] },
      ],
    ]) {
      expect(parseVolumeRelocationConfig(JSON.stringify({ version: 1, volumes })).ok).toBe(false);
    }
  });

  it("uses one stable comparison key for every numeric spelling of the pinned volume", () => {
    const input = { config: CONFIG, platform: "darwin" };
    const stored = volumeAwareProjectPathKey("/Volumes/DellSSD/project/repo", input);
    expect(volumeAwareProjectPathKey("/Volumes/DellSSD 12/project/repo", input)).toBe(stored);
    expect(volumeAwareProjectPathKey("/Volumes/OtherDisk/project/repo", input)).not.toBe(stored);
  });

  it("compares containment across stored and operational spellings", () => {
    const input = { config: CONFIG, platform: "darwin" };
    expect(
      isSameOrInsideVolumeAwarePath(
        "/Volumes/DellSSD/project",
        "/Volumes/DellSSD 12/project/repo",
        input,
      ),
    ).toBe(true);
    expect(
      isSameOrInsideVolumeAwarePath(
        "/Volumes/DellSSD/project",
        "/Volumes/DellSSD 12/project-other/repo",
        input,
      ),
    ).toBe(false);
  });

  it("can rebase an operational descendant back to its stored spelling", () => {
    const resolution = resolve(
      "/Volumes/DellSSD/worktree",
      probe({ mountPoint: "/Volumes/DellSSD 12" }),
    );
    expect(restoreStoredPathSpelling("/Volumes/DellSSD 12/worktree/subdir/file", resolution)).toBe(
      "/Volumes/DellSSD/worktree/subdir/file",
    );
    expect(restoreStoredPathSpelling("/Volumes/DellSSD 12/other", resolution)).toBe(
      "/Volumes/DellSSD 12/other",
    );
  });
});

describe("diskutil volume info lookup", () => {
  const plist = (mountPoint: string) => `
    <key>VolumeUUID</key><string>${UUID}</string>
    <key>DeviceIdentifier</key><string>disk4s2</string>
    <key>MountPoint</key><string>${mountPoint}</string>
  `;

  it("reuses a verified positive mapping without running diskutil again", () => {
    let now = 0;
    let reads = 0;
    const lookup = makeDiskutilVolumeInfoLookup({
      readPlist: () => {
        reads += 1;
        return plist("/Volumes/DellSSD 1");
      },
      deviceNumber: () => 123,
      mountStats: () => ({ device: 123, directory: true }),
      now: () => now,
    });

    expect(lookup(UUID)).toMatchObject({ mountPoint: "/Volumes/DellSSD 1", device: 123 });
    now = 1_000;
    expect(lookup(UUID)).toMatchObject({ mountPoint: "/Volumes/DellSSD 1", device: 123 });
    expect(reads).toBe(1);
  });

  it("limits retries while a volume stays unmounted or unknown", () => {
    let now = 0;
    let reads = 0;
    const lookup = makeDiskutilVolumeInfoLookup({
      readPlist: () => {
        reads += 1;
        throw new Error("not mounted");
      },
      deviceNumber: () => 123,
      mountStats: () => null,
      now: () => now,
    });

    expect(lookup(UUID)).toBeNull();
    now = 1_000;
    expect(lookup(UUID)).toBeNull();
    expect(reads).toBe(1);
    now = 5_000;
    expect(lookup(UUID)).toBeNull();
    expect(reads).toBe(2);
  });

  it("refreshes a positive mapping when the cached mount point changes device", () => {
    let now = 0;
    let reads = 0;
    let mountPoint = "/Volumes/DellSSD 1";
    const lookup = makeDiskutilVolumeInfoLookup({
      readPlist: () => {
        reads += 1;
        return plist(mountPoint);
      },
      deviceNumber: () => 123,
      mountStats: (target) =>
        target === mountPoint ? { device: 123, directory: true } : { device: 999, directory: true },
      now: () => now,
    });

    expect(lookup(UUID)).toMatchObject({ mountPoint: "/Volumes/DellSSD 1" });
    mountPoint = "/Volumes/DellSSD 2";
    now = 1_000;
    expect(lookup(UUID)).toMatchObject({ mountPoint: "/Volumes/DellSSD 2" });
    expect(reads).toBe(2);
  });
});
