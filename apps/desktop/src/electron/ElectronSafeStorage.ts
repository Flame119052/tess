// @effect-diagnostics nodeBuiltinImport:off - node:crypto implements the stable AES-GCM file-key encryption Electron does not provide across signatures.
import * as NodeCrypto from "node:crypto";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

import * as Electron from "electron";
import { fromLenientJson } from "@t3tools/shared/schemaJson";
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
  return yield* validateFileKey(key, keyPath);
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
      return written as Uint8Array;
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
  readonly verify: (raw: string) => Effect.Effect<boolean>;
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
  const reencrypted = yield* input.safeStorage.encryptString(plaintext);
  const transformed = `${stringifyJsonObject({
    ...document,
    encryptedCatalog: Buffer.from(reencrypted).toString("base64"),
  })}\n`;
  const verify = Effect.fnUntraced(function* (raw: string) {
    const document = parseJsonObject(raw);
    const encoded = document?.encryptedCatalog;
    if (document === null || typeof encoded !== "string") {
      return false;
    }
    const encrypted = Buffer.from(encoded, "base64");
    if (!hasFileKeyMagic(encrypted)) {
      return false;
    }
    const decrypted = yield* input.safeStorage
      .decryptString(encrypted)
      .pipe(Effect.orElseSucceed(() => null));
    return decrypted === plaintext;
  });
  return {
    filePath: input.filePath,
    directoryPath: input.directoryPath,
    original,
    transformed,
    verify,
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
  const migratedTokens: Array<{ readonly index: number; readonly plaintext: string }> = [];
  let changed = false;
  const nextRecords: unknown[] = [];
  for (const [index, record] of records.entries()) {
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
    const reencrypted = yield* input.safeStorage.encryptString(plaintext);
    migratedTokens.push({ index, plaintext });
    changed = true;
    nextRecords.push({
      ...record,
      encryptedBearerToken: Buffer.from(reencrypted).toString("base64"),
    });
  }
  if (!changed) {
    return null;
  }
  const expectedTokens: ReadonlyArray<{ readonly index: number; readonly plaintext: string }> =
    migratedTokens;
  const transformed = `${stringifyJsonObject({ ...document, records: nextRecords })}\n`;
  const verify = Effect.fnUntraced(function* (raw: string) {
    const document = parseJsonObject(raw);
    const records = document?.records;
    if (document === null || !Array.isArray(records)) {
      return false;
    }
    for (const expected of expectedTokens) {
      const record: unknown = records[expected.index];
      if (!Predicate.isObject(record) || typeof record.encryptedBearerToken !== "string") {
        return false;
      }
      const encrypted = Buffer.from(record.encryptedBearerToken, "base64");
      if (!hasFileKeyMagic(encrypted)) {
        return false;
      }
      const plaintext = yield* input.safeStorage
        .decryptString(encrypted)
        .pipe(Effect.orElseSucceed(() => null));
      if (plaintext !== expected.plaintext) {
        return false;
      }
    }
    return true;
  });
  return {
    filePath: input.filePath,
    directoryPath: input.directoryPath,
    original,
    transformed,
    verify,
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

const restorePreparedMigrations = Effect.fnUntraced(function* (
  fileSystem: FileSystem.FileSystem,
  preparations: ReadonlyArray<PreparedDocumentMigration>,
) {
  yield* Effect.forEach(
    [...preparations].reverse(),
    (preparation) =>
      restorePreparedMigration(fileSystem, preparation).pipe(
        Effect.tapError((error) =>
          Effect.logWarning("Could not restore a pre-migration safe storage document.", {
            filePath: preparation.filePath,
            error,
          }),
        ),
        Effect.ignore,
      ),
    { discard: true },
  );
});

const publishPreparedMigrations = Effect.fnUntraced(function* (
  fileSystem: FileSystem.FileSystem,
  preparations: ReadonlyArray<PreparedDocumentMigration>,
) {
  const written: Array<PreparedDocumentMigration> = [];
  const writeAndVerify = Effect.gen(function* () {
    for (const preparation of preparations) {
      written.push(preparation);
      yield* publishPreparedMigration(fileSystem, preparation);
    }
    for (const preparation of preparations) {
      const reread = yield* fileSystem.readFileString(preparation.filePath);
      const verified = yield* preparation.verify(reread);
      if (!verified) {
        yield* restorePreparedMigrations(fileSystem, written);
        return false;
      }
    }
    return true;
  });
  return yield* writeAndVerify.pipe(
    Effect.tapError(() => restorePreparedMigrations(fileSystem, written)),
  );
});

export const migrateLegacyDocuments = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  if (environment.platform !== "darwin") {
    return;
  }
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const stateDir = environment.stateDir;
  const safeStorage = yield* ElectronSafeStorage;

  yield* Effect.gen(function* () {
    const preparations: Array<PreparedDocumentMigration> = [];
    const catalogMigration = yield* prepareConnectionCatalogMigration({
      fileSystem,
      filePath: path.join(stateDir, "connection-catalog.json"),
      directoryPath: stateDir,
      safeStorage,
    });
    if (catalogMigration !== null) {
      preparations.push(catalogMigration);
    }
    const environmentsMigration = yield* prepareSavedEnvironmentsMigration({
      fileSystem,
      filePath: path.join(stateDir, "saved-environments.json"),
      directoryPath: stateDir,
      safeStorage,
    });
    if (environmentsMigration !== null) {
      preparations.push(environmentsMigration);
    }
    if (preparations.length === 0) {
      return;
    }
    const migrated = yield* publishPreparedMigrations(fileSystem, preparations);
    if (!migrated) {
      yield* Effect.logWarning(
        "File-key safe storage migration did not verify; restored the original documents.",
      );
    }
  }).pipe(
    Effect.catch((error) =>
      Effect.logWarning("Could not migrate safe storage documents to file-key storage.", {
        error,
      }),
    ),
  );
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
      return Effect.try({
        try: () => Electron.safeStorage.decryptString(Buffer.from(value)),
        catch: (cause) => new ElectronSafeStorageDecryptError({ cause }),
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
