import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import { beforeEach, vi } from "vite-plus/test";

const { electronSafeStorage } = vi.hoisted(() => ({
  electronSafeStorage: {
    isEncryptionAvailable: vi.fn(),
    encryptString: vi.fn(),
    decryptString: vi.fn(),
    getSelectedStorageBackend: vi.fn(),
  },
}));

vi.mock("electron", () => ({
  safeStorage: electronSafeStorage,
}));

const legacyElectronPayload = (value: string) =>
  Buffer.concat([Buffer.from("v10", "utf8"), Buffer.alloc(16), Buffer.from(value, "utf8")]);

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as ElectronSafeStorage from "./ElectronSafeStorage.ts";

function layerFor(baseDir: string, platform: NodeJS.Platform = "darwin") {
  const dependencies = Layer.mergeAll(
    NodeServices.layer,
    Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
      platform,
      stateDir: `${baseDir}/userdata`,
    } as DesktopEnvironment.DesktopEnvironment["Service"]),
  );
  return Layer.effect(ElectronSafeStorage.ElectronSafeStorage, ElectronSafeStorage.make).pipe(
    Layer.provideMerge(dependencies),
  );
}

const withFreshSafeStorage = <A, E, R>(
  baseDir: string,
  effect: Effect.Effect<A, E, R | ElectronSafeStorage.ElectronSafeStorage>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const context = yield* Layer.build(layerFor(baseDir));
      return yield* effect.pipe(Effect.provide(context));
    }),
  );

const withSafeStorage = <A, E, R>(
  effect: (baseDir: string) => Effect.Effect<A, E, R | ElectronSafeStorage.ElectronSafeStorage>,
  platform: NodeJS.Platform = "darwin",
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const baseDir = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "t3-electron-safe-storage-test-",
    });
    return yield* effect(baseDir).pipe(Effect.provide(layerFor(baseDir, platform)));
  }).pipe(Effect.provide(NodeServices.layer));

/** Runs an effect with the app's warnings captured, so a launch can be checked for its attempts. */
const withWarningLog = <A, E, R>(effect: Effect.Effect<A, E, R>) => {
  const warnings: string[] = [];
  const logger = Logger.make(({ logLevel, message }) => {
    if (logLevel === "Warn") warnings.push(String([message].flat()[0]));
  });
  return effect.pipe(
    Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
    Effect.map((value) => ({ value, warnings })),
  );
};

describe("ElectronSafeStorage", () => {
  beforeEach(() => {
    electronSafeStorage.isEncryptionAvailable.mockReset().mockReturnValue(true);
    electronSafeStorage.encryptString.mockReset().mockImplementation(legacyElectronPayload);
    electronSafeStorage.decryptString.mockReset().mockImplementation((value: Buffer) => {
      if (
        value.length < 19 ||
        value.subarray(0, 3).toString("utf8") !== "v10" ||
        !value.subarray(3, 19).equals(Buffer.alloc(16))
      ) {
        throw new Error("denied");
      }
      return value.subarray(19).toString("utf8");
    });
    electronSafeStorage.getSelectedStorageBackend.mockReset().mockReturnValue("basic");
  });

  it.effect("encrypts and decrypts with the file-backed key format", () =>
    withSafeStorage(() =>
      Effect.gen(function* () {
        const safeStorage = yield* ElectronSafeStorage.ElectronSafeStorage;
        const encrypted = yield* safeStorage.encryptString("connection secrets");

        assert.equal(Buffer.from(encrypted).subarray(0, 4).toString("utf8"), "t3k1");
        assert.equal(electronSafeStorage.encryptString.mock.calls.length, 0);
        assert.equal(yield* safeStorage.decryptString(encrypted), "connection secrets");
        const tampered = Uint8Array.from(encrypted);
        tampered[tampered.length - 1] = (tampered[tampered.length - 1] ?? 0) ^ 1;
        const tamperedError = yield* Effect.flip(safeStorage.decryptString(tampered));
        assert.equal(tamperedError._tag, "ElectronSafeStorageDecryptError");
        const corruptedMagic = Uint8Array.from(encrypted);
        corruptedMagic[1] = (corruptedMagic[1] ?? 0) ^ 1;
        const corruptedMagicError = yield* Effect.flip(safeStorage.decryptString(corruptedMagic));
        assert.equal(corruptedMagicError._tag, "ElectronSafeStorageDecryptError");
        assert.equal(electronSafeStorage.decryptString.mock.calls.length, 0);
      }),
    ),
  );

  it.effect("keeps Electron safe storage outside macOS", () =>
    withSafeStorage(
      (baseDir) =>
        Effect.gen(function* () {
          const safeStorage = yield* ElectronSafeStorage.ElectronSafeStorage;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const encrypted = yield* safeStorage.encryptString("connection secrets");

          assert.equal(Buffer.from(encrypted).subarray(0, 3).toString("utf8"), "v10");
          assert.equal(yield* safeStorage.decryptString(encrypted), "connection secrets");
          assert.equal(electronSafeStorage.encryptString.mock.calls.length, 1);
          assert.equal(electronSafeStorage.decryptString.mock.calls.length, 1);
          assert.isFalse(
            yield* fileSystem.exists(path.join(baseDir, "userdata", ".safe-storage-key")),
          );
        }),
      "linux",
    ),
  );

  it.effect("creates the key file privately and reuses it", () =>
    withSafeStorage((baseDir) =>
      Effect.gen(function* () {
        const safeStorage = yield* ElectronSafeStorage.ElectronSafeStorage;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const keyPath = path.join(baseDir, "userdata", ".safe-storage-key");

        yield* safeStorage.encryptString("first");
        const firstKey = yield* fileSystem.readFile(keyPath);
        const stat = yield* fileSystem.stat(keyPath);
        yield* safeStorage.encryptString("second");
        const secondKey = yield* fileSystem.readFile(keyPath);
        const firstEncrypted = yield* safeStorage.encryptString("across service instances");
        const decryptedByNextInstance = yield* withFreshSafeStorage(
          baseDir,
          Effect.gen(function* () {
            const nextSafeStorage = yield* ElectronSafeStorage.ElectronSafeStorage;
            return yield* nextSafeStorage.decryptString(firstEncrypted);
          }),
        );

        assert.equal(firstKey.length, 32);
        assert.equal(stat.mode & 0o777, 0o600);
        assert.deepEqual(secondKey, firstKey);
        assert.equal(decryptedByNextInstance, "across service instances");

        yield* fileSystem.chmod(keyPath, 0o644);
        yield* withFreshSafeStorage(
          baseDir,
          Effect.gen(function* () {
            const nextSafeStorage = yield* ElectronSafeStorage.ElectronSafeStorage;
            return yield* nextSafeStorage.encryptString("repairs key permissions");
          }),
        );
        assert.equal((yield* fileSystem.stat(keyPath)).mode & 0o777, 0o600);
      }),
    ),
  );

  it.effect("does not create a replacement key when reading migrated data", () =>
    withSafeStorage((baseDir) =>
      Effect.gen(function* () {
        const safeStorage = yield* ElectronSafeStorage.ElectronSafeStorage;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const keyPath = path.join(baseDir, "userdata", ".safe-storage-key");
        const encrypted = yield* safeStorage.encryptString("already migrated");
        yield* fileSystem.remove(keyPath);

        const result = yield* withFreshSafeStorage(
          baseDir,
          Effect.gen(function* () {
            const nextSafeStorage = yield* ElectronSafeStorage.ElectronSafeStorage;
            const error = yield* Effect.flip(nextSafeStorage.decryptString(encrypted));
            const replacement = yield* nextSafeStorage.encryptString("replacement secret");
            const roundTrip = yield* nextSafeStorage.decryptString(replacement);
            return { error, roundTrip };
          }),
        );

        assert.equal(result.error._tag, "ElectronSafeStorageDecryptError");
        assert.equal(result.roundTrip, "replacement secret");
        assert.isTrue(yield* fileSystem.exists(keyPath));
      }),
    ),
  );

  it.effect("keeps the migrated catalog and saved environments across two fresh starts", () =>
    withSafeStorage((baseDir) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const stateDir = path.join(baseDir, "userdata");
        const catalogPath = path.join(stateDir, "connection-catalog.json");
        const environmentsPath = path.join(stateDir, "saved-environments.json");
        const catalog = '{"schemaVersion":1,"targets":[],"profiles":[],"credentials":[]}';
        yield* fileSystem.makeDirectory(stateDir, { recursive: true });
        yield* fileSystem.writeFileString(
          catalogPath,
          `{
            // Lenient JSON is valid for the stored document.
            "version": 1,
            "encryptedCatalog": "${legacyElectronPayload(catalog).toString("base64")}",
          }\n`,
        );
        yield* fileSystem.writeFileString(
          environmentsPath,
          `${JSON.stringify({
            version: 1,
            records: [
              {
                environmentId: "environment-1",
                encryptedBearerToken: legacyElectronPayload("saved-token").toString("base64"),
              },
            ],
          })}\n`,
        );

        yield* ElectronSafeStorage.migrateLegacyDocuments;

        const marker = JSON.parse(
          yield* fileSystem.readFileString(path.join(stateDir, ".safe-storage-verified")),
        );
        assert.deepEqual(Object.keys(marker).sort(), ["verifiedAt", "version"]);
        assert.equal(marker.version, 1);
        assert.isFinite(Date.parse(marker.verifiedAt));

        const migratedCatalog = JSON.parse(yield* fileSystem.readFileString(catalogPath)) as {
          encryptedCatalog: string;
        };
        const migratedEnvironments = JSON.parse(
          yield* fileSystem.readFileString(environmentsPath),
        ) as { records: Array<{ encryptedBearerToken: string }> };
        const migratedCatalogPayload = Buffer.from(migratedCatalog.encryptedCatalog, "base64");
        const migratedTokenPayload = Buffer.from(
          migratedEnvironments.records[0]?.encryptedBearerToken ?? "",
          "base64",
        );

        assert.equal(migratedCatalogPayload.subarray(0, 4).toString("utf8"), "t3k1");
        assert.equal(migratedTokenPayload.subarray(0, 4).toString("utf8"), "t3k1");
        assert.equal(electronSafeStorage.decryptString.mock.calls.length, 2);

        const migratedCatalogDocument = yield* fileSystem.readFileString(catalogPath);
        const migratedEnvironmentsDocument = yield* fileSystem.readFileString(environmentsPath);
        electronSafeStorage.decryptString.mockClear();
        electronSafeStorage.decryptString.mockImplementation(() => {
          throw new Error("the old Keychain item is unavailable");
        });
        const verifyFreshStart = withFreshSafeStorage(
          baseDir,
          Effect.gen(function* () {
            yield* ElectronSafeStorage.migrateLegacyDocuments;
            const safeStorage = yield* ElectronSafeStorage.ElectronSafeStorage;
            assert.equal(yield* safeStorage.decryptString(migratedCatalogPayload), catalog);
            assert.equal(yield* safeStorage.decryptString(migratedTokenPayload), "saved-token");
          }),
        );
        yield* verifyFreshStart;
        yield* verifyFreshStart;
        assert.equal(yield* fileSystem.readFileString(catalogPath), migratedCatalogDocument);
        assert.equal(
          yield* fileSystem.readFileString(environmentsPath),
          migratedEnvironmentsDocument,
        );
        assert.equal(electronSafeStorage.decryptString.mock.calls.length, 0);
        assert.deepEqual(
          (yield* fileSystem.readDirectory(stateDir)).filter((entry) =>
            entry.includes("before-file-key"),
          ),
          [],
        );
      }),
    ),
  );

  it.effect("migrates each old document independently", () =>
    withSafeStorage((baseDir) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const stateDir = path.join(baseDir, "userdata");
        const catalogPath = path.join(stateDir, "connection-catalog.json");
        const environmentsPath = path.join(stateDir, "saved-environments.json");
        const environmentsDocument = `${JSON.stringify({
          version: 1,
          records: [
            {
              environmentId: "environment-1",
              encryptedBearerToken: legacyElectronPayload("denied-token").toString("base64"),
            },
          ],
        })}\n`;
        yield* fileSystem.makeDirectory(stateDir, { recursive: true });
        yield* fileSystem.writeFileString(
          catalogPath,
          `${JSON.stringify({
            version: 1,
            encryptedCatalog: legacyElectronPayload("catalog").toString("base64"),
          })}\n`,
        );
        yield* fileSystem.writeFileString(environmentsPath, environmentsDocument);
        electronSafeStorage.decryptString.mockImplementation((value: Buffer) => {
          const plaintext = value.subarray(19).toString("utf8");
          if (plaintext === "denied-token") {
            throw new Error("denied");
          }
          return plaintext;
        });

        yield* ElectronSafeStorage.migrateLegacyDocuments;

        assert.isFalse(yield* fileSystem.exists(path.join(stateDir, ".safe-storage-verified")));
        const migratedCatalog = JSON.parse(yield* fileSystem.readFileString(catalogPath)) as {
          encryptedCatalog: string;
        };
        assert.equal(
          Buffer.from(migratedCatalog.encryptedCatalog, "base64").subarray(0, 4).toString("utf8"),
          "t3k1",
        );
        assert.equal(yield* fileSystem.readFileString(environmentsPath), environmentsDocument);
        assert.deepEqual(
          (yield* fileSystem.readDirectory(stateDir)).filter((entry) =>
            entry.includes("before-file-key"),
          ),
          [],
        );
      }),
    ),
  );

  it.effect("leaves old documents untouched when the last keychain read is denied", () =>
    withSafeStorage((baseDir) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const stateDir = path.join(baseDir, "userdata");
        const catalogPath = path.join(stateDir, "connection-catalog.json");
        const environmentsPath = path.join(stateDir, "saved-environments.json");
        const catalogDocument = `${JSON.stringify({
          version: 1,
          encryptedCatalog: legacyElectronPayload("catalog").toString("base64"),
        })}\n`;
        const environmentsDocument = `${JSON.stringify({
          version: 1,
          records: [
            {
              environmentId: "environment-1",
              encryptedBearerToken: legacyElectronPayload("token").toString("base64"),
            },
          ],
        })}\n`;
        yield* fileSystem.makeDirectory(stateDir, { recursive: true });
        yield* fileSystem.writeFileString(catalogPath, catalogDocument);
        yield* fileSystem.writeFileString(environmentsPath, environmentsDocument);
        electronSafeStorage.decryptString.mockImplementation(() => {
          throw new Error("denied");
        });

        yield* ElectronSafeStorage.migrateLegacyDocuments;

        assert.equal(yield* fileSystem.readFileString(catalogPath), catalogDocument);
        assert.equal(yield* fileSystem.readFileString(environmentsPath), environmentsDocument);
        assert.equal(electronSafeStorage.decryptString.mock.calls.length, 1);
      }),
    ),
  );

  it.effect("does not rewrite encrypted documents when the key file is corrupt", () =>
    withSafeStorage((baseDir) =>
      Effect.gen(function* () {
        const safeStorage = yield* ElectronSafeStorage.ElectronSafeStorage;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const stateDir = path.join(baseDir, "userdata");
        const catalogPath = path.join(stateDir, "connection-catalog.json");
        const catalogDocument = `${JSON.stringify({
          version: 1,
          encryptedCatalog: legacyElectronPayload("catalog").toString("base64"),
        })}\n`;
        yield* fileSystem.makeDirectory(stateDir, { recursive: true });
        yield* fileSystem.writeFileString(path.join(stateDir, ".safe-storage-key"), "corrupt");
        yield* fileSystem.writeFileString(catalogPath, catalogDocument);

        yield* ElectronSafeStorage.migrateLegacyDocuments;
        const error = yield* Effect.flip(safeStorage.encryptString("new secret"));

        assert.isFalse(yield* fileSystem.exists(path.join(stateDir, ".safe-storage-verified")));
        assert.equal(
          yield* fileSystem.readFileString(path.join(stateDir, ".safe-storage-key")),
          "corrupt",
        );
        assert.equal(electronSafeStorage.decryptString.mock.calls.length, 0);
        assert.isTrue(yield* safeStorage.isEncryptionAvailable);
        assert.equal(yield* fileSystem.readFileString(catalogPath), catalogDocument);
        assert.equal(error._tag, "ElectronSafeStorageEncryptError");
      }),
    ),
  );

  it.effect("does not migrate other logins with a wrong key of the expected length", () =>
    withSafeStorage((baseDir) =>
      Effect.gen(function* () {
        const safeStorage = yield* ElectronSafeStorage.ElectronSafeStorage;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const stateDir = path.join(baseDir, "userdata");
        const catalogPath = path.join(stateDir, "connection-catalog.json");
        const environmentsPath = path.join(stateDir, "saved-environments.json");
        const keyPath = path.join(stateDir, ".safe-storage-key");
        const encrypted = yield* safeStorage.encryptString("already migrated");
        const originalKey = yield* fs.readFile(keyPath);
        const wrongKey = Uint8Array.from(originalKey, (byte) => byte ^ 0xff);
        const catalog = JSON.stringify({
          encryptedCatalog: legacyElectronPayload("still legacy").toString("base64"),
        });
        const environments = JSON.stringify({
          records: [{ encryptedBearerToken: Buffer.from(encrypted).toString("base64") }],
        });
        yield* fs.writeFile(keyPath, wrongKey);
        yield* fs.writeFileString(catalogPath, catalog);
        yield* fs.writeFileString(environmentsPath, environments);

        yield* ElectronSafeStorage.migrateLegacyDocuments;

        assert.equal(yield* fs.readFileString(catalogPath), catalog);
        assert.equal(yield* fs.readFileString(environmentsPath), environments);
        assert.isFalse(yield* fs.exists(path.join(stateDir, ".safe-storage-verified")));
        assert.equal(electronSafeStorage.decryptString.mock.calls.length, 0);
      }),
    ),
  );

  it.effect("retries a failed saved-login migration once in a launch and then stops", () =>
    withSafeStorage((baseDir) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const stateDir = path.join(baseDir, "userdata");
        const catalogPath = path.join(stateDir, "connection-catalog.json");
        const catalogDocument = `${JSON.stringify({
          version: 1,
          encryptedCatalog: legacyElectronPayload("catalog").toString("base64"),
        })}\n`;
        yield* fileSystem.makeDirectory(stateDir, { recursive: true });
        yield* fileSystem.writeFileString(path.join(stateDir, ".safe-storage-key"), "corrupt");
        yield* fileSystem.writeFileString(catalogPath, catalogDocument);
        electronSafeStorage.decryptString.mockImplementation(() => {
          throw new Error("the old Keychain item is unavailable");
        });

        const refused = yield* withWarningLog(ElectronSafeStorage.migrateLegacyDocuments);

        assert.equal(
          refused.warnings.filter((entry) => entry === "Could not verify migrated saved logins.")
            .length,
          2,
        );
        assert.equal(
          refused.warnings.filter(
            (entry) => entry === "Retrying the saved-login migration once this launch.",
          ).length,
          1,
        );
        assert.isFalse(yield* fileSystem.exists(path.join(stateDir, ".safe-storage-verified")));
        assert.equal(yield* fileSystem.readFileString(catalogPath), catalogDocument);
        assert.equal(
          yield* fileSystem.readFileString(path.join(stateDir, ".safe-storage-key")),
          "corrupt",
        );
      }),
    ),
  );

  it.effect("writes the marker without retrying when a launch has nothing to migrate", () =>
    withSafeStorage((baseDir) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const stateDir = path.join(baseDir, "userdata");
        yield* fileSystem.makeDirectory(stateDir, { recursive: true });

        const verified = yield* withWarningLog(ElectronSafeStorage.migrateLegacyDocuments);

        assert.deepEqual(verified.warnings, []);
        assert.isTrue(yield* fileSystem.exists(path.join(stateDir, ".safe-storage-verified")));
        assert.equal(electronSafeStorage.decryptString.mock.calls.length, 0);
      }),
    ),
  );

  it.effect("skips rewriting the marker on repeat launches when already verified", () =>
    withSafeStorage((baseDir) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const stateDir = path.join(baseDir, "userdata");
        const markerPath = path.join(stateDir, ".safe-storage-verified");
        const catalogPath = path.join(stateDir, "connection-catalog.json");
        yield* fileSystem.makeDirectory(stateDir, { recursive: true });
        yield* fileSystem.writeFileString(
          catalogPath,
          `${JSON.stringify({
            version: 1,
            encryptedCatalog: legacyElectronPayload("catalog").toString("base64"),
          })}\n`,
        );

        yield* ElectronSafeStorage.migrateLegacyDocuments;
        const firstMarker = yield* fileSystem.readFileString(markerPath);

        const repeat = yield* withWarningLog(ElectronSafeStorage.migrateLegacyDocuments);
        assert.deepEqual(repeat.warnings, []);
        assert.equal(yield* fileSystem.readFileString(markerPath), firstMarker);

        // Corrupting the key still invalidates the fast path and removes the marker.
        yield* fileSystem.writeFileString(path.join(stateDir, ".safe-storage-key"), "corrupt");
        yield* withFreshSafeStorage(baseDir, ElectronSafeStorage.migrateLegacyDocuments);
        assert.isFalse(yield* fileSystem.exists(markerPath));
      }),
    ),
  );
});
