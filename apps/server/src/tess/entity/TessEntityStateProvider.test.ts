// oxlint-disable effecttsgo/node-builtin-import -- tests synchronous filesystem helper behavior directly.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  emptyTessEntityPortableState,
  EnvironmentId,
  type TessEntityArtifact,
  type TessEntityChange,
  type TessSessionStatus,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import { ServerSecretStore } from "../../auth/ServerSecretStore.ts";
import { ServerConfig } from "../../config.ts";
import { ServerEnvironment } from "../../environment/ServerEnvironment.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import * as TessKernel from "../TessKernelService.ts";
import { TessLiveAwarenessService } from "../TessLiveAwarenessService.ts";
import { tessHomeRootFor } from "../TessMachineSetupService.ts";
import { TessProactiveService } from "../TessProactiveService.ts";
import { TessRuntimeService } from "../TessRuntimeService.ts";
import { TessEntityStateProvider } from "./TessEntityService.ts";
import { appendChange } from "./TessEntityStore.ts";
import {
  layerRuntimeStateProvider,
  listMergeConflictFiles,
  TRACES_CAPTURE_LIMIT_BYTES,
  prepareRestoredTessHome,
  writeMergeConflict,
} from "./TessEntityStateProvider.ts";

const homeArtifact = (relativePath: string, contents: string): TessEntityArtifact => {
  const bytes = Buffer.from(contents, "utf8");
  return {
    path: `home/${relativePath}`,
    bytesBase64: bytes.toString("base64"),
    sha256: NodeCrypto.createHash("sha256").update(bytes).digest("hex"),
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
};

const testProvider = (
  baseDir: string,
  fileSystem: FileSystem.FileSystem,
  sessionStatus?: () => TessSessionStatus,
) => {
  expect(tessHomeRootFor(baseDir)).toBe(NodePath.join(baseDir, "tess-home"));
  const config = ServerConfig.layerTest(".", baseDir).pipe(Layer.provide(NodeServices.layer));
  return layerRuntimeStateProvider.pipe(
    Layer.provide(
      Layer.mergeAll(
        config,
        TessKernel.layer.pipe(Layer.provide(config)),
        Layer.mock(TessRuntimeService)({
          setMigrationMode: () => Effect.void,
          exportPortableState: Effect.succeed({
            conversations:
              sessionStatus === undefined
                ? []
                : [{ sessionId: "tess", messages: [], updatedAt: "2026-12-11T00:00:00.000Z" }],
            pendingConfirmations: [],
            activeTurns: [],
          }),
          importPortableState: () => Effect.void,
          ...(sessionStatus === undefined
            ? {}
            : { sessionStatus: () => Effect.sync(sessionStatus) }),
        }),
        Layer.mock(TessProactiveService)({
          exportState: Effect.succeed(emptyTessEntityPortableState.proactive),
          importState: () => Effect.void,
        }),
        Layer.mock(TessLiveAwarenessService)({
          exportState: Effect.succeed(emptyTessEntityPortableState.live),
          importState: () => Effect.void,
        }),
        Layer.mock(ServerSettingsService)({ getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS) }),
        Layer.mock(ServerSecretStore)({}),
        Layer.mock(ServerEnvironment)({
          getDescriptor: Effect.succeed({
            environmentId: EnvironmentId.make("trial-environment"),
            label: "Entity snapshot test",
            platform: { os: "linux", arch: "x64" },
            serverVersion: "0.0.0-test",
            capabilities: { repositoryIdentity: true },
          }),
        }),
        Layer.succeed(FileSystem.FileSystem, fileSystem),
      ),
    ),
    Layer.provide(NodeServices.layer),
  );
};

describe("portable state capture", () => {
  it.effect("signs only what replicates, and carries only the recent end of traces", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "tess-capture-signature-" });
      const stateDir = (yield* ServerConfig.pipe(
        Effect.provide(
          ServerConfig.layerTest(".", baseDir).pipe(Layer.provide(NodeServices.layer)),
        ),
      )).stateDir;
      const tracesPath = NodePath.join(stateDir, "tess", "traces.jsonl");
      const line = (index: number) => `${JSON.stringify({ index, pad: "x".repeat(1_000) })}\n`;
      yield* fs.makeDirectory(NodePath.dirname(tracesPath), { recursive: true });
      yield* fs.writeFileString(
        tracesPath,
        Array.from({ length: 3_000 }, (_, index) => line(index)).join(""),
      );
      yield* Effect.gen(function* () {
        const provider = yield* TessEntityStateProvider;
        const first = yield* provider.changeSignature;
        expect(yield* provider.changeSignature).toBe(first);
        NodeFS.appendFileSync(tracesPath, line(3_000));
        expect(yield* provider.changeSignature).toBe(first);
        const note = NodePath.join(baseDir, "tess-home", "mind", "note.md");
        yield* fs.makeDirectory(NodePath.dirname(note), { recursive: true });
        yield* fs.writeFileString(note, "a new memory\n");
        expect(yield* provider.changeSignature).not.toBe(first);

        const traces = (yield* provider.capture).artifacts.find(
          (artifact) => artifact.path === "traces.jsonl",
        );
        const text = Buffer.from(traces?.bytesBase64 ?? "", "base64").toString("utf8");
        expect(text.length).toBeLessThanOrEqual(TRACES_CAPTURE_LIMIT_BYTES);
        expect(text.startsWith('{"index":')).toBe(true);
        expect(text.endsWith(line(3_000))).toBe(true);
        expect(traces?.sha256).toBe(NodeCrypto.createHash("sha256").update(text).digest("hex"));
      }).pipe(Effect.provide(testProvider(baseDir, fs)));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("signs a session's state but not how long it has been idle", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "tess-capture-session-" });
      let status: TessSessionStatus = {
        sessionId: "tess",
        state: "active",
        maintainSession: false,
        idleMs: 0,
        inactivityTimeoutMs: 600_000,
        endPromptGraceMs: 30_000,
        promptExpiresAt: null,
      };
      yield* Effect.gen(function* () {
        const provider = yield* TessEntityStateProvider;
        const first = yield* provider.changeSignature;
        status = { ...status, idleMs: 5_000 };
        expect(yield* provider.changeSignature).toBe(first);
        status = { ...status, maintainSession: true };
        expect(yield* provider.changeSignature).not.toBe(first);
      }).pipe(Effect.provide(testProvider(baseDir, fs, () => status)));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("captures stable artifacts when a Git file disappears after enumeration", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "tess-capture-race-" });
      const home = NodePath.join(baseDir, "tess-home");
      const gitHead = NodePath.join(home, ".git", "HEAD");
      const volatileFile = NodePath.join(home, ".git", "COMMIT_EDITMSG");
      const mindFile = NodePath.join(home, "mind", "trial-note.md");
      yield* fs.makeDirectory(NodePath.dirname(gitHead), { recursive: true });
      yield* fs.makeDirectory(NodePath.dirname(mindFile), { recursive: true });
      yield* fs.writeFileString(gitHead, "ref: refs/heads/main\n");
      yield* fs.writeFileString(volatileFile, "a completed commit\n");
      yield* fs.writeFileString(mindFile, "preserve this\n");
      const racingFileSystem = FileSystem.FileSystem.of({
        ...fs,
        readFile: (filePath) =>
          filePath === volatileFile
            ? fs.remove(filePath).pipe(Effect.andThen(fs.readFile(filePath)))
            : fs.readFile(filePath),
      });
      const snapshot = yield* Effect.flatMap(
        TessEntityStateProvider,
        (provider) => provider.capture,
      ).pipe(Effect.provide(testProvider(baseDir, racingFileSystem)));

      expect(yield* fs.exists(volatileFile)).toBe(false);
      expect(
        snapshot.artifacts.map(({ path, bytesBase64 }) => [
          path,
          Buffer.from(bytesBase64, "base64").toString("utf8"),
        ]),
      ).toEqual([
        ["home/.git/HEAD", "ref: refs/heads/main\n"],
        ["home/mind/trial-note.md", "preserve this\n"],
      ]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("captures a complete Tess home while restoring a replica", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "tess-capture-restore-" });
      const home = NodePath.join(baseDir, "tess-home");
      const notePath = NodePath.join(home, "mind", "trial-note.md");
      const restoreWriting = yield* Deferred.make<void>();
      const allowRestore = yield* Deferred.make<void>();
      const artifact = homeArtifact("mind/trial-note.md", "replicated note\n");
      yield* fs.makeDirectory(NodePath.dirname(notePath), { recursive: true });
      yield* fs.writeFileString(notePath, "original note\n");
      const pausingFileSystem = FileSystem.FileSystem.of({
        ...fs,
        exists: (path) => Effect.sync(() => NodeFS.existsSync(path)),
        rename: (source, destination) =>
          destination === notePath
            ? Deferred.succeed(restoreWriting, undefined).pipe(
                Effect.andThen(Deferred.await(allowRestore)),
                Effect.andThen(fs.rename(source, destination)),
              )
            : fs.rename(source, destination),
      });
      yield* Effect.gen(function* () {
        const provider = yield* TessEntityStateProvider;
        yield* provider.capture;
        const restoring = yield* provider
          .restore({ ...emptyTessEntityPortableState, artifacts: [artifact] })
          .pipe(Effect.forkChild);
        yield* Effect.raceFirst(Deferred.await(restoreWriting), Fiber.join(restoring));
        const capturing = yield* provider.capture.pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        yield* Deferred.succeed(allowRestore, undefined);
        yield* Fiber.join(restoring);
        const snapshot = yield* Fiber.join(capturing);
        expect(snapshot.artifacts).toEqual([
          expect.objectContaining({ path: artifact.path, sha256: artifact.sha256 }),
        ]);
      }).pipe(Effect.provide(testProvider(baseDir, pausingFileSystem)));
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("portable state restore", () => {
  it.effect("replaces a read-only Git object on repeated restores", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "tess-readonly-object-" });
      const relativePath = ".git/objects/72/test-object";
      const destination = NodePath.join(baseDir, "tess-home", relativePath);
      yield* fs.makeDirectory(NodePath.dirname(destination), { recursive: true });
      yield* fs.writeFileString(destination, "original object");

      yield* Effect.gen(function* () {
        const provider = yield* TessEntityStateProvider;
        for (const contents of ["first replica", "second replica"]) {
          yield* fs.chmod(destination, 0o444);
          yield* provider.restore({
            ...emptyTessEntityPortableState,
            artifacts: [homeArtifact(relativePath, contents)],
          });
          expect(yield* fs.readFileString(destination)).toBe(contents);
        }
      }).pipe(Effect.provide(testProvider(baseDir, fs)));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("preserves local-only home files across repeated replica restores", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "tess-local-artifact-" });
      const home = NodePath.join(baseDir, "tess-home");
      const localEnv = NodePath.join(home, ".env");
      const localSecret = NodePath.join(home, "mind", "local.secret");
      const largeFile = NodePath.join(home, "large-output.bin");
      const obsoleteFile = NodePath.join(home, "obsolete.md");
      const excludedFileSize = 8 * 1024 * 1024 + 1;
      yield* fs.makeDirectory(NodePath.dirname(localSecret), { recursive: true });
      yield* fs.writeFileString(localEnv, "LOCAL_FIXTURE=keep\n");
      yield* fs.writeFileString(localSecret, "local only\n");
      yield* fs.writeFileString(largeFile, "large local file\n");
      yield* fs.truncate(largeFile, excludedFileSize);
      yield* fs.writeFileString(obsoleteFile, "old managed artifact\n");
      const snapshot = yield* Effect.gen(function* () {
        const provider = yield* TessEntityStateProvider;
        for (const text of ["first replica\n", "second replica\n"]) {
          yield* provider.restore({
            ...emptyTessEntityPortableState,
            artifacts: [homeArtifact("README.md", text)],
          });
        }
        return yield* provider.capture;
      }).pipe(Effect.provide(testProvider(baseDir, fs)));

      expect(yield* fs.readFileString(localEnv)).toBe("LOCAL_FIXTURE=keep\n");
      expect(yield* fs.readFileString(localSecret)).toBe("local only\n");
      expect(Number((yield* fs.stat(largeFile)).size)).toBe(excludedFileSize);
      expect(yield* fs.exists(obsoleteFile)).toBe(false);
      expect(yield* fs.readFileString(NodePath.join(home, "README.md"))).toBe("second replica\n");
      expect(snapshot.artifacts.map(({ path }) => path)).toEqual(["home/README.md"]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("appendChange retention", () => {
  it("caps retained full-state changes so entity-store.json does not grow unboundedly", () => {
    let changes: ReadonlyArray<TessEntityChange> = [];
    for (let i = 1; i <= 30; i += 1) {
      changes = appendChange(changes, {
        sequence: i,
        generation: 1,
        hostId: "host-a",
        createdAt: "2026-01-01T00:00:00.000Z",
        kind: "state",
        state: emptyTessEntityPortableState,
      });
    }
    expect(changes.length).toBeLessThanOrEqual(16);
    expect(changes.at(-1)?.sequence).toBe(30);
  });
});

describe("prepareRestoredTessHome", () => {
  it("preserves scratch directory and keeps at most one pre-migration backup across repeated restores", () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "tess-home-restore-"));
    try {
      const homeRoot = NodePath.join(root, "tess-home");
      NodeFS.mkdirSync(NodePath.join(homeRoot, "scratch"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(homeRoot, "README.md"), "initial\n");

      prepareRestoredTessHome(homeRoot, new Set());
      expect(NodeFS.existsSync(NodePath.join(homeRoot, "scratch"))).toBe(true);

      NodeFS.writeFileSync(NodePath.join(homeRoot, "README.md"), "replicated-1\n");
      prepareRestoredTessHome(homeRoot, new Set());
      NodeFS.writeFileSync(NodePath.join(homeRoot, "README.md"), "replicated-2\n");
      prepareRestoredTessHome(homeRoot, new Set());

      const backups = NodeFS.readdirSync(root).filter((entry) =>
        entry.startsWith("tess-home.pre-migration"),
      );
      expect(backups).toHaveLength(1);
      // A fresh backup replaces the old one, so it holds the latest pre-restore content.
      expect(NodeFS.readFileSync(NodePath.join(root, backups[0]!, "README.md"), "utf8")).toBe(
        "replicated-2\n",
      );
      expect(NodeFS.existsSync(NodePath.join(homeRoot, "scratch"))).toBe(true);
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps scratch content local-only across restores", () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "tess-home-scratch-"));
    try {
      const homeRoot = NodePath.join(root, "tess-home");
      NodeFS.mkdirSync(NodePath.join(homeRoot, "scratch"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(homeRoot, "scratch", "pad.txt"), "local work\n");

      prepareRestoredTessHome(homeRoot, new Set());

      expect(NodeFS.readFileSync(NodePath.join(homeRoot, "scratch", "pad.txt"), "utf8")).toBe(
        "local work\n",
      );
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });

  it("caps the pre-migration backup at the 24 MiB migration snapshot limit", () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "tess-home-backup-cap-"));
    try {
      const homeRoot = NodePath.join(root, "tess-home");
      NodeFS.mkdirSync(homeRoot, { recursive: true });
      const chunk = Buffer.alloc(7 * 1024 * 1024, 1);
      for (const name of ["a.bin", "b.bin", "c.bin", "d.bin"]) {
        NodeFS.writeFileSync(NodePath.join(homeRoot, name), chunk);
      }

      prepareRestoredTessHome(homeRoot, new Set());

      const backup = `${homeRoot}.pre-migration`;
      expect(NodeFS.existsSync(NodePath.join(backup, "a.bin"))).toBe(true);
      expect(NodeFS.existsSync(NodePath.join(backup, "c.bin"))).toBe(true);
      expect(NodeFS.existsSync(NodePath.join(backup, "d.bin"))).toBe(false);
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });

  it("rewrites a corrupted conflict copy on dedupe instead of trusting it", () => {
    const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "tess-conflict-"));
    try {
      const input = {
        at: "1970-01-01T00:00:00.000Z",
        sourceHostId: "vps",
        kind: "settings" as const,
        contentJson: JSON.stringify({ ttsRate: 1.9 }),
      };
      writeMergeConflict(home, input);
      const [record] = listMergeConflictFiles(home);
      const file = NodePath.join(home, ".tess-merge-conflicts", `${record!.id}.json`);
      NodeFS.writeFileSync(file, '{"torn":');

      writeMergeConflict(home, input);

      const reread = JSON.parse(NodeFS.readFileSync(file, "utf8"));
      expect(reread.contentJson).toBe(input.contentJson);
      expect(
        NodeFS.readdirSync(NodePath.join(home, ".tess-merge-conflicts")).filter((name) =>
          name.includes(".tmp"),
        ),
      ).toEqual([]);
    } finally {
      NodeFS.rmSync(home, { recursive: true, force: true });
    }
  });

  it("lists conflict copies from metadata alone, sized in UTF-8 bytes", () => {
    const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "tess-conflict-"));
    try {
      const contentJson = JSON.stringify({ note: "é".repeat(1000) });
      writeMergeConflict(home, {
        at: "1970-01-01T00:00:00.000Z",
        sourceHostId: "vps",
        kind: "kernelDatabase",
        contentJson,
      });
      const [record] = listMergeConflictFiles(home);
      // Listing never parses the big payload: a payload that no longer parses still lists.
      NodeFS.writeFileSync(
        NodePath.join(home, ".tess-merge-conflicts", `${record!.id}.json`),
        "not json",
      );
      expect(listMergeConflictFiles(home)).toEqual([
        {
          id: record!.id,
          at: "1970-01-01T00:00:00.000Z",
          kind: "kernelDatabase",
          sizeBytes: Buffer.byteLength(contentJson, "utf8"),
        },
      ]);
      expect(record!.sizeBytes).toBeGreaterThan(contentJson.length);
    } finally {
      NodeFS.rmSync(home, { recursive: true, force: true });
    }
  });
});
