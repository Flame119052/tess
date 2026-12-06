import type {
  TessRsiApprovalDecisionRequest,
  TessRsiApprovalDecisionResponse,
  TessRsiApprovalPage,
  TessRsiCapabilityRow,
  TessRsiCycleState,
  TessRsiEvent,
  TessRsiKillSwitchRequest,
  TessRsiKillSwitchResponse,
  TessRsiProposal,
  TessRsiRollbackRequest,
  TessRsiRollbackResponse,
  TessRsiStartCycleRequest,
  TessRsiStartCycleResponse,
  TessRsiStatusResponse,
  TessRsiVariant,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { TessHomeError, TessHomeService } from "../home/TessHomeService.ts";
import { TessMindService } from "../mind/TessMindService.ts";

import * as TessRsiArchive from "./TessRsiArchive.ts";
import * as TessRsiEngine from "./TessRsiEngine.ts";
import * as TessRsiLedger from "./TessRsiLedger.ts";
import { proposalFor, runMindCycle } from "./TessRsiMindCycle.ts";
import { defaultTessRsiBudget } from "./TessRsiSafety.ts";
import * as TessRsiSealedEvalStore from "./TessRsiSealedEvalStore.ts";

export class TessRsiServiceError extends Schema.TaggedError<TessRsiServiceError>()(
  "TessRsiServiceError",
  {
    code: Schema.Literals([
      "already_running",
      "kill_switch_engaged",
      "proposal_not_found",
      "proposal_not_applied",
      "stale_proposal",
      "mind_unavailable",
      "engine_failed",
      "archive_failed",
      "ledger_failed",
    ]),
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Tess RSI failed (${this.code}): ${this.detail}`;
  }
}

interface RsiState {
  readonly running: boolean;
  readonly killSwitchEngaged: boolean;
  readonly activeCycle: TessRsiCycleState | null;
  readonly recentCycles: ReadonlyArray<TessRsiCycleState>;
  readonly proposals: ReadonlyArray<TessRsiProposal>;
  readonly budget: ReturnType<typeof defaultTessRsiBudget>;
  readonly overlays: Readonly<Record<string, string>>;
}

const initialState = (): RsiState => ({
  running: false,
  killSwitchEngaged: false,
  activeCycle: null,
  recentCycles: [],
  proposals: [],
  budget: defaultTessRsiBudget(),
  overlays: {},
});

const tessRsiCapabilityTable = (): ReadonlyArray<TessRsiCapabilityRow> => [
  {
    layer: "tess-tool-descriptions",
    signalSource: "synthetic replay only; real traces intentionally unavailable",
    candidateType: "structured tool-description text variants",
    gate: "deterministic proxy replay, budget, artifact safety, adversarial reviewer",
    rollback: "real rollback of the isolated RSI overlay; no product file is patched",
    autonomy: "sandboxed-cycle",
    status: "simulated",
    notes:
      "Pipeline and state transitions are real; model behavior and generation are deterministic v1 substitutes.",
  },
  {
    layer: "rsi-engine",
    signalSource: "sealed meta-eval registered",
    candidateType: "engine configuration proposals",
    gate: "same immutable gate plus meta-eval; self-editing disabled",
    rollback: "proposal-only",
    autonomy: "proposal-only",
    status: "proposal-only",
    notes:
      "The improver is a governed target, never a candidate-controlled writer of its scorer or gate.",
  },
  {
    layer: "kstack-harness",
    signalSource: "read-only research input",
    candidateType: "owner-facing proposal text",
    gate: "explicit owner approval outside the repo",
    rollback: "proposal-only",
    autonomy: "proposal-only",
    status: "proposal-only",
    notes: "No kstack file is changed by this system.",
  },
  {
    layer: "tess-agent",
    signalSource: "future trusted runtime signals",
    candidateType: "prompt/context/routing proposals",
    gate: "future runtime replay and real-surface verification",
    rollback: "branch/checkpoint required",
    autonomy: "disabled",
    status: "unavailable",
    notes: "Not enabled in v1 because real trace access and runtime replay are not yet safe.",
  },
  {
    layer: "tess-memory",
    signalSource: "the owner's own turns as self-probes, sealed as ids only",
    candidateType: "one-knob changes to context and retrieval settings",
    gate: "cheap half ranks, sealed gate half judges: two probes better, no mode worse, voice bytes capped",
    rollback: "restores the exact previous settings if nothing changed them since",
    autonomy: "proposal-only",
    status: "real",
    notes: "Runs when idle or on request; nothing applies until the owner approves.",
  },
  {
    layer: "tess-voice",
    signalSource: "future synthetic acoustic/latency evals",
    candidateType: "voice prompt/model-routing proposals",
    gate: "future acoustic quality and latency evals",
    rollback: "model/config rollback required",
    autonomy: "disabled",
    status: "unavailable",
    notes: "No voice weights or voice-lab files are touched.",
  },
  {
    layer: "t3-app",
    signalSource: "future product verification traces",
    candidateType: "small app behavior proposals",
    gate: "future app tests plus real client verification",
    rollback: "branch revert required",
    autonomy: "disabled",
    status: "unavailable",
    notes: "No app code is modified by RSI v1.",
  },
];

export class TessRsiService extends Context.Service<
  TessRsiService,
  {
    readonly status: () => Effect.Effect<TessRsiStatusResponse, TessRsiServiceError>;
    readonly startCycle: (
      request: TessRsiStartCycleRequest,
    ) => Effect.Effect<TessRsiStartCycleResponse, TessRsiServiceError>;
    readonly approvalPage: () => Effect.Effect<TessRsiApprovalPage, TessRsiServiceError>;
    readonly decideApproval: (
      request: TessRsiApprovalDecisionRequest,
    ) => Effect.Effect<TessRsiApprovalDecisionResponse, TessRsiServiceError>;
    readonly setKillSwitch: (
      request: TessRsiKillSwitchRequest,
    ) => Effect.Effect<TessRsiKillSwitchResponse, TessRsiServiceError>;
    readonly rollback: (
      request: TessRsiRollbackRequest,
    ) => Effect.Effect<TessRsiRollbackResponse, TessRsiServiceError>;
    readonly capabilities: () => Effect.Effect<ReadonlyArray<TessRsiCapabilityRow>>;
    readonly events: Stream.Stream<TessRsiEvent>;
  }
>()("t3/tess/rsi/TessRsiService") {}

const nowIso = Effect.map(Clock.currentTimeMillis, (ms) =>
  DateTime.formatIso(DateTime.makeUnsafe(ms)),
);

const make = Effect.fn("TessRsiService.make")(function* (rsiDir: string) {
  const engine = yield* TessRsiEngine.TessRsiEngine;
  const archive = yield* TessRsiArchive.TessRsiArchive;
  const ledger = yield* TessRsiLedger.TessRsiLedger;
  const mindOption = yield* Effect.serviceOption(TessMindService);
  const homeOption = yield* Effect.serviceOption(TessHomeService);
  const fileSystem = yield* FileSystem.FileSystem;
  // The kill switch and mind-knob proposals outlive a restart: an applied knob change persists,
  // so its rollback must too.
  const lastSwitch = (yield* ledger.entries().pipe(Effect.orElseSucceed(() => [])))
    .filter((e) => e.type === "kill_switch_engaged" || e.type === "kill_switch_released")
    .at(-1);
  let killSwitchEngaged = lastSwitch?.type === "kill_switch_engaged";
  const restored = (yield* archive.list().pipe(Effect.orElseSucceed(() => [])))
    .filter((v) => v.artifact.kind === "mind-policy" && v.proposalId !== null)
    .flatMap((v): TessRsiProposal[] => {
      const status =
        v.status === "proposal_pending"
          ? "pending"
          : v.status === "applied" || v.status === "rolled_back" || v.status === "rejected"
            ? v.status
            : null;
      return status === null ? [] : [{ ...proposalFor(v, null, null, v.createdAt), status }];
    })
    .toSorted((a, b) => b.createdAt.localeCompare(a.createdAt));
  const stateRef = yield* Ref.make<RsiState>({
    ...initialState(),
    killSwitchEngaged,
    proposals: restored,
  });
  const pubsub = yield* PubSub.unbounded<TessRsiEvent>();

  const publish = (event: TessRsiEvent) => PubSub.publish(pubsub, event).pipe(Effect.ignore);

  const serviceError = (code: TessRsiServiceError["code"], detail: string, cause?: unknown) =>
    new TessRsiServiceError({ code, detail, ...(cause !== undefined ? { cause } : {}) });

  // Tess's home repo records each proposal as a branch and each approval as one commit. A
  // proposal the commit guard refuses is never applied.
  const homeRecord = (proposal: TessRsiProposal) => ({
    id: proposal.id,
    title: proposal.title,
    artifact: proposal.artifact,
  });
  const homeBestEffort = Effect.fn("TessRsiService.homeBestEffort")(function* <A>(
    work: (home: TessHomeService["Service"]) => Effect.Effect<A, TessHomeError>,
  ) {
    if (Option.isNone(homeOption)) return;
    yield* work(homeOption.value).pipe(
      Effect.asVoid,
      Effect.catchCause((cause) => Effect.logWarning("Tess home repo was not updated", cause)),
    );
  });

  const status: TessRsiService["Service"]["status"] = Effect.fn("TessRsiService.status")(
    function* () {
      const state = yield* Ref.get(stateRef);
      const variants = yield* archive
        .list()
        .pipe(
          Effect.mapError((cause) =>
            serviceError("archive_failed", "Could not read the RSI archive.", cause),
          ),
        );
      return {
        enabled: true,
        running: state.running,
        killSwitchEngaged: state.killSwitchEngaged,
        activeCycle: state.activeCycle,
        budget: state.budget,
        archiveSize: variants.length,
        proposalCount: state.proposals.length,
      } satisfies TessRsiStatusResponse;
    },
  );

  const applyMindPolicy = Effect.fn("TessRsiService.applyMindPolicy")(function* (
    proposal: TessRsiProposal,
    expected: string,
    next: string,
  ) {
    if (Option.isNone(mindOption)) {
      return yield* serviceError("mind_unavailable", "Tess's mind is not running on this server.");
    }
    yield* mindOption.value
      .applyPolicy({ expected, next, refId: proposal.id, summary: proposal.title })
      .pipe(
        Effect.mapError((cause) =>
          cause.code === "conflict"
            ? serviceError(
                "stale_proposal",
                "Mind settings changed since this proposal was made; it no longer applies.",
                cause,
              )
            : serviceError("engine_failed", "Could not change the mind settings.", cause),
        ),
      );
  });

  const startCycle: TessRsiService["Service"]["startCycle"] = Effect.fn(
    "TessRsiService.startCycle",
  )(function* (request) {
    const state = yield* Ref.get(stateRef);
    if (state.killSwitchEngaged) {
      return yield* serviceError("kill_switch_engaged", "The RSI kill switch is engaged.");
    }
    if (state.running) {
      return yield* serviceError("already_running", "An RSI cycle is already running.");
    }
    const mindCycle = request.layer === "tess-memory";
    if (mindCycle && Option.isNone(mindOption)) {
      return yield* serviceError("mind_unavailable", "Tess's mind is not running on this server.");
    }
    yield* Ref.update(stateRef, (current) => ({ ...current, running: true }));
    const engineFailed = (cause: unknown) =>
      serviceError("engine_failed", "The RSI cycle failed.", cause);
    const cycleRun: Effect.Effect<
      {
        readonly cycle: TessRsiCycleState;
        readonly variants: ReadonlyArray<TessRsiVariant>;
        readonly proposals: ReadonlyArray<TessRsiProposal>;
      },
      TessRsiServiceError
    > =
      mindCycle && Option.isSome(mindOption)
        ? runMindCycle({
            mind: mindOption.value,
            archive,
            ledger,
            sealedDir: `${rsiDir}/sealed`,
            maxVariants: request.maxVariants ?? 6,
            stopped: () => killSwitchEngaged,
          }).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.mapError(engineFailed),
          )
        : engine
            .runCycle({
              maxVariants: request.maxVariants,
              killSwitchEngaged: () => killSwitchEngaged,
            })
            .pipe(Effect.mapError(engineFailed));
    const result = yield* cycleRun.pipe(
      Effect.ensuring(Ref.update(stateRef, (current) => ({ ...current, running: false }))),
    );

    const at = yield* nowIso;
    yield* publish({
      type: "cycle_started",
      at,
      cycleId: result.cycle.id,
      layer: result.cycle.layer,
      target: result.cycle.target,
    });
    for (const variant of result.variants) {
      if (variant.expensiveScore !== null) {
        yield* publish({
          type: "variant_scored",
          at,
          cycleId: result.cycle.id,
          variantId: variant.id,
          stage: "expensive",
          score: variant.expensiveScore,
        });
      }
    }
    for (const proposal of result.proposals) {
      yield* homeBestEffort((home) => home.propose(homeRecord(proposal)));
      yield* publish({
        type: "proposal_created",
        at,
        cycleId: result.cycle.id,
        proposalId: proposal.id,
        variantId: proposal.variantId,
      });
    }
    yield* publish({
      type: "cycle_completed",
      at,
      cycleId: result.cycle.id,
      variantsGenerated: result.variants.length,
      proposalsCreated: result.proposals.length,
    });

    yield* Ref.update(stateRef, (current) => ({
      ...current,
      activeCycle: null,
      recentCycles: [result.cycle, ...current.recentCycles].slice(0, 10),
      proposals: [...result.proposals, ...current.proposals],
      budget: {
        ...current.budget,
        usedVariants: current.budget.usedVariants + result.variants.length,
        usedProposals: current.budget.usedProposals + result.proposals.length,
        usedCostUnits:
          current.budget.usedCostUnits +
          result.variants.reduce((total, variant) => total + variant.costUnits, 0),
        usedRuntimeMs:
          current.budget.usedRuntimeMs +
          result.variants.reduce((total, variant) => total + variant.latencyMs, 0),
      },
    }));
    return {
      cycle: result.cycle,
      variants: [...result.variants],
      proposals: [...result.proposals],
    } satisfies TessRsiStartCycleResponse;
  });

  const approvalPage: TessRsiService["Service"]["approvalPage"] = Effect.fn(
    "TessRsiService.approvalPage",
  )(function* () {
    const state = yield* Ref.get(stateRef);
    const variants = yield* archive
      .list()
      .pipe(
        Effect.mapError((cause) =>
          serviceError("archive_failed", "Could not read the RSI archive.", cause),
        ),
      );
    const counts = new Map<TessRsiVariant["status"], number>();
    for (const variant of variants)
      counts.set(variant.status, (counts.get(variant.status) ?? 0) + 1);
    const bestVariants = variants
      .filter((variant) => variant.expensiveScore !== null)
      .sort(
        (left, right) =>
          (right.expensiveScore?.passRate ?? 0) - (left.expensiveScore?.passRate ?? 0),
      )
      .slice(0, 5);
    return {
      generatedAt: yield* nowIso,
      killSwitchEngaged: state.killSwitchEngaged,
      activeCycle: state.activeCycle,
      recentCycles: state.recentCycles.slice(0, 5),
      budget: state.budget,
      pendingProposals: state.proposals.filter((proposal) => proposal.status === "pending"),
      recentProposals: state.proposals.slice(0, 10),
      archiveCounts: [...counts.entries()].map(([status, count]) => ({ status, count })),
      bestVariants,
      capabilities: tessRsiCapabilityTable(),
    } satisfies TessRsiApprovalPage;
  });

  const decideApproval: TessRsiService["Service"]["decideApproval"] = Effect.fn(
    "TessRsiService.decideApproval",
  )(function* (request) {
    const state = yield* Ref.get(stateRef);
    const proposal = state.proposals.find((entry) => entry.id === request.proposalId);
    if (proposal === undefined) {
      return yield* serviceError(
        "proposal_not_found",
        `Proposal ${request.proposalId} was not found.`,
      );
    }
    if (proposal.status !== "pending") {
      return yield* serviceError(
        "stale_proposal",
        `Proposal ${proposal.id} is ${proposal.status}.`,
      );
    }
    if (request.approved && Option.isSome(homeOption)) {
      yield* homeOption.value
        .accept(homeRecord(proposal))
        .pipe(
          Effect.mapError((cause) =>
            serviceError(
              "engine_failed",
              cause.code === "refused"
                ? `Tess's home repo refused this change: ${cause.detail}`
                : "Could not record the change in Tess's home repo.",
              cause,
            ),
          ),
        );
    }
    if (request.approved && proposal.artifact.kind === "mind-policy") {
      yield* applyMindPolicy(proposal, proposal.artifact.before, proposal.artifact.after).pipe(
        Effect.tapError(() => homeBestEffort((home) => home.revert(homeRecord(proposal)))),
      );
    }
    if (!request.approved) yield* homeBestEffort((home) => home.reject(proposal.id));
    const at = yield* nowIso;
    const next: TessRsiProposal = {
      ...proposal,
      status: request.approved ? "applied" : "rejected",
      resolvedAt: at,
      approver: "owner",
    };
    yield* Ref.update(stateRef, (current) => ({
      ...current,
      proposals: current.proposals.map((entry) => (entry.id === proposal.id ? next : entry)),
      overlays:
        request.approved && proposal.artifact.kind === "tool-description"
          ? { ...current.overlays, [proposal.artifact.toolName]: proposal.artifact.after }
          : current.overlays,
    }));
    {
      const variant = yield* archive
        .get(proposal.variantId)
        .pipe(
          Effect.mapError((cause) =>
            serviceError("archive_failed", "Could not read the decided variant.", cause),
          ),
        );
      yield* archive
        .appendRevision({ ...variant, status: request.approved ? "applied" : "rejected" })
        .pipe(
          Effect.mapError((cause) =>
            serviceError("archive_failed", "Could not archive approval.", cause),
          ),
        );
    }
    yield* ledger
      .append({
        type: request.approved ? "proposal_applied" : "proposal_rejected",
        actor: "owner",
        payload: {
          proposalId: proposal.id,
          variantId: proposal.variantId,
          reason: request.reason ?? null,
          rollbackCommand: proposal.rollbackCommand,
        },
      })
      .pipe(
        Effect.mapError((cause) =>
          serviceError("ledger_failed", "Could not record the approval decision.", cause),
        ),
      );
    yield* publish({ type: "proposal_resolved", at, proposalId: proposal.id, status: next.status });
    return { proposal: next } satisfies TessRsiApprovalDecisionResponse;
  });

  const setKillSwitch: TessRsiService["Service"]["setKillSwitch"] = Effect.fn(
    "TessRsiService.setKillSwitch",
  )(function* (request) {
    killSwitchEngaged = request.engaged;
    yield* Ref.update(stateRef, (current) => ({
      ...current,
      killSwitchEngaged: request.engaged,
    }));
    if (!request.engaged) {
      yield* ledger
        .append({
          type: "kill_switch_released",
          actor: "owner",
          payload: { reason: request.reason ?? null },
        })
        .pipe(
          Effect.mapError((cause) =>
            serviceError("ledger_failed", "Could not record releasing the kill switch.", cause),
          ),
        );
    }
    if (request.engaged) {
      const at = yield* nowIso;
      yield* ledger
        .append({
          type: "kill_switch_engaged",
          actor: "owner",
          payload: { reason: request.reason ?? null },
        })
        .pipe(
          Effect.mapError((cause) =>
            serviceError("ledger_failed", "Could not record the kill switch.", cause),
          ),
        );
      yield* publish({
        type: "kill_switch_engaged",
        at,
        reason: request.reason ?? "owner engaged the kill switch",
      });
    }
    return { killSwitchEngaged: request.engaged } satisfies TessRsiKillSwitchResponse;
  });

  const rollback: TessRsiService["Service"]["rollback"] = Effect.fn("TessRsiService.rollback")(
    function* (request) {
      const state = yield* Ref.get(stateRef);
      const proposal = state.proposals.find((entry) => entry.id === request.proposalId);
      if (proposal === undefined) {
        return yield* serviceError(
          "proposal_not_found",
          `Proposal ${request.proposalId} was not found.`,
        );
      }
      if (proposal.status !== "applied") {
        return yield* serviceError(
          "proposal_not_applied",
          `Proposal ${request.proposalId} is ${proposal.status}, not applied.`,
        );
      }
      if (proposal.artifact.kind === "mind-policy") {
        yield* applyMindPolicy(proposal, proposal.artifact.after, proposal.artifact.before);
      }
      yield* homeBestEffort((home) => home.revert(homeRecord(proposal)));
      const at = yield* nowIso;
      const restoredArtifact = {
        ...proposal.artifact,
        before: proposal.artifact.after,
        after: proposal.artifact.before,
      };
      const rolledBack: TessRsiProposal = {
        ...proposal,
        status: "rolled_back",
        resolvedAt: at,
      };
      yield* Ref.update(stateRef, (current) => ({
        ...current,
        proposals: current.proposals.map((entry) =>
          entry.id === proposal.id ? rolledBack : entry,
        ),
        overlays:
          proposal.artifact.kind === "tool-description"
            ? { ...current.overlays, [proposal.artifact.toolName]: proposal.artifact.before }
            : current.overlays,
      }));
      const variant = yield* archive
        .get(proposal.variantId)
        .pipe(
          Effect.mapError((cause) =>
            serviceError("archive_failed", "Could not read the rollback variant.", cause),
          ),
        );
      yield* archive
        .appendRevision({ ...variant, status: "rolled_back" })
        .pipe(
          Effect.mapError((cause) =>
            serviceError("archive_failed", "Could not archive rollback.", cause),
          ),
        );
      yield* ledger
        .append({
          type: "rollback_completed",
          actor: "owner",
          payload: {
            proposalId: proposal.id,
            variantId: proposal.variantId,
            restored:
              proposal.artifact.kind === "tool-description"
                ? proposal.artifact.toolName
                : "mind-policy",
          },
        })
        .pipe(
          Effect.mapError((cause) =>
            serviceError("ledger_failed", "Could not record rollback.", cause),
          ),
        );
      yield* publish({
        type: "rollback_completed",
        at,
        proposalId: proposal.id,
        variantId: proposal.variantId,
      });
      return { proposal: rolledBack, restoredArtifact } satisfies TessRsiRollbackResponse;
    },
  );

  return TessRsiService.of({
    status,
    startCycle,
    approvalPage,
    decideApproval,
    setKillSwitch,
    rollback,
    capabilities: Effect.fn("TessRsiService.capabilities")(() =>
      Effect.succeed(tessRsiCapabilityTable()),
    ),
    events: Stream.fromPubSub(pubsub),
  });
});

export const layer = (stateDir: string) => {
  const rsiDir = `${stateDir}/tess/rsi`;
  return Layer.effect(TessRsiService, make(rsiDir)).pipe(
    Layer.provideMerge(TessRsiEngine.layer),
    Layer.provideMerge(TessRsiSealedEvalStore.layer(`${rsiDir}/sealed`)),
    Layer.provideMerge(TessRsiArchive.layer(`${rsiDir}/variants.jsonl`)),
    Layer.provideMerge(TessRsiLedger.layer(`${rsiDir}/ledger.jsonl`)),
  );
};
