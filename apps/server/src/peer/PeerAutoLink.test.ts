import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { EnvironmentId, type ExecutionEnvironmentDescriptor } from "@t3tools/contracts";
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
const makeMachine = (
  descriptor: ExecutionEnvironmentDescriptor,
  homeEnvironmentIds: ReadonlyArray<EnvironmentId> = [],
) =>
  Effect.gen(function* () {
    const settingsLayer = ServerSettings.layerTest({
      linkedEnvironmentsEnabled: true,
      homeEnvironmentIds,
    });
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
  ).pipe(Effect.provide(Layer.mergeAll(NodeHttpServer.layerTest, NodeCrypto.layer))),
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
  ).pipe(Effect.provide(Layer.mergeAll(NodeHttpServer.layerTest, NodeCrypto.layer))),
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
  ).pipe(Effect.provide(Layer.mergeAll(NodeHttpServer.layerTest, NodeCrypto.layer))),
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
  ).pipe(Effect.provide(Layer.mergeAll(NodeHttpServer.layerTest, NodeCrypto.layer))),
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
  ).pipe(Effect.provide(Layer.mergeAll(NodeHttpServer.layerTest, NodeCrypto.layer))),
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
  ).pipe(Effect.provide(Layer.mergeAll(NodeHttpServer.layerTest, NodeCrypto.layer))),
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
  ).pipe(Effect.provide(Layer.mergeAll(NodeHttpServer.layerTest, NodeCrypto.layer))),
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
  ).pipe(Effect.provide(Layer.mergeAll(NodeHttpServer.layerTest, NodeCrypto.layer))),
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
  ).pipe(Effect.provide(Layer.mergeAll(NodeHttpServer.layerTest, NodeCrypto.layer))),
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
  ).pipe(Effect.provide(Layer.mergeAll(NodeHttpServer.layerTest, NodeCrypto.layer))),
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
  ).pipe(Effect.provide(Layer.mergeAll(NodeHttpServer.layerTest, NodeCrypto.layer))),
);

/** The enrolled home machines of a configured fleet; a fourth machine is its worker. */
const FLEET = [
  EnvironmentId.make("environment-laptop"),
  EnvironmentId.make("environment-member"),
  EnvironmentId.make("environment-new"),
];

/**
 * A hub linked full-access to two enrolled home machines and to a worker, all
 * with the fleet configured: hub, member and next are home machines, the
 * worker is the same fleet's worker because it is not in its own list.
 */
const makeFleetHub = Effect.gen(function* () {
  const hub = yield* makeMachine(descriptorOf("environment-laptop", "Laptop", autoCaps), FLEET);
  const member = yield* makeMachine(descriptorOf("environment-member", "Member", autoCaps), FLEET);
  const next = yield* makeMachine(descriptorOf("environment-new", "Newbox", autoCaps), FLEET);
  const worker = yield* makeMachine(descriptorOf("environment-worker", "Worker", autoCaps), FLEET);
  yield* hub.settings.updateSettings({ autoLinkEnvironmentsEnabled: false });
  yield* linkTo(hub.links, member.served, "full-access");
  yield* linkTo(hub.links, next.served, "full-access");
  yield* linkTo(hub.links, worker.served, "full-access");
  yield* hub.settings.updateSettings({ autoLinkEnvironmentsEnabled: true });
  return { hub, member, next, worker };
});

it.effect("a configured fleet links homes both ways, and each home to the worker", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { hub, member, next, worker } = yield* makeFleetHub;
      yield* hub.links.introduceAutoLinks(next.descriptor.environmentId);

      // Both directions of the enrolled pair are made.
      expect(Option.isSome(yield* linked(member, next.descriptor.environmentId))).toBe(true);
      expect(Option.isSome(yield* linked(next, member.descriptor.environmentId))).toBe(true);
      // The mixed pair makes only the home→worker link, in the home's table.
      const nextToWorker = yield* linked(next, worker.descriptor.environmentId);
      expect(Option.isSome(nextToWorker)).toBe(true);
      expect(Option.getOrThrow(nextToWorker).access).toBe("full-access");
      expect(Option.getOrThrow(nextToWorker).autoLinkedViaEnvironmentId).toBe(
        hub.descriptor.environmentId,
      );
      // Nothing the other way: the worker was never offered or asked to link.
      expect(Option.isNone(yield* linked(worker, next.descriptor.environmentId))).toBe(true);
      expect(Option.isNone(yield* linked(worker, member.descriptor.environmentId))).toBe(true);

      // Asking for the worker by name links each enrolled machine to it, still
      // one way and never worker↔worker.
      yield* hub.links.introduceAutoLinks(worker.descriptor.environmentId);
      expect(Option.isSome(yield* linked(member, worker.descriptor.environmentId))).toBe(true);
      expect(Option.isNone(yield* linked(worker, member.descriptor.environmentId))).toBe(true);
      expect(Option.isNone(yield* linked(worker, next.descriptor.environmentId))).toBe(true);

      // The owner's manual link to the worker still reaches it...
      yield* hub.links.resolve(worker.descriptor.environmentId);
      // ...and unlinking it records the removal exactly as before.
      yield* hub.links.unlink(worker.descriptor.environmentId);
      expect(yield* hub.links.autoLinkRemoved(worker.descriptor.environmentId)).toBe(true);
    }),
  ).pipe(Effect.provide(Layer.mergeAll(NodeHttpServer.layerTest, NodeCrypto.layer))),
);

it.effect("a worker takes no offer and starts no introduction", () =>
  Effect.scoped(
    Effect.gen(function* () {
      // The hub is unconfigured, so it is the legacy mesh and offers to
      // everyone; only the worker's own settings make it a worker.
      const hub = yield* makeMachine(descriptorOf("environment-laptop", "Laptop", autoCaps));
      const worker = yield* makeMachine(
        descriptorOf("environment-worker", "Worker", autoCaps),
        FLEET,
      );
      const next = yield* makeMachine(descriptorOf("environment-new", "Newbox", autoCaps));
      yield* hub.settings.updateSettings({ autoLinkEnvironmentsEnabled: false });
      yield* linkTo(hub.links, worker.served, "full-access");
      yield* linkTo(hub.links, next.served, "full-access");
      yield* hub.settings.updateSettings({ autoLinkEnvironmentsEnabled: true });
      const mintedOnNext = (yield* next.served.auth.listPairingLinks()).length;

      // The offer stops at the worker's preflight: nothing minted, no link,
      // and the hub records it like any automatic-linking-off refusal.
      yield* hub.links.introduceAutoLinks(next.descriptor.environmentId);
      expect(Option.isNone(yield* linked(worker, next.descriptor.environmentId))).toBe(true);
      expect(Option.isNone(yield* linked(next, worker.descriptor.environmentId))).toBe(true);
      expect((yield* next.served.auth.listPairingLinks()).length).toBe(mintedOnNext);
      expect(
        yield* hub.sql<{ status: string; last_error: string | null }>`
          SELECT status, last_error FROM peer_auto_link_outbox
          WHERE member_environment_id = ${worker.descriptor.environmentId}
            AND new_environment_id = ${next.descriptor.environmentId}
        `,
      ).toMatchObject([{ status: "pending" }]);

      // The same refusal at receipt: an offer minted anyway redeems nothing.
      const caller = {
        peerLink: true,
        access: "full-access" as const,
        peerEnvironmentId: hub.descriptor.environmentId,
      };
      expect(
        yield* worker.links.receiveAutoLinkPreflight(caller, {
          viaEnvironmentId: hub.descriptor.environmentId,
          viaLabel: "Laptop",
          newEnvironmentId: next.descriptor.environmentId,
          newLabel: "Newbox",
          access: "full-access",
        }),
      ).toEqual({ accepts: false, reason: "auto_link_off" });
      const pairing = yield* next.served.auth.issuePairingCredential({
        access: "full-access",
        purpose: "peer-link",
      });
      expect(
        yield* worker.links.receiveAutoLinkOffer(caller, {
          viaEnvironmentId: hub.descriptor.environmentId,
          viaLabel: "Laptop",
          newEnvironmentId: next.descriptor.environmentId,
          newLabel: "Newbox",
          urls: [next.served.url],
          access: "full-access",
          pairingCode: pairing.credential,
        }),
      ).toEqual({ status: "skipped", reason: "auto_link_off" });

      // And at the commit itself: linking it by hand past the offer still fails.
      const pairingAgain = yield* next.served.auth.issuePairingCredential({
        access: "full-access",
        purpose: "peer-link",
      });
      const refused = yield* worker.links
        .link(
          {
            url: next.served.url,
            pairingCode: pairingAgain.credential,
            access: "full-access",
            expectedEnvironmentId: next.descriptor.environmentId,
          },
          { autoViaEnvironmentId: hub.descriptor.environmentId, autoViaLabel: "Laptop" },
        )
        .pipe(Effect.flip);
      expect(refused.reason).toBe("pairing_rejected");
      expect(refused.message).toContain("worker");
      expect(Option.isNone(yield* linked(worker, next.descriptor.environmentId))).toBe(true);

      // With no links of its own the worker starts no introduction either.
      yield* worker.links.introduceAutoLinks(next.descriptor.environmentId);
      expect(Option.isNone(yield* linked(next, worker.descriptor.environmentId))).toBe(true);
    }),
  ).pipe(Effect.provide(Layer.mergeAll(NodeHttpServer.layerTest, NodeCrypto.layer))),
);

it.effect("retry delivers each owed pair one way to a worker, and drops worker↔worker", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { hub, member, next, worker } = yield* makeFleetHub;
      const workerB = yield* makeMachine(
        descriptorOf("environment-worker-b", "WorkerB", autoCaps),
        FLEET,
      );
      yield* hub.settings.updateSettings({ autoLinkEnvironmentsEnabled: false });
      yield* linkTo(hub.links, workerB.served, "full-access");
      yield* hub.settings.updateSettings({ autoLinkEnvironmentsEnabled: true });
      // Owed pairs recorded while everything was eligible: enrolled↔enrolled,
      // worker↔enrolled (only the home side delivers), and worker↔worker.
      const past = DateTime.formatIso(DateTime.subtract(yield* DateTime.now, { minutes: 5 }));
      const seedRow = (memberId: EnvironmentId, newId: EnvironmentId) => hub.sql`
        INSERT INTO peer_auto_link_outbox (
          member_environment_id, new_environment_id, attempts, last_error, updated_at,
          status, next_attempt_at
        ) VALUES (${memberId}, ${newId}, 3, 'seeded', ${past}, 'pending', ${past})
      `;
      yield* seedRow(worker.descriptor.environmentId, next.descriptor.environmentId);
      yield* seedRow(workerB.descriptor.environmentId, worker.descriptor.environmentId);
      yield* seedRow(member.descriptor.environmentId, next.descriptor.environmentId);
      const mintedOnWorkerB = (yield* workerB.served.auth.listPairingLinks()).length;

      yield* hub.links.retryAutoLinkOffers;

      // The enrolled pair linked both ways; the worker pair only home→worker.
      expect(Option.isSome(yield* linked(member, next.descriptor.environmentId))).toBe(true);
      expect(Option.isSome(yield* linked(next, member.descriptor.environmentId))).toBe(true);
      expect(Option.isSome(yield* linked(next, worker.descriptor.environmentId))).toBe(true);
      expect(Option.isNone(yield* linked(worker, next.descriptor.environmentId))).toBe(true);
      expect(Option.isNone(yield* linked(workerB, worker.descriptor.environmentId))).toBe(true);
      expect(Option.isNone(yield* linked(worker, workerB.descriptor.environmentId))).toBe(true);
      expect(yield* hub.sql`SELECT member_environment_id FROM peer_auto_link_outbox`).toEqual([]);
      // The worker↔worker row was dropped before either worker was asked for a code.
      expect((yield* workerB.served.auth.listPairingLinks()).length).toBe(mintedOnWorkerB);
    }),
  ).pipe(Effect.provide(Layer.mergeAll(NodeHttpServer.layerTest, NodeCrypto.layer))),
);

it.effect("an enrolled machine takes an offer only over a link to an enrolled one", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { hub, member, next, worker } = yield* makeFleetHub;
      const workerCaller = {
        peerLink: true,
        access: "full-access" as const,
        peerEnvironmentId: worker.descriptor.environmentId,
      };
      const homeCaller = {
        peerLink: true,
        access: "full-access" as const,
        peerEnvironmentId: hub.descriptor.environmentId,
      };
      // An offer arriving over the worker's own link is refused at preflight —
      // whatever it would create — before anything is minted.
      expect(
        yield* member.links.receiveAutoLinkPreflight(workerCaller, {
          viaEnvironmentId: worker.descriptor.environmentId,
          viaLabel: "Worker",
          newEnvironmentId: next.descriptor.environmentId,
          newLabel: "Newbox",
          access: "full-access",
        }),
      ).toEqual({ accepts: false, reason: "auto_link_off" });
      // Over an enrolled carrier the same machine takes an offer for a worker.
      expect(
        yield* member.links.receiveAutoLinkPreflight(homeCaller, {
          viaEnvironmentId: hub.descriptor.environmentId,
          viaLabel: "Laptop",
          newEnvironmentId: worker.descriptor.environmentId,
          newLabel: "Worker",
          access: "full-access",
        }),
      ).toEqual({ accepts: true });

      // At the commit itself a fresh code redeems nothing over the wrong carrier.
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
          { autoViaEnvironmentId: worker.descriptor.environmentId, autoViaLabel: "Worker" },
        )
        .pipe(Effect.flip);
      expect(refused.reason).toBe("pairing_rejected");
      expect(refused.message).toContain("not an enrolled home machine");
      expect(Option.isNone(yield* linked(member, next.descriptor.environmentId))).toBe(true);

      // The worker offer over the enrolled carrier commits the home→worker link.
      const workerCode = yield* worker.served.auth.issuePairingCredential({
        access: "full-access",
        purpose: "peer-link",
      });
      const delivered = yield* member.links.receiveAutoLinkOffer(homeCaller, {
        viaEnvironmentId: hub.descriptor.environmentId,
        viaLabel: "Laptop",
        newEnvironmentId: worker.descriptor.environmentId,
        newLabel: "Worker",
        urls: [worker.served.url],
        access: "full-access",
        pairingCode: workerCode.credential,
      });
      expect(delivered.status).toBe("linked");
      const memberToWorker = yield* linked(member, worker.descriptor.environmentId);
      expect(Option.getOrThrow(memberToWorker).access).toBe("full-access");
      expect(Option.getOrThrow(memberToWorker).autoLinkedViaEnvironmentId).toBe(
        hub.descriptor.environmentId,
      );
    }),
  ).pipe(Effect.provide(Layer.mergeAll(NodeHttpServer.layerTest, NodeCrypto.layer))),
);

it.effect("a worker creates no outgoing link and sends no sign-ins, but still forgets", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const worker = yield* makeMachine(
        descriptorOf("environment-worker", "Worker", autoCaps),
        FLEET,
      );
      const member = yield* makeMachine(
        descriptorOf("environment-member", "Member", autoCaps),
        FLEET,
      );
      const pairing = yield* member.served.auth.issuePairingCredential({
        access: "full-access",
        purpose: "peer-link",
      });
      const input = {
        url: member.served.url,
        pairingCode: pairing.credential,
        access: "full-access" as const,
        expectedEnvironmentId: member.descriptor.environmentId,
      };
      // Every hand-driven create path is refused before the peer is probed.
      for (const attempt of [
        worker.links.link(input).pipe(Effect.asVoid),
        worker.links.linkUnlessLinked(input).pipe(Effect.asVoid),
      ]) {
        const refused = yield* attempt.pipe(Effect.flip);
        expect(refused.reason).toBe("pairing_rejected");
        expect(refused.message).toContain("worker");
      }
      expect(Option.isNone(yield* linked(worker, member.descriptor.environmentId))).toBe(true);

      // Enabling sign-in sending is refused; disabling and forgetting stay open.
      const sync = yield* worker.links
        .setProviderLoginSync(member.descriptor.environmentId, true)
        .pipe(Effect.flip);
      expect(sync.reason).toBe("pairing_rejected");
      expect(sync.message).toContain("worker");
      const off = yield* worker.links
        .setProviderLoginSync(member.descriptor.environmentId, false)
        .pipe(Effect.flip);
      expect(off.reason).toBe("unknown_link");
      const removed = yield* worker.links.unlink(member.descriptor.environmentId);
      expect(removed.removed).toBe(false);
    }),
  ).pipe(Effect.provide(Layer.mergeAll(NodeHttpServer.layerTest, NodeCrypto.layer))),
);
