import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  ProviderInstanceId,
  ProviderSessionId,
  ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as Sink from "effect/Sink";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HttpClient from "effect/http/HttpClient";
import { vi } from "vite-plus/test";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as sdk from "./sdk.ts";
import { MuseDriver } from "./driver.ts";

vi.mock("./sdk.ts", { spy: true });

const layerTest = TestProviderHost.layer({
  runBackgroundWork: false,
  settings: { ...DEFAULT_SERVER_SETTINGS, enableProviderUpdateChecks: false },
}).pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(IdAllocator.layer),
  Layer.provideMerge(McpProviderSessions.layer),
  Layer.provideMerge(ProviderLatestVersions.layer),
  Layer.provideMerge(
    Layer.succeed(
      ProviderEventLoggers.ProviderEventLoggers,
      ProviderEventLoggers.NoOpProviderEventLoggers,
    ),
  ),
  Layer.provideMerge(
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die("Unexpected HTTP request")),
    ),
  ),
  Layer.provideMerge(NodeCrypto.layer),
);

function nativeHost() {
  let notify: Parameters<sdk.MuseSdkHost["connection"]["onNotification"]>[0] = () => {};
  let close!: () => void;
  const closed = new Promise<void>((resolve) => {
    close = resolve;
  });
  const host: sdk.MuseSdkHost = {
    connection: {
      mintCommandId: () => "command",
      request: async (method) =>
        method.startsWith("session/")
          ? {
              session: { sessionId: "command", modelId: "muse-wonder-1.0", activeTurnId: null },
              history: { items: [] },
            }
          : method === "model/list"
            ? {
                providerId: "meta",
                models: [
                  {
                    modelId: "muse-wonder-1.0",
                    displayLabel: "Muse",
                    providerId: "meta",
                    isDefault: true,
                  },
                ],
              }
            : {},
      command: async (_method, params) => ({
        session: { sessionId: params.sessionId, modelId: "muse-wonder-1.0", activeTurnId: null },
        history: { items: [] },
      }),
      onNotification: (handler) => {
        notify = handler;
      },
      onProtocolError: () => {},
      onServerRequest: () => {},
      closed,
    },
    initializeResult: { grantedCapabilities: [] },
    exited: closed.then(() => ({ code: 0, signal: null })),
    close: async () => {
      close();
    },
  };
  return {
    host,
    emit: (method: string, params: Record<string, unknown>) =>
      notify({ jsonrpc: "2.0", method, params }),
  };
}

it.layer(layerTest)("MuseDriver usage", (it) => {
  it.effect(
    "combines subscription checks with turn reports, drops usage on sign-out and recovers after login",
    () =>
      Effect.gen(function* () {
        const hosts: ReturnType<typeof nativeHost>[] = [];
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const allowance = (asOfMs: number, usedPercent: number) =>
          JSON.stringify({
            schemaVersion: 1,
            allowance: {
              asOfMs,
              source: "mint",
              tier: "Probe",
              window: { usedPercent, resetsAtMs: 1791465557000 },
              weekly: { usedPercent: 30, resetsAtMs: 1791763200000 },
            },
            hint: null,
            reason: null,
          });
        let grant = true;
        let grantsRemaining = Infinity;
        let checks = 0;
        let usage: string | null = allowance(1791447760600, 15);
        using spawn = vi.spyOn(spawner, "spawn").mockImplementation((command) => {
          if (command._tag !== "StandardCommand") return Effect.die("Expected a Muse command");
          const check = command.args[0] === "usage";
          if (check) checks++;
          const signedOut = check && usage === null;
          const exitCode = ChildProcessSpawner.ExitCode(signedOut ? 1 : 0);
          return Effect.succeed(
            ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(1),
              exitCode: Effect.succeed(exitCode),
              exitStatus: Effect.succeed({ _tag: "Exited", code: exitCode }),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.succeed(Effect.void),
              stdin: Sink.drain,
              stdout: Stream.encodeText(
                Stream.make(check ? (usage ?? "") : "Muse Code 1.4.28 (1.4.28-R10562.1)"),
              ),
              stderr: signedOut
                ? Stream.encodeText(
                    Stream.make("muse usage: not logged in: run `muse login` first\n"),
                  )
                : Stream.empty,
              all: Stream.empty,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            }),
          );
        });
        const createHost: typeof sdk.createMuseSdkHost = async () => {
          const fake = nativeHost();
          hosts.push(fake);
          return fake.host;
        };
        const original = (yield* Effect.promise(() => vi.importActual<typeof sdk>("./sdk.ts")))
          .createMuseSdkHostEffect;
        using _hostEffect = vi
          .spyOn(sdk, "createMuseSdkHostEffect")
          .mockImplementation((options) => original(options, createHost));
        using _host = vi.spyOn(sdk, "createMuseSdkHost").mockImplementation(createHost);
        const instanceId = ProviderInstanceId.make("muse-test");
        const instance = yield* MuseDriver.create({
          usageAccess: Effect.sync(() => grant && grantsRemaining-- > 0),
          instanceId,
          displayName: "Muse test",
          enabled: true,
          environment: [],
          config: { ...MuseDriver.defaultConfig(), binaryPath: process.execPath },
        });
        yield* Stream.take(instance.snapshot.streamChanges, 1).pipe(Stream.runDrain);
        expect((yield* instance.snapshot.getSnapshot).status).toBe("ready");
        const initial = yield* instance.snapshot.getSnapshot;
        expect(initial.auth.status).toBe("authenticated");
        expect(initial.usageLimits?.windows.map((w) => w.usedPercent)).toEqual([15, 30]);
        const policy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: null,
        });
        const sessions = yield* Effect.forEach(
          ["one", "two"],
          Effect.fnUntraced(function* (id) {
            const runtime = yield* instance.orchestrationAdapter.openSession({
              threadId: ThreadId.make(id),
              providerSessionId: ProviderSessionId.make(id),
              modelSelection: { instanceId, model: "muse-wonder-1.0", options: [] },
              runtimePolicy: policy,
            });
            const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
            yield* runtime.events.pipe(
              Stream.runForEach((event) => Queue.offer(events, event)),
              Effect.forkScoped,
            );
            yield* runtime.ensureThread({
              threadId: ThreadId.make(id),
              modelSelection: { instanceId, model: "muse-wonder-1.0", options: [] },
              runtimePolicy: policy,
            });
            return { fake: hosts.at(-1)!, events };
          }),
        );
        const reading = (observedAtMs: number, usedPercent: number, tier: string) => ({
          window: { usedPercent, windowDurationMins: 300, resetsAtMs: 1791465557000 },
          weekly: { usedPercent: 50, resetsAtMs: 1791763200000 },
          observedAtMs,
          tier,
        });
        const publish = Effect.fnUntraced(function* (
          index: number,
          report: ReturnType<typeof reading>,
        ) {
          const session = sessions[index]!;
          session.fake.emit("usage/changed", report);
          // The following context event acknowledges that this host has processed the report.
          session.fake.emit("session/contextUsage", {
            sessionId: "command",
            usedTokens: report.observedAtMs,
          });
          yield* Queue.take(session.events).pipe(
            Effect.repeat({
              until: (event) =>
                event.type === "provider_thread.updated" &&
                event.providerThread.contextUsage?.usedTokens === report.observedAtMs,
            }),
          );
        });
        yield* publish(1, reading(1791447762610, 70, "tier-2"));
        const latest = yield* instance.snapshot.getSnapshot;
        expect(latest.usageLimits?.unavailable).toBeUndefined();
        expect(latest.usageLimits?.windows.map((window) => window.usedPercent)).toEqual([70, 50]);
        expect(latest.auth.label).toBe("tier-2");
        yield* publish(0, reading(1791447761610, 10, "tier-1"));
        expect((yield* instance.snapshot.getSnapshot).usageLimits).toEqual(latest.usageLimits);
        expect((yield* instance.snapshot.getSnapshot).auth.label).toBe("tier-2");
        const callsBeforeUsageRefresh = spawn.mock.calls.length;
        yield* instance.snapshot.refreshUsage!();
        expect(spawn.mock.calls.length).toBe(callsBeforeUsageRefresh);
        const refreshed = yield* instance.snapshot.refresh;
        expect(refreshed.usageLimits).toEqual(latest.usageLimits);
        expect(refreshed.auth.label).toBe("tier-2");
        yield* publish(1, reading(1791447762710, 100, "tier-2"));
        usage = allowance(1791447762710, 20);
        const tied = yield* instance.snapshot.refresh;
        expect(tied.usageLimits?.windows.map((w) => w.usedPercent)).toEqual([100, 50]);
        expect(tied.auth.label).toBe("tier-2");
        // A turn report is not the passive launcher reading. Refreshing it must keep that
        // origin, so turning off usage access does not drop windows that never read a file.
        grant = false;
        const beforeTurnReportReads = checks;
        const firstWithoutGrant = yield* instance.snapshot.refresh;
        expect(checks).toBe(beforeTurnReportReads);
        expect(firstWithoutGrant.usageLimits?.windows.map((w) => w.usedPercent)).toEqual([100, 50]);
        const secondWithoutGrant = yield* instance.snapshot.refresh;
        expect(checks).toBe(beforeTurnReportReads);
        expect(secondWithoutGrant.usageLimits?.windows.map((w) => w.usedPercent)).toEqual([
          100, 50,
        ]);
        grant = true;
        usage = allowance(1791447763610, 85);
        yield* instance.snapshot.refreshUsage!({ fresh: true });
        const refreshedByUser = yield* instance.snapshot.getSnapshot;
        expect(refreshedByUser.usageLimits?.windows.map((w) => w.usedPercent)).toEqual([85, 30]);
        yield* publish(0, reading(1791447762650, 11, "old-plan"));
        expect((yield* instance.snapshot.getSnapshot).usageLimits).toEqual(
          refreshedByUser.usageLimits,
        );
        usage = null;
        const signedOut = yield* instance.snapshot.refresh;
        expect(signedOut.auth.status).toBe("unauthenticated");
        expect(signedOut.usageLimits).toBeUndefined();
        expect(signedOut.auth.label).toBeUndefined();
        yield* publish(1, reading(1791447764100, 90, "stale-session"));
        expect((yield* instance.snapshot.getSnapshot).usageLimits).toBeUndefined();
        usage = allowance(1791447765100, 6);
        yield* instance.snapshot.refreshUsage!({ fresh: true });
        const signedIn = yield* instance.snapshot.getSnapshot;
        expect(signedIn.auth.status).toBe("authenticated");
        expect(signedIn.usageLimits?.windows.map((w) => w.usedPercent)).toEqual([6, 30]);
        grant = false;
        const before = checks;
        const withoutGrant = yield* instance.snapshot.refresh;
        expect(checks).toBe(before);
        expect(withoutGrant.auth).toEqual({ status: "unknown" });
        expect(withoutGrant.usageLimits).toBeUndefined();
        grant = true;
        const optedIn = yield* instance.snapshot.refresh;
        expect(checks).toBe(before + 1);
        expect(optedIn.auth.status).toBe("authenticated");
        // The switch changes after the CLI check and before the result enters the usage overlay.
        grantsRemaining = 2;
        const revoked = yield* instance.snapshot.refresh;
        expect(revoked.usageLimits).toBeUndefined();
        expect(revoked.auth).toEqual({ status: "unknown" });

        usage = null;
        grantsRemaining = 2;
        const revokedAtLogout = yield* instance.snapshot.refresh;
        expect(revokedAtLogout.auth).toEqual({ status: "unknown" });
        expect(revokedAtLogout.status).toBe("ready");
        expect(revokedAtLogout.message).toBeUndefined();
      }),
  );

  it.effect(
    "serves a post-reset reading without its ended window, then missing data and recovery",
    () =>
      Effect.gen(function* () {
        // `it.effect` runs on a test clock, so pin the wall clock the driver reads.
        const now = Date.UTC(2026, 11, 14, 12, 0, 0);
        yield* TestClock.setTime(now);
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const hosts: ReturnType<typeof nativeHost>[] = [];
        const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
        const sessionReset = now - 5 * 60_000;
        const weeklyReset = now + 2 * 60_000;
        const allowance = (input: {
          readonly asOfMs: number;
          readonly tier: string;
          readonly windowUsedPercent: number;
          readonly windowResetsAtMs: number;
          readonly weeklyUsedPercent: number;
          readonly weeklyResetsAtMs: number;
        }) =>
          JSON.stringify({
            schemaVersion: 1,
            allowance: {
              asOfMs: input.asOfMs,
              source: "mint",
              tier: input.tier,
              window: {
                usedPercent: input.windowUsedPercent,
                windowDurationMins: 300,
                resetsAtMs: input.windowResetsAtMs,
              },
              weekly: {
                usedPercent: input.weeklyUsedPercent,
                resetsAtMs: input.weeklyResetsAtMs,
              },
            },
            hint: null,
            reason: null,
          });
        // What Muse answers after a reset and before the first use in the new window.
        const noUsage = JSON.stringify({
          schemaVersion: 1,
          allowance: null,
          hint: "the server sent no usage data for this subscription; this can happen before your first use in a new window",
          reason: "server_sent_no_usage",
        });
        // The server answered with a reading from before the short window reset.
        let usage = allowance({
          asOfMs: now - 10 * 60_000,
          tier: "Probe",
          windowUsedPercent: 100,
          windowResetsAtMs: sessionReset,
          weeklyUsedPercent: 40,
          weeklyResetsAtMs: weeklyReset,
        });
        let checks = 0;
        let grant = true;
        using spawn = vi.spyOn(spawner, "spawn").mockImplementation((command) => {
          if (command._tag !== "StandardCommand") return Effect.die("Expected a Muse command");
          const check = command.args[0] === "usage";
          if (check) checks++;
          const exitCode = ChildProcessSpawner.ExitCode(0);
          return Effect.succeed(
            ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(1),
              exitCode: Effect.succeed(exitCode),
              exitStatus: Effect.succeed({ _tag: "Exited", code: exitCode }),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.succeed(Effect.void),
              stdin: Sink.drain,
              stdout: Stream.encodeText(
                Stream.make(check ? usage : "Muse Code 1.4.28 (1.4.28-R10562.1)"),
              ),
              stderr: Stream.empty,
              all: Stream.empty,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            }),
          );
        });
        const createHost: typeof sdk.createMuseSdkHost = async () => {
          const fake = nativeHost();
          hosts.push(fake);
          return fake.host;
        };
        const original = (yield* Effect.promise(() => vi.importActual<typeof sdk>("./sdk.ts")))
          .createMuseSdkHostEffect;
        using _hostEffect = vi
          .spyOn(sdk, "createMuseSdkHostEffect")
          .mockImplementation((options) => original(options, createHost));
        using _host = vi.spyOn(sdk, "createMuseSdkHost").mockImplementation(createHost);
        const instance = yield* MuseDriver.create({
          usageAccess: Effect.sync(() => grant),
          instanceId: ProviderInstanceId.make("muse-reset-test"),
          displayName: "Muse reset test",
          enabled: true,
          environment: [],
          config: { ...MuseDriver.defaultConfig(), binaryPath: process.execPath },
        });
        yield* Stream.take(instance.snapshot.streamChanges, 1).pipe(Stream.runDrain);

        // The first reading after the reset still names the ended session window. Usage must
        // drop it on arrival and keep the still-active weekly window.
        const postReset = yield* instance.snapshot.getSnapshot;
        expect(postReset.status).toBe("ready");
        expect(postReset.auth.status).toBe("authenticated");
        expect(
          postReset.usageLimits?.windows.map((window) => [window.id, window.usedPercent]),
        ).toEqual([["weekly", 40]]);
        expect(postReset.usageLimits?.windows[0]?.resetsAt).toBe(iso(weeklyReset));
        expect(exhaustedUsageWindow(postReset, now)).toBeUndefined();

        // While the weekly window is still running, an automatic check does not read again.
        const beforeActive = checks;
        const spawnCallsBefore = spawn.mock.calls.length;
        yield* instance.snapshot.refreshUsage!();
        expect(checks).toBe(beforeActive);
        expect(spawn.mock.calls.length).toBe(spawnCallsBefore);

        // Usage is already open when the last window ends. No click or launcher read is needed.
        const visible = yield* Queue.unbounded<string[]>();
        yield* instance.snapshot.streamChanges.pipe(
          Stream.runForEach((next) =>
            Queue.offer(visible, next.usageLimits?.windows.map((window) => window.id) ?? []),
          ),
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* TestClock.adjust("119 seconds");
        expect((yield* instance.snapshot.getSnapshot).usageLimits?.windows).toHaveLength(1);
        yield* TestClock.adjust("1 second");
        expect((yield* instance.snapshot.getSnapshot).usageLimits).toBeUndefined();
        expect(yield* Queue.takeAll(visible)).toContainEqual([]);
        expect(checks).toBe(beforeActive);
        yield* TestClock.adjust("1 minute");
        // The next automatic check can still fetch a new allowance after the reset.
        usage = noUsage;
        const beforeMissing = checks;
        yield* instance.snapshot.refreshUsage!();
        expect(checks).toBe(beforeMissing + 1);
        const missing = yield* instance.snapshot.getSnapshot;
        expect(missing.status).toBe("ready");
        expect(missing.message).toBeUndefined();
        // Missing data is neither a sign-out nor proof of a live subscription.
        expect(missing.auth).toEqual({ status: "unknown" });
        expect(missing.usageLimits).toBeUndefined();
        expect(exhaustedUsageWindow(missing, now + 3 * 60_000)).toBeUndefined();

        // Nothing is left to reset, so another automatic check does not read.
        const beforeIdle = checks;
        yield* instance.snapshot.refreshUsage!();
        expect(checks).toBe(beforeIdle);

        // A current reading arrives on the next full refresh.
        const recoveredAt = now + 3 * 60_000;
        const recoveredWindowReset = recoveredAt + 5 * 60 * 60_000;
        const recoveredWeeklyReset = recoveredAt + 30 * 24 * 60 * 60_000;
        usage = allowance({
          asOfMs: recoveredAt,
          tier: "Probe",
          windowUsedPercent: 5,
          windowResetsAtMs: recoveredWindowReset,
          weeklyUsedPercent: 45,
          weeklyResetsAtMs: recoveredWeeklyReset,
        });
        yield* instance.snapshot.refreshUsage!({ fresh: true });
        const recovered = yield* instance.snapshot.getSnapshot;
        expect(recovered.auth.status).toBe("authenticated");
        expect(
          recovered.usageLimits?.windows.map((window) => [window.id, window.usedPercent]),
        ).toEqual([
          ["session", 5],
          ["weekly", 45],
        ]);
        expect(recovered.usageLimits?.windows[0]?.resetsAt).toBe(iso(recoveredWindowReset));

        // The short window is exhausted, then resets. Two automatic callers share one read.
        usage = allowance({
          asOfMs: recoveredAt,
          tier: "Probe",
          windowUsedPercent: 100,
          windowResetsAtMs: recoveredAt + 60_000,
          weeklyUsedPercent: 50,
          weeklyResetsAtMs: recoveredWeeklyReset,
        });
        yield* instance.snapshot.refreshUsage!({ fresh: true });
        expect(
          (yield* instance.snapshot.getSnapshot).usageLimits?.windows.map((window) => [
            window.id,
            window.usedPercent,
          ]),
        ).toEqual([
          ["session", 100],
          ["weekly", 50],
        ]);
        yield* Queue.takeAll(visible);
        const checksBeforeReset = checks;
        yield* TestClock.adjust("2 minutes");
        expect(yield* Queue.takeAll(visible)).toContainEqual(["weekly"]);
        expect(
          (yield* instance.snapshot.getSnapshot).usageLimits?.windows.map(
            (window) => window.usedPercent,
          ),
        ).toEqual([50]);
        expect(checks).toBe(checksBeforeReset);
        const afterReset = recoveredAt + 2 * 60_000;
        usage = allowance({
          asOfMs: afterReset,
          tier: "Probe",
          windowUsedPercent: 2,
          windowResetsAtMs: afterReset + 6 * 60 * 60_000,
          weeklyUsedPercent: 48,
          weeklyResetsAtMs: recoveredWeeklyReset,
        });
        const beforeConcurrent = checks;
        yield* Effect.all([instance.snapshot.refreshUsage!(), instance.snapshot.refreshUsage!()], {
          concurrency: "unbounded",
        });
        expect(checks).toBe(beforeConcurrent + 1);
        const concurrent = yield* instance.snapshot.getSnapshot;
        expect(concurrent.auth.status).toBe("authenticated");
        expect(
          concurrent.usageLimits?.windows.map((window) => [window.id, window.usedPercent]),
        ).toEqual([
          ["session", 2],
          ["weekly", 48],
        ]);

        // Without the usage grant the cached reading and its authenticated state do not stay.
        grant = false;
        const beforeNoGrant = checks;
        const noGrant = yield* instance.snapshot.refresh;
        expect(checks).toBe(beforeNoGrant);
        expect(noGrant.auth).toEqual({ status: "unknown" });
        expect(noGrant.usageLimits).toBeUndefined();
        grant = true;
        const restored = yield* instance.snapshot.refresh;
        expect(restored.auth.status).toBe("authenticated");
        expect(
          restored.usageLimits?.windows.map((window) => [window.id, window.usedPercent]),
        ).toEqual([
          ["session", 2],
          ["weekly", 48],
        ]);

        // The launcher re-serves the same asOfMs after that window has reset. The
        // equal-timestamp path must drop the ended window instead of restoring it.
        usage = allowance({
          asOfMs: afterReset,
          tier: "Probe",
          windowUsedPercent: 100,
          windowResetsAtMs: afterReset + 60_000,
          weeklyUsedPercent: 48,
          weeklyResetsAtMs: recoveredWeeklyReset,
        });
        yield* instance.snapshot.refreshUsage!({ fresh: true });
        expect(
          (yield* instance.snapshot.getSnapshot).usageLimits?.windows.map((window) => [
            window.id,
            window.usedPercent,
          ]),
        ).toEqual([
          ["session", 100],
          ["weekly", 48],
        ]);
        yield* TestClock.adjust("2 minutes");
        const reread = yield* instance.snapshot.refresh;
        expect(reread.auth.status).toBe("authenticated");
        expect(
          reread.usageLimits?.windows.map((window) => [window.id, window.usedPercent]),
        ).toEqual([["weekly", 48]]);

        // A genuinely newer reset reopens the short window. The weekly cap still blocks
        // until its own reset, so Usage and Auto keep agreeing on the same active limit.
        const nowAfterReset = yield* Clock.currentTimeMillis;
        usage = allowance({
          asOfMs: nowAfterReset,
          tier: "Probe",
          windowUsedPercent: 3,
          windowResetsAtMs: nowAfterReset + 5 * 60 * 60_000,
          weeklyUsedPercent: 100,
          weeklyResetsAtMs: recoveredWeeklyReset,
        });
        yield* instance.snapshot.refreshUsage!({ fresh: true });
        const reopened = yield* instance.snapshot.getSnapshot;
        expect(
          reopened.usageLimits?.windows.map((window) => [window.id, window.usedPercent]),
        ).toEqual([
          ["session", 3],
          ["weekly", 100],
        ]);
        expect(exhaustedUsageWindow(reopened, nowAfterReset)).toMatchObject({
          id: "weekly",
          resetsAt: iso(recoveredWeeklyReset),
        });
      }),
  );
});
