// oxlint-disable effecttsgo/node-builtin-import -- The test checks the RS256 JWT with a generated key.
import * as NodeCrypto from "node:crypto";
import * as NodeCryptoServices from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as TestClock from "effect/testing/TestClock";
import { HttpBody, HttpClient, HttpClientResponse } from "effect/http";

import * as ServerConfig from "../config.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as GitHubAppBroker from "./GitHubAppBroker.ts";
import {
  GITHUB_APP_NEW_URL,
  GITHUB_APP_REPOSITORY,
  githubAppManifest,
  onboardingPage,
} from "./GitHubAppManifest.ts";

const keys = NodeCrypto.generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
});

const bodyText = (body: HttpBody.HttpBody) => (body._tag === "Uint8Array" ? (body.text ?? "") : "");

const http = (
  calls: Array<{ readonly url: string; readonly body: string; readonly authorization: string }>,
) =>
  HttpClient.make((request) => {
    calls.push({
      url: request.url,
      body: bodyText(request.body),
      authorization: request.headers.authorization ?? "",
    });
    if (request.url.includes("/conversions")) {
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          Response.json({
            id: 42,
            slug: "tess-machines",
            pem: keys.privateKey,
            client_id: "client-id",
            client_secret: "client-secret-value",
            webhook_secret: "webhook-secret-value",
          }),
        ),
      );
    }
    if (request.method === "GET" && request.url.endsWith("/app/installations")) {
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          Response.json([{ id: 7, account: { login: "Flame119052" } }]),
        ),
      );
    }
    return Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        Response.json({ token: "ghs_installation", expires_at: "2026-12-09T16:00:00Z" }),
      ),
    );
  });

const brokerLayer = (
  calls: Array<{ readonly url: string; readonly body: string; readonly authorization: string }>,
) =>
  GitHubAppBroker.layer.pipe(
    Layer.provide(Layer.succeed(HttpClient.HttpClient, http(calls))),
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-github-app-" })),
    Layer.provideMerge(NodeServices.layer),
    Layer.provideMerge(NodeCryptoServices.layer),
  );

it("the manifest can only read contents and metadata", () => {
  const manifest = githubAppManifest("https://krishs-imac.tail56a61a.ts.net");
  expect(manifest.default_permissions).toEqual({ contents: "read", metadata: "read" });
  expect(manifest.public).toBe(false);
  expect(manifest.default_events).toEqual([]);
  expect(manifest.hook_attributes).toEqual({
    url: "https://krishs-imac.tail56a61a.ts.net",
    active: false,
  });
  expect(manifest.request_oauth_on_install).toBe(false);
  expect(manifest.redirect_url).toBe(
    "https://krishs-imac.tail56a61a.ts.net/api/github-app/onboarding/callback",
  );
  const page = onboardingPage("https://krishs-imac.tail56a61a.ts.net", "state-1");
  expect(page).toContain(`action="${GITHUB_APP_NEW_URL}"`);
  expect(page).toContain("Flame119052/tess");
  expect(page).not.toContain("PRIVATE KEY");
});

it.effect(
  "stores the private key on the host and gives an approved machine a short-lived token",
  () => {
    const calls: Array<{
      readonly url: string;
      readonly body: string;
      readonly authorization: string;
    }> = [];
    return Effect.gen(function* () {
      const broker = yield* GitHubAppBroker.GitHubAppBroker;
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const state = yield* broker.begin();
      const created = yield* broker.complete("code-from-github", state);
      expect(created.installUrl).toBe("https://github.com/apps/tess-machines/installations/new");
      const key = yield* secrets.get("github-app-onboarding-private-key");
      expect(Option.isSome(key)).toBe(true);
      if (Option.isSome(key)) {
        expect(new TextDecoder().decode(key.value)).toContain("PRIVATE KEY");
      }
      const record = new TextDecoder().decode(
        yield* fs.readFile(`${config.stateDir}/github-app-onboarding.json`),
      );
      expect(record).not.toContain("PRIVATE KEY");
      expect(record).not.toContain("client-secret-value");

      yield* broker.allow("machine-1");
      const issued = yield* broker.issue("machine-1");
      expect(issued).toEqual({
        token: "ghs_installation",
        expiresAt: "2026-12-09T16:00:00Z",
        repository: GITHUB_APP_REPOSITORY,
      });
      const tokenCall = calls.find((call) => call.url.endsWith("/access_tokens"));
      expect(JSON.parse(tokenCall?.body ?? "{}")).toEqual({
        repositories: ["tess"],
        permissions: { contents: "read", metadata: "read" },
      });
      const jwt =
        calls.find((call) => call.url.endsWith("/app/installations"))?.authorization ?? "";
      const token = jwt.slice("Bearer ".length);
      const [header, payload, signature] = token.split(".");
      expect(
        NodeCrypto.createVerify("RSA-SHA256")
          .update(`${header}.${payload}`)
          .verify(keys.publicKey, Buffer.from(signature ?? "", "base64url")),
      ).toBe(true);
      expect(JSON.parse(Buffer.from(payload ?? "", "base64url").toString()).iss).toBe(42);

      yield* broker.revoke("machine-1");
      const callsBefore = calls.length;
      const revoked = yield* broker.issue("machine-1").pipe(Effect.flip);
      expect(revoked.reason).toBe("revoked");
      expect(calls.length).toBe(callsBefore);
      const unapproved = yield* broker.issue("machine-2").pipe(Effect.flip);
      expect(unapproved.reason).toBe("not_approved");
    }).pipe(Effect.provide(brokerLayer(calls)));
  },
);

it.effect("reset deletes the app record, its secrets and machine grants", () =>
  Effect.gen(function* () {
    const broker = yield* GitHubAppBroker.GitHubAppBroker;
    const secrets = yield* ServerSecretStore.ServerSecretStore;
    const state = yield* broker.begin();
    yield* broker.complete("code-from-github", state);
    yield* broker.allow("machine-1");

    yield* broker.reset();

    expect(yield* broker.installUrl()).toEqual(Option.none());
    expect(yield* secrets.get("github-app-onboarding-private-key")).toEqual(Option.none());
    expect(yield* secrets.get("github-app-onboarding-client-secret")).toEqual(Option.none());
    expect(yield* secrets.get("github-app-onboarding-webhook-secret")).toEqual(Option.none());
    const issued = yield* broker.issue("machine-1").pipe(Effect.flip);
    expect(issued.reason).toBe("not_approved");
    // A fresh setup can begin again on this host.
    expect(yield* broker.begin()).toEqual(expect.any(String));
  }).pipe(Effect.provide(brokerLayer([]))),
);

it.effect("a corrupt grants file fails closed instead of becoming empty", () =>
  Effect.gen(function* () {
    const broker = yield* GitHubAppBroker.GitHubAppBroker;
    const config = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const grantsPath = `${config.stateDir}/github-app-machine-grants.json`;
    yield* fs.writeFile(grantsPath, new TextEncoder().encode("not json"));

    const allowed = yield* broker.allow("machine-1").pipe(Effect.flip);
    expect(allowed.reason).toBe("storage");
    expect(new TextDecoder().decode(yield* fs.readFile(grantsPath))).toBe("not json");
    const issued = yield* broker.issue("machine-1").pipe(Effect.flip);
    expect(issued.reason).toBe("storage");
  }).pipe(Effect.provide(brokerLayer([]))),
);

it.effect("concurrent approvals do not lose each other's grants", () =>
  Effect.gen(function* () {
    const broker = yield* GitHubAppBroker.GitHubAppBroker;
    const state = yield* broker.begin();
    yield* broker.complete("code-from-github", state);

    yield* Effect.all([broker.allow("machine-1"), broker.allow("machine-2")], {
      concurrency: "unbounded",
    });
    expect((yield* broker.issue("machine-1")).token.length).toBeGreaterThan(0);
    expect((yield* broker.issue("machine-2")).token.length).toBeGreaterThan(0);
  }).pipe(Effect.provide(brokerLayer([]))),
);

it.effect("one setup state completes only once, even concurrently", () =>
  Effect.gen(function* () {
    const broker = yield* GitHubAppBroker.GitHubAppBroker;
    const state = yield* broker.begin();
    const results = yield* Effect.all(
      [
        broker.complete("code-from-github", state).pipe(Effect.result),
        broker.complete("code-from-github", state).pipe(Effect.result),
      ],
      { concurrency: "unbounded" },
    );
    expect(results.filter(Result.isSuccess)).toHaveLength(1);
  }).pipe(Effect.provide(brokerLayer([]))),
);

it.effect("the request timeout also covers reading the response body", () => {
  const reading = Deferred.makeUnsafe<void>();
  return Effect.gen(function* () {
    const broker = yield* GitHubAppBroker.GitHubAppBroker;
    const state = yield* broker.begin();
    const fiber = yield* Effect.forkChild(
      broker.complete("code-from-github", state).pipe(Effect.result),
    );
    yield* Deferred.await(reading);
    yield* TestClock.adjust(Duration.seconds(21));
    const result = yield* Fiber.join(fiber);
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) expect(result.failure.reason).toBe("github");
  }).pipe(
    Effect.provide(
      GitHubAppBroker.layer.pipe(
        Layer.provide(
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make((request) =>
              Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  new Response(
                    new ReadableStream<Uint8Array>(
                      {
                        pull() {
                          Deferred.doneUnsafe(reading, Effect.void);
                        },
                      },
                      { highWaterMark: 0 },
                    ),
                  ),
                ),
              ),
            ),
          ),
        ),
        Layer.provideMerge(ServerSecretStore.layer),
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-github-app-" })),
        Layer.provideMerge(NodeServices.layer),
        Layer.provideMerge(NodeCryptoServices.layer),
      ),
    ),
  );
});
