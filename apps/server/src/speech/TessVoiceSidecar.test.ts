import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { it } from "@effect/vitest";
import { AuthTessVoiceScope, AuthSessionId } from "@t3tools/contracts";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as PubSub from "effect/PubSub";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";

import * as TestClock from "effect/testing/TestClock";
import { expect } from "vite-plus/test";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as VoiceMemoryCoordinator from "./VoiceMemoryCoordinator.ts";
import * as TessVoiceSidecar from "./TessVoiceSidecar.ts";

const decodeSessionId = Schema.decodeUnknownSync(AuthSessionId);

it.effect("retries five times with backoff and revokes every session", () =>
  Effect.gen(function* () {
    const launches = yield* Queue.unbounded<Deferred.Deferred<string>>();
    const revoked: AuthSessionId[] = [];
    let nextPid = 100;
    const launch: typeof TessVoiceSidecar.SidecarSpawner.Service = (input) => {
      const exit = Deferred.makeUnsafe<string>();
      expect(input.args).toEqual(["run"]);
      expect(input.env.T3_TESS_VOICE_STT_MODE).toBe("server");
      expect(input.env.T3_TESS_VOICE_TTS_MODE).toBe("server");
      expect(input.env.T3_TESS_VOICE_TOKEN).toBe("fake-test-token");
      input.onLine("tess-voice-engine ready");
      Queue.offerUnsafe(launches, exit);
      return {
        pid: nextPid++,
        exited: Deferred.await(exit),
        isRunning: () => !Deferred.isDoneUnsafe(exit),
        signal: () => {
          Deferred.doneUnsafe(exit, Effect.succeed("fixture stopped"));
        },
      };
    };
    const dependencies = fixture({
      launch,
      externalGrader: true,
      revoke: (id) => {
        revoked.push(id);
      },
    });
    yield* Effect.gen(function* () {
      const sidecar = yield* TessVoiceSidecar.TessVoiceSidecar;
      yield* TestClock.adjust(0);

      for (let attempt = 0; attempt <= 5; attempt++) {
        const exit = yield* Queue.take(launches);
        yield* TestClock.adjust(0);
        expect((yield* sidecar.status).processes[0]).toMatchObject({
          state: "running",
          restarts: attempt,
          heartbeat: "live",
        });
        yield* Deferred.succeed(exit, "fixture exit");
        yield* TestClock.adjust(0);
        if (attempt < 5) {
          const delay = 1000 * 2 ** attempt;
          yield* TestClock.adjust(delay - 1);
          expect(Queue.sizeUnsafe(launches)).toBe(0);
          yield* TestClock.adjust(1);
        }
      }
      expect((yield* sidecar.status).processes[0]).toMatchObject({
        state: "crashed",
        exitCount: 6,
        restarts: 5,
      });
      expect(revoked).toHaveLength(6);
    }).pipe(Effect.provide(TessVoiceSidecar.layer.pipe(Layer.provide(dependencies))));
  }),
);

const fixture = (input: {
  readonly launch: typeof TessVoiceSidecar.SidecarSpawner.Service;
  readonly externalGrader?: boolean;
  readonly processTable?: () => string;
  readonly revoke?: (id: AuthSessionId) => void;
  readonly processCredentials?: Array<() => boolean>;
}) => {
  const settings = Layer.effect(
    ServerSettings.ServerSettingsService,
    Effect.gen(function* () {
      const base = yield* ServerSettings.ServerSettingsService;
      const changes = yield* PubSub.unbounded<import("@t3tools/contracts").ServerSettings>();
      return {
        ...base,
        updateSettings: (patch) =>
          base.updateSettings(patch).pipe(Effect.tap((next) => PubSub.publish(changes, next))),
        subscribeChanges: PubSub.subscribe(changes).pipe(Effect.map(Stream.fromSubscription)),
      };
    }),
  ).pipe(Layer.provide(ServerSettings.layerTest({ tessRuntime: { voiceEngineEnabled: true } })));
  return Layer.mergeAll(
    ServerConfig.layerTest(process.cwd(), { prefix: "tess-sidecar-test-" }).pipe(
      Layer.provide(NodeHttpServer.layerTest),
    ),
    ConfigProvider.layer(
      ConfigProvider.fromUnknown({
        T3_TESS_VOICE_BUNDLED_ENTRYPOINT: process.cwd(),
        ...(input.externalGrader ? { T3_TESS_VOICE_EVAL_URL: "http://127.0.0.1:3790/" } : {}),
      }),
    ),
    settings,
    NodeHttpServer.layerTest,
    NodeServices.layer,
    NodeCrypto.layer,
    VoiceMemoryCoordinator.layer.pipe(Layer.provide(settings)),
    Layer.succeed(
      TessVoiceSidecar.SidecarProcessTable,
      Effect.sync(() => Option.some(input.processTable?.() ?? "")),
    ),
    Layer.succeed(TessVoiceSidecar.SidecarSpawner, input.launch),
    Layer.mock(EnvironmentAuth.EnvironmentAuth)({
      listSessions: () => Effect.succeed([]),
      issueSession: (request) =>
        Effect.sync(() => {
          expect(request?.scopes).toEqual([AuthTessVoiceScope]);
          expect(request?.ttl).toBeUndefined();
          if (request?.voiceProcessRunning)
            input.processCredentials?.push(request.voiceProcessRunning);
          return {
            sessionId: decodeSessionId("fixture-session"),
            token: "fake-test-token",
            method: "bearer-access-token",
            scopes: [AuthTessVoiceScope],
            subject: "test",
            client: { deviceType: "bot" },
            expiresAt: DateTime.makeUnsafe(0),
          };
        }),
      revokeSession: (id) =>
        Effect.sync(() => {
          input.revoke?.(id);
          return true;
        }),
    }),
  );
};

it.effect("keeps a healthy voice engine running beyond its former token rotation interval", () =>
  Effect.gen(function* () {
    const engineStarted = yield* Deferred.make<(line: string) => void>();
    const exited = yield* Deferred.make<string>();
    const stopped: string[] = [];
    const processCredentials: Array<() => boolean> = [];
    let launches = 0;
    const handle = fixture({
      externalGrader: true,
      processCredentials,
      launch: (input) => {
        launches++;
        input.onLine("tess-voice-engine ready");
        Deferred.doneUnsafe(engineStarted, Effect.succeed(input.onLine));
        return {
          pid: 31,
          exited: Deferred.await(exited),
          isRunning: () => !Deferred.isDoneUnsafe(exited),
          signal: (signal) => {
            stopped.push(signal);
            Deferred.doneUnsafe(exited, Effect.succeed("fixture stopped"));
          },
        };
      },
    });
    yield* Effect.gen(function* () {
      const sidecar = yield* TessVoiceSidecar.TessVoiceSidecar;
      const emit = yield* Deferred.await(engineStarted);
      yield* Effect.forever(
        Effect.sleep("5 seconds").pipe(
          Effect.andThen(Effect.sync(() => emit("tess-voice-engine heartbeat"))),
        ),
      ).pipe(Effect.forkChild);
      yield* TestClock.adjust("15 minutes");
      expect(launches).toBe(1);
      expect(stopped).toEqual([]);
      expect(processCredentials.map((isRunning) => isRunning())).toEqual([true]);
      expect((yield* sidecar.status).processes[0]).toMatchObject({ pid: 31, state: "running" });
      yield* Deferred.succeed(exited, "fixture exit");
      expect(processCredentials.map((isRunning) => isRunning())).toEqual([false]);
    }).pipe(Effect.provide(TessVoiceSidecar.layer.pipe(Layer.provide(handle))));
  }),
);

it.effect("accounts for both process trees and stops both children at the cap", () =>
  Effect.gen(function* () {
    const mb = 1024 * 1024;
    const starts = yield* Queue.unbounded<string>();
    let engineKb = 40 * 1024;
    let graderToken: string | undefined;
    const signals: Array<[number, string]> = [];
    const dependencies = fixture({
      processTable: () =>
        `100 1 ${engineKb}\n101 100 10240\n200 1 20480\n201 200 5120\n999 1 9999999`,
      launch: ({ args, env, onLine }) => {
        const grader = args[0] === "grader";
        const pid = grader ? 200 : 100;
        const exit = Deferred.makeUnsafe<string>();
        if (grader) {
          graderToken = env.T3_TESS_VOICE_EVAL_TOKEN;
          expect(env.T3_TESS_VOICE_TOKEN).toBeUndefined();
          onLine("T3_TESS_VOICE_EVAL_URL=https://example.invalid/");
          onLine("T3_TESS_VOICE_EVAL_URL=http://127.0.0.1:3790/");
        } else {
          onLine("voice erase receiver http://127.0.0.1:3789/erase (configured)");
        }
        Queue.offerUnsafe(starts, args[0] ?? "");
        return {
          pid,
          exited: Deferred.await(exit),
          isRunning: () => !Deferred.isDoneUnsafe(exit),
          signal: (signal) => {
            signals.push([pid, signal]);
            Deferred.doneUnsafe(exit, Effect.succeed("fixture stopped"));
          },
        };
      },
    });
    yield* Effect.gen(function* () {
      const sidecar = yield* TessVoiceSidecar.TessVoiceSidecar;
      const memory = yield* VoiceMemoryCoordinator.VoiceMemoryCoordinator;
      const launched = [yield* Queue.take(starts), yield* Queue.take(starts)];
      expect(launched.toSorted()).toEqual(["grader", "run"]);
      const grader = yield* sidecar.graderEndpoint;
      expect(grader?.url).toBe("http://127.0.0.1:3790/");
      expect(graderToken).toBeTruthy();
      expect(grader ? Redacted.value(grader.token) : null).toEqual(graderToken);
      expect(sidecar.getEraseUrl()).toBe("http://127.0.0.1:3789/erase");
      yield* TestClock.adjust("1 second");
      expect((yield* memory.snapshot).sidecarRssBytes).toBe(75 * mb);
      expect((yield* sidecar.status).processes.map((process) => process.peakRssBytes)).toEqual([
        50 * mb,
        25 * mb,
      ]);

      yield* memory.report("stt", { loaded: true, active: true, rssBytes: 100 * mb });
      engineKb = 960 * 1024;
      yield* TestClock.adjust("1 second");
      expect((yield* sidecar.status).overBudget).toBe(true);
      expect((yield* sidecar.status).processes.map((process) => process.state)).toEqual([
        "stopped",
        "stopped",
      ]);
      expect((yield* memory.snapshot).sidecarRssBytes).toBe(0);
      expect(yield* sidecar.graderEndpoint).toBeNull();
      expect(signals.toSorted()).toEqual([
        [100, "SIGKILL"],
        [100, "SIGTERM"],
        [200, "SIGKILL"],
        [200, "SIGTERM"],
      ]);
    }).pipe(Effect.provide(TessVoiceSidecar.layer.pipe(Layer.provideMerge(dependencies))));
  }),
);

it.effect("observes the toggle and escalates a stuck child before revoking its session", () =>
  Effect.gen(function* () {
    const started = yield* Queue.unbounded<void>();
    const actions = yield* Queue.unbounded<string>();
    let launches = 0;
    const dependencies = fixture({
      externalGrader: true,
      revoke: () => {
        Queue.offerUnsafe(actions, "revoke");
      },
      launch: () => {
        const exit = Deferred.makeUnsafe<string>();
        const ignoresTerm = launches++ === 0;
        Queue.offerUnsafe(started, undefined);
        return {
          pid: 100,
          exited: Deferred.await(exit),
          isRunning: () => !Deferred.isDoneUnsafe(exit),
          signal: (signal) => {
            Queue.offerUnsafe(actions, signal);
            if (signal === "SIGKILL" || !ignoresTerm)
              Deferred.doneUnsafe(exit, Effect.succeed("fixture killed"));
          },
        };
      },
    });
    yield* Effect.gen(function* () {
      const settings = yield* ServerSettings.ServerSettingsService;
      const sidecar = yield* TessVoiceSidecar.TessVoiceSidecar;
      yield* Queue.take(started);
      yield* settings.updateSettings({ tessRuntime: { voiceEngineEnabled: false } });
      expect(yield* Queue.take(actions)).toBe("SIGTERM");
      yield* TestClock.adjust("1999 millis");
      expect(Queue.sizeUnsafe(actions)).toBe(0);
      yield* TestClock.adjust("1 millis");
      expect(yield* Queue.take(actions)).toBe("SIGKILL");
      expect(yield* Queue.take(actions)).toBe("revoke");
      yield* TestClock.adjust(0);
      expect((yield* sidecar.status).enabled).toBe(false);
      expect((yield* sidecar.status).processes[0]?.state).toBe("stopped");
      yield* settings.updateSettings({ tessRuntime: { voiceEngineEnabled: true } });
      yield* Queue.take(started);
    }).pipe(Effect.provide(TessVoiceSidecar.layer.pipe(Layer.provideMerge(dependencies))));
    expect(yield* Queue.take(actions)).toBe("SIGTERM");
    expect(yield* Queue.take(actions)).toBe("SIGKILL");
    expect(yield* Queue.take(actions)).toBe("revoke");
  }),
);
