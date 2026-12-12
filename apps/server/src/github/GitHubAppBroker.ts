// oxlint-disable effecttsgo/node-builtin-import -- GitHub requires an RS256 JWT signed with the app key.
import * as NodeCrypto from "node:crypto";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { HttpBody, HttpClient, HttpClientRequest } from "effect/http";

import * as ServerConfig from "../config.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { GITHUB_APP_NAME, GITHUB_APP_OWNER, githubAppInstallUrl } from "./GitHubAppManifest.ts";

const KEY_SECRET = "github-app-onboarding-private-key";
const CLIENT_SECRET = "github-app-onboarding-client-secret";
const WEBHOOK_SECRET = "github-app-onboarding-webhook-secret";
const APP_FILE = "github-app-onboarding.json";
const GRANT_FILE = "github-app-machine-grants.json";
const STATE_TTL_MS = 15 * 60_000;
const GITHUB_API = "https://api.github.com";

const AppRecord = Schema.Struct({
  appId: Schema.Number,
  slug: Schema.String,
  clientId: Schema.String,
});
type AppRecord = typeof AppRecord.Type;
const decodeApp = Schema.decodeUnknownEffect(Schema.fromJsonString(AppRecord));
const encodeApp = Schema.encodeSync(Schema.fromJsonString(AppRecord));

const Grants = Schema.Struct({
  allowed: Schema.Array(Schema.String),
  revoked: Schema.Array(Schema.String),
});
type Grants = typeof Grants.Type;
const emptyGrants: Grants = { allowed: [], revoked: [] };
const decodeGrants = Schema.decodeUnknownEffect(Schema.fromJsonString(Grants));
const encodeGrants = Schema.encodeSync(Schema.fromJsonString(Grants));

const Conversion = Schema.Struct({
  id: Schema.Number,
  slug: Schema.String,
  pem: Schema.String,
  client_id: Schema.String,
  client_secret: Schema.String,
  webhook_secret: Schema.optional(Schema.NullOr(Schema.String)),
});
const decodeConversion = Schema.decodeUnknownEffect(Schema.fromJsonString(Conversion));

const Installations = Schema.Array(
  Schema.Struct({
    id: Schema.Number,
    account: Schema.NullOr(Schema.Struct({ login: Schema.String })),
  }),
);
const decodeInstallations = Schema.decodeUnknownEffect(Schema.fromJsonString(Installations));

const AccessToken = Schema.Struct({
  token: Schema.String,
  expires_at: Schema.String,
});
const decodeAccessToken = Schema.decodeUnknownEffect(Schema.fromJsonString(AccessToken));

export class GitHubAppOnboardingError extends Schema.TaggedError<GitHubAppOnboardingError>()(
  "GitHubAppOnboardingError",
  {
    reason: Schema.Literals([
      "state",
      "already_created",
      "github",
      "not_created",
      "not_approved",
      "revoked",
      "not_installed",
      "storage",
    ]),
    detail: Schema.String,
  },
) {}

export interface IssuedInstallationToken {
  readonly token: string;
  readonly expiresAt: string;
  readonly repository: "Flame119052/tess";
}

export class GitHubAppBroker extends Context.Service<
  GitHubAppBroker,
  {
    /** Where Krish installs the app, once it exists on this host. */
    readonly installUrl: () => Effect.Effect<Option.Option<string>, GitHubAppOnboardingError>;
    /** A one-time state for the manifest page. */
    readonly begin: () => Effect.Effect<string, GitHubAppOnboardingError>;
    /** Exchanges GitHub's code. The private key is stored, not returned. */
    readonly complete: (
      code: string,
      state: string,
    ) => Effect.Effect<
      { readonly slug: string; readonly installUrl: string },
      GitHubAppOnboardingError
    >;
    /** The host approved this machine, so it may refresh installation tokens. */
    readonly allow: (environmentId: string) => Effect.Effect<void, GitHubAppOnboardingError>;
    /** Further token refresh for this machine fails. */
    readonly revoke: (environmentId: string) => Effect.Effect<void, GitHubAppOnboardingError>;
    /** Deletes the app record, every stored app secret, and all machine grants. */
    readonly reset: () => Effect.Effect<void, GitHubAppOnboardingError>;
    readonly issue: (
      environmentId: string,
    ) => Effect.Effect<IssuedInstallationToken, GitHubAppOnboardingError>;
  }
>()("t3/github/GitHubAppBroker") {}

const bytes = (text: string) => new TextEncoder().encode(text);
const text = (value: Uint8Array) => new TextDecoder().decode(value);

/** RS256 JWT GitHub accepts for at most 10 minutes. `iss` is the app id. */
const signGitHubAppJwt = (appId: number, privateKeyPem: string, nowMs: number) => {
  const nowSeconds = Math.floor(nowMs / 1000);
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({ iat: nowSeconds - 60, exp: nowSeconds + 9 * 60, iss: appId }),
  ).toString("base64url");
  const signingInput = `${header}.${payload}`;
  const signature = NodeCrypto.createSign("RSA-SHA256").update(signingInput).sign(privateKeyPem);
  return `${signingInput}.${Buffer.from(signature).toString("base64url")}`;
};

const githubError = new GitHubAppOnboardingError({
  reason: "github",
  detail: "GitHub did not complete the request.",
});

/** @public */
export const make = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const http = yield* HttpClient.HttpClient;
  const random = yield* SecureRandom.SecureRandom;
  const pending = yield* Ref.make(new Map<string, number>());
  const serialized = yield* Semaphore.make(1);
  const storageError = (detail: string) =>
    new GitHubAppOnboardingError({ reason: "storage", detail });

  const file = (name: string) => path.join(config.stateDir, name);

  const writeFile = Effect.fn("GitHubAppBroker.writeFile")(function* (name: string, body: string) {
    const destination = file(name);
    const temp = `${destination}.${yield* random.uuidV4()}.tmp`;
    yield* fs.writeFile(temp, new TextEncoder().encode(body)).pipe(
      Effect.mapError(
        () =>
          // oxlint-disable-next-line t3code/require-error-cause -- Storage and keychain failures can contain private app records and credential paths.
          new GitHubAppOnboardingError({
            reason: "storage",
            detail: "Could not store the app record.",
          }),
      ),
    );
    yield* fs.rename(temp, destination).pipe(
      Effect.mapError(
        () =>
          // oxlint-disable-next-line t3code/require-error-cause -- Storage and keychain failures can contain private app records and credential paths.
          new GitHubAppOnboardingError({
            reason: "storage",
            detail: "Could not store the app record.",
          }),
      ),
    );
  });

  const readFile = (name: string) =>
    fs.readFile(file(name)).pipe(
      Effect.map((contents) => Option.some(new TextDecoder().decode(contents))),
      Effect.catchIf(
        (cause) => cause.reason._tag === "NotFound",
        () => Effect.succeed(Option.none<string>()),
      ),
    );

  const readApp = readFile(APP_FILE).pipe(
    Effect.flatMap((raw) =>
      Option.isNone(raw) ? Effect.succeedNone : decodeApp(raw.value).pipe(Effect.asSome),
    ),
    Effect.mapError(
      () =>
        // oxlint-disable-next-line t3code/require-error-cause -- Storage and keychain failures can contain private app records and credential paths.
        new GitHubAppOnboardingError({
          reason: "storage",
          detail: "The app record could not be read.",
        }),
    ),
  );

  // A grants file that exists but cannot be read fails closed: treating it as
  // empty would silently approve no one on read and wipe every grant on write.
  const readGrants = readFile(GRANT_FILE).pipe(
    Effect.flatMap((raw) =>
      Option.isNone(raw) ? Effect.succeed(emptyGrants) : decodeGrants(raw.value),
    ),
    Effect.mapError(() => storageError("The machine grants could not be read.")),
    Effect.tapError(() =>
      Effect.logWarning(
        "The GitHub App machine grants could not be read; refusing to use or change them.",
      ),
    ),
  );

  const writeGrants = (grants: Grants) => writeFile(GRANT_FILE, encodeGrants(grants));

  const storeSecret = (name: string, value: string) =>
    secrets.set(name, bytes(value)).pipe(
      Effect.mapError(
        () =>
          // oxlint-disable-next-line t3code/require-error-cause -- Storage and keychain failures can contain private app records and credential paths.
          new GitHubAppOnboardingError({
            reason: "storage",
            detail: "The app secret could not be stored.",
          }),
      ),
    );

  const installUrl: GitHubAppBroker["Service"]["installUrl"] = Effect.fn(
    "GitHubAppBroker.installUrl",
  )(function* () {
    const app = yield* readApp;
    return Option.map(app, (record) => githubAppInstallUrl(record.slug));
  });

  const begin: GitHubAppBroker["Service"]["begin"] = Effect.fn("GitHubAppBroker.begin")(
    function* () {
      if (Option.isSome(yield* readApp)) {
        return yield* new GitHubAppOnboardingError({
          reason: "already_created",
          detail: "The GitHub App is already on this host.",
        });
      }
      const state = Buffer.from(yield* random.randomBytes(32)).toString("base64url");
      const now = yield* Clock.currentTimeMillis;
      yield* Ref.update(pending, (states) => new Map(states).set(state, now + STATE_TTL_MS));
      return state;
    },
  );

  const takeState = Effect.fn("GitHubAppBroker.takeState")(function* (state: string) {
    const now = yield* Clock.currentTimeMillis;
    const expiresAt = yield* Ref.modify(pending, (states) => {
      const found = states.get(state);
      if (found === undefined) return [undefined, states] as const;
      const next = new Map(states);
      next.delete(state);
      return [found, next] as const;
    });
    if (expiresAt === undefined || expiresAt <= now) {
      return yield* new GitHubAppOnboardingError({
        reason: "state",
        detail: "This setup link has expired. Open it again from the host.",
      });
    }
  });

  const send = Effect.fn("GitHubAppBroker.send")(function* (
    method: "GET" | "POST",
    jwt: string | null,
    url: string,
    body: unknown,
  ) {
    const headers = {
      accept: "application/vnd.github+json",
      "user-agent": "tess",
      "x-github-api-version": "2022-11-28",
      ...(jwt === null ? {} : { authorization: `Bearer ${jwt}` }),
    };
    const request =
      method === "GET"
        ? HttpClientRequest.get(url).pipe(HttpClientRequest.setHeaders(headers))
        : HttpClientRequest.post(url).pipe(
            HttpClientRequest.setHeaders(headers),
            HttpClientRequest.setBody(HttpBody.jsonUnsafe(body)),
          );
    // One timeout spans the exchange and the body read, so a peer that sends
    // headers and then stalls still fails within the budget.
    const { response, raw } = yield* Effect.gen(function* () {
      const received = yield* http.execute(request);
      const text = yield* received.text;
      return { response: received, raw: text };
    }).pipe(
      Effect.timeout(Duration.seconds(20)),
      Effect.mapError(() => githubError),
    );
    if (response.status < 200 || response.status >= 300) {
      return yield* githubError;
    }
    return raw;
  });

  const complete: GitHubAppBroker["Service"]["complete"] = Effect.fn("GitHubAppBroker.complete")(
    function* (code, state) {
      yield* takeState(state);
      if (!/^[A-Za-z0-9_-]{8,200}$/.test(code)) {
        return yield* new GitHubAppOnboardingError({
          reason: "github",
          detail: "GitHub's response did not include a usable code.",
        });
      }
      if (Option.isSome(yield* readApp)) {
        return yield* new GitHubAppOnboardingError({
          reason: "already_created",
          detail: "The GitHub App is already on this host.",
        });
      }
      const raw = yield* send("POST", null, `${GITHUB_API}/app-manifests/${code}/conversions`, {});
      const created = yield* decodeConversion(raw).pipe(Effect.mapError(() => githubError));
      if (!created.pem.includes("PRIVATE KEY")) {
        return yield* githubError;
      }
      yield* storeSecret(KEY_SECRET, created.pem);
      yield* storeSecret(CLIENT_SECRET, created.client_secret);
      if (created.webhook_secret) yield* storeSecret(WEBHOOK_SECRET, created.webhook_secret);
      yield* writeFile(
        APP_FILE,
        encodeApp({ appId: created.id, slug: created.slug, clientId: created.client_id }),
      );
      return { slug: created.slug, installUrl: githubAppInstallUrl(created.slug) };
    },
  );

  const allow: GitHubAppBroker["Service"]["allow"] = Effect.fn("GitHubAppBroker.allow")(
    function* (environmentId) {
      yield* serialized.withPermits(1)(
        Effect.gen(function* () {
          const grants = yield* readGrants;
          yield* writeGrants({
            allowed: [...new Set([...grants.allowed, environmentId])],
            revoked: grants.revoked.filter((id) => id !== environmentId),
          });
        }),
      );
    },
  );

  const revoke: GitHubAppBroker["Service"]["revoke"] = Effect.fn("GitHubAppBroker.revoke")(
    function* (environmentId) {
      yield* serialized.withPermits(1)(
        Effect.gen(function* () {
          const grants = yield* readGrants;
          yield* writeGrants({
            allowed: grants.allowed.filter((id) => id !== environmentId),
            revoked: [...new Set([...grants.revoked, environmentId])],
          });
        }),
      );
    },
  );

  const removeFile = Effect.fn("GitHubAppBroker.removeFile")(function* (name: string) {
    yield* fs.remove(file(name)).pipe(
      Effect.catchIf(
        (cause) => cause.reason._tag === "NotFound",
        () => Effect.void,
      ),
      Effect.mapError(() => storageError("The app record could not be deleted.")),
    );
  });

  const reset: GitHubAppBroker["Service"]["reset"] = Effect.fn("GitHubAppBroker.reset")(
    function* () {
      yield* serialized.withPermits(1)(
        Effect.gen(function* () {
          yield* Ref.set(pending, new Map());
          for (const name of [KEY_SECRET, CLIENT_SECRET, WEBHOOK_SECRET]) {
            yield* secrets
              .remove(name)
              .pipe(Effect.mapError(() => storageError("An app secret could not be deleted.")));
          }
          yield* removeFile(GRANT_FILE);
          yield* removeFile(APP_FILE);
        }),
      );
    },
  );

  const privateKey = secrets.get(KEY_SECRET).pipe(
    Effect.mapError(
      () =>
        // oxlint-disable-next-line t3code/require-error-cause -- Storage and keychain failures can contain private app records and credential paths.
        new GitHubAppOnboardingError({
          reason: "storage",
          detail: "The app key could not be read.",
        }),
    ),
    Effect.flatMap((value) =>
      Option.isNone(value)
        ? Effect.fail(
            new GitHubAppOnboardingError({
              reason: "not_created",
              detail: "Create the GitHub App on the host first.",
            }),
          )
        : Effect.succeed(text(value.value)),
    ),
  );

  const installationId = Effect.fn("GitHubAppBroker.installationId")(function* (jwt: string) {
    const raw = yield* send("GET", jwt, `${GITHUB_API}/app/installations`, {});
    const installations = yield* decodeInstallations(raw).pipe(Effect.mapError(() => githubError));
    const match = installations.find(
      (installation) =>
        installation.account?.login.toLowerCase() === GITHUB_APP_OWNER.toLowerCase(),
    );
    if (match === undefined) {
      return yield* new GitHubAppOnboardingError({
        reason: "not_installed",
        detail: `Install the app on ${GITHUB_APP_OWNER}/${GITHUB_APP_NAME} only.`,
      });
    }
    return match.id;
  });

  const issue: GitHubAppBroker["Service"]["issue"] = Effect.fn("GitHubAppBroker.issue")(
    function* (environmentId) {
      const grants = yield* readGrants;
      if (grants.revoked.includes(environmentId) || !grants.allowed.includes(environmentId)) {
        return yield* new GitHubAppOnboardingError({
          reason: grants.revoked.includes(environmentId) ? "revoked" : "not_approved",
          detail: grants.revoked.includes(environmentId)
            ? "This machine can no longer refresh a repository token."
            : "This machine has not been approved on the host.",
        });
      }
      const app = yield* readApp;
      if (Option.isNone(app)) {
        return yield* new GitHubAppOnboardingError({
          reason: "not_created",
          detail: "Create the GitHub App on the host first.",
        });
      }
      const now = yield* Clock.currentTimeMillis;
      const jwt = signGitHubAppJwt(app.value.appId, yield* privateKey, now);
      const installation = yield* installationId(jwt);
      const raw = yield* send(
        "POST",
        jwt,
        `${GITHUB_API}/app/installations/${installation}/access_tokens`,
        {
          repositories: [GITHUB_APP_NAME],
          permissions: { contents: "read", metadata: "read" },
        },
      );
      const issued = yield* decodeAccessToken(raw).pipe(Effect.mapError(() => githubError));
      return {
        token: issued.token,
        expiresAt: issued.expires_at,
        repository: "Flame119052/tess" as const,
      };
    },
  );

  return GitHubAppBroker.of({ installUrl, begin, complete, allow, revoke, reset, issue });
});

export const layer = Layer.effect(GitHubAppBroker, make);
