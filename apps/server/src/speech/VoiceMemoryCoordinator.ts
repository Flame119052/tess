import {
  VOICE_MEMORY_BUDGET_BYTES,
  VOICE_MEMORY_SOFT_LIMIT_BYTES,
  type VoiceMemoryTelemetry,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ServerSettings from "../serverSettings.ts";

const MB = 1_024 * 1_024;
/** The soft ceiling keeps the hard cap reachable: eviction starts a little below it. */
const SOFT_LIMIT_RATIO = VOICE_MEMORY_SOFT_LIMIT_BYTES / VOICE_MEMORY_BUDGET_BYTES;

export type VoiceMemorySlot = "stt" | "vad" | "tts" | "sidecar";

type SlotState = {
  loaded: boolean;
  active: boolean;
  rssBytes: number;
  unload: (() => Effect.Effect<void>) | undefined;
};

/**
 * Tracks real RSS across STT, VAD, TTS and the voice-engine sidecar's process tree, and evicts
 * idle peer workers whenever loading another model would risk crossing the owner's RAM cap.
 */
export class VoiceMemoryCoordinator extends Context.Service<
  VoiceMemoryCoordinator,
  {
    readonly report: (
      slot: VoiceMemorySlot,
      update: {
        readonly loaded: boolean;
        readonly active?: boolean;
        readonly rssBytes: number;
        readonly unload?: () => Effect.Effect<void>;
      },
    ) => Effect.Effect<void>;
    readonly reportSync: (
      slot: VoiceMemorySlot,
      update: {
        readonly loaded: boolean;
        readonly active?: boolean;
        readonly rssBytes: number;
        readonly unload?: () => Effect.Effect<void>;
      },
    ) => void;
    readonly setActive: (slot: VoiceMemorySlot, active: boolean) => Effect.Effect<void>;
    readonly setActiveSync: (slot: VoiceMemorySlot, active: boolean) => void;
    readonly reserveBudget: (
      requester: VoiceMemorySlot,
      projectedBytes: number,
    ) => Effect.Effect<VoiceMemoryTelemetry>;
    readonly unloadAll: Effect.Effect<VoiceMemoryTelemetry>;
    readonly snapshot: Effect.Effect<VoiceMemoryTelemetry>;
  }
>()("t3/speech/VoiceMemoryCoordinator") {}

const make = Effect.gen(function* () {
  const settingsOption = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  /** The owner's RAM cap, or the measured default when no settings service is wired. */
  const readBudgetBytes = Effect.gen(function* () {
    if (Option.isNone(settingsOption)) return VOICE_MEMORY_BUDGET_BYTES;
    return yield* settingsOption.value.getSettings.pipe(
      Effect.map((current) => Math.max(256, current.tessRuntime.voiceRamCapMb) * MB),
      Effect.orElseSucceed(() => VOICE_MEMORY_BUDGET_BYTES),
    );
  });
  let budgetBytes = VOICE_MEMORY_BUDGET_BYTES;
  const softLimitBytes = () => Math.round(budgetBytes * SOFT_LIMIT_RATIO);

  const slots: Record<VoiceMemorySlot, SlotState> = {
    stt: { loaded: false, active: false, rssBytes: 0, unload: undefined },
    vad: { loaded: false, active: false, rssBytes: 0, unload: undefined },
    tts: { loaded: false, active: false, rssBytes: 0, unload: undefined },
    sidecar: { loaded: false, active: false, rssBytes: 0, unload: undefined },
  };
  const slotsInEvictionOrder = ["stt", "tts", "vad", "sidecar"] as const;

  const buildSnapshot = (): VoiceMemoryTelemetry => {
    const sttRssBytes = slots.stt.loaded ? slots.stt.rssBytes : 0;
    const vadRssBytes = slots.vad.loaded ? slots.vad.rssBytes : 0;
    const ttsRssBytes = slots.tts.loaded ? slots.tts.rssBytes : 0;
    const sidecarRssBytes = slots.sidecar.loaded ? slots.sidecar.rssBytes : 0;
    const totalRssBytes = sttRssBytes + vadRssBytes + ttsRssBytes + sidecarRssBytes;
    return {
      sttRssBytes,
      vadRssBytes,
      ttsRssBytes,
      sidecarRssBytes,
      totalRssBytes,
      budgetBytes,
      sttLoaded: slots.stt.loaded,
      vadLoaded: slots.vad.loaded,
      ttsLoaded: slots.tts.loaded,
      sidecarLoaded: slots.sidecar.loaded,
      underBudget: totalRssBytes <= budgetBytes,
    };
  };

  const reportSync: VoiceMemoryCoordinator["Service"]["reportSync"] = (slot, update) => {
    const target = slots[slot];
    target.loaded = update.loaded;
    target.rssBytes = update.loaded ? Math.max(0, Math.round(update.rssBytes)) : 0;
    if (update.active !== undefined) target.active = update.active;
    if (update.unload !== undefined) target.unload = update.unload;
    if (!update.loaded) target.active = false;
  };

  const report: VoiceMemoryCoordinator["Service"]["report"] = (slot, update) =>
    Effect.sync(() => reportSync(slot, update));

  const setActiveSync: VoiceMemoryCoordinator["Service"]["setActiveSync"] = (slot, active) => {
    slots[slot].active = active;
  };

  const setActive: VoiceMemoryCoordinator["Service"]["setActive"] = (slot, active) =>
    Effect.sync(() => setActiveSync(slot, active));

  const reserveBudget: VoiceMemoryCoordinator["Service"]["reserveBudget"] = Effect.fn(
    "VoiceMemoryCoordinator.reserveBudget",
  )(function* (requester, projectedBytes) {
    budgetBytes = yield* readBudgetBytes;
    // Evict largest idle peer slots first until projected combined RSS stays under the soft ceiling.
    const peers = slotsInEvictionOrder
      .filter((slot) => slot !== requester)
      .sort((a, b) => slots[b].rssBytes - slots[a].rssBytes);

    for (const peer of peers) {
      const otherBytes = slotsInEvictionOrder
        .filter((slot) => slot !== requester)
        .reduce((sum, slot) => sum + (slots[slot].loaded ? slots[slot].rssBytes : 0), 0);
      if (otherBytes + projectedBytes <= softLimitBytes()) break;
      const target = slots[peer];
      if (!target.loaded || target.active || !target.unload) continue;
      yield* target.unload().pipe(Effect.ignore);
    }

    return buildSnapshot();
  });

  const unloadAll: VoiceMemoryCoordinator["Service"]["unloadAll"] = Effect.gen(function* () {
    budgetBytes = yield* readBudgetBytes;
    for (const slot of slotsInEvictionOrder) {
      const target = slots[slot];
      if (!target.loaded || target.active || !target.unload) continue;
      yield* target.unload().pipe(Effect.ignore);
    }
    return buildSnapshot();
  }).pipe(Effect.withSpan("VoiceMemoryCoordinator.unloadAll"));

  return VoiceMemoryCoordinator.of({
    report,
    reportSync,
    setActive,
    setActiveSync,
    reserveBudget,
    unloadAll,
    snapshot: readBudgetBytes.pipe(
      Effect.map((next) => {
        budgetBytes = next;
        return buildSnapshot();
      }),
    ),
  });
});

export const layer = Layer.effect(VoiceMemoryCoordinator, make);
