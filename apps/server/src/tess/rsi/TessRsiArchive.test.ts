import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as TessRsiArchive from "./TessRsiArchive.ts";

const variant = {
  id: "variant-1",
  parentId: null,
  generation: 1,
  layer: "tess-tool-descriptions" as const,
  target: "starter-tool-descriptions",
  createdAt: "2026-12-03T00:00:00.000Z",
  artifact: {
    kind: "tool-description" as const,
    toolName: "get_current_time" as const,
    before: "before",
    after: "after",
  },
  mutationSummary: "test mutation",
  noveltyKey: "novel",
  status: "generated" as const,
  cheapScore: null,
  expensiveScore: null,
  heldoutScore: null,
  baselineDelta: null,
  costUnits: 1,
  latencyMs: 1,
  failureClasses: [],
  reviewerVerdict: null,
  reviewerReasons: [],
  proposalId: null,
  rollbackToken: null,
  replaySetHash: "replay",
  scorerHash: "scorer",
  inputHash: "input",
};

const withArchive = <A, E>(
  body: (fixture: {
    readonly archive: TessRsiArchive.TessRsiArchive["Service"];
    readonly fs: FileSystem.FileSystem;
    readonly archivePath: string;
  }) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "tess-rsi-archive-" });
    const archivePath = `${root}/variants.jsonl`;
    const layer = TessRsiArchive.layer(archivePath).pipe(Layer.provide(NodeServices.layer));
    const context = yield* Layer.build(layer);
    return yield* body({
      archive: Context.get(context, TessRsiArchive.TessRsiArchive),
      fs,
      archivePath,
    }).pipe(Effect.provide(context));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

describe("TessRsiArchive", () => {
  it.effect("keeps every revision append-only and returns the latest state", () =>
    withArchive(({ archive, fs, archivePath }) =>
      Effect.gen(function* () {
        yield* archive.appendRevision(variant);
        yield* archive.appendRevision({ ...variant, status: "expensive_rejected" as const });
        const rows = (yield* fs.readFileString(archivePath)).trim().split("\n");
        expect(rows).toHaveLength(2);
        expect((yield* archive.get("variant-1")).status).toBe("expensive_rejected");
        expect((yield* archive.list()).length).toBe(1);
      }),
    ),
  );

  it.effect("keeps losing variants visible instead of deleting them", () =>
    withArchive(({ archive }) =>
      Effect.gen(function* () {
        yield* archive.appendRevision({ ...variant, status: "expensive_rejected" as const });
        yield* archive.appendRevision({
          ...variant,
          id: "variant-2",
          status: "proposal_pending" as const,
        });
        expect((yield* archive.list()).map((entry) => entry.id)).toEqual([
          "variant-1",
          "variant-2",
        ]);
      }),
    ),
  );
});
