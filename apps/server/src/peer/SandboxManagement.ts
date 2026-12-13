import {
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
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";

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
  }
>()("t3/peer/SandboxManagement") {}

const failed = (operation: Operation, stage: SandboxOperationError["stage"]) =>
  new SandboxOperationError({ operation, stage });

const sanitized =
  (operation: Operation) =>
  (error: SandboxProvider.SandboxProviderError | SandboxLifecycle.SandboxLifecycleError) =>
    failed(operation, error.stage);

const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));

type OpenTasks = ProjectionStore.ProjectionStoreV2Shape["getOpenRemoteDelegatedTasks"];

export const make = Effect.fn("SandboxManagement.make")(function* (openTasks: OpenTasks) {
  const provider = yield* SandboxProvider.SandboxProvider;
  const connection = yield* SandboxConnection.SandboxConnection;
  const lifecycle = yield* SandboxLifecycle.SandboxLifecycle;
  const peers = yield* PeerLinks.PeerLinks;
  const managerEnvironmentId = yield* (yield* ServerEnvironment.ServerEnvironment).getEnvironmentId;
  const exclusive = (yield* Semaphore.make(1)).withPermits(1);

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

  const list = Effect.fn("SandboxManagement.list")(function* () {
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
    if (!visible.some((record) => record.targetEnvironmentId !== undefined))
      return { boxes, links: visible };
    const names = yield* peers.names.pipe(
      Effect.tapError((error) =>
        Effect.logDebug("Sandbox link lookup failed", { tag: error._tag }),
      ),
      Effect.mapError(() => failed("list", "process-failed")),
    );
    const linked = new Set<string>(names.map((item) => item.environmentId));
    const links = visible.map((record) => {
      if (record.targetEnvironmentId === undefined || linked.has(record.targetEnvironmentId))
        return record;
      const { targetEnvironmentId: _unlinked, ...unconnected } = record;
      return unconnected;
    });
    return { boxes, links };
  });

  const associate = Effect.fn("SandboxManagement.associate")(function* (
    box: SandboxBox,
    operation: "adopt" | "provision",
  ) {
    const records = yield* managed("adopt", box.accountId);
    const previous = records.find((item) => item.boxId === box.boxId);
    const targetEnvironmentId = yield* connection.connect(
      box,
      operation,
      previous?.targetEnvironmentId,
    );
    if (
      records.some(
        (item) => item.boxId !== box.boxId && item.targetEnvironmentId === targetEnvironmentId,
      )
    ) {
      return yield* failed("adopt", "already-managed");
    }
    const link = yield* lifecycle
      .adopt({ box, managerEnvironmentId, targetEnvironmentId, now: yield* now })
      .pipe(Effect.mapError(sanitized("adopt")));
    return { link };
  });

  const connect = Effect.fn("SandboxManagement.connect")(function* (input: SandboxesAdoptInput) {
    const { boxes } = yield* inventory("adopt", input.accountId);
    const box = boxes.find((candidate) => candidate.boxId === input.boxId);
    if (!box) return yield* failed("adopt", "not-found");
    return yield* associate(box, "adopt");
  }, exclusive);

  const provision = Effect.fn("SandboxManagement.provision")(function* (
    input: SandboxesProvisionInput,
  ) {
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
      yield* associate(box, "provision");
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
    return { link };
  }, exclusive);

  return SandboxManagement.of({ list: exclusive(list()), provision, connect, remove, forget });
});

export const layer = Layer.effect(
  SandboxManagement,
  Effect.flatMap(ProjectionStore.ProjectionStoreV2, (store) =>
    make(store.getOpenRemoteDelegatedTasks),
  ),
);
