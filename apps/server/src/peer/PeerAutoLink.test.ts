import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { type EnvironmentId, type ExecutionEnvironmentDescriptor } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { Toolkit } from "effect/ai";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  descriptorOf,
  layerEnvironmentAuth,
  layerLinkingEnvironment,
  linkTo,
  servePeer,
} from "./PeerLinks.testkit.ts";
import * as PeerLinks from "./PeerLinks.ts";

const NoTools = Toolkit.make();
const autoCaps = { linkClientPairing: true, linkPairingForLink: true, peerAutoLink: true };

/**
 * A machine that both links out and answers offers, on its own database and
 * socket. Its auth, settings and database are one set, as a real machine's
 * are, shared by what it serves and by the links it holds.
 */
const makeMachine = (descriptor: ExecutionEnvironmentDescriptor) =>
  Effect.gen(function* () {
    const settingsLayer = ServerSettings.layerTest({ linkedEnvironmentsEnabled: true });
    const authLayer = layerEnvironmentAuth(
      "t3-peer-link-machine-",
      Sqlite.layerMemory,
      settingsLayer,
    );
    const linkingLayer = layerLinkingEnvironment(
      descriptor,
      undefined,
      Sqlite.layerMemory,
      settingsLayer,
    ).pipe(Layer.provide(authLayer));
    const context = yield* Layer.build(Layer.mergeAll(authLayer, linkingLayer));
    const auth = Context.get(context, EnvironmentAuth.EnvironmentAuth);
    const sql = Context.get(context, SqlClient.SqlClient);
    const settings = Context.get(context, ServerSettings.ServerSettingsService);
    const links = Context.get(context, PeerLinks.PeerLinks);
    // Each machine answers on a socket of its own, as serveApart does for two peers.
    const server = yield* Layer.build(Layer.fresh(NodeHttpServer.layerTest));
    const served = yield* servePeer(
      descriptor,
      McpHttpServer.toolkitRegistration(NoTools, McpToolAccess.toLayer(NoTools, {})),
      Layer.empty,
      links,
      context,
    ).pipe(Effect.provideContext(server));
    return { descriptor, links, settings, served, sql, auth };
  });

/** A hub linked full-access to a member, with automatic linking held off until told. */
const makeHubWithMember = Effect.gen(function* () {
  const hub = yield* makeMachine(descriptorOf("environment-laptop", "Laptop", autoCaps));
  const member = yield* makeMachine(descriptorOf("environment-member", "Member", autoCaps));
  const next = yield* makeMachine(descriptorOf("environment-new", "Newbox", autoCaps));
  yield* hub.settings.updateSettings({ autoLinkEnvironmentsEnabled: false });
  yield* linkTo(hub.links, member.served, "full-access");
  yield* linkTo(hub.links, next.served, "full-access");
  yield* hub.settings.updateSettings({ autoLinkEnvironmentsEnabled: true });
  return { hub, member, next };
});

type Machine = Effect.Success<ReturnType<typeof makeMachine>>;
const linked = (machine: Machine, target: EnvironmentId) => machine.links.get(target);

it.effect("introduces a newly linked machine to the other members, both ways", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { hub, member, next } = yield* makeHubWithMember;
      yield* hub.links.introduceAutoLinks(next.descriptor.environmentId);

      const memberToNew = yield* linked(member, next.descriptor.environmentId);
      expect(Option.isSome(memberToNew)).toBe(true);
      if (Option.isSome(memberToNew)) {
        expect(memberToNew.value).toMatchObject({
          access: "full-access",
          urls: [next.served.url],
          autoLinkedViaEnvironmentId: "environment-laptop",
          autoLinkedViaLabel: "Laptop",
        });
      }
      const newToMember = yield* linked(next, member.descriptor.environmentId);
      expect(Option.isSome(newToMember)).toBe(true);
      if (Option.isSome(newToMember)) {
        expect(newToMember.value).toMatchObject({
          access: "full-access",
          urls: [member.served.url],
          autoLinkedViaLabel: "Laptop",
        });
      }
      // The link the owner made by hand carries no automatic marking.
      const hubToNew = yield* linked(hub, next.descriptor.environmentId);
      expect(Option.isSome(hubToNew)).toBe(true);
      if (Option.isSome(hubToNew)) {
        expect(hubToNew.value.autoLinkedViaEnvironmentId).toBeUndefined();
      }
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest), Effect.provide(NodeCrypto.layer)),
);

it.effect("a machine unlinked on a member stays removed when it is offered again", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { hub, member, next } = yield* makeHubWithMember;
      // The member links the new machine by hand, then removes it.
      yield* linkTo(member.links, next.served, "full-access");
      yield* member.links.unlink(next.descriptor.environmentId);
      expect(Option.isNone(yield* linked(member, next.descriptor.environmentId))).toBe(true);

      // Even a direct automatic link attempt is refused: the removal stands.
      const pairing = yield* next.served.auth.issuePairingCredential({
        access: "full-access",
        purpose: "peer-link",
      });
      const refused = yield* member.links
        .link(
          {
            url: next.served.url,
            pairingCode: pairing.credential,
            access: "full-access",
            expectedEnvironmentId: next.descriptor.environmentId,
          },
          { autoViaEnvironmentId: hub.descriptor.environmentId, autoViaLabel: "Laptop" },
        )
        .pipe(Effect.flip);
      expect(refused.reason).toBe("pairing_rejected");
      expect(refused.message).toContain("removed");

      yield* hub.links.introduceAutoLinks(next.descriptor.environmentId);
      expect(Option.isNone(yield* linked(member, next.descriptor.environmentId))).toBe(true);
      // And the reverse direction is not created either.
      expect(Option.isNone(yield* linked(next, member.descriptor.environmentId))).toBe(true);

      // Linking it by hand again is the owner's way back.
      yield* linkTo(member.links, next.served, "full-access");
      expect(Option.isSome(yield* linked(member, next.descriptor.environmentId))).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest), Effect.provide(NodeCrypto.layer)),
);

it.effect("a member with automatic linking off is offered the machine once it turns it on", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { hub, member, next } = yield* makeHubWithMember;
      yield* member.settings.updateSettings({ autoLinkEnvironmentsEnabled: false });
      yield* hub.links.introduceAutoLinks(next.descriptor.environmentId);
      expect(Option.isNone(yield* linked(member, next.descriptor.environmentId))).toBe(true);
      expect(Option.isNone(yield* linked(next, member.descriptor.environmentId))).toBe(true);

      yield* member.settings.updateSettings({ autoLinkEnvironmentsEnabled: true });
      yield* TestClock.adjust("2 minutes");
      yield* hub.links.retryAutoLinkOffers;
      expect(Option.isSome(yield* linked(member, next.descriptor.environmentId))).toBe(true);
      expect(Option.isSome(yield* linked(next, member.descriptor.environmentId))).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest), Effect.provide(NodeCrypto.layer)),
);

it.effect("a member linked below full access is not introduced to anyone", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const hub = yield* makeMachine(descriptorOf("environment-laptop", "Laptop", autoCaps));
      const member = yield* makeMachine(descriptorOf("environment-member", "Member", autoCaps));
      const next = yield* makeMachine(descriptorOf("environment-new", "Newbox", autoCaps));
      yield* hub.settings.updateSettings({ autoLinkEnvironmentsEnabled: false });
      yield* linkTo(hub.links, member.served, "auto");
      yield* linkTo(hub.links, next.served, "full-access");
      yield* hub.settings.updateSettings({ autoLinkEnvironmentsEnabled: true });
      yield* hub.links.introduceAutoLinks(next.descriptor.environmentId);
      expect(Option.isNone(yield* linked(member, next.descriptor.environmentId))).toBe(true);
      expect(Option.isNone(yield* linked(next, member.descriptor.environmentId))).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest), Effect.provide(NodeCrypto.layer)),
);

it.effect("a target with automatic linking off mints nothing, and neither link is made", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { hub, member, next } = yield* makeHubWithMember;
      const mintedBefore = (yield* next.served.auth.listPairingLinks()).length;
      yield* next.settings.updateSettings({ autoLinkEnvironmentsEnabled: false });
      yield* hub.links.introduceAutoLinks(next.descriptor.environmentId);
      expect(Option.isNone(yield* linked(member, next.descriptor.environmentId))).toBe(true);
      expect(Option.isNone(yield* linked(next, member.descriptor.environmentId))).toBe(true);
      expect((yield* next.served.auth.listPairingLinks()).length).toBe(mintedBefore);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest), Effect.provide(NodeCrypto.layer)),
);

it.effect("a member removed on the target stops the introduction there, minting nothing", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { hub, member, next } = yield* makeHubWithMember;
      // The target links the member, then its owner removes the member there.
      yield* linkTo(next.links, member.served, "full-access");
      yield* next.links.unlink(member.descriptor.environmentId);
      const mintedBefore = (yield* next.served.auth.listPairingLinks()).length;
      yield* hub.links.introduceAutoLinks(next.descriptor.environmentId);
      expect(Option.isNone(yield* linked(member, next.descriptor.environmentId))).toBe(true);
      expect(Option.isNone(yield* linked(next, member.descriptor.environmentId))).toBe(true);
      expect((yield* next.served.auth.listPairingLinks()).length).toBe(mintedBefore);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest), Effect.provide(NodeCrypto.layer)),
);

it.effect("unlinking a machine also revokes the session it holds here", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const hub = yield* makeMachine(descriptorOf("environment-laptop", "Laptop", autoCaps));
      const member = yield* makeMachine(descriptorOf("environment-member", "Member", autoCaps));
      yield* linkTo(hub.links, member.served, "full-access");
      yield* linkTo(member.links, hub.served, "full-access");
      const inbound = (machine: Machine) =>
        machine.served.auth
          .listSessions()
          .pipe(
            Effect.map((sessions) =>
              sessions.filter(
                (session) =>
                  session.subject === "mcp-client" && session.client.label === "Tess · Member",
              ),
            ),
          );
      expect((yield* inbound(hub)).length).toBeGreaterThan(0);
      yield* hub.links.unlink(member.descriptor.environmentId);
      expect((yield* inbound(hub)).length).toBe(0);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest), Effect.provide(NodeCrypto.layer)),
);

it.effect("a refusing member causes no mints, and its retries back off", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { hub, member, next } = yield* makeHubWithMember;
      yield* member.settings.updateSettings({ autoLinkEnvironmentsEnabled: false });
      const mintedOnNext = (yield* next.served.auth.listPairingLinks()).length;
      const mintedOnMember = (yield* member.served.auth.listPairingLinks()).length;
      const outboxRow = () =>
        hub.sql<{ attempts: number; status: string }>`
          SELECT attempts, status FROM peer_auto_link_outbox
          WHERE member_environment_id = ${member.descriptor.environmentId}
            AND new_environment_id = ${next.descriptor.environmentId}
        `;
      yield* hub.links.introduceAutoLinks(next.descriptor.environmentId);
      expect((yield* next.served.auth.listPairingLinks()).length).toBe(mintedOnNext);
      expect((yield* member.served.auth.listPairingLinks()).length).toBe(mintedOnMember);
      expect(yield* outboxRow()).toMatchObject([{ attempts: 1, status: "pending" }]);

      // Not due yet: a retry right away changes nothing and mints nothing.
      yield* hub.links.retryAutoLinkOffers;
      expect(yield* outboxRow()).toMatchObject([{ attempts: 1, status: "pending" }]);
      expect((yield* next.served.auth.listPairingLinks()).length).toBe(mintedOnNext);

      // Due after the backoff: one more refused try, still no mint.
      yield* TestClock.adjust("2 minutes");
      yield* hub.links.retryAutoLinkOffers;
      expect(yield* outboxRow()).toMatchObject([{ attempts: 2, status: "pending" }]);
      expect((yield* next.served.auth.listPairingLinks()).length).toBe(mintedOnNext);
      expect((yield* member.served.auth.listPairingLinks()).length).toBe(mintedOnMember);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest), Effect.provide(NodeCrypto.layer)),
);

it.effect("an introduction that keeps refusing is left skipped after the attempt cap", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { hub, member, next } = yield* makeHubWithMember;
      yield* member.settings.updateSettings({ autoLinkEnvironmentsEnabled: false });
      const past = DateTime.formatIso(DateTime.subtract(yield* DateTime.now, { minutes: 5 }));
      yield* hub.sql`
        INSERT INTO peer_auto_link_outbox (
          member_environment_id, new_environment_id, attempts, last_error, updated_at,
          status, next_attempt_at
        ) VALUES (
          ${member.descriptor.environmentId}, ${next.descriptor.environmentId}, 7,
          'seeded', ${past}, 'pending', ${past}
        )
      `;
      const mintedOnNext = (yield* next.served.auth.listPairingLinks()).length;
      yield* hub.links.retryAutoLinkOffers;
      const row = () =>
        hub.sql<{ attempts: number; status: string }>`
          SELECT attempts, status FROM peer_auto_link_outbox
          WHERE member_environment_id = ${member.descriptor.environmentId}
            AND new_environment_id = ${next.descriptor.environmentId}
        `;
      expect(yield* row()).toMatchObject([{ attempts: 8, status: "skipped" }]);

      // Skipped is terminal: even long after, no retry and no mint.
      yield* TestClock.adjust("2 hours");
      yield* hub.links.retryAutoLinkOffers;
      expect(yield* row()).toMatchObject([{ attempts: 8, status: "skipped" }]);
      expect((yield* next.served.auth.listPairingLinks()).length).toBe(mintedOnNext);
      expect(Option.isNone(yield* linked(member, next.descriptor.environmentId))).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest), Effect.provide(NodeCrypto.layer)),
);

it.effect("an automatic link never turns Linked environments on", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const member = yield* makeMachine(descriptorOf("environment-member", "Member", autoCaps));
      const next = yield* makeMachine(descriptorOf("environment-new", "Newbox", autoCaps));
      const hub = yield* makeMachine(descriptorOf("environment-laptop", "Laptop", autoCaps));
      const attempt = () =>
        next.served.auth
          .issuePairingCredential({ access: "full-access", purpose: "peer-link" })
          .pipe(
            Effect.flatMap((pairing) =>
              member.links.link(
                {
                  url: next.served.url,
                  pairingCode: pairing.credential,
                  access: "full-access",
                  expectedEnvironmentId: next.descriptor.environmentId,
                },
                {
                  autoViaEnvironmentId: hub.descriptor.environmentId,
                  autoViaLabel: "Laptop",
                },
              ),
            ),
            Effect.flip,
          );
      yield* member.settings.updateSettings({ linkedEnvironmentsEnabled: false });
      expect(yield* attempt()).toMatchObject({ _tag: "PeerLinkError", reason: "disabled" });
      expect((yield* member.settings.getSettings).linkedEnvironmentsEnabled).toBe(false);
      expect(Option.isNone(yield* linked(member, next.descriptor.environmentId))).toBe(true);

      yield* member.settings.updateSettings({
        linkedEnvironmentsEnabled: true,
        autoLinkEnvironmentsEnabled: false,
      });
      expect(yield* attempt()).toMatchObject({ _tag: "PeerLinkError", reason: "disabled" });
      expect(Option.isNone(yield* linked(member, next.descriptor.environmentId))).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest), Effect.provide(NodeCrypto.layer)),
);

it.effect("a failed links read leaves owed introductions untouched", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { hub, member, next } = yield* makeHubWithMember;
      const past = DateTime.formatIso(DateTime.subtract(yield* DateTime.now, { minutes: 5 }));
      yield* hub.sql`
        INSERT INTO peer_auto_link_outbox (
          member_environment_id, new_environment_id, attempts, last_error, updated_at,
          status, next_attempt_at
        ) VALUES (
          ${member.descriptor.environmentId}, ${next.descriptor.environmentId}, 3,
          'seeded', ${past}, 'pending', ${past}
        )
      `;
      yield* hub.sql`DROP TABLE peer_environment_links`;
      yield* hub.links.retryAutoLinkOffers;
      expect(
        yield* hub.sql<{ attempts: number; status: string }>`
          SELECT attempts, status FROM peer_auto_link_outbox
          WHERE member_environment_id = ${member.descriptor.environmentId}
            AND new_environment_id = ${next.descriptor.environmentId}
        `,
      ).toMatchObject([{ attempts: 3, status: "pending" }]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest), Effect.provide(NodeCrypto.layer)),
);
