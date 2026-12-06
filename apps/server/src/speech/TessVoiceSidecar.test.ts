import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { it } from "@effect/vitest";
import { AuthOrchestrationOperateScope, AuthSessionId } from "@t3tools/contracts";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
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
        signal: () => {
          Deferred.doneUnsafe(exit, Effect.succeed("fixture stopped"));
        },
      };
    };
    const dependencies = Layer.mergeAll(
      ServerConfig.layerTest(process.cwd(), { prefix: "tess-sidecar-test-" }).pipe(
        Layer.provide(NodeHttpServer.layerTest),
      ),
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          T3_TESS_VOICE_BUNDLED_ENTRYPOINT: process.cwd(),
          T3_TESS_VOICE_EVAL_URL: "http://127.0.0.1:3790/",
        }),
      ),
      ServerSettings.layerTest({ tessRuntime: { voiceEngineEnabled: true } }),
      NodeHttpServer.layerTest,
      NodeServices.layer,
      NodeCrypto.layer,
      VoiceMemoryCoordinator.layer,
      Layer.succeed(TessVoiceSidecar.SidecarProcessTable, Effect.succeed(Option.some(""))),
      Layer.succeed(TessVoiceSidecar.SidecarSpawner, launch),
      Layer.mock(EnvironmentAuth.EnvironmentAuth)({
        issueSession: (input) =>
          Effect.sync(() => {
            expect(input?.scopes).toEqual([AuthOrchestrationOperateScope]);
            return {
              sessionId: decodeSessionId(`session-${nextPid}`),
              token: "fake-test-token",
              method: "bearer-access-token",
              scopes: [AuthOrchestrationOperateScope],
              subject: "test",
              client: { deviceType: "bot" },
              expiresAt: DateTime.makeUnsafe(0),
            };
          }),
        revokeSession: (id) =>
          Effect.sync(() => {
            revoked.push(id);
            return true;
          }),
      }),
    );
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
