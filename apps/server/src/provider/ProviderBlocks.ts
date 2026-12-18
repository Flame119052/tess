import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ProviderFailure,
  ProviderInstanceId,
  RunId,
  ServerProvider,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { forkParked } from "../serverActivation.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";

export const advertisedModel = (provider: Pick<ServerProvider, "models">, model: string) =>
  provider.models.find((candidate) => candidate.slug === model) ??
  provider.models.find((candidate) =>
    candidate.aliases?.some((alias) => alias.toLowerCase() === model.toLowerCase()),
  );

// Run events carry no cwd. Only learn a workspace alias when its meaning is unambiguous.
function runModel(
  requested: string,
  models: ServerProvider["models"] = [],
  workspaces: ServerProvider["workspaceSnapshots"] = [],
) {
  let match = advertisedModel({ models }, requested);
  for (const workspace of workspaces) {
    if (workspace.modelsPending || !workspace.models) continue;
    const scoped = advertisedModel({ models: workspace.models }, requested);
    if (!scoped) continue;
    if (match && match.slug !== scoped.slug) return undefined;
    match = scoped;
  }
  return match;
}

type BlockCatalog = Pick<ServerProvider, "models" | "workspaceSnapshots">;

// After a catalog refresh an old exact id may now be an alias. Never move a block
// between models when the old id still exists or folders disagree on its meaning.
function renamedModel(previous: string, current: string, catalog: BlockCatalog) {
  const lists = [
    catalog.models,
    ...(catalog.workspaceSnapshots ?? []).flatMap((workspace) =>
      workspace.modelsPending || !workspace.models ? [] : [workspace.models],
    ),
  ];
  let matches = false;
  for (const models of lists) {
    for (const model of models) {
      if (model.slug === previous) return false;
      if (!model.aliases?.some((alias) => alias.toLowerCase() === previous.toLowerCase())) continue;
      if (model.slug !== current) return false;
      matches = true;
    }
  }
  return matches;
}

/** A provider, or one of its models, that a recent turn showed cannot run work now. */
export interface ProviderBlock {
  readonly instanceId: ProviderInstanceId;
  /** Null when the whole provider is blocked, as by a failed sign-in. */
  readonly model: string | null;
  readonly kind: "quota" | "signIn";
  /** When the failure was seen; only a turn that started later disproves it. */
  readonly learnedAt: number;
  readonly until: number;
  /** False when the provider named no reset time and `until` is a guess. */
  readonly resetKnown: boolean;
  readonly message: string;
}

const QUOTA_WITHOUT_RESET_MS = 60 * 60_000;
const SIGN_IN_BLOCK_MS = 30 * 60_000;
const SIGN_IN_FAILURE =
  /could not authenticate|authentication failed|not (?:signed|logged) in|signed out|sign in again|log in again/i;

function blockFromFailure(
  failure: OrchestrationV2ProviderFailure,
  selection: { readonly instanceId: ProviderInstanceId; readonly model: string },
  now: number,
): ProviderBlock | undefined {
  if (failure.class === "usage_limit") {
    const reset = failure.resetAt == null ? Number.NaN : Date.parse(failure.resetAt);
    const resetKnown = Number.isFinite(reset) && reset > now;
    return {
      instanceId: selection.instanceId,
      model: selection.model,
      kind: "quota",
      learnedAt: now,
      until: resetKnown ? reset : now + QUOTA_WITHOUT_RESET_MS,
      resetKnown,
      message: failure.message,
    };
  }
  // A permission or validation failure is about the work, not the provider's account.
  if (
    failure.class !== "permission_error" &&
    failure.class !== "validation_error" &&
    SIGN_IN_FAILURE.test(failure.message)
  ) {
    return {
      instanceId: selection.instanceId,
      model: null,
      kind: "signIn",
      learnedAt: now,
      until: now + SIGN_IN_BLOCK_MS,
      resetKnown: false,
      message: failure.message,
    };
  }
  return undefined;
}

const TERMINAL_RUN = new Set(["completed", "interrupted", "failed", "cancelled", "rolled_back"]);

/** Learns blocks from failed turns; a later turn that completes on the provider clears them. */
export class ProviderBlockLedger {
  readonly #blocks = new Map<
    string,
    { readonly block: ProviderBlock; readonly aliases: ReadonlyArray<string> | undefined }
  >();
  readonly #runs = new Map<
    RunId,
    {
      readonly instanceId: ProviderInstanceId;
      readonly model: string;
      readonly requested: string;
      readonly aliases: ReadonlyArray<string> | undefined;
    }
  >();

  observe(
    event: OrchestrationV2DomainEvent,
    now: number,
    models?: ServerProvider["models"],
    workspaces?: ServerProvider["workspaceSnapshots"],
  ): void {
    if (event.type === "run.created" || event.type === "run.updated") {
      const run = event.payload;
      const instanceId = run.providerInstanceId;
      const requested = run.modelSelection.model;
      const seen = this.#runs.get(run.id);
      // The same run can finish after the provider lost its catalog. Keep the slug it started with.
      const advertised =
        seen?.instanceId === instanceId && seen.requested === requested && seen.aliases
          ? { slug: seen.model, aliases: seen.aliases }
          : runModel(requested, models, workspaces);
      const selection = {
        instanceId,
        requested,
        model: advertised?.slug ?? requested,
        aliases: advertised && (advertised.aliases ?? []),
      };
      if (!TERMINAL_RUN.has(run.status)) {
        this.#runs.set(run.id, selection);
        return;
      }
      this.#runs.delete(run.id);
      if (run.status !== "completed" || run.startedAt === null) return;
      const startedAt = DateTime.toEpochMillis(run.startedAt);
      const missingCatalog =
        !advertised &&
        !models?.length &&
        !workspaces?.some((workspace) => !workspace.modelsPending && workspace.models?.length);
      const model = missingCatalog
        ? (this.#rememberedAlias(instanceId, requested, now) ?? requested)
        : selection.model;
      for (const name of [null, model, requested]) {
        const candidate = key(instanceId, name);
        const entry = this.#blocks.get(candidate);
        if (!entry || startedAt <= entry.block.learnedAt) continue;
        // A failure recorded without a catalog may still be keyed by the requested name.
        if (name !== null && name !== model && entry.aliases !== undefined) continue;
        this.#blocks.delete(candidate);
      }
      if (models && advertised) {
        for (const [candidate, { block }] of this.#blocks) {
          if (
            block.instanceId === instanceId &&
            block.model !== null &&
            startedAt > block.learnedAt &&
            renamedModel(block.model, model, {
              models,
              ...(workspaces ? { workspaceSnapshots: workspaces } : {}),
            })
          )
            this.#blocks.delete(candidate);
        }
      }
      return;
    }
    if (event.type !== "turn-item.updated") return;
    const item = event.payload;
    // A failed item keeps its retry details once the provider's retries ran out.
    if (item.type !== "error" || item.runId === null || item.status !== "failed") return;
    const selection = this.#runs.get(item.runId);
    if (selection === undefined) return;
    const block = blockFromFailure(item.failure, selection, now);
    if (block !== undefined) {
      this.#blocks.set(key(block.instanceId, block.model), { block, aliases: selection.aliases });
    }
  }

  #rememberedAlias(instanceId: ProviderInstanceId, requested: string, now: number) {
    let matched: string | undefined;
    for (const { block, aliases } of this.#blocks.values()) {
      if (block.instanceId !== instanceId || block.model === null || block.until <= now) continue;
      if (block.model === requested) return requested;
      if (!aliases?.some((alias) => alias.toLowerCase() === requested.toLowerCase())) continue;
      if (matched !== undefined && matched !== block.model) return undefined;
      matched = block.model;
    }
    return matched;
  }

  find(
    instanceId: ProviderInstanceId,
    model: string,
    now: number,
    catalog?: BlockCatalog,
  ): ProviderBlock | undefined {
    for (const candidate of [key(instanceId, null), key(instanceId, model)]) {
      const block = this.#blocks.get(candidate)?.block;
      if (block === undefined) continue;
      if (block.until > now) return block;
      this.#blocks.delete(candidate);
    }
    if (catalog && model) {
      for (const { block } of this.#blocks.values()) {
        if (
          block.instanceId === instanceId &&
          block.model !== null &&
          block.until > now &&
          renamedModel(block.model, model, catalog)
        )
          return block;
      }
    }
    return undefined;
  }
}

const key = (instanceId: ProviderInstanceId, model: string | null) =>
  `${instanceId}\u0000${model ?? ""}`;

export interface ProviderBlocksService {
  readonly find: (
    instanceId: ProviderInstanceId,
    model: string,
    now: number,
    catalog?: BlockCatalog,
  ) => ProviderBlock | undefined;
  readonly observe: ProviderBlockLedger["observe"];
}

/** Without the live layer nothing is blocked, which is what tests and the CLI want. */
export class ProviderBlocks extends Context.Reference<ProviderBlocksService>(
  "t3/provider/ProviderBlocks",
  { defaultValue: () => ({ find: () => undefined, observe: () => undefined }) },
) {}

/** The one ledger every start check reads; `layerLearning` feeds it. */
export const layer = Layer.sync(ProviderBlocks, () => {
  const ledger = new ProviderBlockLedger();
  return {
    find: (instanceId, model, now, catalog) => ledger.find(instanceId, model, now, catalog),
    observe: (event, now, models, workspaces) => ledger.observe(event, now, models, workspaces),
  } satisfies ProviderBlocksService;
});

export const layerLearning = Layer.effectDiscard(
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const blocks = yield* ProviderBlocks;
    const registry = yield* ProviderRegistry.ProviderRegistry;
    yield* forkParked(
      Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
        Effect.gen(function* () {
          if (
            event.type !== "run.created" &&
            event.type !== "run.updated" &&
            event.type !== "turn-item.updated"
          )
            return;
          const provider =
            event.type === "turn-item.updated"
              ? undefined
              : (yield* registry.getProviders).find(
                  (entry) => entry.instanceId === event.payload.providerInstanceId,
                );
          blocks.observe(
            event,
            yield* Clock.currentTimeMillis,
            provider?.models,
            provider?.workspaceSnapshots,
          );
        }),
      ),
    );
  }),
);
