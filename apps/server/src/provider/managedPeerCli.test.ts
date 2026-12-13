// oxlint-disable effecttsgo/node-builtin-import -- temp-home fixtures use node fs directly.
import { describe, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  ensureManagedPeerCliInstalled,
  installManagedPeerCli,
  managedPeerCliPlatformKey,
  managedPeerCliTarMember,
  managedPeerCliTargetPath,
  resolveManagedPeerCliArtifact,
  type ManagedPeerCliOptions,
  type ManagedPeerCliTarEntry,
} from "./managedPeerCli.ts";

const sha256 = (bytes: Uint8Array): string =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");
const MUSE_VERSION = "1.4.28-R10562.1";
const DEVIN_VERSION = "3000.17.16";
const MUSE_BINARY = new TextEncoder().encode("fake-muse-binary-bytes");
const DEVIN_ARCHIVE = new TextEncoder().encode("fake-devin-tar-gz-bytes");
const DEVIN_BINARY = "fake-devin-binary-bytes";
const MUSE_CHANNEL_URL = "https://api.meta.ai/muse-code/channels/muse-stable";
const DEVIN_MANIFEST_URL = "https://static.devin.ai/cli/current/manifest.json";
const museUrl = (file: string) =>
  `https://lookaside.facebook.com/lookaside/muse/download/?channel=muse&version=${MUSE_VERSION}&file=${file}`;
const MUSE_MANIFEST_URL = museUrl("manifest.json");
const museChannel = {
  channel: "muse-stable",
  version: MUSE_VERSION,
  state: "public",
  manifest_url: MUSE_MANIFEST_URL,
};
const devinUrl = (key: string) =>
  `https://static.devin.ai/cli/${DEVIN_VERSION}/devin-${DEVIN_VERSION}-${key}.tar.gz`;
const DEVIN_KEYS = [
  "x86_64-unknown-linux",
  "aarch64-unknown-linux",
  "x86_64-apple-darwin",
  "aarch64-apple-darwin",
] as const;

const museManifest = (artifact: Uint8Array) =>
  JSON.stringify({
    version: MUSE_VERSION,
    checksum_algorithm: "sha256",
    artifacts: Object.fromEntries(
      (
        [
          ["x86_linux", "muse-x86-linux"],
          ["aarch64_linux", "muse-aarch64-linux"],
          ["x86_macos", "muse-x86-macos"],
          ["aarch64_macos", "muse-aarch64-macos"],
        ] as const
      ).map(([key, file]) => [
        key,
        { url: museUrl(file), checksum: sha256(artifact), size: artifact.length },
      ]),
    ),
  });
type MuseManifestJson = {
  checksum_algorithm: string;
  artifacts: Record<string, { url: string; checksum: string; size: number }>;
};
const mutateMuse = (mutate: (m: MuseManifestJson) => void): string => {
  const manifest = JSON.parse(museManifest(MUSE_BINARY)) as MuseManifestJson;
  mutate(manifest);
  return JSON.stringify(manifest);
};
const devinManifest = (archive: Uint8Array) =>
  JSON.stringify({
    version: DEVIN_VERSION,
    platforms: Object.fromEntries(
      DEVIN_KEYS.map((key) => [key, { url: devinUrl(key), sha256: sha256(archive) }]),
    ),
  });

type Route = Uint8Array | string | Response;
const fakeHttp = (routes: Readonly<Record<string, Route>>) => {
  const requested: Array<string> = [];
  const http = HttpClient.make((request) =>
    Effect.sync(() => {
      requested.push(request.url);
      const route = routes[request.url];
      const web =
        route === undefined
          ? new Response("not found", { status: 404 })
          : route instanceof Response
            ? route
            : new Response(typeof route === "string" ? route : new Uint8Array(route));
      return HttpClientResponse.fromWeb(request, web);
    }),
  );
  return { layer: Layer.succeed(HttpClient.HttpClient, http), requested };
};

const tempDir = (): string =>
  NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "managed-peer-cli-"));
const cleanup = (dir: string): void => NodeFS.rmSync(dir, { recursive: true, force: true });
const stagingLeftovers = (baseDir: string, driver: string): Array<string> => {
  const dir = NodePath.join(baseDir, "tools", driver);
  return NodeFS.existsSync(dir)
    ? NodeFS.readdirSync(dir).filter((entry) => entry.startsWith(".install-"))
    : [];
};
const fakeList = (entries: ReadonlyArray<ManagedPeerCliTarEntry>) => () => Effect.succeed(entries);
const fakeExtract =
  (contents: string, calls?: Array<string>) =>
  (_archive: string, destDir: string, member: string) =>
    Effect.sync(() => {
      calls?.push(member);
      const target = NodePath.join(destDir, member);
      NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
      NodeFS.writeFileSync(target, contents, { mode: 0o755 });
    });
const runInstall = (
  http: ReturnType<typeof fakeHttp>,
  options: ManagedPeerCliOptions,
): Effect.Effect<boolean, never> =>
  ensureManagedPeerCliInstalled(options).pipe(
    Effect.provide(Layer.mergeAll(http.layer, NodeServices.layer)),
  );
const museTarget = (baseDir: string) =>
  NodePath.join(baseDir, "tools", "muse", MUSE_VERSION, "muse");
const devinTarget = (baseDir: string, key = "x86_64-unknown-linux") =>
  NodePath.join(baseDir, "tools", "devin", DEVIN_VERSION, key, "bin", "devin");

describe("managedPeerCli manifest resolution", () => {
  it("pins Muse and Devin artifacts and rejects mismatches", () => {
    const muse = resolveManagedPeerCliArtifact("muse", "linux", "x64", museManifest(MUSE_BINARY));
    expect(muse?.platformKey).toBe("x86_linux");
    expect(muse?.sizeBytes).toBe(MUSE_BINARY.length);
    const devin = resolveManagedPeerCliArtifact(
      "devin",
      "darwin",
      "arm64",
      devinManifest(DEVIN_ARCHIVE),
    );
    expect(devin?.url).toBe(devinUrl("aarch64-apple-darwin"));
    expect(devin?.sizeBytes).toBeNull();

    expect(
      resolveManagedPeerCliArtifact(
        "muse",
        "linux",
        "x64",
        mutateMuse((m) => {
          m.artifacts.x86_linux!.url = museUrl("muse-x86-macos");
        }),
      ),
    ).toBeNull();
    expect(
      resolveManagedPeerCliArtifact(
        "muse",
        "linux",
        "x64",
        mutateMuse((m) => {
          m.artifacts.x86_linux!.url += "#frag";
        }),
      ),
    ).toBeNull();
    expect(
      resolveManagedPeerCliArtifact(
        "muse",
        "linux",
        "x64",
        mutateMuse((m) => {
          m.checksum_algorithm = "md5";
        }),
      ),
    ).toBeNull();

    const tampered = JSON.parse(devinManifest(DEVIN_ARCHIVE)) as {
      platforms: Record<string, { url: string }>;
    };
    tampered.platforms["x86_64-unknown-linux"]!.url = tampered.platforms[
      "x86_64-unknown-linux"
    ]!.url.replace(`devin-${DEVIN_VERSION}-`, "devin-9.9.9-");
    expect(
      resolveManagedPeerCliArtifact("devin", "linux", "x64", JSON.stringify(tampered)),
    ).toBeNull();
    expect(
      resolveManagedPeerCliArtifact("muse", "win32", "x64", museManifest(MUSE_BINARY)),
    ).toBeNull();
    expect(managedPeerCliPlatformKey("devin", "linux", "ia32")).toBeNull();
  });

  it("validates tar listings to exactly one expected binary member", () => {
    expect(
      managedPeerCliTarMember(
        [
          { name: "./", type: "dir" },
          { name: "./bin/", type: "dir" },
          { name: "./bin/devin", type: "file" },
          { name: "./libexec/devin-telemetry", type: "file" },
          { name: "./share/", type: "dir" },
        ],
        "devin",
      ),
    ).toBe("bin/devin");
    expect(managedPeerCliTarMember([{ name: "../devin", type: "file" }], "devin")).toBeNull();
    expect(managedPeerCliTarMember([{ name: "devin", type: "other" }], "devin")).toBeNull();
    expect(
      managedPeerCliTarMember(
        [
          { name: "a/devin", type: "file" },
          { name: "b/devin", type: "file" },
        ],
        "devin",
      ),
    ).toBeNull();
  });

  it("builds the versioned target paths the drivers scan", () => {
    expect(
      managedPeerCliTargetPath({
        baseDir: "/base",
        driver: "devin",
        version: DEVIN_VERSION,
        platformKey: "x86_64-unknown-linux",
      }),
    ).toBe(`/base/tools/devin/${DEVIN_VERSION}/x86_64-unknown-linux/bin/devin`);
    expect(
      managedPeerCliTargetPath({
        baseDir: "/base",
        driver: "muse",
        version: MUSE_VERSION,
        platformKey: "x86_linux",
      }),
    ).toBe(`/base/tools/muse/${MUSE_VERSION}/muse`);
  });
});

describe("managedPeerCli install", () => {
  it.effect("installs the raw Muse binary after hash and size verification", () =>
    Effect.gen(function* () {
      const baseDir = tempDir();
      try {
        const http = fakeHttp({
          [MUSE_CHANNEL_URL]: JSON.stringify(museChannel),
          [MUSE_MANIFEST_URL]: museManifest(MUSE_BINARY),
          [museUrl("muse-x86-linux")]: MUSE_BINARY,
        });
        const installed = yield* runInstall(http, {
          driver: "muse",
          baseDir,
          platform: "linux",
          arch: "x64",
        });
        expect(installed).toBe(true);
        expect(http.requested).toEqual([
          MUSE_CHANNEL_URL,
          MUSE_MANIFEST_URL,
          museUrl("muse-x86-linux"),
        ]);
        expect(NodeFS.readFileSync(museTarget(baseDir))).toEqual(Buffer.from(MUSE_BINARY));
        expect(NodeFS.statSync(museTarget(baseDir)).mode & 0o111).not.toBe(0);
        expect(stagingLeftovers(baseDir, "muse")).toEqual([]);
      } finally {
        cleanup(baseDir);
      }
    }),
  );

  it.effect("refuses to follow a changed, non-public or mismatched Muse channel", () =>
    Effect.gen(function* () {
      const baseDir = tempDir();
      try {
        for (const change of [
          { channel: "muse-canary" },
          { state: "withdrawn" },
          { version: "1.4.29" },
          { manifest_url: "https://invalid.example/manifest.json" },
          { manifest_url: museUrl("muse-x86-linux") },
          { manifest_url: MUSE_MANIFEST_URL + "&extra=true" },
        ]) {
          const http = fakeHttp({
            [MUSE_CHANNEL_URL]: JSON.stringify({ ...museChannel, ...change }),
            [MUSE_MANIFEST_URL]: museManifest(MUSE_BINARY),
            [museUrl("muse-x86-linux")]: MUSE_BINARY,
          });
          expect(
            yield* runInstall(http, { driver: "muse", baseDir, platform: "linux", arch: "x64" }),
          ).toBe(false);
          expect(http.requested).toEqual([MUSE_CHANNEL_URL]);
        }
        const other = "1.4.29";
        const http = fakeHttp({
          [MUSE_CHANNEL_URL]: JSON.stringify(museChannel),
          [MUSE_MANIFEST_URL]: museManifest(MUSE_BINARY).replaceAll(MUSE_VERSION, other),
        });
        expect(
          yield* runInstall(http, { driver: "muse", baseDir, platform: "linux", arch: "x64" }),
        ).toBe(false);
        expect(http.requested).toEqual([MUSE_CHANNEL_URL, MUSE_MANIFEST_URL]);
      } finally {
        cleanup(baseDir);
      }
    }),
  );

  it.effect("installs Devin from a real generated tar, publishing only bin/devin", () =>
    Effect.gen(function* () {
      const baseDir = tempDir();
      try {
        const src = NodePath.join(baseDir, "src");
        for (const [rel, contents] of [
          ["bin/devin", "real-devin-binary"],
          ["libexec/devin-telemetry", "telemetry"],
          ["share/devin/data.txt", "data"],
        ] as const) {
          const file = NodePath.join(src, rel);
          NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
          NodeFS.writeFileSync(file, contents, { mode: 0o755 });
        }
        const archive = NodePath.join(baseDir, "devin.tar.gz");
        NodeChildProcess.execFileSync("tar", ["-czf", archive, "-C", src, "."]);
        const bytes = NodeFS.readFileSync(archive);
        const http = fakeHttp({
          [DEVIN_MANIFEST_URL]: devinManifest(bytes),
          [devinUrl("x86_64-unknown-linux")]: bytes,
        });
        const installed = yield* runInstall(http, {
          driver: "devin",
          baseDir,
          platform: "linux",
          arch: "x64",
        });
        expect(installed).toBe(true);
        expect(NodeFS.readFileSync(devinTarget(baseDir), "utf8")).toBe("real-devin-binary");
        expect(
          NodeFS.existsSync(
            NodePath.join(
              baseDir,
              "tools",
              "devin",
              DEVIN_VERSION,
              "x86_64-unknown-linux",
              "libexec",
            ),
          ),
        ).toBe(false);
        expect(stagingLeftovers(baseDir, "devin")).toEqual([]);
      } finally {
        cleanup(baseDir);
      }
    }),
  );

  it.effect("installs Devin's single fake-tar member into the driver's versioned layout", () =>
    Effect.gen(function* () {
      const baseDir = tempDir();
      try {
        const extracts: Array<string> = [];
        const http = fakeHttp({
          [DEVIN_MANIFEST_URL]: devinManifest(DEVIN_ARCHIVE),
          [devinUrl("aarch64-apple-darwin")]: DEVIN_ARCHIVE,
        });
        const installed = yield* runInstall(http, {
          driver: "devin",
          baseDir,
          platform: "darwin",
          arch: "arm64",
          listTarGz: fakeList([
            { name: "devin-cli/bin/", type: "dir" },
            { name: "devin-cli/bin/devin", type: "file" },
          ]),
          extractTarMember: fakeExtract(DEVIN_BINARY, extracts),
        });
        expect(installed).toBe(true);
        expect(extracts).toEqual(["devin-cli/bin/devin"]);
        expect(NodeFS.readFileSync(devinTarget(baseDir, "aarch64-apple-darwin"), "utf8")).toBe(
          DEVIN_BINARY,
        );
      } finally {
        cleanup(baseDir);
      }
    }),
  );

  it.effect("atomically refuses a target that appears before publishing", () =>
    Effect.gen(function* () {
      const baseDir = tempDir();
      try {
        const target = devinTarget(baseDir);
        const http = fakeHttp({
          [DEVIN_MANIFEST_URL]: devinManifest(DEVIN_ARCHIVE),
          [devinUrl("x86_64-unknown-linux")]: DEVIN_ARCHIVE,
        });
        const installed = yield* runInstall(http, {
          driver: "devin",
          baseDir,
          platform: "linux",
          arch: "x64",
          listTarGz: () =>
            Effect.sync(() => {
              NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
              NodeFS.writeFileSync(target, "raced");
              return [{ name: "devin", type: "file" as const }];
            }),
          extractTarMember: fakeExtract(DEVIN_BINARY),
        });
        expect(installed).toBe(false);
        expect(NodeFS.readFileSync(target, "utf8")).toBe("raced");
      } finally {
        cleanup(baseDir);
      }
    }),
  );

  it.effect("refuses corrupted and oversized Muse downloads, enabling nothing", () =>
    Effect.gen(function* () {
      const baseDir = tempDir();
      try {
        const corrupted = fakeHttp({
          [MUSE_CHANNEL_URL]: JSON.stringify(museChannel),
          [MUSE_MANIFEST_URL]: museManifest(MUSE_BINARY),
          [museUrl("muse-x86-linux")]: new TextEncoder().encode("corrupted-muse-bytes!"),
        });
        expect(
          yield* runInstall(corrupted, { driver: "muse", baseDir, platform: "linux", arch: "x64" }),
        ).toBe(false);

        const oversizedManifest = JSON.parse(museManifest(MUSE_BINARY)) as {
          artifacts: Record<string, { size: number }>;
        };
        oversizedManifest.artifacts.x86_linux!.size = 4;
        const oversized = fakeHttp({
          [MUSE_CHANNEL_URL]: JSON.stringify(museChannel),
          [MUSE_MANIFEST_URL]: JSON.stringify(oversizedManifest),
          [museUrl("muse-x86-linux")]: MUSE_BINARY,
        });
        expect(
          yield* runInstall(oversized, { driver: "muse", baseDir, platform: "linux", arch: "x64" }),
        ).toBe(false);
        expect(NodeFS.existsSync(museTarget(baseDir))).toBe(false);
        expect(stagingLeftovers(baseDir, "muse")).toEqual([]);
      } finally {
        cleanup(baseDir);
      }
    }),
  );

  it.effect("refuses redirect responses", () =>
    Effect.gen(function* () {
      const baseDir = tempDir();
      try {
        const http = fakeHttp({
          [MUSE_CHANNEL_URL]: JSON.stringify(museChannel),
          [MUSE_MANIFEST_URL]: museManifest(MUSE_BINARY),
          [museUrl("muse-x86-linux")]: new Response(null, {
            status: 302,
            headers: { location: "https://example.invalid/muse" },
          }),
        });
        expect(
          yield* runInstall(http, { driver: "muse", baseDir, platform: "linux", arch: "x64" }),
        ).toBe(false);
        expect(NodeFS.existsSync(museTarget(baseDir))).toBe(false);
      } finally {
        cleanup(baseDir);
      }
    }),
  );

  it.effect("passes the no-redirect policy to artifact downloads", () =>
    Effect.gen(function* () {
      const baseDir = tempDir();
      try {
        const redirectPolicies = new Map<string, RequestInit["redirect"] | undefined>();
        const responses: Readonly<Record<string, Uint8Array | string>> = {
          [MUSE_CHANNEL_URL]: JSON.stringify(museChannel),
          [MUSE_MANIFEST_URL]: museManifest(MUSE_BINARY),
          [museUrl("muse-x86-linux")]: MUSE_BINARY,
        };
        const fetch = ((input: unknown, init?: RequestInit) => {
          const url = String(input);
          redirectPolicies.set(url, init?.redirect);
          const body = responses[url];
          return Promise.resolve(
            body === undefined
              ? new Response("not found", { status: 404 })
              : new Response(typeof body === "string" ? body : new Uint8Array(body)),
          );
        }) as typeof globalThis.fetch;
        const installed = yield* ensureManagedPeerCliInstalled({
          driver: "muse",
          baseDir,
          platform: "linux",
          arch: "x64",
        }).pipe(
          Effect.provide(Layer.mergeAll(FetchHttpClient.layer, NodeServices.layer)),
          Effect.provideService(FetchHttpClient.Fetch, fetch),
        );
        expect(installed).toBe(true);
        expect(redirectPolicies.get(MUSE_CHANNEL_URL)).toBe("error");
        expect(redirectPolicies.get(MUSE_MANIFEST_URL)).toBe("error");
        expect(redirectPolicies.get(museUrl("muse-x86-linux"))).toBe("error");
      } finally {
        cleanup(baseDir);
      }
    }),
  );

  it.effect("refuses a Devin tar with unexpected paths and never extracts", () =>
    Effect.gen(function* () {
      const baseDir = tempDir();
      try {
        const extracts: Array<string> = [];
        const http = fakeHttp({
          [DEVIN_MANIFEST_URL]: devinManifest(DEVIN_ARCHIVE),
          [devinUrl("x86_64-unknown-linux")]: DEVIN_ARCHIVE,
        });
        const installed = yield* runInstall(http, {
          driver: "devin",
          baseDir,
          platform: "linux",
          arch: "x64",
          listTarGz: fakeList([
            { name: "../escape/devin", type: "file" },
            { name: "devin", type: "other" },
          ]),
          extractTarMember: fakeExtract(DEVIN_BINARY, extracts),
        });
        expect(installed).toBe(false);
        expect(extracts).toEqual([]);
        expect(NodeFS.existsSync(NodePath.join(baseDir, "escape"))).toBe(false);
      } finally {
        cleanup(baseDir);
      }
    }),
  );

  it.effect("refuses existing file and symlink targets without touching them", () =>
    Effect.gen(function* () {
      const baseDir = tempDir();
      try {
        const http = fakeHttp({
          [MUSE_CHANNEL_URL]: JSON.stringify(museChannel),
          [MUSE_MANIFEST_URL]: museManifest(MUSE_BINARY),
          [museUrl("muse-x86-linux")]: MUSE_BINARY,
        });
        const target = museTarget(baseDir);
        NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
        NodeFS.writeFileSync(target, "keep-me", { mode: 0o755 });
        expect(
          yield* runInstall(http, { driver: "muse", baseDir, platform: "linux", arch: "x64" }),
        ).toBe(false);
        expect(NodeFS.readFileSync(target, "utf8")).toBe("keep-me");
        expect(http.requested).not.toContain(museUrl("muse-x86-linux"));

        NodeFS.rmSync(target);
        const victim = NodePath.join(baseDir, "victim");
        NodeFS.writeFileSync(victim, "victim-bytes");
        NodeFS.symlinkSync(victim, target);
        const failed = yield* installManagedPeerCli({
          driver: "muse",
          baseDir,
          platform: "linux",
          arch: "x64",
        }).pipe(Effect.provide(Layer.mergeAll(http.layer, NodeServices.layer)), Effect.exit);
        expect(failed._tag).toBe("Failure");
        expect(NodeFS.readFileSync(victim, "utf8")).toBe("victim-bytes");
        expect(NodeFS.lstatSync(target).isSymbolicLink()).toBe(true);
      } finally {
        cleanup(baseDir);
      }
    }),
  );

  it.effect("refuses a symlinked tools directory before any request", () =>
    Effect.gen(function* () {
      const baseDir = tempDir();
      try {
        const outside = NodePath.join(baseDir, "outside");
        NodeFS.mkdirSync(outside);
        NodeFS.symlinkSync(outside, NodePath.join(baseDir, "tools"));
        const http = fakeHttp({});
        expect(
          yield* runInstall(http, { driver: "muse", baseDir, platform: "linux", arch: "x64" }),
        ).toBe(false);
        expect(http.requested).toEqual([]);
        expect(NodeFS.readdirSync(outside)).toEqual([]);
      } finally {
        cleanup(baseDir);
      }
    }),
  );

  it.effect("removes only its own published file when verification fails", () =>
    Effect.gen(function* () {
      const baseDir = tempDir();
      try {
        const http = fakeHttp({
          [MUSE_CHANNEL_URL]: JSON.stringify(museChannel),
          [MUSE_MANIFEST_URL]: museManifest(MUSE_BINARY),
          [museUrl("muse-x86-linux")]: MUSE_BINARY,
        });
        const installed = yield* runInstall(http, {
          driver: "muse",
          baseDir,
          platform: "linux",
          arch: "x64",
          verifyInstalled: () => Effect.succeed(false),
        });
        expect(installed).toBe(false);
        expect(NodeFS.existsSync(museTarget(baseDir))).toBe(false);
        const failed = yield* installManagedPeerCli({
          driver: "muse",
          baseDir,
          platform: "linux",
          arch: "x64",
          verifyInstalled: () => Effect.succeed(false),
        }).pipe(Effect.provide(Layer.mergeAll(http.layer, NodeServices.layer)), Effect.exit);
        expect(failed._tag).toBe("Failure");
        expect(NodeFS.existsSync(museTarget(baseDir))).toBe(false);
      } finally {
        cleanup(baseDir);
      }
    }),
  );

  it.effect("fails closed on an unsupported platform and creates nothing", () =>
    Effect.gen(function* () {
      const baseDir = tempDir();
      try {
        const http = fakeHttp({});
        expect(
          yield* runInstall(http, { driver: "devin", baseDir, platform: "win32", arch: "x64" }),
        ).toBe(false);
        expect(http.requested).toEqual([]);
        expect(NodeFS.readdirSync(baseDir)).toEqual([]);
      } finally {
        cleanup(baseDir);
      }
    }),
  );
});
