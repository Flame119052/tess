import {
  AuthMcpClientAccess,
  AuthMcpRegistrationError,
  AuthMcpTokenError,
  EnvironmentHttpApi,
  EnvironmentId,
  type ExecutionEnvironmentCapabilities,
  isManagedSettingPath,
  managedPolicyDeniedMessage,
  MCP_PEER_LINK_SOFTWARE_ID,
  type PeerLink,
  type PeerLinkCreateInput,
  PeerLinkError,
  type PeerLinkName,
  type PeerAutoLinkOfferInput,
  type PeerAutoLinkOfferResult,
  type PeerAutoLinkPreflightInput,
  type PeerAutoLinkPreflightResult,
  type PeerLinkSummary,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import { isLocalLoopbackHost, isTailnetHost } from "@t3tools/shared/hostClassification";
import * as HostProcess from "@t3tools/shared/HostProcess";

import { makePeerAutoLink, type PeerAutoLink } from "./PeerAutoLink.ts";
import { autoLinkMayReceive, peerLinkMayCreate, peerTopologyKind } from "./PeerTopology.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitHubAppBroker from "../github/GitHubAppBroker.ts";
import * as PeerNameLookup from "./PeerNameLookup.ts";

const PeerHttpApi = HttpApi.make(EnvironmentHttpApi.identifier)
  .add(EnvironmentHttpApi.groups.metadata)
  .add(EnvironmentHttpApi.groups.mcpOAuth)
  .annotateMerge(EnvironmentHttpApi.annotations);

/** The redirect registered for a link. Nothing ever listens there: the code comes back in the response. */
const LINK_REDIRECT_URI = "http://127.0.0.1/t3code-peer-link";
/**
 * How long a peer's descriptor or MCP handshake may take before a route counts
 * as unreachable. A tailnet or relayed route to a machine that is waking up takes longer.
 */
export const probeTimeout = (origin: string) =>
  URL.canParse(origin) && isLocalLoopbackHost(new URL(origin).hostname)
    ? Duration.seconds(3)
    : Duration.seconds(10);
/**
 * How long a listing waits on a loopback or LAN address. A tailnet name gets
 * `probeTimeout` instead: a MagicDNS round trip has been measured past 3 seconds
 * while the peer's own loopback still answered in under a second, and the
 * shorter budget listed that live link as unreachable.
 */
const LIST_PROBE_TIMEOUT = Duration.seconds(3);

/** The budget `list` gives one link. Tailnet addresses share the real-call budget. */
const listProbeTimeout = (urls: ReadonlyArray<string>) => {
  const tailnet = urls.find((url) => {
    const parsed = URL.parse(url);
    return parsed !== null && isTailnetHost(parsed.hostname);
  });
  return tailnet === undefined ? LIST_PROBE_TIMEOUT : probeTimeout(tailnet);
};

const RECENTLY_REACHED = Duration.minutes(15);

/** Node's TLS verification code in a failed request's cause chain, if any. */
export const certificateErrorCode = (error: unknown) => {
  let current = error;
  for (let depth = 0; depth < 6 && Predicate.isObject(current); depth++) {
    if (
      Predicate.hasProperty(current, "code") &&
      typeof current.code === "string" &&
      /CERT|SELF_SIGNED|UNABLE_TO_(GET|VERIFY)|INVALID_(CA|PURPOSE)|PATH_LENGTH_EXCEEDED|HOSTNAME_MISMATCH/.test(
        current.code,
      )
    )
      return current.code;
    current = Predicate.hasProperty(current, "cause") ? current.cause : undefined;
  }
  return undefined;
};

/** A usable link: where to reach the peer and the token to send there. */
export interface ResolvedPeerLink {
  readonly link: PeerLink;
  /** The first address that answered as this peer. */
  readonly url: string;
  readonly token: string;
  /** What the peer said it can do when it answered. */
  readonly capabilities: ExecutionEnvironmentCapabilities;
}

/** What a link's session is called in the peer's Connections, before this environment's label. */
export const LINK_CLIENT_NAME_PREFIX = "Tess · ";

export const LINKED_ENVIRONMENTS_OFF =
  "Linked environments is off on this machine. Turn it on in Settings → Labs.";

/**
 * Links from this environment to others. Linking signs this environment in to
 * the peer's `/mcp` as an outside agent with a pairing code from the peer, the
 * same MCP OAuth flow an outside agent uses, without a browser. The peer's
 * session token is kept in the server secret store; the table keeps the rest.
 */
export class PeerLinks extends Context.Service<
  PeerLinks,
  {
    /** Whether the Linked environments beta (Settings → Labs) is on here. */
    readonly enabled: Effect.Effect<boolean>;
    /** Whether automatic introductions between linked machines are on here. */
    readonly autoLinkEnabled: Effect.Effect<boolean>;
    /** Whether this environment was removed here, so no automatic introduction may relink it. */
    readonly autoLinkRemoved: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<boolean, PeerLinkError>;
    /** This environment's enrolled home machines; empty keeps the legacy mesh. */
    readonly homeEnvironments: Effect.Effect<ReadonlyArray<EnvironmentId>>;
    readonly link: (
      input: PeerLinkCreateInput,
      options?: {
        /** Records the link as introduced automatically by this machine, not made by hand. */
        readonly autoViaEnvironmentId?: EnvironmentId;
        readonly autoViaLabel?: string;
      },
    ) => Effect.Effect<PeerLink, PeerLinkError>;
    /**
     * Links like `link`, except that a machine whose link has not expired is
     * left as it is, with its pairing code unused.
     */
    readonly linkUnlessLinked: (input: PeerLinkCreateInput) => Effect.Effect<
      {
        readonly link: PeerLink;
        readonly alreadyLinked: boolean;
        readonly replacedLinkedAt?: string;
      },
      PeerLinkError
    >;
    readonly list: Effect.Effect<ReadonlyArray<PeerLinkSummary>, PeerLinkError>;
    /** The unexpired links' names, from what is stored, without asking any peer. */
    readonly names: Effect.Effect<ReadonlyArray<PeerLinkName>, PeerLinkError>;
    /** The stored link, without asking the peer whether it answers. */
    readonly get: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<Option.Option<PeerLink>, PeerLinkError>;
    /**
     * Forgets the link here, then asks the peer to end its session. `expectedLinkedAt`
     * deletes only the link stored at that instant, so a replacement linked meanwhile is
     * left alone; `recordRemoval: false` undoes a failed link without blocking relinks.
     */
    readonly unlink: (
      environmentId: EnvironmentId,
      options?: {
        readonly recordRemoval?: boolean;
        readonly expectedLinkedAt?: DateTime.Utc;
      },
    ) => Effect.Effect<{ readonly removed: boolean; readonly endedThere: boolean }, PeerLinkError>;
    /** An address that answers as the linked peer, with its token, ready to call. */
    readonly resolve: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<ResolvedPeerLink, PeerLinkError>;
    /**
     * Records the outcome of a call, so listing shows whether the peer answered last time.
     * `expectedLinkedAt` keeps a late reply's grant from overwriting its replacement.
     */
    readonly recordOutcome: (
      environmentId: EnvironmentId,
      outcome: { readonly error: string | null },
      options?: { readonly expectedLinkedAt?: DateTime.Utc },
    ) => Effect.Effect<void>;
    /** The stored grant cannot be used again: it shows as expired until linked again. */
    readonly requireRelink: (
      environmentId: EnvironmentId,
      options?: { readonly expectedLinkedAt?: DateTime.Utc },
    ) => Effect.Effect<void>;
    /** Whether provider sign-ins may be sent to this linked machine. Off still allows install tells. */
    readonly setProviderLoginSync: (
      environmentId: EnvironmentId,
      enabled: boolean,
      expectedLinkedAt?: DateTime.Utc,
    ) => Effect.Effect<PeerLink, PeerLinkError>;
    /**
     * Records a later end the peer gives the link's session: using a link renews it there.
     * `expectedLinkedAt` keeps a late reply's grant from extending its replacement.
     */
    readonly recordExpiry: (
      environmentId: EnvironmentId,
      expiresAt: DateTime.Utc,
      options?: { readonly expectedLinkedAt?: DateTime.Utc },
    ) => Effect.Effect<void>;
    /** The stored links as they are, without asking any peer whether it answers. */
    readonly storedLinks: Effect.Effect<ReadonlyArray<PeerLink>, PeerLinkError>;
    /**
     * Offers a machine just linked here to the other machines this one links
     * to at full access, both ways. A manual link's caller runs this after
     * linking; `link` also starts it in the background.
     */
    readonly introduceAutoLinks: (newEnvironmentId: EnvironmentId) => Effect.Effect<void>;
    /** Retries introductions a member could not take yet, such as one that was asleep. */
    readonly retryAutoLinkOffers: Effect.Effect<void>;
    /** Whether an automatic introduction would be taken here, without creating anything. */
    readonly receiveAutoLinkPreflight: (
      caller: {
        readonly peerLink: boolean;
        readonly access: AuthMcpClientAccess;
        readonly peerEnvironmentId?: EnvironmentId;
      },
      input: PeerAutoLinkPreflightInput,
    ) => Effect.Effect<PeerAutoLinkPreflightResult, PeerLinkError>;
    /** Takes an automatic introduction from the machine carrying it over its link here. */
    readonly receiveAutoLinkOffer: (
      caller: {
        readonly peerLink: boolean;
        readonly access: AuthMcpClientAccess;
        readonly peerEnvironmentId?: EnvironmentId;
      },
      offer: PeerAutoLinkOfferInput,
    ) => Effect.Effect<PeerAutoLinkOfferResult, PeerLinkError>;
  }
>()("t3/peer/PeerLinks") {}

interface PeerLinkRow {
  readonly environment_id: string;
  readonly secret_name: string;
  readonly label: string;
  readonly urls_json: string;
  readonly access: string;
  readonly linked_at: string;
  readonly expires_at: string;
  readonly last_reached_at: string | null;
  readonly last_error: string | null;
  readonly fenced: number;
  readonly auto_via_environment_id: string | null;
  readonly auto_via_label: string | null;
  readonly provider_login_sync?: number | null;
}

const decodeUrls = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(Schema.String)));
const encodeUrls = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));
const decodeAccess = Schema.decodeUnknownEffect(AuthMcpClientAccess);

/** Fails with a fixed storage error that keeps its cause; the log gets the details. */
const failStorage = (cause: unknown) =>
  Effect.logWarning("Peer link storage failed", cause).pipe(
    Effect.andThen(
      Effect.fail(
        new PeerLinkError({
          reason: "storage",
          message:
            "Linked environments could not be read or saved here. The server log has details.",
          cause,
        }),
      ),
    ),
  );

/**
 * The base URL a peer is reached at, normalised to its origin. The pairing
 * code and then the link's token travel to it, so plain http is accepted only
 * where the network already encrypts: this machine, or a Tailscale address.
 */
const peerOrigin = (url: string) => {
  const parsed = URL.parse(url);
  if (parsed === null || (parsed.protocol !== "https:" && parsed.protocol !== "http:")) {
    return Effect.fail(
      new PeerLinkError({
        reason: "unreachable",
        // Never the address as given: it may hold a username, password or query.
        message: "That address is not an http or https address.",
      }),
    );
  }
  if (
    parsed.protocol === "http:" &&
    !isLocalLoopbackHost(parsed.hostname) &&
    !isTailnetHost(parsed.hostname)
  ) {
    return Effect.fail(
      new PeerLinkError({
        reason: "unreachable",
        message: `${parsed.origin} is plain http, which would send the link's credentials unencrypted. Use its https address, or its Tailscale address.`,
      }),
    );
  }
  return Effect.succeed(parsed.origin);
};

/** The system error under a failed connection, such as ECONNREFUSED or ENOTFOUND. */
const connectionCode = (cause: unknown) =>
  [cause, Predicate.hasProperty(cause, "cause") ? cause.cause : undefined]
    .map((error) => (Predicate.hasProperty(error, "code") ? error.code : undefined))
    .find(Predicate.isString);

/** Why `origin` did not answer as T3 Code, short enough for a toast. Never echoes a body. */
const probeFailure = (
  origin: string,
  error: HttpClientError.HttpClientError | Schema.SchemaError | Cause.TimeoutError,
  timeout: Duration.Duration,
) => {
  const unreachable = (message: string) => new PeerLinkError({ reason: "unreachable", message });
  const certificate = certificateErrorCode(error);
  if (certificate !== undefined) {
    return unreachable(`${origin} presented a certificate this machine rejected (${certificate}).`);
  }
  if (Cause.isTimeoutError(error)) {
    return unreachable(`${origin} did not answer within ${Duration.toSeconds(timeout)} seconds.`);
  }
  if (HttpClientError.isHttpClientError(error) && error.reason._tag === "TransportError") {
    const code = connectionCode(error.reason.cause);
    return unreachable(
      code === undefined ? `${origin} did not answer.` : `${origin} did not answer (${code}).`,
    );
  }
  return new PeerLinkError({
    reason: "not_a_t3_environment",
    message: `${origin} answered, but not as a Tess environment this version understands.`,
  });
};

/** Whether a host is this machine's own loopback. Tests serve their peers there, so they narrow it. */
export const LoopbackHost = Context.Reference<(host: string) => boolean>(
  "t3/peer/PeerLinks/LoopbackHost",
  { defaultValue: () => isLocalLoopbackHost },
);

/** Whether a peer holds a linked agent to its limits and keeps its work within its link. */
const linkLimitsHold = (peer: { readonly capabilities: ExecutionEnvironmentCapabilities }) =>
  peer.capabilities.mcpModeLimitHeader === true && peer.capabilities.linkFence === true;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const httpClient = yield* HttpClient.HttpClient;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  // Optional: compositions without the broker simply have no grants to revoke.
  const githubApp = yield* Effect.serviceOption(GitHubAppBroker.GitHubAppBroker);
  // Optional for the same reason: unlink still forgets the link without it.
  const environmentAuth = yield* Effect.serviceOption(EnvironmentAuth.EnvironmentAuth);
  const isOwnLoopback = yield* LoopbackHost;
  const enabled = serverSettings.getSettings.pipe(
    Effect.map((settings) => settings.linkedEnvironmentsEnabled),
    Effect.orElseSucceed(() => false),
  );
  const autoLinkEnabled = serverSettings.getSettings.pipe(
    Effect.map((settings) => settings.autoLinkEnvironmentsEnabled),
    Effect.orElseSucceed(() => false),
  );
  const homeEnvironments = serverSettings.getSettings.pipe(
    Effect.map((settings) => settings.homeEnvironmentIds),
    Effect.orElseSucceed(() => [] as ReadonlyArray<EnvironmentId>),
  );
  // Filled in once the service below exists; a link made meanwhile introduces nothing.
  const autoLinkRef: { -readonly [K in keyof PeerAutoLink]: PeerAutoLink[K] } = {
    introduce: () => Effect.void,
    retryPending: Effect.void,
    receive: () =>
      Effect.fail(
        new PeerLinkError({
          reason: "storage",
          message: "Automatic linking is not available here.",
        }),
      ),
    receivePreflight: () =>
      Effect.fail(
        new PeerLinkError({
          reason: "storage",
          message: "Automatic linking is not available here.",
        }),
      ),
  };

  const policy = serverSettings.managedPolicy;
  const policyDenial =
    policy !== undefined && isManagedSettingPath(policy, "linkedEnvironmentsEnabled")
      ? enabled.pipe(
          Effect.map((on) =>
            on ? undefined : managedPolicyDeniedMessage(policy.organization, "linked environments"),
          ),
        )
      : Effect.undefined;

  /** A fresh name for one link's token; the row records it. */
  const newSecretName = random.randomBytes(16).pipe(
    Effect.map((bytes) => `peer-link-${Hex.encode(bytes)}`),
    Effect.orDie,
  );

  // Only the origin `peerOrigin` checked may receive a pairing code or token:
  // a redirect could forward them anywhere, including plain http.
  // Their connections look names up through the peer gate, so names the resolver does not
  // answer cannot hold up other outbound requests.
  const clock = yield* Clock.clockWith(Effect.succeed);
  const peerNameResolver =
    (yield* PeerNameLookup.Resolver) ??
    (yield* Effect.acquireRelease(
      Effect.all({
        executable: HostProcess.ExecutablePath,
        isExecutable: HostProcess.IsExecutable,
        environment: HostProcess.Environment,
        platform: HostProcess.Platform,
      }).pipe(Effect.map(PeerNameLookup.makeWorkerResolver)),
      (resolver) => Effect.sync(resolver.close),
    ));
  const peerNames = PeerNameLookup.make(peerNameResolver, () => clock.currentTimeMillisUnsafe());
  const peerFetch = yield* Effect.acquireRelease(
    Effect.sync(() => PeerNameLookup.makeFetch(peerNames.lookup)),
    (made) => Effect.promise(() => made.close()),
  );
  const peerHttpClient = HttpClient.transform(httpClient, (response) =>
    response.pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.provideService(FetchHttpClient.Fetch, peerFetch.fetch),
    ),
  );

  const clientFor = (origin: string) =>
    HttpApiClient.make(PeerHttpApi, { baseUrl: origin }).pipe(
      Effect.provideService(HttpClient.HttpClient, peerHttpClient),
    );

  /** The environment answering at `origin`, or why nothing there answers as T3 Code. */
  const probe = (origin: string) => {
    const timeout = probeTimeout(origin);
    return clientFor(origin).pipe(
      Effect.flatMap((client) => client.metadata.descriptor()),
      // A brief network drop must not list a live peer as down; the timeout still bounds both tries.
      Effect.retry({
        times: 1,
        schedule: Schedule.spaced("1 second"),
        while: (error) => certificateErrorCode(error) === undefined,
      }),
      Effect.timeout(timeout),
      // No cause: a decode error can carry the response body to the client.
      Effect.mapError((error) => probeFailure(origin, error, timeout)),
    );
  };

  /** Whether `url` answers as `environmentId`, counting any failure as no. */
  const answersAs = Effect.fn("PeerLinks.answersAs")(function* (
    url: string,
    environmentId: EnvironmentId,
  ) {
    const found = yield* probe(url).pipe(Effect.option);
    return Option.filter(found, (peer) => peer.environmentId === environmentId);
  });

  const toLink = Effect.fn("PeerLinks.toLink")(function* (row: PeerLinkRow) {
    return {
      environmentId: EnvironmentId.make(row.environment_id),
      label: row.label,
      urls: yield* decodeUrls(row.urls_json),
      access: yield* decodeAccess(row.access),
      linkedAt: DateTime.makeUnsafe(row.linked_at),
      // Its stored grant cannot be used again, whether it predates fencing or the
      // peer refused it: like an expired link, only a new pairing code brings it back.
      expiresAt: DateTime.makeUnsafe(row.fenced === 1 ? row.expires_at : row.linked_at),
      ...(row.fenced === 1 ? {} : { relinkRequired: true }),
      lastReachedAt: row.last_reached_at === null ? null : DateTime.makeUnsafe(row.last_reached_at),
      lastError: row.last_error,
      ...(row.auto_via_environment_id
        ? {
            autoLinkedViaEnvironmentId: EnvironmentId.make(row.auto_via_environment_id),
            autoLinkedViaLabel: row.auto_via_label ?? "",
          }
        : {}),
      providerLoginSync: row.provider_login_sync === 1,
      ...(row.provider_login_sync === 0 ? { providerLoginSyncInherited: true } : {}),
    } satisfies PeerLink;
  }, Effect.catch(failStorage));

  const readRows = sql<PeerLinkRow>`
    SELECT * FROM peer_environment_links ORDER BY label, environment_id
  `.pipe(NodeSqliteClient.readOnly, Effect.catch(failStorage));

  const readRow = (environmentId: EnvironmentId) =>
    sql<PeerLinkRow>`
      SELECT * FROM peer_environment_links WHERE environment_id = ${environmentId}
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.catch(failStorage),
      Effect.map((rows) => Option.fromNullishOr(rows[0])),
    );

  const isAutoLinkRemoved = (environmentId: EnvironmentId) =>
    sql<{ environment_id: string }>`
      SELECT environment_id FROM peer_link_tombstones
      WHERE environment_id = ${environmentId}
    `.pipe(
      Effect.catch(failStorage),
      Effect.map((rows) => rows.length > 0),
    );

  /** Signs in to the peer's `/mcp` with a pairing code: register, decide, exchange. */
  const signIn = Effect.fn("PeerLinks.signIn")(
    function* (
      origin: string,
      input: PeerLinkCreateInput,
      clientName: string,
      localEnvironmentId: EnvironmentId,
    ) {
      const client = yield* clientFor(origin);
      // Only the peer's own refusals are rejections. A dropped connection or
      // an answer this version cannot read is classified below.
      const registered = yield* client.mcpOAuth
        .register({
          payload: {
            client_name: clientName,
            redirect_uris: [LINK_REDIRECT_URI],
            software_id: MCP_PEER_LINK_SOFTWARE_ID,
            peer_environment_id: localEnvironmentId,
          },
        })
        .pipe(
          // A plain Schema.Error has no tag to catch by.
          Effect.catchIf(Schema.is(AuthMcpRegistrationError), (error) =>
            Effect.fail(
              new PeerLinkError({
                reason: "pairing_rejected",
                message: `The peer refused to register this environment: ${error.message}`,
              }),
            ),
          ),
        );
      const verifier = Base64Url.encode(yield* random.randomBytes(32));
      const challenge = Base64Url.encode(
        yield* digest.digest(Digest.sha256, new TextEncoder().encode(verifier)).pipe(Effect.orDie),
      );
      const state = Base64Url.encode(yield* random.randomBytes(16));
      const resource = `${origin}/mcp`;
      const decided = yield* client.mcpOAuth
        .decision({
          headers: {},
          payload: {
            authorization: {
              response_type: "code",
              client_id: registered.client_id,
              redirect_uri: LINK_REDIRECT_URI,
              code_challenge: challenge,
              code_challenge_method: "S256",
              state: Redacted.make(state),
              resource,
            },
            decision: { _tag: "pairing-code", access: input.access, code: input.pairingCode },
          },
        })
        .pipe(
          Effect.catchTags({
            AuthMcpApprovalError: (error) =>
              Effect.fail(
                new PeerLinkError({ reason: "pairing_rejected", message: error.message }),
              ),
          }),
        );
      const redirect = URL.parse(decided.redirectTo);
      if (redirect === null) {
        return yield* new PeerLinkError({
          reason: "incompatible",
          message: `${origin} answered the sign-in with an address this version cannot read. Update both environments.`,
        });
      }
      const code = redirect.searchParams.get("code");
      if (code === null || redirect.searchParams.get("state") !== state) {
        return yield* new PeerLinkError({
          reason: "pairing_rejected",
          message:
            redirect.searchParams.get("error_description") ??
            "The peer did not approve the link. Check the pairing code and try again.",
        });
      }
      return yield* client.mcpOAuth
        .token({
          payload: {
            grant_type: "authorization_code",
            code: Redacted.make(code),
            redirect_uri: LINK_REDIRECT_URI,
            client_id: registered.client_id,
            code_verifier: Redacted.make(verifier),
            resource,
          },
        })
        .pipe(
          Effect.catchIf(Schema.is(AuthMcpTokenError), (error) =>
            Effect.fail(
              new PeerLinkError({
                reason: "pairing_rejected",
                message: `The peer refused the sign-in: ${error.message}`,
              }),
            ),
          ),
        );
    },
    (effect, origin) =>
      effect.pipe(
        // Endpoint errors are mapped above; what is left is the transport or an
        // answer this version cannot decode.
        Effect.catchTags({
          SchemaError: (cause) =>
            Effect.fail(
              new PeerLinkError({
                reason: "incompatible",
                message: `${origin} answered in a shape this version does not understand. Update both environments.`,
                cause,
              }),
            ),
          HttpClientError: (cause) =>
            Effect.fail(
              new PeerLinkError({
                reason: "unreachable",
                message: `${origin} stopped answering while linking.`,
                cause,
              }),
            ),
        }),
      ),
  );

  /**
   * The addresses that answer as `environmentId`, in the order given, with
   * what the first one answered. Addresses this environment would not send
   * credentials to are skipped; when none answers as it, the failure says why
   * for each.
   */
  const answeringAs = Effect.fn("PeerLinks.answeringAs")(function* (
    urls: ReadonlyArray<string>,
    environmentId: EnvironmentId,
    name: string,
  ) {
    const checked = yield* Effect.forEach(
      urls,
      (url) =>
        Effect.gen(function* () {
          const origin = yield* peerOrigin(url);
          // Loopback is this machine, where anything may answer as the one picked.
          if (isOwnLoopback(new URL(origin).hostname)) {
            return yield* new PeerLinkError({
              reason: "unreachable",
              message: `${origin} is this machine, not ${name}.`,
            });
          }
          const descriptor = yield* probe(origin);
          if (descriptor.environmentId !== environmentId) {
            return yield* new PeerLinkError({
              reason: "unreachable",
              message: `${origin} answered as another environment, ${descriptor.label}.`,
              answeredAs: descriptor.label,
            });
          }
          return { origin, descriptor };
        }).pipe(Effect.result),
      { concurrency: "unbounded" },
    );
    const matching = checked.flatMap((result) =>
      Result.isSuccess(result) ? [result.success] : [],
    );
    const first = matching[0];
    if (first === undefined) {
      const failures = checked.flatMap((result) =>
        Result.isFailure(result) ? [result.failure] : [],
      );
      const answeredAs = failures.find((failure) => failure.answeredAs !== undefined)?.answeredAs;
      return yield* new PeerLinkError({
        reason: "unreachable",
        message: `This environment could not reach ${name}: ${failures.map((failure) => failure.message).join(" ")}`,
        ...(answeredAs === undefined ? {} : { answeredAs }),
      });
    }
    // Each address is kept once, even when two spellings share an origin.
    const origins = [...new Set(matching.map((found) => found.origin))];
    return { primary: first.origin, peer: first.descriptor, origins };
  });

  /** The peer at `url`, with every address checked for credentials first. */
  const answeringAt = Effect.fn("PeerLinks.answeringAt")(function* (urls: ReadonlyArray<string>) {
    const origins = yield* Effect.forEach(urls, peerOrigin);
    const primary = origins[0]!;
    return { primary, peer: yield* probe(primary), origins };
  });

  /** Linking is the onboarding step, so an unlocked lab is turned on instead of refusing. */
  const enableForOnboarding = Effect.fn("PeerLinks.enableForOnboarding")(function* () {
    if (yield* enabled) return;
    if (policy !== undefined && isManagedSettingPath(policy, "linkedEnvironmentsEnabled")) {
      return yield* new PeerLinkError({
        reason: "disabled",
        message: managedPolicyDeniedMessage(policy.organization, "linked environments"),
      });
    }
    yield* serverSettings.updateSettings({ linkedEnvironmentsEnabled: true }).pipe(
      Effect.mapError(
        (cause) =>
          new PeerLinkError({
            reason: "storage",
            message: "Linked environments could not be turned on here. The server log has details.",
            cause,
          }),
      ),
    );
  });

  const staleLink = () =>
    new PeerLinkError({
      reason: "pairing_rejected",
      message: "This link has changed. Refresh linked machines and try again.",
    });

  const renewalFor = Effect.fn("PeerLinks.renewalFor")(function* (
    input: PeerLinkCreateInput,
    urls: ReadonlyArray<string>,
  ) {
    if (input.renewLinkedAt === undefined) return undefined;
    if (input.expectedEnvironmentId === undefined) return yield* staleLink();
    const row = yield* readRow(input.expectedEnvironmentId);
    if (Option.isNone(row)) return yield* staleLink();
    const saved = yield* toLink(row.value);
    if (
      saved.access !== input.access ||
      !DateTime.Equivalence(saved.linkedAt, input.renewLinkedAt) ||
      saved.urls.length !== urls.length ||
      saved.urls.some((url, index) => url !== urls[index]) ||
      DateTime.isGreaterThan(saved.expiresAt, yield* DateTime.now)
    ) {
      return yield* staleLink();
    }
    return row.value;
  });

  const linkWith = Effect.fn("PeerLinks.link")(function* (
    input: PeerLinkCreateInput,
    keepLinked: boolean,
    autoVia: { readonly environmentId: EnvironmentId; readonly label: string } | undefined,
  ) {
    // An automatic link never turns Linked environments on: both switches
    // must already be on here, checked before anything is probed or signed in.
    if (autoVia !== undefined) {
      if (!(yield* enabled)) {
        return yield* new PeerLinkError({ reason: "disabled", message: LINKED_ENVIRONMENTS_OFF });
      }
      if (!(yield* autoLinkEnabled)) {
        return yield* new PeerLinkError({
          reason: "disabled",
          message:
            "Automatic linking is off on this machine. Turn it on in Settings → Labs to accept an introduction.",
        });
      }
    } else {
      // A worker never creates an outgoing link, by hand or by answer card —
      // refused before an address is probed or a code redeemed, and again
      // below where the link row commits.
      const selfDescriptor = yield* environment.getDescriptor;
      if (!peerLinkMayCreate(selfDescriptor.environmentId, yield* homeEnvironments)) {
        return yield* new PeerLinkError({
          reason: "pairing_rejected",
          message:
            "This machine is a worker, not an enrolled home machine, so it does not link to other machines.",
        });
      }
      if (input.renewLinkedAt === undefined) yield* enableForOnboarding();
    }
    const urls = [input.url, ...(input.alternateUrls ?? [])];
    const renewal = yield* renewalFor(input, urls);
    if (renewal !== undefined && !(yield* enabled)) {
      return yield* new PeerLinkError({ reason: "disabled", message: LINKED_ENVIRONMENTS_OFF });
    }
    // The user picked a machine: link through the addresses that answer as
    // it, so one that now answers as another never receives the pairing code.
    const { primary, peer, origins } =
      input.expectedEnvironmentId === undefined
        ? yield* answeringAt(urls)
        : yield* answeringAs(
            urls,
            input.expectedEnvironmentId,
            input.expectedLabel ?? input.expectedEnvironmentId,
          );
    const row = yield* readRow(peer.environmentId);
    const stored = Option.isSome(row) ? yield* toLink(row.value) : undefined;
    const current =
      stored !== undefined && DateTime.isGreaterThan(stored.expiresAt, yield* DateTime.now)
        ? stored
        : undefined;
    if (keepLinked && current !== undefined) {
      // Linking a machine by hand, even to keep the link it has, undoes a removal.
      if (autoVia === undefined) {
        yield* sql`
          DELETE FROM peer_link_tombstones WHERE environment_id = ${peer.environmentId}
        `.pipe(Effect.ignoreCause({ log: true }));
      }
      return { link: current, alreadyLinked: true };
    }
    // Anything can answer as a linked machine, so an address alone renews its
    // link only where the link already reaches it, and never moves it.
    if (
      input.expectedEnvironmentId === undefined &&
      current !== undefined &&
      !current.urls.includes(primary)
    ) {
      return yield* new PeerLinkError({
        reason: "pairing_rejected",
        message: `${primary} answers as ${current.label}, which is already linked at another address. If ${current.label} moved, forget that link first.`,
      });
    }
    const self = yield* environment.getDescriptor;
    if (peer.environmentId === self.environmentId) {
      return yield* new PeerLinkError({
        reason: "self",
        message: "That address is this environment.",
      });
    }
    if (!linkLimitsHold(peer)) {
      return yield* new PeerLinkError({
        reason: "incompatible",
        message: `${peer.label} runs a Tess version that cannot keep a linked agent's limits. Update it, then link again.`,
      });
    }
    if (autoVia !== undefined) {
      if (yield* isAutoLinkRemoved(peer.environmentId)) {
        return yield* new PeerLinkError({
          reason: "pairing_rejected",
          message: `${peer.label} was removed on this machine, so it is not linked again automatically. Link it by hand if that was a mistake.`,
        });
      }
      // The last word before an automatic link commits: this machine must be
      // allowed to take this offer right now, whatever the offer claims.
      const homes = yield* homeEnvironments;
      if (!autoLinkMayReceive(self.environmentId, homes, autoVia.environmentId)) {
        return yield* new PeerLinkError({
          reason: "pairing_rejected",
          message:
            peerTopologyKind(self.environmentId, homes) === "worker"
              ? "This machine is a worker, not an enrolled home machine, so it does not link automatically."
              : `${autoVia.label || autoVia.environmentId} is not an enrolled home machine, so its introduction is not accepted.`,
        });
      }
    }
    const issued = yield* signIn(
      primary,
      input,
      `${LINK_CLIENT_NAME_PREFIX}${self.label}`,
      self.environmentId,
    );
    const now = yield* DateTime.now;
    const linked: PeerLink = {
      environmentId: peer.environmentId,
      label: peer.label,
      urls: origins,
      access: input.access,
      linkedAt: now,
      expiresAt: DateTime.add(now, { seconds: issued.expires_in }),
      lastReachedAt: now,
      lastError: null,
      ...(autoVia === undefined
        ? {}
        : { autoLinkedViaEnvironmentId: autoVia.environmentId, autoLinkedViaLabel: autoVia.label }),
    };
    // The token goes under a name of its own before the row points at it,
    // so the row and its token are replaced together.
    const secretName = yield* newSecretName;
    yield* secrets
      .set(secretName, new TextEncoder().encode(issued.access_token))
      .pipe(Effect.catch(failStorage));
    // A token no row names could never be removed.
    const previous = yield* Effect.gen(function* () {
      const urlsJson = yield* encodeUrls(origins).pipe(Effect.catch(failStorage));
      // The fleet can be reconfigured while the peer is probed and signed in,
      // so the role checks run again where the link row commits.
      const homesNow = yield* homeEnvironments;
      if (
        !peerLinkMayCreate(self.environmentId, homesNow) ||
        (autoVia !== undefined &&
          !autoLinkMayReceive(self.environmentId, homesNow, autoVia.environmentId))
      ) {
        return yield* new PeerLinkError({
          reason: "pairing_rejected",
          message: "This link no longer fits the enrolled home machines configured here.",
        });
      }
      // Never recreate a forgotten link or replace a newer grant while reconnecting.
      if (renewal !== undefined) {
        const [updated] = yield* sql<PeerLinkRow>`
          UPDATE peer_environment_links
          SET secret_name = ${secretName}, fenced = 1, label = ${linked.label},
              urls_json = ${urlsJson}, linked_at = ${DateTime.formatIso(now)},
              expires_at = ${DateTime.formatIso(linked.expiresAt)},
              last_reached_at = ${DateTime.formatIso(now)}, last_error = NULL
          WHERE environment_id = ${linked.environmentId} AND secret_name = ${renewal.secret_name}
            AND access = ${renewal.access} AND urls_json = ${renewal.urls_json}
            AND (fenced = 0 OR expires_at <= ${DateTime.formatIso(now)})
          RETURNING *
        `.pipe(Effect.catch(failStorage));
        if (updated === undefined) return yield* staleLink();
        return Option.some({ ...renewal, provider_login_sync: updated.provider_login_sync ?? 0 });
      }
      // When pairing only if needed, never replace a link which appeared during sign-in.
      const previous = keepLinked ? row : yield* readRow(peer.environmentId);
      const [saved] = yield* sql<{ environment_id: string }>`
        INSERT INTO peer_environment_links (
          environment_id, secret_name, label, urls_json, access, linked_at, expires_at,
          last_reached_at, last_error, fenced, auto_via_environment_id, auto_via_label,
          provider_login_sync
        ) VALUES (
          ${linked.environmentId}, ${secretName}, ${linked.label}, ${urlsJson}, ${linked.access},
          ${DateTime.formatIso(linked.linkedAt)}, ${DateTime.formatIso(linked.expiresAt)},
          ${DateTime.formatIso(now)}, NULL, 1,
          ${autoVia === undefined ? null : autoVia.environmentId},
          ${autoVia === undefined ? null : autoVia.label},
          0
        )
        ON CONFLICT (environment_id) DO UPDATE SET
          secret_name = excluded.secret_name,
          fenced = excluded.fenced,
          label = excluded.label,
          urls_json = excluded.urls_json,
          access = excluded.access,
          linked_at = excluded.linked_at,
          expires_at = excluded.expires_at,
          last_reached_at = excluded.last_reached_at,
          last_error = NULL,
          auto_via_environment_id = excluded.auto_via_environment_id,
          auto_via_label = excluded.auto_via_label,
          provider_login_sync = CASE
            WHEN peer_environment_links.provider_login_sync = -1 THEN -1
            WHEN excluded.access = 'full-access' THEN peer_environment_links.provider_login_sync
            ELSE 0
          END
        ${
          keepLinked
            ? sql`WHERE peer_environment_links.secret_name = ${Option.isSome(previous) ? previous.value.secret_name : null}
            AND (peer_environment_links.fenced = 0 OR peer_environment_links.expires_at <= ${DateTime.formatIso(now)})`
            : sql``
        }
        RETURNING environment_id
      `.pipe(Effect.catch(failStorage));
      if (saved === undefined) return yield* staleLink();
      if (autoVia === undefined) {
        yield* sql`
          DELETE FROM peer_link_tombstones WHERE environment_id = ${linked.environmentId}
        `.pipe(Effect.ignoreCause({ log: true }));
      }
      return previous;
    }).pipe(Effect.onError(() => secrets.remove(secretName).pipe(Effect.ignore)));
    // Linking again replaces the old token. A racing link may leave its own
    // behind; it is unused either way.
    if (Option.isSome(previous) && previous.value.secret_name !== secretName) {
      yield* secrets.remove(previous.value.secret_name).pipe(Effect.ignore);
    }
    // A machine linked by hand is offered to the rest of the mesh. Links made
    // from an introduction do not fan out again; the machine that introduced
    // them already offered them everywhere it links.
    if (renewal === undefined && autoVia === undefined && linked.access === "full-access") {
      const storedCount = yield* readRows.pipe(
        Effect.map((rows) => rows.length),
        Effect.orElseSucceed(() => 0),
      );
      if (storedCount > 1 && (yield* autoLinkEnabled)) {
        yield* Effect.forkDetach(autoLinkRef.introduce(linked.environmentId)).pipe(Effect.ignore);
      }
    }
    const providerLoginSync =
      linked.access === "full-access" &&
      Option.isSome(previous) &&
      previous.value.provider_login_sync === 1;
    return {
      link: {
        ...linked,
        providerLoginSync,
        ...(!providerLoginSync &&
        (Option.isNone(previous) ||
          (previous.value.provider_login_sync !== -1 &&
            (linked.access !== "full-access" || previous.value.provider_login_sync === 0)))
          ? { providerLoginSyncInherited: true }
          : {}),
      },
      alreadyLinked: false,
      ...(Option.isSome(previous) ? { replacedLinkedAt: previous.value.linked_at } : {}),
    };
  });

  const link: PeerLinks["Service"]["link"] = (input, options) =>
    linkWith(
      input,
      false,
      options?.autoViaEnvironmentId === undefined
        ? undefined
        : {
            environmentId: options.autoViaEnvironmentId,
            label: options.autoViaLabel ?? "",
          },
    ).pipe(Effect.map((result) => result.link));
  const linkUnlessLinked: PeerLinks["Service"]["linkUnlessLinked"] = (input) =>
    linkWith(input, true, undefined);

  /** A peer's label follows its machine name, so the link takes the one its own address answers with. */
  const withLabel = (link: PeerLink, label: string) =>
    label === link.label
      ? Effect.succeed(link)
      : sql`
          UPDATE peer_environment_links SET label = ${label}
          WHERE environment_id = ${link.environmentId}
        `.pipe(Effect.ignoreCause({ log: true }), Effect.as({ ...link, label }));

  const peerRoutes = (urls: ReadonlyArray<string>) => {
    const usable = urls.filter((url) => URL.canParse(url));
    const remote = usable.filter((url) => !isOwnLoopback(new URL(url).hostname));
    return remote.length > 0 ? remote : usable;
  };

  const healRoutes = (link: PeerLink) => {
    const urls = peerRoutes(link.urls);
    if (urls.length === link.urls.length) return Effect.succeed(link);
    const before = JSON.stringify(link.urls);
    const after = JSON.stringify(urls);
    return sql`
      UPDATE peer_environment_links SET urls_json = ${after}
      WHERE environment_id = ${link.environmentId} AND json(urls_json) = json(${before})
    `.pipe(Effect.ignoreCause({ log: true }), Effect.as({ ...link, urls }));
  };

  const statusOf = Effect.fn("PeerLinks.statusOf")(function* (
    link: PeerLink,
    now: DateTime.Utc,
  ): Effect.fn.Return<PeerLinkSummary> {
    if (DateTime.isLessThanOrEqualTo(link.expiresAt, now)) return { ...link, status: "expired" };
    // A race over no addresses never settles.
    if (link.urls.length === 0) return { ...link, status: "unreachable" };
    const budget = listProbeTimeout(link.urls);
    const startedAt = yield* Clock.currentTimeMillis;
    const answered = yield* Effect.raceAll(
      peerRoutes(link.urls).map((url) =>
        answersAs(url, link.environmentId).pipe(Effect.flatMap(Effect.fromOption)),
      ),
    ).pipe(Effect.timeoutOption(budget), Effect.orElseSucceed(Option.none));
    if (Option.isNone(answered)) {
      // Still waiting when the budget ran out, from a peer that answered a call
      // lately, is slow rather than gone; a peer switched off stays unreachable.
      const waitedOut = (yield* Clock.currentTimeMillis) - startedAt >= Duration.toMillis(budget);
      const answeredLately =
        link.lastReachedAt !== null &&
        DateTime.isGreaterThan(
          link.lastReachedAt,
          DateTime.subtractDuration(now, RECENTLY_REACHED),
        );
      return waitedOut && answeredLately
        ? { ...link, status: "unreachable", slow: true }
        : { ...link, status: "unreachable" };
    }
    return {
      ...(yield* withLabel(yield* healRoutes(link), answered.value.label)),
      status: "reachable",
      threadImport: answered.value.capabilities.threadImport === true,
    };
  });

  const list: PeerLinks["Service"]["list"] = Effect.gen(function* () {
    const links = yield* Effect.forEach(yield* readRows, toLink);
    const now = yield* DateTime.now;
    const denial = yield* policyDenial;
    if (denial !== undefined) {
      return links.map((link) => ({
        ...link,
        status: DateTime.isLessThanOrEqualTo(link.expiresAt, now) ? "expired" : "unreachable",
        lastError: denial,
      }));
    }
    return yield* Effect.forEach(links, (link) => statusOf(link, now), {
      concurrency: "unbounded",
    });
  });

  const names: PeerLinks["Service"]["names"] = Effect.gen(function* () {
    const links = yield* Effect.forEach(yield* readRows, toLink);
    const now = yield* DateTime.now;
    return links.flatMap((link) =>
      DateTime.isGreaterThan(link.expiresAt, now)
        ? [{ environmentId: link.environmentId, label: link.label }]
        : [],
    );
  });

  const get: PeerLinks["Service"]["get"] = (environmentId) =>
    readRow(environmentId).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.succeedNone,
          onSome: (row) => Effect.asSome(toLink(row)),
        }),
      ),
    );

  /** Best effort: a peer that is gone or too old to revoke lets its session expire instead. */
  const revokeAtPeer = Effect.fn("PeerLinks.revokeAtPeer")(
    function* (environmentId: EnvironmentId, urlsJson: string, token: string) {
      const urls = yield* decodeUrls(urlsJson);
      // A race over no addresses never settles.
      if (urls.length === 0) return false;
      yield* Effect.raceAll(
        peerRoutes(urls).map((url) =>
          // An address can change hands after linking; only the linked peer may see the token.
          answersAs(url, environmentId).pipe(
            Effect.flatMap(Effect.fromOption),
            Effect.andThen(clientFor(url)),
            Effect.flatMap((client) =>
              client.mcpOAuth
                .revoke({ payload: { token: Redacted.make(token) } })
                .pipe(Effect.timeout(probeTimeout(url))),
            ),
          ),
        ),
      );
      return true;
    },
    Effect.catchCause((cause) =>
      Effect.logDebug("The unlinked peer did not revoke the link's session", { cause }).pipe(
        Effect.as(false),
      ),
    ),
  );

  const unlink: PeerLinks["Service"]["unlink"] = Effect.fn("PeerLinks.unlink")(
    function* (environmentId, options) {
      const expectedLinkedAt =
        options?.expectedLinkedAt === undefined
          ? undefined
          : DateTime.formatIso(options.expectedLinkedAt);
      const deleted = yield* sql<{ secret_name: string; urls_json: string; label: string }>`
        DELETE FROM peer_environment_links WHERE environment_id = ${environmentId}
          ${expectedLinkedAt === undefined ? sql`` : sql`AND linked_at = ${expectedLinkedAt}`}
        RETURNING secret_name, urls_json, label
      `.pipe(Effect.catch(failStorage));
      let endedThere = false;
      for (const row of deleted) {
        // Unreadable only skips the revocation; the secret is still removed below.
        const token = yield* secrets
          .get(row.secret_name)
          .pipe(
            Effect.catch((cause) =>
              Effect.logWarning("Could not read the unlinked peer's token", { cause }).pipe(
                Effect.as(Option.none()),
              ),
            ),
          );
        yield* secrets.remove(row.secret_name).pipe(Effect.catch(failStorage));
        if (Option.isSome(token)) {
          endedThere = yield* revokeAtPeer(
            environmentId,
            row.urls_json,
            new TextDecoder().decode(token.value),
          );
        }
      }
      // Unlinking is the owner removing the machine here: an automatic
      // introduction must not bring it back. Linking it by hand clears this.
      if (deleted.length > 0 && options?.recordRemoval !== false) {
        const now = yield* DateTime.now;
        for (const row of deleted) {
          yield* sql`
            INSERT INTO peer_link_tombstones (environment_id, label, removed_at)
            VALUES (${environmentId}, ${row.label}, ${DateTime.formatIso(now)})
            ON CONFLICT (environment_id) DO UPDATE SET
              label = excluded.label,
              removed_at = excluded.removed_at
          `.pipe(Effect.catch(failStorage));
        }
      }
      // Removing a machine here also ends the link session it holds here, so
      // unlinking is a full way out in both directions. Best effort, like
      // ending ours there. Sessions minted before peer ids were stored on
      // the row carry only the client label the link was made under.
      if (
        deleted.length > 0 &&
        options?.recordRemoval !== false &&
        Option.isSome(environmentAuth)
      ) {
        const auth = environmentAuth.value;
        yield* auth
          .revokePeerLinkSessions(environmentId)
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("The unlinked peer's sessions here were not revoked.", { cause }),
            ),
          );
        for (const row of deleted) {
          const label = `${LINK_CLIENT_NAME_PREFIX}${row.label}`;
          yield* auth.listSessions().pipe(
            Effect.flatMap((sessions) =>
              Effect.forEach(
                sessions.filter(
                  (session) => session.subject === "mcp-client" && session.client.label === label,
                ),
                (session) => auth.revokeSession(session.sessionId).pipe(Effect.ignore),
                { discard: true },
              ),
            ),
            Effect.catchCause((cause) =>
              Effect.logWarning("The unlinked peer's sessions here were not revoked.", { cause }),
            ),
          );
        }
      }
      // Unlinking revokes the peer's GitHub token grant too, so linking again
      // needs fresh approval on this host. Best effort, like ending it there.
      if (deleted.length > 0 && Option.isSome(githubApp)) {
        yield* githubApp.value.revoke(environmentId).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("The GitHub App grant for the unlinked peer was not revoked.", {
              cause,
            }),
          ),
        );
      }
      return { removed: deleted.length > 0, endedThere };
    },
  );

  const resolve: PeerLinks["Service"]["resolve"] = Effect.fn("PeerLinks.resolve")(
    function* (environmentId) {
      const denial = yield* policyDenial;
      if (denial !== undefined) {
        return yield* new PeerLinkError({ reason: "disabled", message: denial });
      }
      const notLinked = new PeerLinkError({
        reason: "unknown_link",
        message: `This environment is not linked to ${environmentId}. t3_environment_links lists the linked ones.`,
      });
      let row = yield* readRow(environmentId);
      if (Option.isNone(row)) return yield* notLinked;
      let link = yield* toLink(row.value);
      let stored: Option.Option<Uint8Array> = Option.none();
      for (let attempt = 0; attempt < 2; attempt += 1) {
        if (DateTime.isLessThanOrEqualTo(link.expiresAt, yield* DateTime.now)) {
          return yield* new PeerLinkError({
            reason: "expired",
            message: `The link to ${link.label} expired. Link it again with a new pairing code from ${link.label}.`,
            grantLinkedAt: link.linkedAt,
          });
        }
        stored = yield* secrets.get(row.value.secret_name).pipe(Effect.catch(failStorage));
        if (Option.isSome(stored)) break;
        const latest = yield* readRow(environmentId);
        // An unlink between the two reads removes the row before its secret.
        if (Option.isNone(latest)) return yield* notLinked;
        // A concurrent link renewal rotates the secret_name and removes the previous secret.
        if (latest.value.secret_name !== row.value.secret_name) {
          row = latest;
          link = yield* toLink(row.value);
          continue;
        }
        return yield* new PeerLinkError({
          reason: "unknown_link",
          message: `The link to ${link.label} lost its credential. Link it again.`,
          grantLinkedAt: link.linkedAt,
        });
      }
      if (Option.isNone(stored)) {
        return yield* new PeerLinkError({
          reason: "unknown_link",
          message: `The link to ${link.label} lost its credential. Link it again.`,
          grantLinkedAt: link.linkedAt,
        });
      }
      // The token goes only to an address that still answers as this peer,
      // so one that now answers as another machine never receives it. The
      // addresses race, so a silent one never delays one that answers.
      const answered =
        link.urls.length === 0
          ? Option.none()
          : yield* Effect.raceAll(
              peerRoutes(link.urls).map((url) =>
                answersAs(url, environmentId).pipe(
                  Effect.flatMap(Effect.fromOption),
                  Effect.map((peer) => ({ url, peer })),
                ),
              ),
            ).pipe(Effect.option);
      if (Option.isNone(answered)) {
        return yield* new PeerLinkError({
          reason: "unreachable",
          message: `${link.label} did not answer at ${link.urls.join(", ")}.`,
          grantLinkedAt: link.linkedAt,
        });
      }
      const { url, peer } = answered.value;
      // A link made before the peer had to fence linked work, or a peer moved
      // back to such a version, would carry work past those limits.
      if (!linkLimitsHold(peer)) {
        return yield* new PeerLinkError({
          reason: "incompatible",
          message: `${link.label} runs a Tess version that cannot keep a linked agent's limits. Update it, then link again.`,
          grantLinkedAt: link.linkedAt,
        });
      }
      return {
        link: yield* withLabel(yield* healRoutes(link), peer.label),
        url,
        token: new TextDecoder().decode(stored.value),
        capabilities: peer.capabilities,
      };
    },
  );

  const recordOutcome: PeerLinks["Service"]["recordOutcome"] = (
    environmentId,
    outcome,
    options,
  ) => {
    const linkedAt =
      options?.expectedLinkedAt === undefined
        ? undefined
        : DateTime.formatIso(options.expectedLinkedAt);
    const sameGrant = linkedAt === undefined ? sql`` : sql`AND linked_at = ${linkedAt}`;
    return DateTime.now.pipe(
      Effect.flatMap((now) =>
        outcome.error === null
          ? sql`
              UPDATE peer_environment_links
              SET last_reached_at = ${DateTime.formatIso(now)}, last_error = NULL
              WHERE environment_id = ${environmentId}
                ${sameGrant}
            `
          : sql`
              UPDATE peer_environment_links SET last_error = ${outcome.error}
              WHERE environment_id = ${environmentId}
                ${sameGrant}
            `,
      ),
      Effect.asVoid,
      Effect.ignoreCause({ log: true }),
    );
  };

  const requireRelink: PeerLinks["Service"]["requireRelink"] = (environmentId, options) => {
    const linkedAt =
      options?.expectedLinkedAt === undefined
        ? undefined
        : DateTime.formatIso(options.expectedLinkedAt);
    return sql`
      UPDATE peer_environment_links SET fenced = 0
      WHERE environment_id = ${environmentId}
        ${linkedAt === undefined ? sql`` : sql`AND linked_at = ${linkedAt}`}
    `.pipe(Effect.asVoid, Effect.ignoreCause({ log: true }));
  };

  const setProviderLoginSync = Effect.fn("PeerLinks.setProviderLoginSync")(
    (environmentId: EnvironmentId, enabled: boolean, expectedLinkedAt?: DateTime.Utc) =>
      Effect.gen(function* () {
        // A worker only receives provider sign-ins; sending them out would
        // pass its credentials along a link it was not meant to hold.
        if (enabled) {
          const selfDescriptor = yield* environment.getDescriptor;
          const settings = yield* serverSettings.getSettings.pipe(Effect.option);
          if (Option.isNone(settings) || !settings.value.linkedEnvironmentsEnabled) {
            return yield* new PeerLinkError({
              reason: "disabled",
              message: LINKED_ENVIRONMENTS_OFF,
            });
          }
          if (!peerLinkMayCreate(selfDescriptor.environmentId, settings.value.homeEnvironmentIds)) {
            return yield* new PeerLinkError({
              reason: "pairing_rejected",
              message:
                "This machine is a worker, not an enrolled home machine, so it does not send provider sign-ins to linked machines.",
            });
          }
        }
        const now = yield* DateTime.now;
        const linkedAt =
          expectedLinkedAt === undefined ? undefined : DateTime.formatIso(expectedLinkedAt);
        const [updated] = yield* sql<PeerLinkRow>`
          UPDATE peer_environment_links
          SET provider_login_sync = ${enabled ? 1 : -1}
          WHERE environment_id = ${environmentId}
            ${linkedAt === undefined ? sql`` : sql`AND linked_at = ${linkedAt}`}
            AND (${enabled ? 1 : 0} = 0 OR (
              fenced = 1 AND access = 'full-access' AND expires_at > ${DateTime.formatIso(now)}
            ))
          RETURNING *
        `.pipe(Effect.catch(failStorage));
        if (updated !== undefined) return yield* toLink(updated);
        const row = yield* readRow(environmentId);
        if (Option.isNone(row)) {
          return yield* new PeerLinkError({
            reason: "unknown_link",
            message: "That linked machine is not linked here anymore.",
          });
        }
        if (linkedAt !== undefined && row.value.linked_at !== linkedAt) return yield* staleLink();
        if (
          row.value.fenced !== 1 ||
          DateTime.isLessThanOrEqualTo(DateTime.makeUnsafe(row.value.expires_at), now)
        ) {
          return yield* new PeerLinkError({
            reason: "expired",
            message: "Reconnect this machine before sharing provider sign-ins.",
          });
        }
        return yield* new PeerLinkError({
          reason: "pairing_rejected",
          message: "Sharing provider sign-ins requires a full-access link.",
        });
      }),
  );

  const recordExpiry: PeerLinks["Service"]["recordExpiry"] = (
    environmentId,
    expiresAt,
    options,
  ) => {
    const linkedAt =
      options?.expectedLinkedAt === undefined
        ? undefined
        : DateTime.formatIso(options.expectedLinkedAt);
    return sql`
      UPDATE peer_environment_links SET expires_at = ${DateTime.formatIso(expiresAt)}
      WHERE environment_id = ${environmentId} AND expires_at < ${DateTime.formatIso(expiresAt)}
        ${linkedAt === undefined ? sql`` : sql`AND linked_at = ${linkedAt}`}
    `.pipe(Effect.asVoid, Effect.ignoreCause({ log: true }));
  };

  const storedLinks: PeerLinks["Service"]["storedLinks"] = Effect.gen(function* () {
    return yield* Effect.forEach(yield* readRows, toLink);
  });

  const service = PeerLinks.of({
    enabled,
    autoLinkEnabled,
    autoLinkRemoved: isAutoLinkRemoved,
    homeEnvironments,
    link,
    linkUnlessLinked,
    list,
    names,
    get,
    unlink,
    resolve,
    recordOutcome,
    requireRelink,
    setProviderLoginSync,
    recordExpiry,
    storedLinks,
    introduceAutoLinks: Effect.fn("PeerLinks.introduceAutoLinks")(
      (newEnvironmentId: EnvironmentId) => autoLinkRef.introduce(newEnvironmentId),
    ),
    retryAutoLinkOffers: Effect.suspend(() => autoLinkRef.retryPending),
    receiveAutoLinkOffer: Effect.fn("PeerLinks.receiveAutoLinkOffer")(
      (
        caller: {
          readonly peerLink: boolean;
          readonly access: AuthMcpClientAccess;
          readonly peerEnvironmentId?: EnvironmentId;
        },
        offer: PeerAutoLinkOfferInput,
      ) => autoLinkRef.receive(caller, offer),
    ),
    receiveAutoLinkPreflight: Effect.fn("PeerLinks.receiveAutoLinkPreflight")(
      (
        caller: {
          readonly peerLink: boolean;
          readonly access: AuthMcpClientAccess;
          readonly peerEnvironmentId?: EnvironmentId;
        },
        input: PeerAutoLinkPreflightInput,
      ) => autoLinkRef.receivePreflight(caller, input),
    ),
  });
  Object.assign(autoLinkRef, makePeerAutoLink({ sql, httpClient, environment, links: service }));
  return service;
});

export const layer = Layer.effect(PeerLinks, make);
