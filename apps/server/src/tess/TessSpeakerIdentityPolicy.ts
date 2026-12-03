import {
  type TessVoiceConfirmationResult,
  type TessVoiceHeard,
  type TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

export interface TessSpeakerIdentityCheckInput {
  readonly confirmationId: TrimmedNonEmptyString;
  readonly actionFingerprint: TrimmedNonEmptyString;
  readonly heard: TessVoiceHeard;
}

/**
 * Plug-in point for the owner speaker module. The runtime supplies the yes/no it heard; an
 * installed policy may compare that utterance with the owner voice and must return `unavailable`
 * rather than throwing when it cannot prove a match either way.
 */
export class TessSpeakerIdentityPolicy extends Context.Service<
  TessSpeakerIdentityPolicy,
  {
    readonly evaluate: (
      input: TessSpeakerIdentityCheckInput,
    ) => Effect.Effect<TessVoiceConfirmationResult>;
  }
>()("t3/tess/TessSpeakerIdentityPolicy") {}
