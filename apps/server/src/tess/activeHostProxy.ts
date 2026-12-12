import {
  TESS_ENTITY_ACTIVE_HOST_PROXY_PATH,
  TessEntityActiveHostProxyRequest,
  type TessEntityHost,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { HttpBody, HttpClient, HttpClientRequest } from "effect/http";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as IdentityVerification from "../identity/IdentityVerificationService.ts";
import { signEntityPeerRequest } from "./entity/peerProof.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as TessEntityServiceModule from "./entity/TessEntityService.ts";

export class TessActiveHostUnavailableError extends Schema.TaggedError<
  TessActiveHostUnavailableError,
  { readonly brand: unique symbol }
>()("TessActiveHostUnavailableError", {
  message: Schema.String,
}) {}

const encodeActiveHostProxyRequest = Schema.encodeEffect(
  Schema.fromJsonString(TessEntityActiveHostProxyRequest),
);

/** The active Tess host when this machine is a standby, plus the authenticated peer link to it. */
const inactiveActiveHostPeer = Effect.fn("TessActiveHostProxy.inactiveActiveHostPeer")(
  function* () {
    const entity = yield* TessEntityServiceModule.TessEntityService;
    const status = yield* entity.getStatus.pipe(
      Effect.mapError(
        (error) =>
          new TessActiveHostUnavailableError({
            message: `Could not read Tess ownership before forwarding: ${error.message}`,
          }),
      ),
    );
    if (status.activeHostId === null || status.activeHostId === status.localHostId) return null;
    const active = status.hosts.find((host) => host.hostId === status.activeHostId);
    if (active?.environmentId == null) {
      return yield* new TessActiveHostUnavailableError({
        message: "Tess is active on a host that has no linked-environment identity.",
      });
    }
    const links = yield* PeerLinks.PeerLinks;
    const resolved = yield* links.resolve(active.environmentId).pipe(Effect.option);
    if (Option.isNone(resolved)) {
      return yield* new TessActiveHostUnavailableError({
        message: `Tess is active on ${active.label}, but this machine cannot reach that linked host.`,
      });
    }
    return { host: active, peer: resolved.value } as const;
  },
);

/**
 * POST one narrow Tess operation to the active host. `null` means this machine is active (or no
 * remote owner exists); an error means a remote owner exists but cannot honestly answer.
 */
const postActiveHostProxyIfInactive = Effect.fn(
  "TessActiveHostProxy.postActiveHostProxyIfInactive",
)(function* (
  operation: TessEntityActiveHostProxyRequest["operation"],
  payload?: unknown,
  options?: { readonly timeoutMs?: number },
) {
  const target = yield* inactiveActiveHostPeer();
  if (target === null) return null;
  const client = yield* HttpClient.HttpClient;
  const body: TessEntityActiveHostProxyRequest = {
    operation,
    ...(payload === undefined ? {} : { payload }),
  };
  const encodedBody = yield* encodeActiveHostProxyRequest(body).pipe(
    Effect.mapError(
      (error) =>
        new TessActiveHostUnavailableError({
          message: `Could not encode the forwarded Tess operation: ${error.message}`,
        }),
    ),
  );
  const receiver = target.host.environmentId;
  if (receiver === null)
    return yield* new TessActiveHostUnavailableError({
      message: "The active host has no environment identity.",
    });
  const peerProof = yield* signEntityPeerRequest(
    TESS_ENTITY_ACTIVE_HOST_PROXY_PATH,
    receiver,
    encodedBody,
  ).pipe(
    Effect.mapError(
      () =>
        // oxlint-disable-next-line t3code/require-error-cause -- Signing failures may include private identity data.
        new TessActiveHostUnavailableError({
          message: "Could not sign the Tess active-host request.",
        }),
    ),
  );
  const response = yield* client
    .execute(
      HttpClientRequest.post(
        `${target.peer.url.replace(/\/$/, "")}${TESS_ENTITY_ACTIVE_HOST_PROXY_PATH}`,
      ).pipe(
        HttpClientRequest.setHeaders({
          ...peerProof,
          accept: "application/json",
          authorization: `Bearer ${target.peer.token}`,
        }),
        HttpClientRequest.setBody(HttpBody.text(encodedBody, "application/json")),
      ),
    )
    .pipe(Effect.timeout(options?.timeoutMs ?? 120_000), Effect.option);
  if (Option.isNone(response)) {
    return yield* new TessActiveHostUnavailableError({
      message: `Tess is active on ${target.host.label}, but the forwarded operation did not answer.`,
    });
  }
  const json = yield* response.value.json.pipe(Effect.orElseSucceed(() => null));
  return { status: response.value.status, body: json } as const;
});

/** Narrow active-host access for server features. Consumers depend on this one service rather than
 * Tess ownership, peer-link resolution, and HTTP machinery separately. */
export class TessActiveHostProxy extends Context.Service<
  TessActiveHostProxy,
  {
    readonly postIfInactive: (
      operation: TessEntityActiveHostProxyRequest["operation"],
      payload?: unknown,
      options?: { readonly timeoutMs?: number },
    ) => Effect.Effect<
      { readonly status: number; readonly body: unknown } | null,
      TessActiveHostUnavailableError
    >;
    readonly events: Stream.Stream<import("@t3tools/contracts").TessEntityEvent>;
    readonly publishLocalState: (input?: {
      readonly waitForReplication?: boolean;
    }) => Effect.Effect<
      import("@t3tools/contracts").TessEntityChange,
      TessEntityServiceModule.TessEntityError | TessEntityServiceModule.TessEntityStateProviderError
    >;
  }
>()("t3/tess/activeHostProxy/TessActiveHostProxy") {}

export const layer = Layer.effect(
  TessActiveHostProxy,
  Effect.gen(function* () {
    const entity = yield* TessEntityServiceModule.TessEntityService;
    const links = yield* PeerLinks.PeerLinks;
    const client = yield* HttpClient.HttpClient;
    const identity = yield* IdentityVerification.IdentityVerificationService;
    const environment = yield* ServerEnvironment.ServerEnvironment;
    const providePostDependencies = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.provideService(TessEntityServiceModule.TessEntityService, entity),
        Effect.provideService(PeerLinks.PeerLinks, links),
        Effect.provideService(HttpClient.HttpClient, client),
        Effect.provideService(IdentityVerification.IdentityVerificationService, identity),
        Effect.provideService(ServerEnvironment.ServerEnvironment, environment),
      );
    return TessActiveHostProxy.of({
      events: entity.events,
      postIfInactive: Effect.fn("TessActiveHostProxy.postIfInactive")(
        (operation, payload, options) =>
          providePostDependencies(postActiveHostProxyIfInactive(operation, payload, options)),
      ),
      publishLocalState: Effect.fn("TessActiveHostProxy.publishLocalState")((input) =>
        entity.publishLocalState(input),
      ),
    });
  }),
);

export type { TessEntityHost };
