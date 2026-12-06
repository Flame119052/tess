import {
  AuthOrchestrationOperateScope,
  AuthTessVoiceScope,
  TESS_MIND_APPRAISE_PATH,
  TESS_MIND_CONTEXT_PREVIEW_PATH,
  TESS_MIND_PREWARM_PATH,
  TESS_MIND_VOICE_BUDGET_PATH,
  TESS_MIND_DREAM_PATH,
  TESS_MIND_EVENTS_PATH,
  TESS_MIND_EXPRESSIVENESS_PATH,
  TESS_MIND_GRAPH_PATH,
  TESS_MIND_PERSONA_PATH,
  TESS_MIND_REVIEW_DECISION_PATH,
  TESS_MIND_REVIEWS_PATH,
  TESS_MIND_ROLES_PATH,
  TESS_MIND_SEARCH_PATH,
  TESS_MIND_SETTINGS_PATH,
  TESS_MIND_LOCAL_MODELS_PATH,
  TESS_MIND_SCENE_DECISIONS_PATH,
  TESS_MIND_SCENE_THRESHOLDS_PATH,
  TESS_MIND_SCENE_TOLERANCE_PATH,
  TESS_MIND_SKILL_RETIRE_PATH,
  TESS_MIND_SKILLS_PATH,
  TESS_MIND_TRAIT_DECISION_PATH,
  TESS_MIND_TRAITS_PATH,
  TESS_MIND_VOICE_AFFECT_PATH,
  TESS_MIND_WEEKLY_PATH,
  TessMindAppraiseRequest,
  TessMindContextPreviewRequest,
  TessMindPrewarmRequest,
  TessMindDreamRequest,
  TessMindEvent,
  TessMindExpressivenessRequest,
  TessMindGraphRequest,
  TessMindReviewDecisionRequest,
  TessMindRolesUpdateRequest,
  TessMindSearchRequest,
  TessMindSettingsUpdateRequest,
  TessSceneDecisionRecordRequest,
  TessMindSkillRetireRequest,
  TessMindTraitDecisionRequest,
  TessMindVoiceAffectRequest,
  type TessMindErrorCode,
} from "@t3tools/contracts";
import type { MemorySubject, MindStores } from "@t3tools/tess-kernel";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import { eventStreamResponse } from "../../eventStreamResponse.ts";
import { TessMindError, TessMindService } from "./TessMindService.ts";

const MAX_BODY_BYTES = 32 * 1024;
const NO_STORE = { "cache-control": "no-store" } as const;
const STATUS: Readonly<Record<TessMindErrorCode, number>> = {
  not_found: 404,
  conflict: 409,
  invalid: 400,
  unavailable: 503,
  disabled: 409,
};

const refusal = (status: number, error: string, detail?: string) =>
  HttpServerResponse.jsonUnsafe(
    { error, ...(detail ? { detail } : {}) },
    { status, headers: NO_STORE },
  );
const ok = (body: unknown) => HttpServerResponse.jsonUnsafe(body, { headers: NO_STORE });
const fromError = (error: TessMindError) => refusal(STATUS[error.code], error.code, error.detail);

const voiceEndpoints = new Set<HttpRouter.PathInput>([
  TESS_MIND_PREWARM_PATH,
  TESS_MIND_VOICE_BUDGET_PATH,
  TESS_MIND_VOICE_AFFECT_PATH,
  TESS_MIND_SCENE_DECISIONS_PATH,
  TESS_MIND_SCENE_THRESHOLDS_PATH,
  TESS_MIND_SCENE_TOLERANCE_PATH,
]);

const admit = Effect.fn("TessMindHttp.admit")(function* (allowVoice = false) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const session = yield* auth.authenticateHttpRequest(request).pipe(Effect.option);
  if (Option.isNone(session)) return refusal(401, "unauthorized");
  if (
    !session.value.scopes.includes(AuthOrchestrationOperateScope) &&
    !(allowVoice && session.value.scopes.includes(AuthTessVoiceScope))
  )
    return refusal(403, "scope_required");
  return null;
});

const readBody = Effect.fn("TessMindHttp.readBody")(function* <A>(
  schema: Schema.Codec<A, unknown>,
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (Number(request.headers["content-length"] ?? "0") > MAX_BODY_BYTES) return undefined;
  const json = yield* request.json.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(MAX_BODY_BYTES)),
    Effect.option,
  );
  if (Option.isNone(json)) return undefined;
  return yield* Schema.decodeEffect(schema)(json.value).pipe(
    Effect.option,
    Effect.map(Option.getOrUndefined),
  );
});

/** One authenticated route: admit, decode, run, and map typed refusals to status codes. */
const route = <A>(
  method: "GET" | "POST",
  path: HttpRouter.PathInput,
  schema: Schema.Codec<A, unknown> | null,
  handler: (
    body: A,
    mind: TessMindService["Service"],
    url: URL,
  ) => Effect.Effect<unknown, TessMindError>,
) =>
  HttpRouter.add(
    method,
    path,
    Effect.gen(function* () {
      const refused = yield* admit(voiceEndpoints.has(path));
      if (refused) return refused;
      const request = yield* HttpServerRequest.HttpServerRequest;
      const body = schema ? yield* readBody(schema) : (undefined as A);
      if (schema && body === undefined) return refusal(400, "invalid");
      const mind = yield* TessMindService;
      const url = new URL(request.url, "http://localhost");
      return yield* handler(body as A, mind, url).pipe(
        Effect.map(ok),
        Effect.catchTags({ TessMindError: (error) => Effect.succeed(fromError(error)) }),
      );
    }),
  );

/** Runs a store operation whose thrown message should become a typed conflict, not a 503. */
const attempt = <A>(mind: TessMindService["Service"], op: (stores: MindStores) => A) =>
  mind
    .run((stores) => {
      try {
        return { ok: true as const, value: op(stores) };
      } catch (error) {
        return {
          ok: false as const,
          detail: error instanceof Error ? error.message : String(error),
        };
      }
    })
    .pipe(
      Effect.flatMap((r) =>
        r.ok
          ? Effect.succeed(r.value)
          : Effect.fail(
              new TessMindError({
                code: /not found/i.test(r.detail) ? "not_found" : "conflict",
                detail: r.detail,
              }),
            ),
      ),
    );

const subjectParam = (url: URL): MemorySubject => {
  const s = url.searchParams.get("subject") ?? "owner";
  return /^(owner|unknown|guest:[^\s:]+)$/.test(s) ? (s as MemorySubject) : "owner";
};

const encodeEvent = Schema.encodeEffect(Schema.fromJsonString(Schema.toCodecJson(TessMindEvent)));

export const layer = Layer.mergeAll(
  route("GET", TESS_MIND_ROLES_PATH, null, (_, mind) => mind.roles),
  route("POST", TESS_MIND_ROLES_PATH, TessMindRolesUpdateRequest, (body, mind) =>
    mind.setRoles(body.roles, body.expectedRevision),
  ),
  route("GET", TESS_MIND_REVIEWS_PATH, null, (_, mind, url) =>
    mind.run((s) => ({
      entries: s.reviews.list({
        ...(url.searchParams.get("status")
          ? { status: url.searchParams.get("status") as never }
          : {}),
        limit: 200,
      }),
    })),
  ),
  route("POST", TESS_MIND_REVIEW_DECISION_PATH, TessMindReviewDecisionRequest, (body, mind) =>
    attempt(mind, (s) =>
      s.reviews.decide({
        id: body.id,
        decision: body.decision,
        expectedRevision: body.expectedRevision,
        ...(body.reason ? { reason: body.reason } : {}),
      }),
    ).pipe(Effect.tap((entry) => mind.publish({ type: "review_changed", entry }))),
  ),
  route("GET", TESS_MIND_TRAITS_PATH, null, (_, mind, url) =>
    mind.run((s) => ({
      traits: s.owner.list(subjectParam(url), {
        includeRetired: url.searchParams.get("all") === "1",
      }),
    })),
  ),
  route("POST", TESS_MIND_TRAIT_DECISION_PATH, TessMindTraitDecisionRequest, (body, mind) =>
    attempt(mind, (s) => {
      if (!s.owner.get(body.id)) throw new Error("Trait not found.");
      return s.owner.setStatus(
        body.id,
        body.decision === "confirm" ? "confirmed" : "rejected",
        body.expectedRevision,
      );
    }).pipe(Effect.tap((trait) => mind.publish({ type: "trait_changed", trait }))),
  ),
  route("POST", TESS_MIND_GRAPH_PATH, TessMindGraphRequest, (body, mind) =>
    mind.run((s) => {
      if (!body.entity) return { entities: s.graph.entities("owner"), facts: [] };
      const resolved = s.graph.resolve(body.entity, "owner");
      const entity =
        s.graph.entity(body.entity) ?? (resolved.status === "resolved" ? resolved.entity : null);
      if (!entity)
        return { entities: resolved.status === "ambiguous" ? resolved.candidates : [], facts: [] };
      return {
        entities: [entity],
        facts: s.graph.factsAbout(entity.id, { includeHistory: body.includeHistory === true }),
      };
    }),
  ),
  route("GET", TESS_MIND_SKILLS_PATH, null, (_, mind) =>
    mind.run((s) => ({
      skills: s.skills.list("owner").map(({ evidence: _e, subject: _s, ...skill }) => skill),
    })),
  ),
  route("POST", TESS_MIND_SKILL_RETIRE_PATH, TessMindSkillRetireRequest, (body, mind) =>
    attempt(mind, (s) => {
      if (!s.skills.get(body.id)) throw new Error("Skill not found.");
      s.skills.retire(body.id);
      return { retired: body.id };
    }),
  ),
  route("GET", TESS_MIND_PERSONA_PATH, null, (_, mind) => mind.persona),
  route("POST", TESS_MIND_APPRAISE_PATH, TessMindAppraiseRequest, (body, mind) =>
    mind
      .run((s) => s.persona.appraise(body.event, body.reason))
      .pipe(
        Effect.flatMap(() => mind.persona),
        Effect.tap((persona) => mind.publish({ type: "persona_changed", persona })),
      ),
  ),
  route("POST", TESS_MIND_EXPRESSIVENESS_PATH, TessMindExpressivenessRequest, (body, mind) =>
    mind
      .run((s) => {
        const before = s.persona.expressiveness;
        s.persona.setExpressiveness(body.value);
        s.reviews.record({
          system: "persona",
          refId: `expressiveness:${before}`,
          summary: `Expressiveness ${before} → ${body.value}`,
          before: String(before),
          after: String(body.value),
          evidence: [],
          actor: "owner",
          status: "applied",
        });
      })
      .pipe(Effect.flatMap(() => mind.persona)),
  ),
  route("POST", TESS_MIND_VOICE_AFFECT_PATH, TessMindVoiceAffectRequest, (body, mind) =>
    mind.voiceAffect({
      subject: body.subject as MemorySubject,
      features: body.features,
      senseVoiceEmotion: body.senseVoiceEmotion ?? null,
      quarantined: body.quarantined === true,
    }),
  ),
  route("POST", TESS_MIND_SEARCH_PATH, TessMindSearchRequest, (body, mind) =>
    mind.search({
      query: body.query,
      subject: "owner",
      ...(body.limit ? { limit: body.limit } : {}),
    }),
  ),
  route("POST", TESS_MIND_CONTEXT_PREVIEW_PATH, TessMindContextPreviewRequest, (body, mind) =>
    mind.contextPreview({
      input: body.input,
      mode: body.mode,
      subject: (body.subject ?? "owner") as MemorySubject,
      sessionStart: body.sessionStart ?? false,
    }),
  ),
  route("POST", TESS_MIND_SCENE_DECISIONS_PATH, TessSceneDecisionRecordRequest, (body, mind) =>
    mind.recordSceneDecision({
      momentId: body.moment_id,
      sceneState: body.scene_state,
      decision: body.decision,
      reaction: body.reaction,
      ...(body.topic !== undefined ? { topic: body.topic } : {}),
      ...(body.app !== undefined ? { app: body.app } : {}),
      ...(body.time !== undefined ? { time: body.time } : {}),
    }),
  ),
  route("POST", TESS_MIND_PREWARM_PATH, TessMindPrewarmRequest, (body, mind) =>
    mind.prewarmContext({ text: body.text }),
  ),
  route("GET", TESS_MIND_VOICE_BUDGET_PATH, null, (_, mind) => mind.voiceBudget),
  route("GET", TESS_MIND_SCENE_THRESHOLDS_PATH, null, (_, mind) => mind.sceneThresholds),
  route("GET", TESS_MIND_SCENE_TOLERANCE_PATH, null, (_, mind, url) => {
    const sceneState = url.searchParams.get("scene_state") ?? "owner_alone";
    if (!["owner_alone", "others_present", "on_call"].includes(sceneState)) {
      return Effect.fail(new TessMindError({ code: "invalid", detail: "unknown scene_state" }));
    }
    return mind.sceneTolerance({
      sceneState: sceneState as "owner_alone" | "others_present" | "on_call",
    });
  }),
  route("GET", TESS_MIND_LOCAL_MODELS_PATH, null, (_, mind) => mind.localModelOptions),
  route("GET", TESS_MIND_SETTINGS_PATH, null, (_, mind) => mind.settings),
  route("POST", TESS_MIND_SETTINGS_PATH, TessMindSettingsUpdateRequest, (body, mind) =>
    mind.updateSettings({
      ...(body.contextPolicy !== undefined ? { contextPolicy: body.contextPolicy } : {}),
      ...(body.retrieval !== undefined ? { retrieval: body.retrieval } : {}),
      ...(body.selection !== undefined ? { selection: body.selection } : {}),
      ...(body.dreamPrompt !== undefined ? { dreamPrompt: body.dreamPrompt } : {}),
      ...(body.reset ? { reset: true } : {}),
      expectedRevision: body.expectedRevision,
    }),
  ),
  route("POST", TESS_MIND_DREAM_PATH, TessMindDreamRequest, (body, mind) =>
    mind.dream({ force: body.force === true }),
  ),
  route("GET", TESS_MIND_WEEKLY_PATH, null, (_, mind) => mind.weekly),
  HttpRouter.add(
    "GET",
    TESS_MIND_EVENTS_PATH,
    Effect.gen(function* () {
      const refused = yield* admit();
      if (refused) return refused;
      const mind = yield* TessMindService;
      return eventStreamResponse(mind.events, encodeEvent);
    }),
  ),
);
