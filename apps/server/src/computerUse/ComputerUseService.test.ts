import type {
  BackgroundWorkspaceSnapshot,
  BrowserExtensionSession,
  ScreenControlSnapshot,
} from "@t3tools/contracts";
import { BrowserExtensionError } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { BrowserExtensionService } from "../browserExtension/BrowserExtensionService.ts";
import { ScreenControlService } from "../screen/ScreenControlService.ts";
import { TessBrowserService } from "../tess/TessBrowserService.ts";
import { TessWorkerService, toTessWorkerView } from "../tess/TessWorkerService.ts";
import type { WorkerRecord } from "../tess/workers/WorkerCoordinator.ts";
import { BackgroundWorkspaceService } from "../workspace/background/BackgroundWorkspaceService.ts";
import { ComputerUseService, layer } from "./ComputerUseService.ts";

const at = "2026-01-01T00:00:00.000Z";

const extensionSession = (state: BrowserExtensionSession["state"]): BrowserExtensionSession => ({
  sessionId: "ext-session" as BrowserExtensionSession["sessionId"],
  browserId: "browser" as BrowserExtensionSession["browserId"],
  state,
  createdAt: at,
  updatedAt: at,
  allowedOrigins: ["github.com" as BrowserExtensionSession["allowedOrigins"][number]],
  tabs: [
    {
      tabId: 1,
      url: "https://github.com/",
      title: "GitHub",
      sharedByUser: false,
    },
  ],
  audit: [],
  lastError: null,
});

const workspaceSnapshot = (
  state: BackgroundWorkspaceSnapshot["state"],
): BackgroundWorkspaceSnapshot => ({
  id: "workspace-session" as BackgroundWorkspaceSnapshot["id"],
  threadId: null,
  label: "Hidden work" as BackgroundWorkspaceSnapshot["label"],
  state,
  createdAt: at,
  updatedAt: at,
  nativeAvailable: true,
  degraded: false,
  diagnostics: [],
  permissions: { screenRecording: "granted", accessibility: "granted" },
  display: {
    displayId: 1,
    frame: { x: 0, y: 0, width: 1440, height: 900 },
    width: 1440,
    height: 900,
  },
  windows: [],
  browserTabs: [],
  audit: [],
});

const screenSnapshot = (state: ScreenControlSnapshot["state"]): ScreenControlSnapshot => ({
  sessionId: "screen-session" as ScreenControlSnapshot["sessionId"],
  state,
  createdAt: at,
  updatedAt: at,
  available: true,
  permissions: { screenRecording: "granted", accessibility: "granted" },
  windows: [],
  audit: [],
  lastError: null,
});

const browserState = (running: boolean) => ({
  running,
  mode: "headless" as const,
  pid: running ? 123 : null,
  activeTabId: running ? "tab" : null,
  tabs: running ? [{ id: "tab", url: "https://example.com", title: "Example", active: true }] : [],
  lastAction: null,
  lastActionAt: null,
  lastError: null,
});

const delegatedWorkerRecord = (): WorkerRecord => ({
  phase: "running",
  summary: null,
  blocker: null,
  filesChanged: [],
  handle: "worker-1",
  environmentId: null,
  machine: "the iMac",
  threadId: "thread-1",
  projectId: "project-1",
  repoKey: "t3code",
  spokenProject: "T3 Code",
  title: "Fix the flaky checkout tests",
  task: "Fix the flaky checkout tests",
  origin: "tess",
  link: null,
  startedAt: 0,
  updatedAt: 1,
});

const clarificationCandidate = () => ({
  repoKey: "t3code",
  spokenName: "T3 Code",
  projects: [
    {
      key: "local:t3code",
      environmentId: null,
      projectId: "project-1",
      title: "T3 Code",
      spokenName: "T3 Code",
      workspaceRoot: "/tmp/t3code",
      repoKey: "t3code",
      repoSlug: "Flame119052/t3code",
      aliases: ["t3 code"],
      keywords: [],
    },
  ],
  confidence: 0.8,
  evidence: [
    { kind: "explicit_mention" as const, detail: "explicit mention of T3 Code", weight: 0.95 },
  ],
});

const fixture = (
  input: {
    readonly privateRunning?: boolean;
    readonly extensionActive?: boolean;
    readonly workspaceActive?: boolean;
    readonly screenActive?: boolean;
    readonly extensionStopFails?: boolean;
    readonly workerClarifies?: boolean;
  } = {},
) => {
  const calls = {
    browserOpens: [] as Array<unknown>,
    closeBrowser: 0,
    extensionOpens: [] as Array<unknown>,
    extensionStops: [] as Array<unknown>,
    extensionRevocations: [] as Array<unknown>,
    workspaceStarts: [] as Array<unknown>,
    workspaceStops: [] as Array<unknown>,
    screenStarts: [] as Array<unknown>,
    screenStops: [] as Array<unknown>,
    workerStarts: [] as Array<unknown>,
    workerStops: [] as Array<unknown>,
  };
  let privateRunning = input.privateRunning === true;
  let extensionActive = input.extensionActive === true;
  let workspaceActive = input.workspaceActive === true;
  let screenActive = input.screenActive === true;
  let delegatedWorkerActive = false;
  const privateBrowser = TessBrowserService.of({
    browserState: Effect.sync(() => browserState(privateRunning)),
    excalidrawState: Effect.succeed({
      active: false,
      target: null,
      localUrl: null,
      title: null,
      theme: null,
      nodeCount: 0,
      linkCount: 0,
      revision: 0,
      fallbackReason: null,
      lastExportPaths: null,
      updatedAt: null,
      lastError: null,
    }),
    events: Stream.empty,
    executeBrowser: (command) => {
      calls.browserOpens.push(command);
      return Effect.succeed({ ok: true });
    },
    executeExcalidraw: () => Effect.succeed({ ok: true }),
    closeBrowser: Effect.sync(() => {
      calls.closeBrowser += 1;
      privateRunning = false;
      return { closed: true };
    }),
    closeExcalidraw: Effect.succeed({ closed: true }),
  });
  const pairedBrowser = BrowserExtensionService.of({
    pairStart: () => Effect.die(new Error("unused")),
    status: Effect.sync(() => ({
      relayPort: 1,
      browsers: [],
      sessions: extensionActive ? [extensionSession("active")] : [],
      sharedTabs: [],
    })),
    unpair: () => Effect.die(new Error("unused")),
    open: (openInput) => {
      calls.extensionOpens.push(openInput);
      return Effect.succeed(extensionSession("active"));
    },
    act: () => Effect.die(new Error("unused")),
    stop: (stopInput) => {
      calls.extensionStops.push(stopInput);
      if (input.extensionStopFails === true) {
        return Effect.fail(
          new BrowserExtensionError({ operation: "stop", reason: "browser did not answer" }),
        );
      }
      extensionActive = false;
      return Effect.succeed(extensionSession("stopped"));
    },
    revokeSharedTabs: (revokeInput) => {
      calls.extensionRevocations.push(revokeInput);
      return Effect.succeed({ removed: 1 });
    },
    events: Stream.empty,
  });
  const backgroundWorkspace = BackgroundWorkspaceService.of({
    start: (startInput) => {
      calls.workspaceStarts.push(startInput);
      return Effect.succeed(workspaceSnapshot("running"));
    },
    status: () =>
      Effect.succeed({
        sessions: workspaceActive ? [workspaceSnapshot("running")] : [],
      }),
    snapshot: () => Effect.die(new Error("unused")),
    act: () => Effect.die(new Error("unused")),
    stop: (stopInput) => {
      calls.workspaceStops.push(stopInput);
      workspaceActive = false;
      return Effect.succeed(workspaceSnapshot("stopped"));
    },
    events: Stream.empty,
  });
  const realScreen = ScreenControlService.of({
    start: (startInput) => {
      calls.screenStarts.push(startInput);
      return Effect.succeed(screenSnapshot("active"));
    },
    status: () => Effect.sync(() => (screenActive ? screenSnapshot("active") : null)),
    act: () => Effect.die(new Error("unused")),
    stop: (stopInput) => {
      calls.screenStops.push(stopInput);
      screenActive = false;
      return Effect.succeed(screenSnapshot("stopped"));
    },
    events: Stream.empty,
  });

  const workers = TessWorkerService.of({
    state: Effect.sync(() => ({
      workers: delegatedWorkerActive ? [toTessWorkerView(delegatedWorkerRecord())] : [],
      unreachableMachines: [],
      pendingAnnouncements: [],
    })),
    events: Stream.empty,
    refresh: Effect.succeed([]),
    pickRepo: () => Effect.die(new Error("unused")),
    startWorker: (startInput) => {
      calls.workerStarts.push(startInput);
      if (input.workerClarifies === true && startInput.repo === undefined) {
        return Effect.succeed({
          type: "clarification" as const,
          question: "Which project should I do this in?",
          candidates: [clarificationCandidate()],
        });
      }
      delegatedWorkerActive = true;
      return Effect.succeed({
        type: "started" as const,
        worker: delegatedWorkerRecord(),
        evidence: ["explicit mention of T3 Code"],
      });
    },
    readWorker: () => Effect.die(new Error("unused")),
    messageWorker: () => Effect.die(new Error("unused")),
    stopWorker: (ref, reason) => {
      calls.workerStops.push({ ref, reason });
      delegatedWorkerActive = false;
      return Effect.succeed({
        worker: delegatedWorkerRecord(),
        result: { threadId: "thread-1", runId: "run-1", status: "interrupt_requested" as const },
      });
    },
    resolveWorker: () => Effect.die(new Error("unused")),
    setQuietHours: () => Effect.void,
  });

  const testLayer = layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(TessBrowserService, privateBrowser),
        Layer.succeed(BrowserExtensionService, pairedBrowser),
        Layer.succeed(BackgroundWorkspaceService, backgroundWorkspace),
        Layer.succeed(ScreenControlService, realScreen),
        Layer.succeed(TessWorkerService, workers),
      ),
    ),
  );
  return { calls, testLayer };
};

it.effect("routes tasks to the safest matching computer-control surface", () => {
  const { calls, testLayer } = fixture();
  return Effect.gen(function* () {
    const service = yield* ComputerUseService;
    const screen = yield* service.route({ task: "Use my screen and move the mouse" });
    expect(screen.mode).toBe("realScreen");
    expect(calls.screenStarts).toHaveLength(1);

    const paired = yield* service.route({
      task: "Use my logged-in browser to open GitHub",
      url: "https://github.com/notifications",
    });
    expect(paired.mode).toBe("pairedBrowser");
    expect(calls.extensionOpens[0]).toMatchObject({
      url: "https://github.com/notifications",
      allowedOrigins: ["github.com"],
    });

    const privateRoute = yield* service.route({
      task: "Open the public documentation",
      url: "https://example.com/docs",
    });
    expect(privateRoute.mode).toBe("privateBrowser");
    expect(calls.browserOpens[0]).toMatchObject({
      action: "open",
      url: "https://example.com/docs",
    });

    const hidden = yield* service.route({
      task: "Arrange this test application in the background",
    });
    expect(hidden.mode).toBe("backgroundWorkspace");
    expect(calls.workspaceStarts.length).toBeGreaterThan(0);

    const negatedScreen = yield* service.route({
      task: "Don't move the mouse or touch my screen; arrange this test application in the background",
    });
    expect(negatedScreen.mode).toBe("backgroundWorkspace");
    expect(calls.screenStarts).toHaveLength(1);

    const negatedPairedBrowser = yield* service.route({
      task: "Do not use my browser or my tabs; arrange this test application in the background",
    });
    expect(negatedPairedBrowser.mode).toBe("backgroundWorkspace");
    expect(calls.extensionOpens).toHaveLength(1);

    const preparationWorkspaceCount = calls.workspaceStarts.length;

    const delegated = yield* service.route({
      task: "Fix the flaky checkout tests in the background",
    });
    expect(delegated.mode).toBe("delegatedAgent");
    expect(delegated.reason).toContain("real background work");
    expect(delegated.delegation?._tag).toBe("started");
    expect(calls.workerStarts[0]).toMatchObject({
      task: "Fix the flaky checkout tests in the background",
    });
    expect(calls.workspaceStarts).toHaveLength(preparationWorkspaceCount);

    const explicitWorkspaceWork = yield* service.route({
      task: "Run the test suite and fix every failure",
      preferredMode: "backgroundWorkspace",
    });
    expect(explicitWorkspaceWork.mode).toBe("delegatedAgent");
    expect(calls.workspaceStarts).toHaveLength(preparationWorkspaceCount);
    expect(calls.workerStarts).toHaveLength(2);

    const backgroundWebWork = yield* service.route({
      task: "In the background, use the documentation and implement the checkout fix",
      url: "https://example.com/docs",
    });
    expect(backgroundWebWork.mode).toBe("delegatedAgent");
    expect(backgroundWebWork.reason).toContain("real background work");
    expect(calls.browserOpens).toHaveLength(1);
    expect(calls.workerStarts).toHaveLength(3);

    const explicitPrivateBackgroundWork = yield* service.route({
      task: "Implement the checkout fix in the background",
      preferredMode: "privateBrowser",
      url: "https://example.com/docs",
    });
    expect(explicitPrivateBackgroundWork.mode).toBe("delegatedAgent");
    expect(calls.browserOpens).toHaveLength(1);
    expect(calls.workerStarts).toHaveLength(4);

    const foregroundWork = yield* service.route({
      task: "Use my screen to fix the form in front of me",
    });
    expect(foregroundWork.mode).toBe("realScreen");
    expect(calls.screenStarts).toHaveLength(2);

    const privatePairedBrowser = yield* Effect.exit(
      service.route({
        task: "Use my logged-in browser to open the local admin page",
        url: "http://127.0.0.1:3000/admin",
      }),
    );
    expect(Exit.isFailure(privatePairedBrowser)).toBe(true);
    expect(calls.extensionOpens).toHaveLength(1);
  }).pipe(Effect.provide(testLayer), Effect.scoped);
});

it.effect("one kill switch stops every active computer-control surface", () => {
  const { calls, testLayer } = fixture({
    privateRunning: true,
    extensionActive: true,
    workspaceActive: true,
    screenActive: true,
  });
  return Effect.gen(function* () {
    const service = yield* ComputerUseService;
    const result = yield* service.stopAll({ reason: "test kill switch" });
    expect(result.errors).toEqual([]);
    expect(result.stopped.map((item) => item.mode).sort()).toEqual([
      "backgroundWorkspace",
      "pairedBrowser",
      "privateBrowser",
      "realScreen",
    ]);
    expect(calls.closeBrowser).toBe(1);
    expect(calls.extensionStops[0]).toMatchObject({
      sessionId: "ext-session",
      reason: "test kill switch",
    });
    expect(calls.extensionRevocations).toHaveLength(1);
    expect(calls.workspaceStops[0]).toEqual({ sessionId: "workspace-session", panic: true });
    expect(calls.screenStops[0]).toMatchObject({ sessionId: "screen-session", panic: true });
    const status = yield* service.status({});
    expect(status.targets).toEqual([]);
  }).pipe(Effect.provide(testLayer), Effect.scoped);
});

it.effect("the kill switch keeps stopping other surfaces when one backend fails", () => {
  const { calls, testLayer } = fixture({
    privateRunning: true,
    extensionActive: true,
    workspaceActive: true,
    screenActive: true,
    extensionStopFails: true,
  });
  return Effect.gen(function* () {
    const service = yield* ComputerUseService;
    const result = yield* service.stopAll({ reason: "test kill switch" });
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toMatchObject({ mode: "pairedBrowser", targetId: "ext-session" });
    expect(result.stopped.map((item) => item.mode).sort()).toEqual([
      "backgroundWorkspace",
      "privateBrowser",
      "realScreen",
    ]);
    expect(calls.closeBrowser).toBe(1);
    expect(calls.workspaceStops).toHaveLength(1);
    expect(calls.screenStops).toHaveLength(1);
  }).pipe(Effect.provide(testLayer), Effect.scoped);
});

it.effect("answers a delegation clarification through the shared service method", () => {
  const { calls, testLayer } = fixture({ workerClarifies: true });
  return Effect.gen(function* () {
    const service = yield* ComputerUseService;
    const routed = yield* service.route({ task: "Implement the checkout fix in the background" });
    expect(routed.delegation?._tag).toBe("clarification");
    expect(
      routed.delegation?._tag === "clarification" ? routed.delegation.candidates : [],
    ).toHaveLength(1);

    const answered = yield* service.answerDelegation({ answer: "T3 Code" });
    expect(answered.delegation?._tag).toBe("started");
    expect(calls.workerStarts).toHaveLength(2);
    expect(calls.workerStarts[1]).toMatchObject({
      task: "Implement the checkout fix in the background",
      repo: "T3 Code",
    });
    expect(String((calls.workerStarts[1] as { request?: string }).request)).toContain(
      "project clarification: T3 Code",
    );
  }).pipe(Effect.provide(testLayer), Effect.scoped);
});

it.effect("the kill switch stops a delegated agent started through computer use", () => {
  const { calls, testLayer } = fixture();
  return Effect.gen(function* () {
    const service = yield* ComputerUseService;
    const routed = yield* service.route({ task: "Implement the checkout fix in the background" });
    expect(routed.mode).toBe("delegatedAgent");
    expect((yield* service.status({})).targets.map((item) => item.mode)).toContain(
      "delegatedAgent",
    );

    const result = yield* service.stopAll({ reason: "test kill switch" });
    expect(result.errors).toEqual([]);
    expect(result.stopped.map((item) => item.mode)).toContain("delegatedAgent");
    expect(calls.workerStops).toEqual([{ ref: "worker-1", reason: "test kill switch" }]);
    expect((yield* service.status({})).targets).toEqual([]);
  }).pipe(Effect.provide(testLayer), Effect.scoped);
});

it.effect(
  "the kill switch revokes unused shared-tab grants even when no browser session is active",
  () => {
    const { calls, testLayer } = fixture();
    return Effect.gen(function* () {
      const service = yield* ComputerUseService;
      const result = yield* service.stopAll({ reason: "test kill switch" });
      expect(result.errors).toEqual([]);
      expect(calls.extensionRevocations).toEqual([{}]);
    }).pipe(Effect.provide(testLayer), Effect.scoped);
  },
);
