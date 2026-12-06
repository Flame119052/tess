import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as TessRsiLedger from "./TessRsiLedger.ts";

const withLedger = <A, E>(
  body: (fixture: {
    readonly ledger: TessRsiLedger.TessRsiLedger["Service"];
    readonly fs: FileSystem.FileSystem;
    readonly ledgerPath: string;
  }) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "tess-rsi-ledger-" });
    const ledgerPath = `${root}/ledger.jsonl`;
    const layer = TessRsiLedger.layer(ledgerPath).pipe(Layer.provide(NodeServices.layer));
    const context = yield* Layer.build(layer);
    return yield* body({
      ledger: Context.get(context, TessRsiLedger.TessRsiLedger),
      fs,
      ledgerPath,
    }).pipe(Effect.provide(context));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

describe("TessRsiLedger", () => {
  it.effect("appends hash-chained entries and verifies them", () =>
    withLedger(({ ledger }) =>
      Effect.gen(function* () {
        const first = yield* ledger.append({
          type: "cycle_started",
          actor: "system",
          payload: { cycleId: "cycle-1" },
        });
        const second = yield* ledger.append({
          type: "proposal_created",
          actor: "submitter",
          payload: { proposalId: "proposal-1" },
        });
        expect(first.sequence).toBe(1);
        expect(second.sequence).toBe(2);
        expect(second.previousHash).toBe(first.hash);
        expect((yield* ledger.entries()).length).toBe(2);
        expect(yield* ledger.verify()).toEqual({ valid: true, reason: null });
      }),
    ),
  );

  it.effect("detects rewritten history instead of trusting the log", () =>
    withLedger(({ ledger, fs, ledgerPath }) =>
      Effect.gen(function* () {
        yield* ledger.append({ type: "one", actor: "system", payload: { n: 1 } });
        yield* ledger.append({ type: "two", actor: "system", payload: { n: 2 } });
        const raw = yield* fs.readFileString(ledgerPath);
        const lines = raw.trim().split("\n");
        const first = JSON.parse(lines[0]!) as { payload: { n: number } };
        first.payload.n = 99;
        lines[0] = JSON.stringify(first);
        yield* fs.writeFileString(ledgerPath, `${lines.join("\n")}\n`);
        const verification = yield* ledger.verify();
        expect(verification.valid).toBe(false);
        expect(verification.reason).toContain("hash mismatch");
      }),
    ),
  );
});
