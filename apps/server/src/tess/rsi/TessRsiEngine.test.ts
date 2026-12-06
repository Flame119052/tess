import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as TessRsiArchive from "./TessRsiArchive.ts";
import * as TessRsiEngine from "./TessRsiEngine.ts";
import * as TessRsiLedger from "./TessRsiLedger.ts";
import * as TessRsiSealedEvalStore from "./TessRsiSealedEvalStore.ts";

const withEngine = <A, E>(
  body: (fixture: {
    readonly engine: TessRsiEngine.TessRsiEngine["Service"];
    readonly archive: TessRsiArchive.TessRsiArchive["Service"];
    readonly ledger: TessRsiLedger.TessRsiLedger["Service"];
    readonly fs: FileSystem.FileSystem;
  }) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "tess-rsi-engine-" });
    const layer = TessRsiEngine.layer.pipe(
      Layer.provideMerge(TessRsiSealedEvalStore.layer(`${root}/sealed`)),
      Layer.provideMerge(TessRsiArchive.layer(`${root}/archive.jsonl`)),
      Layer.provideMerge(TessRsiLedger.layer(`${root}/ledger.jsonl`)),
      Layer.provideMerge(NodeServices.layer),
    );
    const context = yield* Layer.build(layer);
    return yield* body({
      engine: Context.get(context, TessRsiEngine.TessRsiEngine),
      archive: Context.get(context, TessRsiArchive.TessRsiArchive),
      ledger: Context.get(context, TessRsiLedger.TessRsiLedger),
      fs,
    }).pipe(Effect.provide(context));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

describe("TessRsiEngine", () => {
  it.effect(
    "runs generate, cheap eval, expensive eval, review, and submit as an archived population",
    () =>
      withEngine(({ engine, archive, ledger }) =>
        Effect.gen(function* () {
          const result = yield* engine.runCycle({
            maxVariants: 6,
            startedAt: "2026-12-03T20:00:00.000Z",
          });
          expect(result.variants).toHaveLength(6);
          expect(result.proposals).toHaveLength(3);
          expect(result.cycle.variantsGenerated).toBe(6);
          expect(result.cycle.proposalsCreated).toBe(3);
          expect(result.baselineScore.passedCases).toBe(22);
          expect(result.baselineScore.totalCases).toBe(31);
          for (const proposal of result.proposals) {
            expect(proposal.status).toBe("pending");
            expect(proposal.requiresOwnerApproval).toBe(true);
            expect(proposal.evidence[0]).toContain("71.0% -> 80.6%");
          }
          expect(result.cycle.bestScore?.passedCases).toBe(25);
          expect(result.cycle.bestScore?.totalCases).toBe(31);
          const statuses = result.variants.map((variant) => variant.status);
          expect(statuses.filter((status) => status === "proposal_pending")).toHaveLength(3);
          expect(
            statuses.filter(
              (status) => status === "expensive_rejected" || status === "cheap_rejected",
            ),
          ).toHaveLength(3);

          const archived = yield* archive.list();
          expect(archived).toHaveLength(6);
          expect(
            archived.filter(
              (variant) =>
                variant.status === "expensive_rejected" || variant.status === "cheap_rejected",
            ),
          ).toHaveLength(3);
          expect(yield* ledger.verify()).toEqual({ valid: true, reason: null });
        }),
      ),
  );

  it.effect("stops before generation when the kill switch is engaged", () =>
    withEngine(({ engine }) =>
      Effect.gen(function* () {
        const result = yield* engine.runCycle({
          maxVariants: 6,
          startedAt: "2026-12-03T20:00:00.000Z",
          killSwitchEngaged: () => true,
        });
        expect(result.cycle.stoppedByKillSwitch).toBe(true);
        expect(result.variants).toHaveLength(0);
        expect(result.proposals).toHaveLength(0);
      }),
    ),
  );
});
