// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - isolated Silero VAD worker outside the Effect runtime.
import * as NodeChildProcess from "node:child_process";

const vadLoaderEntry = `
  const { createRequire, findPackageJSON } = await import("node:module");
  const { dirname, join } = await import("node:path");
  const loadSpeechModule = async (moduleUrl) => {
    let speech;
    if (moduleUrl) speech = await import(moduleUrl);
    else {
      const packagePath = findPackageJSON("transcribe-cpp", baseUrl);
      if (!packagePath) throw new Error("The native speech package is unavailable.");
      speech = createRequire(packagePath)(join(dirname(packagePath), "dist/index.js"));
    }
    if (process.versions.electron && !process.env.TRANSCRIBE_LIBRARY) {
      const directory = speech.artifactDir();
      const unpacked = directory.replace(/\\.asar([\\\\/])/g, ".asar.unpacked$1");
      if (unpacked !== directory) process.env.TRANSCRIBE_LIBRARY = join(unpacked,
        process.platform === "win32" ? "transcribe.dll"
          : process.platform === "darwin" ? "libtranscribe.dylib" : "libtranscribe.so");
    }
    return speech;
  };
`;

const vadWorkerEntry = `
let vadModel;
let vad;
let frameSamples = 512;

process.on("message", async (message) => {
  try {
    if (message.kind === "load") {
      const speech = await loadSpeechModule(message.moduleUrl);
      vadModel = await speech.TranscribeModel.load(message.path, { backend: "cpu" });
      frameSamples = vadModel.vadInfo.frameSamples || 512;
      vad = vadModel.createVadSession({ nThreads: 1 });
      process.send({
        type: "t3-vad-reply",
        ok: true,
        rssBytes: process.memoryUsage().rss,
      });
    } else if (message.kind === "detect") {
      await vad.streamReset();
      const threshold = typeof message.threshold === "number" ? message.threshold : 0.45;
      const feedResult = await vad.streamFeed(message.pcm);
      const flushResult = await vad.streamFlush();
      const probs = [...feedResult.probs, ...flushResult.probs];
      let maxProbability = 0;
      let speechFrames = 0;
      for (const p of probs) {
        if (p > maxProbability) maxProbability = p;
        if (p >= threshold) speechFrames += 1;
      }
      process.send({
        type: "t3-vad-reply",
        ok: true,
        hasSpeech: speechFrames > 0,
        maxProbability,
        speechFrames,
        totalFrames: probs.length,
        rssBytes: process.memoryUsage().rss,
      });
    }
  } catch (error) {
    process.send({
      type: "t3-vad-reply",
      ok: false,
      error: error instanceof Error ? (error.stack ?? error.message) : String(error),
    });
  }
});
process.on("disconnect", () => process.kill(process.pid, "SIGKILL"));
`;

type VadReply = {
  readonly type: "t3-vad-reply";
  readonly ok: boolean;
  readonly hasSpeech?: boolean;
  readonly maxProbability?: number;
  readonly speechFrames?: number;
  readonly totalFrames?: number;
  readonly rssBytes?: number;
  readonly error?: string;
};

export type LoadedVadWorker = {
  readonly detect: (
    pcm: Float32Array,
    threshold?: number,
  ) => Promise<{
    readonly hasSpeech: boolean;
    readonly maxProbability: number;
    readonly speechFrames: number;
    readonly totalFrames: number;
  }>;
  readonly rssBytes: () => number;
  readonly dispose: () => Promise<void>;
};

/**
 * Loads only the ~1.2 MB Silero VAD GGUF model on CPU in an isolated child process so
 * wake-word standby gating does not need to keep the 700 MB ASR model in memory.
 */
export async function loadNativeVadWorker(
  vadPath: string,
  signal: AbortSignal,
  moduleUrl?: string,
): Promise<LoadedVadWorker> {
  signal.throwIfAborted();
  const loader = `const baseUrl = ${JSON.stringify(import.meta.url)};
    const moduleUrl = process.argv[1];${vadLoaderEntry}`;
  const child = NodeChildProcess.spawn(
    process.execPath,
    ["--input-type=module", "-e", loader + vadWorkerEntry, ...(moduleUrl ? [moduleUrl] : [])],
    {
      stdio: ["ignore", "ignore", "inherit", "ipc"],
      serialization: "advanced",
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: "1",
        TRANSCRIBE_BACKENDS: "cpu",
      },
    },
  );

  let stopped = false;
  let lastRssBytes = 0;
  let pending: ReturnType<typeof Promise.withResolvers<VadReply>> | undefined;
  const exited = Promise.withResolvers<void>();

  const fail = (error: Error) => {
    stopped = true;
    pending?.reject(error);
    pending = undefined;
  };
  child.on("error", (error) => {
    fail(error);
    exited.resolve();
  });
  child.on("exit", (code, exitSignal) => {
    fail(new Error(`VAD process exited (${exitSignal ?? code}).`));
    signal.removeEventListener("abort", stop);
    exited.resolve();
  });
  child.on("message", (message: unknown) => {
    if (
      typeof message !== "object" ||
      message === null ||
      !("type" in message) ||
      message.type !== "t3-vad-reply"
    ) {
      return;
    }
    const reply = message as VadReply;
    if (typeof reply.rssBytes === "number") lastRssBytes = reply.rssBytes;
    const request = pending;
    pending = undefined;
    if (reply.ok) request?.resolve(reply);
    else request?.reject(new Error(reply.error ?? "Native VAD failed."));
  });

  function stop() {
    fail(new Error("VAD process stopped."));
    child.kill("SIGKILL");
  }

  signal.addEventListener("abort", stop, { once: true });
  if (signal.aborted) stop();

  const send = (message: object) => {
    if (stopped) return Promise.reject(new Error("VAD process stopped."));
    if (pending) return Promise.reject(new Error("VAD process is busy."));
    const request = Promise.withResolvers<VadReply>();
    pending = request;
    child.send(message, (error) => {
      if (error) {
        request.reject(error);
        if (pending === request) pending = undefined;
      }
    });
    return request.promise;
  };

  const dispose = async () => {
    stop();
    await exited.promise;
  };

  try {
    await send({ kind: "load", path: vadPath, moduleUrl });
  } catch (error) {
    await dispose();
    throw error;
  }

  return {
    detect: async (pcm, threshold = 0.45) => {
      const reply = await send({ kind: "detect", pcm, threshold });
      return {
        hasSpeech: reply.hasSpeech === true,
        maxProbability: reply.maxProbability ?? 0,
        speechFrames: reply.speechFrames ?? 0,
        totalFrames: reply.totalFrames ?? 0,
      };
    },
    rssBytes: () => lastRssBytes,
    dispose,
  };
}
