import {
  DEFAULT_TTS_MODEL_ID,
  DEFAULT_TTS_VOICE_ID,
  type TtsEngineKind,
  type TtsVoicePreset,
} from "@t3tools/contracts";

export type TtsCatalogFile = {
  readonly repo: string;
  readonly revision: string;
  readonly remotePath: string;
  readonly localFilename: string;
  readonly size: number;
  readonly sha256: string;
};

export type TtsModelDefinition = {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly engine: TtsEngineKind;
  readonly size: number;
  readonly estimatedRssMb: number;
  readonly recommended: boolean;
  readonly modelFile?: TtsCatalogFile;
  readonly voiceFiles?: Readonly<Record<string, TtsCatalogFile>>;
  readonly sharedVoicePack?: TtsCatalogFile;
  readonly voices: readonly TtsVoicePreset[];
};

const KOKORO_REPO = "onnx-community/Kokoro-82M-v1.0-ONNX";
const KOKORO_REVISION = "1939ad2a8e416c0acfeecc08a694d14ef25f2231";

const kokoroVoiceFile = (id: string, sha256: string): TtsCatalogFile => ({
  repo: KOKORO_REPO,
  revision: KOKORO_REVISION,
  remotePath: `voices/${id}.bin`,
  localFilename: `kokoro-${id}.bin`,
  size: 522_240,
  sha256,
});

const KOKORO_VOICE_FILES: Readonly<Record<string, TtsCatalogFile>> = {
  af_heart: kokoroVoiceFile(
    "af_heart",
    "d583ccff3cdca2f7fae535cb998ac07e9fcb90f09737b9a41fa2734ec44a8f0b",
  ),
  af_bella: kokoroVoiceFile(
    "af_bella",
    "f69d836209b78eb8c66e75e3cda491e26ea838a3674257e9d4e5703cbaf55c8b",
  ),
  af_nova: kokoroVoiceFile(
    "af_nova",
    "18778272caa0d0eebaea251c35fd635f038434f9eee5e691d02a174bd328414f",
  ),
  af_sky: kokoroVoiceFile(
    "af_sky",
    "4435255c9744f3f31659e0d714ab7689bf65d9e77ec1cce060f083912614f0b9",
  ),
  am_adam: kokoroVoiceFile(
    "am_adam",
    "162b035ed91cfc48b6046982184c645f72edcdd1b82843347f605d7bf7b15716",
  ),
  am_michael: kokoroVoiceFile(
    "am_michael",
    "1d1f21dd8da39c30705cd4c75d039d265e9bc4a2a93ed09bc9e1b1225eb95ba1",
  ),
  bf_emma: kokoroVoiceFile(
    "bf_emma",
    "669fe0647f9dd04fcab92f1439a40eeb4c8b4ab1f82e4996fe3d918ce4a63b73",
  ),
  bm_george: kokoroVoiceFile(
    "bm_george",
    "c4b235a4c1f2cd3b939fed08b899ce9385638b763f7b73a59616c4fc9bd6c9bc",
  ),
};

const KOKORO_VOICES: readonly TtsVoicePreset[] = [
  { id: "af_heart", name: "Heart", accent: "US English", gender: "female", engine: "kokoro-onnx" },
  { id: "af_bella", name: "Bella", accent: "US English", gender: "female", engine: "kokoro-onnx" },
  { id: "af_nova", name: "Nova", accent: "US English", gender: "female", engine: "kokoro-onnx" },
  { id: "af_sky", name: "Sky", accent: "US English", gender: "female", engine: "kokoro-onnx" },
  { id: "am_adam", name: "Adam", accent: "US English", gender: "male", engine: "kokoro-onnx" },
  {
    id: "am_michael",
    name: "Michael",
    accent: "US English",
    gender: "male",
    engine: "kokoro-onnx",
  },
  { id: "bf_emma", name: "Emma", accent: "UK English", gender: "female", engine: "kokoro-onnx" },
  { id: "bm_george", name: "George", accent: "UK English", gender: "male", engine: "kokoro-onnx" },
];

const KITTEN_REPO = "KittenML/kitten-tts-nano-0.2";
const KITTEN_REVISION = "9c81564aa56c6fb79f83780e87099357b88d6617";

const KITTEN_VOICES: readonly TtsVoicePreset[] = [
  {
    id: "expr-voice-2-f",
    name: "Kitten Clara",
    accent: "US English",
    gender: "female",
    engine: "kitten-onnx",
  },
  {
    id: "expr-voice-3-f",
    name: "Kitten Nora",
    accent: "US English",
    gender: "female",
    engine: "kitten-onnx",
  },
  {
    id: "expr-voice-4-f",
    name: "Kitten Maya",
    accent: "US English",
    gender: "female",
    engine: "kitten-onnx",
  },
  {
    id: "expr-voice-5-f",
    name: "Kitten Aria",
    accent: "US English",
    gender: "female",
    engine: "kitten-onnx",
  },
  {
    id: "expr-voice-2-m",
    name: "Kitten Leo",
    accent: "US English",
    gender: "male",
    engine: "kitten-onnx",
  },
  {
    id: "expr-voice-3-m",
    name: "Kitten Owen",
    accent: "US English",
    gender: "male",
    engine: "kitten-onnx",
  },
  {
    id: "expr-voice-4-m",
    name: "Kitten Eli",
    accent: "US English",
    gender: "male",
    engine: "kitten-onnx",
  },
  {
    id: "expr-voice-5-m",
    name: "Kitten Sam",
    accent: "US English",
    gender: "male",
    engine: "kitten-onnx",
  },
];

const CHATTERBOX_NANO_VOICES: readonly TtsVoicePreset[] = [
  {
    id: "chatterbox:default",
    name: "Chatterbox Default",
    accent: "US English",
    gender: "neutral",
    engine: "chatterbox-nano-mlx",
  },
];

const QWEN3_VOICES: readonly TtsVoicePreset[] = [
  {
    id: "Vivian",
    name: "Qwen Vivian",
    accent: "US English",
    gender: "female",
    engine: "qwen3-tts-mlx",
  },
];

const SYSTEM_VOICES: readonly TtsVoicePreset[] = [
  {
    id: "system:Samantha",
    name: "Samantha (System)",
    accent: "US English",
    gender: "female",
    engine: "system",
  },
  {
    id: "system:Alex",
    name: "Alex (System)",
    accent: "US English",
    gender: "male",
    engine: "system",
  },
  {
    id: "system:default",
    name: "OS Default",
    accent: "System",
    gender: "neutral",
    engine: "system",
  },
];

export const SYSTEM_TTS_MODEL_ID = "system/native";

export const TTS_MODELS: readonly TtsModelDefinition[] = [
  {
    id: DEFAULT_TTS_MODEL_ID,
    name: "Kokoro 82M (Q8F16)",
    description:
      "Best-in-class natural local neural TTS (~86 MB weights, ~377 MB peak RSS on Apple Silicon).",
    engine: "kokoro-onnx",
    size: 86_033_585 + 522_240,
    // Measured peak, not steady state: the coordinator reserves against what the process peaks at.
    estimatedRssMb: 377,
    recommended: true,
    modelFile: {
      repo: KOKORO_REPO,
      revision: KOKORO_REVISION,
      remotePath: "onnx/model_q8f16.onnx",
      localFilename: "kokoro-82m-v1.0-q8f16.onnx",
      size: 86_033_585,
      sha256: "04c658aec1b6008857c2ad10f8c589d4180d0ec427e7e6118ceb487e215c3cd0",
    },
    voiceFiles: KOKORO_VOICE_FILES,
    voices: KOKORO_VOICES,
  },
  {
    id: "onnx-community/Kokoro-82M-v1.0-ONNX:q8",
    name: "Kokoro 82M (INT8)",
    description: "Full 8-bit quantized Kokoro (~92 MB weights) for broad CPU compatibility.",
    engine: "kokoro-onnx",
    size: 92_361_116 + 522_240,
    estimatedRssMb: 205,
    recommended: false,
    modelFile: {
      repo: KOKORO_REPO,
      revision: KOKORO_REVISION,
      remotePath: "onnx/model_quantized.onnx",
      localFilename: "kokoro-82m-v1.0-q8.onnx",
      size: 92_361_116,
      sha256: "fbae9257e1e05ffc727e951ef9b9c98418e6d79f1c9b6b13bd59f5c9028a1478",
    },
    voiceFiles: KOKORO_VOICE_FILES,
    voices: KOKORO_VOICES,
  },
  {
    id: "KittenML/kitten-tts-nano-0.2",
    name: "KittenTTS Nano 0.2",
    description:
      "Ultra-lightweight 15M neural TTS (~24 MB weights, ~95 MB RSS) for concurrent STT + TTS under 1 GB.",
    engine: "kitten-onnx",
    size: 23_804_156 + 10_294,
    estimatedRssMb: 95,
    recommended: true,
    modelFile: {
      repo: KITTEN_REPO,
      revision: KITTEN_REVISION,
      remotePath: "kitten_tts_nano_v0_2.onnx",
      localFilename: "kitten-tts-nano-0.2.onnx",
      size: 23_804_156,
      sha256: "42fa8809db319cd7c4c83b3c501e2313bf90edf610235291cad605e4adcb242d",
    },
    sharedVoicePack: {
      repo: KITTEN_REPO,
      revision: KITTEN_REVISION,
      remotePath: "voices.npz",
      localFilename: "kitten-tts-nano-0.2-voices.npz",
      size: 10_294,
      sha256: "77258f1fa40dc0801ce69acda1e9d7461c4bcec5af28e73c1880f0fb4e91882e",
    },
    voices: KITTEN_VOICES,
  },
  {
    id: "ResembleAI/chatterbox-nano-mlx",
    name: "Chatterbox Nano 110M (MLX)",
    description:
      "Expressive neural TTS driven by Tess's plain-language direction. The MLX runtime downloads about 1.94 GB of weights and measured about 2.24 GiB peak RSS, so it is an explicit opt-in rather than a small-budget default.",
    engine: "chatterbox-nano-mlx",
    size: 1_942_120_528,
    estimatedRssMb: 2_294,
    recommended: false,
    voices: CHATTERBOX_NANO_VOICES,
  },
  {
    id: "mlx-community/Qwen3-TTS-12Hz-0.6B-CustomVoice-8bit",
    name: "Qwen3-TTS 0.6B CustomVoice (MLX 8-bit)",
    description:
      "Instruction-following neural TTS comparison candidate. The MLX runtime downloads about 1.97 GB of weights and measured about 1.36 GiB peak RSS, so it is an explicit opt-in rather than a small-budget default.",
    engine: "qwen3-tts-mlx",
    size: 1_973_575_388,
    estimatedRssMb: 1_392,
    recommended: false,
    voices: QWEN3_VOICES,
  },
  {
    id: SYSTEM_TTS_MODEL_ID,
    name: "System Voice (Zero-RAM)",
    description:
      "Uses macOS native speech synthesis or browser Web Speech with zero model download or persistent RAM.",
    engine: "system",
    size: 0,
    estimatedRssMb: 0,
    recommended: false,
    voices: SYSTEM_VOICES,
  },
];

export const getTtsModel = (modelId: string): TtsModelDefinition | undefined =>
  TTS_MODELS.find((model) => model.id === modelId);

export const resolveTtsVoiceId = (model: TtsModelDefinition, requestedVoiceId?: string): string => {
  if (requestedVoiceId && model.voices.some((voice) => voice.id === requestedVoiceId)) {
    return requestedVoiceId;
  }
  return model.voices[0]?.id ?? DEFAULT_TTS_VOICE_ID;
};

export const isExternalMlxTtsEngine = (engine: TtsEngineKind): boolean =>
  engine === "chatterbox-nano-mlx" || engine === "qwen3-tts-mlx";
