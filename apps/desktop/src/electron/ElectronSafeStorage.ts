// oxlint-disable effecttsgo/node-builtin-import -- node:crypto implements the stable AES-GCM file-key encryption Electron does not provide across signatures.
import * as NodeCrypto from "node:crypto";

import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

import * as Electron from "electron";
import { fromJsonStringPretty, fromLenientJson } from "@t3tools/shared/schemaJson";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";

const electronSafeStorageErrorFields = {
  cause: Schema.Defect(),
};

export class ElectronSafeStorageAvailabilityError extends Schema.TaggedError<ElectronSafeStorageAvailabilityError>()(
  "ElectronSafeStorageAvailabilityError",
  {
    ...electronSafeStorageErrorFields,
  },
) {
  override get message(): string {
    return "Electron safe storage failed to check encryption availability.";
  }
}

export class ElectronSafeStorageEncryptError extends Schema.TaggedError<ElectronSafeStorageEncryptError>()(
  "ElectronSafeStorageEncryptError",
  {
    ...electronSafeStorageErrorFields,
  },
) {
  override get message(): string {
    return "Electron safe storage failed to encrypt a string.";
  }
}

export class ElectronSafeStorageDecryptError extends Schema.TaggedError<ElectronSafeStorageDecryptError>()(
  "ElectronSafeStorageDecryptError",
  {
    ...electronSafeStorageErrorFields,
  },
) {
  override get message(): string {
    return "Electron safe storage failed to decrypt a string.";
  }
}

export const ElectronSafeStorageError = Schema.Union([
  ElectronSafeStorageAvailabilityError,
  ElectronSafeStorageEncryptError,
  ElectronSafeStorageDecryptError,
]);
export type ElectronSafeStorageError = typeof ElectronSafeStorageError.Type;

class ElectronSafeStorageKeyError extends Schema.TaggedError<ElectronSafeStorageKeyError>()(
  "ElectronSafeStorageKeyError",
  {
    keyPath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Electron safe storage could not use the file key at ${this.keyPath}.`;
  }
}

export class ElectronSafeStorage extends Context.Service<
  ElectronSafeStorage,
  {
    readonly isEncryptionAvailable: Effect.Effect<boolean, ElectronSafeStorageAvailabilityError>;
    readonly encryptString: (
      value: string,
    ) => Effect.Effect<Uint8Array, ElectronSafeStorageEncryptError>;
    readonly decryptString: (
      value: Uint8Array,
    ) => Effect.Effect<string, ElectronSafeStorageDecryptError>;
    readonly selectedStorageBackend: Effect.Effect<Option.Option<string>>;
  }
>()("@t3tools/desktop/electron/ElectronSafeStorage") {}

const fileKeyMagic = Buffer.from("t3k1", "ascii");
const fileKeyNonceLength = 12;
const fileKeyTagLength = 16;
const fileKeyLength = 32;
const fileKeyHeaderLength = fileKeyMagic.length + fileKeyNonceLength + fileKeyTagLength;
const fileKeyName = ".safe-storage-key";
const legacyElectronPrefixLength = 3;
const legacyElectronMinimumLength = legacyElectronPrefixLength + 16;

function hasFileKeyMagic(value: Uint8Array): boolean {
  return (
    value.length >= fileKeyMagic.length &&
    value[0] === fileKeyMagic[0] &&
    value[1] === fileKeyMagic[1] &&
    value[2] === fileKeyMagic[2] &&
    value[3] === fileKeyMagic[3]
  );
}

function hasLegacyElectronPayload(value: Uint8Array): boolean {
  return (
    value.length >= legacyElectronMinimumLength &&
    value[0] === 0x76 &&
    value[1] === 0x31 &&
    (value[2] === 0x30 || value[2] === 0x31)
  );
}

function encryptWithFileKey(key: Uint8Array, value: string): Uint8Array {
  const nonce = NodeCrypto.randomBytes(fileKeyNonceLength);
  const cipher = NodeCrypto.createCipheriv("aes-256-gcm", key, nonce);
  const encrypted = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return Buffer.concat([fileKeyMagic, nonce, cipher.getAuthTag(), encrypted]);
}

function decryptWithFileKey(key: Uint8Array, value: Uint8Array): string {
  if (value.length < fileKeyHeaderLength) {
    throw new Error("file-key payload is truncated");
  }
  const bytes = Buffer.from(value);
  const nonce = bytes.subarray(fileKeyMagic.length, fileKeyMagic.length + fileKeyNonceLength);
  const tag = bytes.subarray(fileKeyMagic.length + fileKeyNonceLength, fileKeyHeaderLength);
  const encrypted = bytes.subarray(fileKeyHeaderLength);
  const decipher = NodeCrypto.createDecipheriv("aes-256-gcm", key, nonce);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString("utf8");
}

function validateFileKey(
  key: Uint8Array,
  keyPath: string,
): Effect.Effect<Uint8Array, ElectronSafeStorageKeyError> {
  return key.length === fileKeyLength
    ? Effect.succeed(key)
    : Effect.fail(
        new ElectronSafeStorageKeyError({
          keyPath,
          cause: new Error(`expected ${fileKeyLength} bytes, got ${key.length}`),
        }),
      );
}

const validateStoredFileKey = Effect.fn("ElectronSafeStorage.validateStoredFileKey")(function* (
  fileSystem: FileSystem.FileSystem,
  keyPath: string,
  key: Uint8Array,
) {
  yield* validateFileKey(key, keyPath);
  const stat = yield* fileSystem.lstat(keyPath);
  const invalid = (cause: unknown) => new ElectronSafeStorageKeyError({ keyPath, cause });
  if (stat.type !== "File") {
    return yield* invalid(new Error(`expected a regular file, got ${stat.type}`));
  }
  const owner = typeof process.getuid === "function" ? process.getuid() : undefined;
  if (owner !== undefined && Option.isSome(stat.uid) && stat.uid.value !== owner) {
    return yield* invalid(new Error("key file is owned by a different user"));
  }
  if ((stat.mode & 0o777) !== 0o600) {
    yield* fileSystem.chmod(keyPath, 0o600).pipe(Effect.mapError(invalid));
  }
  return key;
});

const readExistingFileKey = Effect.fn("ElectronSafeStorage.readExistingFileKey")(function* (
  fileSystem: FileSystem.FileSystem,
  keyPath: string,
) {
  const key = yield* fileSystem.readFile(keyPath);
  return yield* validateStoredFileKey(fileSystem, keyPath, key);
});

const readOrCreateFileKey = Effect.fn("ElectronSafeStorage.readOrCreateFileKey")(function* (
  fileSystem: FileSystem.FileSystem,
  keyPath: string,
  stateDir: string,
) {
  const createKey = Effect.gen(function* () {
    yield* fileSystem.makeDirectory(stateDir, { recursive: true });
    const key = NodeCrypto.randomBytes(fileKeyLength);
    const tempPath = `${keyPath}.${process.pid}.${NodeCrypto.randomBytes(8).toString("hex")}.tmp`;
    const written = yield* Effect.gen(function* () {
      yield* writeFileSynced(fileSystem, tempPath, key, { flag: "wx", mode: 0o600 });
      const linked = yield* fileSystem.link(tempPath, keyPath).pipe(
        Effect.as(true),
        Effect.catchIf(
          (error) => error.reason._tag === "AlreadyExists",
          () => Effect.succeed(false),
        ),
      );
      yield* syncDirectory(fileSystem, stateDir);
      return linked ? key : null;
    }).pipe(
      Effect.ensuring(
        fileSystem.remove(tempPath, { force: true }).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Could not remove a temporary safe storage key file.", {
              tempPath,
              error,
            }),
          ),
        ),
      ),
    );
    if (written !== null) {
      return written;
    }
    return yield* fileSystem.readFile(keyPath);
  });

  const key = yield* fileSystem.readFile(keyPath).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => createKey,
    ),
  );
  return yield* validateStoredFileKey(fileSystem, keyPath, key);
});

const decodeLenientUnknownJson = Schema.decodeUnknownSync(fromLenientJson(Schema.Unknown));

function parseJsonObject(raw: string): { readonly [x: PropertyKey]: unknown } | null {
  try {
    const parsed: unknown = decodeLenientUnknownJson(raw);
    return Predicate.isObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function stringifyJsonObject(value: { readonly [x: PropertyKey]: unknown }): string {
  return JSON.stringify(value, null, 2);
}

function migrationTempSuffix(): string {
  return `${process.pid}.${NodeCrypto.randomBytes(8).toString("hex")}`;
}

const writeFileSynced = Effect.fnUntraced(function* (
  fileSystem: FileSystem.FileSystem,
  filePath: string,
  data: Uint8Array,
  options: { readonly flag: FileSystem.OpenFlag; readonly mode?: number },
) {
  yield* Effect.scoped(
    Effect.gen(function* () {
      const file = yield* fileSystem.open(filePath, options);
      yield* file.writeAll(data);
      yield* file.sync;
    }),
  );
});

const writeFileStringSynced = Effect.fnUntraced(function* (
  fileSystem: FileSystem.FileSystem,
  filePath: string,
  data: string,
  options: { readonly flag: FileSystem.OpenFlag; readonly mode?: number },
) {
  yield* writeFileSynced(fileSystem, filePath, Buffer.from(data, "utf8"), options);
});

const syncDirectory = Effect.fnUntraced(function* (
  fileSystem: FileSystem.FileSystem,
  directoryPath: string,
) {
  yield* Effect.scoped(
    Effect.gen(function* () {
      const directory = yield* fileSystem.open(directoryPath, { flag: "r" });
      yield* directory.sync;
    }),
  );
});

type MigrationProtectionError = ElectronSafeStorageEncryptError | ElectronSafeStorageDecryptError;

type PreparedDocumentMigration = {
  readonly filePath: string;
  readonly directoryPath: string;
  readonly original: string;
  readonly transformed: string;
};

const backupPathFor = (filePath: string) => `${filePath}.before-file-key`;

const readDocumentIfPresent = Effect.fnUntraced(function* (
  fileSystem: FileSystem.FileSystem,
  filePath: string,
) {
  return yield* fileSystem.readFileString(filePath).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed(null),
    ),
  );
});

const encryptVerified = Effect.fnUntraced(function* (
  safeStorage: ElectronSafeStorage["Service"],
  plaintext: string,
) {
  const encrypted = yield* safeStorage.encryptString(plaintext);
  const roundTrip = yield* safeStorage.decryptString(encrypted);
  if (roundTrip !== plaintext) {
    return yield* new ElectronSafeStorageEncryptError({
      cause: new Error("file-key encryption did not round-trip"),
    });
  }
  return encrypted;
});

const prepareConnectionCatalogMigration = Effect.fn(
  "ElectronSafeStorage.prepareConnectionCatalogMigration",
)(function* (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly filePath: string;
  readonly directoryPath: string;
  readonly safeStorage: ElectronSafeStorage["Service"];
}): Effect.fn.Return<
  PreparedDocumentMigration | null,
  PlatformError.PlatformError | MigrationProtectionError
> {
  const original = yield* readDocumentIfPresent(input.fileSystem, input.filePath);
  if (original === null) {
    return null;
  }
  const document = parseJsonObject(original);
  const encoded = document?.encryptedCatalog;
  if (document === null || typeof encoded !== "string") {
    return null;
  }
  const encrypted = Buffer.from(encoded, "base64");
  if (hasFileKeyMagic(encrypted)) {
    return null;
  }
  const plaintext = yield* input.safeStorage.decryptString(encrypted);
  const reencrypted = yield* encryptVerified(input.safeStorage, plaintext);
  const transformed = `${stringifyJsonObject({
    ...document,
    encryptedCatalog: Buffer.from(reencrypted).toString("base64"),
  })}\n`;
  return {
    filePath: input.filePath,
    directoryPath: input.directoryPath,
    original,
    transformed,
  };
});

const prepareSavedEnvironmentsMigration = Effect.fn(
  "ElectronSafeStorage.prepareSavedEnvironmentsMigration",
)(function* (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly filePath: string;
  readonly directoryPath: string;
  readonly safeStorage: ElectronSafeStorage["Service"];
}): Effect.fn.Return<
  PreparedDocumentMigration | null,
  PlatformError.PlatformError | MigrationProtectionError
> {
  const original = yield* readDocumentIfPresent(input.fileSystem, input.filePath);
  if (original === null) {
    return null;
  }
  const document = parseJsonObject(original);
  const records = document?.records;
  if (document === null || !Array.isArray(records)) {
    return null;
  }
  let changed = false;
  const nextRecords: unknown[] = [];
  for (const record of records) {
    if (!Predicate.isObject(record) || typeof record.encryptedBearerToken !== "string") {
      nextRecords.push(record);
      continue;
    }
    const encrypted = Buffer.from(record.encryptedBearerToken, "base64");
    if (hasFileKeyMagic(encrypted)) {
      nextRecords.push(record);
      continue;
    }
    const plaintext = yield* input.safeStorage.decryptString(encrypted);
    const reencrypted = yield* encryptVerified(input.safeStorage, plaintext);
    changed = true;
    nextRecords.push({
      ...record,
      encryptedBearerToken: Buffer.from(reencrypted).toString("base64"),
    });
  }
  if (!changed) {
    return null;
  }
  const transformed = `${stringifyJsonObject({ ...document, records: nextRecords })}\n`;
  return {
    filePath: input.filePath,
    directoryPath: input.directoryPath,
    original,
    transformed,
  };
});

const publishPreparedMigration = Effect.fnUntraced(function* (
  fileSystem: FileSystem.FileSystem,
  preparation: PreparedDocumentMigration,
) {
  const suffix = migrationTempSuffix();
  const backupPath = backupPathFor(preparation.filePath);
  const backupTempPath = `${backupPath}.${suffix}.tmp`;
  const tempPath = `${preparation.filePath}.${suffix}.tmp`;
  yield* Effect.gen(function* () {
    yield* writeFileStringSynced(fileSystem, backupTempPath, preparation.original, {
      flag: "wx",
      mode: 0o600,
    });
    yield* fileSystem.rename(backupTempPath, backupPath);
    yield* syncDirectory(fileSystem, preparation.directoryPath);
    yield* writeFileStringSynced(fileSystem, tempPath, preparation.transformed, {
      flag: "wx",
      mode: 0o600,
    });
    yield* fileSystem.rename(tempPath, preparation.filePath);
    yield* syncDirectory(fileSystem, preparation.directoryPath);
  }).pipe(
    Effect.ensuring(
      Effect.all(
        [
          fileSystem.remove(backupTempPath, { force: true }).pipe(Effect.ignore),
          fileSystem.remove(tempPath, { force: true }).pipe(Effect.ignore),
        ],
        { concurrency: 2 },
      ),
    ),
  );
});

const restorePreparedMigration = Effect.fnUntraced(function* (
  fileSystem: FileSystem.FileSystem,
  preparation: PreparedDocumentMigration,
) {
  const restoreTempPath = `${preparation.filePath}.${migrationTempSuffix()}.restore.tmp`;
  yield* Effect.gen(function* () {
    yield* writeFileStringSynced(fileSystem, restoreTempPath, preparation.original, {
      flag: "wx",
      mode: 0o600,
    });
    yield* fileSystem.rename(restoreTempPath, preparation.filePath);
    yield* syncDirectory(fileSystem, preparation.directoryPath);
  }).pipe(Effect.ensuring(fileSystem.remove(restoreTempPath, { force: true }).pipe(Effect.ignore)));
});

const restorePreparedMigrationIgnoringError = (
  fileSystem: FileSystem.FileSystem,
  preparation: PreparedDocumentMigration,
) =>
  restorePreparedMigration(fileSystem, preparation).pipe(
    Effect.tapError((error) =>
      Effect.logWarning("Could not restore a pre-migration safe storage document.", {
        filePath: preparation.filePath,
        error,
      }),
    ),
    Effect.ignore,
  );

const publishVerifiedMigration = Effect.fnUntraced(function* (
  fileSystem: FileSystem.FileSystem,
  preparation: PreparedDocumentMigration,
) {
  const writeAndVerify = Effect.gen(function* () {
    yield* publishPreparedMigration(fileSystem, preparation);
    const reread = yield* fileSystem.readFileString(preparation.filePath);
    if (reread !== preparation.transformed) {
      yield* restorePreparedMigrationIgnoringError(fileSystem, preparation);
      return false;
    }
    yield* fileSystem.remove(backupPathFor(preparation.filePath), { force: true }).pipe(
      Effect.tapError((error) =>
        Effect.logWarning("Could not remove a verified safe storage migration backup.", {
          filePath: preparation.filePath,
          error,
        }),
      ),
      Effect.ignore,
    );
    return true;
  });
  return yield* writeAndVerify.pipe(
    Effect.tapError(() => restorePreparedMigrationIgnoringError(fileSystem, preparation)),
  );
});

const migratePreparedDocument = Effect.fnUntraced(function* (
  fileSystem: FileSystem.FileSystem,
  prepare: Effect.Effect<
    PreparedDocumentMigration | null,
    PlatformError.PlatformError | MigrationProtectionError
  >,
) {
  const preparation = yield* prepare;
  if (preparation === null) {
    return;
  }
  const migrated = yield* publishVerifiedMigration(fileSystem, preparation);
  if (!migrated) {
    yield* Effect.logWarning(
      "File-key safe storage migration did not verify; restored the original document.",
      { filePath: preparation.filePath },
    );
  }
});

const verifyFileKeyDocuments = Effect.fnUntraced(function* (
  fileSystem: FileSystem.FileSystem,
  catalogPath: string,
  environmentsPath: string,
  safeStorage: ElectronSafeStorage["Service"],
  mode: "allow-legacy" | "require-file-key",
) {
  const invalid = () =>
    new ElectronSafeStorageDecryptError({
      cause: new Error("a saved login could not be verified with the file key"),
    });
  const verify = Effect.fnUntraced(function* (encoded: unknown) {
    if (typeof encoded !== "string") {
      return yield* invalid();
    }
    const encrypted = Buffer.from(encoded, "base64");
    if (mode === "allow-legacy" && hasLegacyElectronPayload(encrypted)) return;
    if (!hasFileKeyMagic(encrypted)) {
      return yield* invalid();
    }
    yield* safeStorage.decryptString(encrypted);
  });

  const catalog = yield* readDocumentIfPresent(fileSystem, catalogPath);
  if (catalog !== null) {
    yield* verify(parseJsonObject(catalog)?.encryptedCatalog);
  }

  const environments = yield* readDocumentIfPresent(fileSystem, environmentsPath);
  if (environments !== null) {
    const document = parseJsonObject(environments);
    if (document === null || (document.records !== undefined && !Array.isArray(document.records))) {
      return yield* invalid();
    }
    for (const record of document.records ?? []) {
      if (!Predicate.isObject(record)) {
        return yield* invalid();
      }
      if ("encryptedBearerToken" in record) {
        yield* verify(record.encryptedBearerToken);
      }
    }
  }
});

/** What `.safe-storage-verified` holds: which migration ran and when, never a secret. */
const markerDocumentJson = fromJsonStringPretty(
  Schema.Struct({
    version: Schema.Number,
    verifiedAt: Schema.String,
  }),
);

export const migrateLegacyDocuments = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  if (environment.platform !== "darwin") {
    return;
  }
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const stateDir = environment.stateDir;
  const safeStorage = yield* ElectronSafeStorage;

  const markerPath = path.join(stateDir, ".safe-storage-verified");
  const catalogPath = path.join(stateDir, "connection-catalog.json");
  const environmentsPath = path.join(stateDir, "saved-environments.json");
  const keyPath = path.join(stateDir, fileKeyName);
  const alreadyVerified = Effect.gen(function* () {
    const markerContent = yield* readDocumentIfPresent(fileSystem, markerPath);
    if (markerContent === null) return false;
    const parsedMarker = yield* Schema.decodeEffect(markerDocumentJson)(markerContent);
    if (parsedMarker.version !== 1) return false;
    if (yield* fileSystem.exists(keyPath)) {
      yield* readExistingFileKey(fileSystem, keyPath);
    }
    yield* verifyFileKeyDocuments(
      fileSystem,
      catalogPath,
      environmentsPath,
      safeStorage,
      "require-file-key",
    );
    return true;
  }).pipe(Effect.orElseSucceed(() => false));

  if (yield* alreadyVerified) {
    return;
  }

  // The marker claims that every saved login in this state directory reads with the file key right
  // now, so a launch that cannot prove it takes the old marker away again.
  const migrateAndMark = Effect.gen(function* () {
    yield* fileSystem.remove(markerPath, { force: true });
    if (yield* fileSystem.exists(keyPath)) {
      yield* readExistingFileKey(fileSystem, keyPath);
    }
    yield* verifyFileKeyDocuments(
      fileSystem,
      catalogPath,
      environmentsPath,
      safeStorage,
      "allow-legacy",
    );

    yield* migratePreparedDocument(
      fileSystem,
      prepareConnectionCatalogMigration({
        fileSystem,
        filePath: catalogPath,
        directoryPath: stateDir,
        safeStorage,
      }),
    ).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Could not migrate the connection catalog to file-key storage.", {
          error,
        }),
      ),
    );
    yield* migratePreparedDocument(
      fileSystem,
      prepareSavedEnvironmentsMigration({
        fileSystem,
        filePath: environmentsPath,
        directoryPath: stateDir,
        safeStorage,
      }),
    ).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Could not migrate saved environments to file-key storage.", {
          error,
        }),
      ),
    );

    yield* verifyFileKeyDocuments(
      fileSystem,
      catalogPath,
      environmentsPath,
      safeStorage,
      "require-file-key",
    );
    yield* fileSystem.makeDirectory(stateDir, { recursive: true });
    const tempPath = `${markerPath}.${migrationTempSuffix()}.tmp`;
    yield* Effect.gen(function* () {
      const verifiedAt = DateTime.formatIso(yield* DateTime.now);
      const marker = yield* Schema.encodeEffect(markerDocumentJson)({ version: 1, verifiedAt });
      yield* writeFileStringSynced(fileSystem, tempPath, marker, {
        flag: "wx",
        mode: 0o600,
      });
      yield* fileSystem.rename(tempPath, markerPath);
    }).pipe(Effect.ensuring(fileSystem.remove(tempPath, { force: true }).pipe(Effect.ignore)));
  }).pipe(
    Effect.as(true),
    Effect.catch((error) =>
      Effect.logWarning("Could not verify migrated saved logins.", { error }).pipe(
        Effect.as(false),
      ),
    ),
  );

  // A keychain item that was locked or a file another process held can be bad luck on the first
  // pass, so the launch tries once more and then leaves the marker off until the next one. A refused
  // keychain read is not asked for twice: the service fails it fast after the first denial.
  if (yield* migrateAndMark) {
    return;
  }
  yield* Effect.logWarning("Retrying the saved-login migration once this launch.", { markerPath });
  yield* migrateAndMark;
}).pipe(Effect.withSpan("ElectronSafeStorage.migrateLegacyDocuments"));

/** @public */
export const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const keyPath = path.join(environment.stateDir, fileKeyName);
  const loadExistingKey = readExistingFileKey(fileSystem, keyPath);
  const loadOrCreateKey = readOrCreateFileKey(fileSystem, keyPath, environment.stateDir);
  const useFileKey = environment.platform === "darwin";
  let legacyFailure: ElectronSafeStorageDecryptError | undefined;

  return ElectronSafeStorage.of({
    isEncryptionAvailable: useFileKey
      ? Effect.succeed(true)
      : Effect.try({
          try: () => Electron.safeStorage.isEncryptionAvailable(),
          catch: (cause) => new ElectronSafeStorageAvailabilityError({ cause }),
        }),
    encryptString: Effect.fn("ElectronSafeStorage.encryptString")(function (value) {
      if (useFileKey) {
        return Effect.gen(function* () {
          const key = yield* loadOrCreateKey.pipe(
            Effect.mapError((cause) => new ElectronSafeStorageEncryptError({ cause })),
          );
          return yield* Effect.try({
            try: () => encryptWithFileKey(key, value),
            catch: (cause) => new ElectronSafeStorageEncryptError({ cause }),
          });
        });
      }
      return Effect.try({
        try: () => Electron.safeStorage.encryptString(value),
        catch: (cause) => new ElectronSafeStorageEncryptError({ cause }),
      });
    }),
    decryptString: Effect.fn("ElectronSafeStorage.decryptString")(function (value) {
      if (useFileKey && hasFileKeyMagic(value)) {
        return Effect.gen(function* () {
          const key = yield* loadExistingKey.pipe(
            Effect.mapError((cause) => new ElectronSafeStorageDecryptError({ cause })),
          );
          return yield* Effect.try({
            try: () => decryptWithFileKey(key, value),
            catch: (cause) => new ElectronSafeStorageDecryptError({ cause }),
          });
        });
      }
      if (useFileKey && !hasLegacyElectronPayload(value)) {
        return Effect.fail(
          new ElectronSafeStorageDecryptError({
            cause: new Error("unrecognized safe storage payload format"),
          }),
        );
      }
      return Effect.suspend(() => {
        if (useFileKey && legacyFailure !== undefined) {
          return Effect.fail(legacyFailure);
        }
        return Effect.try({
          try: () => Electron.safeStorage.decryptString(Buffer.from(value)),
          catch: (cause) => {
            const error = new ElectronSafeStorageDecryptError({ cause });
            if (useFileKey) {
              legacyFailure = error;
            }
            return error;
          },
        });
      });
    }),
    selectedStorageBackend: Effect.sync(() => {
      if (environment.platform !== "linux") {
        return Option.none();
      }
      try {
        return Option.fromNullishOr(Electron.safeStorage.getSelectedStorageBackend());
      } catch {
        return Option.none();
      }
    }),
  });
});

export const layer = Layer.effect(ElectronSafeStorage, make);
