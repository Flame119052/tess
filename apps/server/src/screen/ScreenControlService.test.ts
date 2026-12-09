import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { ServerSettingsService } from "../serverSettings.ts";
import { TessWorkspaceNative } from "../workspace/background/TessWorkspaceNative.ts";
import {
  dropStaleMacAppInfoCacheEntries,
  ScreenControlService,
  layer,
  layerWithNative,
} from "./ScreenControlService.ts";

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

const makeNative = (
  calls: Array<unknown>,
  windows: typeof nativeStatus.windows = nativeStatus.windows,
) => {
  const session = {
    status: () => Effect.succeed({ ...nativeStatus, windows }),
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
      expect(acted.snapshot.audit[1]).toMatchObject({ action: "click", x: 100, y: 100 });
      expect(calls).toEqual([{ kind: "click", pid: 42, x: 100, y: 100 }]);
      const stopped = yield* service.stop({ sessionId: started.sessionId, panic: true });
      expect(stopped?.state).toBe("stopped");
      expect(stopped?.stopReason).toBe("panic");
      expect(yield* service.status({})).toBeNull();
    }).pipe(Effect.provide(layerWithNative(makeNative(calls))));
  }),
);

const controlLayer = (
  calls: Array<unknown>,
  blockedApps: Array<string>,
  windows: typeof nativeStatus.windows = nativeStatus.windows,
) =>
  layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        makeNative(calls, windows),
        ServerSettingsService.layerTest({ tessComputerUseBlockedApps: blockedApps }),
      ),
    ),
  );

it.effect("rejects blocked apps by name, case-insensitively", () =>
  Effect.gen(function* () {
    const calls: Array<unknown> = [];
    yield* Effect.gen(function* () {
      const service = yield* ScreenControlService;
      const started = yield* service.start({});
      const failure = yield* service
        .act({
          sessionId: started.sessionId,
          action: { kind: "click", pid: 42, x: 100, y: 100 },
        })
        .pipe(Effect.flip);
      expect(failure.reason).toBe("Tess is not allowed to control TextEdit.");
      expect(calls).toEqual([]);
    }).pipe(Effect.provide(controlLayer(calls, ["textedit"])));
  }),
);

it.effect("rejects blocked apps by bundle id, case-insensitively", () =>
  Effect.gen(function* () {
    const calls: Array<unknown> = [];
    const windows = nativeStatus.windows.map((window) => ({
      ...window,
      bundleId: "com.apple.TextEdit",
    }));
    yield* Effect.gen(function* () {
      const service = yield* ScreenControlService;
      const started = yield* service.start({});
      const failure = yield* service
        .act({
          sessionId: started.sessionId,
          action: { kind: "type", pid: 42, text: "hello" },
        })
        .pipe(Effect.flip);
      expect(failure.reason).toBe("Tess is not allowed to control TextEdit.");
      expect(calls).toEqual([]);
    }).pipe(Effect.provide(controlLayer(calls, ["COM.APPLE.TEXTEDIT"], windows)));
  }),
);

it.effect("allows apps outside the blocked list", () =>
  Effect.gen(function* () {
    const calls: Array<unknown> = [];
    yield* Effect.gen(function* () {
      const service = yield* ScreenControlService;
      const started = yield* service.start({});
      yield* service.act({
        sessionId: started.sessionId,
        action: { kind: "click", pid: 42, x: 100, y: 100 },
      });
      expect(calls).toEqual([{ kind: "click", pid: 42, x: 100, y: 100 }]);
    }).pipe(Effect.provide(controlLayer(calls, ["1Password"])));
  }),
);

it.effect("rejects capture for a blocked window", () =>
  Effect.gen(function* () {
    const calls: Array<unknown> = [];
    yield* Effect.gen(function* () {
      const service = yield* ScreenControlService;
      const started = yield* service.start({});
      const failure = yield* service
        .act({
          sessionId: started.sessionId,
          action: { kind: "capture", windowId: 7 },
        })
        .pipe(Effect.flip);
      expect(failure.reason).toBe("Tess is not allowed to control TextEdit.");
      expect(calls).toEqual([]);
    }).pipe(Effect.provide(controlLayer(calls, ["TextEdit"])));
  }),
);

it.effect("refuses a targeted action when the target app cannot be resolved", () =>
  Effect.gen(function* () {
    const calls: Array<unknown> = [];
    yield* Effect.gen(function* () {
      const service = yield* ScreenControlService;
      const started = yield* service.start({});
      const failure = yield* service
        .act({
          sessionId: started.sessionId,
          action: { kind: "capture", windowId: 999 },
        })
        .pipe(Effect.flip);
      expect(failure.reason).toBe("Tess couldn't tell which app this is, so she won't control it.");
    }).pipe(Effect.provide(controlLayer(calls, ["TextEdit"])));
  }),
);

it.effect("refuses a full-screen capture when a blocked app is visible", () =>
  Effect.gen(function* () {
    const calls: Array<unknown> = [];
    yield* Effect.gen(function* () {
      const service = yield* ScreenControlService;
      const started = yield* service.start({});
      const failure = yield* service
        .act({
          sessionId: started.sessionId,
          action: { kind: "capture" },
        })
        .pipe(Effect.flip);
      expect(failure.reason).toBe("Tess is not allowed to control TextEdit.");
    }).pipe(Effect.provide(controlLayer(calls, ["TextEdit"])));
  }),
);

it.effect("drops cached app information when a pid leaves the window list", () =>
  Effect.sync(() => {
    const cache = new Map([
      [42, { appName: "TextEdit", bundleId: "com.apple.TextEdit" }],
      [43, { appName: "Reused", bundleId: "example.reused" }],
    ]);
    dropStaleMacAppInfoCacheEntries(cache, nativeStatus.windows);
    expect([...cache.keys()]).toEqual([42]);
  }),
);
