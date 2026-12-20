import { NodeHttpServer } from "@effect/platform-node";
import {
  EnvironmentId,
  type ExecutionEnvironmentDescriptor,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { Tool, Toolkit } from "effect/ai";
import {
  FetchHttpClient,
  HttpClient,
  HttpServer,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitHubAppBroker from "../github/GitHubAppBroker.ts";
import {
  descriptorOf,
  layerLinkingEnvironment,
  linkTo,
  servePeer,
  type ServedPeer,
} from "./PeerLinks.testkit.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- The listener uses a deliberately untrusted TLS certificate.
import * as NodeHttps from "node:https";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Loads the certificate bytes synchronously for the Node HTTPS fixture.
import * as NodeFS from "node:fs";
import * as PeerNameLookup from "./PeerNameLookup.ts";

/** What B's probe saw: the calling client and the modes it may start work with. */
const Probe = Schema.Struct({ caller: Schema.String, modes: Schema.String });

const ProbeToolkit = Toolkit.make(
  Tool.make("probe", {
    description: "Reports the calling client and the modes it may start work with.",
    success: Probe,
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [McpInvocationContext.McpInvocationContext],
  }),
  Tool.make("refuse", {
    description: "Always refuses.",
    success: Probe,
    failure: OrchestratorMcpFailure,
    failureMode: "return",
  }),
);

const probeHandlers = McpToolAccess.toLayer(ProbeToolkit, {
  probe: McpToolAccess.reads(() =>
    McpInvocationContext.McpInvocationContext.pipe(
      Effect.map((scope) => {
        const modes = McpInvocationContext.clientModeCeiling(scope.client);
        return {
          caller: scope.client?.label ?? "none",
          modes: `${modes.runtimeMode}/${modes.interactionMode}`,
        };
      }),
    ),
  ),
  refuse: McpToolAccess.reads(() =>
    Effect.fail(
      new OrchestratorMcpFailure({ code: "thread_not_found", message: "No such thread." }),
    ),
  ),
});

const serveB = (descriptor: ExecutionEnvironmentDescriptor) =>
  servePeer(descriptor, McpHttpServer.toolkitRegistration(ProbeToolkit, probeHandlers));

/** Environment A, which links to B. */
const makeA = (
  descriptor: ExecutionEnvironmentDescriptor,
  secrets?: typeof ServerSecretStore.layer,
  httpClientLayer?: Layer.Layer<HttpClient.HttpClient>,
) =>
  layerLinkingEnvironment(descriptor, secrets, undefined, undefined, httpClientLayer).pipe(
    Layer.build,
    Effect.map((context) => ({
      links: Context.get(context, PeerLinks.PeerLinks),
      peer: Context.get(context, PeerMcpClient.PeerMcpClient),
      sql: Context.get(context, SqlClient.SqlClient),
      settings: Context.get(context, ServerSettings.ServerSettingsService),
      broker: Context.get(context, GitHubAppBroker.GitHubAppBroker),
    })),
  );

const laptop = descriptorOf("environment-laptop", "Laptop");
const box = descriptorOf("environment-box", "Box");
const probe = (
  a: Effect.Success<ReturnType<typeof makeA>>,
  limits: PeerMcpClient.PeerCallLimits = { runtimeMode: "full-access", interactionMode: "default" },
  tool = "probe",
) =>
  a.peer.call({
    environmentId: box.environmentId,
    tool,
    arguments: {},
    limits,
    success: Probe,
  });

const linkedSessions = (b: ServedPeer) => b.linkedSessions;

/** Another environment on a socket of its own, answering as `descriptor`. */
const serveApart = (descriptor: ExecutionEnvironmentDescriptor) =>
  Layer.build(Layer.fresh(NodeHttpServer.layerTest)).pipe(
    Effect.flatMap((server) => serveB(descriptor).pipe(Effect.provideContext(server))),
  );

it.effect("links with a pairing code, and the peer holds its agents to the limits they carry", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const a = yield* makeA(laptop);

      const refused = yield* a.links
        .link({ url: b.url, pairingCode: "not-a-code", access: "auto" })
        .pipe(Effect.flip);
      expect(refused.reason).toBe("pairing_rejected");
      expect(yield* linkedSessions(b)).toEqual([]);

      const pairing = yield* b.auth.issuePairingCredential({
        access: "auto",
        purpose: "peer-link",
      });
      const linked = yield* a.links.link({
        url: b.url,
        pairingCode: pairing.credential,
        access: "auto",
      });
      expect(linked).toMatchObject({
        environmentId: box.environmentId,
        label: "Box",
        urls: [b.url],
        access: "auto",
      });
      // B lists the link under A's name, where it can be revoked.
      expect((yield* linkedSessions(b)).map((session) => session.client.label)).toEqual([
        "Tess · Laptop",
      ]);
      expect(
        (yield* a.links.list).map(({ environmentId, status }) => [environmentId, status]),
      ).toEqual([[box.environmentId, "reachable"]]);

      // The caller's limits narrow the link's access; they never widen it.
      expect(
        yield* probe(a, { runtimeMode: "approval-required", interactionMode: "plan" }),
      ).toEqual({ caller: "Tess · Laptop", modes: "approval-required/plan" });
      expect(yield* probe(a)).toEqual({ caller: "Tess · Laptop", modes: "auto/default" });

      // A refusal keeps the peer's reason.
      const notFound = yield* probe(a, undefined, "refuse").pipe(Effect.flip);
      expect(notFound).toMatchObject({ code: "thread_not_found", message: "No such thread." });

      // Unlinking ends the session on B too, instead of leaving a live credential behind.
      expect(yield* a.links.unlink(box.environmentId)).toEqual({ removed: true, endedThere: true });
      expect(yield* linkedSessions(b)).toEqual([]);

      // An address that now answers as another environment never receives the token.
      const other = yield* serveApart(descriptorOf("environment-other", "Other"));
      const relink = yield* b.auth.issuePairingCredential({ access: "auto", purpose: "peer-link" });
      yield* a.links.link({ url: b.url, pairingCode: relink.credential, access: "auto" });
      yield* a.sql`UPDATE peer_environment_links SET urls_json = ${JSON.stringify([other.url])}`;
      expect(yield* a.links.unlink(box.environmentId)).toEqual({
        removed: true,
        endedThere: false,
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("unlinks only the exact link an expected instant names", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const a = yield* makeA(laptop);
      const pairing = yield* b.auth.issuePairingCredential({
        access: "auto",
        purpose: "peer-link",
      });
      const linked = yield* a.links.link({
        url: b.url,
        pairingCode: pairing.credential,
        access: "auto",
      });

      // A link replaced after the caller read it is not the one it meant to remove.
      expect(
        yield* a.links.unlink(box.environmentId, {
          expectedLinkedAt: DateTime.add(linked.linkedAt, { seconds: 1 }),
          recordRemoval: false,
        }),
      ).toEqual({ removed: false, endedThere: false });
      expect(yield* a.links.storedLinks).toHaveLength(1);

      expect(
        yield* a.links.unlink(box.environmentId, {
          expectedLinkedAt: linked.linkedAt,
          recordRemoval: false,
        }),
      ).toEqual({ removed: true, endedThere: true });
      expect(yield* a.links.storedLinks).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("records a per-machine provider login sync choice that survives relisting", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const a = yield* makeA(laptop);
      const pairing = yield* b.auth.issuePairingCredential({
        access: "full-access",
        purpose: "peer-link",
      });
      const linked = yield* a.links.link({
        url: b.url,
        pairingCode: pairing.credential,
        access: "full-access",
      });
      expect(linked.providerLoginSync).toBe(false);
      expect(linked.providerLoginSyncInherited).toBe(true);
      expect((yield* a.links.storedLinks)[0]?.providerLoginSync).toBe(false);

      const off = yield* a.links.setProviderLoginSync(box.environmentId, false);
      expect(off.providerLoginSync).toBe(false);
      expect(off.providerLoginSyncInherited).toBeUndefined();
      expect((yield* a.links.storedLinks)[0]?.providerLoginSyncInherited).toBeUndefined();
      expect((yield* a.links.storedLinks)[0]?.providerLoginSync).toBe(false);
      expect((yield* a.links.list)[0]?.providerLoginSync).toBe(false);

      const on = yield* a.links.setProviderLoginSync(box.environmentId, true);
      expect(on.providerLoginSync).toBe(true);
      expect((yield* a.links.list)[0]?.providerLoginSync).toBe(true);

      yield* a.settings.updateSettings({ linkedEnvironmentsEnabled: false });
      expect(
        (yield* a.links.setProviderLoginSync(box.environmentId, false)).providerLoginSync,
      ).toBe(false);
      const disabled = yield* a.links
        .setProviderLoginSync(box.environmentId, true)
        .pipe(Effect.flip);
      expect(disabled.reason).toBe("disabled");
      yield* a.settings.updateSettings({ linkedEnvironmentsEnabled: true });
      yield* a.links.setProviderLoginSync(box.environmentId, true);

      yield* a.links.requireRelink(box.environmentId);
      expect((yield* a.links.list)[0]).toMatchObject({ status: "expired", relinkRequired: true });
      expect(
        (yield* a.links.setProviderLoginSync(box.environmentId, false)).providerLoginSync,
      ).toBe(false);
      const invalid = yield* a.links
        .setProviderLoginSync(box.environmentId, true)
        .pipe(Effect.flip);
      expect(invalid.reason).toBe("expired");
      expect((yield* a.links.storedLinks)[0]?.providerLoginSync).toBe(false);
      yield* TestClock.adjust(Duration.seconds(1));
      const reconnect = yield* b.auth.issuePairingCredential({
        access: "full-access",
        purpose: "peer-link",
      });
      const renewed = yield* a.links.link({
        url: b.url,
        pairingCode: reconnect.credential,
        access: linked.access,
        expectedEnvironmentId: linked.environmentId,
        renewLinkedAt: linked.linkedAt,
      });
      expect(renewed.providerLoginSync).toBe(false);
      const staleEnable = yield* a.links
        .setProviderLoginSync(box.environmentId, true, linked.linkedAt)
        .pipe(Effect.flip);
      expect(staleEnable.reason).toBe("pairing_rejected");
      expect((yield* a.links.storedLinks)[0]?.providerLoginSync).toBe(false);
      yield* a.links.setProviderLoginSync(box.environmentId, true, renewed.linkedAt);
      const staleDisable = yield* a.links
        .setProviderLoginSync(box.environmentId, false, linked.linkedAt)
        .pipe(Effect.flip);
      expect(staleDisable.reason).toBe("pairing_rejected");
      expect((yield* a.links.storedLinks)[0]?.providerLoginSync).toBe(true);
      yield* TestClock.adjust(Duration.days(31));
      expect(
        (yield* a.links.setProviderLoginSync(box.environmentId, false)).providerLoginSync,
      ).toBe(false);
      const elapsed = yield* a.links
        .setProviderLoginSync(box.environmentId, true)
        .pipe(Effect.flip);
      expect(elapsed.reason).toBe("expired");

      const unknown = yield* a.links
        .setProviderLoginSync(EnvironmentId.make("environment-missing"), false)
        .pipe(Effect.flip);
      expect(unknown.reason).toBe("unknown_link");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("distinguishes a new pairing from replacing a previously paired link", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const a = yield* makeA(laptop);
      const pair = Effect.gen(function* () {
        return yield* a.links.linkUnlessLinked({
          url: b.url,
          pairingCode: (yield* b.auth.issuePairingCredential()).credential,
          access: "auto",
          expectedEnvironmentId: box.environmentId,
        });
      });
      const first = yield* pair;
      expect(first.alreadyLinked).toBe(false);
      expect(first.replacedLinkedAt).toBeUndefined();
      yield* a.links.requireRelink(box.environmentId);
      const next = yield* pair;
      expect(next.alreadyLinked).toBe(false);
      expect(next.replacedLinkedAt).toBe(DateTime.formatIso(first.link.linkedAt));
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("reconnect requires the original expired link, addresses and access", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const a = yield* makeA(laptop);
      const linked = yield* a.links.link({
        url: b.url,
        pairingCode: (yield* b.auth.issuePairingCredential()).credential,
        access: "auto",
      });
      yield* a.links.requireRelink(linked.environmentId);
      const renewal = {
        url: b.url,
        pairingCode: (yield* b.auth.issuePairingCredential()).credential,
        access: linked.access,
        expectedEnvironmentId: linked.environmentId,
        renewLinkedAt: linked.linkedAt,
      };
      const elevated = yield* b.auth.issuePairingCredential({
        purpose: "peer-link",
        access: "full-access",
      });
      for (const attempt of [
        { ...renewal, access: "full-access" as const, pairingCode: elevated.credential },
        { ...renewal, renewLinkedAt: DateTime.add(linked.linkedAt, { seconds: 1 }) },
        { ...renewal, alternateUrls: ["https://not-saved.invalid"] },
      ]) {
        const denied = yield* a.links.link(attempt).pipe(Effect.flip);
        expect(denied.reason).toBe("pairing_rejected");
      }
      expect(yield* linkedSessions(b)).toHaveLength(1);
      yield* TestClock.adjust(Duration.seconds(1));
      const renewed = yield* a.links.link(renewal);
      expect(renewed).toMatchObject({
        environmentId: linked.environmentId,
        access: "auto",
        providerLoginSync: false,
      });
      expect((yield* a.links.list)[0]?.status).toBe("reachable");
      // A refusal in flight from the old grant must not expire the renewal that replaced it.
      yield* a.links.requireRelink(linked.environmentId, { expectedLinkedAt: linked.linkedAt });
      expect((yield* a.links.list)[0]?.status).toBe("reachable");

      // Nor may that late call write the replacement's health or expiry. The
      // replacement's own outcomes still write, so the guard does not hide new state.
      const lateExpiry = DateTime.add(renewed.expiresAt, { days: 1 });
      yield* a.links.recordOutcome(
        linked.environmentId,
        { error: "current refusal" },
        { expectedLinkedAt: renewed.linkedAt },
      );
      expect((yield* a.links.list)[0]?.lastError).toBe("current refusal");
      yield* a.links.recordOutcome(
        linked.environmentId,
        { error: "late refusal" },
        { expectedLinkedAt: linked.linkedAt },
      );
      yield* a.links.recordOutcome(
        linked.environmentId,
        { error: null },
        { expectedLinkedAt: linked.linkedAt },
      );
      yield* a.links.recordExpiry(linked.environmentId, lateExpiry, {
        expectedLinkedAt: linked.linkedAt,
      });
      expect((yield* a.links.list)[0]?.lastError).toBe("current refusal");
      expect(DateTime.toEpochMillis((yield* a.links.list)[0]!.expiresAt)).toBe(
        DateTime.toEpochMillis(renewed.expiresAt),
      );
      yield* a.links.recordOutcome(
        linked.environmentId,
        { error: null },
        { expectedLinkedAt: renewed.linkedAt },
      );
      yield* a.links.recordExpiry(linked.environmentId, lateExpiry, {
        expectedLinkedAt: renewed.linkedAt,
      });
      expect((yield* a.links.list)[0]).toMatchObject({ lastError: null });
      expect((yield* a.links.list)[0]?.lastReachedAt).not.toBeNull();
      expect(DateTime.toEpochMillis((yield* a.links.list)[0]!.expiresAt)).toBe(
        DateTime.toEpochMillis(lateExpiry),
      );
      const again = yield* a.links
        .link({ ...renewal, pairingCode: (yield* b.auth.issuePairingCredential()).credential })
        .pipe(Effect.flip);
      expect(again.reason).toBe("pairing_rejected");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("keeps the renewed link green when the previous call finishes late", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const paused = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const delayed = Layer.effect(
        HttpClient.HttpClient,
        Effect.gen(function* () {
          const client = yield* HttpClient.HttpClient;
          return HttpClient.tap(client, (response) =>
            response.status === 401
              ? Deferred.succeed(paused, undefined).pipe(Effect.andThen(Deferred.await(resume)))
              : Effect.void,
          );
        }),
      ).pipe(Layer.provide(FetchHttpClient.layer));
      const a = yield* makeA(laptop, undefined, delayed);
      const first = yield* linkTo(a.links, b, "full-access");
      yield* a.links.setProviderLoginSync(first.environmentId, true);
      yield* probe(a);
      const [session] = yield* linkedSessions(b);
      yield* b.auth.revokeSession(session!.sessionId);
      const inFlight = yield* probe(a).pipe(Effect.flip, Effect.forkScoped);
      yield* Deferred.await(paused);
      yield* a.links.requireRelink(first.environmentId, { expectedLinkedAt: first.linkedAt });
      yield* TestClock.adjust(Duration.seconds(1));
      const replacement = yield* a.links.link({
        url: b.url,
        pairingCode: (yield* b.auth.issuePairingCredential({
          access: first.access,
          purpose: "peer-link",
        })).credential,
        expectedEnvironmentId: first.environmentId,
        renewLinkedAt: first.linkedAt,
        access: first.access,
      });
      expect(DateTime.toEpochMillis(replacement.linkedAt)).toBeGreaterThan(
        DateTime.toEpochMillis(first.linkedAt),
      );
      yield* probe(a);
      expect((yield* a.links.list)[0]?.lastError).toBeNull();
      yield* Deferred.succeed(resume, undefined);
      expect((yield* Fiber.join(inFlight)).code).toBe("capability_denied");
      const final = (yield* a.links.list)[0];
      expect(final?.status).toBe("reachable");
      expect(final?.lastError).toBeNull();
      expect(final?.providerLoginSync).toBe(true);

      // Revoking the replacement grant still takes effect immediately and is not swallowed.
      const [replacementSession] = yield* linkedSessions(b);
      yield* b.auth.revokeSession(replacementSession!.sessionId);
      const revoked = yield* probe(a).pipe(Effect.flip);
      expect(revoked.code).toBe("capability_denied");
      expect((yield* a.links.list)[0]).toMatchObject({
        status: "expired",
        relinkRequired: true,
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("clears provider login sync when replacing a full-access link with lower access", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const a = yield* makeA(laptop);
      const first = yield* linkTo(a.links, b, "full-access");
      yield* a.links.setProviderLoginSync(first.environmentId, true);
      expect((yield* a.links.list)[0]?.providerLoginSync).toBe(true);

      const pairing = yield* b.auth.issuePairingCredential({
        access: "auto",
        purpose: "peer-link",
      });
      const downgraded = yield* a.links.link({
        url: b.url,
        pairingCode: pairing.credential,
        access: "auto",
      });
      expect(downgraded.access).toBe("auto");
      expect(downgraded.providerLoginSync).toBe(false);
      expect((yield* a.links.list)[0]?.providerLoginSync).toBe(false);
      expect((yield* a.links.storedLinks)[0]?.providerLoginSync).toBe(false);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("keeps the renewed link green when the previous peer version answers late", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const paused = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      let stallNext = false;
      const delayed = Layer.effect(
        HttpClient.HttpClient,
        Effect.gen(function* () {
          const client = yield* HttpClient.HttpClient;
          return HttpClient.tap(client, () =>
            stallNext
              ? Deferred.succeed(paused, undefined).pipe(Effect.andThen(Deferred.await(resume)))
              : Effect.void,
          );
        }),
      ).pipe(Layer.provide(FetchHttpClient.layer));
      const a = yield* makeA(laptop, undefined, delayed);
      const first = yield* linkTo(a.links, b);
      yield* probe(a);
      yield* Ref.set(b.descriptor, descriptorOf("environment-box", "Box", { linkFence: false }));
      stallNext = true;
      const inFlight = yield* probe(a).pipe(Effect.flip, Effect.forkScoped);
      yield* Deferred.await(paused);
      stallNext = false;
      yield* Ref.set(b.descriptor, box);
      yield* a.links.requireRelink(first.environmentId, { expectedLinkedAt: first.linkedAt });
      yield* TestClock.adjust(Duration.seconds(1));
      const replacement = yield* a.links.link({
        url: b.url,
        pairingCode: (yield* b.auth.issuePairingCredential()).credential,
        expectedEnvironmentId: first.environmentId,
        renewLinkedAt: first.linkedAt,
        access: first.access,
      });
      expect(DateTime.toEpochMillis(replacement.linkedAt)).toBeGreaterThan(
        DateTime.toEpochMillis(first.linkedAt),
      );
      yield* probe(a);
      expect((yield* a.links.list)[0]?.lastError).toBeNull();
      yield* Deferred.succeed(resume, undefined);
      expect((yield* Fiber.join(inFlight)).message).toContain(
        "cannot keep a linked agent's limits",
      );
      const final = (yield* a.links.list)[0];
      expect(final?.status).toBe("reachable");
      expect(final?.lastError).toBeNull();

      // The same failure from the replacement still explains what is wrong now.
      yield* Ref.set(b.descriptor, descriptorOf("environment-box", "Box", { linkFence: false }));
      expect((yield* probe(a).pipe(Effect.flip)).message).toContain(
        "cannot keep a linked agent's limits",
      );
      expect((yield* a.links.list)[0]?.lastError).toContain("cannot keep a linked agent's limits");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("starts a link another machine introduced with provider sign-ins off", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const a = yield* makeA(laptop);
      const pairing = yield* b.auth.issuePairingCredential({
        access: "full-access",
        purpose: "peer-link",
      });
      const introduced = yield* a.links.link(
        { url: b.url, pairingCode: pairing.credential, access: "full-access" },
        { autoViaEnvironmentId: EnvironmentId.make("environment-mac"), autoViaLabel: "Mac" },
      );
      expect(introduced.providerLoginSync).toBe(false);
      expect((yield* a.links.storedLinks)[0]?.providerLoginSync).toBe(false);

      yield* a.links.setProviderLoginSync(box.environmentId, true);
      const again = yield* b.auth.issuePairingCredential({
        access: "full-access",
        purpose: "peer-link",
      });
      const relinked = yield* a.links.link({
        url: b.url,
        pairingCode: again.credential,
        access: "full-access",
      });
      expect(relinked.providerLoginSync).toBe(true);
      expect((yield* a.links.storedLinks)[0]?.providerLoginSync).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("the peer names a linked environment by its current name after it is renamed", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const renamable: { -readonly [K in keyof typeof laptop]: (typeof laptop)[K] } = { ...laptop };
      const a = yield* makeA(renamable);
      yield* a.links.link({
        url: b.url,
        pairingCode: (yield* b.auth.issuePairingCredential({
          access: "auto",
          purpose: "peer-link",
        })).credential,
        access: "auto",
      });
      expect((yield* probe(a)).caller).toBe("Tess · Laptop");

      renamable.label = "Desk";
      expect((yield* probe(a)).caller).toBe("Tess · Desk");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("unlinking a peer revokes its GitHub token grant", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const a = yield* makeA(laptop);
      yield* linkTo(a.links, b);
      yield* a.broker.allow(box.environmentId);

      expect(yield* a.links.unlink(box.environmentId)).toEqual({
        removed: true,
        endedThere: true,
      });
      const issued = yield* a.broker.issue(box.environmentId).pipe(Effect.flip);
      expect(issued.reason).toBe("revoked");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("onboarding turns Linked environments on, and a link waits while it is off", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const a = yield* makeA(laptop);
      const pairing = yield* b.auth.issuePairingCredential();
      yield* a.settings.updateSettings({ linkedEnvironmentsEnabled: false });
      yield* b.settings.updateSettings({ linkedEnvironmentsEnabled: false });
      // Onboarding turns the lab on at both ends instead of refusing the new machine.
      yield* a.links.link({ url: b.url, pairingCode: pairing.credential, access: "auto" });
      expect(yield* a.settings.getSettings).toMatchObject({ linkedEnvironmentsEnabled: true });
      expect(yield* b.settings.getSettings).toMatchObject({ linkedEnvironmentsEnabled: true });
      expect((yield* linkedSessions(b)).map((session) => session.client.label)).toEqual([
        "Tess · Laptop",
      ]);

      yield* b.settings.updateSettings({ linkedEnvironmentsEnabled: false });
      // Not final, so a task already running there picks up again once it is back on.
      const waiting = yield* probe(a).pipe(Effect.flip);
      expect(waiting.code).toBe("orchestration_error");
      expect(waiting.message).toContain("has Linked environments turned off");
      yield* b.settings.updateSettings({ linkedEnvironmentsEnabled: true });
      expect(yield* probe(a)).toEqual({ caller: "Tess · Laptop", modes: "auto/default" });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/** A bare HTTP server on a socket of its own, answering with `handle`. */
const serveRaw = <E, R>(
  handle: (
    request: HttpServerRequest.HttpServerRequest,
  ) => Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
) =>
  Layer.build(Layer.fresh(NodeHttpServer.layerTest)).pipe(
    Effect.flatMap((server) =>
      Effect.gen(function* () {
        yield* HttpServer.serve(Effect.flatMap(HttpServerRequest.HttpServerRequest, handle)).pipe(
          Layer.build,
        );
        const address = (yield* HttpServer.HttpServer).address;
        if (address._tag === "UnixPathAddress") return yield* Effect.die("expected a TCP address");
        return `http://127.0.0.1:${address.port}`;
      }).pipe(Effect.provideContext(server)),
    ),
  );

it.effect("never follows a peer's redirect with the pairing code", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const received = yield* Ref.make<ReadonlyArray<string>>([]);
      const elsewhere = yield* serveRaw((request) =>
        Ref.update(received, (seen) => [...seen, `${request.method} ${request.url}`]).pipe(
          Effect.as(HttpServerResponse.empty({ status: 404 })),
        ),
      );
      // Answers as B, then sends every linking request on to another address.
      const front = yield* serveRaw((request) =>
        request.url.startsWith("/.well-known/t3/environment")
          ? HttpClient.get(`${b.url}${request.url}`).pipe(
              Effect.flatMap((response) => response.text),
              Effect.map((body) =>
                HttpServerResponse.text(body, { contentType: "application/json" }),
              ),
              Effect.provide(FetchHttpClient.layer),
              Effect.orDie,
            )
          : Effect.succeed(
              HttpServerResponse.empty({
                status: 307,
                headers: { location: `${elsewhere}${request.url}` },
              }),
            ),
      );
      const a = yield* makeA(laptop);
      const pairing = yield* b.auth.issuePairingCredential();
      yield* a.links
        .link({ url: front, pairingCode: pairing.credential, access: "auto" })
        .pipe(Effect.flip);
      expect(yield* Ref.get(received)).toEqual([]);
      expect(yield* a.links.list).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("never sends a link's token to an address that stops answering as that peer", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const a = yield* makeA(laptop);
      const pairing = yield* b.auth.issuePairingCredential();
      yield* a.links.link({ url: b.url, pairingCode: pairing.credential, access: "auto" });
      yield* probe(a);
      expect((yield* Ref.get(b.bearers)).length).toBeGreaterThan(0);

      // The address now answers as another environment, as a reused LAN address would.
      yield* Ref.set(b.descriptor, descriptorOf("environment-impostor", "Impostor"));
      yield* Ref.set(b.bearers, []);
      const failed = yield* probe(a).pipe(Effect.flip);
      expect(failed.message).toContain("Box did not answer");
      expect(yield* Ref.get(b.bearers)).toEqual([]);
      expect((yield* a.links.list).map((link) => link.status)).toEqual(["unreachable"]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "lists a peer asleep at every address as unreachable, and slow only if it answered lately",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const b = yield* serveB(box);
        // Another address of the same machine, asleep too.
        const wake = yield* Deferred.make<void>();
        const elsewhere = yield* serveRaw(() =>
          Deferred.await(wake).pipe(Effect.as(HttpServerResponse.empty({ status: 503 }))),
        );
        yield* Effect.addFinalizer(() => Deferred.succeed(wake, undefined));
        const a = yield* makeA(laptop);
        const pairing = yield* b.auth.issuePairingCredential();
        yield* a.links.link({
          url: b.url,
          alternateUrls: [elsewhere],
          pairingCode: pairing.credential,
          access: "auto",
        });

        yield* Ref.set(b.asleep, true);
        const listing = yield* a.links.list.pipe(Effect.forkScoped);
        yield* Queue.take(b.unanswered);
        yield* TestClock.adjust(Duration.seconds(3));
        const listed = yield* Fiber.join(listing);
        expect(listed.map((link) => link.status)).toEqual(["unreachable"]);
        // It answered when it was linked a moment ago, so it is only slow.
        expect(listed.map((link) => link.slow)).toEqual([true]);

        // A machine silent for an hour is switched off, not slow.
        const anHourAgo = DateTime.subtract(yield* DateTime.now, { hours: 1 });
        yield* a.sql`UPDATE peer_environment_links SET last_reached_at = ${DateTime.formatIso(anHourAgo)}`;
        const relisting = yield* a.links.list.pipe(Effect.forkScoped);
        yield* Queue.take(b.unanswered);
        yield* TestClock.adjust(Duration.seconds(3));
        const relisted = yield* Fiber.join(relisting);
        expect(relisted.map((link) => [link.status, link.slow])).toEqual([
          ["unreachable", undefined],
        ]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("lists a tailnet peer that answers after 4 seconds as reachable", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const port = new URL(b.url).port;
      const tailnet = `http://fixture.tailnet.ts.net:${port}`;
      const a = yield* makeA(laptop).pipe(
        Effect.provideService(PeerNameLookup.Resolver, {
          concurrent: 32,
          lookup: () => Promise.resolve(LOOPBACK),
        }),
      );
      const pairing = yield* b.auth.issuePairingCredential();
      yield* a.links.link({
        url: b.url,
        pairingCode: pairing.credential,
        access: "auto",
      });
      yield* a.sql`
        UPDATE peer_environment_links
        SET urls_json = ${JSON.stringify([tailnet])}
        WHERE environment_id = ${box.environmentId}
      `;
      yield* Ref.set(b.descriptorDelay, Duration.seconds(4));
      const listing = yield* a.links.list.pipe(Effect.forkScoped);
      yield* Queue.take(b.descriptorHeld);
      yield* TestClock.adjust(Duration.seconds(4));
      const listed = yield* Fiber.join(listing);
      expect(listed.map((link) => link.status)).toEqual(["reachable"]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/** The served peer's address under a host name that is not this machine's own `localhost`. */
const byHostName = (peer: ServedPeer) => peer.url.replace("127.0.0.1", "localhost.");

const LOOPBACK = [{ address: "127.0.0.1", family: 4 }];

/** The served peer's address under another host name, which the test's resolver decides. */
const underName = (peer: ServedPeer, host: string) => peer.url.replace("127.0.0.1", host);

/** One more link, listed under `label`, to an environment whose only address is `url`. */
const linkAlso = (a: Effect.Success<ReturnType<typeof makeA>>, url: string, label: string) => a.sql`
  INSERT INTO peer_environment_links (
    environment_id, secret_name, label, urls_json, access, linked_at, expires_at,
    last_reached_at, last_error, fenced
  )
  SELECT ${`environment-${label}`}, secret_name, ${label}, ${JSON.stringify([url])}, access,
    linked_at, expires_at, last_reached_at, last_error, fenced
  FROM peer_environment_links WHERE environment_id = ${box.environmentId}
`;

it.effect("reaches a peer saved under a host name while other peers' names do not resolve", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const slow = Array.from({ length: 8 }, (_, index) => `asleep-${index}.tailnet.ts.net`);
      const stalled = new Map<string, (addresses: typeof LOOPBACK) => void>();
      const allStalled = yield* Deferred.make<void>();
      const a = yield* makeA(laptop).pipe(
        Effect.provideService(PeerNameLookup.Resolver, {
          concurrent: 32,
          lookup: (host) =>
            slow.includes(host)
              ? new Promise((resolve) => {
                  stalled.set(host, resolve);
                  if (stalled.size === slow.length) Deferred.doneUnsafe(allStalled, Effect.void);
                })
              : Promise.resolve(LOOPBACK),
        }),
      );
      const pairing = yield* b.auth.issuePairingCredential();
      yield* a.links.link({ url: b.url, pairingCode: pairing.credential, access: "auto" });
      yield* a.sql`
        UPDATE peer_environment_links SET urls_json = ${JSON.stringify([byHostName(b)])}
      `;
      // Eight more links, listed before Box, whose names the resolver does not answer.
      for (const [index, host] of slow.entries()) {
        yield* linkAlso(a, underName(b, host), `A sleeper ${index}`);
      }

      const listing = yield* a.links.list.pipe(Effect.forkScoped);
      yield* Deferred.await(allStalled);
      // A call goes through while all eight lookups are still held.
      expect((yield* probe(a)).caller).toContain("Laptop");
      // The resolver answers at last, with an address where another environment lives.
      for (const resolve of stalled.values()) resolve(LOOPBACK);
      const listed = yield* Fiber.join(listing);
      expect(listed.map((link) => link.status)).toEqual([
        ...slow.map(() => "unreachable"),
        "reachable",
      ]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("reaches a peer by host name while unseen slow names are held and more names queue", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const aliases = Array.from({ length: 8 }, (_, index) => `box-${index}.tailnet.ts.net`);
      const lookedUp: Array<string> = [];
      const sleepers = ["asleep-a.tailnet.ts.net", "asleep-b.tailnet.ts.net"];
      const release: Array<(addresses: typeof LOOPBACK) => void> = [];
      const stalled = yield* Deferred.make<void>();
      const a = yield* makeA(laptop).pipe(
        Effect.provideService(PeerNameLookup.Resolver, {
          concurrent: 3,
          lookup: (host) => {
            lookedUp.push(host);
            if (!sleepers.includes(host)) return Promise.resolve(LOOPBACK);
            return new Promise((resolve) => {
              release.push(resolve);
              if (release.length === sleepers.length) Deferred.doneUnsafe(stalled, Effect.void);
            });
          },
        }),
      );
      const pairing = yield* b.auth.issuePairingCredential();
      yield* a.links.link({ url: b.url, pairingCode: pairing.credential, access: "auto" });
      // More names than may be looked up at once, all of them Box's. Its session uses the first.
      yield* a.sql`
        UPDATE peer_environment_links
        SET urls_json = ${JSON.stringify([byHostName(b), ...aliases.map((host) => underName(b, host))])}
      `;
      for (const [index, host] of sleepers.entries()) {
        yield* linkAlso(a, underName(b, host), `A sleeper ${index}`);
      }

      const listing = yield* a.links.list.pipe(Effect.forkScoped);
      yield* Deferred.await(stalled);
      // The sleepers hold two of the three slots; the calls to Box queue for the third.
      expect((yield* probe(a)).caller).toContain("Laptop");
      expect(lookedUp).toEqual(expect.arrayContaining([...aliases, "localhost."]));
      for (const resolve of release) resolve(LOOPBACK);
      const listed = yield* Fiber.join(listing);
      expect(listed.map((link) => link.status)).toEqual([
        "unreachable",
        "unreachable",
        "reachable",
      ]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("lists a peer as reachable at another address while its first one sleeps", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const described = yield* HttpClient.get(`${b.url}/.well-known/t3/environment`).pipe(
        Effect.flatMap((response) => response.text),
        Effect.provide(FetchHttpClient.layer),
      );
      // Another address of the same machine that answers.
      const elsewhere = yield* serveRaw(() =>
        Effect.succeed(HttpServerResponse.text(described, { contentType: "application/json" })),
      );
      const a = yield* makeA(laptop);
      const pairing = yield* b.auth.issuePairingCredential();
      yield* a.links.link({
        url: b.url,
        alternateUrls: [elsewhere],
        pairingCode: pairing.credential,
        access: "auto",
      });

      yield* Ref.set(b.asleep, true);
      expect((yield* a.links.list).map((link) => link.status)).toEqual(["reachable"]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("resolves a link at its answering address without waiting out a sleeping first", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const described = yield* HttpClient.get(`${b.url}/.well-known/t3/environment`).pipe(
        Effect.flatMap((response) => response.text),
        Effect.provide(FetchHttpClient.layer),
      );
      const elsewhere = yield* serveRaw(() =>
        Effect.succeed(HttpServerResponse.text(described, { contentType: "application/json" })),
      );
      const a = yield* makeA(laptop);
      const pairing = yield* b.auth.issuePairingCredential();
      yield* a.links.link({
        url: b.url,
        alternateUrls: [elsewhere],
        pairingCode: pairing.credential,
        access: "auto",
      });

      yield* Ref.set(b.asleep, true);
      const first = yield* a.links.resolve(box.environmentId).pipe(Effect.forkScoped);
      yield* Queue.take(b.unanswered);
      yield* TestClock.adjust(Duration.seconds(3));
      expect((yield* Fiber.join(first)).url).toBe(elsewhere);

      // The clock no longer moves: a resolve that probes the sleeping address first never returns.
      expect((yield* a.links.resolve(box.environmentId)).url).toBe(elsewhere);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a link the peer refuses as too old shows expired until it is linked again", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const a = yield* makeA(laptop);
      const link = () =>
        b.auth
          .issuePairingCredential()
          .pipe(
            Effect.flatMap((pairing) =>
              a.links.link({ url: b.url, pairingCode: pairing.credential, access: "auto" }),
            ),
          );
      const environmentId = (yield* link()).environmentId;
      expect((yield* a.links.list).map((entry) => entry.status)).toEqual(["reachable"]);

      const limited = yield* a.links.setProviderLoginSync(environmentId, true).pipe(Effect.flip);
      expect(limited.reason).toBe("pairing_rejected");
      expect((yield* a.links.storedLinks)[0]?.providerLoginSync).toBe(false);

      yield* a.links.requireRelink(environmentId);
      expect((yield* a.links.list)[0]).toMatchObject({ status: "expired", relinkRequired: true });

      yield* link();
      const [renewed] = yield* a.links.list;
      expect(renewed?.status).toBe("reachable");
      expect(renewed?.relinkRequired).toBeUndefined();

      yield* TestClock.adjust(Duration.days(31));
      const [expired] = yield* a.links.list;
      expect(expired?.status).toBe("expired");
      expect(expired?.relinkRequired).toBeUndefined();
      const invalid = yield* a.links.setProviderLoginSync(environmentId, true).pipe(Effect.flip);
      expect(invalid.reason).toBe("expired");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("tells the agent to link again once the peer revokes the link or it expires", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const a = yield* makeA(laptop);
      const pairing = yield* b.auth.issuePairingCredential();
      yield* a.links.link({ url: b.url, pairingCode: pairing.credential, access: "auto" });
      yield* probe(a);

      const [session] = yield* linkedSessions(b);
      yield* b.auth.revokeSession(session!.sessionId);
      const revoked = yield* probe(a).pipe(Effect.flip);
      expect(revoked.code).toBe("capability_denied");
      expect(revoked.message).toContain("revoked there");
      expect((yield* a.links.list)[0]).toMatchObject({
        status: "expired",
        relinkRequired: true,
      });

      yield* a.links.link({
        url: b.url,
        pairingCode: (yield* b.auth.issuePairingCredential()).credential,
        access: "auto",
      });
      // A link made with a peer that later answers without the fence, as
      // one made before the fence or a peer moved back to such a version.
      yield* Ref.set(b.descriptor, descriptorOf("environment-box", "Box", { linkFence: false }));
      yield* Ref.set(b.bearers, []);
      const unfenced = yield* probe(a).pipe(Effect.flip);
      expect(unfenced.code).toBe("capability_denied");
      expect(unfenced.message).toContain("cannot keep a linked agent's limits");
      expect(yield* Ref.get(b.bearers)).toEqual([]);
      yield* Ref.set(b.descriptor, box);

      // A link stored before links were marked: its session there is not a
      // link's, so the peer would not fence its work even though it can.
      yield* a.sql`UPDATE peer_environment_links SET fenced = 0`;
      // Linking again is its only way back, as for an expired link.
      expect((yield* a.links.list).map((link) => link.status)).toEqual(["expired"]);
      const legacy = yield* probe(a).pipe(Effect.flip);
      expect(legacy.code).toBe("capability_denied");
      expect(legacy.message).toContain("Link it again");
      expect(yield* Ref.get(b.bearers)).toEqual([]);
      yield* a.links.link({
        url: b.url,
        pairingCode: (yield* b.auth.issuePairingCredential()).credential,
        access: "auto",
      });
      yield* probe(a);

      yield* TestClock.adjust(Duration.days(31));
      expect((yield* a.links.list).map((link) => link.status)).toEqual(["expired"]);
      expect(yield* a.links.names).toEqual([]);
      yield* Ref.set(b.bearers, []);
      const expired = yield* probe(a).pipe(Effect.flip);
      expect(expired.code).toBe("capability_denied");
      expect(expired.message).toContain("expired");
      expect(yield* Ref.get(b.bearers)).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "refuses to link itself, plain http off this machine and the tailnet, or a peer that cannot hold a linked agent to its limits",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const b = yield* serveB(
          descriptorOf("environment-box", "Box", { mcpModeLimitHeader: false }),
        );
        const a = yield* makeA(laptop);
        const pairing = yield* b.auth.issuePairingCredential();
        const older = yield* a.links
          .link({ url: b.url, pairingCode: pairing.credential, access: "auto" })
          .pipe(Effect.flip);
        expect(older.reason).toBe("incompatible");
        // Nor one whose link's work could reach the user's own threads there.
        yield* Ref.set(b.descriptor, descriptorOf("environment-box", "Box", { linkFence: false }));
        const unfenced = yield* a.links
          .link({ url: b.url, pairingCode: pairing.credential, access: "auto" })
          .pipe(Effect.flip);
        expect(unfenced.reason).toBe("incompatible");

        // Plain http to a LAN address would carry the code and token in clear.
        const lan = yield* a.links
          .link({
            url: "http://192.168.1.20:3773",
            pairingCode: pairing.credential,
            access: "auto",
          })
          .pipe(Effect.flip);
        expect(lan.message).toContain("plain http");
        const lanAlternate = yield* a.links
          .link({
            url: b.url,
            alternateUrls: ["http://192.168.1.20:3773"],
            pairingCode: pairing.credential,
            access: "auto",
          })
          .pipe(Effect.flip);
        expect(lanAlternate.message).toContain("plain http");

        yield* Ref.set(b.descriptor, laptop);
        const self = yield* a.links
          .link({ url: b.url, pairingCode: pairing.credential, access: "auto" })
          .pipe(Effect.flip);
        expect(self.reason).toBe("self");
        // Neither attempt spent the pairing code on a session.
        expect(yield* linkedSessions(b)).toEqual([]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "linking a picked machine skips an address that answers as another, and never signs in there",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const impostor = yield* serveApart(descriptorOf("environment-impostor", "Impostor"));
        const b = yield* serveB(box);
        const a = yield* makeA(laptop);
        const pairing = yield* b.auth.issuePairingCredential();
        const linked = yield* a.links.link({
          url: impostor.url,
          alternateUrls: [b.url],
          pairingCode: pairing.credential,
          access: "auto",
          expectedEnvironmentId: box.environmentId,
        });
        expect(linked).toMatchObject({ environmentId: box.environmentId, urls: [b.url] });
        // A picked machine is never linked at this machine's own loopback.
        const own = yield* a.links
          .link({
            url: b.url.replace("127.0.0.1", "localhost"),
            pairingCode: pairing.credential,
            access: "auto",
            expectedEnvironmentId: box.environmentId,
          })
          .pipe(Effect.flip);
        expect(own.message).toContain("is this machine");
        yield* probe(a);
        expect(yield* linkedSessions(impostor)).toEqual([]);
        expect(yield* Ref.get(impostor.bearers)).toEqual([]);
        expect((yield* linkedSessions(b)).length).toBe(1);

        // An address alone that answers as the linked box never takes over its link.
        yield* Ref.set(impostor.descriptor, box);
        const second = yield* impostor.auth.issuePairingCredential();
        const taken = yield* a.links
          .link({ url: impostor.url, pairingCode: second.credential, access: "auto" })
          .pipe(Effect.flip);
        expect(taken.message).toContain("already linked");
        expect(yield* linkedSessions(impostor)).toEqual([]);
        expect(Option.getOrUndefined(yield* a.links.get(box.environmentId))?.urls).toEqual([b.url]);
        // The address the link already has still renews it.
        const renewal = yield* b.auth.issuePairingCredential();
        expect(
          yield* a.links.link({ url: b.url, pairingCode: renewal.credential, access: "auto" }),
        ).toMatchObject({ urls: [b.url] });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("linking a picked machine that answers nowhere names it and links nothing", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const impostor = yield* serveApart(descriptorOf("environment-impostor", "Impostor"));
      const a = yield* makeA(laptop);
      const failed = yield* a.links
        .link({
          url: impostor.url,
          alternateUrls: ["http://192.168.1.20:3773"],
          pairingCode: "unused",
          access: "auto",
          expectedEnvironmentId: box.environmentId,
          expectedLabel: "Box",
        })
        .pipe(Effect.flip);
      expect(failed.reason).toBe("unreachable");
      expect(failed.answeredAs).toBe("Impostor");
      expect(failed.message).toBe(
        `This environment could not reach Box: ${new URL(impostor.url).origin} answered as another environment, Impostor. http://192.168.1.20:3773 is plain http, which would send the link's credentials unencrypted. Use its https address, or its Tailscale address.`,
      );
      expect(yield* a.links.list).toEqual([]);
      expect(yield* linkedSessions(impostor)).toEqual([]);

      // Every address refused: the message says why.
      const refused = yield* a.links
        .link({
          url: "http://192.168.1.20:3773",
          pairingCode: "unused",
          access: "auto",
          expectedEnvironmentId: box.environmentId,
          expectedLabel: "Box",
        })
        .pipe(Effect.flip);
      expect(refused.message).toContain("could not reach Box");
      expect(refused.message).toContain("plain http");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.live("linking an address with nothing listening says so, unlike one that is not T3 Code", () =>
  Effect.scoped(
    Effect.gen(function* () {
      // Any test worker can reuse a closed ephemeral port; port 2 is privileged and outside that range.
      const closed = "http://127.0.0.1:2";
      const notT3 = yield* serveRaw(() =>
        Effect.succeed(
          HttpServerResponse.text("<h1>Not Found</h1>", { status: 404, contentType: "text/html" }),
        ),
      );
      const a = yield* makeA(laptop);
      const linking = (url: string) =>
        a.links.link({ url, pairingCode: "unused", access: "auto" }).pipe(Effect.flip);
      expect((yield* linking(closed)).message).toBe(`${closed} did not answer (ECONNREFUSED).`);
      expect((yield* linking(notT3)).message).toBe(
        `${notT3} answered, but not as a Tess environment this version understands.`,
      );
      expect(yield* a.links.list).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/** An https listener whose certificate this machine does not trust. */
const serveUntrusted = Layer.build(
  Layer.fresh(
    NodeHttpServer.layerServer(
      () =>
        NodeHttps.createServer({
          key: NodeFS.readFileSync(new URL("./fixtures/localhost-key.pem", import.meta.url)),
          cert: NodeFS.readFileSync(new URL("./fixtures/localhost-cert.pem", import.meta.url)),
        }),
      { port: 0, host: "127.0.0.1" },
    ),
  ),
).pipe(
  Effect.map((server) => {
    const address = Context.get(server, HttpServer.HttpServer).address;
    if (address._tag === "UnixPathAddress") throw new Error("expected a TCP address");
    return `https://127.0.0.1:${address.port}`;
  }),
);

it.effect("removes a stale loopback route after a peer answers elsewhere", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const a = yield* makeA(laptop);
      const pairing = yield* b.auth.issuePairingCredential();
      yield* a.links.link({ url: b.url, pairingCode: pairing.credential, access: "auto" });
      const stale = "http://localhost:3775";
      yield* a.sql`UPDATE peer_environment_links SET urls_json = ${JSON.stringify([stale, b.url])} WHERE environment_id = ${box.environmentId}`;
      const links = yield* a.links.list;
      expect(links[0]?.status).toBe("reachable");
      expect(Option.getOrThrow(yield* a.links.get(box.environmentId)).urls).toEqual([b.url]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("names an untrusted certificate instead of calling the peer something else", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const untrusted = yield* serveUntrusted;
      const a = yield* makeA(laptop);
      const failed = yield* a.links
        .link({ url: untrusted, pairingCode: "unused", access: "auto" })
        .pipe(Effect.flip);
      expect(failed.reason).toBe("unreachable");
      expect(failed.message).toContain("certificate this machine rejected");
      expect(failed.message).toContain("DEPTH_ZERO_SELF_SIGNED_CERT");
      expect(yield* a.links.list).toEqual([]);

      // A stored link tries its next address past an untrusted one.
      const b = yield* serveB(box);
      const pairing = yield* b.auth.issuePairingCredential();
      yield* a.links.link({ url: b.url, pairingCode: pairing.credential, access: "auto" });
      yield* a.sql`
        UPDATE peer_environment_links
        SET urls_json = ${JSON.stringify([untrusted, b.url])}
        WHERE environment_id = ${box.environmentId}
      `;
      expect((yield* a.links.resolve(box.environmentId)).url).toBe(b.url);
      expect((yield* a.links.list).map((link) => link.status)).toEqual(["reachable"]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it("reads Node's TLS verification code from anywhere in a cause chain", () => {
  for (const code of [
    "DEPTH_ZERO_SELF_SIGNED_CERT",
    "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
    "CERT_HAS_EXPIRED",
    "ERR_TLS_CERT_ALTNAME_INVALID",
    "HOSTNAME_MISMATCH",
    "INVALID_CA",
    "INVALID_PURPOSE",
    "PATH_LENGTH_EXCEEDED",
  ]) {
    expect(PeerLinks.certificateErrorCode({ code })).toBe(code);
  }
  const wrapped = { message: "fetch failed", cause: { cause: { code: "INVALID_CA" } } };
  expect(PeerLinks.certificateErrorCode(wrapped)).toBe("INVALID_CA");
  expect(PeerLinks.certificateErrorCode({ cause: { code: "ECONNREFUSED" } })).toBeUndefined();
  expect(PeerLinks.certificateErrorCode(new Error("timed out"))).toBeUndefined();
});
