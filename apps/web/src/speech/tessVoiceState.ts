import type { ServerSettingsPatch, TessEnvironmentOverrides } from "@t3tools/contracts";

export type TessHudPhase = "idle" | "standby" | "listening" | "thinking" | "speaking" | "muted";

export type TessHudState = {
  readonly phase: TessHudPhase;
  readonly wakeWordArmed: boolean;
  readonly muted: boolean;
  readonly lastCommand: string;
  readonly lastSpokenSnippet: string;
  readonly error: string | null;
};

export type TessHudEvent =
  | { readonly type: "ARM_WAKE_WORD" }
  | { readonly type: "DISARM_WAKE_WORD" }
  | { readonly type: "MUTE" }
  | { readonly type: "UNMUTE" }
  | { readonly type: "WAKE_TRIGGERED"; readonly command: string }
  | { readonly type: "START_LISTENING" }
  | { readonly type: "COMMAND_CAPTURED"; readonly command: string }
  | { readonly type: "CANCEL_LISTENING" }
  | { readonly type: "RESPONSE_SPEAKING"; readonly snippet: string }
  | { readonly type: "SPEAKING_FINISHED" }
  | { readonly type: "BARGE_IN" }
  | { readonly type: "ERROR"; readonly message: string }
  | { readonly type: "CLEAR_ERROR" };

export const INITIAL_TESS_HUD_STATE: TessHudState = {
  phase: "idle",
  wakeWordArmed: false,
  muted: false,
  lastCommand: "",
  lastSpokenSnippet: "",
  error: null,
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

export function tessVoiceBarMode(phase: TessHudPhase, enabled: boolean) {
  if (phase === "listening" || phase === "speaking") return "active";
  return enabled ? "dismissible" : "hidden";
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
        error: null,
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
        phase: "muted",
      };
    case "UNMUTE":
      return {
        ...state,
        muted: false,
        phase: state.wakeWordArmed ? "standby" : "idle",
      };
    case "WAKE_TRIGGERED":
      if (state.muted) return state;
      return {
        ...state,
        error: null,
        lastCommand: event.command || state.lastCommand,
        phase: event.command.trim().length > 0 ? "thinking" : "listening",
      };
    case "START_LISTENING":
      return {
        ...state,
        muted: false,
        error: null,
        phase: "listening",
      };
    case "COMMAND_CAPTURED":
      return {
        ...state,
        error: null,
        lastCommand: event.command,
        phase: event.command.trim().length > 0 ? "thinking" : restingPhase(state),
      };
    case "CANCEL_LISTENING":
      return {
        ...state,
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
        error: null,
        phase: "listening",
      };
    case "ERROR":
      return {
        ...state,
        error: event.message,
        phase: restingPhase(state),
      };
    case "CLEAR_ERROR":
      return {
        ...state,
        error: null,
      };
  }
}
