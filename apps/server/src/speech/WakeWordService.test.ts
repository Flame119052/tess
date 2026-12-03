import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { expect } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as WakeWordService from "./WakeWordService.ts";

const layer = WakeWordService.layerTest().pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-wake-service-test-" })),
  Layer.provideMerge(NodeServices.layer),
);

it.layer(layer)("WakeWordService recordings", (it) => {
  it.effect("saves opted-in wake WAVs locally and clears them as the reverse action", () =>
    Effect.gen(function* () {
      const wake = yield* WakeWordService.WakeWordService;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const pcmBytes = new Uint8Array(new Float32Array(16_000).fill(0.1).buffer);

      const disabled = yield* wake.saveRecording(pcmBytes);
      expect(disabled.savedWakeCount).toBe(0);

      yield* wake.updateSettings({ recordingEnabled: true });
      const saved = yield* wake.saveRecording(pcmBytes);
      expect(saved.savedWakeCount).toBe(1);

      const recordingsDir = path.join(config.stateDir, "voice", "wake-recordings");
      const names = yield* fs.readDirectory(recordingsDir);
      expect(names.filter((name) => name.endsWith(".wav"))).toHaveLength(1);
      const bytes = yield* fs.readFile(path.join(recordingsDir, names[0]!));
      expect(Buffer.from(bytes).subarray(0, 4).toString("ascii")).toBe("RIFF");
      expect(bytes.byteLength).toBe(44 + 16_000 * 2);

      const cleared = yield* wake.clearRecordings();
      expect(cleared.savedWakeCount).toBe(0);
      expect(cleared.settings.recordingEnabled).toBe(true);
    }),
  );
});
