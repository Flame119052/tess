// oxlint-disable effecttsgo/node-builtin-import -- Probes for a system python3 before spawning the sidecar.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { expect, it } from "vite-plus/test";

import { PythonJsonLinesProcess } from "./pythonJsonLines.ts";

const sidecarPath = NodeURL.fileURLToPath(
  new URL("./sidecars/expressive_tts_sidecar.py", import.meta.url),
);
const hasPython =
  HostProcess.Platform.defaultValue() !== "win32" &&
  NodeChildProcess.spawnSync("python3", ["--version"], { stdio: "ignore" }).status === 0;

// Only stdlib paths are exercised so no model or MLX dependency is ever loaded.
it.skipIf(!hasPython)("speaks the JSON-lines protocol without loading models", async () => {
  const sidecar = PythonJsonLinesProcess.start(
    "python3",
    ["-I", sidecarPath, "--engine", "qwen3-tts-mlx"],
    NodePath.dirname(sidecarPath),
    10_000,
  );
  try {
    expect(await sidecar.startup).toEqual({ ok: true, ready: true, engine: "qwen3-tts-mlx" });
    expect(await sidecar.request({ cmd: "status" })).toEqual({
      ok: true,
      engine: "qwen3-tts-mlx",
      loadedEngines: [],
    });
    await expect(
      sidecar.request({ cmd: "synthesize", engine: "kokoro", text: "hi" }),
    ).rejects.toThrow("unsupported_engine: kokoro");
    await expect(sidecar.request({ cmd: "synthesize", text: "   " })).rejects.toThrow("empty_text");
    await expect(sidecar.request({ cmd: "nope" })).rejects.toThrow("unknown_cmd: nope");
    expect(await sidecar.request({ cmd: "close" })).toEqual({ ok: true, closed: true });
  } finally {
    sidecar.close();
  }
});
