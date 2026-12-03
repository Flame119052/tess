import {
  EnvironmentTtsSettingsUpdateRequest,
  EnvironmentTtsSynthesizeRequest,
  type TtsEngineKind,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";

import { getTtsModel, resolveTtsVoiceId } from "./ttsModel.ts";

const decodeSynthesizeRequest = Schema.decodeUnknownSync(EnvironmentTtsSynthesizeRequest);
const decodeSettingsUpdateRequest = Schema.decodeUnknownSync(EnvironmentTtsSettingsUpdateRequest);

it("keeps direction as private optional synthesize input", () => {
  const decoded = decodeSynthesizeRequest({
    text: "Okay. I'm here.",
    direction: "tired but warm, let it sit",
  });
  expect(decoded.direction).toBe("tired but warm, let it sit");
  expect(decoded.text).not.toContain("speak-direction");
});

it("carries direction on/off in TTS settings", () => {
  const decoded = decodeSettingsUpdateRequest({
    directionEnabled: false,
  });
  expect(decoded.directionEnabled).toBe(false);
});

it("exposes Chatterbox and Qwen behind the same model/voice selection contract", () => {
  const chatterbox = getTtsModel("ResembleAI/chatterbox-nano-mlx");
  const qwen = getTtsModel("mlx-community/Qwen3-TTS-12Hz-0.6B-CustomVoice-8bit");
  expect(chatterbox?.engine satisfies TtsEngineKind).toBe("chatterbox-nano-mlx");
  expect(qwen?.engine satisfies TtsEngineKind).toBe("qwen3-tts-mlx");
  expect(resolveTtsVoiceId(chatterbox!)).toBe("chatterbox:default");
  expect(resolveTtsVoiceId(qwen!)).toBe("Vivian");
});
