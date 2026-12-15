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

    // Standalone "Tess" transitions to active listening.
    state = transitionTessHudState(state, { type: "WAKE_TRIGGERED", command: "" });
    expect(state.phase).toBe("listening");
    expect(tessVoiceBarMode(state.phase, false)).toBe("active");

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
    expect(tessVoiceBarMode(state.phase, false)).toBe("active");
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
