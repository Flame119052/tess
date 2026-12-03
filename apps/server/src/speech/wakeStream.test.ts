import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { it } from "@effect/vitest";
import { expect } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";
import type * as NetAddress from "effect/net/NetAddress";
import { WakeWordStreamEvent } from "@t3tools/contracts";
import type { WakeWordSession } from "./WakeWordService.ts";
import { runWakeWordSocket } from "./wakeStream.ts";

const decodeEvent = Schema.decodeUnknownSync(Schema.fromJsonString(WakeWordStreamEvent));

function client(url: string) {
  const socket = new WebSocket(url);
  socket.addEventListener("open", () => socket.send(JSON.stringify({ type: "start" })));
  const events: WakeWordStreamEvent[] = [];
  let waiter: ReturnType<typeof Promise.withResolvers<WakeWordStreamEvent>> | undefined;
  socket.addEventListener("message", ({ data }) => {
    const event = decodeEvent(data);
    if (waiter) {
      waiter.resolve(event);
      waiter = undefined;
    } else events.push(event);
  });
  socket.addEventListener("error", () => waiter?.reject(new Error("Wake socket failed.")));
  socket.addEventListener("close", () => waiter?.reject(new Error("Wake socket closed.")));
  return {
    socket,
    next: () => {
      const event = events.shift();
      if (event) return Promise.resolve(event);
      waiter = Promise.withResolvers<WakeWordStreamEvent>();
      return waiter.promise;
    },
  };
}

it.live("streams wake scores and wake events over a real socket", () =>
  Effect.gen(function* () {
    const session: WakeWordSession = {
      activeBackend: "openwakeword_onnx",
      modelState: "ready",
      feed: () =>
        Effect.succeed([
          {
            score: 0.82,
            threshold: 0.5,
            frameIndex: 7,
            backend: "openwakeword_onnx" as const,
            detected: true,
          },
        ]),
      close: Effect.void,
    };
    const routes = HttpRouter.add(
      "GET",
      "/ws/voice/wake",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const socket = yield* request.upgrade;
        yield* runWakeWordSocket(socket, { openSession: Effect.succeed(session) }).pipe(
          Effect.scoped,
        );
        return HttpServerResponse.empty();
      }),
    );
    yield* Effect.gen(function* () {
      yield* Layer.build(HttpRouter.serve(routes, { disableLogger: true, disableListenLog: true }));
      const server = yield* HttpServer.HttpServer;
      const address = server.address as NetAddress.InetAddress;
      const host = address._tag === "InetAddressV6" ? "[::1]" : "127.0.0.1";
      const url = `ws://${host}:${address.port}/ws/voice/wake`;
      yield* Effect.promise(async () => {
        const connection = client(url);
        try {
          expect(await connection.next()).toEqual({
            type: "ready",
            activeBackend: "openwakeword_onnx",
            modelState: "ready",
          });
          connection.socket.send(new Float32Array([0.25]));
          expect(await connection.next()).toMatchObject({
            type: "score",
            score: 0.82,
            detected: true,
          });
          expect(await connection.next()).toMatchObject({
            type: "wake",
            score: 0.82,
            frameIndex: 7,
          });
        } finally {
          connection.socket.close();
        }
      });
    }).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest));
  }),
);
