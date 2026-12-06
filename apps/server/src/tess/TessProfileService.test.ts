import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as ServerConfig from "../config.ts";
import * as TessKernel from "./TessKernelService.ts";
import * as TessProfileService from "./TessProfileService.ts";

const layerTest = TessProfileService.layer.pipe(
  Layer.provide(TessKernel.layer),
  Layer.provide(ServerConfig.layerTest(".", { prefix: "t3-tess-profile-" })),
  Layer.provide(NodeServices.layer),
);

const withProfile = <A, E>(
  body: (service: TessProfileService.TessProfileService["Service"]) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const service = yield* TessProfileService.TessProfileService;
    return yield* body(service);
  }).pipe(Effect.provide(layerTest), Effect.scoped);

it.effect("views, edits, learns from explicit memory and corrections, and resets locally", () =>
  withProfile((profiles) =>
    Effect.gen(function* () {
      const initial = yield* profiles.get;
      expect(initial.profile.preferredAnswerLength).toBeNull();
      const learned = yield* profiles.learn({
        input: "Remember that I prefer short answers and I call the study app Lira.",
      });
      expect(learned?.profile.preferredAnswerLength).toBe("short");
      expect(learned?.profile.names["study app"]).toBe("Lira");
      expect(learned?.profile.vocabulary).toContain("Lira");
      const corrected = yield* profiles.learn({ input: "No, I meant Lira's control center." });
      expect(corrected?.profile.vocabulary).toContain("Lira's control center");
      const updated = yield* profiles.update({
        tone: "direct",
        likes: ["plain language"],
        vocabulary: [],
      });
      expect(updated.profile.tone).toBe("direct");
      expect(updated.profile.vocabulary).toEqual([]);
      expect(updated.profile.likes).toEqual(["plain language"]);
      const reset = yield* profiles.reset;
      expect(reset.profile.tone).toBeNull();
      expect(reset.profile.names).toEqual({});
      expect(reset.revision).toBeGreaterThan(initial.revision);
    }),
  ),
);

it.effect("rejects secret-shaped profile fields", () =>
  withProfile((profiles) =>
    Effect.gen(function* () {
      const result = yield* profiles
        .update({ tone: "direct", likes: ["apiKey=super-secret-value"] })
        .pipe(Effect.result);
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) expect(result.failure.code).toBe("secret_detected");
    }),
  ),
);
