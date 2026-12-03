import {
  AuthOrchestrationOperateScope,
  WAKE_WORD_MAX_OPTIONS_BYTES,
  WAKE_WORD_STREAM_MAX_CHUNK_BYTES,
  WAKE_WORD_STREAM_PATH,
  WakeWordStreamCommand,
  type WakeWordStreamEvent,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Socket from "effect/socket/Socket";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as WakeWordService from "./WakeWordService.ts";

const WAKE_SOCKET_IDLE_TIMEOUT = "15 seconds";
const decodeCommand = Schema.decodeUnknownEffect(Schema.fromJsonString(WakeWordStreamCommand));

export const runWakeWordSocket = Effect.fn("speech.runWakeWordSocket")(function* (
  socket: Socket.Socket,
  wake: Pick<WakeWordService.WakeWordService["Service"], "openSession">,
) {
  const scope = yield* Scope.Scope;
  const clock = yield* Clock.Clock;
  const writer = yield* socket.writer;
  const send = (event: WakeWordStreamEvent) => writer.write(JSON.stringify(event));
  let session: WakeWordService.WakeWordSession | undefined;
  let ended = false;
  const fail = Effect.fn("speech.failWakeSocket")(function* (message: string) {
    if (ended) return;
    ended = true;
    yield* send({ type: "error", message });
    yield* writer.write(new Socket.CloseEvent(1008, "Wake stream ended"));
  });
  const receive = (data: string | Uint8Array) => {
    if (ended) return Effect.void;
    return Effect.gen(function* () {
      if (typeof data === "string") {
        if (new TextEncoder().encode(data).byteLength > WAKE_WORD_MAX_OPTIONS_BYTES)
          return yield* fail("Invalid wake stream command.");
        const command = yield* decodeCommand(data);
        if (command.type === "start") {
          if (session) return yield* fail("Wake stream already started.");
          session = yield* wake.openSession.pipe(Scope.provide(scope));
          yield* send({
            type: "ready",
            activeBackend: session.activeBackend,
            modelState: session.modelState,
          });
          return;
        }
        ended = true;
        yield* send({ type: "finished" });
        yield* writer.write(new Socket.CloseEvent(1000));
        return;
      }
      if (data.byteLength > WAKE_WORD_STREAM_MAX_CHUNK_BYTES)
        return yield* fail("Wake audio chunk is too large.");
      if (!session) return yield* fail("Start wake detection before sending audio.");
      const scores = yield* session.feed(data);
      for (const score of scores) {
        yield* send({ type: "score", ...score });
        if (score.detected) {
          yield* send({
            type: "wake",
            score: score.score,
            frameIndex: score.frameIndex,
            backend: score.backend,
            triggeredAtMs: clock.currentTimeMillisUnsafe(),
          });
        }
      }
    }).pipe(
      Effect.catch((cause) =>
        Effect.logError("wake detection operation failed", { cause }).pipe(
          Effect.andThen(fail("Wake detection failed. Restart listening to try again.")),
        ),
      ),
    );
  };
  const reader = yield* socket.reader;
  let unanswered = 0;
  const activity = yield* Queue.sliding<void>(1);
  const idle = Effect.gen(function* () {
    while (true) {
      const heard = yield* Queue.take(activity).pipe(
        Effect.timeoutOption(WAKE_SOCKET_IDLE_TIMEOUT),
      );
      if (Option.isNone(heard) && unanswered === 0) return;
    }
  });
  const read = Effect.gen(function* () {
    const pending = yield* Queue.bounded<string | Uint8Array>(2);
    yield* Effect.forever(
      Queue.take(pending).pipe(
        Effect.flatMap(receive),
        Effect.andThen(() => {
          unanswered--;
          return Queue.offer(activity, undefined);
        }),
      ),
    ).pipe(Effect.forkScoped);
    while (true) {
      const frames = yield* reader.pull;
      unanswered += frames.length;
      yield* Queue.offer(activity, undefined);
      yield* Effect.forEach(frames, (frame) => Queue.offer(pending, frame), {
        discard: true,
      });
    }
  });
  yield* Effect.raceFirst(read, idle).pipe(
    Effect.timeoutOrElse({
      duration: "10 minutes",
      orElse: () => Effect.void,
    }),
    Effect.ignore,
  );
});

export const wakeWordStreamRouteLayer = Layer.unwrap(
  Effect.gen(function* () {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const wake = yield* WakeWordService.WakeWordService;
    return HttpRouter.add(
      "GET",
      WAKE_WORD_STREAM_PATH,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const session = yield* auth
          .authenticateWebSocketUpgrade(request, "media")
          .pipe(Effect.result);
        if (session._tag === "Failure") return HttpServerResponse.empty({ status: 401 });
        if (!session.success.scopes.includes(AuthOrchestrationOperateScope))
          return HttpServerResponse.empty({ status: 403 });
        const socket = yield* request.upgrade;
        yield* runWakeWordSocket(socket, wake).pipe(Effect.scoped);
        return HttpServerResponse.empty();
      }),
    );
  }),
);
