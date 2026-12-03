import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as NodeURL from "node:url";

import {
  type FailoverHostHeartbeat,
  type FailoverStatus,
  type ParseExpressiveSpeechRequest,
  type SpeakerAuthorityRequest,
  type SpeakerVerificationRequest,
  type SpeakerVerificationResult,
  type VoiceAffectResult,
  type VoiceAuthorityDecision,
  VoiceModuleError,
} from "@t3tools/contracts";
import * as ServerConfig from "../config.ts";
import { expandHomePath } from "../os-jank.ts";
import {
  evaluateFailoverLease,
  type HostHeartbeat,
  type LeaseState,
} from "./FailoverCoordinator.ts";
import { parseExpressiveSpeech } from "@t3tools/shared/expressiveSpeech";
import { analyzePreVadProsody, formatHeardAffectTag } from "./ProsodyAnalyzer.ts";
import { evaluateVoiceAuthority } from "./SpeakerIdentityPolicy.ts";
import { decodeSpeechPcm } from "./SpeechService.ts";
import { PythonJsonLinesProcess } from "./pythonJsonLines.ts";

export class VoiceModulesService extends Context.Service<
  VoiceModulesService,
  {
    readonly analyzeProsody: (
      pcmBytes: Uint8Array,
    ) => Effect.Effect<VoiceAffectResult, VoiceModuleError>;
    readonly parseExpressive: (
      request: ParseExpressiveSpeechRequest,
    ) => Effect.Effect<ReturnType<typeof parseExpressiveSpeech>, VoiceModuleError>;
    readonly verifySpeaker: (
      pcmBytes: Uint8Array,
      request: SpeakerVerificationRequest,
    ) => Effect.Effect<SpeakerVerificationResult, VoiceModuleError>;
    readonly evaluateAuthority: (
      request: SpeakerAuthorityRequest,
    ) => Effect.Effect<VoiceAuthorityDecision>;
    readonly failoverStatus: Effect.Effect<FailoverStatus>;
    readonly recordFailoverHeartbeat: (
      heartbeat: FailoverHostHeartbeat,
    ) => Effect.Effect<FailoverStatus, VoiceModuleError>;
    readonly resetFailover: Effect.Effect<FailoverStatus>;
  }
>()("t3/speech/VoiceModulesService") {}

const speakerSidecarPath = NodeURL.fileURLToPath(
  new URL("./sidecars/speaker_verify_sidecar.py", import.meta.url),
);
const FAILOVER_LEASE_TTL_MS = 30_000;

const isVoiceModuleError = Schema.is(VoiceModuleError);

const moduleError = (
  module: "speaker" | "prosody" | "failover" | "expressive",
  reason: string,
  cause: unknown,
) =>
  isVoiceModuleError(cause)
    ? cause
    : new VoiceModuleError({
        module,
        reason,
        detail: cause instanceof Error ? cause.message : String(cause),
      });

const speakerSidecarError = (cause: unknown) => {
  const error = moduleError("speaker", "verification", cause);
  return error.detail?.includes("ENOENT")
    ? new VoiceModuleError({
        module: "speaker",
        reason: "dependency_missing",
        detail: "install uv so Tess can manage its Python speaker-verification environment",
      })
    : error;
};

interface FailoverMemory {
  readonly homeHeartbeat: HostHeartbeat | null;
  readonly standbyHeartbeat: HostHeartbeat | null;
  readonly lease: LeaseState | null;
  readonly homeOnlineSinceMs: number | null;
  readonly lastReason: string;
  readonly lastError: string | null;
}

const emptyFailover: FailoverMemory = {
  homeHeartbeat: null,
  standbyHeartbeat: null,
  lease: null,
  homeOnlineSinceMs: null,
  lastReason: "uninitialized",
  lastError: null,
};

const transitionFor = (memory: FailoverMemory): FailoverStatus["transition"] => {
  if (!memory.lease) return "uninitialized";
  if (memory.lastReason.includes("failed_over") || memory.lastReason.includes("failover"))
    return "vps_takeover";
  if (memory.lastReason.includes("waiting_for_home")) return "awaiting_home_return";
  return "stable";
};

const statusFromMemory = (memory: FailoverMemory): FailoverStatus => {
  const activeHeartbeat =
    memory.lease?.activeRole === "imac_home" ? memory.homeHeartbeat : memory.standbyHeartbeat;
  return {
    lease: memory.lease,
    activeHostId: memory.lease?.activeHostId ?? null,
    activeRole: memory.lease?.activeRole ?? null,
    computerUseStatus: memory.lease?.activeRole === "vps_standby" ? "mac_away" : "available",
    headlessAvailable:
      activeHeartbeat?.capabilities.headlessBrowser === true ||
      activeHeartbeat?.capabilities.workers === true,
    transition: transitionFor(memory),
    lastError: memory.lastError,
  };
};

const floatToInt16 = (pcm: Float32Array) => {
  const out = new Int16Array(pcm.length);
  for (let index = 0; index < pcm.length; index++) {
    const sample = Math.max(-1, Math.min(1, pcm[index]!));
    out[index] = sample < 0 ? Math.round(sample * 32768) : Math.round(sample * 32767);
  }
  return out;
};

const make = Effect.gen(function* () {
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const clock = yield* Clock.Clock;
  const failover = yield* Ref.make<FailoverMemory>(emptyFailover);
  const speakerProcesses = new Map<string, Promise<PythonJsonLinesProcess>>();

  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      const processes = await Promise.allSettled(speakerProcesses.values());
      for (const process of processes) if (process.status === "fulfilled") process.value.close();
      speakerProcesses.clear();
    }),
  );

  const expandedPath = Effect.fn("VoiceModulesService.expandedPath")(function* (
    input: string,
    module: "speaker" | "failover",
  ) {
    return path.resolve(
      yield* expandHomePath(input.trim()).pipe(
        Effect.provideService(Path.Path, path),
        Effect.mapError((cause) => moduleError(module, "path_expand", cause)),
      ),
    );
  });

  const speakerProcess = async (modelPath: string, profilePath: string) => {
    const key = `${modelPath}\0${profilePath}`;
    const existing = speakerProcesses.get(key);
    if (existing) return existing;
    const started = (async () => {
      const process = PythonJsonLinesProcess.start(
        "uv",
        [
          "run",
          "--no-project",
          "--python",
          "3.11",
          "--with",
          "sherpa-onnx==1.13.2",
          "--with",
          "soundfile==0.14.0",
          "--with",
          "numpy==2.2.6",
          "python",
          speakerSidecarPath,
          "--model",
          modelPath,
          "--profile",
          profilePath,
        ],
        config.cwd,
      );
      await process.startup;
      return process;
    })();
    speakerProcesses.set(key, started);
    started.catch(() => speakerProcesses.delete(key));
    return started;
  };

  const failoverStatus = Ref.get(failover).pipe(Effect.map(statusFromMemory));

  return VoiceModulesService.of({
    analyzeProsody: Effect.fn("VoiceModulesService.analyzeProsody")(function* (pcmBytes) {
      const pcm = yield* Effect.try({
        try: () => decodeSpeechPcm(pcmBytes),
        catch: (cause) => moduleError("prosody", "invalid_audio", cause),
      });
      const result = analyzePreVadProsody(pcm);
      return { ...result, emotionCue: formatHeardAffectTag(result) } satisfies VoiceAffectResult;
    }),
    parseExpressive: Effect.fn("VoiceModulesService.parseExpressive")(function* (request) {
      return yield* Effect.try({
        try: () => parseExpressiveSpeech(request.text),
        catch: (cause) => moduleError("expressive", "parse", cause),
      });
    }),
    verifySpeaker: Effect.fn("VoiceModulesService.verifySpeaker")(function* (pcmBytes, request) {
      const modelPath = yield* expandedPath(request.modelPath, "speaker");
      const profilePath = yield* expandedPath(request.profilePath, "speaker");
      const pcm = yield* Effect.try({
        try: () => decodeSpeechPcm(pcmBytes),
        catch: (cause) => moduleError("speaker", "invalid_audio", cause),
      });
      const pcm16 = floatToInt16(pcm);
      const response = yield* Effect.tryPromise({
        try: async () => {
          const process = await speakerProcess(modelPath, profilePath);
          return process.request(
            {
              cmd: "verify_pcm",
              pcm_int16_b64: Buffer.from(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength).toString(
                "base64",
              ),
              sample_rate: 16_000,
            },
            10_000,
          );
        },
        catch: speakerSidecarError,
      });
      if (
        typeof response.isOwner !== "boolean" ||
        typeof response.score !== "number" ||
        typeof response.threshold !== "number"
      ) {
        return yield* new VoiceModuleError({
          module: "speaker",
          reason: "invalid_sidecar_response",
        });
      }
      return {
        isOwner: response.isOwner,
        score: response.score,
        threshold: response.threshold,
        source: request.source,
        checkedAt: DateTime.formatIso(yield* DateTime.now),
      } satisfies SpeakerVerificationResult;
    }),
    evaluateAuthority: Effect.fn("VoiceModulesService.evaluateAuthority")((request) =>
      Effect.succeed(evaluateVoiceAuthority(request.sensitivity, request.verification)),
    ),
    failoverStatus,
    recordFailoverHeartbeat: Effect.fn("VoiceModulesService.recordFailoverHeartbeat")(
      function* (heartbeat) {
        const nowMs = clock.currentTimeMillisUnsafe();
        yield* Ref.update(failover, (current) => {
          const withHeartbeat: FailoverMemory = {
            ...current,
            homeHeartbeat: heartbeat.role === "imac_home" ? heartbeat : current.homeHeartbeat,
            standbyHeartbeat:
              heartbeat.role === "vps_standby" ? heartbeat : current.standbyHeartbeat,
          };
          const homeOnlineSinceMs =
            withHeartbeat.homeHeartbeat &&
            nowMs - withHeartbeat.homeHeartbeat.timestampMs <= FAILOVER_LEASE_TTL_MS
              ? (current.homeOnlineSinceMs ?? nowMs)
              : null;
          try {
            const evaluation = evaluateFailoverLease({
              currentLease: withHeartbeat.lease,
              homeHeartbeat: withHeartbeat.homeHeartbeat,
              standbyHeartbeat: withHeartbeat.standbyHeartbeat,
              homeOnlineSinceMs,
              nowMs,
            });
            return {
              ...withHeartbeat,
              lease: evaluation.lease,
              homeOnlineSinceMs,
              lastReason: evaluation.reason,
              lastError: null,
            };
          } catch (error) {
            return {
              ...withHeartbeat,
              homeOnlineSinceMs,
              lastError: error instanceof Error ? error.message : String(error),
            };
          }
        });
        return yield* Ref.get(failover).pipe(Effect.map(statusFromMemory));
      },
    ),
    resetFailover: Ref.set(failover, emptyFailover).pipe(Effect.andThen(failoverStatus)),
  });
});

export const layer = Layer.effect(VoiceModulesService, make);
