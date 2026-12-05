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
    id: "kokoro-onnx-compat",
    role: "tts",
    label: "Kokoro ONNX compatibility runtime",
    description:
      "The shipping local TTS runtime. It remains a low-memory candidate until the Voice Lab's Core ML package replaces it.",
    estimatedRssMb: 185,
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
    installAdapter: "external-runtime",
    environmentVariable: "T3_TESS_ORPHEUS_MODEL",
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
    installAdapter: "external-service",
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
    installAdapter: "external-service",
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
    installAdapter: "external-service",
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
    id: "parakeet-unified-en-0-6b",
    role: "stt",
    label: "Parakeet unified English 0.6B",
    description: "Current local speech-to-text model registration.",
    estimatedRssMb: 700,
    installAdapter: "registry-only",
    secretEnvironmentVariables: [],
    artifacts: [],
    installSteps: [],
    requiredForEntitySetup: false,
  }),
  entry({
    id: "silero-vad",
    role: "vad",
    label: "Silero VAD",
    description: "Current voice activity detector registration.",
    estimatedRssMb: 30,
    installAdapter: "registry-only",
    secretEnvironmentVariables: [],
    artifacts: [],
    installSteps: [],
    requiredForEntitySetup: false,
  }),
  entry({
    id: "tess-directedness",
    role: "directedness",
    label: "Tess directedness classifier",
    description:
      "Voice Lab-owned classifier registration for deciding whether speech is addressed to Tess.",
    estimatedRssMb: 100,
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
    installAdapter: "http-artifacts",
    secretEnvironmentVariables: [],
    artifacts: [
      {
        id: "tokenizer",
        label: "Tokenizer",
        relativePath: "tokenizer.json",
        url: "https://huggingface.co/Xenova/bge-small-en-v1.5/resolve/main/tokenizer.json",
      },
      {
        id: "model",
        label: "Quantized ONNX model",
        relativePath: "onnx/model_quantized.onnx",
        url: "https://huggingface.co/Xenova/bge-small-en-v1.5/resolve/main/onnx/model_quantized.onnx",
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
    installAdapter: "http-artifacts",
    secretEnvironmentVariables: [],
    artifacts: [
      {
        id: "tokenizer",
        label: "Tokenizer",
        relativePath: "tokenizer.json",
        url: "https://huggingface.co/Xenova/ms-marco-MiniLM-L-6-v2/resolve/main/tokenizer.json",
      },
      {
        id: "model",
        label: "Quantized ONNX model",
        relativePath: "onnx/model_quantized.onnx",
        url: "https://huggingface.co/Xenova/ms-marco-MiniLM-L-6-v2/resolve/main/onnx/model_quantized.onnx",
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
    requiredForEntitySetup: true,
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
