import { expect, it } from "vite-plus/test";

import { peakRssBytes, ttsWorkerSource } from "./ttsWorker.ts";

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
