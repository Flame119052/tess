import {
  AuthOrchestrationOperateScope,
  VOICE_PROFILE_EVENTS_PATH,
  VoiceProfileEvent,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { eventStreamResponse } from "../eventStreamResponse.ts";
import * as VoiceProfileService from "./VoiceProfileService.ts";

const encodeEvent = Schema.encodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(VoiceProfileEvent)),
);

const refusal = (status: number, error: string) =>
  HttpServerResponse.jsonUnsafe({ error }, { status, headers: { "cache-control": "no-store" } });

const admit = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const session = yield* auth.authenticateHttpRequest(request).pipe(Effect.option);
  if (Option.isNone(session)) return refusal(401, "unauthorized");
  if (!session.value.scopes.includes(AuthOrchestrationOperateScope))
    return refusal(403, "scope_required");
  return null;
});

export const voiceProfileEventsRouteLayer = HttpRouter.add(
  "GET",
  VOICE_PROFILE_EVENTS_PATH,
  Effect.gen(function* () {
    const refused = yield* admit;
    if (refused) return refused;
    const profiles = yield* VoiceProfileService.VoiceProfileService;
    return eventStreamResponse(profiles.events, encodeEvent);
  }),
);
