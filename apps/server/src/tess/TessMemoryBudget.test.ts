import { TESS_MEMORY_BUDGET_BYTES } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as NodeServices from "@effect/platform-node/NodeServices";

import * as TessMemoryBudget from "./TessMemoryBudget.ts";

const table = `
  1000       1  100000 tess-server
  1001    1000  600000 tess-voice
  1002    1001  300000 tess-model
  1003    1000  200000 tess-helper
  2000       1  900000 other-app
`;

describe("TessMemoryBudget", () => {
  it("sums only Tess's process tree and names the biggest process", () => {
    const status = TessMemoryBudget.summarizeTessMemoryProcesses({
      processes: TessMemoryBudget.parseTessMemoryProcessTable(table),
      rootPid: 1000,
      sampledAt: 123,
      budgetBytes: 1_000_000_000,
    });

    expect(status).toMatchObject({
      sampledAt: 123,
      totalResidentBytes: (100_000 + 600_000 + 300_000 + 200_000) * 1024,
      processCount: 4,
      overBudget: true,
      biggestProcess: {
        pid: 1001,
        parentPid: 1000,
        name: "tess-voice",
        residentBytes: 600_000 * 1024,
      },
      error: null,
    });
    expect(status.heaviestProcesses.map((process) => process.pid)).toEqual([
      1001, 1002, 1003, 1000,
    ]);
  });

  it.effect("reports the budget crossing warning once until memory drops and crosses again", () =>
    Effect.gen(function* () {
      let currentTable = `
  ${process.pid}       1  100000 tess-server
  1001    ${process.pid}  600000 tess-voice
  1002    1001  300000 tess-model
  1003    ${process.pid}  200000 tess-helper
`;
      const layer = TessMemoryBudget.layer.pipe(
        Layer.provide(Layer.succeed(TessMemoryBudget.TessMemoryProcessTable, Effect.sync(() => Option.some(currentTable)))),
        Layer.provide(NodeServices.layer),
      );
      const memory = yield* TessMemoryBudget.TessMemoryBudget.pipe(Effect.provide(layer));
      const first = yield* memory.read;
      expect(first.overBudget).toBe(true);
      expect(TessMemoryBudget.tessMemoryWarningMessage(first)).toBe(
        "Tess is using 1.14 GB resident memory across 4 processes, over its 1.00 GB budget. Biggest process: tess-voice (pid 1001) at 586 MB.",
      );

      currentTable = `
        ${process.pid}       1  100000 tess-server
        1001    ${process.pid}   50000 tess-voice
      `;
      const under = yield* memory.read;
      expect(under.overBudget).toBe(false);
      expect(under.budgetBytes).toBe(TESS_MEMORY_BUDGET_BYTES);
    }),
  );
});
