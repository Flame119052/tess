// oxlint-disable effecttsgo/node-builtin-import -- POSIX fixture binaries need executable mode bits and symlinks.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { describe, expect, vi } from "vite-plus/test";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import { ProviderHost } from "@t3tools/provider-core/server/ProviderHost";
import { ProviderInstanceId } from "@t3tools/contracts";
import { writeFakeCli } from "@t3tools/provider-testing/fakeCli";
import { MuseSettings } from "../settings.ts";
import { compareMuseVersionsDescending, findManagedMuseBinaryOrNull } from "./managedBinary.ts";
import * as MuseUsageHome from "./MuseUsageHome.ts";
import { museUsageReader } from "./usage.ts";
import { checkMuseProviderStatus } from "./status.ts";
import type { MuseSdkHost } from "./sdk.ts";

const settings = Schema.decodeSync(MuseSettings);
const tempDir = (): string => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "managed-muse-"));
const cleanup = (dir: string): void => NodeFS.rmSync(dir, { recursive: true, force: true });
const managedFile = (baseDir: string, version: string) =>
  NodePath.join(baseDir, "tools", "muse", version, "muse");
const writeManaged = (baseDir: string, version: string, contents = "binary", mode = 0o755) => {
  const file = managedFile(baseDir, version);
  NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
  NodeFS.writeFileSync(file, contents, { mode });
  return file;
};

const find = (baseDir: string, platform = "linux") =>
  findManagedMuseBinaryOrNull({ baseDir, platform }).pipe(Effect.provide(NodeServices.layer));

describe("managed Muse binary discovery", () => {
  it("orders versions numerically, including build suffixes", () => {
    expect(
      ["1.9.0", "1.10.0", "1.4.28-R10562.1", "1.4.28-R10562.0"].sort(compareMuseVersionsDescending),
    ).toEqual(["1.10.0", "1.9.0", "1.4.28-R10562.1", "1.4.28-R10562.0"]);
  });

  it.effect("finds the highest verified managed binary and rejects win32", () =>
    Effect.gen(function* () {
      const baseDir = tempDir();
      try {
        writeManaged(baseDir, "1.9.0");
        const newest = writeManaged(baseDir, "1.10.0");
        writeManaged(baseDir, "1.4.28-R10562.1");
        expect(yield* find(baseDir)).toBe(newest);
        expect(yield* find(baseDir, "win32")).toBeNull();
        expect(yield* find(NodePath.join(baseDir, "missing"))).toBeNull();
      } finally {
        cleanup(baseDir);
      }
    }),
  );

  it.effect("skips non-executable, empty, symlinked, and staging entries", () =>
    Effect.gen(function* () {
      const baseDir = tempDir();
      try {
        writeManaged(baseDir, "9.0.0", "binary", 0o644);
        writeManaged(baseDir, "8.0.0", "");
        const good = writeManaged(baseDir, "1.0.0");
        const linkedDir = NodePath.join(baseDir, "tools", "muse", "7.0.0");
        NodeFS.mkdirSync(NodePath.join(baseDir, "elsewhere"), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(baseDir, "elsewhere", "muse"), "binary", {
          mode: 0o755,
        });
        NodeFS.symlinkSync(NodePath.join(baseDir, "elsewhere"), linkedDir);
        writeManaged(baseDir, ".install-staging");
        expect(yield* find(baseDir)).toBe(good);

        const linkTarget = NodePath.join(baseDir, "elsewhere", "muse");
        NodeFS.rmSync(NodePath.join(baseDir, "tools", "muse", "1.0.0", "muse"));
        NodeFS.symlinkSync(linkTarget, NodePath.join(baseDir, "tools", "muse", "1.0.0", "muse"));
        expect(yield* find(baseDir)).toBeNull();

        NodeFS.rmSync(NodePath.join(baseDir, "tools"), { recursive: true });
        NodeFS.symlinkSync(NodePath.join(baseDir, "elsewhere"), NodePath.join(baseDir, "tools"));
        expect(yield* find(baseDir)).toBeNull();
      } finally {
        cleanup(baseDir);
      }
    }),
  );

  it.effect("reports ready through status when given the managed binary path", () =>
    Effect.gen(function* () {
      const baseDir = tempDir();
      try {
        const dir = NodePath.join(baseDir, "tools", "muse", "1.0.3-R2198.1");
        NodeFS.mkdirSync(dir, { recursive: true });
        const binaryPath = writeFakeCli({
          directory: dir,
          name: "muse",
          source: 'process.stdout.write("muse 1.0.3-R2198.1\\n");',
        });
        const found = yield* find(baseDir);
        expect(found).toBe(binaryPath);
        const host: MuseSdkHost = {
          initializeResult: { grantedCapabilities: [] },
          connection: {
            request: vi.fn(async () => ({
              providerId: "meta",
              models: [
                {
                  modelId: "muse-wonder-1.0",
                  displayLabel: "Muse",
                  providerId: "meta",
                  isDefault: true,
                },
              ],
            })),
            command: vi.fn(async () => ({})),
            mintCommandId: () => "test-command",
            onNotification: () => {},
            onServerRequest: () => {},
            onProtocolError: () => {},
            closed: new Promise(() => {}),
          },
          exited: new Promise(() => {}),
          close: vi.fn(async () => {}),
        };
        const snapshot = yield* checkMuseProviderStatus(
          settings({ enabled: true, binaryPath: found ?? "" }),
          undefined,
          undefined,
          async () => host,
        );
        expect(snapshot.status).toBe("ready");
        expect(snapshot.version).toBe("1.0.3-R2198.1");
      } finally {
        cleanup(baseDir);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("usage discovery uses the managed binary only when PATH has no muse", () =>
    Effect.gen(function* () {
      const {
        paths: { baseDir },
      } = yield* ProviderHost;
      const pathBin = NodePath.join(baseDir, "path-bin");
      const managed = writeManaged(baseDir, "1.2.3");
      NodeFS.mkdirSync(pathBin, { recursive: true });
      const seen: Array<string> = [];
      const usageHome = Layer.succeed(MuseUsageHome.MuseUsageHome, {
        resolve: ({ binaryPath }: { readonly binaryPath: string }) =>
          Effect.sync(() => {
            seen.push(binaryPath);
            return Option.some("/muse-home");
          }),
      });
      const run = (pathEnv: string, binaryPath = "muse") =>
        museUsageReader
          .directories(
            {
              instanceId: ProviderInstanceId.make("muse"),
              configured: false,
              config: settings({ enabled: true, binaryPath }),
              environment: { PATH: pathEnv },
            },
            { awaitRefresh: false },
          )
          .pipe(
            Effect.provide(usageHome),
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(HostProcess.HomeDirectory, "/test-home"),
            Effect.provideService(HostProcess.Environment, {}),
          );
      expect(yield* run(pathBin)).toEqual([
        { dir: "/muse-home/sessions", fileName: "session.jsonl" },
      ]);
      expect(seen).toEqual([managed]);

      // A distinct PATH value avoids resolveCommandPath's short-lived null cache.
      const pathBin2 = NodePath.join(baseDir, "path-bin-2");
      NodeFS.mkdirSync(pathBin2, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(pathBin2, "muse"), "path-binary", { mode: 0o755 });
      expect(yield* run(pathBin2)).toEqual([
        { dir: "/muse-home/sessions", fileName: "session.jsonl" },
      ]);
      expect(seen).toEqual([managed, "muse"]);
      expect(yield* run(pathBin, "/custom/muse")).toEqual([
        { dir: "/muse-home/sessions", fileName: "session.jsonl" },
      ]);
      expect(seen).toEqual([managed, "muse", "/custom/muse"]);
    }).pipe(Effect.provide(TestProviderHost.layer().pipe(Layer.provideMerge(NodeServices.layer)))),
  );
});
