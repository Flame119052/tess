import {
  type AuthMcpClientAccess,
  EnvironmentHttpApi,
  EnvironmentId,
  type ExecutionEnvironmentCapabilities,
  type PeerAutoLinkOfferInput,
  type PeerAutoLinkOfferResult,
  type PeerLink,
  type PeerLinkCreateInput,
  PeerLinkError,
} from "@t3tools/contracts";
import { isLocalLoopbackHost } from "@t3tools/shared/hostClassification";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import * as HttpClient from "effect/http/HttpClient";
import type * as SqlClient from "effect/sql/SqlClient";

import type * as ServerEnvironment from "../environment/ServerEnvironment.ts";

const AutoLinkApi = HttpApi.make(EnvironmentHttpApi.identifier)
  .add(EnvironmentHttpApi.groups.peerLink)
  .annotateMerge(EnvironmentHttpApi.annotations);

/** Who is offering, as the receiving machine authenticated it over the carrier link. */
export interface AutoLinkOfferCaller {
  readonly peerLink: boolean;
  readonly access: AuthMcpClientAccess;
  readonly peerEnvironmentId?: EnvironmentId;
}

export interface PeerAutoLink {
  /** Offers a just-linked machine to every other full-access link this machine holds. */
  readonly introduce: (newEnvironmentId: EnvironmentId) => Effect.Effect<void>;
  /** Retries introductions a member could not take yet, such as one that was asleep. */
  readonly retryPending: Effect.Effect<void>;
  /** Creates the offered link here, through the normal pairing flow. */
  readonly receive: (
    caller: AutoLinkOfferCaller,
    offer: PeerAutoLinkOfferInput,
  ) => Effect.Effect<PeerAutoLinkOfferResult, PeerLinkError>;
}

/** The parts of this machine's peer links an introduction uses, stated here so this module needs none of theirs. */
interface LinkAccess {
  readonly enabled: Effect.Effect<boolean>;
  readonly autoLinkEnabled: Effect.Effect<boolean>;
  readonly storedLinks: Effect.Effect<ReadonlyArray<PeerLink>, PeerLinkError>;
  readonly get: (
    environmentId: EnvironmentId,
  ) => Effect.Effect<Option.Option<PeerLink>, PeerLinkError>;
  readonly resolve: (environmentId: EnvironmentId) => Effect.Effect<
    {
      readonly link: PeerLink;
      readonly url: string;
      readonly token: string;
      readonly capabilities: ExecutionEnvironmentCapabilities;
    },
    PeerLinkError
  >;
  readonly link: (
    input: PeerLinkCreateInput,
    options?: { readonly autoViaEnvironmentId?: EnvironmentId; readonly autoViaLabel?: string },
  ) => Effect.Effect<PeerLink, PeerLinkError>;
}

/** The budget one offer round trip gets; a waking tailnet machine takes longer than a LAN one. */
const offerTimeout = (origin: string) =>
  URL.canParse(origin) && isLocalLoopbackHost(new URL(origin).hostname)
    ? Duration.seconds(10)
    : Duration.seconds(30);

const unanswered = (label: string) =>
  new PeerLinkError({
    reason: "unreachable",
    message: `${label} did not answer while automatic linking reached it. It will be offered again later.`,
  });

export const makePeerAutoLink = (deps: {
  readonly sql: SqlClient.SqlClient;
  readonly httpClient: HttpClient.HttpClient;
  readonly environment: ServerEnvironment.ServerEnvironment["Service"];
  readonly links: LinkAccess;
}): PeerAutoLink => {
  const { sql, links } = deps;
  // Credentials go only to the origin checked for them, never down a redirect.
  const peerHttpClient = HttpClient.transform(deps.httpClient, (response) =>
    Effect.provideService(response, FetchHttpClient.RequestInit, { redirect: "manual" }),
  );
  const clientFor = (origin: string) =>
    HttpApiClient.make(AutoLinkApi, { baseUrl: origin }).pipe(
      Effect.provideService(HttpClient.HttpClient, peerHttpClient),
    );

  /** A one-time pairing code from `target`, fetched over this machine's full-access link there. */
  const askLinkCode = Effect.fn("PeerAutoLink.askLinkCode")(function* (
    target: PeerLink,
    access: AuthMcpClientAccess,
    viaLabel: string,
  ) {
    const resolved = yield* links.resolve(target.environmentId);
    if (
      resolved.capabilities.linkClientPairing !== true ||
      resolved.capabilities.linkPairingForLink !== true
    ) {
      return Option.none<string>();
    }
    const api = yield* clientFor(resolved.url);
    return yield* api.peerLink
      .clientPairing({
        headers: { authorization: `Bearer ${resolved.token}` },
        payload: { scopes: [], clientLabel: viaLabel, link: { access } },
      })
      .pipe(
        Effect.timeout(offerTimeout(resolved.url)),
        Effect.map((issued) => Option.some(issued.credential)),
        // No cause: a response this version cannot read may hold the credential.
        Effect.mapError(() => unanswered(resolved.link.label)),
      );
  });

  /** Delivers one offer to the machine that is to redeem its code. */
  const deliverOffer = Effect.fn("PeerAutoLink.deliverOffer")(function* (
    recipient: PeerLink,
    offer: PeerAutoLinkOfferInput,
  ) {
    const resolved = yield* links.resolve(recipient.environmentId);
    if (resolved.capabilities.peerAutoLink !== true) {
      return { status: "unsupported" } satisfies PeerAutoLinkOfferResult;
    }
    const api = yield* clientFor(resolved.url);
    return yield* api.peerLink
      .autoLinkOffer({
        headers: { authorization: `Bearer ${resolved.token}` },
        payload: offer,
      })
      .pipe(
        Effect.timeout(offerTimeout(resolved.url)),
        // No cause: the request carried a one-time pairing code.
        Effect.mapError(() => unanswered(resolved.link.label)),
      );
  });

  const recordOutbox = (member: EnvironmentId, next: EnvironmentId, message: string) =>
    DateTime.now.pipe(
      Effect.flatMap(
        (now) =>
          sql`
          INSERT INTO peer_auto_link_outbox (
            member_environment_id, new_environment_id, attempts, last_error, updated_at
          ) VALUES (${member}, ${next}, 1, ${message.slice(0, 200)}, ${DateTime.formatIso(now)})
          ON CONFLICT (member_environment_id, new_environment_id) DO UPDATE SET
            attempts = peer_auto_link_outbox.attempts + 1,
            last_error = excluded.last_error,
            updated_at = excluded.updated_at
        `,
      ),
      Effect.ignoreCause({ log: true }),
    );

  const clearOutbox = (member: EnvironmentId, next: EnvironmentId) =>
    sql`
      DELETE FROM peer_auto_link_outbox
      WHERE member_environment_id = ${member} AND new_environment_id = ${next}
    `.pipe(Effect.ignoreCause({ log: true }));

  /** One direction: `recipient` links to `target`, with a code fetched from `target`. */
  const offerDirection = Effect.fn("PeerAutoLink.offerDirection")(function* (input: {
    readonly recipient: PeerLink;
    readonly target: PeerLink;
    readonly self: PeerLink;
  }) {
    const code = yield* askLinkCode(input.target, input.target.access, input.self.label);
    if (Option.isNone(code)) return { status: "unsupported" } satisfies PeerAutoLinkOfferResult;
    return yield* deliverOffer(input.recipient, {
      viaEnvironmentId: input.self.environmentId,
      viaLabel: input.self.label,
      newEnvironmentId: input.target.environmentId,
      newLabel: input.target.label,
      urls: input.target.urls,
      access: input.target.access,
      pairingCode: code.value,
    });
  });

  /** Links `member` and the new machine both ways, or records why not yet. */
  const introducePair = Effect.fn("PeerAutoLink.introducePair")(function* (input: {
    readonly member: PeerLink;
    readonly next: PeerLink;
    readonly self: PeerLink;
  }) {
    const { member, next, self } = input;
    const first = yield* offerDirection({ recipient: member, target: next, self });
    // Removed on the member stays removed, both ways: it was offered first.
    if (first.status === "unsupported") {
      yield* clearOutbox(member.environmentId, next.environmentId);
      return;
    }
    if (first.status === "skipped") {
      if (first.reason === "removed") {
        yield* clearOutbox(member.environmentId, next.environmentId);
      } else {
        yield* recordOutbox(
          member.environmentId,
          next.environmentId,
          first.reason === "auto_link_off"
            ? `Automatic linking is off on ${member.label}.`
            : `Linked environments is off on ${member.label}.`,
        );
      }
      return;
    }
    const second = yield* offerDirection({ recipient: next, target: member, self });
    if (
      second.status === "skipped" &&
      (second.reason === "auto_link_off" || second.reason === "disabled")
    ) {
      yield* recordOutbox(
        member.environmentId,
        next.environmentId,
        second.reason === "auto_link_off"
          ? `Automatic linking is off on ${next.label}.`
          : `Linked environments is off on ${next.label}.`,
      );
      return;
    }
    yield* clearOutbox(member.environmentId, next.environmentId);
  });

  /** Members worth introducing to: full-access links still in date, without asking them. */
  const eligible = (link: PeerLink, now: DateTime.Utc) =>
    link.access === "full-access" && DateTime.isGreaterThan(link.expiresAt, now);

  const introduce: PeerAutoLink["introduce"] = Effect.fn("PeerAutoLink.introduce")(function* (
    newEnvironmentId: EnvironmentId,
  ) {
    yield* Effect.gen(function* () {
      if (!(yield* links.enabled) || !(yield* links.autoLinkEnabled)) return;
      const self = yield* deps.environment.getDescriptor;
      const now = yield* DateTime.now;
      const stored = yield* links.storedLinks;
      const next = stored.find(
        (link) => link.environmentId === newEnvironmentId && eligible(link, now),
      );
      if (next === undefined) return;
      const selfLink: PeerLink = {
        environmentId: self.environmentId,
        label: self.label,
        urls: [],
        access: "full-access",
        linkedAt: now,
        expiresAt: now,
        lastReachedAt: null,
        lastError: null,
      };
      for (const member of stored) {
        if (
          member.environmentId === newEnvironmentId ||
          member.environmentId === self.environmentId ||
          !eligible(member, now)
        ) {
          continue;
        }
        yield* introducePair({ member, next, self: selfLink }).pipe(
          Effect.catch((error: PeerLinkError) =>
            recordOutbox(member.environmentId, next.environmentId, error.message),
          ),
        );
      }
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Automatic linking an introduction failed", { cause }),
      ),
    );
  });

  const retryPending: PeerAutoLink["retryPending"] = Effect.gen(function* () {
    if (!(yield* links.enabled) || !(yield* links.autoLinkEnabled)) return;
    const rows = yield* sql<{ member_environment_id: string; new_environment_id: string }>`
      SELECT member_environment_id, new_environment_id FROM peer_auto_link_outbox
    `.pipe(Effect.catchCause(() => Effect.succeed([])));
    if (rows.length === 0) return;
    const self = yield* deps.environment.getDescriptor;
    const now = yield* DateTime.now;
    const stored = yield* links.storedLinks.pipe(Effect.catchCause(() => Effect.succeed([])));
    const selfLink: PeerLink = {
      environmentId: self.environmentId,
      label: self.label,
      urls: [],
      access: "full-access",
      linkedAt: now,
      expiresAt: now,
      lastReachedAt: null,
      lastError: null,
    };
    const byId = new Map(stored.map((link) => [link.environmentId, link]));
    for (const row of rows) {
      const member = byId.get(EnvironmentId.make(row.member_environment_id));
      const next = byId.get(EnvironmentId.make(row.new_environment_id));
      if (
        member === undefined ||
        next === undefined ||
        !eligible(member, now) ||
        !eligible(next, now)
      ) {
        yield* clearOutbox(
          member?.environmentId ?? EnvironmentId.make(row.member_environment_id),
          EnvironmentId.make(row.new_environment_id),
        );
        continue;
      }
      yield* introducePair({ member, next, self: selfLink }).pipe(
        Effect.catch((error: PeerLinkError) =>
          recordOutbox(member.environmentId, next.environmentId, error.message),
        ),
      );
    }
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Retrying an automatic linking introduction failed", { cause }),
    ),
  );

  const receive: PeerAutoLink["receive"] = Effect.fn("PeerAutoLink.receive")(
    function* (caller, offer) {
      if (
        !caller.peerLink ||
        caller.access !== "full-access" ||
        caller.peerEnvironmentId === undefined ||
        caller.peerEnvironmentId !== offer.viaEnvironmentId
      ) {
        return yield* new PeerLinkError({
          reason: "pairing_rejected",
          message: "Only a full-access link from the offering machine may introduce another.",
        });
      }
      const self = yield* deps.environment.getDescriptor;
      const [url, ...alternateUrls] = offer.urls;
      if (
        url === undefined ||
        offer.newEnvironmentId === offer.viaEnvironmentId ||
        offer.newEnvironmentId === self.environmentId ||
        offer.viaEnvironmentId === self.environmentId
      ) {
        return yield* new PeerLinkError({
          reason: "pairing_rejected",
          message: "That automatic introduction does not name another machine.",
        });
      }
      if (!(yield* links.enabled)) return { status: "skipped", reason: "disabled" };
      if (!(yield* links.autoLinkEnabled)) return { status: "skipped", reason: "auto_link_off" };
      const tombstoned = yield* sql<{ environment_id: string }>`
      SELECT environment_id FROM peer_link_tombstones
      WHERE environment_id = ${offer.newEnvironmentId}
    `.pipe(Effect.catchCause(() => Effect.succeed([])));
      if (tombstoned.length > 0) return { status: "skipped", reason: "removed" };
      const existing = yield* links.get(offer.newEnvironmentId);
      if (
        Option.isSome(existing) &&
        DateTime.isGreaterThan(existing.value.expiresAt, yield* DateTime.now)
      ) {
        return { status: "already_linked" };
      }
      yield* links.link(
        {
          url,
          ...(alternateUrls.length > 0 ? { alternateUrls } : {}),
          pairingCode: offer.pairingCode,
          access: offer.access,
          expectedEnvironmentId: offer.newEnvironmentId,
          expectedLabel: offer.newLabel,
        },
        { autoViaEnvironmentId: offer.viaEnvironmentId, autoViaLabel: offer.viaLabel },
      );
      return { status: "linked" };
    },
  );

  return { introduce, retryPending, receive };
};
