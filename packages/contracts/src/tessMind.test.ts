import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import {
  DEFAULT_TESS_VOICE_RAM_CAP_MB,
  DEFAULT_TESS_VOICE_STORAGE_CAP_MB,
  DEFAULT_TESS_RUNTIME_CONFIG,
  TessRuntimeConfig,
  TessRuntimeConfigPatch,
} from "./tessRuntime.ts";
import { TessMindPrewarmRequest, TessVoiceStorageBudget, voiceStorageBudget } from "./tessMind.ts";

const decodePrewarm = Schema.decodeUnknownSync(TessMindPrewarmRequest);
const decodeBudget = Schema.decodeSync(TessVoiceStorageBudget);
const decodeRuntimeConfig = Schema.decodeUnknownSync(TessRuntimeConfig);
const decodePatch = Schema.decodeSync(TessRuntimeConfigPatch);
const decodeNextConfig = Schema.decodeSync(TessRuntimeConfig);

describe("TessMindPrewarmRequest", () => {
  it("takes the partial transcript the voice lab sends and nothing else", () => {
    expect(decodePrewarm({ text: "hey tess book the porto hotel" })).toEqual({
      text: "hey tess book the porto hotel",
    });
    // The lab sends one field; the old input/mode/subject shape is not a prewarm.
    expect(() => decodePrewarm({ input: "hey tess", mode: "voice" })).toThrow();
    expect(() => decodePrewarm({ text: "" })).toThrow();
    expect(() => decodePrewarm({ text: "x".repeat(401) })).toThrow();
  });
});

describe("voice storage budget", () => {
  it("carries every tier from the design with a cap and a policy", () => {
    const budget = voiceStorageBudget({ storageCapMb: 1_536, ramCapMb: 1_024 });
    expect(Object.keys(budget.tiers).toSorted()).toEqual([
      "call_templates",
      "learning_clips",
      "live",
      "logs",
      "models",
      "scene_graph",
      "voice_profiles",
    ]);
    for (const tier of Object.values(budget.tiers)) {
      expect(tier.capMb).toBeGreaterThanOrEqual(0);
      expect(tier.policy.length).toBeGreaterThan(0);
    }
    // The tiers add up to what §4 measured, so the total is a split and not an extra limit.
    const total = Object.values(budget.tiers).reduce((sum, tier) => sum + tier.capMb, 0);
    expect(total).toBe(1_477);
  });

  it("round-trips through its own schema with the owner's total", () => {
    const budget = voiceStorageBudget({ storageCapMb: 2_048, ramCapMb: 512 });
    expect(decodeBudget(budget)).toEqual(budget);
    expect(budget.storageCapMb).toBe(2_048);
    expect(budget.ramCapMb).toBe(512);
  });
});

describe("voice caps in the runtime settings", () => {
  it("defaults to the measured RAM and storage budget", () => {
    expect(DEFAULT_TESS_RUNTIME_CONFIG.voiceRamCapMb).toBe(DEFAULT_TESS_VOICE_RAM_CAP_MB);
    expect(DEFAULT_TESS_RUNTIME_CONFIG.voiceStorageCapMb).toBe(DEFAULT_TESS_VOICE_STORAGE_CAP_MB);
  });

  it("holds the caps inside a range the coordinator can use", () => {
    expect(decodeRuntimeConfig({ voiceRamCapMb: 2_048 }).voiceRamCapMb).toBe(2_048);
    expect(() => decodeRuntimeConfig({ voiceRamCapMb: 1 })).toThrow();
    expect(() => decodeRuntimeConfig({ voiceStorageCapMb: 1_000_000 })).toThrow();
  });

  it("patches one cap without disturbing the other", () => {
    const patch = decodePatch({ voiceStorageCapMb: 900 });
    const next = decodeNextConfig({
      ...DEFAULT_TESS_RUNTIME_CONFIG,
      ...patch,
    });
    expect(next.voiceStorageCapMb).toBe(900);
    expect(next.voiceRamCapMb).toBe(DEFAULT_TESS_VOICE_RAM_CAP_MB);
    const ram = decodePatch({ voiceRamCapMb: 768 });
    expect(ram.voiceRamCapMb).toBe(768);
  });
});

const encodeRuntimeConfig = Schema.encodeSync(TessRuntimeConfig);
const encodeVoicePatch = Schema.encodeSync(TessRuntimeConfigPatch);

it("defaults the voice engine off for old settings and round-trips both keys", () => {
  const previous = decodeRuntimeConfig({});
  expect(previous.voiceEngineEnabled).toBe(false);
  expect(previous.voiceEngineEntrypoint).toBe("");

  const patch = { voiceEngineEnabled: true, voiceEngineEntrypoint: "/lab/tess.sh" };
  expect(decodePatch(encodeVoicePatch(patch))).toEqual(patch);
  const settings = { ...previous, ...patch };
  expect(decodeRuntimeConfig(encodeRuntimeConfig(settings))).toEqual(settings);
});
