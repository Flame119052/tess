import {
  EnvironmentHttpApi,
  EnvironmentHttpForbiddenError,
  EnvironmentHttpInternalServerError,
  EnvironmentHttpUnauthorizedError,
  PeerLinkError,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as PeerClientPairing from "./PeerClientPairing.ts";
import * as PeerLinks from "./PeerLinks.ts";

// The response is a credential.
const noStore = HttpEffect.appendPreResponseHandler((_request, response) =>
  Effect.succeed(
    HttpServerResponse.setHeaders(response, { "cache-control": "no-store", pragma: "no-cache" }),
  ),
);

/**
 * A link session is accepted on `/mcp` and here, nowhere else. This is a route and not an MCP
 * tool so that no agent's tool list can hold it: thread credentials never authenticate here.
 */
export const layer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "peerLink",
  Effect.fnUntraced(function* (handlers) {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const issuer = yield* PeerClientPairing.PeerClientPairingIssuer;
    const peerCaller = Effect.fnUntraced(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      yield* noStore;
      // A browser never holds a link's token; refuse one before reading credentials, as `/mcp` does.
      if (request.headers.origin !== undefined) {
        return yield* new EnvironmentHttpForbiddenError({
          message: "This route does not accept browser requests.",
        });
      }
      return yield* auth.authenticateMcpClient(request).pipe(
        Effect.mapError((error) =>
          EnvironmentAuth.isServerAuthCredentialError(error)
            ? new EnvironmentHttpUnauthorizedError({
                message: "Only a linked environment's session is accepted here.",
              })
            : new EnvironmentHttpInternalServerError({
                message: "The session could not be checked.",
              }),
        ),
      );
    });
    return handlers
      .handle(
        "clientPairing",
        Effect.fn("environment.peerLink.clientPairing")(function* (args) {
          const caller = yield* peerCaller();
          return yield* issuer.issue(caller, args.payload).pipe(
            Effect.catchTags({
              PeerClientPairingRefused: (error) =>
                Effect.fail(new EnvironmentHttpForbiddenError({ message: error.message })),
            }),
            Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (cause) =>
              Effect.logError("Could not mint a client pairing for a linked environment.", {
                cause,
              }).pipe(
                Effect.andThen(
                  Effect.fail(
                    new EnvironmentHttpInternalServerError({
                      message: "The pairing could not be created.",
                    }),
                  ),
                ),
              ),
            ),
          );
        }),
      )
      .handle(
        "autoLinkOffer",
        Effect.fn("environment.peerLink.autoLinkOffer")(function* (args) {
          const caller = yield* peerCaller();
          const links = yield* Effect.serviceOption(PeerLinks.PeerLinks);
          if (Option.isNone(links)) return { status: "skipped", reason: "disabled" } as const;
          return yield* links.value
            .receiveAutoLinkOffer(
              {
                peerLink: caller.peerLink,
                access: caller.access,
                ...(caller.peerEnvironmentId === undefined
                  ? {}
                  : { peerEnvironmentId: caller.peerEnvironmentId }),
              },
              args.payload,
            )
            .pipe(
              Effect.tapError((error: PeerLinkError) =>
                error.reason === "pairing_rejected"
                  ? Effect.void
                  : Effect.logWarning("An automatic linking offer could not be completed.", {
                      reason: error.reason,
                    }),
              ),
              Effect.mapError((error: PeerLinkError) =>
                error.reason === "pairing_rejected"
                  ? new EnvironmentHttpForbiddenError({ message: error.message })
                  : new EnvironmentHttpInternalServerError({
                      message: "The automatic introduction could not be completed.",
                    }),
              ),
            );
        }),
      )
      .handle(
        "autoLinkPreflight",
        Effect.fn("environment.peerLink.autoLinkPreflight")(function* (args) {
          const caller = yield* peerCaller();
          const links = yield* Effect.serviceOption(PeerLinks.PeerLinks);
          if (Option.isNone(links)) return { accepts: false, reason: "disabled" } as const;
          return yield* links.value
            .receiveAutoLinkPreflight(
              {
                peerLink: caller.peerLink,
                access: caller.access,
                ...(caller.peerEnvironmentId === undefined
                  ? {}
                  : { peerEnvironmentId: caller.peerEnvironmentId }),
              },
              args.payload,
            )
            .pipe(
              Effect.tapError((error: PeerLinkError) =>
                error.reason === "pairing_rejected"
                  ? Effect.void
                  : Effect.logWarning("An automatic linking preflight could not be completed.", {
                      reason: error.reason,
                    }),
              ),
              Effect.mapError((error: PeerLinkError) =>
                error.reason === "pairing_rejected"
                  ? new EnvironmentHttpForbiddenError({ message: error.message })
                  : new EnvironmentHttpInternalServerError({
                      message: "The automatic introduction could not be checked.",
                    }),
              ),
            );
        }),
      );
  }),
);
