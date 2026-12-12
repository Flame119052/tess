import {
  type AuthMcpClientAccess,
  EnvironmentHttpApi,
  EnvironmentId,
  type ExecutionEnvironmentCapabilities,
  type PeerAutoLinkOfferInput,
  type PeerAutoLinkOfferResult,
  type PeerAutoLinkPreflightInput,
  type PeerAutoLinkPreflightResult,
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
import {
  autoLinkMayIntroduce,
  autoLinkMayReceive,
  autoLinkOfferRecipients,
  type AutoLinkOfferRecipients,
} from "./PeerTopology.ts";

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
  /** Whether an introduction would be taken here, without creating anything. */
  readonly receivePreflight: (
    caller: AutoLinkOfferCaller,
    input: PeerAutoLinkPreflightInput,
  ) => Effect.Effect<PeerAutoLinkPreflightResult, PeerLinkError>;
}

/** The parts of this machine's peer links an introduction uses, stated here so this module needs none of theirs. */
interface LinkAccess {
  readonly enabled: Effect.Effect<boolean>;
  readonly autoLinkEnabled: Effect.Effect<boolean>;
  readonly autoLinkRemoved: (environmentId: EnvironmentId) => Effect.Effect<boolean, PeerLinkError>;
  /** This machine's enrolled home machines; empty keeps the legacy mesh. */
  readonly homeEnvironments: Effect.Effect<ReadonlyArray<EnvironmentId>>;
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
    forEnvironmentId: EnvironmentId,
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
        payload: {
          scopes: [],
          clientLabel: viaLabel,
          link: { access, auto: { forEnvironmentId } },
        },
      })
      .pipe(
        Effect.timeout(offerTimeout(resolved.url)),
        Effect.map((issued) => Option.some(issued.credential)),
        // No cause: a response this version cannot read may hold the credential.
        Effect.mapError(() => unanswered(resolved.link.label)),
      );
  });

  /** Asks `machine` whether it would take an introduction to `about`, before anything is minted. */
  const askPreflight = Effect.fn("PeerAutoLink.askPreflight")(function* (
    machine: PeerLink,
    about: PeerLink,
    self: PeerLink,
  ) {
    const resolved = yield* links.resolve(machine.environmentId);
    if (resolved.capabilities.peerAutoLink !== true) {
      return Option.none<PeerAutoLinkPreflightResult>();
    }
    const api = yield* clientFor(resolved.url);
    return yield* api.peerLink
      .autoLinkPreflight({
        headers: { authorization: `Bearer ${resolved.token}` },
        payload: {
          viaEnvironmentId: self.environmentId,
          viaLabel: self.label,
          newEnvironmentId: about.environmentId,
          newLabel: about.label,
          access: about.access,
        },
      })
      .pipe(
        Effect.timeout(offerTimeout(resolved.url)),
        Effect.asSome,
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

  /** Attempts before an owed introduction is left skipped instead of retried. */
  const MAX_OUTBOX_ATTEMPTS = 8;
  /** The delay before the next try doubles from a minute up to an hour. */
  const backoffMinutes = (attempts: number) => Math.min(60, 2 ** Math.max(0, attempts - 1));

  const recordOutbox = Effect.fn("PeerAutoLink.recordOutbox")(function* (
    member: EnvironmentId,
    next: EnvironmentId,
    message: string,
    fresh = false,
  ) {
    yield* Effect.gen(function* () {
      const now = yield* DateTime.now;
      const existing = yield* sql<{ attempts: number; status: string }>`
        SELECT attempts, status FROM peer_auto_link_outbox
        WHERE member_environment_id = ${member} AND new_environment_id = ${next}
      `.pipe(Effect.catchCause(() => Effect.succeed([])));
      const row = existing[0];
      const attempts =
        fresh || row === undefined || row.status === "skipped" ? 1 : row.attempts + 1;
      const skipped = attempts >= MAX_OUTBOX_ATTEMPTS;
      const status = skipped ? "skipped" : "pending";
      const nextAttemptAt = skipped
        ? null
        : DateTime.formatIso(DateTime.add(now, { minutes: backoffMinutes(attempts) }));
      yield* sql`
        INSERT INTO peer_auto_link_outbox (
          member_environment_id, new_environment_id, attempts, last_error, updated_at,
          status, next_attempt_at
        ) VALUES (
          ${member}, ${next}, ${attempts}, ${message.slice(0, 200)},
          ${DateTime.formatIso(now)}, ${status}, ${nextAttemptAt}
        )
        ON CONFLICT (member_environment_id, new_environment_id) DO UPDATE SET
          attempts = excluded.attempts,
          last_error = excluded.last_error,
          updated_at = excluded.updated_at,
          status = excluded.status,
          next_attempt_at = excluded.next_attempt_at
      `;
    }).pipe(Effect.ignoreCause({ log: true }));
  });

  const clearOutbox = (member: EnvironmentId, next: EnvironmentId) =>
    sql`
      DELETE FROM peer_auto_link_outbox
      WHERE member_environment_id = ${member} AND new_environment_id = ${next}
    `.pipe(Effect.ignoreCause({ log: true }));

  const refusedMessage = (
    reason: "auto_link_off" | "removed" | "disabled" | undefined,
    label: string,
  ) =>
    reason === "auto_link_off"
      ? `Automatic linking is off on ${label}.`
      : reason === "removed"
        ? `${label} was removed on the other machine.`
        : `Linked environments is off on ${label}.`;

  // Only homes receive offers. Check everyone before minting any pairing codes.
  const introducePair = Effect.fn("PeerAutoLink.introducePair")(function* (input: {
    readonly member: PeerLink;
    readonly next: PeerLink;
    readonly self: PeerLink;
    /** A fresh introduction restarts the backoff; a retry continues it. */
    readonly fresh: boolean;
    /** Which pair members get an offer; a worker is never asked or offered. */
    readonly recipients: AutoLinkOfferRecipients;
  }) {
    const { member, next, self } = input;
    const toMember = input.recipients === "both" || input.recipients === "member";
    const toNext = input.recipients === "both" || input.recipients === "next";
    if (toMember) {
      const memberAccepts = yield* askPreflight(member, next, self);
      if (Option.isNone(memberAccepts)) {
        yield* clearOutbox(member.environmentId, next.environmentId);
        return;
      }
      if (!memberAccepts.value.accepts) {
        if (memberAccepts.value.reason === "removed") {
          yield* clearOutbox(member.environmentId, next.environmentId);
        } else {
          yield* recordOutbox(
            member.environmentId,
            next.environmentId,
            refusedMessage(memberAccepts.value.reason, member.label),
            input.fresh,
          );
        }
        return;
      }
    }
    if (toNext) {
      const nextAccepts = yield* askPreflight(next, member, self);
      if (Option.isNone(nextAccepts)) {
        yield* clearOutbox(member.environmentId, next.environmentId);
        return;
      }
      if (!nextAccepts.value.accepts) {
        if (nextAccepts.value.reason === "removed") {
          yield* clearOutbox(member.environmentId, next.environmentId);
        } else {
          yield* recordOutbox(
            member.environmentId,
            next.environmentId,
            refusedMessage(nextAccepts.value.reason, next.label),
            input.fresh,
          );
        }
        return;
      }
    }
    const codeForMember = toMember
      ? yield* askLinkCode(next, next.access, self.label, member.environmentId)
      : Option.none<string>();
    if (toMember && Option.isNone(codeForMember)) {
      yield* clearOutbox(member.environmentId, next.environmentId);
      return;
    }
    const codeForNext = toNext
      ? yield* askLinkCode(member, member.access, self.label, next.environmentId)
      : Option.none<string>();
    if (toNext && Option.isNone(codeForNext)) {
      yield* clearOutbox(member.environmentId, next.environmentId);
      return;
    }
    if (toMember) {
      const first = yield* deliverOffer(member, {
        viaEnvironmentId: self.environmentId,
        viaLabel: self.label,
        newEnvironmentId: next.environmentId,
        newLabel: next.label,
        urls: next.urls,
        access: next.access,
        pairingCode: Option.getOrThrow(codeForMember),
      });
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
            refusedMessage(first.reason, member.label),
            input.fresh,
          );
        }
        return;
      }
    }
    if (toNext) {
      const second = yield* deliverOffer(next, {
        viaEnvironmentId: self.environmentId,
        viaLabel: self.label,
        newEnvironmentId: member.environmentId,
        newLabel: member.label,
        urls: member.urls,
        access: member.access,
        pairingCode: Option.getOrThrow(codeForNext),
      });
      if (
        second.status === "skipped" &&
        (second.reason === "auto_link_off" || second.reason === "disabled")
      ) {
        yield* recordOutbox(
          member.environmentId,
          next.environmentId,
          refusedMessage(second.reason, next.label),
          input.fresh,
        );
        return;
      }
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
      const homeEnvironments = yield* links.homeEnvironments;
      // A worker starts no introductions; a home pairs only enrolled machines.
      if (!autoLinkMayIntroduce(self.environmentId, homeEnvironments)) return;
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
        const recipients = autoLinkOfferRecipients(
          self.environmentId,
          homeEnvironments,
          member.environmentId,
          next.environmentId,
        );
        if (recipients === "none") continue;
        yield* introducePair({ member, next, self: selfLink, fresh: true, recipients }).pipe(
          Effect.catch((error: PeerLinkError) =>
            recordOutbox(member.environmentId, next.environmentId, error.message, true),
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
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const rows = yield* sql<{ member_environment_id: string; new_environment_id: string }>`
      SELECT member_environment_id, new_environment_id FROM peer_auto_link_outbox
      WHERE status = 'pending'
        AND (next_attempt_at IS NULL OR next_attempt_at <= ${nowIso})
    `.pipe(Effect.catchCause(() => Effect.succeed([])));
    if (rows.length === 0) return;
    const self = yield* deps.environment.getDescriptor;
    const now = yield* DateTime.now;
    // A failed read proves nothing about the links: leave every owed row
    // exactly as it is rather than clearing introductions still owed.
    const stored = yield* links.storedLinks.pipe(Effect.option);
    if (Option.isNone(stored)) {
      yield* Effect.logWarning(
        "Automatic linking retries were skipped because the links could not be read.",
      );
      return;
    }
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
    const homeEnvironments = yield* links.homeEnvironments;
    const byId = new Map(stored.value.map((link) => [link.environmentId, link]));
    for (const row of rows) {
      const member = byId.get(EnvironmentId.make(row.member_environment_id));
      const next = byId.get(EnvironmentId.make(row.new_environment_id));
      const recipients =
        member === undefined || next === undefined
          ? ("none" as const)
          : autoLinkOfferRecipients(
              self.environmentId,
              homeEnvironments,
              member.environmentId,
              next.environmentId,
            );
      if (
        member === undefined ||
        next === undefined ||
        !eligible(member, now) ||
        !eligible(next, now) ||
        // A stale row is re-checked now, not when it was recorded: a machine
        // since made a worker, or a pair left no enrolled side, drops out.
        recipients === "none"
      ) {
        yield* clearOutbox(
          member?.environmentId ?? EnvironmentId.make(row.member_environment_id),
          EnvironmentId.make(row.new_environment_id),
        );
        continue;
      }
      yield* introducePair({ member, next, self: selfLink, fresh: false, recipients }).pipe(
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

  /** Why this caller may not introduce `via`'s machine to this one, in the offer's own words. */
  const callerRefusal = Effect.fn("PeerAutoLink.callerRefusal")(function* (
    caller: AutoLinkOfferCaller,
    viaEnvironmentId: EnvironmentId,
    newEnvironmentId: EnvironmentId,
  ) {
    if (
      !caller.peerLink ||
      caller.access !== "full-access" ||
      caller.peerEnvironmentId === undefined ||
      caller.peerEnvironmentId !== viaEnvironmentId
    ) {
      return new PeerLinkError({
        reason: "pairing_rejected",
        message: "Only a full-access link from the offering machine may introduce another.",
      });
    }
    const self = yield* deps.environment.getDescriptor;
    if (
      newEnvironmentId === viaEnvironmentId ||
      newEnvironmentId === self.environmentId ||
      viaEnvironmentId === self.environmentId
    ) {
      return new PeerLinkError({
        reason: "pairing_rejected",
        message: "That automatic introduction does not name another machine.",
      });
    }
    return undefined;
  });

  const receivePreflight: PeerAutoLink["receivePreflight"] = Effect.fn(
    "PeerAutoLink.receivePreflight",
  )(function* (caller, input) {
    const refusal = yield* callerRefusal(caller, input.viaEnvironmentId, input.newEnvironmentId);
    if (refusal !== undefined) return yield* refusal;
    if (!(yield* links.enabled)) return { accepts: false, reason: "disabled" };
    if (!(yield* links.autoLinkEnabled)) return { accepts: false, reason: "auto_link_off" };
    if (yield* links.autoLinkRemoved(input.newEnvironmentId)) {
      return { accepts: false, reason: "removed" };
    }
    // A worker takes no offer; a home takes one only over a link to an
    // enrolled machine.
    const self = yield* deps.environment.getDescriptor;
    if (
      !autoLinkMayReceive(self.environmentId, yield* links.homeEnvironments, input.viaEnvironmentId)
    ) {
      return { accepts: false, reason: "auto_link_off" };
    }
    return { accepts: true };
  });

  const receive: PeerAutoLink["receive"] = Effect.fn("PeerAutoLink.receive")(
    function* (caller, offer) {
      const refusal = yield* callerRefusal(caller, offer.viaEnvironmentId, offer.newEnvironmentId);
      if (refusal !== undefined) return yield* refusal;
      const [url, ...alternateUrls] = offer.urls;
      if (url === undefined) {
        return yield* new PeerLinkError({
          reason: "pairing_rejected",
          message: "That automatic introduction does not name another machine.",
        });
      }
      if (!(yield* links.enabled)) return { status: "skipped", reason: "disabled" };
      if (!(yield* links.autoLinkEnabled)) return { status: "skipped", reason: "auto_link_off" };
      if (yield* links.autoLinkRemoved(offer.newEnvironmentId)) {
        return { status: "skipped", reason: "removed" };
      }
      // Same rule at receipt as at preflight, so an offer minted before a
      // demotion, or one a non-enforcing peer sent, still redeems nothing.
      const self = yield* deps.environment.getDescriptor;
      if (
        !autoLinkMayReceive(
          self.environmentId,
          yield* links.homeEnvironments,
          offer.viaEnvironmentId,
        )
      ) {
        return { status: "skipped", reason: "auto_link_off" };
      }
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

  return { introduce, retryPending, receive, receivePreflight };
};
