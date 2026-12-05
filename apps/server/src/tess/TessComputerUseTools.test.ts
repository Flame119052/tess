import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import type { ComputerUseService } from "../computerUse/ComputerUseService.ts";
import { makeTessComputerUseTools } from "./TessComputerUseTools.ts";

describe("TessComputerUseTools", () => {
  it.effect("requires destructive confirmation before starting computer control", () =>
    Effect.sync(() => {
      const service = {} as ComputerUseService["Service"];
      const tool = makeTessComputerUseTools(service).find(
        (candidate) => candidate.name === "computer_route",
      );
      expect(tool?.riskLevel).toBe("destructive");
      expect(tool?.describeConfirmation?.({})).toContain("real screen or signed-in browser");
    }),
  );

  it.effect("reports partially failed emergency stops instead of claiming success", () => {
    const service = {
      route: () => Effect.die(new Error("unused")),
      status: () => Effect.die(new Error("unused")),
      stopAll: () =>
        Effect.succeed({
          stopped: [],
          errors: [{ mode: "pairedBrowser" as const, targetId: "ext-session", message: "offline" }],
          stoppedAt: "2026-01-01T00:00:00.000Z",
        }),
      answerDelegation: () => Effect.die(new Error("unused")),
      events: Stream.empty,
    } satisfies ComputerUseService["Service"];
    return Effect.gen(function* () {
      const tool = makeTessComputerUseTools(service).find(
        (candidate) => candidate.name === "computer_stop_all",
      );
      expect(tool).toBeDefined();
      const result = yield* tool!.execute(
        {},
        {
          sessionId: "session",
          turnId: "turn",
          callId: "call",
        },
      );
      const output = JSON.parse(result.output) as { readonly say?: string };
      expect(output.say).toContain("did not stop cleanly");
      expect(output.say).not.toBe("I stopped all computer control.");
    });
  });
});
