import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";

import * as TessHomeService from "../home/TessHomeService.ts";
import { TessMindError, TessMindService } from "../mind/TessMindService.ts";
import * as TessRsiService from "./TessRsiService.ts";

const BEFORE = JSON.stringify({ contextPolicy: { v: 1 }, retrieval: { rrfK: 15 } });
const AFTER = JSON.stringify({ contextPolicy: { v: 1 }, retrieval: { rrfK: 8 } });
const modeScore = (hits: number) => ({ n: 30, hits, offThread: 3, bytes: 30 * 180 });

/** A mind whose settings are one string, so approve, staleness and rollback are observable. */
function stubMind() {
  const state = { current: BEFORE, tuned: 0 };
  const mind = {
    policyProbeIds: Effect.succeed(Array.from({ length: 80 }, (_, i) => `m${i}`)),
    tunePolicy: () =>
      Effect.sync(() => {
        state.tuned++;
        return {
          before: state.current,
          probes: { cheap: 30, gate: 30 },
          baseline: {
            cheap: { voice: modeScore(10), chat: modeScore(12) },
            gate: { voice: modeScore(10), chat: modeScore(12) },
          },
          variants: [
            {
              label: "sharper fusion",
              settings: AFTER,
              cheap: { voice: modeScore(12), chat: modeScore(13) },
              gate: { voice: modeScore(12), chat: modeScore(13) },
              verdict: { accepted: true, delta: 3, reasons: [] },
            },
          ],
          bestIndex: 0,
          stoppedByKillSwitch: false,
          ms: 5,
        };
      }),
    applyPolicy: (input: { expected: string; next: string }) =>
      state.current === input.expected
        ? Effect.sync(() => {
            state.current = input.next;
          })
        : Effect.fail(new TessMindError({ code: "conflict", detail: "changed" })),
  } as unknown as TessMindService["Service"];
  return { state, layer: Layer.succeed(TessMindService, mind) };
}

const buildAt = (root: string, mind: Layer.Layer<TessMindService>) =>
  Effect.gen(function* () {
    const layer = TessRsiService.layer(root).pipe(
      Layer.provide(mind),
      Layer.provideMerge(NodeServices.layer),
    );
    const context = yield* Layer.build(layer);
    return Context.get(context, TessRsiService.TessRsiService);
  });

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
  it.effect(
    "keeps each proposal on a home-repo branch, lands approval as one commit, and reverts it",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "tess-rsi-home-" });
        const homeLayer = Layer.effect(
          TessHomeService.TessHomeService,
          TessHomeService.make({ root: `${root}/Tess`, stateDir: `${root}/state` }),
        );
        const context = yield* Layer.build(
          TessRsiService.layer(`${root}/state`).pipe(
            Layer.provideMerge(homeLayer),
            Layer.provideMerge(NodeServices.layer),
          ),
        );
        const service = Context.get(context, TessRsiService.TessRsiService);
        const home = Context.get(context, TessHomeService.TessHomeService);

        const started = yield* service.startCycle({ maxVariants: 6 });
        const [first, second, third] = started.proposals;
        expect((yield* home.status).pendingProposals).toHaveLength(started.proposals.length);
        const commits = (yield* home.status).history.length;

        // Siblings from one cycle edit the same file; both approvals must land cleanly.
        yield* service.decideApproval({ proposalId: first!.id, approved: true });
        yield* service.decideApproval({ proposalId: second!.id, approved: true });
        yield* service.decideApproval({ proposalId: third!.id, approved: false });
        let status = yield* home.status;
        expect(status.history).toHaveLength(commits + 2);
        expect(status.history[1]).toMatchObject({ proposalId: first!.id, subject: first!.title });
        expect(status.pendingProposals).toEqual([]);

        yield* service.rollback({ proposalId: first!.id });
        status = yield* home.status;
        expect(status.history[0]!.revertOf).toBe(status.history[2]!.sha);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("runs a cycle, records owner approval, and rolls back the isolated overlay", () =>
    withService((service) =>
      Effect.gen(function* () {
        const started = yield* service.startCycle({ maxVariants: 6 });
        expect(started.variants).toHaveLength(6);
        expect(started.proposals).toHaveLength(3);
        expect(started.cycle.bestScore?.passRate).toBeGreaterThan(
          started.cycle.baselineScore!.passRate,
        );
        const proposal = started.proposals[0]!;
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

  it.effect(
    "tunes mind knobs through the sealed gate, applies only on approval, and rolls back after a restart",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "tess-rsi-mind-" });
        const mind = stubMind();
        const service = yield* buildAt(root, mind.layer);

        const started = yield* service.startCycle({ layer: "tess-memory" });
        expect(started.cycle.layer).toBe("tess-memory");
        expect(started.proposals).toHaveLength(1);
        const proposal = started.proposals[0]!;
        expect(proposal.artifact).toMatchObject({
          kind: "mind-policy",
          before: BEFORE,
          after: AFTER,
        });
        expect(mind.state.current).toBe(BEFORE);
        const sealed = yield* fs.readFileString(`${root}/tess/rsi/sealed/mind-probes-v1.json`);
        expect(sealed).not.toMatch(/text|rrfK/);

        // Settings edited by hand after the cycle make the proposal stale, not silently applied.
        mind.state.current = "edited";
        const stale = yield* Effect.result(
          service.decideApproval({ proposalId: proposal.id, approved: true }),
        );
        expect(Result.isFailure(stale) && stale.failure.code).toBe("stale_proposal");
        mind.state.current = BEFORE;

        yield* service.decideApproval({ proposalId: proposal.id, approved: true });
        expect(mind.state.current).toBe(AFTER);
        yield* service.setKillSwitch({ engaged: true, reason: "owner test" });

        const restarted = yield* buildAt(root, mind.layer);
        const page = yield* restarted.approvalPage();
        expect(page.killSwitchEngaged).toBe(true);
        expect(page.recentProposals.find((p) => p.id === proposal.id)?.status).toBe("applied");
        yield* restarted.rollback({ proposalId: proposal.id });
        expect(mind.state.current).toBe(BEFORE);
        const blocked = yield* Effect.result(restarted.startCycle({ layer: "tess-memory" }));
        expect(Result.isFailure(blocked)).toBe(true);
        expect(mind.state.tuned).toBe(1);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
