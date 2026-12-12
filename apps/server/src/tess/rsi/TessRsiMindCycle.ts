// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-json-in-effect -- hashes and owner-only files of plain id arrays.
import * as NodeCrypto from "node:crypto";
import type {
  TessRsiCycleState,
  TessRsiEvaluationScore,
  TessRsiProposal,
  TessRsiVariant,
} from "@t3tools/contracts";
import { MIN_GATE_PROBES, splitProbeIds, type PolicyScore } from "@t3tools/tess-kernel";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

import type { TessMindService } from "../mind/TessMindService.ts";
import type * as TessRsiArchive from "./TessRsiArchive.ts";
import type * as TessRsiLedger from "./TessRsiLedger.ts";

/** Gate uses before a fresh salt reseals the split, so one gate half is never tuned against for long. */
const MAX_GATE_USES = 6;
const PROBES_PER_HALF = 60;
const SCORER_HASH = sha256("tess-mind-policy-scorer-v1:hits-0.05*offsession;two-probe-margin");

function sha256(value: string) {
  return NodeCrypto.createHash("sha256").update(value).digest("hex");
}

interface SealedProbes {
  readonly version: 1;
  readonly salt: string;
  readonly sealedAt: string;
  readonly cheap: ReadonlyArray<string>;
  readonly gate: ReadonlyArray<string>;
  readonly uses: number;
}
const sealHash = (s: SealedProbes) => sha256(JSON.stringify([s.salt, s.cheap, s.gate]));

const toScore = (s: PolicyScore, ms: number): TessRsiEvaluationScore => {
  const total = s.voice.n + s.chat.n;
  const passed = s.voice.hits + s.chat.hits;
  return {
    totalCases: total,
    passedCases: passed,
    passRate: total ? passed / total : 0,
    checksPassed: passed,
    checksTotal: total,
    costUnits: 0,
    latencyMs: ms,
    failureClasses: [],
  };
};

const describe = (s: PolicyScore) =>
  `voice ${s.voice.hits}/${s.voice.n} (${s.voice.offThread} off-session, ${Math.round(s.voice.bytes / Math.max(1, s.voice.n))} B), ` +
  `chat ${s.chat.hits}/${s.chat.n} (${s.chat.offThread} off-session, ${Math.round(s.chat.bytes / Math.max(1, s.chat.n))} B)`;

export class TessRsiMindCycleError extends Schema.TaggedError<TessRsiMindCycleError>()(
  "TessRsiMindCycleError",
  { detail: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return `Tess mind RSI cycle failed: ${this.detail}`;
  }
}

/**
 * One self-improvement cycle over the mind's context knobs. Probes are the owner's own turns,
 * sealed as ids only. Neighbours are ranked on the cheap half and judged on the gate half; at
 * most one survivor becomes a proposal, and nothing is applied until the owner approves it.
 */
export const runMindCycle = Effect.fn("TessRsiMindCycle.run")(function* (input: {
  readonly mind: TessMindService["Service"];
  readonly archive: TessRsiArchive.TessRsiArchive["Service"];
  readonly ledger: TessRsiLedger.TessRsiLedger["Service"];
  readonly sealedDir: string;
  readonly maxVariants: number;
  readonly stopped: () => boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const startedMs = yield* Clock.currentTimeMillis;
  const startedAt = DateTime.formatIso(DateTime.makeUnsafe(startedMs));
  const cycleId = `cycle-mind-${sha256(`${startedMs}`).slice(0, 12)}`;
  const file = `${input.sealedDir}/mind-probes-v1.json`;
  const hashFile = `${file}.sha256`;
  const fail = (detail: string) => (cause?: unknown) =>
    new TessRsiMindCycleError({ detail, ...(cause === undefined ? {} : { cause }) });

  const available = new Set(
    yield* input.mind.policyProbeIds.pipe(Effect.mapError(fail("Mind unavailable."))),
  );
  const readSealed = (path: string) =>
    fs.readFileString(path).pipe(Effect.mapError(fail("Could not read the sealed mind probes.")));
  const readStored = Effect.gen(function* () {
    const body = yield* readSealed(file);
    const parsed = yield* Effect.try({
      try: () => JSON.parse(body) as SealedProbes,
      catch: fail("The sealed mind probes are not valid JSON."),
    });
    if (sealHash(parsed) !== (yield* readSealed(hashFile)).trim())
      return yield* fail("The sealed mind probes changed since they were sealed.")();
    return parsed;
  });
  const stored = (yield* fs.exists(file).pipe(Effect.orElseSucceed(() => false)))
    ? yield* readStored
    : null;
  const live = (ids: ReadonlyArray<string>) => ids.filter((id) => available.has(id));
  const needsSeal =
    stored === null || stored.uses >= MAX_GATE_USES || live(stored.gate).length < MIN_GATE_PROBES;
  let sealed = stored;
  if (needsSeal) {
    if (available.size < 2 * MIN_GATE_PROBES) {
      const cycle: TessRsiCycleState = {
        id: cycleId,
        startedAt,
        completedAt: startedAt,
        layer: "tess-memory",
        target: "mind-context-policy",
        variantsGenerated: 0,
        proposalsCreated: 0,
        bestVariantId: null,
        baselineScore: null,
        bestScore: null,
        stoppedByKillSwitch: false,
      };
      yield* input.ledger
        .append({
          type: "mind_cycle_skipped",
          actor: "gate",
          payload: { cycleId, probes: available.size, needed: 2 * MIN_GATE_PROBES },
        })
        .pipe(Effect.mapError(fail("Could not record the skipped cycle.")));
      return { cycle, variants: [], proposals: [] };
    }
    const salt = NodeCrypto.randomBytes(16).toString("hex");
    const { cheap, gate } = splitProbeIds([...available].toSorted(), salt, PROBES_PER_HALF);
    sealed = { version: 1, salt, sealedAt: startedAt, cheap, gate, uses: 0 };
    yield* input.ledger
      .append({
        type: "mind_probes_sealed",
        actor: "gate",
        payload: {
          cycleId,
          sealHash: sealHash(sealed),
          cheap: cheap.length,
          gate: gate.length,
          previousUses: stored?.uses ?? null,
        },
      })
      .pipe(Effect.mapError(fail("Could not record the new seal.")));
  }
  const seal = sealed!;
  const replaySetHash = sealHash(seal);
  yield* Effect.gen(function* () {
    yield* fs.makeDirectory(input.sealedDir, { recursive: true });
    yield* fs.chmod(input.sealedDir, 0o700);
    yield* fs.writeFileString(file, `${JSON.stringify({ ...seal, uses: seal.uses + 1 })}\n`);
    yield* fs.writeFileString(hashFile, `${replaySetHash}\n`);
    yield* fs.chmod(file, 0o600);
    yield* fs.chmod(hashFile, 0o600);
  }).pipe(Effect.mapError(fail("Could not write the sealed mind probes.")));

  const offset = Number.parseInt(sha256(cycleId).slice(0, 6), 16);
  const tune = yield* input.mind
    .tunePolicy({
      cheapIds: live(seal.cheap),
      gateIds: live(seal.gate),
      maxVariants: input.maxVariants,
      offset,
      stopped: input.stopped,
    })
    .pipe(Effect.mapError(fail("The mind could not score its knobs.")));
  const inputHash = sha256(tune.before);
  const variants: TessRsiVariant[] = tune.variants.map((v, i) => {
    const id = `variant-mind-${sha256(`${cycleId}:${v.settings}`).slice(0, 12)}`;
    const best = i === tune.bestIndex;
    return {
      id,
      parentId: null,
      generation: 1,
      layer: "tess-memory",
      target: "mind-context-policy",
      createdAt: startedAt,
      artifact: { kind: "mind-policy", label: v.label, before: tune.before, after: v.settings },
      mutationSummary: v.label,
      noveltyKey: sha256(v.settings).slice(0, 16),
      status: best ? "proposal_pending" : v.gate ? "expensive_rejected" : "cheap_rejected",
      cheapScore: toScore(v.cheap, 0),
      expensiveScore: v.gate ? toScore(v.gate, 0) : null,
      heldoutScore: null,
      baselineDelta: v.verdict.delta,
      costUnits: 0,
      latencyMs: 0,
      failureClasses: [...v.verdict.reasons],
      reviewerVerdict: null,
      reviewerReasons: [],
      proposalId: best ? `proposal-${id}` : null,
      rollbackToken: best ? sha256(tune.before).slice(0, 16) : null,
      replaySetHash,
      scorerHash: SCORER_HASH,
      inputHash,
    };
  });
  for (const v of variants)
    yield* input.archive
      .appendRevision(v)
      .pipe(Effect.mapError(fail("Could not archive a variant.")));
  const proposals: TessRsiProposal[] =
    tune.bestIndex === null
      ? []
      : [
          proposalFor(
            variants[tune.bestIndex]!,
            tune.baseline.gate,
            tune.variants[tune.bestIndex]!.gate!,
            startedAt,
          ),
        ];
  const completedAt = DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis));
  const best = tune.bestIndex === null ? null : variants[tune.bestIndex]!;
  yield* input.ledger
    .append({
      type: "mind_cycle_completed",
      actor: "gate",
      payload: {
        cycleId,
        replaySetHash,
        inputHash,
        probes: tune.probes,
        variants: variants.map((v) => ({ id: v.id, status: v.status, delta: v.baselineDelta })),
        proposalId: best?.proposalId ?? null,
        ms: tune.ms,
      },
    })
    .pipe(Effect.mapError(fail("Could not record the cycle.")));
  const cycle: TessRsiCycleState = {
    id: cycleId,
    startedAt,
    completedAt,
    layer: "tess-memory",
    target: "mind-context-policy",
    variantsGenerated: variants.length,
    proposalsCreated: proposals.length,
    bestVariantId: best?.id ?? null,
    baselineScore: toScore(tune.baseline.gate, 0),
    bestScore: best?.expensiveScore ?? null,
    stoppedByKillSwitch: tune.stoppedByKillSwitch,
  };
  return { cycle, variants, proposals };
});

export function proposalFor(
  variant: TessRsiVariant,
  baseline: PolicyScore | null,
  gate: PolicyScore | null,
  createdAt: string,
): TessRsiProposal {
  return {
    id: variant.proposalId!,
    variantId: variant.id,
    layer: "tess-memory",
    target: "mind-context-policy",
    title: `Mind knobs: ${variant.mutationSummary}`,
    summary:
      baseline && gate
        ? `On held-back turns of your own: before ${describe(baseline)}; after ${describe(gate)}.`
        : `Scored ${variant.baselineDelta?.toFixed(1) ?? "?"} probes better on held-back turns of your own.`,
    evidence: [
      `seal ${variant.replaySetHash.slice(0, 12)}`,
      `scorer ${variant.scorerHash.slice(0, 12)}`,
      `gate delta ${variant.baselineDelta?.toFixed(2) ?? "?"} probes`,
    ],
    artifact: variant.artifact,
    status: "pending",
    requiresOwnerApproval: true,
    reviewerReasons: [],
    rollbackCommand: "Roll back from Settings, Tess, Self-improvement",
    createdAt,
    resolvedAt: null,
    approver: null,
  };
}
