import {
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  type AuthEnvironmentScope,
  IdentityVerifyInput,
  TESS_CALLER_DEVICES_EVENTS_PATH,
  TESS_CALLER_DEVICES_GRANT_PATH,
  TESS_CALLER_DEVICES_PATH,
  TESS_CALLER_DEVICES_PEER_EXECUTE_PATH,
  TESS_CALLER_DEVICES_REVOKE_PATH,
  TESS_CALLER_DEVICES_STOP_PATH,
  TESS_ENTITY_PEER_DEVICE_EXECUTE_PATH,
  TessCallerDeviceEvent,
  TessCallerDeviceGrantRequest,
  TessCallerDeviceRemoteRequest,
  TessCallerDeviceRevokeRequest,
  TessCallerDeviceStopRequest,
  type TessCallerDeviceError,
} from "@t3tools/contracts";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import { eventStreamResponse } from "../../eventStreamResponse.ts";
import * as IdentityVerification from "../../identity/IdentityVerificationService.ts";
import * as TessToolRegistry from "../TessToolRegistry.ts";
import { policyForRisk, tessActionBinding } from "../TessToolConfirmation.ts";
import * as TessCallerDeviceGrants from "./TessCallerDeviceGrants.ts";

const MAX_OWNER_BODY_BYTES = 16 * 1024;
const MAX_PEER_BODY_BYTES = 96 * 1024;
const NO_STORE = { "cache-control": "no-store" } as const;

const decodeGrant = Schema.decodeUnknownEffect(TessCallerDeviceGrantRequest);
const decodeRevoke = Schema.decodeUnknownEffect(TessCallerDeviceRevokeRequest);
const decodeStop = Schema.decodeUnknownEffect(TessCallerDeviceStopRequest);
const decodeRemote = Schema.decodeUnknownEffect(TessCallerDeviceRemoteRequest);
const decodeVerifyInput = Schema.decodeOption(Schema.fromJsonString(IdentityVerifyInput));
const decodeToolArgs = Schema.decodeOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const encodeEvent = Schema.encodeEffect(Schema.fromJsonString(TessCallerDeviceEvent));
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const refusal = (status: number, error: string, detail?: string) =>
  HttpServerResponse.jsonUnsafe(detail === undefined ? { error } : { error, message: detail }, {
    status,
    headers: NO_STORE,
  });

const deviceRefusal = (error: TessCallerDeviceError) =>
  refusal(error.refusal === "not_linked" ? 409 : 400, error.refusal, error.detail);

/** The owner's own client, signed in with operate scope on this machine. */
const admitOwner = Effect.fn("TessCallerDevicesHttp.admitOwner")(function* (
  additional?: AuthEnvironmentScope,
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const session = yield* auth.authenticateHttpRequest(request).pipe(Effect.option);
  if (Option.isNone(session)) return refusal(401, "unauthorized");
  if (
    !session.value.scopes.includes(AuthOrchestrationOperateScope) ||
    (additional !== undefined && !session.value.scopes.includes(additional))
  )
    return refusal(403, "scope_required");
  return null;
});

/** A linked T3 environment's peer session. Which host it is comes from the signed request. */
const admitPeerFullAccess = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const session = yield* auth.authenticateMcpClient(request).pipe(Effect.option);
  if (Option.isNone(session)) return refusal(401, "unauthorized");
  if (!session.value.peerLink) return refusal(403, "peer_link_required");
  if (session.value.access !== "full-access") return refusal(403, "scope_required");
  return null;
});

const readJson = Effect.fn("TessCallerDevicesHttp.readJson")(function* (maxBytes: number) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (Number(request.headers["content-length"] ?? "0") > maxBytes) return undefined;
  return yield* request.json.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(maxBytes)),
    Effect.option,
    Effect.map(Option.getOrUndefined),
  );
});

const readBody = <A>(
  decode: (input: unknown) => Effect.Effect<A, Schema.SchemaError>,
  maxBytes = MAX_OWNER_BODY_BYTES,
) =>
  readJson(maxBytes).pipe(
    Effect.flatMap((json) =>
      json === undefined ? Effect.undefined : decode(json).pipe(Effect.option),
    ),
    Effect.map((decoded) => (decoded === undefined ? undefined : Option.getOrUndefined(decoded))),
  );

/**
 * Runs one granted operation on this machine. Tools come from this machine's own registry and
 * must declare the device they need, so a host can never name an arbitrary tool. Audio stays on
 * the caller's client: the host never opens this machine's mic or speakers over the peer link.
 */
const makeCallerDeviceRunner = (services: {
  readonly identity: IdentityVerification.IdentityVerificationService["Service"];
  readonly registry: TessToolRegistry.TessToolRegistry["Service"];
}) =>
  Effect.fn("TessCallerDevices.run")(function* (
    request: TessCallerDeviceRemoteRequest,
  ): Effect.fn.Return<TessCallerDeviceGrants.TessCallerDeviceRunResult> {
    switch (request.operation) {
      case "face_verify":
      case "biometric_verify": {
        const input = decodeVerifyInput(request.inputJson);
        // The action the host asks this device to sign must be the action it names.
        if (Option.isNone(input) || input.value.action !== request.action) {
          return { ok: false, failure: "invalid_input", refusal: "invalid_request" };
        }
        const verification = yield* services.identity
          .verify({ ...input.value, preferTouchId: request.operation === "biometric_verify" })
          .pipe(Effect.orElseSucceed(() => null));
        if (verification === null) return { ok: false, failure: "helper_unavailable" };
        return verification.verified
          ? { ok: true, attestation: verification }
          : { ok: false, failure: verification.reason };
      }
      case "screen_observe":
      case "computer_use":
      case "browser_use": {
        const tool = yield* services.registry.get(request.action);
        if (Option.isNone(tool) || tool.value.device?.operation !== request.operation) {
          return {
            ok: false,
            failure: `${request.action} is not a ${request.operation} tool on this machine.`,
            refusal: "tool_not_allowed",
          };
        }
        const args = decodeToolArgs(request.inputJson);
        if (Option.isNone(args)) {
          return { ok: false, failure: "invalid_input", refusal: "invalid_request" };
        }
        const policy = policyForRisk(tool.value.riskLevel);
        if (policy?.confirmation === "owner_presence") {
          const binding = tessActionBinding(request.sessionId, request.action, args.value);
          const reject = {
            ok: false,
            refusal: "confirmation_required",
            failure: "This device needs owner confirmation for the exact action.",
          } as const;
          if (request.confirmedAction !== binding.fingerprint) return reject;

          // A grant and a signature identify the host. Owner presence comes from this device.
          const expected = { action: binding.action, requireFreshMs: 60_000 };
          const proof = request.ownerProof;
          const confirmed =
            proof !== undefined &&
            proof.action === binding.action &&
            policy.challenge === "none" &&
            (yield* services.identity.consumeAttestation(proof, expected));
          if (!confirmed) {
            const summary = tool.value.describeConfirmation?.(args.value) ?? request.action;
            const local = yield* services.identity
              .verify({
                action: binding.action,
                reason: summary,
                displayAction: summary,
                challenge: policy.challenge,
                allowTouchIdFallback: policy.challenge === "none",
              })
              .pipe(Effect.option);
            if (
              Option.isNone(local) ||
              !local.value.verified ||
              !(yield* services.identity.consumeAttestation(local.value, expected))
            )
              return reject;
          }
        }
        const result = yield* tool.value
          .execute(args.value, {
            sessionId: request.sessionId,
            turnId: `caller-${request.executionId}`,
            callId: request.executionId,
          })
          .pipe(
            Effect.catch((error) =>
              encodeJson({ error: error.message }).pipe(
                Effect.orElseSucceed(() => '{"error":"tool failed"}'),
                Effect.map((output) => ({ output, isError: true })),
              ),
            ),
          );
        return { ok: true, outputJson: result.output, toolError: result.isError === true };
      }
      case "voice_input":
      case "tts_output":
        return {
          ok: false,
          refusal: "unsupported_operation",
          failure:
            "Mic and speaker audio stay on the calling client's voice connection; a host cannot open them over a peer link.",
        };
    }
  });

/** Routes for the caller's own owner (grants, live uses, stop) and for a paired host (execute). */
export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const grants = yield* TessCallerDeviceGrants.TessCallerDeviceGrants;
    const run = makeCallerDeviceRunner({
      identity: yield* IdentityVerification.IdentityVerificationService,
      registry: yield* TessToolRegistry.TessToolRegistry,
    });

    const stateRoute = HttpRouter.add(
      "GET",
      TESS_CALLER_DEVICES_PATH,
      Effect.gen(function* () {
        const refused = yield* admitOwner();
        if (refused) return refused;
        return HttpServerResponse.jsonUnsafe(yield* grants.state, { headers: NO_STORE });
      }),
    );

    const grantRoute = HttpRouter.add(
      "POST",
      TESS_CALLER_DEVICES_GRANT_PATH,
      Effect.gen(function* () {
        const refused = yield* admitOwner(AuthAccessWriteScope);
        if (refused) return refused;
        const body = yield* readBody(decodeGrant);
        if (body === undefined) return refusal(400, "invalid_request");
        return yield* grants.grant(body).pipe(
          Effect.map((state) => HttpServerResponse.jsonUnsafe(state, { headers: NO_STORE })),
          Effect.catchTags({
            TessCallerDeviceError: (error) => Effect.succeed(deviceRefusal(error)),
          }),
        );
      }),
    );

    const revokeRoute = HttpRouter.add(
      "POST",
      TESS_CALLER_DEVICES_REVOKE_PATH,
      Effect.gen(function* () {
        const refused = yield* admitOwner(AuthAccessWriteScope);
        if (refused) return refused;
        const body = yield* readBody(decodeRevoke);
        if (body === undefined) return refusal(400, "invalid_request");
        return yield* grants.revoke(body).pipe(
          Effect.map((state) => HttpServerResponse.jsonUnsafe(state, { headers: NO_STORE })),
          Effect.catchTags({
            TessCallerDeviceError: (error) => Effect.succeed(deviceRefusal(error)),
          }),
        );
      }),
    );

    const stopRoute = HttpRouter.add(
      "POST",
      TESS_CALLER_DEVICES_STOP_PATH,
      Effect.gen(function* () {
        const refused = yield* admitOwner();
        if (refused) return refused;
        const body = yield* readBody(decodeStop);
        if (body === undefined) return refusal(400, "invalid_request");
        const stopped = yield* grants.stop(body.useId);
        return HttpServerResponse.jsonUnsafe({ stopped }, { headers: NO_STORE });
      }),
    );

    const eventsRoute = HttpRouter.add(
      "GET",
      TESS_CALLER_DEVICES_EVENTS_PATH,
      Effect.gen(function* () {
        const refused = yield* admitOwner();
        if (refused) return refused;
        return eventStreamResponse(grants.events, encodeEvent);
      }),
    );

    const peerExecuteRoute = (
      path:
        | typeof TESS_CALLER_DEVICES_PEER_EXECUTE_PATH
        | typeof TESS_ENTITY_PEER_DEVICE_EXECUTE_PATH,
    ) =>
      HttpRouter.add(
        "POST",
        path,
        Effect.gen(function* () {
          const refused = yield* admitPeerFullAccess;
          if (refused) return refused;
          const body = yield* readBody(decodeRemote, MAX_PEER_BODY_BYTES);
          if (body === undefined) return refusal(400, "invalid_request");
          const result = yield* grants.execute(body, run);
          return HttpServerResponse.jsonUnsafe(result, { headers: NO_STORE });
        }),
      );

    return Layer.mergeAll(
      stateRoute,
      grantRoute,
      revokeRoute,
      stopRoute,
      eventsRoute,
      peerExecuteRoute(TESS_CALLER_DEVICES_PEER_EXECUTE_PATH),
      peerExecuteRoute(TESS_ENTITY_PEER_DEVICE_EXECUTE_PATH),
    );
  }),
);
