import { describe, expect, it } from "vite-plus/test";
import {
  INITIAL_TESS_HUD_STATE,
  tessVoiceBarMode,
  tessVoiceTogglePatch,
  transitionTessHudState,
} from "./tessVoiceState";

describe("transitionTessHudState", () => {
  it("walks the full wake-word -> listening -> thinking -> speaking -> standby lifecycle", () => {
    let state = transitionTessHudState(INITIAL_TESS_HUD_STATE, { type: "ARM_WAKE_WORD" });
    expect(state.phase).toBe("standby");
    expect(tessVoiceBarMode(state.phase, false)).toBe("hidden");
    expect(state.wakeWordArmed).toBe(true);
    expect(tessVoiceBarMode(state.phase, true)).toBe("dismissible");

    // Standalone "Tess" transitions to active listening, but a dismissed bar stays
    // dismissed: hiding is not muting, and wake must not resurrect the UI.
    state = transitionTessHudState(state, { type: "WAKE_TRIGGERED", command: "" });
    expect(state.phase).toBe("listening");
    expect(tessVoiceBarMode(state.phase, false)).toBe("hidden");
    expect(tessVoiceBarMode(state.phase, true)).toBe("active");

    state = transitionTessHudState(state, {
      type: "COMMAND_CAPTURED",
      command: "List active threads",
    });
    expect(state.phase).toBe("thinking");
    expect(tessVoiceBarMode(state.phase, false)).toBe("hidden");
    expect(state.lastCommand).toBe("List active threads");

    state = transitionTessHudState(state, {
      type: "RESPONSE_SPEAKING",
      snippet: "You have two active threads.",
    });
    expect(state.phase).toBe("speaking");
    expect(tessVoiceBarMode(state.phase, false)).toBe("hidden");
    expect(tessVoiceBarMode(state.phase, true)).toBe("active");
    expect(state.lastSpokenSnippet).toBe("You have two active threads.");

    state = transitionTessHudState(state, { type: "SPEAKING_FINISHED" });
    expect(state.phase).toBe("standby");
    expect(tessVoiceBarMode(state.phase, false)).toBe("hidden");
  });

  it("dispatches inline wake commands straight to thinking and supports instant barge-in", () => {
    let state = transitionTessHudState(INITIAL_TESS_HUD_STATE, { type: "ARM_WAKE_WORD" });
    state = transitionTessHudState(state, {
      type: "WAKE_TRIGGERED",
      command: "check the build",
    });
    expect(state.phase).toBe("thinking");
    expect(state.lastCommand).toBe("check the build");

    state = transitionTessHudState(state, {
      type: "RESPONSE_SPEAKING",
      snippet: "The build passed with zero warnings.",
    });
    expect(state.phase).toBe("speaking");

    // Barge-in cuts straight from speaking back to listening.
    state = transitionTessHudState(state, { type: "BARGE_IN" });
    expect(state.phase).toBe("listening");
  });

  it("enforces privacy mute and restores standby on unmute", () => {
    let state = transitionTessHudState(INITIAL_TESS_HUD_STATE, { type: "ARM_WAKE_WORD" });
    state = transitionTessHudState(state, { type: "MUTE" });
    expect(state.phase).toBe("muted");
    expect(state.muted).toBe(true);

    // Wake triggers are ignored while muted.
    state = transitionTessHudState(state, { type: "WAKE_TRIGGERED", command: "hello" });
    expect(state.phase).toBe("muted");

    state = transitionTessHudState(state, { type: "UNMUTE" });
    expect(state.phase).toBe("standby");
    expect(state.muted).toBe(false);
  });

  it("tracks wake-microphone failure separately and clears it only when listening restarts", () => {
    let state = transitionTessHudState(INITIAL_TESS_HUD_STATE, { type: "ARM_WAKE_WORD" });
    state = transitionTessHudState(state, {
      type: "WAKE_MIC_FAILED",
      message: "Microphone permission was denied. Allow it, then retry.",
    });
    expect(state.wakeMicBlocked).toBe(true);
    expect(state.micBlocked).toBe(false);
    expect(state.error).toContain("permission was denied");

    // Wake triggers cannot fire through a blocked wake microphone.
    const blocked = transitionTessHudState(state, { type: "WAKE_TRIGGERED", command: "hi" });
    expect(blocked.phase).toBe("standby");
    expect(blocked.wakeMicBlocked).toBe(true);

    // Retry bumps the attempt but stays blocked until the listener actually starts;
    // dismissing the error text alone never pretends the microphone recovered.
    state = transitionTessHudState(state, { type: "CLEAR_ERROR" });
    expect(state.wakeMicBlocked).toBe(true);
    state = transitionTessHudState(state, { type: "RETRY_WAKE_WORD" });
    expect(state.wakeAttempt).toBe(1);
    expect(state.wakeMicBlocked).toBe(true);

    state = transitionTessHudState(state, { type: "WAKE_LISTENER_STARTED" });
    expect(state.wakeMicBlocked).toBe(false);
    expect(state.phase).toBe("standby");
  });

  it("exits listening and clears the partial when the command microphone is lost", () => {
    let state = transitionTessHudState(INITIAL_TESS_HUD_STATE, { type: "ARM_WAKE_WORD" });
    state = transitionTessHudState(state, { type: "START_LISTENING" });
    state = transitionTessHudState(state, { type: "PARTIAL_COMMAND", text: "half heard" });

    // A wake-stream failure during manual capture does not kill the live capture.
    const wakeFailed = transitionTessHudState(state, {
      type: "WAKE_MIC_FAILED",
      message: "wake mic lost",
    });
    expect(wakeFailed.phase).toBe("listening");
    expect(wakeFailed.partialCommand).toBe("half heard");
    expect(wakeFailed.wakeMicBlocked).toBe(true);

    // Losing the command microphone itself ends listening immediately.
    state = transitionTessHudState(state, {
      type: "COMMAND_MIC_LOST",
      message: "Microphone permission was revoked or the device disconnected.",
    });
    expect(state.micBlocked).toBe(true);
    expect(state.phase).toBe("standby");
    expect(state.partialCommand).toBe("");

    // A fresh manual capture attempt clears the blocked state.
    state = transitionTessHudState(state, { type: "START_LISTENING" });
    expect(state.micBlocked).toBe(false);
    expect(state.wakeMicBlocked).toBe(false);
    expect(state.phase).toBe("listening");
  });

  it("carries partial transcripts only while listening and clears them when capture ends", () => {
    let state = transitionTessHudState(INITIAL_TESS_HUD_STATE, { type: "START_LISTENING" });
    state = transitionTessHudState(state, { type: "PARTIAL_COMMAND", text: "list my thr" });
    expect(state.partialCommand).toBe("list my thr");

    state = transitionTessHudState(state, { type: "COMMAND_CAPTURED", command: "list my threads" });
    expect(state.partialCommand).toBe("");
    expect(state.lastCommand).toBe("list my threads");

    // Late partials after capture ends are dropped.
    state = transitionTessHudState(state, { type: "PARTIAL_COMMAND", text: "stale" });
    expect(state.partialCommand).toBe("");

    // An error mid-capture never leaves the interim text behind to resurface later.
    state = transitionTessHudState(state, { type: "START_LISTENING" });
    state = transitionTessHudState(state, { type: "PARTIAL_COMMAND", text: "half heard" });
    state = transitionTessHudState(state, { type: "ERROR", message: "capture failed" });
    expect(state.partialCommand).toBe("");
  });

  it("surfaces a pending confirmation as visible state until it is resolved", () => {
    let state = transitionTessHudState(INITIAL_TESS_HUD_STATE, {
      type: "CONFIRMATION_REQUIRED",
      summary: "Delete the file?",
    });
    expect(state.pendingConfirmation).toBe("Delete the file?");

    state = transitionTessHudState(state, { type: "CONFIRMATION_RESOLVED" });
    expect(state.pendingConfirmation).toBeNull();

    // Resolving with nothing pending is a no-op.
    state = transitionTessHudState(state, { type: "CONFIRMATION_RESOLVED" });
    expect(state.pendingConfirmation).toBeNull();
  });

  it("keeps voice-bar dismissal distinct from wake detection and supports machine overrides + reverse toggle", () => {
    // Closing the voice bar writes only tessVoiceHudEnabled, never tessWakeWordEnabled.
    expect(tessVoiceTogglePatch({}, "tessVoiceHudEnabled", false)).toEqual({
      tessVoiceHudEnabled: false,
    });
    // Reverse action re-enables only tessVoiceHudEnabled.
    expect(tessVoiceTogglePatch({}, "tessVoiceHudEnabled", true)).toEqual({
      tessVoiceHudEnabled: true,
    });
    // Pausing wake detection writes only tessWakeWordEnabled.
    expect(tessVoiceTogglePatch({}, "tessWakeWordEnabled", false)).toEqual({
      tessWakeWordEnabled: false,
    });
    // Existing machine override stays scoped to that machine rather than clobbering shared settings.
    expect(
      tessVoiceTogglePatch({ tessVoiceHudEnabled: true }, "tessVoiceHudEnabled", false),
    ).toEqual({
      tessEnvironmentOverride: {
        operation: "set",
        key: "tessVoiceHudEnabled",
        value: false,
      },
    });
    // Machine-selected Settings toggle writes a machine override without affecting the other key.
    expect(tessVoiceTogglePatch({}, "tessVoiceHudEnabled", false, true)).toEqual({
      tessEnvironmentOverride: {
        operation: "set",
        key: "tessVoiceHudEnabled",
        value: false,
      },
    });
  });
});
