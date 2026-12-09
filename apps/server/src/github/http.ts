import { AuthOrchestrationOperateScope, AuthSettingsWriteScope } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { requestUrl } from "../requestUrl.ts";
import * as GitHubAppBroker from "./GitHubAppBroker.ts";
import {
  GITHUB_APP_CALLBACK_PATH,
  GITHUB_APP_ONBOARDING_PATH,
  GITHUB_APP_REPOSITORY,
  GITHUB_APP_RESET_PATH,
  GITHUB_APP_REVOKE_PATH,
  GITHUB_APP_TOKEN_PATH,
  onboardingPage,
} from "./GitHubAppManifest.ts";

const NO_STORE = { "cache-control": "no-store" } as const;
const isBrokerError = Schema.is(GitHubAppBroker.GitHubAppOnboardingError);

const html = (body: string, status = 200) =>
  HttpServerResponse.text(body, {
    status,
    contentType: "text/html; charset=utf-8",
    // The callback URL carries GitHub's one-time code; never refer it onward.
    headers: { ...NO_STORE, "referrer-policy": "no-referrer" },
  });

const jsonError = (status: number, reason: string, detail: string) =>
  HttpServerResponse.jsonUnsafe({ reason, detail }, { status, headers: NO_STORE });

const originOf = Effect.fn("GitHubAppHttp.originOf")(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const url = requestUrl(request);
  return Option.isSome(url) ? url.value.origin : "http://127.0.0.1";
});

const owner = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const session = yield* auth.authenticateHttpRequest(request).pipe(Effect.option);
  if (Option.isNone(session)) return Option.none();
  const scopes = session.value.scopes;
  return scopes.includes(AuthSettingsWriteScope) || scopes.includes(AuthOrchestrationOperateScope)
    ? Option.some(session.value)
    : Option.none();
});

export const layer = Layer.mergeAll(
  HttpRouter.add(
    "GET",
    GITHUB_APP_ONBOARDING_PATH,
    Effect.gen(function* () {
      if (Option.isNone(yield* owner))
        return jsonError(401, "unauthorized", "Open this on the host.");
      const broker = yield* GitHubAppBroker.GitHubAppBroker;
      const origin = yield* originOf();
      const existing = yield* broker.installUrl();
      if (Option.isSome(existing)) {
        return html(
          `<!doctype html><html><body><p>The app already exists. Install it on ${GITHUB_APP_REPOSITORY} only.</p><p><a href="${existing.value}">Install</a></p><form method="post" action="${GITHUB_APP_RESET_PATH}"><button type="submit">Reset the GitHub App</button></form></body></html>`,
        );
      }
      const started = yield* Effect.result(broker.begin());
      if (Result.isFailure(started)) {
        return html(
          `<!doctype html><html><body><p>${started.failure.detail}</p></body></html>`,
          409,
        );
      }
      return html(onboardingPage(origin, started.success));
    }),
  ),
  HttpRouter.add(
    "GET",
    GITHUB_APP_CALLBACK_PATH,
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const url = requestUrl(request);
      const code = Option.isSome(url) ? url.value.searchParams.get("code") : null;
      const state = Option.isSome(url) ? url.value.searchParams.get("state") : null;
      if (code === null || state === null) {
        return html(
          "<!doctype html><html><body><p>GitHub did not return a code.</p></body></html>",
          400,
        );
      }
      const broker = yield* GitHubAppBroker.GitHubAppBroker;
      const created = yield* Effect.result(broker.complete(code, state));
      if (Result.isFailure(created)) {
        const error = created.failure;
        const detail = isBrokerError(error) ? error.detail : "The app could not be saved.";
        return html(`<!doctype html><html><body><p>${detail}</p></body></html>`, 400);
      }
      return html(
        `<!doctype html><html><body><p>The private key is stored on this host. Install the app on ${GITHUB_APP_REPOSITORY} only, not on every repository.</p><p><a href="${created.success.installUrl}">Install on ${GITHUB_APP_REPOSITORY}</a></p></body></html>`,
      );
    }),
  ),
  HttpRouter.add(
    "POST",
    GITHUB_APP_TOKEN_PATH,
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const caller = yield* auth.authenticateMcpClient(request).pipe(Effect.option);
      if (
        Option.isNone(caller) ||
        !caller.value.peerLink ||
        caller.value.access !== "full-access" ||
        caller.value.peerEnvironmentId === undefined
      ) {
        return jsonError(
          401,
          "unauthorized",
          "Only an approved machine's link can ask for a token.",
        );
      }
      const broker = yield* GitHubAppBroker.GitHubAppBroker;
      return yield* broker.issue(caller.value.peerEnvironmentId).pipe(
        Effect.map((issued) =>
          HttpServerResponse.jsonUnsafe(
            { token: issued.token, expiresAt: issued.expiresAt, repository: issued.repository },
            { headers: NO_STORE },
          ),
        ),
        Effect.catch((error) =>
          Effect.succeed(
            jsonError(
              error.reason === "revoked" || error.reason === "not_approved" ? 403 : 409,
              error.reason,
              error.detail,
            ),
          ),
        ),
      );
    }),
  ),
  HttpRouter.add(
    "POST",
    GITHUB_APP_REVOKE_PATH,
    Effect.gen(function* () {
      if (Option.isNone(yield* owner))
        return jsonError(401, "unauthorized", "Open this on the host.");
      const request = yield* HttpServerRequest.HttpServerRequest;
      const body = yield* request.json.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Schema.Struct({ environmentId: Schema.String }))),
        Effect.option,
      );
      if (Option.isNone(body)) return jsonError(400, "body", "Expected { environmentId }.");
      const broker = yield* GitHubAppBroker.GitHubAppBroker;
      yield* broker.revoke(body.value.environmentId);
      return HttpServerResponse.jsonUnsafe(
        { revoked: body.value.environmentId },
        { headers: NO_STORE },
      );
    }),
  ),
  HttpRouter.add(
    "POST",
    GITHUB_APP_RESET_PATH,
    Effect.gen(function* () {
      if (Option.isNone(yield* owner))
        return jsonError(401, "unauthorized", "Open this on the host.");
      const broker = yield* GitHubAppBroker.GitHubAppBroker;
      yield* broker.reset();
      return HttpServerResponse.jsonUnsafe({ reset: true }, { headers: NO_STORE });
    }),
  ),
);
