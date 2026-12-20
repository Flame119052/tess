import {
  type AuthMcpClientAccess,
  EnvironmentId,
  type PeerLink,
  SandboxOperationError,
  type SandboxBox,
  type SandboxManagedLink,
  type SandboxesAdoptInput,
  type SandboxesAdoptResult,
  type SandboxesForgetInput,
  type SandboxesForgetResult,
  type SandboxesListResult,
  type SandboxesProvisionInput,
  type SandboxesProvisionResult,
  type SandboxesRemoveInput,
  type SandboxesRemoveResult,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import type * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as SandboxConnection from "./SandboxConnection.ts";
import * as SandboxLifecycle from "./SandboxLifecycle.ts";
import * as SandboxProvider from "./SandboxProvider.ts";

type Operation = SandboxOperationError["operation"];
type Result<T> = Effect.Effect<T, SandboxOperationError>;

export class SandboxManagement extends Context.Service<
  SandboxManagement,
  {
    readonly list: Result<SandboxesListResult>;
    readonly provision: (input: SandboxesProvisionInput) => Result<SandboxesProvisionResult>;
    readonly connect: (input: SandboxesAdoptInput) => Result<SandboxesAdoptResult>;
    readonly remove: (input: SandboxesRemoveInput) => Result<SandboxesRemoveResult>;
    readonly forget: (input: SandboxesForgetInput) => Result<SandboxesForgetResult>;
    /** Retries links whose box was confirmed gone; a read-only list never does this. */
    readonly retryLinkCleanup: Effect.Effect<void>;
    readonly pollManagedLinks: Effect.Effect<void>;
    readonly linkRevisions: Stream.Stream<number>;
  }
>()("t3/peer/SandboxManagement") {}

const failed = (operation: Operation, stage: SandboxOperationError["stage"]) =>
  new SandboxOperationError({ operation, stage });

const sanitized =
  (operation: Operation) =>
  (error: SandboxProvider.SandboxProviderError | SandboxLifecycle.SandboxLifecycleError) =>
    failed(operation, error.stage);

const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));

/** The exact link the sandbox path makes: this box's own address, no introducer. */
const managedAutoLink = (boxId: string, link: PeerLink): boolean =>
  link.autoLinkedViaEnvironmentId === undefined &&
  link.urls.some((url) => SandboxConnection.isSandboxOrigin(boxId, url));

type OpenTasks = ProjectionStore.ProjectionStoreV2Shape["getOpenRemoteDelegatedTasks"];

export const make = Effect.fn("SandboxManagement.make")(function* (openTasks: OpenTasks) {
  const provider = yield* SandboxProvider.SandboxProvider;
  const connection = yield* SandboxConnection.SandboxConnection;
  const lifecycle = yield* SandboxLifecycle.SandboxLifecycle;
  const peers = yield* PeerLinks.PeerLinks;
  const managerEnvironmentId = yield* (yield* ServerEnvironment.ServerEnvironment).getEnvironmentId;
  const exclusive = (yield* Semaphore.make(1)).withPermits(1);
  const linkRevision = yield* SubscriptionRef.make(0);

  const managed = Effect.fn("SandboxManagement.managed")(function* (
    operation: Operation,
    accountId: string,
  ) {
    const records = yield* lifecycle
      .list(managerEnvironmentId)
      .pipe(Effect.mapError(sanitized(operation)));
    return records.filter((record) => record.accountId === accountId);
  });

  const active = Effect.fn("SandboxManagement.active")(function* (
    operation: Operation,
    records: ReadonlyArray<SandboxManagedLink>,
  ) {
    if (!records.some((r) => r.targetEnvironmentId !== undefined)) return [];
    const tasks = yield* openTasks.pipe(
      Effect.tapError((error) => Effect.logDebug("Sandbox task check failed", { tag: error._tag })),
      Effect.mapError(() => failed(operation, "process-failed")),
    );
    const busy = new Set<string>(tasks.map((task) => task.remoteEnvironmentId));
    return records
      .filter((r) => r.targetEnvironmentId !== undefined && busy.has(r.targetEnvironmentId))
      .map((r) => r.boxId);
  });

  const inventory = Effect.fn("SandboxManagement.inventory")(function* (
    operation: Operation,
    expectedAccount?: string,
  ) {
    const result = yield* provider.inventory.pipe(Effect.mapError(sanitized(operation)));
    if (expectedAccount !== undefined && result.accountId !== expectedAccount) {
      return yield* failed(operation, "account-mismatch");
    }
    return result;
  });

  /**
   * Removes the link a confirmed-gone box was adopted with, and only that link: same
   * `linkedAt`, this box's address, no introducer. A hand-paired or replaced link belongs
   * to its owner, and a record with no remembered identity waits for its owner's repair.
   * Never called by the read-only list.
   */
  const cleanupRetiredLinks = Effect.fn("SandboxManagement.cleanupRetiredLinks")(function* () {
    const pending = yield* lifecycle
      .pendingLinkCleanups(managerEnvironmentId)
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("Sandbox link cleanup could not be read", { stage: error.stage }).pipe(
            Effect.as([] as ReadonlyArray<SandboxLifecycle.SandboxLinkCleanup>),
          ),
        ),
      );
    const confirm = (item: SandboxLifecycle.SandboxLinkCleanup) =>
      lifecycle.confirmLinkCleanup({
        accountId: item.accountId,
        boxId: item.boxId,
        managerEnvironmentId,
      });
    yield* Effect.forEach(
      pending,
      (item) => {
        const target = EnvironmentId.make(item.targetEnvironmentId);
        const expected = DateTime.make(item.linkedAt);
        const keep = (message: string) =>
          Effect.logInfo(message, { boxId: item.boxId }).pipe(Effect.andThen(confirm(item)));
        return Effect.gen(function* () {
          const read = yield* peers.get(target).pipe(Effect.option);
          // A failed read proves nothing, so the record keeps asking.
          if (Option.isNone(read))
            return yield* Effect.logWarning("A retired sandbox's link could not be read", {
              boxId: item.boxId,
            });
          // Unlink can commit the row deletion but fail to remove its secret. A later
          // retry must notify open maps even when the row has already disappeared.
          const removedLink = SubscriptionRef.update(linkRevision, (revision) => revision + 1).pipe(
            Effect.andThen(confirm(item)),
          );
          const held = read.value;
          if (Option.isNone(held)) return yield* removedLink;
          if (Option.isNone(expected))
            return yield* keep("A retired sandbox's link has no provable identity; keeping it");
          const link = held.value;
          if (DateTime.formatIso(link.linkedAt) !== item.linkedAt)
            return yield* keep("A retired sandbox's link was replaced; keeping it");
          if (!managedAutoLink(item.boxId, link))
            return yield* keep("A retired sandbox's link was not the managed one; keeping it");
          // The delete re-checks the link's identity, so a replacement that lands between
          // the read and the delete is left for its owner too.
          const { removed } = yield* peers.unlink(target, {
            expectedLinkedAt: expected.value,
            recordRemoval: false,
          });
          if (!removed)
            return yield* keep("A retired sandbox's link changed before removal; keeping it");
          yield* removedLink;
        }).pipe(
          Effect.catch((error) =>
            Effect.logWarning("A retired sandbox's link is still here", {
              boxId: item.boxId,
              tag: error._tag === "SandboxLifecycleError" ? error.stage : error.reason,
            }),
          ),
        );
      },
      { discard: true, concurrency: "unbounded" },
    );
  });

  /**
   * Retires only this manager's quarantined records whose box disappeared from repeated
   * complete inventories, whose recorded link identity still matches the live managed link
   * when present, and whose immutable id a fresh provider check confirms missing on the same
   * account.
   */
  const retireAbsentLinks = Effect.fn("SandboxManagement.retireAbsentLinks")(function* () {
    const records = yield* lifecycle.list(managerEnvironmentId).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Sandbox links could not be read for cleanup", {
          stage: error.stage,
        }).pipe(Effect.as([] as ReadonlyArray<SandboxLifecycle.SandboxManagedLink>)),
      ),
    );
    const candidates = records.flatMap((record) =>
      record.state === "quarantined" &&
      record.origin !== "manual" &&
      record.targetEnvironmentId !== undefined &&
      record.targetLinkedAt !== undefined
        ? [
            {
              record,
              target: EnvironmentId.make(record.targetEnvironmentId),
              expectedLinkedAt: record.targetLinkedAt,
            },
          ]
        : [],
    );
    if (candidates.length === 0) return;
    const busy = yield* active("forget", records).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Sandbox task check failed; keeping quarantined links", {
          stage: error.stage,
        }).pipe(Effect.as(null)),
      ),
    );
    if (busy === null) return;
    yield* Effect.forEach(
      candidates,
      ({ record, target, expectedLinkedAt }) =>
        Effect.gen(function* () {
          if (busy.includes(record.boxId)) {
            yield* Effect.logInfo("A quarantined sandbox still has work; keeping its link", {
              boxId: record.boxId,
            });
            return;
          }
          const read = yield* peers.get(target).pipe(Effect.option);
          if (Option.isNone(read)) {
            yield* Effect.logWarning("A quarantined sandbox's link could not be read", {
              boxId: record.boxId,
            });
            return;
          }
          const held = read.value;
          if (Option.isSome(held)) {
            const link = held.value;
            if (DateTime.formatIso(link.linkedAt) !== expectedLinkedAt) {
              yield* Effect.logInfo("A quarantined sandbox's link was replaced; keeping it", {
                boxId: record.boxId,
              });
              return;
            }
            if (!managedAutoLink(record.boxId, link)) {
              yield* Effect.logInfo(
                "A quarantined sandbox's link was not the managed one; keeping it",
                { boxId: record.boxId },
              );
              return;
            }
          }
          const missing = yield* provider
            .confirmMissingBox({ accountId: record.accountId, boxId: record.boxId })
            .pipe(
              Effect.catch((error) =>
                Effect.logWarning("A quarantined sandbox could not be confirmed missing", {
                  boxId: record.boxId,
                  stage: error.stage,
                }).pipe(Effect.as(false)),
              ),
            );
          if (!missing) return;
          // A worker can start while the CLI checks the sandbox and its owner.
          const currentTasks = yield* active("forget", [record]).pipe(Effect.option);
          if (Option.isNone(currentTasks) || currentTasks.value.includes(record.boxId)) return;
          yield* lifecycle
            .confirmForget({
              accountId: record.accountId,
              boxId: record.boxId,
              managerEnvironmentId,
              expectedRevision: record.revision,
              activeBoxIds: currentTasks.value,
              now: yield* now,
            })
            .pipe(
              Effect.tap(() =>
                Effect.logInfo("A deleted sandbox's link is ready to retire", {
                  boxId: record.boxId,
                }),
              ),
              Effect.catch((error) =>
                Effect.logWarning("A deleted sandbox's link could not be retired", {
                  boxId: record.boxId,
                  stage: error.stage,
                }),
              ),
            );
        }),
      { discard: true },
    );
  });

  const retryCleanup = Effect.fn("SandboxManagement.retryCleanup")(function* () {
    yield* cleanupRetiredLinks();
    yield* retireAbsentLinks();
    yield* cleanupRetiredLinks();
  });

  const refreshInventory = Effect.fn("SandboxManagement.refreshInventory")(function* () {
    const { boxes, accountId } = yield* inventory("list");
    const records = yield* managed("list", accountId);
    const changes = yield* lifecycle
      .reconcile({
        managerEnvironmentId,
        accountId,
        boxes,
        now: yield* now,
        activeBoxIds: yield* active("list", records),
      })
      .pipe(Effect.mapError(sanitized("list")));
    const visible = changes.filter(
      (record) => record.accountId === accountId && record.state !== "forgotten",
    );
    return { boxes, visible };
  });

  const pollManagedLinks = Effect.fn("SandboxManagement.pollManagedLinks")(function* () {
    const records = yield* lifecycle.list(managerEnvironmentId).pipe(Effect.option);
    if (
      Option.isSome(records) &&
      records.value.some(
        (r) =>
          r.state === "active" &&
          r.origin !== "manual" &&
          r.targetEnvironmentId !== undefined &&
          r.targetLinkedAt !== undefined,
      )
    ) {
      yield* refreshInventory().pipe(
        Effect.catch((error) =>
          Effect.logDebug("Sandbox inventory check deferred", { stage: error.stage }),
        ),
      );
    }
    yield* retryCleanup();
  });

  const list = Effect.fn("SandboxManagement.list")(function* () {
    const { boxes, visible } = yield* refreshInventory();
    if (!visible.some((record) => record.targetEnvironmentId !== undefined))
      return { boxes, links: visible };
    const names = yield* peers.names.pipe(
      Effect.tapError((error) =>
        Effect.logDebug("Sandbox link lookup failed", { tag: error._tag }),
      ),
      Effect.mapError(() => failed("list", "process-failed")),
    );
    const linked = new Set<string>(names.map((item) => item.environmentId));
    const links = yield* Effect.forEach(visible, (record) => {
      if (record.targetEnvironmentId === undefined) return Effect.succeed(record);
      if (!linked.has(record.targetEnvironmentId)) {
        const { targetEnvironmentId: _unlinked, ...unconnected } = record;
        return Effect.succeed(unconnected);
      }
      return peers.get(EnvironmentId.make(record.targetEnvironmentId)).pipe(
        Effect.map((held) =>
          Option.isSome(held)
            ? {
                ...record,
                access: held.value.access,
                providerLoginSync: held.value.providerLoginSync === true,
              }
            : record,
        ),
        Effect.mapError(() => failed("list", "process-failed")),
      );
    });
    return { boxes, links };
  });

  const associate = Effect.fn("SandboxManagement.associate")(function* (
    box: SandboxBox,
    operation: "adopt" | "provision",
    access: AuthMcpClientAccess,
    shareProviderLogins: boolean,
  ) {
    const records = yield* managed("adopt", box.accountId);
    const previous = records.find((item) => item.boxId === box.boxId);
    const adopted = yield* connection.connect(box, operation, {
      ...(previous?.targetEnvironmentId === undefined
        ? {}
        : { expectedEnvironmentId: previous.targetEnvironmentId }),
      ...(previous?.targetLinkedAt === undefined
        ? {}
        : { previousLinkedAt: previous.targetLinkedAt }),
      access,
      shareProviderLogins,
    });
    const targetEnvironmentId = adopted.environmentId;
    if (
      records.some(
        (item) => item.boxId !== box.boxId && item.targetEnvironmentId === targetEnvironmentId,
      )
    ) {
      return yield* failed("adopt", "already-managed");
    }
    const link = yield* lifecycle
      .adopt({
        box,
        managerEnvironmentId,
        targetEnvironmentId,
        ...(adopted.linkedAt === undefined
          ? {}
          : { targetLinkedAt: DateTime.formatIso(adopted.linkedAt) }),
        now: yield* now,
      })
      .pipe(Effect.mapError(sanitized("adopt")));
    return {
      link: { ...link, access: adopted.access, providerLoginSync: adopted.providerLoginSync },
    };
  });

  const connect = Effect.fn("SandboxManagement.connect")(function* (input: SandboxesAdoptInput) {
    const access = input.access ?? "auto";
    const shareProviderLogins = input.shareProviderLogins === true;
    if (shareProviderLogins && access !== "full-access") {
      return yield* failed("adopt", "invalid-input");
    }
    const { boxes } = yield* inventory("adopt", input.accountId);
    const box = boxes.find((candidate) => candidate.boxId === input.boxId);
    if (!box) return yield* failed("adopt", "not-found");
    return yield* associate(box, "adopt", access, shareProviderLogins);
  }, exclusive);

  const provision = Effect.fn("SandboxManagement.provision")(function* (
    input: SandboxesProvisionInput,
  ) {
    const access = input.access ?? "auto";
    const shareProviderLogins = input.shareProviderLogins === true;
    if (shareProviderLogins && access !== "full-access") {
      return yield* failed("provision", "invalid-input");
    }
    const box = yield* provider
      .provisionBox({ name: input.name, requestId: input.requestId })
      .pipe(Effect.mapError(sanitized("provision")));
    // Creation is already confirmed. A connection failure must never encourage a second purchase.
    const setup = Effect.gen(function* () {
      yield* lifecycle.recordProvisioned({
        box,
        managerEnvironmentId,
        requestId: input.requestId,
        now: yield* now,
      });
      if (input.connect !== true) return { box };
      yield* associate(box, "provision", access, shareProviderLogins);
      return { box, connection: "linked" as const };
    });
    return yield* setup.pipe(
      exclusive,
      Effect.catch((error) =>
        Effect.succeed({ box, connection: "setup-needed" as const, setupStage: error.stage }),
      ),
    );
  });

  const remove = Effect.fn("SandboxManagement.remove")(function* (input: SandboxesRemoveInput) {
    const records = yield* managed("remove", input.accountId);
    const record = records.find((item) => item.boxId === input.boxId);
    if (record && (yield* active("remove", records)).includes(input.boxId))
      return yield* failed("remove", "jobs-running");
    const box = yield* provider.removeBox(input).pipe(Effect.mapError(sanitized("remove")));
    if (record) {
      // A provider-confirmed removal can be reconciled later even if saving the local tombstone fails.
      yield* Effect.gen(function* () {
        yield* lifecycle.confirmForget({
          accountId: box.accountId,
          boxId: box.boxId,
          managerEnvironmentId,
          expectedRevision: record.revision,
          activeBoxIds: yield* active("remove", records),
          now: yield* now,
        });
        yield* cleanupRetiredLinks();
      }).pipe(
        Effect.catch(() => Effect.logWarning("Sandbox removal confirmed, local cleanup pending")),
      );
    }
    return { box };
  }, exclusive);

  const forget = Effect.fn("SandboxManagement.forget")(function* (input: SandboxesForgetInput) {
    if (input.environmentId !== managerEnvironmentId)
      return yield* failed("forget", "environment-mismatch");
    const { boxes } = yield* inventory("forget", input.accountId);
    if (boxes.some((box) => box.boxId === input.boxId))
      return yield* failed("forget", "confirmation-failed");
    const records = yield* managed("forget", input.accountId);
    const known = records.find((record) => record.boxId === input.boxId);
    if (!known || known.state !== "quarantined") return yield* failed("forget", "not-managed");
    const link = yield* lifecycle
      .confirmForget({
        accountId: input.accountId,
        boxId: input.boxId,
        managerEnvironmentId,
        expectedRevision: input.expectedRevision,
        activeBoxIds: yield* active("forget", records),
        now: yield* now,
      })
      .pipe(Effect.mapError(sanitized("forget")));
    yield* cleanupRetiredLinks();
    return { link };
  }, exclusive);

  return SandboxManagement.of({
    list: exclusive(list()),
    provision,
    connect,
    remove,
    forget,
    retryLinkCleanup: exclusive(retryCleanup()),
    pollManagedLinks: exclusive(pollManagedLinks()),
    linkRevisions: SubscriptionRef.changes(linkRevision),
  });
});

export const layer = Layer.effect(
  SandboxManagement,
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const service = yield* make(store.getOpenRemoteDelegatedTasks);
    // Retries a cleanup that could not finish, including one left by the last stop. A
    // record without a remembered link identity is never guessed at; it waits for its
    // owner's own repair in the map.
    yield* service.retryLinkCleanup.pipe(
      Effect.ignore,
      Effect.andThen(
        Effect.sleep(Duration.minutes(5)).pipe(
          Effect.andThen(service.pollManagedLinks.pipe(Effect.ignore)),
          Effect.forever,
        ),
      ),
      Effect.forkScoped,
    );
    return service;
  }),
);
