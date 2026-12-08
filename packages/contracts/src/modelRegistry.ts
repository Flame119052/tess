import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const ModelRoleId = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80));
export type ModelRoleId = typeof ModelRoleId.Type;

export const ModelRegistryEntryId = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(120),
);
export type ModelRegistryEntryId = typeof ModelRegistryEntryId.Type;

export const ModelInstallArtifact = Schema.Struct({
  id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80)),
  label: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160)),
  relativePath: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300)),
  url: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(1000))),
  /** Declared artifact size in bytes; used for preflight, disk guarding, and size verification. */
  sizeBytes: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
  /** Lowercase hex SHA-256 of the artifact when the publisher pins one. Never invent hashes. */
  sha256: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(128))),
});
export type ModelInstallArtifact = typeof ModelInstallArtifact.Type;

export const ModelInstallStep = Schema.Struct({
  id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80)),
  label: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160)),
  detail: Schema.String.check(Schema.isMaxLength(500)),
});
export type ModelInstallStep = typeof ModelInstallStep.Type;

/**
 * Data-only model registration. The Voice Lab can add, remove, or repoint models here without
 * Entity, setup, readiness, or offload code learning a new model name.
 */
export const ModelRegistryEntry = Schema.Struct({
  id: ModelRegistryEntryId,
  role: ModelRoleId,
  /** True only for roles that may execute on an approved peer. Voice-front-end roles stay with the microphone machine. */
  offloadEligible: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  label: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160)),
  description: Schema.String.check(Schema.isMaxLength(500)),
  estimatedRssMb: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  /** Generic installation adapter names; interpretation stays server-side. */
  installAdapter: Schema.Literals([
    "tts-model-store",
    "http-artifacts",
    "configured-or-downloaded-file",
    "external-runtime",
    "external-service",
    "registry-only",
  ]),
  /** For installAdapter `tts-model-store`, the current speech runtime model id. */
  runtimeModelId: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(160))),
  /** For file-backed models, the variable that may point at an existing file or download URL. */
  environmentVariable: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(120))),
  /** Optional server settings object key carrying a configured local model path. */
  serverSettingsKey: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(120))),
  /** For external-service entries, the key inside cloudSpeechCredentials. */
  settingsCredentialKey: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(120))),
  /** Provider-specific synthesis adapter data. */
  serviceAdapter: Schema.optionalKey(Schema.Literals(["eleven", "cartesia", "inworld"])),
  endpoint: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(1000))),
  modelName: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(160))),
  defaultVoiceId: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(160))),
  voiceEnvironmentVariable: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(120))),
  commandEnvironmentVariable: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(120))),
  /** For external-service entries, environment variables that make the service usable. */
  secretEnvironmentVariables: Schema.Array(Schema.String.check(Schema.isMaxLength(120))).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  artifacts: Schema.Array(ModelInstallArtifact).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  installSteps: Schema.Array(ModelInstallStep).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  requiredForEntitySetup: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
});
export type ModelRegistryEntry = typeof ModelRegistryEntry.Type;

const entry = (value: ModelRegistryEntry): ModelRegistryEntry => value;

export const MODEL_REGISTRY: readonly ModelRegistryEntry[] = [
  entry({
    id: "phonon-31m-ptts",
    role: "tts",
    label: "Phonon 31M Delia",
    description:
      "Apache-2.0 local neural TTS model (31M parameters, 24 kHz) with Tess's default Delia voice.",
    estimatedRssMb: 420,
    offloadEligible: true,
    installAdapter: "http-artifacts",
    runtimeModelId: "gradium/phonon-31m-en:q8",
    defaultVoiceId: "delia",
    secretEnvironmentVariables: [],
    artifacts: [
      {
        id: "model",
        label: "Phonon 31M Q8 model",
        relativePath: "model.q8.gguf",
        url: "https://huggingface.co/gradium/phonon-31m-en/resolve/92741c5b07d085ff840e26fea8ce43110b87852f/model.q8.gguf",
        sizeBytes: 64_512_352,
        sha256: "a7d9aad2cd6dc66473f24a08bc6d2939030ef4d751ef82349361fbef3272dbae",
      },
      {
        id: "config",
        label: "Phonon runtime configuration",
        relativePath: "config.json",
        url: "https://huggingface.co/gradium/phonon-31m-en/resolve/92741c5b07d085ff840e26fea8ce43110b87852f/config.json",
        sizeBytes: 4_634,
        sha256: "b5d0f88353638370d94035b7d73d7d6577c0554d78f8d7ecfd40490aae39ae85",
      },
      {
        id: "tokenizer",
        label: "Phonon tokenizer",
        relativePath: "tokenizer.json",
        url: "https://huggingface.co/gradium/phonon-31m-en/resolve/92741c5b07d085ff840e26fea8ce43110b87852f/tokenizer.json",
        sizeBytes: 277_967,
        sha256: "691a00068fa7b989f2f3e5ae5daa2d1a5bb319f2d5360deafcfb19a8bb6e7936",
      },
      {
        id: "voice-delia",
        label: "Delia voice embedding",
        relativePath: "voices/nGzMHMPAWGaJFHOo.safetensors",
        url: "https://huggingface.co/gradium/phonon-voices/resolve/da6c9ec0d47be8df5c87c730a3aa97187f3229c3/voices/nGzMHMPAWGaJFHOo.safetensors",
        sizeBytes: 256_136,
        sha256: "a0c3dcb91b2247eca56536be9ae8e8becc1c807b1136c5fe101552d6a155b24a",
      },
    ],
    installSteps: [
      {
        id: "download",
        label: "Download Phonon and Delia",
        detail: "Download and verify the Phonon 31M runtime files and the Delia voice embedding.",
      },
    ],
    requiredForEntitySetup: false,
  }),
  entry({
    id: "kokoro-onnx-compat",
    role: "tts",
    label: "Kokoro ONNX compatibility runtime",
    description:
      "The shipping local TTS runtime. It remains a low-memory candidate until the Voice Lab's Core ML package replaces it.",
    estimatedRssMb: 185,
    offloadEligible: true,
    installAdapter: "tts-model-store",
    runtimeModelId: "onnx-community/Kokoro-82M-v1.0-ONNX:q8f16",
    secretEnvironmentVariables: [],
    artifacts: [],
    installSteps: [
      {
        id: "download",
        label: "Download Kokoro artifacts",
        detail: "Download and verify the model and default voice through TtsModelStore.",
      },
    ],
    requiredForEntitySetup: true,
  }),
  entry({
    id: "kokoro-coreml",
    role: "tts",
    label: "Kokoro Core ML",
    description: "Voice Lab target low-memory local model (~185 MB).",
    estimatedRssMb: 185,
    offloadEligible: true,
    installAdapter: "registry-only",
    secretEnvironmentVariables: [],
    artifacts: [],
    installSteps: [
      {
        id: "voice-lab-package",
        label: "Install Voice Lab Core ML package",
        detail:
          "The Core ML runtime package is owned by the Voice Lab and is registered here as data.",
      },
    ],
    requiredForEntitySetup: false,
  }),
  entry({
    id: "kyutai-pocket",
    role: "tts",
    label: "Kyutai Pocket",
    description: "Voice Lab target low-memory local model (~200 MB).",
    estimatedRssMb: 200,
    offloadEligible: true,
    installAdapter: "registry-only",
    secretEnvironmentVariables: [],
    artifacts: [],
    installSteps: [
      {
        id: "voice-lab-package",
        label: "Install Voice Lab Pocket package",
        detail:
          "The Pocket runtime package is owned by the Voice Lab and is registered here as data.",
      },
    ],
    requiredForEntitySetup: false,
  }),
  entry({
    id: "orpheus-3b-q4-k-m",
    role: "tts",
    label: "Orpheus 3B Q4_K_M",
    description: "Opt-in expressive local model (~2.3 GB).",
    estimatedRssMb: 2300,
    offloadEligible: true,
    installAdapter: "external-runtime",
    environmentVariable: "T3_TESS_ORPHEUS_MODEL",
    commandEnvironmentVariable: "T3_TESS_ORPHEUS_COMMAND",
    secretEnvironmentVariables: [],
    artifacts: [],
    installSteps: [
      {
        id: "install-model",
        label: "Install Orpheus model",
        detail:
          "Install the Q4_K_M artifact with the Voice Lab runtime and set T3_TESS_ORPHEUS_MODEL.",
      },
    ],
    requiredForEntitySetup: false,
  }),
  entry({
    id: "eleven-v4-turbo",
    role: "tts",
    label: "Eleven v4 Turbo",
    description: "Opt-in expressive cloud speech.",
    estimatedRssMb: 0,
    offloadEligible: true,
    installAdapter: "external-service",
    settingsCredentialKey: "eleven",
    serviceAdapter: "eleven",
    endpoint:
      "https://api.elevenlabs.io/v1/text-to-speech/{voiceId}/stream?output_format=mp3_44100_128",
    modelName: "eleven_v4_turbo",
    defaultVoiceId: "pNInz6obpgDQGcFmaJgB",
    voiceEnvironmentVariable: "T3_TESS_ELEVEN_VOICE_ID",
    secretEnvironmentVariables: ["ELEVENLABS_API_KEY"],
    artifacts: [],
    installSteps: [
      {
        id: "configure-key",
        label: "Configure Eleven credentials",
        detail: "Provide ELEVENLABS_API_KEY through the machine's secret configuration.",
      },
    ],
    requiredForEntitySetup: false,
  }),
  entry({
    id: "cartesia-sonic-3-6",
    role: "tts",
    label: "Cartesia Sonic 3.6",
    description: "Opt-in expressive cloud speech fallback.",
    estimatedRssMb: 0,
    offloadEligible: true,
    installAdapter: "external-service",
    settingsCredentialKey: "cartesia",
    serviceAdapter: "cartesia",
    endpoint: "https://api.cartesia.ai/tts/bytes",
    modelName: "sonic-3.6",
    defaultVoiceId: "6ccbfb76-1fc6-48f7-b71d-91ac6298247b",
    voiceEnvironmentVariable: "T3_TESS_CARTESIA_VOICE_ID",
    secretEnvironmentVariables: ["CARTESIA_API_KEY"],
    artifacts: [],
    installSteps: [
      {
        id: "configure-key",
        label: "Configure Cartesia credentials",
        detail: "Provide CARTESIA_API_KEY through the machine's secret configuration.",
      },
    ],
    requiredForEntitySetup: false,
  }),
  entry({
    id: "inworld-tts",
    role: "tts",
    label: "Inworld TTS",
    description: "Opt-in expressive cloud speech fallback.",
    estimatedRssMb: 0,
    offloadEligible: true,
    installAdapter: "external-service",
    settingsCredentialKey: "inworld",
    serviceAdapter: "inworld",
    endpoint: "https://api.inworld.ai/tts/v1/voice",
    modelName: "inworld-tts-2-flash",
    defaultVoiceId: "Ashley",
    voiceEnvironmentVariable: "T3_TESS_INWORLD_VOICE_ID",
    secretEnvironmentVariables: ["INWORLD_API_KEY"],
    artifacts: [],
    installSteps: [
      {
        id: "configure-key",
        label: "Configure Inworld credentials",
        detail: "Provide INWORLD_API_KEY through the machine's secret configuration.",
      },
    ],
    requiredForEntitySetup: false,
  }),
  entry({
    id: "parakeet-nov30-q4-k-m",
    role: "stt",
    label: "Parakeet Nov 30 Q4_K_M",
    description:
      "Voice Lab-selected Nov 30 speech-to-text model quantized as Q4_K_M (~420 MB live estimate). It remains mic-local.",
    estimatedRssMb: 420,
    offloadEligible: false,
    installAdapter: "registry-only",
    secretEnvironmentVariables: [],
    artifacts: [],
    installSteps: [
      {
        id: "voice-lab-export",
        label: "Install Voice Lab Q4_K_M export",
        detail:
          "Export the Nov 30 STT model with the valid Q4_K_M preset and install its runtime package.",
      },
    ],
    requiredForEntitySetup: false,
  }),
  entry({
    id: "silero-vad",
    role: "vad",
    label: "Silero VAD",
    description:
      "Voice activity detection beside VoiceProcessingIO echo cancellation (~7 MB combined estimate).",
    estimatedRssMb: 5,
    offloadEligible: false,
    installAdapter: "registry-only",
    secretEnvironmentVariables: [],
    artifacts: [],
    installSteps: [],
    requiredForEntitySetup: false,
  }),
  entry({
    id: "campp-speaker-embedding",
    role: "speaker-embedding",
    label: "CAM++ speaker embedding",
    description: "Speaker embedding model used by the microphone-local voice front end.",
    estimatedRssMb: 35,
    offloadEligible: false,
    installAdapter: "registry-only",
    secretEnvironmentVariables: [],
    artifacts: [],
    installSteps: [],
    requiredForEntitySetup: false,
  }),
  entry({
    id: "smart-turn-v2",
    role: "turn-detection",
    label: "Smart Turn v2",
    description: "Turn-taking model used by the microphone-local voice front end.",
    estimatedRssMb: 10,
    offloadEligible: false,
    installAdapter: "registry-only",
    secretEnvironmentVariables: [],
    artifacts: [],
    installSteps: [],
    requiredForEntitySetup: false,
  }),
  entry({
    id: "tess-name-head",
    role: "name-detection",
    label: "Tess name classifier head",
    description:
      "~1 MB classifier over Parakeet encoder frames, trained on the owner saying Tess against hard negatives. Mic-local.",
    estimatedRssMb: 1,
    offloadEligible: false,
    installAdapter: "registry-only",
    secretEnvironmentVariables: [],
    artifacts: [],
    installSteps: [
      {
        id: "voice-lab-package",
        label: "Install Voice Lab name-head package",
        detail:
          "The name head is trained and versioned by the Voice Lab, then registered here as data.",
      },
    ],
    requiredForEntitySetup: false,
  }),
  entry({
    id: "tess-address-check",
    role: "address-check",
    label: "Tess address check",
    description:
      "INT8 text model for the second-pass to-Tess versus about-Tess check. It replaces the rejected directedness classifier.",
    estimatedRssMb: 22,
    offloadEligible: false,
    installAdapter: "registry-only",
    secretEnvironmentVariables: [],
    artifacts: [],
    installSteps: [],
    requiredForEntitySetup: false,
  }),
  entry({
    id: "bge-small-en-v1-5",
    role: "embedding",
    label: "BGE small English v1.5",
    description: "Local memory embedding model.",
    estimatedRssMb: 130,
    offloadEligible: true,
    installAdapter: "http-artifacts",
    secretEnvironmentVariables: [],
    artifacts: [
      {
        id: "tokenizer",
        label: "Tokenizer",
        relativePath: "tokenizer.json",
        url: "https://huggingface.co/Xenova/bge-small-en-v1.5/resolve/main/tokenizer.json",
        sizeBytes: 711_396,
      },
      {
        id: "model",
        label: "Quantized ONNX model",
        relativePath: "onnx/model_quantized.onnx",
        url: "https://huggingface.co/Xenova/bge-small-en-v1.5/resolve/main/onnx/model_quantized.onnx",
        sizeBytes: 34_014_426,
      },
    ],
    installSteps: [
      {
        id: "download",
        label: "Download embedding model",
        detail: "Download tokenizer.json and the quantized ONNX artifact.",
      },
    ],
    requiredForEntitySetup: true,
  }),
  entry({
    id: "ms-marco-minilm-l-6-v2",
    role: "reranker",
    label: "MS MARCO MiniLM L6 v2",
    description: "Local memory reranker model.",
    estimatedRssMb: 90,
    offloadEligible: true,
    installAdapter: "http-artifacts",
    secretEnvironmentVariables: [],
    artifacts: [
      {
        id: "tokenizer",
        label: "Tokenizer",
        relativePath: "tokenizer.json",
        url: "https://huggingface.co/Xenova/ms-marco-MiniLM-L-6-v2/resolve/main/tokenizer.json",
        sizeBytes: 711_396,
      },
      {
        id: "model",
        label: "Quantized ONNX model",
        relativePath: "onnx/model_quantized.onnx",
        url: "https://huggingface.co/Xenova/ms-marco-MiniLM-L-6-v2/resolve/main/onnx/model_quantized.onnx",
        sizeBytes: 23_143_499,
      },
    ],
    installSteps: [
      {
        id: "download",
        label: "Download reranker model",
        detail: "Download tokenizer.json and the quantized ONNX artifact.",
      },
    ],
    requiredForEntitySetup: true,
  }),
  entry({
    id: "tess-wake-word",
    role: "wake",
    label: "Tess wake word",
    description:
      "Trained wake-word artifact; the openwakeword runtime is separate Voice Lab machinery.",
    estimatedRssMb: 20,
    offloadEligible: false,
    installAdapter: "configured-or-downloaded-file",
    environmentVariable: "T3_TESS_WAKE_MODEL_URL",
    serverSettingsKey: "tessWakeModel",
    secretEnvironmentVariables: [],
    artifacts: [
      {
        id: "model",
        label: "Trained wake model",
        relativePath: "wake/tess.onnx",
      },
    ],
    installSteps: [
      {
        id: "install-model",
        label: "Install wake model",
        detail: "Use a configured model path or download the trained tess.onnx artifact.",
      },
    ],
    requiredForEntitySetup: false,
  }),
];

export const TtsOutputTierId = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80));
export type TtsOutputTierId = typeof TtsOutputTierId.Type;

export const TtsOutputTierRegistryEntry = Schema.Struct({
  id: TtsOutputTierId,
  label: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160)),
  description: Schema.String.check(Schema.isMaxLength(500)),
  defaultTier: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  requiresNetwork: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  candidateModelIds: Schema.Array(ModelRegistryEntryId).check(Schema.isMinLength(1)),
  minimumFreeMemoryMb: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
});
export type TtsOutputTierRegistryEntry = typeof TtsOutputTierRegistryEntry.Type;

export const TTS_OUTPUT_TIER_REGISTRY: readonly TtsOutputTierRegistryEntry[] = [
  {
    id: "local-low",
    label: "Low-RAM local",
    description:
      "Default local speech tier. Target models are Kokoro Core ML or Kyutai Pocket; the shipping ONNX runtime is a compatibility candidate.",
    defaultTier: true,
    requiresNetwork: false,
    candidateModelIds: ["kokoro-coreml", "kyutai-pocket", "kokoro-onnx-compat"],
    minimumFreeMemoryMb: 260,
  },
  {
    id: "local-high",
    label: "High-RAM local",
    description: "Opt-in expressive local speech tier using Orpheus 3B Q4_K_M.",
    defaultTier: false,
    requiresNetwork: false,
    candidateModelIds: ["orpheus-3b-q4-k-m"],
    minimumFreeMemoryMb: 2800,
  },
  {
    id: "cloud-expressive",
    label: "Cloud expressive",
    description: "Opt-in expressive cloud speech tier using Eleven, Cartesia, or Inworld.",
    defaultTier: false,
    requiresNetwork: true,
    candidateModelIds: ["eleven-v4-turbo", "cartesia-sonic-3-6", "inworld-tts"],
    minimumFreeMemoryMb: 64,
  },
];

export const DEFAULT_TTS_OUTPUT_TIER_ID =
  TTS_OUTPUT_TIER_REGISTRY.find((tier) => tier.defaultTier)?.id ?? "local-low";

export const modelRegistryEntry = (id: string) => MODEL_REGISTRY.find((model) => model.id === id);

export const ttsOutputTierRegistryEntry = (id: string) =>
  TTS_OUTPUT_TIER_REGISTRY.find((tier) => tier.id === id);
