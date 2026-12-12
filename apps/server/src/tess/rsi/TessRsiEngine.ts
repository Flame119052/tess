// oxlint-disable effecttsgo/node-builtin-import -- RSI variant hashes are synchronous, deterministic local digests.
import * as NodeCrypto from "node:crypto";
import type { TessRsiCycleState, TessRsiProposal, TessRsiVariant } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as TessRsiArchive from "./TessRsiArchive.ts";
import * as TessRsiLedger from "./TessRsiLedger.ts";
import {
  baselineToolDescriptions,
  evaluateToolDescriptions,
  withToolDescription,
} from "./TessRsiReplay.ts";
import { runResearcher, runReviewer, runScout, runSubmitter } from "./TessRsiRoles.ts";
import { defaultTessRsiBudget, evaluateArtifactSafety, evaluateBudget } from "./TessRsiSafety.ts";
import * as TessRsiSealedEvalStore from "./TessRsiSealedEvalStore.ts";

export type TessRsiEngineError =
  | TessRsiSealedEvalStore.TessRsiSealedEvalError
  | TessRsiArchive.TessRsiArchiveError
  | TessRsiLedger.TessRsiLedgerError;

export interface TessRsiEngineCycleResult {
  readonly cycle: TessRsiCycleState;
  readonly variants: ReadonlyArray<TessRsiVariant>;
  readonly proposals: ReadonlyArray<TessRsiProposal>;
  readonly baselineScore: NonNullable<TessRsiVariant["expensiveScore"]>;
}

export class TessRsiEngine extends Context.Service<
  TessRsiEngine,
  {
    readonly runCycle: (input?: {
      readonly maxVariants?: number | undefined;
      readonly startedAt?: string | undefined;
      readonly killSwitchEngaged?: (() => boolean) | undefined;
    }) => Effect.Effect<TessRsiEngineCycleResult, TessRsiEngineError>;
  }
>()("t3/tess/rsi/TessRsiEngine") {}

const encodeUnknownJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const sha256 = (value: string) => NodeCrypto.createHash("sha256").update(value).digest("hex");
const shortHash = (value: string) => sha256(value).slice(0, 16);

const make = Effect.fn("TessRsiEngine.make")(function* () {
  const sealed = yield* TessRsiSealedEvalStore.TessRsiSealedEvalStore;
  const archive = yield* TessRsiArchive.TessRsiArchive;
  const ledger = yield* TessRsiLedger.TessRsiLedger;

  const runCycle: TessRsiEngine["Service"]["runCycle"] = Effect.fn("TessRsiEngine.runCycle")(
    function* (input = {}) {
      const startedAt =
        input.startedAt ?? DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis));
      const evalPackage = yield* sealed.loadForGate();
      const cycleId = `cycle-${shortHash(`cycle:${startedAt}`)}`;
      const budget = defaultTessRsiBudget();
      const baselineCheap = evaluateToolDescriptions({
        cases: evalPackage.cases,
        descriptions: baselineToolDescriptions,
        split: "cheap",
      });
      const baselineExpensive = evaluateToolDescriptions({
        cases: evalPackage.cases,
        descriptions: baselineToolDescriptions,
        split: "expensive",
      });
      const baselineHeldout = evaluateToolDescriptions({
        cases: evalPackage.cases,
        descriptions: baselineToolDescriptions,
        split: "heldout",
      });

      const cycleBase: TessRsiCycleState = {
        id: cycleId,
        startedAt,
        completedAt: null,
        layer: "tess-tool-descriptions",
        target: "starter-tool-descriptions",
        variantsGenerated: 0,
        proposalsCreated: 0,
        bestVariantId: null,
        baselineScore: baselineExpensive,
        bestScore: null,
        stoppedByKillSwitch: false,
      };
      yield* ledger.append({
        type: "cycle_started",
        actor: "system",
        payload: {
          cycleId,
          layer: cycleBase.layer,
          target: cycleBase.target,
          baselinePassRate: baselineExpensive.passRate,
          replaySetHash: evalPackage.replaySetHash,
          scorerHash: evalPackage.scorerHash,
        },
      });

      const finish = (
        result: Omit<TessRsiEngineCycleResult, "cycle"> & { readonly cycle?: TessRsiCycleState },
      ) =>
        Effect.map(
          ledger.append({
            type: "cycle_completed",
            actor: "system",
            payload: {
              cycleId,
              variantsGenerated: result.variants.length,
              proposalsCreated: result.proposals.length,
              stoppedByKillSwitch: result.cycle?.stoppedByKillSwitch === true,
            },
          }),
          () => ({
            ...result,
            cycle:
              result.cycle ??
              ({
                ...cycleBase,
                completedAt: startedAt,
                variantsGenerated: result.variants.length,
                proposalsCreated: result.proposals.length,
              } satisfies TessRsiCycleState),
          }),
        );

      if (input.killSwitchEngaged?.() === true) {
        return yield* finish({
          cycle: {
            ...cycleBase,
            completedAt: startedAt,
            stoppedByKillSwitch: true,
          },
          variants: [],
          proposals: [],
          baselineScore: baselineExpensive,
        });
      }

      const brief = runScout(baselineExpensive);
      const drafts = runResearcher({
        brief,
        baselineDescriptions: baselineToolDescriptions,
        maxVariants: input.maxVariants ?? budget.maxVariantsPerCycle,
      });
      const initialBudget = evaluateBudget({ budget, variants: drafts.length });
      if (!initialBudget.allowed) {
        yield* ledger.append({
          type: "budget_rejected",
          actor: "gate",
          payload: { cycleId, reasons: initialBudget.reasons },
        });
        return yield* finish({ variants: [], proposals: [], baselineScore: baselineExpensive });
      }

      const variants: Array<TessRsiVariant> = [];
      const proposals: Array<TessRsiProposal> = [];
      let usedCostUnits = 0;
      let usedRuntimeMs = 0;

      for (const draft of drafts) {
        if (input.killSwitchEngaged?.() === true) {
          yield* ledger.append({
            type: "kill_switch_stopped_cycle",
            actor: "system",
            payload: { cycleId, variantsCompleted: variants.length },
          });
          return yield* finish({
            cycle: {
              ...cycleBase,
              completedAt: startedAt,
              variantsGenerated: variants.length,
              proposalsCreated: proposals.length,
              stoppedByKillSwitch: true,
            },
            variants,
            proposals,
            baselineScore: baselineExpensive,
          });
        }

        const inputHash = sha256(
          encodeUnknownJson({ artifact: draft.artifact, baseline: baselineToolDescriptions }),
        );
        const variantId = `variant-${shortHash(`${cycleId}:${draft.noveltyKey}:${inputHash}`)}`;
        const baseVariant: TessRsiVariant = {
          id: variantId,
          parentId: null,
          generation: 1,
          layer: "tess-tool-descriptions",
          target: "starter-tool-descriptions",
          createdAt: startedAt,
          artifact: draft.artifact,
          mutationSummary: draft.mutationSummary,
          noveltyKey: draft.noveltyKey,
          status: "generated",
          cheapScore: null,
          expensiveScore: null,
          heldoutScore: null,
          baselineDelta: null,
          costUnits: 0,
          latencyMs: 0,
          failureClasses: [],
          reviewerVerdict: null,
          reviewerReasons: [],
          proposalId: null,
          rollbackToken: null,
          replaySetHash: evalPackage.replaySetHash,
          scorerHash: evalPackage.scorerHash,
          inputHash,
        };
        yield* archive.appendRevision(baseVariant);
        variants.push(baseVariant);
        const replaceLatest = (next: TessRsiVariant) => {
          variants[variants.length - 1] = next;
          return archive.appendRevision(next);
        };

        const safety = evaluateArtifactSafety(draft.artifact);
        if (!safety.allowed) {
          const rejected = {
            ...baseVariant,
            status: "review_rejected" as const,
            reviewerVerdict: "reject" as const,
            reviewerReasons: safety.reasons,
          };
          yield* replaceLatest(rejected);
          yield* ledger.append({
            type: "variant_rejected",
            actor: "reviewer",
            payload: { cycleId, variantId, stage: "artifact-safety", reasons: safety.reasons },
          });
          continue;
        }

        const descriptions = withToolDescription(
          baselineToolDescriptions,
          draft.artifact.toolName,
          draft.artifact.after,
        );
        const cheap = evaluateToolDescriptions({
          cases: evalPackage.cases,
          descriptions,
          split: "cheap",
        });
        if (cheap.passRate < baselineCheap.passRate) {
          const rejected = {
            ...baseVariant,
            status: "cheap_rejected" as const,
            cheapScore: cheap,
            costUnits: cheap.costUnits + 0.1,
            latencyMs: cheap.latencyMs,
            failureClasses: cheap.failureClasses,
          };
          yield* replaceLatest(rejected);
          yield* ledger.append({
            type: "variant_rejected",
            actor: "gate",
            payload: { cycleId, variantId, stage: "cheap", failureClasses: cheap.failureClasses },
          });
          continue;
        }

        const expensive = evaluateToolDescriptions({
          cases: evalPackage.cases,
          descriptions,
          split: "expensive",
        });
        const heldout = evaluateToolDescriptions({
          cases: evalPackage.cases,
          descriptions,
          split: "heldout",
        });
        const delta = expensive.passRate - baselineExpensive.passRate;
        const variantCost = expensive.costUnits + cheap.costUnits * 0.1;
        const variantLatency = cheap.latencyMs + expensive.latencyMs;
        const spend = evaluateBudget({
          budget: {
            ...budget,
            usedCostUnits,
            usedRuntimeMs,
            usedVariants: variants.length - 1,
          },
          variants: 1,
          costUnits: variantCost,
          runtimeMs: variantLatency,
        });
        if (!spend.allowed) {
          const rejected = {
            ...baseVariant,
            status: "expensive_rejected" as const,
            cheapScore: cheap,
            expensiveScore: expensive,
            costUnits: variantCost,
            latencyMs: variantLatency,
            failureClasses: expensive.failureClasses,
            reviewerReasons: spend.reasons,
          };
          yield* replaceLatest(rejected);
          yield* ledger.append({
            type: "variant_rejected",
            actor: "gate",
            payload: { cycleId, variantId, stage: "budget", reasons: spend.reasons },
          });
          continue;
        }
        usedCostUnits += variantCost;
        usedRuntimeMs += variantLatency;

        if (delta <= 0) {
          const rejected = {
            ...baseVariant,
            status: "expensive_rejected" as const,
            cheapScore: cheap,
            expensiveScore: expensive,
            baselineDelta: delta,
            costUnits: variantCost,
            latencyMs: variantLatency,
            failureClasses: expensive.failureClasses,
          };
          yield* replaceLatest(rejected);
          yield* ledger.append({
            type: "variant_rejected",
            actor: "gate",
            payload: { cycleId, variantId, stage: "expensive", baselineDelta: delta },
          });
          continue;
        }

        const gate = {
          accepted: true,
          stageReached: "review" as const,
          reasons: [],
          failureClasses: expensive.failureClasses,
          scoreDelta: delta,
          replaySetHash: evalPackage.replaySetHash,
          scorerHash: evalPackage.scorerHash,
          inputHash,
        };
        const review = runReviewer({
          candidate: draft,
          gate,
          baseline: baselineExpensive,
          expensive,
          baselineHeldout,
          heldout,
        });
        if (review.verdict === "reject") {
          const rejected = {
            ...baseVariant,
            status: "review_rejected" as const,
            cheapScore: cheap,
            expensiveScore: expensive,
            heldoutScore: heldout,
            baselineDelta: delta,
            costUnits: variantCost,
            latencyMs: variantLatency,
            failureClasses: expensive.failureClasses,
            reviewerVerdict: "reject" as const,
            reviewerReasons: review.reasons,
          };
          yield* replaceLatest(rejected);
          yield* ledger.append({
            type: "variant_rejected",
            actor: "reviewer",
            payload: { cycleId, variantId, stage: "review", reasons: review.reasons },
          });
          continue;
        }

        if (proposals.length >= budget.maxProposalsPerCycle) {
          const rejected = {
            ...baseVariant,
            status: "expensive_rejected" as const,
            cheapScore: cheap,
            expensiveScore: expensive,
            heldoutScore: heldout,
            baselineDelta: delta,
            costUnits: variantCost,
            latencyMs: variantLatency,
            reviewerVerdict: "accept" as const,
            reviewerReasons: ["proposal cap reached"],
          };
          yield* replaceLatest(rejected);
          continue;
        }

        const proposalId = `proposal-${shortHash(`${variantId}:proposal`)}`;
        const proposal = runSubmitter({
          proposalId,
          variantId,
          candidate: draft,
          expensive,
          baseline: baselineExpensive,
          reviewer: review,
          createdAt: startedAt,
        });
        proposals.push(proposal);
        const accepted = {
          ...baseVariant,
          status: "proposal_pending" as const,
          cheapScore: cheap,
          expensiveScore: expensive,
          heldoutScore: heldout,
          baselineDelta: delta,
          costUnits: variantCost,
          latencyMs: variantLatency,
          failureClasses: expensive.failureClasses,
          reviewerVerdict: "accept" as const,
          reviewerReasons: review.reasons,
          proposalId,
          rollbackToken: `rollback:${proposalId}`,
        };
        yield* replaceLatest(accepted);
        yield* ledger.append({
          type: "proposal_created",
          actor: "submitter",
          payload: {
            cycleId,
            proposalId,
            variantId,
            diffHash: sha256(encodeUnknownJson(draft.artifact)),
            signalCount: brief.failureClasses.length,
            evalBefore: baselineExpensive.passRate,
            evalAfter: expensive.passRate,
            costUnits: variantCost,
            rollbackCommand: proposal.rollbackCommand,
          },
        });
      }

      const acceptedVariants = variants.filter((variant) => variant.status === "proposal_pending");
      const best = acceptedVariants.reduce<TessRsiVariant | null>(
        (current, variant) =>
          current === null ||
          (variant.expensiveScore?.passRate ?? 0) > (current.expensiveScore?.passRate ?? 0)
            ? variant
            : current,
        null,
      );
      return yield* finish({
        cycle: {
          ...cycleBase,
          completedAt: startedAt,
          variantsGenerated: variants.length,
          proposalsCreated: proposals.length,
          bestVariantId: best?.id ?? null,
          baselineScore: baselineExpensive,
          bestScore: best?.expensiveScore ?? null,
        },
        variants,
        proposals,
        baselineScore: baselineExpensive,
      });
    },
  );

  return TessRsiEngine.of({ runCycle });
});

export const layer = Layer.effect(TessRsiEngine, make());
