// @effect-diagnostics nodeBuiltinImport:off processEnvInEffect:off globalFetchInEffect:off -- provider adapters intentionally isolate process and network runtime details here.
import * as NodeChildProcess from "node:child_process";

import {
  modelRegistryEntry,
  type ModelRegistryEntry,
  type ServerSettings,
  type TtsOutputTierRegistryEntry,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

export class TtsRuntimeAdapterError extends Schema.TaggedError<TtsRuntimeAdapterError>()(
  "TtsRuntimeAdapterError",
  {
    modelId: Schema.String,
    detail: Schema.String,
    retryable: Schema.Boolean,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

const clamp = (value: number, minimum: number, maximum: number) =>
  Math.min(maximum, Math.max(minimum, value));

const directionText = (direction: string | undefined) => {
  const normalized = direction?.trim().replaceAll(/\s+/g, " ") ?? "";
  if (normalized.length === 0 || normalized === "neutral") return undefined;
  switch (normalized) {
    case "warm":
      return "warmly, with restraint";
    case "dry_wit":
      return "dryly, with understated wit";
    case "focused":
      return "with focus and precision";
    case "urgent":
      return "urgently, but clearly";
    case "calm":
      return "calmly and reassuringly";
    default:
      return normalized;
  }
};

const cartesiaEmotion = (direction: string | undefined) => {
  const normalized = direction?.trim().toLowerCase() ?? "neutral";
  if (normalized.includes("urgent")) return "determined";
  if (normalized.includes("warm") || normalized.includes("affection")) return "sympathetic";
  if (normalized.includes("dry") || normalized.includes("wit")) return "sarcastic";
  if (normalized.includes("focus") || normalized.includes("determined")) return "determined";
  if (normalized.includes("calm")) return "calm";
  return "neutral";
};

const elevenSettings = (direction: string | undefined, rate: number) => {
  const normalized = direction?.trim().toLowerCase() ?? "neutral";
  const base = {
    stability: 0.5,
    similarity_boost: 0.75,
    style: 0.35,
    use_speaker_boost: true,
    speed: clamp(rate, 0.7, 1.2),
  };
  if (normalized.includes("urgent")) return { ...base, stability: 0.25, style: 0.7 };
  if (normalized.includes("dry")) return { ...base, stability: 0.72, style: 0.22 };
  if (normalized.includes("warm")) return { ...base, stability: 0.52, style: 0.42 };
  if (normalized.includes("calm")) return { ...base, stability: 0.76, style: 0.18 };
  if (normalized.includes("focus")) return { ...base, stability: 0.66, style: 0.24 };
  return base;
};

const responseBytes = async (
  response: Response,
  modelId: string,
): Promise<Uint8Array<ArrayBuffer>> => {
  if (!response.ok) {
    const detail = (await response.text().catch(() => "")).slice(0, 300);
    throw new TtsRuntimeAdapterError({
      modelId,
      detail: `TTS provider answered HTTP ${response.status}${detail ? `: ${detail}` : ""}`,
      retryable: response.status === 429 || response.status >= 500,
    });
  }
  return new Uint8Array(await response.arrayBuffer());
};

export interface CloudTtsInput {
  readonly model: ModelRegistryEntry;
  readonly apiKey: string;
  readonly text: string;
  readonly rate: number;
  readonly direction?: string | undefined;
  readonly signal: AbortSignal;
  readonly fetchImpl?: typeof fetch | undefined;
}

/** Provider-specific HTTP adapters. The registry owns which provider/model/voice is current. */
const synthesizeCloudTts = async (input: CloudTtsInput): Promise<Uint8Array<ArrayBuffer>> => {
  const fetchImpl = input.fetchImpl ?? fetch;
  const voiceId =
    (input.model.voiceEnvironmentVariable
      ? process.env[input.model.voiceEnvironmentVariable]
      : undefined) ?? input.model.defaultVoiceId;
  if (
    input.model.serviceAdapter === undefined ||
    input.model.endpoint === undefined ||
    input.model.modelName === undefined ||
    voiceId === undefined
  ) {
    throw new TtsRuntimeAdapterError({
      modelId: input.model.id,
      detail: `${input.model.label} is missing provider adapter, endpoint, model, or voice registration.`,
      retryable: false,
    });
  }

  if (input.model.serviceAdapter === "eleven") {
    const response = await fetchImpl(
      input.model.endpoint.replace("{voiceId}", encodeURIComponent(voiceId)),
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "xi-api-key": input.apiKey,
        },
        body: JSON.stringify({
          text: input.text,
          model_id: input.model.modelName,
          voice_settings: elevenSettings(input.direction, input.rate),
        }),
        signal: input.signal,
      },
    );
    return responseBytes(response, input.model.id);
  }

  if (input.model.serviceAdapter === "cartesia") {
    const response = await fetchImpl(input.model.endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${input.apiKey}`,
        "cartesia-version": "2026-08-14",
      },
      body: JSON.stringify({
        model_id: input.model.modelName,
        transcript: input.text,
        voice: voiceId,
        language: "en",
        output_format: { container: "mp3", sample_rate: 44100, bit_rate: 128000 },
        generation_config: {
          speed: clamp(input.rate, 0.6, 1.5),
          emotion: cartesiaEmotion(input.direction),
        },
      }),
      signal: input.signal,
    });
    return responseBytes(response, input.model.id);
  }

  const directed = directionText(input.direction);
  const response = await fetchImpl(input.model.endpoint, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Basic ${input.apiKey}`,
    },
    body: JSON.stringify({
      text: directed ? `[say ${directed}] ${input.text}` : input.text,
      voiceId,
      modelId: input.model.modelName,
      audioConfig: { audioEncoding: "MP3" },
    }),
    signal: input.signal,
  });
  if (!response.ok) {
    const detail = (await response.text().catch(() => "")).slice(0, 300);
    throw new TtsRuntimeAdapterError({
      modelId: input.model.id,
      detail: `TTS provider answered HTTP ${response.status}${detail ? `: ${detail}` : ""}`,
      retryable: response.status === 429 || response.status >= 500,
    });
  }
  const payload = (await response.json()) as { audioContent?: unknown };
  if (typeof payload.audioContent !== "string" || payload.audioContent.length === 0) {
    throw new TtsRuntimeAdapterError({
      modelId: input.model.id,
      detail: "TTS provider returned no audio content.",
      retryable: true,
    });
  }
  const decoded = Buffer.from(payload.audioContent, "base64");
  const copy = new ArrayBuffer(decoded.byteLength);
  new Uint8Array(copy).set(decoded);
  return new Uint8Array(copy);
};

const cloudCredentialForModel = (
  model: ModelRegistryEntry,
  settings: Pick<ServerSettings, "cloudSpeechCredentials">,
): string | undefined => {
  const configured = model.settingsCredentialKey
    ? settings.cloudSpeechCredentials[
        model.settingsCredentialKey as keyof ServerSettings["cloudSpeechCredentials"]
      ]
    : undefined;
  if (typeof configured === "string" && configured.trim().length > 0) return configured;
  for (const name of model.secretEnvironmentVariables) {
    const value = process.env[name];
    if (value !== undefined && value.trim().length > 0) return value;
  }
  return undefined;
};

export const cloudCredentialConfiguredForModel = (
  model: ModelRegistryEntry,
  settings: unknown,
): boolean => {
  if (model.secretEnvironmentVariables.some((name) => (process.env[name] ?? "").trim().length > 0))
    return true;
  if (
    model.settingsCredentialKey === undefined ||
    settings === null ||
    typeof settings !== "object"
  )
    return false;
  const credentials = (settings as { cloudSpeechCredentials?: unknown }).cloudSpeechCredentials;
  if (credentials === null || typeof credentials !== "object") return false;
  const value = (credentials as Record<string, unknown>)[model.settingsCredentialKey];
  return (
    (typeof value === "string" && value.trim().length > 0) ||
    (value !== null && typeof value === "object")
  );
};

export interface ExternalRuntimeTtsInput {
  readonly model: ModelRegistryEntry;
  readonly text: string;
  readonly rate: number;
  readonly direction?: string | undefined;
  readonly signal: AbortSignal;
}

/**
 * External local runtime contract: the configured executable receives one JSON request on stdin
 * and writes encoded audio bytes to stdout. This keeps Orpheus/Qwen/Pocket runtime ownership with
 * the Voice Lab while giving Entity a stable offload boundary.
 */
const synthesizeExternalRuntimeTts = async (
  input: ExternalRuntimeTtsInput,
): Promise<Uint8Array<ArrayBuffer>> => {
  const command = input.model.commandEnvironmentVariable
    ? process.env[input.model.commandEnvironmentVariable]
    : undefined;
  const modelPath = input.model.environmentVariable
    ? process.env[input.model.environmentVariable]
    : undefined;
  if (command === undefined || command.trim().length === 0) {
    throw new TtsRuntimeAdapterError({
      modelId: input.model.id,
      detail: `${input.model.commandEnvironmentVariable ?? "The runtime command"} is not configured.`,
      retryable: false,
    });
  }
  if (modelPath === undefined || modelPath.trim().length === 0) {
    throw new TtsRuntimeAdapterError({
      modelId: input.model.id,
      detail: `${input.model.environmentVariable ?? "The model path"} is not configured.`,
      retryable: false,
    });
  }

  return new Promise<Uint8Array<ArrayBuffer>>((resolve, reject) => {
    const child = NodeChildProcess.spawn(command, [], { stdio: ["pipe", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    const errors: Buffer[] = [];
    const fail = (error: Error) => {
      child.kill("SIGTERM");
      reject(error);
    };
    const onAbort = () =>
      fail(
        new TtsRuntimeAdapterError({
          modelId: input.model.id,
          detail: "TTS runtime was interrupted.",
          retryable: true,
        }),
      );
    input.signal.addEventListener("abort", onAbort, { once: true });
    child.on("error", (cause) => {
      input.signal.removeEventListener("abort", onAbort);
      reject(
        new TtsRuntimeAdapterError({
          modelId: input.model.id,
          detail: cause.message,
          retryable: false,
        }),
      );
    });
    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => errors.push(chunk));
    child.on("close", (code) => {
      input.signal.removeEventListener("abort", onAbort);
      const audio = Buffer.concat(chunks);
      if (code === 0 && audio.byteLength > 0) {
        const copy = new ArrayBuffer(audio.byteLength);
        new Uint8Array(copy).set(audio);
        resolve(new Uint8Array(copy));
      } else {
        reject(
          new TtsRuntimeAdapterError({
            modelId: input.model.id,
            detail: `TTS runtime exited ${code ?? "without a status"}${errors.length > 0 ? `: ${Buffer.concat(errors).toString("utf8").slice(0, 300)}` : ""}`,
            retryable: true,
          }),
        );
      }
    });
    child.stdin.end(
      JSON.stringify({
        text: input.text,
        rate: input.rate,
        direction: input.direction,
        modelPath,
      }),
    );
  });
};

export interface RegisteredTierTtsInput {
  readonly tier: TtsOutputTierRegistryEntry;
  readonly settings: Pick<ServerSettings, "cloudSpeechCredentials">;
  readonly text: string;
  readonly rate: number;
  readonly direction?: string | undefined;
  readonly signal: AbortSignal;
  readonly hasLocalRuntimeFallback: boolean;
  readonly fetchImpl?: typeof fetch | undefined;
}

/** Try the tier's runnable candidates in registry order, leaving legacy local synthesis to the caller. */
export const synthesizeRegisteredTierTts = async (
  input: RegisteredTierTtsInput,
): Promise<Uint8Array<ArrayBuffer> | undefined> => {
  const failures: string[] = [];
  const missing: string[] = [];
  for (const modelId of input.tier.candidateModelIds) {
    const model = modelRegistryEntry(modelId);
    if (model === undefined) continue;
    if (model.installAdapter === "external-service") {
      const apiKey = cloudCredentialForModel(model, input.settings);
      if (apiKey === undefined) {
        missing.push(`${model.label}: credentials are not configured`);
        continue;
      }
      try {
        return await synthesizeCloudTts({
          model,
          apiKey,
          text: input.text,
          rate: input.rate,
          direction: input.direction,
          signal: input.signal,
          fetchImpl: input.fetchImpl,
        });
      } catch (cause) {
        failures.push(cause instanceof Error ? cause.message : String(cause));
      }
      continue;
    }
    if (model.installAdapter === "external-runtime") {
      try {
        return await synthesizeExternalRuntimeTts({
          model,
          text: input.text,
          rate: input.rate,
          direction: input.direction,
          signal: input.signal,
        });
      } catch (cause) {
        failures.push(cause instanceof Error ? cause.message : String(cause));
      }
    }
  }
  if (failures.length > 0) {
    throw new TtsRuntimeAdapterError({
      modelId: input.tier.id,
      detail: failures.join(" | "),
      retryable: true,
    });
  }
  if (!input.hasLocalRuntimeFallback) {
    throw new TtsRuntimeAdapterError({
      modelId: input.tier.id,
      detail: `${input.tier.label} has no configured runtime candidate (${missing.join("; ") || "no adapter is registered"}).`,
      retryable: false,
    });
  }
  return undefined;
};
