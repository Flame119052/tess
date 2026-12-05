import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/**
 * The voice engine is the lab's always-on capture loop, spawned as a child process by the server.
 * Unlike the STT and TTS workers it owns the microphone, playback and speaker identity, so its
 * lifecycle is supervised rather than loaded on demand.
 */

/** Process the supervisor owns. The grader is separate so one can fail without the other. */
export const TessVoiceEngineProcessRole = Schema.Literals(["engine", "grader"]);
export type TessVoiceEngineProcessRole = typeof TessVoiceEngineProcessRole.Type;

export const TessVoiceEngineState = Schema.Literals(["stopped", "starting", "running", "crashed"]);
export type TessVoiceEngineState = typeof TessVoiceEngineState.Type;

/** Where the supervisor found the code it runs, which is what the owner needs to read on failure. */
export const TessVoiceEngineSource = Schema.Literals(["bundled", "override", "missing"]);
export type TessVoiceEngineSource = typeof TessVoiceEngineSource.Type;

export const TessVoiceEngineHeartbeatState = Schema.Literals(["live", "stale", "absent"]);
export type TessVoiceEngineHeartbeatState = typeof TessVoiceEngineHeartbeatState.Type;

export const TessVoiceEngineProcessStatus = Schema.Struct({
  role: TessVoiceEngineProcessRole,
  state: TessVoiceEngineState,
  /** One line for the owner: why it stopped, crashed, or refused to start. */
  detail: Schema.NullOr(Schema.String),
  pid: Schema.NullOr(Schema.Int.check(Schema.isGreaterThan(0))),
  startedAt: Schema.NullOr(Schema.String),
  restarts: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  /** Covered by the exponential backoff cap; `crashed` means the cap ran out. */
  exitCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  rssBytes: Schema.Finite,
  peakRssBytes: Schema.Finite,
  /** `absent` until the engine prints its heartbeat line; it is optional on both sides. */
  heartbeat: TessVoiceEngineHeartbeatState,
  heartbeatAgeMs: Schema.NullOr(Schema.Finite),
  /** The loopback URL the engine announces for kernel erasure, once it binds one. */
  eraseUrl: Schema.NullOr(Schema.String),
});
export type TessVoiceEngineProcessStatus = typeof TessVoiceEngineProcessStatus.Type;

export const EnvironmentVoiceEngineStatus = Schema.Struct({
  /** The owner's toggle. When false the supervisor keeps both processes stopped. */
  enabled: Schema.Boolean,
  source: TessVoiceEngineSource,
  processes: Schema.Array(TessVoiceEngineProcessStatus),
  /** What the RAM cap allows the whole voice side, and what this sidecar measures now. */
  budgetBytes: Schema.Finite,
  sidecarRssBytes: Schema.Finite,
  overBudget: Schema.Boolean,
  /** A configured dev override is only honoured by a dev server; packaged builds use the bundle. */
  overrideAllowed: Schema.Boolean,
});
export type EnvironmentVoiceEngineStatus = typeof EnvironmentVoiceEngineStatus.Type;

export const DEFAULT_TESS_VOICE_ENGINE_ENABLED = false;

export const DEFAULT_TESS_VOICE_ENGINE_ENTRYPOINT_FIELD = Schema.String.check(
  Schema.isMaxLength(4_096),
).pipe(Schema.withDecodingDefault(Effect.succeed("")));

export const DEFAULT_TESS_VOICE_ENGINE_ENABLED_FIELD = Schema.Boolean.pipe(
  Schema.withDecodingDefault(Effect.succeed(DEFAULT_TESS_VOICE_ENGINE_ENABLED)),
);
