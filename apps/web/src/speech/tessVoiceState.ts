import type { ServerSettingsPatch, TessEnvironmentOverrides } from "@t3tools/contracts";

export type TessHudPhase = "idle" | "standby" | "listening" | "thinking" | "speaking" | "muted";

export type TessHudState = {
  readonly phase: TessHudPhase;
  readonly wakeWordArmed: boolean;
  readonly muted: boolean;
  readonly lastCommand: string;
  readonly lastSpokenSnippet: string;
  readonly error: string | null;
  /** Latest interim transcript while a command is being captured; "" when none. */
  readonly partialCommand: string;
  /** Manual command capture lost its microphone; no capture is live. */
  readonly micBlocked: boolean;
  /** Wake-word listening lost its microphone; manual capture may still work. */
  readonly wakeMicBlocked: boolean;
  /** Bumped to restart wake-word listening after the user asks to retry the microphone. */
  readonly wakeAttempt: number;
  /** Summary of a destructive/screen action waiting for approval; null when none is pending. */
  readonly pendingConfirmation: string | null;
};

export type TessHudEvent =
  | { readonly type: "ARM_WAKE_WORD" }
  | { readonly type: "DISARM_WAKE_WORD" }
  | { readonly type: "MUTE" }
  | { readonly type: "UNMUTE" }
  | { readonly type: "WAKE_TRIGGERED"; readonly command: string }
  | { readonly type: "START_LISTENING" }
  | { readonly type: "PARTIAL_COMMAND"; readonly text: string }
  | { readonly type: "COMMAND_CAPTURED"; readonly command: string }
  | { readonly type: "CANCEL_LISTENING" }
  | { readonly type: "RESPONSE_SPEAKING"; readonly snippet: string }
  | { readonly type: "SPEAKING_FINISHED" }
  | { readonly type: "BARGE_IN" }
  | { readonly type: "CONFIRMATION_REQUIRED"; readonly summary: string }
  | { readonly type: "CONFIRMATION_RESOLVED" }
  | { readonly type: "WAKE_MIC_FAILED"; readonly message: string }
  | { readonly type: "COMMAND_MIC_LOST"; readonly message: string }
  | { readonly type: "WAKE_LISTENER_STARTED" }
  | { readonly type: "RETRY_WAKE_WORD" }
  | { readonly type: "ERROR"; readonly message: string }
  | { readonly type: "CLEAR_ERROR" };

export const INITIAL_TESS_HUD_STATE: TessHudState = {
  phase: "idle",
  wakeWordArmed: false,
  muted: false,
  lastCommand: "",
  lastSpokenSnippet: "",
  error: null,
  partialCommand: "",
  micBlocked: false,
  wakeMicBlocked: false,
  wakeAttempt: 0,
  pendingConfirmation: null,
};

export function tessVoiceTogglePatch(
  overrides: TessEnvironmentOverrides,
  key: "tessVoiceHudEnabled" | "tessWakeWordEnabled",
  value: boolean,
  machineSelected = false,
): ServerSettingsPatch {
  if (machineSelected || overrides[key] !== undefined) {
    return { tessEnvironmentOverride: { operation: "set", key, value } };
  }
  return { [key]: value };
}

/**
 * Dismissal wins over activity: a hidden bar stays hidden across wake, listening, and
 * speaking. Hiding is not muting — wake capture can still run invisibly — so nothing
 * may resurrect the bar except the user re-enabling it (shortcut or Settings).
 */
export function tessVoiceBarMode(phase: TessHudPhase, enabled: boolean) {
  if (!enabled) return "hidden";
  if (phase === "listening" || phase === "speaking") return "active";
  return "dismissible";
}

function restingPhase(state: Pick<TessHudState, "wakeWordArmed" | "muted">): TessHudPhase {
  if (state.muted) return "muted";
  return state.wakeWordArmed ? "standby" : "idle";
}

export function transitionTessHudState(state: TessHudState, event: TessHudEvent): TessHudState {
  switch (event.type) {
    case "ARM_WAKE_WORD":
      return {
        ...state,
        wakeWordArmed: true,
        muted: false,
        phase: state.phase === "idle" || state.phase === "muted" ? "standby" : state.phase,
      };
    case "DISARM_WAKE_WORD":
      return {
        ...state,
        wakeWordArmed: false,
        phase: state.phase === "standby" ? "idle" : state.phase,
      };
    case "MUTE":
      return {
        ...state,
        muted: true,
        partialCommand: "",
        phase: "muted",
      };
    case "UNMUTE":
      return {
        ...state,
        muted: false,
        phase: state.wakeWordArmed ? "standby" : "idle",
      };
    case "WAKE_TRIGGERED":
      if (state.muted || state.micBlocked || state.wakeMicBlocked) return state;
      return {
        ...state,
        error: null,
        partialCommand: "",
        lastCommand: event.command || state.lastCommand,
        phase: event.command.trim().length > 0 ? "thinking" : "listening",
      };
    case "START_LISTENING":
      return {
        ...state,
        muted: false,
        micBlocked: false,
        wakeMicBlocked: false,
        error: null,
        partialCommand: "",
        phase: "listening",
      };
    case "PARTIAL_COMMAND":
      if (state.phase !== "listening") return state;
      return { ...state, partialCommand: event.text };
    case "COMMAND_CAPTURED":
      return {
        ...state,
        error: null,
        partialCommand: "",
        lastCommand: event.command,
        phase: event.command.trim().length > 0 ? "thinking" : restingPhase(state),
      };
    case "CANCEL_LISTENING":
      return {
        ...state,
        partialCommand: "",
        phase: restingPhase(state),
      };
    case "RESPONSE_SPEAKING":
      return {
        ...state,
        error: null,
        lastSpokenSnippet: event.snippet,
        phase: "speaking",
      };
    case "SPEAKING_FINISHED":
      return {
        ...state,
        phase: state.phase === "speaking" ? restingPhase(state) : state.phase,
      };
    case "BARGE_IN":
      return {
        ...state,
        muted: false,
        micBlocked: false,
        wakeMicBlocked: false,
        error: null,
        partialCommand: "",
        phase: "listening",
      };
    case "CONFIRMATION_REQUIRED":
      return { ...state, pendingConfirmation: event.summary };
    case "CONFIRMATION_RESOLVED":
      if (state.pendingConfirmation === null) return state;
      return { ...state, pendingConfirmation: null };
    case "WAKE_MIC_FAILED":
      return {
        ...state,
        wakeMicBlocked: true,
        error: event.message,
        // Wake capture is paused during manual listening/speaking on its own stream;
        // only the wake path is dead, so a live manual capture keeps its phase.
        phase:
          state.phase === "listening" || state.phase === "speaking"
            ? state.phase
            : restingPhase(state),
      };
    case "COMMAND_MIC_LOST":
      return {
        ...state,
        micBlocked: true,
        error: event.message,
        partialCommand: "",
        phase: restingPhase(state),
      };
    case "WAKE_LISTENER_STARTED":
      if (!state.wakeMicBlocked) return state;
      return {
        ...state,
        wakeMicBlocked: false,
        error: null,
        phase:
          state.phase === "listening" || state.phase === "speaking"
            ? state.phase
            : restingPhase(state),
      };
    case "RETRY_WAKE_WORD":
      return {
        ...state,
        error: null,
        wakeAttempt: state.wakeAttempt + 1,
        phase:
          state.phase === "listening" || state.phase === "speaking"
            ? state.phase
            : restingPhase(state),
      };
    case "ERROR":
      return {
        ...state,
        error: event.message,
        partialCommand: "",
        phase: restingPhase(state),
      };
    case "CLEAR_ERROR":
      return {
        ...state,
        error: null,
      };
  }
}
