import { assert, expect, it } from "@effect/vitest";
import {
  BackgroundWorkspaceError,
  EnvironmentId,
  ProviderInstanceId,
  PreviewTabId,
  ThreadId,
  type BackgroundWorkspaceSnapshot,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as PreviewAutomationBroker from "../../mcp/PreviewAutomationBroker.ts";
import * as BackgroundWorkspaceService from "./BackgroundWorkspaceService.ts";
import * as TessWorkspaceNative from "./TessWorkspaceNative.ts";

const nativeStatus = {
  permissions: { screenRecording: "granted", accessibility: "granted" },
  display: {
    displayId: 77,
    width: 1440,
    height: 900,
    frame: { x: 2000, y: 0, width: 1440, height: 900 },
  },
  ownedPids: [],
};

const nativeSession = (actions?: {
  readonly act?: (
    action: Record<string, unknown>,
  ) => Effect.Effect<unknown, BackgroundWorkspaceError>;
}) => {
  const ownedPids: number[] = [];
  const windows: Record<string, unknown>[] = [];
  const invoke = actions?.act ?? (() => Effect.succeed({ ok: true }));
  return {
    status: () => Effect.succeed({ ...nativeStatus, ownedPids, windows }),
    capture: () =>
      Effect.succeed({
        image: { mimeType: "image/png" as const, data: "", width: 1, height: 1 },
      }),
    axTree: () => Effect.succeed({ tree: { ref: "0", role: "AXApplication" } }),
    act: (action: Record<string, unknown>) =>
      invoke(action).pipe(
        Effect.tap((result) =>
          Effect.sync(() => {
            if (typeof result !== "object" || result === null) return;
            const launch = result as { pid?: unknown; windows?: unknown };
            if (typeof launch.pid !== "number") return;
            if (!ownedPids.includes(launch.pid)) ownedPids.push(launch.pid);
            if (Array.isArray(launch.windows)) {
              windows.splice(
                0,
                windows.length,
                ...launch.windows.filter((window) => typeof window === "object" && window !== null),
              );
            }
          }),
        ),
      ),
    stop: () => Effect.void,
  } satisfies TessWorkspaceNative.TessWorkspaceNativeSession;
};

const layerWithNative = (native: TessWorkspaceNative.TessWorkspaceNative["Service"]) =>
  BackgroundWorkspaceService.layer.pipe(
    Layer.provide(Layer.succeed(TessWorkspaceNative.TessWorkspaceNative, native)),
    Layer.provide(Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({})),
  );

const startThen = <A>(
  use: (
    service: BackgroundWorkspaceService.BackgroundWorkspaceService["Service"],
    snapshot: BackgroundWorkspaceSnapshot,
  ) => Effect.Effect<A, BackgroundWorkspaceError>,
) =>
  Effect.gen(function* () {
    const service = yield* BackgroundWorkspaceService.BackgroundWorkspaceService;
    const snapshot = yield* service.start({ label: "Test workspace" });
    return yield* use(service, snapshot);
  });

it.layer(
  layerWithNative({
    available: true,
    start: () => Effect.succeed(nativeSession()),
    startRealScreen: () => Effect.succeed(nativeSession()),
  }),
)("BackgroundWorkspaceService lifecycle", (it) => {
  it.effect("starts, reports status, and stops a session", () =>
    startThen((service, snapshot) =>
      Effect.gen(function* () {
        assert.strictEqual(snapshot.state, "running");
        assert.strictEqual(snapshot.display?.displayId, 77);
        const status = yield* service.status({ sessionId: snapshot.id });
        assert.strictEqual(status.sessions.length, 1);
        const stopped = yield* service.stop({ sessionId: snapshot.id, panic: true });
        assert.strictEqual(stopped.state, "stopped");
        assert.strictEqual(stopped.stoppedReason, "Kill switch activated.");
        const afterStop = yield* service.status({});
        assert.strictEqual(afterStop.sessions.length, 0);
      }),
    ),
  );
});

it.layer(
  layerWithNative({
    available: true,
    start: () =>
      Effect.succeed(
        nativeSession({
          act: (action) =>
            action.kind === "launchApp"
              ? Effect.succeed({
                  pid: 501,
                  windows: [
                    {
                      windowId: 9,
                      pid: 501,
                      appName: "TextEdit",
                      title: "Untitled",
                      frame: { x: 2000, y: 0, width: 900, height: 700 },
                    },
                  ],
                })
              : Effect.succeed({ ok: true }),
        }),
      ),
    startRealScreen: () => Effect.succeed(nativeSession()),
  }),
)("BackgroundWorkspaceService boundaries", (it) => {
  it.effect("refuses apps outside the session allowlist and audits the refusal", () =>
    startThen((service, snapshot) =>
      Effect.gen(function* () {
        const exit = yield* Effect.exit(
          service.act({
            sessionId: snapshot.id,
            action: { _tag: "launchApp", bundleId: "com.example.NotAllowed" },
          }),
        );
        assert.isTrue(exit._tag === "Failure");
        const status = yield* service.status({ sessionId: snapshot.id });
        const entry = status.sessions[0]?.audit.at(-1);
        assert.strictEqual(entry?.status, "refused");
        assert.strictEqual(entry?.action, "launchApp");
      }),
    ),
  );

  it.effect("launches an allowlisted app then rejects actions for a foreign pid", () =>
    startThen((service, snapshot) =>
      Effect.gen(function* () {
        yield* service.act({
          sessionId: snapshot.id,
          action: { _tag: "launchApp", bundleId: "com.apple.TextEdit" },
        });
        const afterLaunch = yield* service.status({ sessionId: snapshot.id });
        assert.strictEqual(afterLaunch.sessions[0]?.windows[0]?.pid, 501);
        const exit = yield* Effect.exit(
          service.act({
            sessionId: snapshot.id,
            action: { _tag: "click", pid: 999, x: 2100, y: 100 },
          }),
        );
        assert.isTrue(exit._tag === "Failure");
        const afterRefusal = yield* service.status({ sessionId: snapshot.id });
        assert.strictEqual(afterRefusal.sessions[0]?.audit.at(-1)?.status, "refused");
      }),
    ),
  );

  it.effect("pause rejects later workspace actions until resume", () =>
    startThen((service, snapshot) =>
      Effect.gen(function* () {
        yield* service.act({ sessionId: snapshot.id, action: { _tag: "pause" } });
        const exit = yield* Effect.exit(
          service.act({
            sessionId: snapshot.id,
            action: { _tag: "type", pid: 501, text: "hello" },
          }),
        );
        assert.isTrue(exit._tag === "Failure");
        yield* service.act({ sessionId: snapshot.id, action: { _tag: "resume" } });
        const status = yield* service.status({ sessionId: snapshot.id });
        assert.strictEqual(status.sessions[0]?.state, "running");
      }),
    ),
  );
});

it.effect("uses an isolated hidden browser lease and refuses foreign browser tabs", () =>
  Effect.gen(function* () {
    const invocations: Array<{
      readonly operation: unknown;
      readonly input: unknown;
      readonly tabId: unknown;
    }> = [];
    const brokerLayer = Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({
      invoke: <A = unknown>(request: PreviewAutomationBroker.PreviewAutomationInvokeInput) => {
        invocations.push({
          operation: request.operation,
          input: request.input,
          tabId: request.tabId,
        });
        if (request.operation === "open" || request.operation === "navigate") {
          return Effect.succeed({
            available: true,
            visible: false,
            tabId: PreviewTabId.make("workspace-tab"),
            url: "https://example.com",
            title: "Example",
            loading: false,
          } as A);
        }
        return Effect.succeed({} as A);
      },
    });
    const layer = BackgroundWorkspaceService.layer.pipe(
      Layer.provide(
        Layer.succeed(TessWorkspaceNative.TessWorkspaceNative, {
          available: true,
          start: () => Effect.succeed(nativeSession()),
          startRealScreen: () => Effect.succeed(nativeSession()),
        }),
      ),
      Layer.provide(brokerLayer),
    );
    const scope: McpInvocationContext.McpInvocationScope = {
      environmentId: EnvironmentId.make("environment-1"),
      requestNamespace: "provider-session-1",
      thread: {
        threadId: ThreadId.make("thread-1"),
        providerSessionId: "provider-session-1",
        providerInstanceId: ProviderInstanceId.make("codex"),
      },
      client: undefined,
      capabilities: new Set(),
      issuedAt: 0,
    };
    const service = yield* BackgroundWorkspaceService.BackgroundWorkspaceService.pipe(
      Effect.provide(layer),
    );
    const started = yield* service
      .start({ browser: { url: "https://example.com" } })
      .pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, scope));
    expect(started.browserTabs).toEqual([
      { tabId: PreviewTabId.make("workspace-tab"), url: "https://example.com", title: "Example" },
    ]);
    expect(invocations[0]).toMatchObject({
      operation: "open",
      input: { url: "https://example.com", open: false, reuseExistingTab: false },
    });
    const foreign = yield* Effect.exit(
      service.act({
        sessionId: started.id,
        action: { _tag: "browserClick", tabId: PreviewTabId.make("foreign-tab"), x: 10, y: 10 },
      }),
    );
    expect(foreign._tag).toBe("Failure");
    expect(invocations).toHaveLength(1);
  }),
);
