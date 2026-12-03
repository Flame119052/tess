import { expect, it } from "vite-plus/test";

import {
  Pcm80msFrameChunker,
  WAKE_FRAME_SAMPLES,
  WakeDetectorStateMachine,
} from "./OpenWakeWordBridge.ts";

it("chunks arbitrary float32 PCM into exact 80 ms openWakeWord frames", () => {
  const chunker = new Pcm80msFrameChunker();
  expect(chunker.pushFloat32(new Float32Array(600).fill(0.25))).toHaveLength(0);
  expect(chunker.pendingSamples()).toBe(600);

  const frames = chunker.pushFloat32(new Float32Array(WAKE_FRAME_SAMPLES).fill(-0.5));
  expect(frames).toHaveLength(1);
  expect(frames[0]).toHaveLength(WAKE_FRAME_SAMPLES);
  expect(frames[0]?.[0]).toBe(8192);
  expect(frames[0]?.[600]).toBe(-16384);
  expect(chunker.pendingSamples()).toBe(600);

  chunker.reset();
  expect(chunker.pendingSamples()).toBe(0);
});

it("requires the configured consecutive-hit streak before firing", () => {
  const detector = new WakeDetectorStateMachine({
    modelPath: "/models/tess.onnx",
    threshold: 0.5,
    minConsecutiveFrames: 3,
    cooldownMs: 1_000,
  });

  expect(detector.scoreFrame(0.8, 0).detected).toBe(false);
  expect(detector.scoreFrame(0.8, 80).detected).toBe(false);
  expect(detector.scoreFrame(0.8, 160).detected).toBe(true);
});

it("resets the manual patience streak after a below-threshold frame", () => {
  const detector = new WakeDetectorStateMachine({
    modelPath: "/models/tess.onnx",
    threshold: 0.5,
    minConsecutiveFrames: 2,
    cooldownMs: 1_000,
  });

  expect(detector.scoreFrame(0.8, 0).detected).toBe(false);
  expect(detector.scoreFrame(0.1, 80).detected).toBe(false);
  expect(detector.scoreFrame(0.8, 160).detected).toBe(false);
  expect(detector.scoreFrame(0.8, 240).detected).toBe(true);
});

it("suppresses repeated hits during cooldown and fires again after it", () => {
  const detector = new WakeDetectorStateMachine({
    modelPath: "/models/tess.onnx",
    threshold: 0.5,
    minConsecutiveFrames: 1,
    cooldownMs: 1_000,
  });

  expect(detector.scoreFrame(0.8, 0).detected).toBe(true);
  expect(detector.scoreFrame(0.8, 500).detected).toBe(false);
  expect(detector.scoreFrame(0.8, 999).detected).toBe(false);
  expect(detector.scoreFrame(0.8, 1_000).detected).toBe(true);
});

it("selects the STT regex fallback mode when no model path is configured", () => {
  const detector = new WakeDetectorStateMachine({ modelPath: null });
  expect(detector.mode).toBe("stt_regex_fallback");
  expect(detector.scoreFrame(0.9, 0).source).toBe("stt_regex_fallback");
});
