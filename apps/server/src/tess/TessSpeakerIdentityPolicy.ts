import { type TessVoiceConfirmationResult, type TessVoiceHeard } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as VoiceProfileService from "../speech/VoiceProfileService.ts";

export interface TessSpeakerIdentityCheckInput {
  readonly confirmationId: string;
  readonly actionFingerprint: string;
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

const SPEAKER_CONFIRMATION_OBSERVATION_MAX_AGE_MS = 15_000;

/** Reports voice-profile evidence only. It never chooses tap, face, Touch ID, or approval. */
export const layerFromVoiceProfiles = Layer.effect(
  TessSpeakerIdentityPolicy,
  Effect.gen(function* () {
    const profiles = yield* VoiceProfileService.VoiceProfileService;
    const clock = yield* Clock.Clock;
    return TessSpeakerIdentityPolicy.of({
      evaluate: (input) =>
        profiles.latestSpeakerMatch.pipe(
          Effect.map((latest) => {
            const observedAtMs = latest.observedAt === null ? null : Date.parse(latest.observedAt);
            const fresh =
              observedAtMs !== null &&
              Number.isFinite(observedAtMs) &&
              clock.currentTimeMillisUnsafe() - observedAtMs <=
                SPEAKER_CONFIRMATION_OBSERVATION_MAX_AGE_MS;
            if (!fresh || latest.speakerMatch === "unavailable") {
              return { heard: input.heard, speakerMatch: "unavailable" as const };
            }
            return {
              heard: input.heard,
              speakerMatch: latest.speakerMatch,
              ...(latest.speakerProfileId !== null
                ? { speakerProfileId: latest.speakerProfileId }
                : {}),
            };
          }),
          Effect.catch(() =>
            Effect.succeed({ heard: input.heard, speakerMatch: "unavailable" as const }),
          ),
        ),
    });
  }),
);
