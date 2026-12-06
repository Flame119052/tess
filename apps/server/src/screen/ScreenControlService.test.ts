import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { TessWorkspaceNative } from "../workspace/background/TessWorkspaceNative.ts";
import { ScreenControlService, layerWithNative } from "./ScreenControlService.ts";

const nativeStatus = {
  permissions: { screenRecording: "granted", accessibility: "granted" },
  display: null,
  ownedPids: [],
  windows: [
    {
      windowId: 7,
      pid: 42,
      appName: "TextEdit",
      title: "Notes",
      frame: { x: 10, y: 20, width: 500, height: 400 },
    },
  ],
};

const makeNative = (calls: Array<unknown>) => {
  const session = {
    status: () => Effect.succeed(nativeStatus),
    capture: () =>
      Effect.succeed({ image: { mimeType: "image/png" as const, data: "", width: 1, height: 1 } }),
    axTree: () => Effect.succeed({ tree: { ref: "0" } }),
    act: (action: Record<string, unknown>) => {
      calls.push(action);
      return Effect.succeed({ ok: true });
    },
    stop: () => Effect.void,
  };
  return Layer.succeed(TessWorkspaceNative, {
    available: true,
    start: () => Effect.succeed(session),
    startRealScreen: () => Effect.succeed(session),
  });
};

it.effect("starts, inspects, acts, audits, and stops a real-screen session", () =>
  Effect.gen(function* () {
    const calls: Array<unknown> = [];
    yield* Effect.gen(function* () {
      const service = yield* ScreenControlService;
      const started = yield* service.start({});
      expect(started.state).toBe("active");
      expect(started.windows[0]?.appName).toBe("TextEdit");
      const acted = yield* service.act({
        sessionId: started.sessionId,
        action: { kind: "click", pid: 42, x: 100, y: 100 },
      });
      expect(acted.snapshot.audit.map((entry) => entry.action)).toEqual(["start", "click"]);
      expect(calls).toEqual([{ kind: "click", pid: 42, x: 100, y: 100 }]);
      const stopped = yield* service.stop({ sessionId: started.sessionId, panic: true });
      expect(stopped?.state).toBe("stopped");
      expect(stopped?.stopReason).toBe("panic");
      expect(yield* service.status({})).toBeNull();
    }).pipe(Effect.provide(layerWithNative(makeNative(calls))));
  }),
);
