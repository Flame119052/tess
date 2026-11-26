// @effect-diagnostics nodeBuiltinImport:off - Effect has no incremental digest.
import * as NodeCrypto from "node:crypto";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import type { HttpClientError } from "effect/http";
import { HttpClient, HttpClientRequest } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type { PlatformError } from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as HostProcess from "@t3tools/shared/HostProcess";

import * as ServerConfig from "../config.ts";
import type { TtsCatalogFile } from "./ttsModel.ts";

export class TtsModelDownloadError extends Schema.TaggedError<TtsModelDownloadError>()(
  "TtsModelDownloadError",
  {
    file: Schema.String,
    reason: Schema.Literals(["status", "range", "size", "verification"]),
    status: Schema.optional(Schema.Number),
  },
) {
  override get message(): string {
    return `TTS model download failed: ${this.reason}${this.status === undefined ? "" : ` ${this.status}`}.`;
  }
}

export type TtsDownloadProgress = {
  readonly onProgress?: (downloaded: number) => void;
  readonly onVerificationStart?: () => void;
};

export class TtsModelStore extends Context.Service<
  TtsModelStore,
  {
    readonly isReady: (file: TtsCatalogFile) => Effect.Effect<boolean>;
    readonly installedPath: (file: TtsCatalogFile) => Effect.Effect<string | undefined>;
    readonly download: (
      file: TtsCatalogFile,
      progress?: TtsDownloadProgress,
    ) => Effect.Effect<
      string,
      TtsModelDownloadError | PlatformError | HttpClientError.HttpClientError
    >;
    readonly linkedFrom: (file: TtsCatalogFile) => Effect.Effect<string | undefined>;
    readonly remove: (file: TtsCatalogFile) => Effect.Effect<void, PlatformError>;
  }
>()("t3/speech/TtsModelStore") {}

const DOWNLOAD_ATTEMPTS = 3;
const PARTIAL_FILENAME =
  /\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.part$/i;

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const http = yield* HttpClient.HttpClient;
  const random = yield* SecureRandom.SecureRandom;
  const config = yield* ServerConfig.ServerConfig;
  const directory = path.join(config.stateDir, "speech", "tts");

  for (const name of yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed(() => []))) {
    if (PARTIAL_FILENAME.test(name)) {
      yield* fs.remove(path.join(directory, name), { force: true }).pipe(Effect.ignore);
    }
  }

  const filePath = (file: TtsCatalogFile) => path.join(directory, file.localFilename);
  const corrupt = new Map<string, string>();

  const knownCopies = (file: TtsCatalogFile) => [
    path.join(
      home,
      ".cache",
      "huggingface",
      "hub",
      `models--${file.repo.replace("/", "--")}`,
      "snapshots",
      file.revision,
      ...file.remotePath.split("/"),
    ),
  ];

  const identity = (file: TtsCatalogFile, info: FileSystem.File.Info) =>
    [
      file.sha256,
      info.size,
      Option.getOrUndefined(info.mtime)?.getTime(),
      info.dev,
      Option.getOrUndefined(info.ino),
    ].join(":");

  const statFile = (target: string) => fs.stat(target).pipe(Effect.orElseSucceed(() => undefined));

  const expectedFile = (file: TtsCatalogFile, target: string) =>
    statFile(target).pipe(
      Effect.map((info) =>
        info?.type === "File" && Number(info.size) === file.size ? info : undefined,
      ),
    );

  const digestMatches = Effect.fn("TtsModelStore.digest")(
    function* (file: TtsCatalogFile, target: string) {
      const hash = NodeCrypto.createHash("sha256");
      yield* fs
        .stream(target)
        .pipe(Stream.runForEach((chunk) => Effect.sync(() => void hash.update(chunk))));
      return hash.digest("hex") === file.sha256;
    },
    Effect.orElseSucceed(() => false),
  );

  const verifiedPath = Effect.fn("TtsModelStore.verifiedPath")(function* (
    file: TtsCatalogFile,
    target: string,
    onVerificationStart?: () => void,
  ) {
    const info = yield* expectedFile(file, target);
    if (!info) return undefined;
    const marker = identity(file, info);
    if (corrupt.get(target) === marker) return undefined;
    const recorded = yield* fs
      .readFileString(`${target}.verified`)
      .pipe(Effect.orElseSucceed(() => undefined));
    if (recorded === marker) return target;
    onVerificationStart?.();
    const valid = yield* digestMatches(file, target);
    if (!valid) corrupt.set(target, marker);
    const current = yield* expectedFile(file, target);
    if (!valid || !current || identity(file, current) !== marker) return undefined;
    yield* fs.writeFileString(`${target}.verified`, marker, { mode: 0o600 }).pipe(Effect.ignore);
    return target;
  });

  const tryLinkKnownCopy = Effect.fn("TtsModelStore.tryLinkKnownCopy")(function* (
    file: TtsCatalogFile,
  ) {
    const finalPath = filePath(file);
    for (const copy of knownCopies(file)) {
      const info = yield* expectedFile(file, copy);
      if (!info) continue;
      const marker = identity(file, info);
      if (corrupt.get(copy) === marker) continue;
      if (!(yield* digestMatches(file, copy))) {
        corrupt.set(copy, marker);
        continue;
      }
      yield* fs.makeDirectory(directory, { recursive: true }).pipe(Effect.ignore);
      const staged = `${finalPath}.${yield* random.uuidV4()}.part`;
      const linked = yield* fs.symlink(copy, staged).pipe(
        Effect.as(true),
        Effect.catch(() => fs.link(copy, staged).pipe(Effect.as(true))),
        Effect.orElseSucceed(() => false),
      );
      if (!linked) {
        yield* fs.remove(staged, { force: true }).pipe(Effect.ignore);
        continue;
      }
      const renamed = yield* fs.rename(staged, finalPath).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
      if (!renamed) {
        yield* fs.remove(staged, { force: true }).pipe(Effect.ignore);
        continue;
      }
      yield* fs
        .writeFileString(`${finalPath}.verified`, marker, { mode: 0o600 })
        .pipe(Effect.ignore);
      return finalPath;
    }
    return undefined;
  });

  const fetchInto = Effect.fn("TtsModelStore.fetch")(function* (
    file: TtsCatalogFile,
    url: string,
    partialPath: string,
    offset: number,
    onProgress?: (downloaded: number) => void,
  ) {
    const request = HttpClientRequest.get(url).pipe(
      offset > 0 ? HttpClientRequest.setHeader("Range", `bytes=${offset}-`) : (r) => r,
    );
    const response = yield* http.execute(request);
    const resumed = offset > 0 && response.status === 206;
    if (!resumed && response.status !== 200) {
      return yield* new TtsModelDownloadError({
        file: file.localFilename,
        reason: "status",
        status: response.status,
      });
    }
    if (resumed) {
      const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers["content-range"] ?? "");
      if (
        !range ||
        Number(range[1]) !== offset ||
        Number(range[2]) !== file.size - 1 ||
        Number(range[3]) !== file.size
      ) {
        return yield* new TtsModelDownloadError({
          file: file.localFilename,
          reason: "range",
        });
      }
    }
    const start = resumed ? offset : 0;
    const contentLength = response.headers["content-length"];
    if (
      contentLength !== undefined &&
      Number.isFinite(Number(contentLength)) &&
      Number(contentLength) !== file.size - start
    ) {
      return yield* new TtsModelDownloadError({ file: file.localFilename, reason: "size" });
    }
    let downloaded = start;
    onProgress?.(downloaded);
    yield* response.stream.pipe(
      Stream.tap((chunk) => {
        downloaded += chunk.byteLength;
        if (downloaded > file.size) {
          return Effect.fail(
            new TtsModelDownloadError({ file: file.localFilename, reason: "size" }),
          );
        }
        onProgress?.(downloaded);
        return Effect.void;
      }),
      Stream.run(fs.sink(partialPath, { flag: resumed ? "a" : "w", mode: 0o600 })),
    );
    return downloaded;
  });

  const download: TtsModelStore["Service"]["download"] = Effect.fn("TtsModelStore.download")(
    function* (file, progress = {}) {
      yield* Effect.annotateCurrentSpan({ ttsFile: file.localFilename });
      const finalPath = filePath(file);
      yield* fs.makeDirectory(directory, { recursive: true });
      if (yield* verifiedPath(file, finalPath, progress.onVerificationStart)) return finalPath;
      const linked = yield* tryLinkKnownCopy(file);
      if (linked) return linked;

      const partialPath = `${finalPath}.${yield* random.uuidV4()}.part`;
      const url = `https://huggingface.co/${file.repo}/resolve/${file.revision}/${file.remotePath}`;
      return yield* Effect.gen(function* () {
        for (let attempt = 1; attempt <= DOWNLOAD_ATTEMPTS; attempt += 1) {
          const offset = Number((yield* statFile(partialPath))?.size ?? 0);
          if (offset === file.size) break;
          const downloaded = yield* fetchInto(
            file,
            url,
            partialPath,
            offset,
            progress.onProgress,
          ).pipe(
            Effect.catchIf(
              (error) => attempt < DOWNLOAD_ATTEMPTS && error._tag !== "TtsModelDownloadError",
              () => Effect.succeed(-1),
            ),
          );
          if (downloaded === file.size) break;
        }
        progress.onVerificationStart?.();
        const complete = yield* expectedFile(file, partialPath);
        if (!complete || !(yield* digestMatches(file, partialPath))) {
          return yield* new TtsModelDownloadError({
            file: file.localFilename,
            reason: "verification",
          });
        }
        yield* fs.rename(partialPath, finalPath);
        const info = yield* fs.stat(finalPath);
        yield* fs
          .writeFileString(`${finalPath}.verified`, identity(file, info), { mode: 0o600 })
          .pipe(Effect.ignore);
        return finalPath;
      }).pipe(
        Effect.onExit((exit) =>
          Exit.isSuccess(exit)
            ? Effect.void
            : fs.remove(partialPath, { force: true }).pipe(Effect.ignore),
        ),
      );
    },
  );

  return TtsModelStore.of({
    isReady: Effect.fn("TtsModelStore.isReady")((file) =>
      expectedFile(file, filePath(file)).pipe(
        Effect.map(
          (info) => info !== undefined && corrupt.get(filePath(file)) !== identity(file, info),
        ),
      ),
    ),
    installedPath: Effect.fn("TtsModelStore.installedPath")((file) =>
      verifiedPath(file, filePath(file)),
    ),
    download,
    linkedFrom: Effect.fn("TtsModelStore.linkedFrom")((file) =>
      fs.readLink(filePath(file)).pipe(Effect.orElseSucceed(() => undefined)),
    ),
    remove: Effect.fn("TtsModelStore.remove")(function* (file) {
      const target = filePath(file);
      yield* fs.remove(target, { force: true });
      yield* fs.remove(`${target}.verified`, { force: true });
    }),
  });
});

export const layer = Layer.effect(TtsModelStore, make);
