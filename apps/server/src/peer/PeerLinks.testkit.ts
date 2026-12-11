import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentHttpApi,
  EnvironmentId,
  type AuthMcpClientAccess,
  type ExecutionEnvironmentDescriptor,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Duration from "effect/Duration";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as AuthHttp from "../auth/http.ts";
import * as McpOAuth from "../auth/McpOAuth.ts";
import * as McpOAuthHttp from "../auth/mcpOAuthHttp.ts";
import type * as SqlClient from "effect/sql/SqlClient";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerHttp from "../http.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as PeerHttp from "./http.ts";
import * as PeerClientPairing from "./PeerClientPairing.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as GitHubAppBroker from "../github/GitHubAppBroker.ts";

class PeerTestApi extends HttpApi.make("environment")
  .add(EnvironmentHttpApi.groups.metadata)
  .add(EnvironmentHttpApi.groups.mcpOAuth)
  .add(EnvironmentHttpApi.groups.peerLink) {}

/** The built context of `layerEnvironmentAuth`, for a peer sharing one machine's auth and database. */
export type PeerTestAuthContext = Context.Context<
  ReturnType<typeof layerEnvironmentAuth> extends Layer.Layer<infer ROut, infer _E, infer _RIn>
    ? ROut
    : never
>;

export const descriptorOf = (
  environmentId: string,
  label: string,
  capabilities: Partial<ExecutionEnvironmentDescriptor["capabilities"]> = {},
): ExecutionEnvironmentDescriptor => ({
  environmentId: EnvironmentId.make(environmentId),
  label,
  platform: { os: "linux", arch: "x64" },
  serverVersion: "0.0.0-test",
  capabilities: {
    repositoryIdentity: true,
    mcpModeLimitHeader: true,
    linkFence: true,
    ...capabilities,
  },
});

/** A served peer with no outgoing links of its own: offers answer skipped, like a machine without the service. */
const noLinks: PeerLinks.PeerLinks["Service"] = {
  enabled: Effect.succeed(false),
  autoLinkEnabled: Effect.succeed(false),
  autoLinkRemoved: () => Effect.succeed(false),
  link: () => Effect.die("this peer links nowhere"),
  linkUnlessLinked: () => Effect.die("this peer links nowhere"),
  list: Effect.die("this peer links nowhere"),
  names: Effect.die("this peer links nowhere"),
  get: () => Effect.succeedNone,
  unlink: () => Effect.succeed({ removed: false, endedThere: false }),
  resolve: () => Effect.die("this peer links nowhere"),
  recordOutcome: () => Effect.void,
  recordExpiry: () => Effect.void,
  storedLinks: Effect.succeed([]),
  introduceAutoLinks: () => Effect.void,
  retryAutoLinkOffers: Effect.void,
  receiveAutoLinkOffer: () => Effect.succeed({ status: "skipped", reason: "disabled" }),
  receiveAutoLinkPreflight: () => Effect.succeed({ accepts: false, reason: "disabled" }),
};

/** An environment's own sessions and pairing links, on a database and secret store of its own. */
export const layerEnvironmentAuth = (
  prefix: string,
  database: typeof Sqlite.layerMemory = Sqlite.layerMemory,
  settings: ReturnType<typeof ServerSettings.layerTest> = ServerSettings.layerTest({
    linkedEnvironmentsEnabled: true,
  }),
) =>
  EnvironmentAuth.layer.pipe(
    Layer.provide(ManagedPolicy.layerTest()),
<<<<<<< HEAD
    Layer.provideMerge(settings),
    Layer.provide(database),
=======
    Layer.provideMerge(ServerSettings.layerTest()),
    Layer.provide(Sqlite.layerMemory),
>>>>>>> d32cf83a4d97e70252a30e8b0961bb78d2ae2159
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provideMerge(ServerEnvironment.layerIdentity),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

/**
 * The environment a link points at, as it runs: its descriptor, MCP OAuth,
 * and `/mcp` with `tools` behind the real client authenticator, on a real
 * socket. The descriptor can be swapped, as when its address comes to answer
 * as another environment, and every bearer it receives is recorded.
 */
export const servePeer = <E, R, E2 = never, R2 = never>(
  initial: ExecutionEnvironmentDescriptor,
  tools: Layer.Layer<never, E, R>,
  /** More of its HTTP routes, whose handlers get the same auth and settings. */
  routes: Layer.Layer<never, E2, R2> = Layer.empty,
  /**
   * The peer's own outgoing links, when it also receives automatic-link
   * offers: the offer route then creates links through them.
   */
  links: PeerLinks.PeerLinks["Service"] | undefined = undefined,
  /**
   * The peer's already-built auth context, when its outgoing links are to
   * share its sessions and database as a real machine's do.
   */
  authContextOverride?: PeerTestAuthContext | undefined,
) =>
  Effect.gen(function* () {
    const descriptor = yield* Ref.make(initial);
    const bearers = yield* Ref.make<ReadonlyArray<string>>([]);
    const probes = yield* Ref.make(0);
    const asleep = yield* Ref.make(false);
    const descriptorDelay = yield* Ref.make<Duration.Duration | null>(null);
    const descriptorHeld = yield* Queue.unbounded<void>();
    const unanswered = yield* Queue.unbounded<void>();
    const wake = yield* Deferred.make<void>();
    const layerEnvironment = Layer.succeed(ServerEnvironment.ServerEnvironment, {
      getEnvironmentId: Ref.get(descriptor).pipe(Effect.map((current) => current.environmentId)),
      getDescriptor: Ref.get(descriptor),
    });
    const authContext =
      authContextOverride ?? (yield* Layer.build(layerEnvironmentAuth("t3-peer-link-peer-")));
    const layerRecordBearers = HttpRouter.middleware(
      (httpEffect) =>
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          if (request.url.startsWith("/.well-known/t3/environment")) {
            yield* Ref.update(probes, (count) => count + 1);
            const delay = yield* Ref.get(descriptorDelay);
            if (delay !== null) {
              yield* Queue.offer(descriptorHeld, undefined);
              yield* Effect.sleep(delay);
            }
            if (yield* Ref.get(asleep)) {
              yield* Queue.offer(unanswered, undefined);
              yield* Deferred.await(wake);
              return yield* Effect.die("the peer was closed while asleep");
            }
          }
          const authorization = request.headers.authorization;
          if (authorization !== undefined) {
            yield* Ref.update(bearers, (seen) => [...seen, authorization]);
          }
          return yield* httpEffect;
        }),
      { global: true },
    );
    const layerRoutes = Layer.mergeAll(
      HttpApiBuilder.layer(PeerTestApi).pipe(
        Layer.provide(McpOAuthHttp.layer.pipe(Layer.provide(McpOAuth.layer))),
        Layer.provide(
          PeerHttp.layer.pipe(
            Layer.provide(PeerClientPairing.layerIssuer),
            Layer.provide(Layer.succeed(PeerLinks.PeerLinks, links ?? noLinks)),
          ),
        ),
        Layer.provide(ServerHttp.layerServerEnvironmentHttpApi),
        Layer.provide(AuthHttp.layerAuthenticatedAuth),
      ),
      McpHttpServer.layerMcpTransport(tools).pipe(
        Layer.provide(
          Layer.mock(McpSessionRegistry.McpSessionRegistry)({
            resolve: () => Effect.undefined,
          }),
        ),
        Layer.provide(McpOAuth.layerMcpClientAuthenticator),
      ),
      routes,
    ).pipe(
      Layer.provide(layerRecordBearers),
      Layer.provide(layerEnvironment),
      Layer.provide(Layer.succeedContext(authContext)),
    );
    // Fresh, so the peer never shares a toolkit or MCP server with the
    // environment that links to it in the same test.
    yield* HttpRouter.serve(layerRoutes, { disableListenLog: true, disableLogger: true }).pipe(
      Layer.provide(Layer.succeedContext(authContext)),
      Layer.fresh,
      Layer.build,
    );
    // An unanswered request would hold the server open past the test.
    yield* Effect.addFinalizer(() => Deferred.succeed(wake, undefined));
    const address = (yield* HttpServer.HttpServer).address;
    if (address._tag === "UnixPathAddress") return yield* Effect.die("expected a TCP address");
    const url = `http://127.0.0.1:${address.port}`;
    const auth = Context.get(authContext, EnvironmentAuth.EnvironmentAuth);
    return {
      url,
      auth,
      settings: Context.get(authContext, ServerSettings.ServerSettingsService),
      descriptor,
      bearers,
      /** How often its descriptor was asked for, as a probe of whether it answers. */
      probes,
      /** While set, its descriptor never answers, as a machine that is asleep. */
      asleep,
      /** Holds the descriptor for this long before answering, on the test clock. */
      descriptorDelay,
      /** One entry each time a descriptor request starts its delay. */
      descriptorHeld,
      /** One entry per descriptor request it left unanswered while asleep. */
      unanswered,
      /** The sessions linking created there, which its Connections lists. */
      linkedSessions: auth
        .listSessions()
        .pipe(
          Effect.map((sessions) =>
            sessions.filter((session) => session.client.label?.startsWith("Tess · ")),
          ),
        ),
    };
  });

export type ServedPeer = Effect.Success<ReturnType<typeof servePeer>>;

/**
 * The environment that links: its own database and secret store, reaching
 * peers over plain HTTP. Provide it to anything built on its links.
 */
export const layerLinkingEnvironment = <E = never>(
  descriptor: ExecutionEnvironmentDescriptor,
  secrets: typeof ServerSecretStore.layer = ServerSecretStore.layer,
  database: Layer.Layer<
    SqlClient.SqlClient,
    E | Layer.Error<typeof Sqlite.layerMemory>
  > = Sqlite.layerMemory,
<<<<<<< HEAD
  settings = ServerSettings.layerTest({ linkedEnvironmentsEnabled: true }),
  httpClientLayer: Layer.Layer<HttpClient.HttpClient> = FetchHttpClient.layer,
=======
  settings = ServerSettings.layerTest(),
>>>>>>> d32cf83a4d97e70252a30e8b0961bb78d2ae2159
) =>
  PeerMcpClient.layer.pipe(
    Layer.provideMerge(PeerLinks.layer),
    Layer.provideMerge(settings),
    Layer.provideMerge(database),
    Layer.provideMerge(secrets),
    Layer.provide(httpClientLayer),
    // Peers here are served on 127.0.0.1, so only `localhost` stands for this machine.
    Layer.provide(Layer.succeed(PeerLinks.LoopbackHost, (host) => host === "localhost")),
    // Services that act for this environment, such as delegation, name it too.
    Layer.provideMerge(
      Layer.succeed(ServerEnvironment.ServerEnvironment, {
        getEnvironmentId: Effect.succeed(descriptor.environmentId),
        getDescriptor: Effect.succeed(descriptor),
      }),
    ),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-peer-link-here-" })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.provideMerge(
      GitHubAppBroker.layer.pipe(
        Layer.provide(secrets),
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-peer-link-here-" })),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        Layer.provide(httpClientLayer),
      ),
    ),
    Layer.fresh,
  );

/** Links `links` to `peer` with a fresh pairing code from it. */
export const linkTo = (
  links: PeerLinks.PeerLinks["Service"],
  peer: ServedPeer,
  access: AuthMcpClientAccess = "auto",
) =>
  peer.auth
    .issuePairingCredential()
    .pipe(
      Effect.flatMap((pairing) =>
        links.link({ url: peer.url, pairingCode: pairing.credential, access }),
      ),
    );
