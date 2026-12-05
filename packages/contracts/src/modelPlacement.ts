import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

/** Where a heavy Tess model role should execute when this machine is her active host. */
export const TessModelPlacementMode = Schema.Literals(["local", "auto", "host"]);
export type TessModelPlacementMode = typeof TessModelPlacementMode.Type;

export const TessModelPlacementRule = Schema.Struct({
  mode: TessModelPlacementMode.pipe(Schema.withDecodingDefault(Effect.succeed("local" as const))),
  hostId: Schema.NullOr(TrimmedNonEmptyString.check(Schema.isMaxLength(160))).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
});
export type TessModelPlacementRule = typeof TessModelPlacementRule.Type;

const DEFAULT_TESS_MODEL_PLACEMENT_RULE: TessModelPlacementRule = {
  mode: "local",
  hostId: null,
};

/**
 * Execution placement is intentionally separate from model choice. Voice-front-end roles are not
 * represented here because echo cancellation, VAD, name detection, and STT stay beside the microphone.
 */
export const TessModelPlacementSettings = Schema.Struct({
  mind: TessModelPlacementRule.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_TESS_MODEL_PLACEMENT_RULE)),
  ),
  tts: TessModelPlacementRule.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_TESS_MODEL_PLACEMENT_RULE)),
  ),
});
export type TessModelPlacementSettings = typeof TessModelPlacementSettings.Type;

export const DEFAULT_TESS_MODEL_PLACEMENT_SETTINGS: TessModelPlacementSettings = {
  mind: DEFAULT_TESS_MODEL_PLACEMENT_RULE,
  tts: DEFAULT_TESS_MODEL_PLACEMENT_RULE,
};

export const TessModelPlacementRulePatch = Schema.Struct({
  mode: Schema.optionalKey(TessModelPlacementMode),
  hostId: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString.check(Schema.isMaxLength(160)))),
});
export type TessModelPlacementRulePatch = typeof TessModelPlacementRulePatch.Type;

export const TessModelPlacementSettingsPatch = Schema.Struct({
  mind: Schema.optionalKey(TessModelPlacementRulePatch),
  tts: Schema.optionalKey(TessModelPlacementRulePatch),
});
export type TessModelPlacementSettingsPatch = typeof TessModelPlacementSettingsPatch.Type;
