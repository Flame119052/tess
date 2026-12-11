import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Digest from "effect/crypto/Digest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http";

import * as HostProcess from "@t3tools/shared/HostProcess";

import * as ServerConfig from "../config.ts";
import * as SpeechModelStore from "./SpeechModelStore.ts";

const bytes = Uint8Array.from({ length: 64 }, (_, index) => (index * 7) % 256);
const SPLIT = 20;

const harness = Effect.gen(function* () {
  const digest = yield* Digest.Digest;
  const model = {
    id: "fixture/speech-model",
    revision: "a".repeat(40),
    filename: "model.gguf",
    size: bytes.length,
    sha256: Hex.encode(yield* digest.digest(Digest.sha256, bytes).pipe(Effect.orDie)),
  };
  const config = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const directory = path.join(config.stateDir, "speech", "models");
  const stale = path.join(directory, model.filename);
  yield* fs.makeDirectory(directory, { recursive: true });
  yield* fs.writeFile(stale, new Uint8Array(bytes.length));
  const bodyStarted = yield* Deferred.make<void>();
  const requests: HttpClientRequest.HttpClientRequest[] = [];
  const transportFailure = (request: HttpClientRequest.HttpClientRequest) =>
    new HttpClientError.HttpClientError({
      reason: new HttpClientError.TransportError({ request, cause: new Error("reset") }),
    });
  const bodies = {
    current: (
      request: HttpClientRequest.HttpClientRequest,
    ): Stream.Stream<Uint8Array, HttpClientError.HttpClientError> =>
      Stream.fail(transportFailure(request)),
  };
  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      requests.push(request);
      const body = bodies.current(request);
      const resumed = request.headers["range"] === `bytes=${SPLIT}-`;
      return Object.defineProperty(
        HttpClientResponse.fromWeb(
          request,
          new Response(null, {
            status: resumed ? 206 : 200,
            headers: resumed
              ? {
                  "content-range": `bytes ${SPLIT}-${bytes.length - 1}/${bytes.length}`,
                  "content-length": String(bytes.length - SPLIT),
                }
              : { "content-length": String(bytes.length) },
          }),
        ),
        "stream",
        {
          value: Stream.concat(
            Stream.fromEffect(Deferred.succeed(bodyStarted, undefined)).pipe(Stream.drain),
            body,
          ),
        },
      );
    }),
  );
  const openStore = SpeechModelStore.SpeechModelStore.pipe(
    Effect.provide(
      SpeechModelStore.layer.pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient, client))),
    ),
  );
  const store = yield* openStore;
  return {
    model,
    directory,
    stale,
    fs,
    requests,
    bodies,
    transportFailure,
    bodyStarted,
    store,
    openStore,
  };
});

const dependencies = ServerConfig.layerTest("/tmp", { prefix: "speech-model-store-" }).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

it.effect("resumes an interrupted transfer, replaces a corrupt same-size file, and marks it", () =>
  Effect.gen(function* () {
    const h = yield* harness;
    h.bodies.current = (request) =>
      request.headers["range"]
        ? Stream.succeed(bytes.subarray(SPLIT))
        : Stream.concat(
            Stream.succeed(bytes.subarray(0, SPLIT)),
            Stream.fail(h.transportFailure(request)),
          );
    expect(yield* h.store.isReady(h.model)).toBe(true);
    expect(yield* h.store.installedPath(h.model)).toBeUndefined();
    expect(yield* h.store.isReady(h.model)).toBe(false);

    const progress: number[] = [];
    const installed = yield* h.store.download(h.model, {
      onProgress: (downloaded) => progress.push(downloaded),
    });
    expect(installed).toBe(h.stale);
    expect(h.requests.map((request) => request.headers["range"])).toEqual([
      undefined,
      `bytes=${SPLIT}-`,
    ]);
    const pinnedUrl = `https://huggingface.co/${h.model.id}/resolve/${h.model.revision}/${h.model.filename}`;
    expect(h.requests.map((request) => request.url)).toEqual([pinnedUrl, pinnedUrl]);
    expect(progress.at(0)).toBe(0);
    expect(progress.at(-1)).toBe(bytes.length);
    expect([...(yield* h.fs.readFile(installed))]).toEqual([...bytes]);
    expect((yield* h.fs.readDirectory(h.directory)).sort()).toEqual([
      "model.gguf",
      "model.gguf.verified",
    ]);
    expect(yield* h.store.isReady(h.model)).toBe(true);
    expect(yield* h.store.installedPath(h.model)).toBe(installed);
    const requestsBeforeReuse = h.requests.length;
    expect(yield* h.store.download(h.model)).toBe(installed);
    expect(h.requests).toHaveLength(requestsBeforeReuse);
  }).pipe(Effect.provide(dependencies)),
);

it.effect("fetches a file from its own URL and keeps a repository subfolder out of the store", () =>
  Effect.gen(function* () {
    const h = yield* harness;
    h.bodies.current = () => Stream.succeed(bytes);
    const archive = {
      ...h.model,
      filename: "runtime/library.tar.gz",
      url: "https://example.test/library.tar.gz",
    };
    const installed = yield* h.store.download(archive);
    expect(h.requests.map((request) => request.url)).toEqual([archive.url]);
    expect(installed).toBe(`${h.directory}/library.tar.gz`);
    expect(yield* h.store.installedPath(archive)).toBe(installed);
  }).pipe(Effect.provide(dependencies)),
);

it.effect("rejects a same-size download whose SHA-256 differs from the catalog", () =>
  Effect.gen(function* () {
    const h = yield* harness;
    h.bodies.current = () => Stream.succeed(new Uint8Array(bytes.length));
    const result = yield* Effect.result(h.store.download(h.model));
    expect(result).toMatchObject({ _tag: "Failure", failure: { reason: "verification" } });
    expect(yield* h.fs.readDirectory(h.directory)).toEqual(["model.gguf"]);
    expect(yield* h.store.installedPath(h.model)).toBeUndefined();
  }).pipe(Effect.provide(dependencies)),
);

it.effect("cleans only download partials on cancellation or restart", () =>
  Effect.gen(function* () {
    const h = yield* harness;
    h.bodies.current = () => Stream.concat(Stream.succeed(bytes.subarray(0, SPLIT)), Stream.never);
    const fiber = yield* h.store.download(h.model).pipe(Effect.forkChild);
    yield* Deferred.await(h.bodyStarted);
    yield* Fiber.interrupt(fiber);
    expect(yield* h.fs.readDirectory(h.directory)).toEqual(["model.gguf"]);
    expect([...(yield* h.fs.readFile(h.stale))]).toEqual([...new Uint8Array(bytes.length)]);
    const orphan = `${h.stale}.f660de6c-e172-4146-8ffe-d3c32eb48cd4.part`;
    yield* h.fs.writeFile(orphan, bytes.subarray(0, SPLIT));
    yield* h.fs.writeFileString(`${h.stale}.notes.part`, "not a download");
    yield* h.openStore;
    expect((yield* h.fs.readDirectory(h.directory)).sort()).toEqual([
      "model.gguf",
      "model.gguf.notes.part",
    ]);
  }).pipe(Effect.provide(dependencies)),
);

it.effect("links a verified model file from another folder and never deletes it", () =>
  Effect.gen(function* () {
    const h = yield* harness;
    const path = yield* Path.Path;
    const elsewhere = yield* h.fs.makeTempDirectoryScoped({ prefix: "speech-other-app-" });
    const nested = path.join(elsewhere, "hub", "snapshots");
    yield* h.fs.makeDirectory(nested, { recursive: true });
    const impostor = path.join(elsewhere, "same-size.gguf");
    const existing = path.join(nested, "renamed-by-the-other-app.gguf");
    yield* h.fs.writeFile(impostor, new Uint8Array(bytes.length));
    yield* h.fs.writeFile(existing, bytes);
    // A second file from the same repository, such as a voice beside its model.
    const voiceBytes = bytes.subarray(0, 32);
    const voice = {
      ...h.model,
      filename: "voice.safetensors",
      size: voiceBytes.length,
      sha256: Hex.encode(
        yield* (yield* Digest.Digest).digest(Digest.sha256, voiceBytes).pipe(Effect.orDie),
      ),
    };
    yield* h.fs.writeFile(path.join(nested, "voice.safetensors"), voiceBytes);

    expect(yield* h.store.link([h.model], impostor)).toEqual([]);
    expect(yield* h.store.linkedFrom(h.model)).toBeUndefined();

<<<<<<< HEAD
    expect(yield* h.store.link([h.model], elsewhere)).toEqual([h.model.id]);
=======
    expect(new Set(yield* h.store.link([h.model, voice], spaced))).toEqual(
      new Set([h.model, voice]),
    );
    expect(yield* h.store.installedPath(voice)).toBeDefined();
>>>>>>> d32cf83a4d97e70252a30e8b0961bb78d2ae2159
    expect(yield* h.store.linkedFrom(h.model)).toBe(existing);
    expect(yield* h.store.installedPath(h.model)).toBe(h.stale);
    expect(h.requests).toHaveLength(0);
    // Pointing at T3 Code's own folder must not turn the link into a link to itself.
    expect(yield* h.store.link([h.model], h.directory)).toEqual([]);
    expect(yield* h.store.installedPath(h.model)).toBe(h.stale);

    yield* h.store.remove(h.model);
    expect(yield* h.store.isReady(h.model)).toBe(false);
    expect([...(yield* h.fs.readFile(existing))]).toEqual([...bytes]);
  }).pipe(Effect.scoped, Effect.provide(dependencies)),
);

it.effect("installs from a Hugging Face cache copy instead of downloading", () =>
  Effect.gen(function* () {
    const h = yield* harness;
    const path = yield* Path.Path;
    const home = yield* h.fs.makeTempDirectoryScoped({ prefix: "speech-home-" });
    const snapshot = path.join(
      home,
      ".cache/huggingface/hub/models--fixture--speech-model/snapshots",
      h.model.revision,
    );
    yield* h.fs.makeDirectory(snapshot, { recursive: true });
    const cached = path.join(snapshot, h.model.filename);
    yield* h.fs.writeFile(cached, bytes);
    const store = yield* h.openStore.pipe(Effect.provideService(HostProcess.HomeDirectory, home));

    expect(yield* store.download(h.model)).toBe(h.stale);
    expect(yield* store.linkedFrom(h.model)).toBe(cached);
    expect(h.requests).toHaveLength(0);
  }).pipe(Effect.scoped, Effect.provide(dependencies)),
);

it.effect("auto-discovers and symlinks verified Parakeet and Silero models from Hex on macOS", () =>
  Effect.gen(function* () {
    const h = yield* harness;
    const path = yield* Path.Path;
    const digest = yield* Digest.Digest;
    const home = yield* h.fs.makeTempDirectoryScoped({ prefix: "speech-hex-home-" });
    const hexModelsDir = path.join(home, "Library", "Application Support", "hex", "models");
    yield* h.fs.makeDirectory(hexModelsDir, { recursive: true });

    const parakeetBytes = Uint8Array.from({ length: 96 }, (_, index) => (index * 13) % 256);
    const sileroBytes = Uint8Array.from({ length: 48 }, (_, index) => (index * 5) % 256);
    const parakeet = {
      id: "handy-computer/parakeet-unified-en-0.6b-gguf",
      revision: "7e948f21b7bdbac698d3318db9d350f1096f3b6c",
      filename: "parakeet-unified-en-0.6b-Q8_0.gguf",
      size: parakeetBytes.length,
      sha256: Hex.encode(yield* digest.digest(Digest.sha256, parakeetBytes).pipe(Effect.orDie)),
    };
    const silero = {
      id: "handy-computer/silero-vad-v6.2-gguf",
      revision: "97bbd75179f535e4708bccdf61e9278b8b60dfc7",
      filename: "silero-vad-v6.2-F32.gguf",
      size: sileroBytes.length,
      sha256: Hex.encode(yield* digest.digest(Digest.sha256, sileroBytes).pipe(Effect.orDie)),
    };
    const hexParakeet = path.join(hexModelsDir, parakeet.filename);
    const hexSilero = path.join(hexModelsDir, silero.filename);
    yield* h.fs.writeFile(hexParakeet, parakeetBytes);
    yield* h.fs.writeFile(hexSilero, sileroBytes);

    const store = yield* h.openStore.pipe(
      Effect.provideService(HostProcess.HomeDirectory, home),
      Effect.provideService(HostProcess.Platform, "darwin"),
    );

    // Auto-discovery makes both models immediately ready via symlink without any HTTP download.
    expect(yield* store.isReady(parakeet)).toBe(true);
    expect(yield* store.linkedFrom(parakeet)).toBe(hexParakeet);
    expect(yield* store.installedPath(parakeet)).toBe(path.join(h.directory, parakeet.filename));

    expect(yield* store.isReady(silero)).toBe(true);
    expect(yield* store.linkedFrom(silero)).toBe(hexSilero);
    expect(yield* store.installedPath(silero)).toBe(path.join(h.directory, silero.filename));
    expect(h.requests).toHaveLength(0);

    // Removing the link leaves Hex's original file intact and suppresses re-linking until re-requested.
    yield* store.remove(parakeet);
    expect(yield* store.isReady(parakeet)).toBe(false);
    expect([...(yield* h.fs.readFile(hexParakeet))]).toEqual([...parakeetBytes]);
  }).pipe(Effect.scoped, Effect.provide(dependencies)),
);
