import type { BrowserExtensionService } from "../browserExtension/BrowserExtensionService.ts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { makeTessExtensionTools } from "./TessExtensionTools.ts";

describe("TessExtensionTools", () => {
  it.effect("routes risky real-browser actions through the strongest confirmation gate", () =>
    Effect.sync(() => {
      const service = {} as BrowserExtensionService["Service"];
      const tools = makeTessExtensionTools(service);
      for (const name of ["user_browser_click", "user_browser_type"] as const) {
        const tool = tools.find((candidate) => candidate.name === name);
        expect(tool?.riskLevel).toBe("destructive");
        expect(tool?.confirmationAssurance).toBe("voiceFaceTouchId");
      }
    }),
  );
});
