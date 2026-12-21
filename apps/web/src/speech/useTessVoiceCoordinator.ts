import {
  analyzeEnvironmentProsody,
  getEnvironmentSpeechStatus,
  getEnvironmentTtsStatus,
  observeEnvironmentVoiceProfile,
  transcribeEnvironmentPcm,
} from "@t3tools/client-runtime/voice-input";
import {
  abortTessRuntimeTurn,
  confirmTessRuntimeAction,
  decideTessRuntimeIntent,
  quarantineTessRuntimeOverheard,
  getTessCallerDevices,
  getTessRuntimeStatus,
  maintainTessRuntimeSession,
  respondToTessRuntimeSession,
  streamTessRuntimeNotificationEvents,
  streamTessRuntimeSessionEvents,
  streamTessRuntimeTurn,
} from "@t3tools/client-runtime/tess-runtime";
import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  AuthOrchestrationOperateScope,
  DEFAULT_SERVER_SETTINGS,
  DEFAULT_TESS_SESSION_ID,
  EnvironmentId,
  type EnvironmentTtsStatus,
  type ModelSelection,
  type ScopedThreadRef,
  type ServerProvider,
  type SpeechTranscriptionOptions,
  type TessCallingDeviceCapabilities,
  type TessRuntimeStatus,
  type TessRuntimeStreamEvent,
  ThreadId,
  type WakeWordSensitivity,
} from "@t3tools/contracts";
import {
  formatTessVoicePrompt,
  matchWakeWord,
  TESS_COORDINATOR_THREAD_TITLE,
} from "@t3tools/shared/wakeWord";
import { withCallingMachine } from "@t3tools/shared/tessCallerDevice";
import { confirmTessActionWithPasskey } from "./tessPasskeyFallback";
import { useNavigate } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { msg } from "gt-react";
import { useEffect, useLayoutEffect, useReducer, useRef, useState } from "react";

import { useLocalStorage } from "../hooks/useLocalStorage";
import { useMergedSettings, useUpdateEnvironmentSettings } from "../hooks/useSettings";
import { useStableCallback } from "../hooks/useStableCallback";
import { m } from "../i18n/messages";
import { newMessageId, newThreadId } from "../lib/utils";
import {
  useProjects,
  useQuietThreadShells,
  useThreadShell,
  useThreadVisibleTurnItems,
} from "../state/entities";
import { readEnvironmentProviders, useEnvironment } from "../state/environments";
import { serverEnvironment } from "../state/server";
import { useTessEntityHost } from "../state/tessEntity";
import { useEnvironmentScope } from "../state/session";
import { threadEnvironment } from "../state/threads";
import { useAtomCommand } from "../state/use-atom-command";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { buildThreadRouteParams } from "../threadRoutes";
import { chooseRecordingMicrophone } from "./browserMicrophones";
import workletUrl from "./pcmWorklet.ts?worker&url";
import { requestMicrophone } from "./requestMicrophone";
import { runEnvironmentSpeech } from "./runEnvironmentSpeech";
import {
  isTessCalibrating,
  tessSpeechGate,
  tessTranscriptionOptions,
  tessWakeAliases,
} from "./tessVoiceProfile";
import { matchTessConfirmation } from "./tessConfirmation";
import {
  INITIAL_TESS_HUD_STATE,
  tessVoiceTogglePatch,
  transitionTessHudState,
} from "./tessVoiceState";
import {
  interpretTessSessionReply,
  requestPinsSessionOpen,
} from "@t3tools/shared/tessSessionReply";
import { createPartialTranscriptionScheduler } from "./partialTranscription";
import { createPendingConfirmationOwnership } from "./pendingConfirmation";
import { playWakeChime, TtsPlaybackController, type TtsSentenceStream } from "./ttsPlayback";
import { useVoiceTranscriptionDestination } from "./useEnvironmentSpeechInput";
import { chooseAudioDestination, useAudioChoice } from "./voiceConsent";
import {
  startWakeWordListener,
  watchMicrophoneTracks,
  type WakeWordListenerHandle,
} from "./wakeWordListener";

const TESS_THREAD_STORAGE_KEY = "t3code:tess-coordinator-thread:v1";

const StoredTessThreadRef = Schema.NullOr(
  Schema.Struct({
    environmentId: EnvironmentId,
    threadId: ThreadId,
  }),
);

const COMMAND_SILENCE_STOP_MS = 1_300;
const COMMAND_MAX_MS = 20_000;
// Command speech may trail off quieter than the wake word that opened it.
const COMMAND_GATE_RATIO = 0.85;

type CommandCaptureHandle = {
  readonly stop: () => void;
  readonly cancel: () => void;
};

async function captureSpokenCommand(input: {
  readonly prepared: PreparedConnection;
  readonly options: SpeechTranscriptionOptions;
  readonly gate: number;
  readonly sensitivity: WakeWordSensitivity;
  readonly aliases: readonly string[];
  readonly onLevel: (level: number) => void;
  readonly onPartial?: (text: string) => void;
  readonly onResult: (text: string, emotionCue?: string, speakerSubject?: string) => void;
  readonly onMicLost?: (message: string) => void;
  readonly onError: (message: string) => void;
}): Promise<CommandCaptureHandle> {
  const controller = new AbortController();
  const signal = controller.signal;
  const microphoneId = await chooseRecordingMicrophone();
  const stream = await requestMicrophone(microphoneId, signal);
  const context = new AudioContext();
  await context.audioWorklet.addModule(workletUrl);
  if (signal.aborted) {
    stream.getTracks().forEach((track) => track.stop());
    void context.close();
    return { stop: () => {}, cancel: () => {} };
  }

  const node = new AudioWorkletNode(context, "t3-pcm-capture", { channelCount: 1 });
  const chunks: Float32Array[] = [];
  let totalSamples = 0;
  let heardSpeech = false;
  let silenceSince = 0;
  let finished = false;
  let cancelled = false;

  const partialScheduler = createPartialTranscriptionScheduler({
    snapshot: () => {
      const merged = new Float32Array(totalSamples);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.length;
      }
      return new Uint8Array(merged.buffer, merged.byteOffset, merged.byteLength);
    },
    transcribe: (pcm) =>
      runEnvironmentSpeech(
        transcribeEnvironmentPcm(input.prepared, pcm, input.options, () => !signal.aborted),
        { signal },
      ).then((result) => result.text),
    onPartial: (text) => {
      if (!cancelled && !finished) input.onPartial?.(text);
    },
  });

  const stopWatchingTracks = watchMicrophoneTracks(stream, () => {
    if (finished || cancelled) return;
    cancelled = true;
    controller.abort();
    void finalize();
    input.onMicLost?.(m(msg("Microphone permission was revoked or the device disconnected.")));
  });

  const cleanup = () => {
    stopWatchingTracks();
    partialScheduler.reset();
    node.disconnect();
    node.port.close();
    stream.getTracks().forEach((track) => track.stop());
    void context.close().catch(() => undefined);
    input.onLevel(0);
  };

  const finalize = async () => {
    if (finished) return;
    finished = true;
    window.clearTimeout(maxTimer);
    cleanup();
    if (cancelled || totalSamples === 0) {
      if (!cancelled) input.onResult("");
      return;
    }
    const merged = new Float32Array(totalSamples);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.length;
    }
    const bytes = new Uint8Array(merged.buffer, merged.byteOffset, merged.byteLength);
    const transcription = runEnvironmentSpeech(
      transcribeEnvironmentPcm(input.prepared, bytes, input.options, () => !signal.aborted),
      { signal },
    ).catch((error: unknown) => {
      if (!cancelled) {
        input.onError(error instanceof Error ? error.message : String(error));
      }
      return null;
    });
    const prosody = runEnvironmentSpeech(analyzeEnvironmentProsody(input.prepared, bytes), {
      signal,
    }).catch(() => null);
    const speaker = runEnvironmentSpeech(
      observeEnvironmentVoiceProfile(input.prepared, bytes, { source: "host_mic" }),
      { signal },
    ).catch(() => null);
    const [result, affect, identity] = await Promise.all([transcription, prosody, speaker]);
    if (result && !cancelled) {
      const stripped = matchWakeWord(result.text, {
        sensitivity: input.sensitivity,
        aliases: input.aliases,
      });
      input.onResult(
        stripped.matched ? stripped.command : result.text.trim(),
        affect?.emotionCue,
        identity?.memorySubject,
      );
    }
  };

  const maxTimer = window.setTimeout(() => {
    void finalize();
  }, COMMAND_MAX_MS);

  node.port.onmessage = ({
    data,
  }: MessageEvent<Float32Array<ArrayBuffer> | number | "stopped" | "limit">) => {
    if (finished) return;
    if (typeof data === "number") {
      input.onLevel(data);
      const now = Date.now();
      if (data >= input.gate * COMMAND_GATE_RATIO) {
        heardSpeech = true;
        silenceSince = 0;
      } else if (heardSpeech) {
        if (silenceSince === 0) silenceSince = now;
        else if (now - silenceSince >= COMMAND_SILENCE_STOP_MS) {
          void finalize();
        }
      }
      return;
    }
    if (data instanceof Float32Array) {
      chunks.push(data);
      totalSamples += data.length;
      // Interim transcript so the user can see what was heard before sending.
      if (input.onPartial) partialScheduler.maybeRun();
    }
  };

  context.createMediaStreamSource(stream).connect(node);
  node.connect(context.destination);
  await context.resume();
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
  node.port.postMessage("start");

  return {
    stop: () => {
      void finalize();
    },
    cancel: () => {
      cancelled = true;
      controller.abort();
      void finalize();
    },
  };
}

export function resolveTessCoordinatorModelSelection(
  providers: readonly ServerProvider[],
  projectDefault: ModelSelection | null | undefined,
): ModelSelection | null {
  const readyProviders = providers.filter(
    (provider) => provider.enabled && provider.status === "ready" && provider.models.length > 0,
  );
  const candidates =
    readyProviders.length > 0
      ? readyProviders
      : providers.filter((provider) => provider.enabled && provider.models.length > 0);

  // Prefer fast, low-latency Claude Haiku 5.5 (medium effort) for voice turns when available.
  const haikuPreferences: readonly {
    readonly matchProvider: (provider: ServerProvider) => boolean;
    readonly matchModel: (slug: string) => boolean;
    readonly effortOptionId: string;
  }[] = [
    {
      matchProvider: (provider) => provider.driver === "claudeAgent",
      matchModel: (slug) => slug === "claude-haiku-5-5",
      effortOptionId: "effort",
    },
    {
      matchProvider: (provider) => provider.driver === "cursor",
      matchModel: (slug) => slug === "claude-haiku-5-5",
      effortOptionId: "reasoning_effort",
    },
    {
      matchProvider: (provider) => provider.driver === "opencode",
      matchModel: (slug) => slug.endsWith("/claude-haiku-5-5") || slug === "claude-haiku-5-5",
      effortOptionId: "variant",
    },
    {
      matchProvider: () => true,
      matchModel: (slug) => slug === "claude-haiku-5-5" || slug === "claude-haiku-5-5-medium",
      effortOptionId: "thought_level",
    },
  ];

  for (const preference of haikuPreferences) {
    for (const provider of candidates) {
      if (!preference.matchProvider(provider)) continue;
      const matched = provider.models.find((model) => preference.matchModel(model.slug));
      if (!matched) continue;
      return {
        instanceId: provider.instanceId,
        model: matched.slug,
        options: [{ id: preference.effortOptionId, value: "medium" }],
      };
    }
  }

  if (projectDefault) return projectDefault;
  const fallbackProvider = candidates[0] ?? providers[0];
  const fallbackModelSlug =
    fallbackProvider?.models.find((model) => model.isDefault)?.slug ??
    fallbackProvider?.models[0]?.slug;
  return fallbackProvider && fallbackModelSlug
    ? { instanceId: fallbackProvider.instanceId, model: fallbackModelSlug }
    : null;
}

interface TessTurnSpeech {
  /** The runtime answered, so the thread below has nothing left to say. */
  readonly handled: boolean;
  /** At least one sentence reached the speaker. */
  readonly spoke: boolean;
  /** The stream broke before it finished. */
  readonly failed: boolean;
}

/** Speaks a fast turn's sentences as they arrive and notes the action it pauses on. */
async function speakTessTurn(
  events: AsyncIterable<TessRuntimeStreamEvent>,
  handlers: {
    readonly push: (sentence: string) => void;
    readonly direction: (direction: string) => void;
    readonly confirmation: (
      event: Extract<TessRuntimeStreamEvent, { readonly type: "confirmation_required" }>,
    ) => void;
    readonly callerVerification?: (
      event: Extract<TessRuntimeStreamEvent, { readonly type: "confirmation_layer_started" }>,
    ) => void;
  },
): Promise<TessTurnSpeech> {
  let handled = false;
  let spoke = false;
  try {
    for await (const event of events) {
      if (event.type === "sentence") {
        handled = true;
        spoke = true;
        handlers.push(event.text);
      } else if (event.type === "speech_direction") {
        handlers.direction(event.direction);
      } else if (event.type === "confirmation_required") {
        handled = true;
        spoke = true;
        handlers.confirmation(event);
        handlers.push(event.summary);
      } else if (event.type === "confirmation_layer_started") {
        handlers.callerVerification?.(event);
      } else if (event.type === "done" || event.type === "error") {
        handled = true;
      }
    }
  } catch {
    return { handled, spoke, failed: true };
  }
  return { handled, spoke, failed: false };
}

/** Coordinates Tess's voice loop: local Parakeet STT, Silero wake word, pinned thread, and local TTS. */

const detectCallingDeviceCapabilities = async () => {
  if (typeof navigator === "undefined") {
    return {
      microphone: false,
      camera: false,
      touchId: false as boolean,
      platformPasskey: false,
      hardwarePasskey: false,
      speakers: false,
      face: false,
      platformBiometric: false,
      screen: false,
      computerUse: false,
      pairedBrowser: false,
      ownerAuthenticationMethods: [],
      updatedAt: new Date().toISOString(),
    } as const;
  }
  const devices = await navigator.mediaDevices?.enumerateDevices().catch(() => []);
  const publicKeyCredentialAvailable =
    typeof PublicKeyCredential !== "undefined" &&
    (await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable?.().catch(
      () => false,
    ));
  const microphone = devices?.some((device) => device.kind === "audioinput") ?? false;
  const hardwareCamera = devices?.some((device) => device.kind === "videoinput") ?? false;
  const speakers = devices?.some((device) => device.kind === "audiooutput") ?? true;
  // Caller-verify attestations are only minted by an environment's local identity helper. In the
  // desktop shell that helper is this machine's; a plain browser's verify RPC would land on the
  // session server and scan the wrong machine's camera. Browsers therefore advertise no
  // attestation capability — their owner proof is the WebAuthn fallback passkey.
  const hostedLocally = window.desktopBridge !== undefined;
  const camera = hostedLocally && hardwareCamera;
  const platformBiometric = hostedLocally && publicKeyCredentialAvailable === true;
  return {
    microphone,
    camera,
    touchId: false as boolean,
    platformPasskey: publicKeyCredentialAvailable === true,
    hardwarePasskey: typeof PublicKeyCredential !== "undefined",
    speakers,
    face: camera,
    platformBiometric,
    screen: false,
    computerUse: false,
    pairedBrowser: false,
    ownerAuthenticationMethods: [
      ...(camera ? (["face"] as const) : []),
      ...(publicKeyCredentialAvailable === true ? (["platform_biometric"] as const) : []),
    ],
    sessionId: DEFAULT_TESS_SESSION_ID,
    updatedAt: new Date().toISOString(),
    ...(navigator.platform ? { label: navigator.platform, platform: navigator.platform } : {}),
  } as const;
};

/**
 * Only the desktop shell runs beside its own machine's server; a browser tab may be on any
 * computer, so naming the server's machine there could lend the wrong screen.
 */
const detectCallingDevice = async (
  localMachine: PreparedConnection | null,
): Promise<TessCallingDeviceCapabilities> => {
  const client = await detectCallingDeviceCapabilities();
  if (localMachine === null || typeof window === "undefined" || !window.desktopBridge) {
    return client;
  }
  const machine = await getTessCallerDevices(localMachine).catch(() => null);
  return machine === null ? client : withCallingMachine(client, machine.localDevice);
};

export function useTessVoiceCoordinator() {
  const navigate = useNavigate();
  const tessHost = useTessEntityHost();
  const settings = useMergedSettings(
    tessHost.environment?.serverConfig?.settings ?? DEFAULT_SERVER_SETTINGS,
  );
  const updateTessSettings = useUpdateEnvironmentSettings(tessHost.environmentId);
  const audioChoice = useAudioChoice();
  const voiceDestination = useVoiceTranscriptionDestination();
  const primaryEnvironmentId = tessHost.environmentId;
  const primaryEnvironment = useEnvironment(primaryEnvironmentId);
  const primaryConnection = tessHost.prepared;
  const canOperatePrimary = useEnvironmentScope(
    primaryEnvironmentId,
    AuthOrchestrationOperateScope,
  );
  const projects = useProjects();
  const threadShells = useQuietThreadShells();
  const verifyCallerIdentity = useAtomCommand(
    serverEnvironment.identityVerify,
    "caller identity verification",
  );

  const primaryVoiceCapable =
    primaryEnvironment?.serverConfig?.environment.capabilities.voiceTranscription === true &&
    canOperatePrimary &&
    primaryConnection !== null;

  // Prefer the local environment speech connection for Parakeet Unified 0.6B when available.
  const prepared: PreparedConnection | null =
    (!voiceDestination.cloudProvider && voiceDestination.prepared) ||
    (primaryVoiceCapable ? primaryConnection : null);
  const targetEnvironmentId = prepared?.environmentId ?? primaryEnvironmentId;

  // The fast runtime answers for the environment that owns the coordinator thread, and only when
  // this client already holds that environment's session.
  const runtimeConnection =
    primaryConnection !== null &&
    (targetEnvironmentId === null || primaryConnection.environmentId === targetEnvironmentId)
      ? primaryConnection
      : null;

  const [storedThreadRef, setStoredThreadRef] = useLocalStorage(
    TESS_THREAD_STORAGE_KEY,
    null,
    StoredTessThreadRef,
  );

  // Auto-bind to an existing pinned "Tess" thread if one already exists and none is stored.
  const existingTessShell = threadShells.find(
    (shell) =>
      shell.archivedAt == null &&
      shell.title.trim().toLocaleLowerCase() === TESS_COORDINATOR_THREAD_TITLE.toLocaleLowerCase(),
  );
  const coordinatorThreadRef: ScopedThreadRef | null =
    storedThreadRef ??
    (existingTessShell
      ? scopeThreadRef(existingTessShell.environmentId, existingTessShell.id)
      : null);

  const coordinatorShell = useThreadShell(coordinatorThreadRef);
  const visibleItems = useThreadVisibleTurnItems(
    settings.tessAutoSpeakResponses ? coordinatorThreadRef : null,
  );

  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });
  const pinThread = useOrchestrationCommand(threadEnvironment.pin, { reportFailure: false });

  const [hudState, dispatch] = useReducer(transitionTessHudState, INITIAL_TESS_HUD_STATE);
  const [level, setLevel] = useState(0);
  const [ttsStatus, setTtsStatus] = useState<EnvironmentTtsStatus | null>(null);
  // Narrowed once for the effect dependency lists, which key on the voice id itself.
  const ttsVoiceId = ttsStatus?.supported ? ttsStatus.voiceId : undefined;

  const ttsRef = useRef<TtsPlaybackController | null>(null);
  const wakeListenerRef = useRef<WakeWordListenerHandle | null>(null);
  const commandCaptureRef = useRef<CommandCaptureHandle | null>(null);
  const spokenItemIdsRef = useRef<Set<string>>(new Set());
  const seededHistoryRef = useRef<string | null>(null);
  const stateRef = useRef(hudState);
  const settingsRef = useRef(settings);
  // The fast runtime's reply while it streams, so the next command can barge in on it.
  const fastTurnRef = useRef<{ readonly abort: () => void } | null>(null);
  const pendingSessionEndRef = useRef<string | null>(null);
  const fastSpeechRef = useRef<TtsSentenceStream | null>(null);
  const fastStatusRef = useRef<TessRuntimeStatus | null>(null);
  // A destructive action Tess asked about; the next yes or no answers it. Ownership
  // is claimed on arrival and must be consumed atomically before any approval POST,
  // so delayed passkey/biometric completions cannot approve after a cancel.
  const pendingConfirmationRef = useRef(createPendingConfirmationOwnership());
  const consumePendingConfirmation = useStableCallback((confirmationId: string) => {
    if (!pendingConfirmationRef.current.consume(confirmationId)) return false;
    dispatch({ type: "CONFIRMATION_RESOLVED" });
    return true;
  });
  // One passkey prompt per pending confirmation — a cancelled ceremony must not re-pop on retry.
  const passkeyAttemptsRef = useRef<Set<string>>(new Set());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes latest HUD state and settings to async voice callbacks
  useLayoutEffect(() => {
    stateRef.current = hudState;
    settingsRef.current = settings;
  });

  const getTtsController = useStableCallback(() => {
    if (!ttsRef.current) {
      ttsRef.current = new TtsPlaybackController();
    }
    return ttsRef.current;
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- auto-grants local Parakeet STT on first use when the local model is ready and user hasn't turned voice off
  useEffect(() => {
    if (audioChoice !== null || !primaryVoiceCapable || !primaryConnection) return;
    let cancelled = false;
    void runEnvironmentSpeech(getEnvironmentSpeechStatus(primaryConnection))
      .then((status) => {
        if (!cancelled && status.supported && status.state === "ready") {
          chooseAudioDestination({
            kind: "environment",
            environmentId: primaryConnection.environmentId,
          });
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [audioChoice, primaryConnection, primaryVoiceCapable]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches TTS engine and memory telemetry for the HUD when connected
  useEffect(() => {
    if (!prepared) return;
    let cancelled = false;
    void runEnvironmentSpeech(getEnvironmentTtsStatus(prepared))
      .then((status) => {
        if (!cancelled) setTtsStatus(status);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [prepared]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- disposes Web Audio TTS playback controller on unmount
  useEffect(() => {
    const controller = getTtsController();
    const unsub = controller.subscribe((playback) => {
      if (playback.speaking) {
        dispatch({ type: "RESPONSE_SPEAKING", snippet: playback.currentSentence });
      } else {
        dispatch({ type: "SPEAKING_FINISHED" });
      }
    });
    return () => {
      unsub();
      controller.dispose();
      ttsRef.current = null;
    };
  }, [getTtsController]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- syncs wake-word armed state with client settings
  useEffect(() => {
    if (settings.tessWakeWordEnabled) {
      dispatch({ type: "ARM_WAKE_WORD" });
    } else {
      dispatch({ type: "DISARM_WAKE_WORD" });
    }
  }, [settings.tessWakeWordEnabled]);

  /** Ends a streaming fast turn: its speech, its events, and the server's generation behind them. */
  const abortFastTurn = useStableCallback(() => {
    fastSpeechRef.current?.cancel();
    fastSpeechRef.current = null;
    const turn = fastTurnRef.current;
    fastTurnRef.current = null;
    if (turn === null) return;
    turn.abort();
    const connection = runtimeConnection;
    if (connection !== null) {
      void abortTessRuntimeTurn(connection, DEFAULT_TESS_SESSION_ID).catch(() => undefined);
    }
  });

  /**
   * Offers the entity's registered passkey for a pending confirmation. The WebAuthn ceremony is the
   * only owner proof a caller without a local biometric helper can give, so it runs as soon as the
   * confirmation appears — the face/touch layers would otherwise fail before the prompt finishes.
   */
  const attemptPasskeyFallback = useStableCallback(
    (connection: PreparedConnection, input: { confirmationId: string; action: string }) => {
      if (typeof PublicKeyCredential === "undefined") return;
      // Never start a ceremony for a confirmation the user already resolved or cancelled.
      if (!pendingConfirmationRef.current.matches(input.confirmationId)) return;
      if (passkeyAttemptsRef.current.has(input.confirmationId)) return;
      passkeyAttemptsRef.current.add(input.confirmationId);
      void confirmTessActionWithPasskey(connection, {
        ...input,
        canApprove: () => consumePendingConfirmation(input.confirmationId),
      }).catch(() => undefined);
    },
  );

  /**
   * One turn on Tess's own agent loop: each sentence is spoken as it streams, and a destructive
   * action pauses here for the spoken answer that arrives with the next command. False means the
   * runtime could not answer, so the caller falls back to the coordinator thread.
   */
  const runFastTessTurn = useStableCallback(
    async (
      command: string,
      connection: PreparedConnection,
      emotionCue?: string,
      speakerSubject?: string,
    ): Promise<boolean> => {
      const status =
        fastStatusRef.current ?? (await getTessRuntimeStatus(connection).catch(() => null));
      fastStatusRef.current = status;
      if (status === null || !status.enabled || !status.configured) return false;

      const voiceId = ttsStatus?.supported ? ttsStatus.voiceId : undefined;
      const speech = getTtsController().openStream({
        prepared: connection,
        ...(voiceId ? { voiceId } : {}),
        rate: settingsRef.current.ttsRate,
      });
      fastSpeechRef.current = speech;

      let stream;
      let callingDevice: TessCallingDeviceCapabilities | undefined;
      try {
        callingDevice = await detectCallingDevice(primaryConnection);
        stream = await streamTessRuntimeTurn({
          prepared: connection,
          request: {
            input: command,
            sessionId: DEFAULT_TESS_SESSION_ID,
            preferFast: true,
            channel: "voice",
            callingDevice,
            ...(emotionCue ? { emotionCue } : {}),
            ...(speakerSubject ? { speakerSubject } : {}),
          },
        });
      } catch {
        // The runtime could not start, so the thread below still answers the command.
        speech.cancel();
        return false;
      }

      fastTurnRef.current = { abort: stream.abort };
      const turn = await speakTessTurn(stream.events, {
        push: (sentence) => speech.push(sentence),
        direction: (direction) => speech.setDirection(direction),
        confirmation: (event) => {
          pendingConfirmationRef.current.claim(event.confirmationId);
          dispatch({ type: "CONFIRMATION_REQUIRED", summary: event.summary });
          const callerCanAttest =
            callingDevice?.face === true ||
            callingDevice?.camera === true ||
            callingDevice?.touchId === true ||
            callingDevice?.platformBiometric === true;
          if (!callerCanAttest) attemptPasskeyFallback(connection, event);
        },
        callerVerification: (event) => {
          const callerEnvironmentId = prepared?.environmentId;
          if (callerEnvironmentId === undefined || callerEnvironmentId === null) return;
          const layerServable =
            event.layer === "face"
              ? callingDevice?.face === true || callingDevice?.camera === true
              : event.layer === "touchid"
                ? callingDevice?.touchId === true || callingDevice?.platformBiometric === true
                : true;
          if (!layerServable) {
            attemptPasskeyFallback(connection, event);
            return;
          }
          void verifyCallerIdentity({
            environmentId: callerEnvironmentId,
            input: {
              ...(event.verificationRequestId !== null
                ? { requestId: event.verificationRequestId }
                : {}),
              action: event.action,
              reason: event.summary,
              displayAction: event.summary,
              challenge: event.challenge,
              requireFreshMs: 60_000,
              preferTouchId: event.layer === "touchid",
              allowTouchIdFallback: event.layer === "touchid",
            },
          }).then((result) => {
            if (result._tag === "Success" && result.value.verified) {
              if (!consumePendingConfirmation(event.confirmationId)) return;
              void confirmTessRuntimeAction(connection, {
                confirmationId: event.confirmationId,
                approved: true,
                callerAttestation: result.value,
              }).catch(() => undefined);
              return;
            }
            const failure =
              result._tag === "Success" && !result.value.verified ? result.value : null;
            if (
              result._tag !== "Success" ||
              failure?.reason === "helper_unavailable" ||
              failure?.reason === "unsupported_platform"
            ) {
              attemptPasskeyFallback(connection, event);
            }
          });
        },
      });
      fastTurnRef.current = null;

      if (turn.failed && !turn.spoke) {
        speech.cancel();
        return false;
      }
      if (turn.spoke) await speech.finish();
      else speech.cancel();
      return turn.handled;
    },
  );

  const sendCommandToTess = useStableCallback(
    async (rawCommand: string, emotionCue?: string, speakerSubject?: string) => {
      const command = rawCommand.trim();
      if (!command) {
        dispatch({ type: "CANCEL_LISTENING" });
        return;
      }
      if (!targetEnvironmentId) {
        dispatch({
          type: "ERROR",
          message: m(msg("Connect an environment before talking to Tess.")),
        });
        return;
      }

      const pendingSessionEnd = pendingSessionEndRef.current;
      if (pendingSessionEnd !== null && runtimeConnection !== null) {
        const action = interpretTessSessionReply(command);
        if (action !== null) {
          pendingSessionEndRef.current = null;
          dispatch({ type: "COMMAND_CAPTURED", command });
          void respondToTessRuntimeSession(runtimeConnection, {
            sessionId: pendingSessionEnd,
            action,
            utterance: command,
          }).catch(() => undefined);
          if (action === "keep" && requestPinsSessionOpen(command)) {
            void maintainTessRuntimeSession(runtimeConnection, {
              sessionId: pendingSessionEnd,
              maintainSession: true,
            }).catch(() => undefined);
          }
          return;
        }
      }

      // A spoken yes or no answers the destructive action Tess paused on.
      const awaitingConfirmationId = pendingConfirmationRef.current.peek();
      if (awaitingConfirmationId !== null) {
        const decision = matchTessConfirmation(command);
        if (
          decision !== null &&
          runtimeConnection !== null &&
          consumePendingConfirmation(awaitingConfirmationId)
        ) {
          if (decision === "deny") abortFastTurn();
          dispatch({ type: "COMMAND_CAPTURED", command });
          void confirmTessRuntimeAction(runtimeConnection, {
            confirmationId: awaitingConfirmationId,
            approved: decision === "approve",
          }).catch(() => undefined);
          return;
        }
      }

      if (runtimeConnection !== null) {
        const intent = await decideTessRuntimeIntent(runtimeConnection, {
          input: command,
          transcript: [],
          wakeWordDetected: true,
        }).catch(() => null);
        if (intent?.decision === "ignore") {
          await quarantineTessRuntimeOverheard(runtimeConnection, {
            sessionId: DEFAULT_TESS_SESSION_ID,
            text: command,
            provenance: "voice",
          }).catch(() => undefined);
          dispatch({ type: "COMMAND_CAPTURED", command });
          return;
        }
      }

      // Instant barge-in: a new command ends the turn that was still speaking.
      abortFastTurn();

      dispatch({ type: "COMMAND_CAPTURED", command });

      if (
        settings.tessFastRuntimeEnabled &&
        settings.tessAutoSpeakResponses &&
        runtimeConnection !== null
      ) {
        const answered = await runFastTessTurn(
          command,
          runtimeConnection,
          emotionCue,
          speakerSubject,
        );
        if (answered) return;
      }

      const existingRef = coordinatorThreadRef;
      const hasExistingShell = existingRef !== null && coordinatorShell !== null;
      const threadId = hasExistingShell ? existingRef.threadId : newThreadId();
      const environmentId = hasExistingShell ? existingRef.environmentId : targetEnvironmentId;
      const project =
        projects.find((candidate) => candidate.environmentId === environmentId) ?? projects[0];
      if (!hasExistingShell && !project) {
        dispatch({
          type: "ERROR",
          message: m(msg("Add a project first so Tess can create a coordinator thread.")),
        });
        return;
      }

      const bootstrapModelSelection = hasExistingShell
        ? null
        : (settings.tessModelSelection ??
          resolveTessCoordinatorModelSelection(
            readEnvironmentProviders(environmentId) ?? [],
            project?.defaultModelSelection,
          ));
      // An existing thread keeps whatever model the user picked for it.
      const turnModelSelection = hasExistingShell
        ? coordinatorShell.modelSelection
        : bootstrapModelSelection;
      if (!hasExistingShell && !bootstrapModelSelection) {
        dispatch({
          type: "ERROR",
          message: m(msg("Enable at least one provider before creating the Tess thread.")),
        });
        return;
      }

      const createdAt = new Date().toISOString();
      const text = formatTessVoicePrompt(command, {
        includeSystemPreamble: !hasExistingShell,
        ...(speakerSubject ? { speakerSubject } : {}),
      });

      const result = await startTurn({
        environmentId,
        input: {
          threadId,
          message: {
            messageId: newMessageId(),
            role: "user",
            text,
            attachments: [],
          },
          ...(turnModelSelection ? { modelSelection: turnModelSelection } : {}),
          runtimeMode: "auto-accept-edits",
          interactionMode: "default",
          ...(!hasExistingShell && project && bootstrapModelSelection
            ? {
                bootstrap: {
                  createThread: {
                    projectId: project.id,
                    title: TESS_COORDINATOR_THREAD_TITLE,
                    modelSelection: bootstrapModelSelection,
                    runtimeMode: "auto-accept-edits",
                    interactionMode: "default",
                    branch: null,
                    worktreePath: null,
                    createdAt,
                  },
                },
              }
            : {}),
          createdAt,
        },
      });

      if (result._tag === "Failure") {
        dispatch({
          type: "ERROR",
          message: m(msg("Could not send your voice command to Tess.")),
        });
        return;
      }

      if (!hasExistingShell) {
        const createdRef = scopeThreadRef(environmentId, threadId);
        setStoredThreadRef(createdRef);
        void pinThread({
          environmentId,
          input: { threadId },
        });
      }
    },
  );

  const stopSpeaking = useStableCallback(() => {
    abortFastTurn();
    getTtsController().cancel();
    dispatch({ type: "SPEAKING_FINISHED" });
  });

  const startCommandCapture = useStableCallback(async () => {
    if (!prepared) {
      dispatch({
        type: "ERROR",
        message: m(msg("Connect an environment with local speech to use Tess Voice.")),
      });
      return;
    }
    // Instant barge-in: stop TTS playback and the server generation behind it.
    abortFastTurn();
    getTtsController().cancel();
    commandCaptureRef.current?.cancel();
    commandCaptureRef.current = null;
    dispatch({ type: "START_LISTENING" });

    const current = settingsRef.current;
    const handle = await captureSpokenCommand({
      prepared,
      options: tessTranscriptionOptions(current),
      gate: tessSpeechGate(current),
      sensitivity: current.tessWakeWordSensitivity,
      aliases: tessWakeAliases(current),
      onLevel: setLevel,
      onPartial: (text) => dispatch({ type: "PARTIAL_COMMAND", text }),
      onMicLost: (message) => {
        commandCaptureRef.current = null;
        dispatch({ type: "COMMAND_MIC_LOST", message });
      },
      onResult: (command, emotionCue, speakerSubject) => {
        commandCaptureRef.current = null;
        void sendCommandToTess(command, emotionCue, speakerSubject);
      },
      onError: (message) => {
        commandCaptureRef.current = null;
        dispatch({ type: "ERROR", message });
      },
    }).catch((error: unknown) => {
      const denied =
        typeof error === "object" &&
        error !== null &&
        "name" in error &&
        (error as { readonly name?: unknown }).name === "NotAllowedError";
      if (denied) {
        dispatch({
          type: "COMMAND_MIC_LOST",
          message: m(msg("Microphone permission was denied. Allow it, then retry.")),
        });
      } else {
        dispatch({
          type: "ERROR",
          message: error instanceof Error ? error.message : String(error),
        });
      }
      return null;
    });

    if (handle) {
      commandCaptureRef.current = handle;
    }
  });

  const stopCommandCapture = useStableCallback(() => {
    commandCaptureRef.current?.stop();
    commandCaptureRef.current = null;
  });

  const cancelCommandCapture = useStableCallback(() => {
    commandCaptureRef.current?.cancel();
    commandCaptureRef.current = null;
    dispatch({ type: "CANCEL_LISTENING" });
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- manages the always-listening Silero-VAD wake-word microphone stream
  useEffect(() => {
    // Retry is a restart, not just a re-render: each attempt tears the old listener
    // down (cleanup below) and starts a fresh one, recovering from a blocked mic.
    const wakeAttempt = hudState.wakeAttempt;
    const shouldListenForWake =
      settings.tessWakeWordEnabled && !hudState.muted && prepared !== null;
    if (!shouldListenForWake) {
      wakeListenerRef.current?.stop();
      wakeListenerRef.current = null;
      return;
    }
    let disposed = false;
    void startWakeWordListener({
      prepared,
      getSensitivity: () => settingsRef.current.tessWakeWordSensitivity,
      getAliases: () => tessWakeAliases(settingsRef.current),
      getGate: () => tessSpeechGate(settingsRef.current),
      getTranscriptionOptions: () => tessTranscriptionOptions(settingsRef.current),
      isPaused: () =>
        isTessCalibrating() ||
        stateRef.current.muted ||
        stateRef.current.phase === "listening" ||
        stateRef.current.phase === "thinking",
      onLevel: () => undefined,
      onWake: (match) => {
        if (
          disposed ||
          stateRef.current.muted ||
          stateRef.current.micBlocked ||
          stateRef.current.wakeMicBlocked ||
          stateRef.current.wakeAttempt !== wakeAttempt
        )
          return;
        // Instant barge-in cancellation on wake word!
        getTtsController().cancel();
        playWakeChime();
        dispatch({ type: "WAKE_TRIGGERED", command: match.command });
        if (match.command.trim().length > 0) {
          void sendCommandToTess(match.command);
        } else {
          void startCommandCapture();
        }
      },
      onError: (message) => {
        if (!disposed && stateRef.current.wakeAttempt === wakeAttempt) {
          dispatch({ type: "WAKE_MIC_FAILED", message });
        }
      },
    })
      .then((handle) => {
        if (disposed) {
          handle.stop();
          return;
        }
        wakeListenerRef.current = handle;
        dispatch({ type: "WAKE_LISTENER_STARTED" });
      })
      .catch((error: unknown) => {
        if (!disposed && stateRef.current.wakeAttempt === wakeAttempt) {
          dispatch({
            type: "WAKE_MIC_FAILED",
            message:
              typeof error === "object" &&
              error !== null &&
              "name" in error &&
              (error as { readonly name?: unknown }).name === "NotAllowedError"
                ? m(msg("Microphone permission was denied. Allow it, then retry."))
                : error instanceof Error
                  ? error.message
                  : String(error),
          });
        }
      });

    return () => {
      disposed = true;
      wakeListenerRef.current?.stop();
      wakeListenerRef.current = null;
    };
  }, [
    getTtsController,
    hudState.muted,
    hudState.wakeAttempt,
    prepared,
    sendCommandToTess,
    settings.tessWakeWordEnabled,
    startCommandCapture,
  ]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- speaks completed assistant messages from the Tess Coordinator thread aloud
  useEffect(() => {
    const threadKey = coordinatorThreadRef
      ? `${coordinatorThreadRef.environmentId}:${coordinatorThreadRef.threadId}`
      : null;
    if (!threadKey) return;

    const assistantMessages = visibleItems
      .map((entry) => entry.item)
      .filter(
        (
          item,
        ): item is Extract<
          (typeof visibleItems)[number]["item"],
          { readonly type: "assistant_message" }
        > => item.type === "assistant_message",
      );

    // Seed existing history on mount/switch so old replies aren't re-spoken.
    if (seededHistoryRef.current !== threadKey) {
      seededHistoryRef.current = threadKey;
      for (const message of assistantMessages) {
        spokenItemIdsRef.current.add(message.messageId);
      }
      return;
    }

    if (!settings.tessAutoSpeakResponses) return;
    const latest = assistantMessages[assistantMessages.length - 1];
    if (!latest || latest.streaming || spokenItemIdsRef.current.has(latest.messageId)) return;
    const replyText = latest.text.trim();
    if (!replyText) return;

    spokenItemIdsRef.current.add(latest.messageId);
    const voiceId = ttsStatus?.supported ? ttsStatus.voiceId : undefined;
    void getTtsController().speak(replyText, {
      prepared,
      ...(voiceId ? { voiceId } : {}),
      rate: settings.ttsRate,
    });
  }, [
    coordinatorThreadRef,
    getTtsController,
    prepared,
    settings.tessAutoSpeakResponses,
    settings.ttsRate,
    ttsStatus,
    visibleItems,
  ]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- owns the server-sent session lifecycle subscription
  useEffect(() => {
    if (!prepared || !settings.tessFastRuntimeEnabled) return;
    let disposed = false;
    let abortStream: (() => void) | undefined;
    void streamTessRuntimeSessionEvents({ prepared })
      .then(async (stream) => {
        if (disposed) {
          stream.abort();
          return;
        }
        abortStream = stream.abort;
        const iterator = stream.events[Symbol.asyncIterator]();
        while (!disposed) {
          const next = await iterator.next();
          if (next.done) break;
          const event = next.value;
          if (disposed || event.type !== "session_end_prompt") continue;
          pendingSessionEndRef.current = event.sessionId;
          if (settingsRef.current.tessAutoSpeakResponses) {
            await getTtsController().speak(event.prompt, {
              prepared,
              ...(ttsVoiceId ? { voiceId: ttsVoiceId } : {}),
              rate: settingsRef.current.ttsRate,
            });
          }
          if (!disposed && !stateRef.current.muted) void startCommandCapture();
        }
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
      abortStream?.();
    };
  }, [
    prepared,
    settings.tessFastRuntimeEnabled,
    getTtsController,
    startCommandCapture,
    ttsVoiceId,
  ]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- owns server-sent delegated-work notification delivery
  useEffect(() => {
    if (!prepared || !settings.tessFastRuntimeEnabled || !settings.tessAutoSpeakResponses) return;
    let disposed = false;
    let abortStream: (() => void) | undefined;
    void streamTessRuntimeNotificationEvents({ prepared })
      .then(async (stream) => {
        if (disposed) {
          stream.abort();
          return;
        }
        abortStream = stream.abort;
        const iterator = stream.events[Symbol.asyncIterator]();
        while (!disposed) {
          const next = await iterator.next();
          if (next.done) break;
          const event = next.value;
          if (disposed || event.type !== "notification_batch_due" || event.items.length === 0)
            continue;
          const urgent = event.items.filter((item) => item.kind === "needs_input");
          const lead = urgent.length > 0 ? "Tess needs input." : "Tess update.";
          const text = `${lead} ${event.items
            .slice(0, 4)
            .map((item) => item.summary)
            .join(". ")}`;
          const controller = getTtsController();
          const speak = () => {
            if (disposed || stateRef.current.muted) return;
            void controller.speak(text, {
              prepared,
              ...(ttsVoiceId ? { voiceId: ttsVoiceId } : {}),
              rate: settingsRef.current.ttsRate,
            });
          };
          if (!controller.currentState.speaking) speak();
          else {
            const unsubscribe = controller.subscribe((playback) => {
              if (!playback.speaking) {
                unsubscribe();
                speak();
              }
            });
          }
        }
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
      abortStream?.();
    };
  }, [
    prepared,
    settings.tessAutoSpeakResponses,
    settings.tessFastRuntimeEnabled,
    getTtsController,
    ttsVoiceId,
  ]);

  const toggleMute = useStableCallback(() => {
    if (hudState.muted) {
      dispatch({ type: "UNMUTE" });
    } else {
      commandCaptureRef.current?.cancel();
      commandCaptureRef.current = null;
      abortFastTurn();
      getTtsController().cancel();
      dispatch({ type: "MUTE" });
    }
  });

  /**
   * Retry targets whichever microphone path actually failed: wake listening when only
   * that failed (and the wake word is on), otherwise a fresh manual capture — retrying
   * wake while it is off would silently do nothing.
   */
  const retryWakeWord = useStableCallback(() => {
    if (settingsRef.current.tessWakeWordEnabled && stateRef.current.wakeMicBlocked) {
      dispatch({ type: "RETRY_WAKE_WORD" });
    } else {
      void startCommandCapture();
    }
  });

  /**
   * Visible cancel for a pending confirmation. There is deliberately no visible
   * approve: approval must go through the spoken answer plus the required
   * passkey/biometric verification, never a bare button press. Cancelling ends
   * the server generation first, so a late approval (e.g. a passkey ceremony
   * already in flight) can never complete the action afterwards.
   */
  const cancelPendingConfirmation = useStableCallback(() => {
    const awaitingId = pendingConfirmationRef.current.peek();
    if (awaitingId === null) return;
    pendingConfirmationRef.current.cancel(awaitingId);
    dispatch({ type: "CONFIRMATION_RESOLVED" });
    abortFastTurn();
    if (runtimeConnection !== null) {
      void confirmTessRuntimeAction(runtimeConnection, {
        confirmationId: awaitingId,
        approved: false,
      }).catch(() => undefined);
    }
  });

  const toggleWakeWord = useStableCallback(() => {
    const next = !settings.tessWakeWordEnabled;
    void updateTessSettings(
      tessVoiceTogglePatch(settings.tessEnvironmentOverrides, "tessWakeWordEnabled", next),
    );
  });

  const openTessThread = useStableCallback(() => {
    if (!coordinatorThreadRef) return;
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(coordinatorThreadRef),
    });
  });

  const selectCoordinatorThread = useStableCallback((ref: ScopedThreadRef) => {
    setStoredThreadRef(ref);
  });

  const createPinnedTessThread = useStableCallback(async () => {
    await sendCommandToTess("Hello Tess, introduce yourself in one short sentence.");
  });

  // Where a new Tess thread would be created, so its model can be picked before the first turn.
  const bootstrapProject =
    projects.find((candidate) => candidate.environmentId === targetEnvironmentId) ?? projects[0];
  const bootstrapTarget =
    targetEnvironmentId && bootstrapProject
      ? { environmentId: targetEnvironmentId, project: bootstrapProject }
      : null;

  return {
    state: hudState,
    settings,
    updateTessSettings,
    tessEnvironmentId: tessHost.environmentId,
    level,
    prepared,
    ttsStatus,
    coordinatorThreadRef,
    coordinatorShell,
    bootstrapTarget,
    threadShells,
    startCommandCapture,
    stopCommandCapture,
    cancelCommandCapture,
    stopSpeaking,
    toggleMute,
    retryWakeWord,
    cancelPendingConfirmation,
    toggleWakeWord,
    openTessThread,
    selectCoordinatorThread,
    createPinnedTessThread,
    clearError: useStableCallback(() => dispatch({ type: "CLEAR_ERROR" })),
  };
}
