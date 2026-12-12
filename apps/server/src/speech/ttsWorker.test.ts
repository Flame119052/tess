// oxlint-disable effecttsgo/node-builtin-import -- Exercises the worker executable and native package.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import { it as effectIt } from "@effect/vitest";
import { ENVIRONMENT_TTS_STREAM_SAMPLE_RATE } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import { expect, it } from "vite-plus/test";

import { peakRssBytes, TTS_WORKER_SAMPLE_RATE, ttsWorkerSource } from "./ttsWorker.ts";

it("matches the streamed speech sample rate", () => {
  expect(TTS_WORKER_SAMPLE_RATE).toBe(ENVIRONMENT_TTS_STREAM_SAMPLE_RATE);
});

effectIt.effect("starts the internal speech worker and loads the native runtime from disk", () =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "darwin" && (yield* HostProcess.Architecture) === "x64")
      return;
    yield* Effect.promise(async () => {
      const entry = NodePath.resolve(import.meta.dirname, "../bin.ts");
      const child = NodeChildProcess.spawn(process.execPath, [entry, "__tts-worker"], {
        stdio: ["ignore", "ignore", "ignore", "ipc"],
        signal: AbortSignal.timeout(10_000),
      });
      const reply = new Promise<unknown>((resolve, reject) => {
        child.once("message", resolve);
        child.once("error", reject);
        child.once("exit", (code) => {
          reject(new Error(`Speech worker exited before handling its message (${String(code)}).`));
        });
      });
      try {
        child.send({ kind: "load", engine: "kokoro", modelPath: import.meta.filename });
        await expect(reply).resolves.toMatchObject({
          type: "t3-tts-reply",
          ok: false,
          error: expect.stringContaining("Protobuf parsing failed"),
        });
      } finally {
        child.kill();
      }
    });
  }),
);

it("creates the ONNX session with the CPU arena on and the memory pattern off", () => {
  // Measured on the same graph: arena on is 377 MiB peak against 510 MiB with it off, and the
  // audio is byte-identical. `all` and two threads are what the current voice depends on.
  expect(ttsWorkerSource).toContain("enableCpuMemArena: true");
  expect(ttsWorkerSource).toContain("enableMemPattern: false");
  expect(ttsWorkerSource).toContain('graphOptimizationLevel: "all"');
  expect(ttsWorkerSource).toContain("intraOpNumThreads: 2");
  expect(ttsWorkerSource).toContain("interOpNumThreads: 1");
});

it("reports peak RSS from the worker, not the reading taken after a render", () => {
  expect(ttsWorkerSource).toContain("let peakRssBytes = 0;");
  expect(ttsWorkerSource).toContain("rssBytes: reportRssBytes(),");
  expect(ttsWorkerSource).not.toContain("rssBytes: process.memoryUsage().rss");
});

it("keeps the highest RSS across several renders, and ignores replies without one", () => {
  // A render frees its workspace before replying, so the last reading is the smallest one.
  const replies = [271, 377, 268, undefined, 302];
  const peak = replies.reduce<number>((current, reported) => peakRssBytes(current, reported), 0);
  expect(peak).toBe(377);
  expect(peakRssBytes(377, 268)).toBe(377);
  expect(peakRssBytes(377, undefined)).toBe(377);
});
