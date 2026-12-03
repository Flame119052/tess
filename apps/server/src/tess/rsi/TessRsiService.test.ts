import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";

import * as TessRsiService from "./TessRsiService.ts";

const withService = <A, E>(
  body: (service: TessRsiService.TessRsiService["Service"]) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "tess-rsi-service-" });
    const layer = TessRsiService.layer(root).pipe(Layer.provideMerge(NodeServices.layer));
    const context = yield* Layer.build(layer);
    const service = Context.get(context, TessRsiService.TessRsiService);
    return yield* body(service).pipe(Effect.provide(context));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

describe("TessRsiService", () => {
  it.effect("runs a cycle, records owner approval, and rolls back the isolated overlay", () =>
    withService((service) =>
      Effect.gen(function* () {
        const started = yield* service.startCycle({ maxVariants: 6 });
        expect(started.variants).toHaveLength(6);
        expect(started.proposals).toHaveLength(3);
        expect(started.cycle.bestScore?.passRate).toBeGreaterThan(
          started.cycle.baselineScore.passRate,
        );
        const proposal = started.proposals[0];
        expect(proposal.status).toBe("pending");

        const approved = yield* service.decideApproval({ proposalId: proposal.id, approved: true });
        expect(approved.proposal.status).toBe("applied");
        const rolledBack = yield* service.rollback({ proposalId: proposal.id });
        expect(rolledBack.proposal.status).toBe("rolled_back");
        expect(rolledBack.restoredArtifact.after).toBe(proposal.artifact.before);

        const page = yield* service.approvalPage();
        expect(page.killSwitchEngaged).toBe(false);
        expect(page.recentCycles[0]?.id).toBe(started.cycle.id);
        expect(page.capabilities.length).toBeGreaterThanOrEqual(7);
        const status = yield* service.status();
        expect(status.archiveSize).toBeGreaterThanOrEqual(6);
      }),
    ),
  );

  it.effect("blocks new cycles when the owner engages the kill switch", () =>
    withService((service) =>
      Effect.gen(function* () {
        yield* service.setKillSwitch({ engaged: true, reason: "owner test" });
        const result = yield* Effect.result(service.startCycle({ maxVariants: 1 }));
        expect(Result.isFailure(result)).toBe(true);
        const status = yield* service.status();
        expect(status.killSwitchEngaged).toBe(true);
      }),
    ),
  );
});
