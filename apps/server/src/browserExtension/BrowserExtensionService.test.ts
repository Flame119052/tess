/** @effect-diagnostics globalTimers:skip-file nodeBuiltinImport:skip-file */
import * as NodeCrypto from "node:crypto";
import { WebSocket } from "@effect/platform-node/NodeWS";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import { BrowserExtensionService, layer, originAllowed } from "./BrowserExtensionService.ts";

const testLayer = layer.pipe(
  Layer.provide(ServerConfig.layerTest("/tmp", { prefix: "tess-extension-test-" })),
);

const connect = async (port: number, message: Record<string, unknown>, tokenForProof?: string) => {
  const socket = new WebSocket(`ws://127.0.0.1:${port}`);
  const messages: Array<Record<string, unknown>> = [];
  const waiters: Array<{
    readonly predicate: (message: Record<string, unknown>) => boolean;
    readonly resolve: (message: Record<string, unknown>) => void;
  }> = [];
  const waitFor = (predicate: (message: Record<string, unknown>) => boolean) => {
    const existing = messages.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise<Record<string, unknown>>((resolve) => {
      waiters.push({ predicate, resolve });
    });
  };
  socket.on("message", (data) => {
    const parsed = JSON.parse(String(data)) as Record<string, unknown>;
    messages.push(parsed);
    for (let index = waiters.length - 1; index >= 0; index -= 1) {
      const waiter = waiters[index];
      if (waiter && waiter.predicate(parsed)) {
        waiters.splice(index, 1);
        waiter.resolve(parsed);
      }
    }
  });
  await new Promise<void>((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
  if (tokenForProof === undefined) {
    socket.send(JSON.stringify(message));
  } else {
    const challenge = await waitFor((item) => item.type === "challenge");
    expect(typeof challenge.nonce).toBe("string");
    const proof = NodeCrypto.createHmac("sha256", tokenForProof)
      .update(String(challenge.nonce))
      .digest("hex");
    socket.send(JSON.stringify({ ...message, proof }));
  }
  await waitFor((item) => item.type === "paired" || item.type === "ready" || item.type === "error");
  return { socket, messages, waitFor };
};

it.layer(NodeServices.layer)("BrowserExtensionService", (it) => {
  it.effect(
    "pairs a browser over the local relay and keeps navigation inside allowed origins",
    () =>
      Effect.gen(function* () {
        const service = yield* BrowserExtensionService;
        const pairing = yield* service.pairStart({});
        expect(pairing.code).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
        const first = yield* Effect.promise(() =>
          connect(pairing.relayPort, { type: "hello", code: pairing.code, browserName: "Chrome" }),
        );
        const paired = first.messages.find((message) => message.type === "paired");
        expect(typeof paired?.browserId).toBe("string");
        expect(typeof paired?.token).toBe("string");
        first.socket.close();
        const second = yield* Effect.promise(() =>
          connect(
            pairing.relayPort,
            {
              type: "hello",
              browserId: paired!.browserId,
              browserName: "Chrome",
            },
            String(paired!.token),
          ),
        );
        expect(second.messages.some((message) => message.type === "ready")).toBe(true);
        second.socket.on("message", (data) => {
          const message = JSON.parse(String(data)) as Record<string, unknown>;
          if (message.type !== "command") return;
          const action = message.action as Record<string, unknown>;
          const result =
            action.kind === "open"
              ? { tabId: 11, windowId: 2, groupId: 3, url: action.url, title: "GitHub" }
              : action.kind === "read"
                ? { title: "GitHub", refs: [{ ref: "b1", role: "button", name: "Sign in" }] }
                : { ok: true };
          second.socket.send(
            JSON.stringify({ type: "result", requestId: message.requestId, ok: true, result }),
          );
        });
        const session = yield* service.open({
          url: "https://github.com/",
          allowedOrigins: ["github.com"],
        });
        expect(session.state).toBe("active");
        expect(session.tabs[0]?.tabId).toBe(11);
        const read = yield* service.act({ sessionId: session.sessionId, action: { kind: "read" } });
        expect(read.session.state).toBe("active");
        const handoff = yield* service.act({
          sessionId: session.sessionId,
          action: { kind: "handoff", reason: "Sign in yourself" },
        });
        expect(handoff.session.state).toBe("handoff");
        const continued = yield* service.act({
          sessionId: session.sessionId,
          action: { kind: "continue" },
        });
        expect(continued.session.state).toBe("active");
        const stopped = yield* service.stop({ sessionId: session.sessionId, reason: "done" });
        expect(stopped?.state).toBe("stopped");
        second.socket.close();
        yield* service.unpair({ browserId: String(paired!.browserId) });
        const revoked = yield* Effect.promise(() =>
          connect(
            pairing.relayPort,
            {
              type: "hello",
              browserId: paired!.browserId,
              browserName: "Chrome",
            },
            String(paired!.token),
          ),
        );
        expect(
          revoked.messages.some(
            (message) => message.type === "error" && message.error === "unpaired",
          ),
        ).toBe(true);
        revoked.socket.close();
        expect(originAllowed("https://github.com/a", ["github.com"])).toBe(true);
        expect(originAllowed("https://sub.github.com/a", ["*.github.com"])).toBe(true);
        expect(originAllowed("http://127.0.0.1:3000", ["*.local"])).toBe(false);
        expect(originAllowed("http://127.0.0.1:3000", ["127.0.0.1:3000"])).toBe(true);
      }).pipe(Effect.provide(testLayer), Effect.scoped),
  );
});
