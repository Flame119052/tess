import { it } from "@effect/vitest";
import { expect } from "vite-plus/test";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as VoiceProfileService from "../speech/VoiceProfileService.ts";
import * as TessSpeakerIdentityPolicy from "./TessSpeakerIdentityPolicy.ts";

const policyLayer = (latest: {
  readonly speakerMatch: "matched" | "mismatched" | "unavailable";
  readonly speakerProfileId: string | null;
  readonly observedAt: string | null;
}) =>
  TessSpeakerIdentityPolicy.layerFromVoiceProfiles.pipe(
    Layer.provide(
      Layer.mock(VoiceProfileService.VoiceProfileService)({
        latestSpeakerMatch: Effect.succeed({
          speakerMatch: latest.speakerMatch,
          speakerProfileId: latest.speakerProfileId,
          memorySubject: latest.speakerMatch === "matched" ? "owner" : "unknown",
          score: null,
          observedAt: latest.observedAt,
          reason: null,
        }),
      }),
    ),
  );

const evaluateWith = (latest: Parameters<typeof policyLayer>[0]) =>
  Effect.gen(function* () {
    const policy = yield* TessSpeakerIdentityPolicy.TessSpeakerIdentityPolicy;
    return yield* policy.evaluate({
      confirmationId: "confirm_test",
      actionFingerprint: "fingerprint",
      heard: "yes",
    });
  }).pipe(Effect.provide(policyLayer(latest)));

it.effect("reports a fresh owner voice match and profile id without deciding confirmation", () =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const result = yield* evaluateWith({
      speakerMatch: "matched",
      speakerProfileId: "vp_1",
      observedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
    });
    expect(result).toEqual({ heard: "yes", speakerMatch: "matched", speakerProfileId: "vp_1" });
  }),
);

it.effect("reports unavailable for stale or missing speaker evidence", () =>
  Effect.gen(function* () {
    const missing = yield* evaluateWith({
      speakerMatch: "unavailable",
      speakerProfileId: null,
      observedAt: null,
    });
    expect(missing).toEqual({ heard: "yes", speakerMatch: "unavailable" });
  }),
);
