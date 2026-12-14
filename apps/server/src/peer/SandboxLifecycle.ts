import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as ServerConfig from "../config.ts";
import type { SandboxBox } from "./SandboxProvider.ts";

/** Identity is the exact provider/account/box tuple; names never select anything. */
export interface SandboxManagedLink {
  readonly provider: "instabox";
  readonly accountId: string;
  readonly boxId: string;
  readonly environmentId: string;
  readonly targetEnvironmentId?: string;
  /** The adopted link's own `linkedAt`; cleanup removes only this exact link. */
  readonly targetLinkedAt?: string;
  readonly origin: "created" | "attached" | "manual";
  readonly state: "active" | "quarantined" | "forgotten";
  readonly revision: number;
  readonly lastSeenAt?: string;
}

export type ManagedRecord = {
  link: SandboxManagedLink;
  readonly requestId?: string;
  readonly createdAt: string;
  absenceStreak: number;
  pendingForget: boolean;
  /** A forgotten box's link must be removed here; cleared only after it is. */
  linkCleanupPending: boolean;
};

/** The exact link a forgotten box still holds, so cleanup never guesses by name. */
export interface SandboxLinkCleanup {
  readonly accountId: string;
  readonly boxId: string;
  readonly targetEnvironmentId: string;
  /** Recorded at adoption; a link with another `linkedAt` is a replacement. */
  readonly linkedAt: string;
}

export type SandboxLifecycleFailure =
  | "invalid-input"
  | "already-managed"
  | "not-managed"
  | "stale-revision"
  | "jobs-running"
  | "environment-mismatch"
  | "confirmation-failed";

export type LifecycleResult =
  | { readonly ok: true; readonly link: SandboxManagedLink; readonly idempotent: boolean }
  | { readonly ok: false; readonly reason: SandboxLifecycleFailure };

export type RecordProvisionedInput = {
  readonly box: SandboxBox;
  readonly managerEnvironmentId: string;
  readonly requestId: string;
  readonly now: string;
};

export type AdoptInput = {
  readonly box: SandboxBox;
  readonly managerEnvironmentId: string;
  readonly targetEnvironmentId: string;
  /** The exactly matched link's `linkedAt`, from the link this machine just verified. */
  readonly targetLinkedAt?: string;
  readonly now: string;
};

export type ReconcileInput = {
  readonly managerEnvironmentId: string;
  readonly accountId: string;
  readonly boxes: ReadonlyArray<Pick<SandboxBox, "accountId" | "boxId">>;
  readonly now: string;
  readonly activeBoxIds: ReadonlyArray<string>;
};

export type ConfirmForgetInput = {
  readonly accountId: string;
  readonly boxId: string;
  readonly managerEnvironmentId: string;
  readonly expectedRevision?: number | undefined;
  readonly activeBoxIds: ReadonlyArray<string>;
  readonly now: string;
};

const ABSENCE_QUARANTINE_THRESHOLD = 2;
const MAX_PERSISTED_RECORDS = 4096;
const STATE_FILE_NAME = "sandbox-lifecycle.json";

const linkKey = (accountId: string, environmentId: string, boxId: string): string =>
  JSON.stringify([accountId, environmentId, boxId]);

const requestKey = (environmentId: string, accountId: string, requestId: string): string =>
  JSON.stringify([environmentId, accountId, requestId]);

const validIdentity = (value: string): boolean =>
  typeof value === "string" && value.trim() === value && value.length > 0 && value.length <= 256;

const copyRecord = (record: ManagedRecord): ManagedRecord => ({
  link: { ...record.link },
  ...(record.requestId === undefined ? {} : { requestId: record.requestId }),
  createdAt: record.createdAt,
  absenceStreak: record.absenceStreak,
  pendingForget: record.pendingForget,
  linkCleanupPending: record.linkCleanupPending,
});

const exposeLink = (link: SandboxManagedLink): SandboxManagedLink => Object.freeze({ ...link });

const exposeLinks = (links: ReadonlyArray<SandboxManagedLink>): ReadonlyArray<SandboxManagedLink> =>
  Object.freeze(links.map(exposeLink));

const succeed = (link: SandboxManagedLink, idempotent: boolean): LifecycleResult => ({
  ok: true,
  link: exposeLink(link),
  idempotent,
});

const fail = (reason: SandboxLifecycleFailure): LifecycleResult => ({ ok: false, reason });

const bump = (record: ManagedRecord, link: SandboxManagedLink): ManagedRecord => ({
  ...record,
  link: { ...link, revision: record.link.revision + 1 },
});

const PersistedManagedRecord = Schema.Struct({
  provider: Schema.Literal("instabox"),
  accountId: Schema.String,
  boxId: Schema.String,
  environmentId: Schema.String,
  targetEnvironmentId: Schema.optionalKey(Schema.String),
  targetLinkedAt: Schema.optionalKey(Schema.String),
  origin: Schema.Literals(["created", "attached", "manual"]),
  state: Schema.Literals(["active", "quarantined", "forgotten"]),
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  lastSeenAt: Schema.optionalKey(Schema.String),
  requestId: Schema.optionalKey(Schema.String),
  createdAt: Schema.String,
  absenceStreak: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).check(
      Schema.isLessThanOrEqualTo(ABSENCE_QUARANTINE_THRESHOLD),
    ),
  ),
  pendingForget: Schema.Boolean,
  linkCleanupPending: Schema.optionalKey(Schema.Boolean),
});
type PersistedManagedRecord = typeof PersistedManagedRecord.Type;

const PersistedLifecycleState = Schema.Struct({
  version: Schema.Literal(1),
  records: Schema.Array(PersistedManagedRecord),
});
export type PersistedLifecycleState = typeof PersistedLifecycleState.Type;

const decodePersistedLifecycleState = Schema.decodeUnknownEffect(
  Schema.fromJsonString(PersistedLifecycleState),
);
const encodePersistedLifecycleState = Schema.encodeEffect(
  Schema.fromJsonString(PersistedLifecycleState),
);
const samePersistedState = Schema.toEquivalence(PersistedLifecycleState);

// Absence streaks are durable evidence; unchanged reconciliation still writes nothing.
const recordToPersisted = (record: ManagedRecord): PersistedManagedRecord => ({
  provider: record.link.provider,
  accountId: record.link.accountId,
  boxId: record.link.boxId,
  environmentId: record.link.environmentId,
  ...(record.link.targetEnvironmentId === undefined
    ? {}
    : { targetEnvironmentId: record.link.targetEnvironmentId }),
  ...(record.link.targetLinkedAt === undefined
    ? {}
    : { targetLinkedAt: record.link.targetLinkedAt }),
  origin: record.link.origin,
  state: record.link.state,
  revision: record.link.revision,
  ...(record.link.lastSeenAt === undefined ? {} : { lastSeenAt: record.link.lastSeenAt }),
  ...(record.requestId === undefined ? {} : { requestId: record.requestId }),
  createdAt: record.createdAt,
  absenceStreak: record.absenceStreak,
  pendingForget: record.pendingForget,
  linkCleanupPending: record.linkCleanupPending,
});

const recordFromPersisted = (persisted: PersistedManagedRecord): ManagedRecord => ({
  link: {
    provider: persisted.provider,
    accountId: persisted.accountId,
    boxId: persisted.boxId,
    environmentId: persisted.environmentId,
    ...(persisted.targetEnvironmentId === undefined
      ? {}
      : { targetEnvironmentId: persisted.targetEnvironmentId }),
    ...(persisted.targetLinkedAt === undefined ? {} : { targetLinkedAt: persisted.targetLinkedAt }),
    origin: persisted.origin,
    state: persisted.state,
    revision: persisted.revision,
    ...(persisted.lastSeenAt === undefined ? {} : { lastSeenAt: persisted.lastSeenAt }),
  },
  ...(persisted.requestId === undefined ? {} : { requestId: persisted.requestId }),
  createdAt: persisted.createdAt,
  absenceStreak: persisted.absenceStreak ?? 0,
  pendingForget: persisted.pendingForget,
  // A retired record without the link's identity cannot prove the link is its own,
  // so an older build's leftovers stay for the owner's own repair in the map.
  linkCleanupPending: persisted.linkCleanupPending ?? false,
});

/** Pure identity and transition decisions; the service wrapper owns I/O. */
export class SandboxLifecycleStore {
  private readonly records = new Map<string, ManagedRecord>();
  private readonly byRequestId = new Map<string, string>();

  constructor(records: ReadonlyArray<ManagedRecord> = []) {
    for (const record of records) {
      const copy = copyRecord(record);
      const key = linkKey(copy.link.accountId, copy.link.environmentId, copy.link.boxId);
      this.records.set(key, copy);
      if (copy.requestId !== undefined) {
        this.byRequestId.set(
          requestKey(copy.link.environmentId, copy.link.accountId, copy.requestId),
          key,
        );
      }
    }
  }

  clone(): SandboxLifecycleStore {
    return new SandboxLifecycleStore([...this.records.values()]);
  }

  persistedState(): PersistedLifecycleState {
    return {
      version: 1,
      records: [...this.records.values()].map(recordToPersisted),
    };
  }

  /** Every non-forgotten link for the manager, frozen against caller mutation. */
  list(managerEnvironmentId: string): ReadonlyArray<SandboxManagedLink> {
    return exposeLinks(
      [...this.records.values()]
        .filter(
          (record) =>
            record.link.environmentId === managerEnvironmentId && record.link.state !== "forgotten",
        )
        .map((record) => record.link),
    );
  }

  private listForAccount(
    managerEnvironmentId: string,
    accountId: string,
  ): ReadonlyArray<SandboxManagedLink> {
    return exposeLinks(
      [...this.records.values()]
        .filter(
          (record) =>
            record.link.environmentId === managerEnvironmentId &&
            record.link.accountId === accountId &&
            record.link.state !== "forgotten",
        )
        .map((record) => record.link),
    );
  }

  find(input: {
    accountId: string;
    boxId: string;
    environmentId: string;
  }): SandboxManagedLink | null {
    const link = this.records.get(linkKey(input.accountId, input.environmentId, input.boxId))?.link;
    return link === undefined ? null : exposeLink(link);
  }

  // Several managers may share one box; a different box may not reuse its target.
  // A forgotten target stays claimed until its retired link has actually gone.
  private targetClaimed(
    targetEnvironmentId: string,
    box: Pick<SandboxBox, "accountId" | "boxId">,
    exceptKey: string | null,
  ): boolean {
    for (const [key, record] of this.records) {
      if (key === exceptKey) continue;
      if (record.link.state === "forgotten" && !record.linkCleanupPending) continue;
      if (
        record.link.targetEnvironmentId === targetEnvironmentId &&
        (record.link.accountId !== box.accountId || record.link.boxId !== box.boxId)
      ) {
        return true;
      }
    }
    return false;
  }

  /** Record a provider-confirmed creation; a retry never revives its tombstone. */
  recordProvisioned(input: RecordProvisionedInput): LifecycleResult {
    const { box } = input;
    if (
      !validIdentity(box.accountId) ||
      !validIdentity(box.boxId) ||
      !validIdentity(input.managerEnvironmentId) ||
      !validIdentity(input.requestId) ||
      !validIdentity(input.now)
    ) {
      return fail("invalid-input");
    }
    const key = linkKey(box.accountId, input.managerEnvironmentId, box.boxId);
    const priorKey = this.byRequestId.get(
      requestKey(input.managerEnvironmentId, box.accountId, input.requestId),
    );
    if (priorKey !== undefined) {
      const prior = this.records.get(priorKey);
      if (
        prior !== undefined &&
        prior.link.boxId === box.boxId &&
        prior.link.accountId === box.accountId &&
        prior.link.environmentId === input.managerEnvironmentId
      ) {
        if (prior.link.state === "forgotten") return fail("confirmation-failed");
        if (prior.link.state === "quarantined" || prior.pendingForget) {
          const next = bump(prior, { ...prior.link, state: "active", lastSeenAt: input.now });
          this.records.set(priorKey, {
            ...next,
            absenceStreak: 0,
            pendingForget: false,
            linkCleanupPending: false,
          });
          return succeed(next.link, true);
        }
        return succeed(prior.link, true);
      }
      return fail("confirmation-failed");
    }
    const existing = this.records.get(key);
    if (existing !== undefined) {
      return fail(existing.link.state === "forgotten" ? "confirmation-failed" : "already-managed");
    }
    const link: SandboxManagedLink = {
      provider: "instabox",
      accountId: box.accountId,
      boxId: box.boxId,
      environmentId: input.managerEnvironmentId,
      origin: "created",
      state: "active",
      revision: 1,
      lastSeenAt: input.now,
    };
    this.records.set(key, {
      link,
      requestId: input.requestId,
      createdAt: input.now,
      absenceStreak: 0,
      pendingForget: false,
      linkCleanupPending: false,
    });
    this.byRequestId.set(
      requestKey(input.managerEnvironmentId, box.accountId, input.requestId),
      key,
    );
    return succeed(link, false);
  }

  /** Attach exact provider evidence to an exact target; a created origin is kept. */
  adopt(input: AdoptInput): LifecycleResult {
    const { box } = input;
    if (
      !validIdentity(box.accountId) ||
      !validIdentity(box.boxId) ||
      !validIdentity(input.managerEnvironmentId) ||
      !validIdentity(input.targetEnvironmentId) ||
      !validIdentity(input.now) ||
      (input.targetLinkedAt !== undefined && !validIdentity(input.targetLinkedAt)) ||
      input.targetEnvironmentId === input.managerEnvironmentId
    ) {
      return fail(
        input.targetEnvironmentId === input.managerEnvironmentId
          ? "environment-mismatch"
          : "invalid-input",
      );
    }
    const key = linkKey(box.accountId, input.managerEnvironmentId, box.boxId);
    const existing = this.records.get(key);
    const recalled = (link: SandboxManagedLink): SandboxManagedLink => ({
      provider: link.provider,
      accountId: link.accountId,
      boxId: link.boxId,
      environmentId: link.environmentId,
      ...(link.targetEnvironmentId === undefined
        ? {}
        : { targetEnvironmentId: link.targetEnvironmentId }),
      // Ownership is proof of the link this flow made; reuse without it clears stale proof.
      ...(input.targetLinkedAt === undefined ? {} : { targetLinkedAt: input.targetLinkedAt }),
      origin: link.origin,
      state: link.state,
      revision: link.revision,
      ...(link.lastSeenAt === undefined ? {} : { lastSeenAt: link.lastSeenAt }),
    });
    if (existing !== undefined) {
      if (existing.link.state === "forgotten") return fail("confirmation-failed");
      if (existing.link.targetEnvironmentId === input.targetEnvironmentId) {
        const nextLink = recalled(existing.link);
        if (existing.link.state === "quarantined" || existing.pendingForget) {
          const next = bump(existing, {
            ...nextLink,
            state: "active",
            lastSeenAt: input.now,
          });
          this.records.set(key, {
            ...next,
            absenceStreak: 0,
            pendingForget: false,
            linkCleanupPending: false,
          });
          return succeed(next.link, true);
        }
        // A reconnect may renew the link, which changes its identity.
        if (nextLink.targetLinkedAt === existing.link.targetLinkedAt)
          return succeed(existing.link, true);
        const next = bump(existing, nextLink);
        this.records.set(key, next);
        return succeed(next.link, false);
      }
      if (existing.link.targetEnvironmentId !== undefined) return fail("already-managed");
      if (this.targetClaimed(input.targetEnvironmentId, box, key)) {
        return fail("already-managed");
      }
      const next = bump(existing, {
        ...recalled(existing.link),
        targetEnvironmentId: input.targetEnvironmentId,
        state: "active",
        lastSeenAt: input.now,
      });
      this.records.set(key, {
        ...next,
        absenceStreak: 0,
        pendingForget: false,
        linkCleanupPending: false,
      });
      return succeed(next.link, false);
    }
    if (this.targetClaimed(input.targetEnvironmentId, box, null)) {
      return fail("already-managed");
    }
    const link: SandboxManagedLink = {
      provider: "instabox",
      accountId: box.accountId,
      boxId: box.boxId,
      environmentId: input.managerEnvironmentId,
      targetEnvironmentId: input.targetEnvironmentId,
      ...(input.targetLinkedAt === undefined ? {} : { targetLinkedAt: input.targetLinkedAt }),
      origin: "attached",
      state: "active",
      revision: 1,
      lastSeenAt: input.now,
    };
    this.records.set(key, {
      link,
      createdAt: input.now,
      absenceStreak: 0,
      pendingForget: false,
      linkCleanupPending: false,
    });
    return succeed(link, false);
  }

  /** Reconcile one complete list for exactly one account; other accounts are untouched. */
  reconcile(input: ReconcileInput): ReadonlyArray<SandboxManagedLink> {
    const present = new Set(
      input.boxes.filter((box) => box.accountId === input.accountId).map((box) => box.boxId),
    );
    const active = new Set(input.activeBoxIds);
    for (const [key, record] of this.records) {
      if (
        record.link.environmentId !== input.managerEnvironmentId ||
        record.link.accountId !== input.accountId ||
        record.link.state === "forgotten"
      ) {
        continue;
      }
      if (present.has(record.link.boxId)) {
        if (record.link.state === "quarantined" || record.pendingForget) {
          this.records.set(key, {
            ...bump(record, { ...record.link, state: "active", lastSeenAt: input.now }),
            absenceStreak: 0,
            pendingForget: false,
            linkCleanupPending: false,
          });
        } else if (record.absenceStreak !== 0) {
          this.records.set(key, { ...record, absenceStreak: 0 });
        }
        continue;
      }
      if (record.pendingForget) {
        if (!active.has(record.link.boxId)) {
          this.records.set(key, {
            ...bump(record, { ...record.link, state: "forgotten" }),
            absenceStreak: 0,
            pendingForget: false,
            linkCleanupPending:
              record.link.targetEnvironmentId !== undefined &&
              record.link.targetLinkedAt !== undefined,
          });
        }
        continue;
      }
      if (record.link.origin === "manual" || record.link.state === "quarantined") continue;
      const streak = Math.min(record.absenceStreak + 1, ABSENCE_QUARANTINE_THRESHOLD);
      if (streak >= ABSENCE_QUARANTINE_THRESHOLD) {
        this.records.set(key, {
          ...bump(record, { ...record.link, state: "quarantined" }),
          absenceStreak: streak,
        });
      } else {
        this.records.set(key, { ...record, absenceStreak: streak });
      }
    }
    return this.listForAccount(input.managerEnvironmentId, input.accountId);
  }

  /** Manual records ignore provider absence; only explicit confirmation retires them. */
  registerManual(input: {
    box: SandboxBox;
    managerEnvironmentId: string;
    targetEnvironmentId?: string;
    now: string;
  }): LifecycleResult {
    const { box } = input;
    if (
      !validIdentity(box.accountId) ||
      !validIdentity(box.boxId) ||
      !validIdentity(input.managerEnvironmentId) ||
      !validIdentity(input.now) ||
      (input.targetEnvironmentId !== undefined && !validIdentity(input.targetEnvironmentId)) ||
      input.targetEnvironmentId === input.managerEnvironmentId
    ) {
      return fail(
        input.targetEnvironmentId === input.managerEnvironmentId
          ? "environment-mismatch"
          : "invalid-input",
      );
    }
    const key = linkKey(box.accountId, input.managerEnvironmentId, box.boxId);
    const existing = this.records.get(key);
    if (existing !== undefined) {
      return fail(existing.link.state === "forgotten" ? "confirmation-failed" : "already-managed");
    }
    if (
      input.targetEnvironmentId !== undefined &&
      this.targetClaimed(input.targetEnvironmentId, box, null)
    ) {
      return fail("already-managed");
    }
    const link: SandboxManagedLink = {
      provider: "instabox",
      accountId: box.accountId,
      boxId: box.boxId,
      environmentId: input.managerEnvironmentId,
      ...(input.targetEnvironmentId === undefined
        ? {}
        : { targetEnvironmentId: input.targetEnvironmentId }),
      origin: "manual",
      state: "active",
      revision: 1,
      lastSeenAt: input.now,
    };
    this.records.set(key, {
      link,
      createdAt: input.now,
      absenceStreak: 0,
      pendingForget: false,
      linkCleanupPending: false,
    });
    return succeed(link, false);
  }

  /** Tombstone exactly one record; running work first leaves a pending forget. */
  confirmForget(input: ConfirmForgetInput): LifecycleResult {
    if (
      !validIdentity(input.accountId) ||
      !validIdentity(input.boxId) ||
      !validIdentity(input.managerEnvironmentId)
    ) {
      return fail("invalid-input");
    }
    const key = linkKey(input.accountId, input.managerEnvironmentId, input.boxId);
    const record = this.records.get(key);
    if (record === undefined) return fail("not-managed");
    if (record.link.state === "forgotten") return succeed(record.link, true);
    if (input.expectedRevision !== undefined && input.expectedRevision !== record.link.revision) {
      return fail("stale-revision");
    }
    if (new Set(input.activeBoxIds).has(input.boxId)) {
      if (!record.pendingForget) {
        this.records.set(key, {
          ...bump(record, { ...record.link, state: "quarantined" }),
          pendingForget: true,
        });
      }
      return fail("jobs-running");
    }
    const next = bump(record, { ...record.link, state: "forgotten" });
    this.records.set(key, {
      ...next,
      absenceStreak: 0,
      pendingForget: false,
      linkCleanupPending:
        record.link.targetEnvironmentId !== undefined && record.link.targetLinkedAt !== undefined,
    });
    return succeed(next.link, false);
  }

  /** Forgotten boxes whose link is still here, exactly by the identity each was adopted with. */
  pendingLinkCleanups(managerEnvironmentId: string): ReadonlyArray<SandboxLinkCleanup> {
    const pending: Array<SandboxLinkCleanup> = [];
    for (const record of this.records.values()) {
      const target = record.link.targetEnvironmentId;
      const linkedAt = record.link.targetLinkedAt;
      if (
        record.link.environmentId === managerEnvironmentId &&
        record.link.state === "forgotten" &&
        record.linkCleanupPending &&
        target !== undefined &&
        // Without the link's remembered identity, only the owner can prove the link is ours.
        linkedAt !== undefined &&
        // A newer live record on the same target owns the link now.
        !this.targetIsLive(target, record)
      ) {
        pending.push(
          Object.freeze({
            accountId: record.link.accountId,
            boxId: record.link.boxId,
            targetEnvironmentId: target,
            linkedAt,
          }),
        );
      }
    }
    return Object.freeze(pending);
  }

  private targetIsLive(targetEnvironmentId: string, except: ManagedRecord): boolean {
    for (const record of this.records.values()) {
      if (record === except) continue;
      if (
        record.link.targetEnvironmentId === targetEnvironmentId &&
        record.link.state !== "forgotten"
      ) {
        return true;
      }
    }
    return false;
  }

  /** The link is gone: stop retrying its removal. Only this exact record clears. */
  confirmLinkCleanup(input: {
    accountId: string;
    boxId: string;
    managerEnvironmentId: string;
  }): void {
    const key = linkKey(input.accountId, input.managerEnvironmentId, input.boxId);
    const record = this.records.get(key);
    if (record === undefined || !record.linkCleanupPending) return;
    this.records.set(key, { ...record, linkCleanupPending: false });
  }
}

/** Bounded failures; messages carry no provider output or file contents. */
export class SandboxLifecycleError extends Schema.TaggedError<SandboxLifecycleError>()(
  "SandboxLifecycleError",
  {
    stage: Schema.Literals([
      "invalid-input",
      "already-managed",
      "not-managed",
      "stale-revision",
      "jobs-running",
      "environment-mismatch",
      "confirmation-failed",
      "state-corrupt",
      "state-unavailable",
    ]),
    boxId: Schema.optionalKey(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    const box = this.boxId === undefined ? "" : ` (${this.boxId})`;
    switch (this.stage) {
      case "invalid-input":
        return `Managing a sandbox was refused: the input is outside the accepted bounds${box}.`;
      case "already-managed":
        return `This sandbox or its target environment already has a managed connection${box}.`;
      case "not-managed":
        return `This sandbox has no managed connection here${box}.`;
      case "stale-revision":
        return `The connection changed since it was shown${box}. Refresh and try again.`;
      case "jobs-running":
        return `Work is still running on this sandbox${box}; its connection will retire once that drains.`;
      case "environment-mismatch":
        return `That environment is not a verified linked environment here${box}.`;
      case "confirmation-failed":
        return `The sandbox connection could not be confirmed${box}; nothing further was done.`;
      case "state-corrupt":
        return "The saved sandbox connection state is damaged; it was left untouched.";
      case "state-unavailable":
        return `The sandbox connection state could not be read or saved${box}; nothing further was done.`;
    }
  }
}

const boundedBoxField = (boxId: string | undefined): { readonly boxId?: string } =>
  boxId !== undefined && validIdentity(boxId) ? { boxId } : {};

const storageError = (
  stage: "state-corrupt" | "state-unavailable",
  boxId?: string,
  cause?: unknown,
): SandboxLifecycleError =>
  new SandboxLifecycleError({
    stage,
    ...boundedBoxField(boxId),
    ...(cause === undefined ? {} : { cause }),
  });

const resultEffect = (
  result: LifecycleResult,
  boxId: string,
): Effect.Effect<SandboxManagedLink, SandboxLifecycleError> =>
  result.ok
    ? Effect.succeed(result.link)
    : Effect.fail(
        new SandboxLifecycleError({
          stage: result.reason,
          ...boundedBoxField(boxId),
        }),
      );

const validPersistedRecord = (record: PersistedManagedRecord): boolean =>
  validIdentity(record.accountId) &&
  validIdentity(record.boxId) &&
  validIdentity(record.environmentId) &&
  validIdentity(record.createdAt) &&
  (record.targetEnvironmentId === undefined ||
    (validIdentity(record.targetEnvironmentId) &&
      record.targetEnvironmentId !== record.environmentId)) &&
  (record.targetLinkedAt === undefined ||
    (record.targetEnvironmentId !== undefined && validIdentity(record.targetLinkedAt))) &&
  (record.lastSeenAt === undefined || validIdentity(record.lastSeenAt)) &&
  (record.requestId === undefined || validIdentity(record.requestId)) &&
  (!record.pendingForget || record.state === "quarantined") &&
  (!record.linkCleanupPending || record.state === "forgotten");

const hydratePersistedStore = (state: PersistedLifecycleState): SandboxLifecycleStore | null => {
  if (state.records.length > MAX_PERSISTED_RECORDS) return null;
  const keys = new Set<string>();
  const requestKeys = new Set<string>();
  const targetClaims = new Map<string, { readonly accountId: string; readonly boxId: string }>();
  const records: Array<ManagedRecord> = [];
  for (const persisted of state.records) {
    if (!validPersistedRecord(persisted)) return null;
    const key = linkKey(persisted.accountId, persisted.environmentId, persisted.boxId);
    if (keys.has(key)) return null;
    keys.add(key);
    if (persisted.requestId !== undefined) {
      const scopedRequestKey = requestKey(
        persisted.environmentId,
        persisted.accountId,
        persisted.requestId,
      );
      if (requestKeys.has(scopedRequestKey)) return null;
      requestKeys.add(scopedRequestKey);
    }
    if (
      persisted.targetEnvironmentId !== undefined &&
      (persisted.state !== "forgotten" || persisted.linkCleanupPending === true)
    ) {
      const targetOwner = targetClaims.get(persisted.targetEnvironmentId);
      if (
        targetOwner !== undefined &&
        (targetOwner.accountId !== persisted.accountId || targetOwner.boxId !== persisted.boxId)
      ) {
        return null;
      }
      targetClaims.set(persisted.targetEnvironmentId, {
        accountId: persisted.accountId,
        boxId: persisted.boxId,
      });
    }
    records.push(recordFromPersisted(persisted));
  }
  return new SandboxLifecycleStore(records);
};

export class SandboxLifecycle extends Context.Service<
  SandboxLifecycle,
  {
    readonly recordProvisioned: (
      input: RecordProvisionedInput,
    ) => Effect.Effect<SandboxManagedLink, SandboxLifecycleError>;
    readonly adopt: (input: AdoptInput) => Effect.Effect<SandboxManagedLink, SandboxLifecycleError>;
    readonly reconcile: (
      input: ReconcileInput,
    ) => Effect.Effect<ReadonlyArray<SandboxManagedLink>, SandboxLifecycleError>;
    readonly confirmForget: (
      input: ConfirmForgetInput,
    ) => Effect.Effect<SandboxManagedLink, SandboxLifecycleError>;
    readonly list: (
      managerEnvironmentId: string,
    ) => Effect.Effect<ReadonlyArray<SandboxManagedLink>, SandboxLifecycleError>;
    readonly pendingLinkCleanups: (
      managerEnvironmentId: string,
    ) => Effect.Effect<ReadonlyArray<SandboxLinkCleanup>, SandboxLifecycleError>;
    readonly confirmLinkCleanup: (input: {
      accountId: string;
      boxId: string;
      managerEnvironmentId: string;
    }) => Effect.Effect<void, SandboxLifecycleError>;
  }
>()("t3/peer/SandboxLifecycle") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const writeLock = yield* Semaphore.make(1);
  const statePath = path.join(config.stateDir, STATE_FILE_NAME);

  const readInitialStore: Effect.Effect<SandboxLifecycleStore, SandboxLifecycleError> = Effect.gen(
    function* () {
      const contents: string | null = yield* fs.readFileString(statePath).pipe(
        Effect.matchEffect({
          onFailure: (cause) =>
            cause.reason._tag === "NotFound"
              ? Effect.succeed(null)
              : Effect.fail(storageError("state-unavailable", undefined, cause)),
          onSuccess: (text) => Effect.succeed(text),
        }),
      );
      if (contents === null) return new SandboxLifecycleStore();
      const decoded = yield* decodePersistedLifecycleState(contents).pipe(
        Effect.mapError((cause) => storageError("state-corrupt", undefined, cause)),
      );
      const store = hydratePersistedStore(decoded);
      if (store === null) return yield* storageError("state-corrupt");
      return store;
    },
  );

  const initial: {
    readonly store: SandboxLifecycleStore;
    readonly error: SandboxLifecycleError | null;
  } = yield* readInitialStore.pipe(
    Effect.match({
      onFailure: (error) => ({ store: new SandboxLifecycleStore(), error }),
      onSuccess: (store) => ({ store, error: null }),
    }),
  );
  let current = initial.store;
  const initialError = initial.error;

  const persistState = (
    state: PersistedLifecycleState,
    boxId?: string,
  ): Effect.Effect<void, SandboxLifecycleError> => {
    if (state.records.length > MAX_PERSISTED_RECORDS) {
      return Effect.fail(storageError("state-unavailable", boxId));
    }
    return encodePersistedLifecycleState(state).pipe(
      Effect.flatMap((contents) =>
        writeFileStringAtomically({
          filePath: statePath,
          contents: `${contents}\n`,
        }),
      ),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.mapError((cause) => storageError("state-unavailable", boxId, cause)),
    );
  };

  const transact = <A>(
    boxId: string | undefined,
    decide: (store: SandboxLifecycleStore) => A,
  ): Effect.Effect<A, SandboxLifecycleError> =>
    writeLock.withPermits(1)(
      Effect.uninterruptible(
        Effect.gen(function* () {
          if (initialError !== null) return yield* initialError;
          const before = current;
          const next = before.clone();
          const outcome = decide(next);
          const nextState = next.persistedState();
          if (!samePersistedState(before.persistedState(), nextState)) {
            yield* persistState(nextState, boxId);
          }
          current = next;
          return outcome;
        }),
      ),
    );

  const recordProvisioned = Effect.fn("SandboxLifecycle.recordProvisioned")(function* (
    input: RecordProvisionedInput,
  ) {
    const result = yield* transact(input.box.boxId, (store) => store.recordProvisioned(input));
    return yield* resultEffect(result, input.box.boxId);
  });

  const adopt = Effect.fn("SandboxLifecycle.adopt")(function* (input: AdoptInput) {
    const result = yield* transact(input.box.boxId, (store) => store.adopt(input));
    return yield* resultEffect(result, input.box.boxId);
  });

  const reconcile = Effect.fn("SandboxLifecycle.reconcile")(function* (input: ReconcileInput) {
    return yield* transact(undefined, (store) => store.reconcile(input));
  });

  const confirmForget = Effect.fn("SandboxLifecycle.confirmForget")(function* (
    input: ConfirmForgetInput,
  ) {
    const result = yield* transact(input.boxId, (store) => store.confirmForget(input));
    return yield* resultEffect(result, input.boxId);
  });

  const list = Effect.fn("SandboxLifecycle.list")(function* (managerEnvironmentId: string) {
    return yield* writeLock.withPermits(1)(
      Effect.gen(function* () {
        if (initialError !== null) return yield* initialError;
        return current.list(managerEnvironmentId);
      }),
    );
  });

  const pendingLinkCleanups = Effect.fn("SandboxLifecycle.pendingLinkCleanups")(function* (
    managerEnvironmentId: string,
  ) {
    return yield* writeLock.withPermits(1)(
      Effect.gen(function* () {
        if (initialError !== null) return yield* initialError;
        return current.pendingLinkCleanups(managerEnvironmentId);
      }),
    );
  });

  const confirmLinkCleanup = Effect.fn("SandboxLifecycle.confirmLinkCleanup")(function* (input: {
    accountId: string;
    boxId: string;
    managerEnvironmentId: string;
  }) {
    return yield* transact(input.boxId, (store) => store.confirmLinkCleanup(input));
  });

  return SandboxLifecycle.of({
    recordProvisioned,
    adopt,
    reconcile,
    confirmForget,
    list,
    pendingLinkCleanups,
    confirmLinkCleanup,
  });
});

export const layer = Layer.effect(SandboxLifecycle, make);
