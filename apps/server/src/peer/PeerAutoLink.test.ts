import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { type EnvironmentId, type ExecutionEnvironmentDescriptor } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { Toolkit } from "effect/ai";

import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as ServerSettings from "../serverSettings.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "./PeerLinks.testkit.ts";
import * as PeerLinks from "./PeerLinks.ts";

const NoTools = Toolkit.make();
const autoCaps = { linkClientPairing: true, linkPairingForLink: true, peerAutoLink: true };

/** A machine that both links out and answers offers, on its own database and socket. */
const makeMachine = (descriptor: ExecutionEnvironmentDescriptor) =>
  Effect.gen(function* () {
    const context = yield* Layer.build(layerLinkingEnvironment(descriptor));
    const links = Context.get(context, PeerLinks.PeerLinks);
    const settings = Context.get(context, ServerSettings.ServerSettingsService);
    // Each machine answers on a socket of its own, as serveApart does for two peers.
    const server = yield* Layer.build(Layer.fresh(NodeHttpServer.layerTest));
    const served = yield* servePeer(
      descriptor,
      McpHttpServer.toolkitRegistration(NoTools, McpToolAccess.toLayer(NoTools, {})),
      Layer.empty,
      links,
    ).pipe(Effect.provideContext(server));
    return { descriptor, links, settings, served };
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
