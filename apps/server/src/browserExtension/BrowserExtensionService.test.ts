// oxlint-disable effecttsgo/node-builtin-import -- The fixture signs the browser challenge with a synchronous Node HMAC.
import * as NodeCrypto from "node:crypto";
import { WebSocket } from "@effect/platform-node/NodeWS";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import {
  BrowserExtensionService,
  layer,
  normalizeOriginPatterns,
  originAllowed,
} from "./BrowserExtensionService.ts";

const testLayer = layer.pipe(
  Layer.provide(ServerConfig.layerTest("/tmp", { prefix: "tess-extension-test-" })),
);

type TestSocket = InstanceType<typeof WebSocket>;
type CommandAction = Record<string, unknown> & { readonly kind?: unknown };
type CommandResponse =
  | { readonly ok: true; readonly result?: unknown }
  | { readonly ok: false; readonly error: string };

const connect = async (port: number, message: Record<string, unknown>, tokenForProof?: string) => {
  const socket: TestSocket = new WebSocket(`ws://127.0.0.1:${port}`);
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

const connectPairedBrowser = async (port: number, code: string) => {
  const connection = await connect(port, { type: "hello", code, browserName: "Chrome" });
  const paired = connection.messages.find((message) => message.type === "paired");
  if (typeof paired?.browserId !== "string" || typeof paired.token !== "string") {
    throw new Error("The test browser did not pair.");
  }
  return { ...connection, browserId: paired.browserId, token: paired.token };
};

const answerCommands = (
  socket: TestSocket,
  handler: (action: CommandAction) => CommandResponse,
) => {
  const actions: Array<CommandAction> = [];
  socket.on("message", (data) => {
    const message = JSON.parse(String(data)) as Record<string, unknown>;
    if (message.type !== "command" || typeof message.requestId !== "string") return;
    const action =
      message.action !== null && typeof message.action === "object"
        ? (message.action as CommandAction)
        : {};
    actions.push(action);
    const response = handler(action);
    socket.send(
      JSON.stringify(
        response.ok
          ? {
              type: "result",
              requestId: message.requestId,
              ok: true,
              result: response.result ?? {},
            }
          : { type: "result", requestId: message.requestId, ok: false, error: response.error },
      ),
    );
  });
  return actions;
};

const githubResponder =
  (currentUrl: () => string) =>
  (action: CommandAction): CommandResponse => {
    if (action.kind === "open") {
      return {
        ok: true,
        result: { tabId: 11, windowId: 2, groupId: 3, url: action.url, title: "GitHub" },
      };
    }
    if (action.kind === "inspect") {
      return {
        ok: true,
        result: { tabId: action.tabId, url: currentUrl(), title: "GitHub", sharedByUser: false },
      };
    }
    if (action.kind === "read") {
      return {
        ok: true,
        result: { title: "GitHub", refs: [{ ref: "b1", role: "button", name: "Sign in" }] },
      };
    }
    return { ok: true, result: {} };
  };

const openGitHubSession = Effect.fnUntraced(function* (
  service: BrowserExtensionService["Service"],
  port: number,
  code: string,
) {
  const browser = yield* Effect.promise(() => connectPairedBrowser(port, code));
  let currentUrl = "https://github.com/";
  const actions = answerCommands(
    browser.socket,
    githubResponder(() => currentUrl),
  );
  const session = yield* service.open({
    url: "https://github.com/",
    allowedOrigins: ["github.com"],
  });
  return { browser, actions, session, setCurrentUrl: (url: string) => (currentUrl = url) };
});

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
        answerCommands(
          second.socket,
          githubResponder(() => "https://github.com/"),
        );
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
        expect(originAllowed("https://a.evil.com/", ["*.com"])).toBe(false);
        expect(normalizeOriginPatterns(["*.com"])).toBeUndefined();
        expect(originAllowed("http://127.0.0.1:3000", ["*.local"])).toBe(false);
        expect(originAllowed("http://127.0.0.1:3000", ["127.0.0.1:3000"])).toBe(true);
      }).pipe(Effect.provide(testLayer), Effect.scoped),
  );

  it.effect("handoff blocks reads and actions until the user continues", () =>
    Effect.gen(function* () {
      const service = yield* BrowserExtensionService;
      const pairing = yield* service.pairStart({});
      const { browser, actions, session } = yield* openGitHubSession(
        service,
        pairing.relayPort,
        pairing.code,
      );
      const readsBeforeHandoff = actions.filter((action) => action.kind === "read").length;
      yield* service.act({
        sessionId: session.sessionId,
        action: { kind: "handoff", reason: "Sign in yourself" },
      });
      const blockedRead = yield* Effect.exit(
        service.act({ sessionId: session.sessionId, action: { kind: "read" } }),
      );
      const blockedClick = yield* Effect.exit(
        service.act({
          sessionId: session.sessionId,
          action: { kind: "click", ref: "b1" },
        }),
      );
      expect(Exit.isFailure(blockedRead)).toBe(true);
      expect(Exit.isFailure(blockedClick)).toBe(true);
      expect(actions.filter((action) => action.kind === "read")).toHaveLength(readsBeforeHandoff);
      expect(actions.some((action) => action.kind === "click")).toBe(false);
      const continued = yield* service.act({
        sessionId: session.sessionId,
        action: { kind: "continue" },
      });
      expect(continued.session.state).toBe("active");
      const read = yield* service.act({ sessionId: session.sessionId, action: { kind: "read" } });
      expect(read.session.state).toBe("active");
      browser.socket.close();
    }).pipe(Effect.provide(testLayer), Effect.scoped),
  );

  it.effect("blocks control when the live tab navigates outside the allowed sites", () =>
    Effect.gen(function* () {
      const service = yield* BrowserExtensionService;
      const pairing = yield* service.pairStart({});
      const { browser, actions, session, setCurrentUrl } = yield* openGitHubSession(
        service,
        pairing.relayPort,
        pairing.code,
      );
      const read = yield* service.act({ sessionId: session.sessionId, action: { kind: "read" } });
      expect(read.session.state).toBe("active");
      const readsBeforeNavigation = actions.filter((action) => action.kind === "read").length;
      setCurrentUrl("https://evil.example/captured");
      const blocked = yield* Effect.exit(
        service.act({ sessionId: session.sessionId, action: { kind: "read" } }),
      );
      expect(Exit.isFailure(blocked)).toBe(true);
      expect(actions.filter((action) => action.kind === "read")).toHaveLength(
        readsBeforeNavigation,
      );
      const status = yield* service.status;
      const updated = status.sessions.find((item) => item.sessionId === session.sessionId);
      expect(updated?.lastError).toContain("outside the allowed sites");
      expect(updated?.audit.some((entry) => entry.action === "scope_blocked")).toBe(true);
      browser.socket.close();
    }).pipe(Effect.provide(testLayer), Effect.scoped),
  );

  it.effect("requires a one-time user share grant before opening an existing tab", () =>
    Effect.gen(function* () {
      const service = yield* BrowserExtensionService;
      const pairing = yield* service.pairStart({});
      const browser = yield* Effect.promise(() =>
        connectPairedBrowser(pairing.relayPort, pairing.code),
      );
      const actions = answerCommands(
        browser.socket,
        githubResponder(() => "https://github.com/"),
      );
      const missingGrant = yield* Effect.exit(
        service.open({
          url: "https://github.com/notifications",
          allowedOrigins: ["github.com"],
          shareId: "not-a-real-share",
        }),
      );
      expect(Exit.isFailure(missingGrant)).toBe(true);
      expect(actions).toHaveLength(0);

      browser.socket.send(
        JSON.stringify({
          type: "shareTab",
          shareId: "share-invalid",
          tabId: 76,
          windowId: 7,
          url: "chrome://settings",
          title: "Settings",
        }),
      );
      yield* Effect.promise(() =>
        browser.waitFor(
          (message) => message.type === "shareTabRejected" && message.shareId === "share-invalid",
        ),
      );
      expect((yield* service.status).sharedTabs).toEqual([]);

      browser.socket.send(
        JSON.stringify({
          type: "shareTab",
          shareId: "share-one",
          tabId: 77,
          windowId: 7,
          url: "https://github.com/notifications",
          title: "Notifications",
        }),
      );
      yield* Effect.promise(() =>
        browser.waitFor(
          (message) => message.type === "sharedTab" && message.shareId === "share-one",
        ),
      );
      const session = yield* service.open({
        url: "https://github.com/notifications",
        allowedOrigins: ["github.com"],
        shareId: "share-one",
      });
      expect(session.tabs[0]?.sharedByUser).toBe(true);
      expect(actions[0]).toMatchObject({ kind: "open", shareId: "share-one", sharedTabId: 77 });

      const reused = yield* Effect.exit(
        service.open({
          url: "https://github.com/notifications",
          allowedOrigins: ["github.com"],
          shareId: "share-one",
        }),
      );
      expect(Exit.isFailure(reused)).toBe(true);
      expect(actions).toHaveLength(1);

      browser.socket.send(
        JSON.stringify({
          type: "shareTab",
          shareId: "share-two",
          tabId: 78,
          windowId: 7,
          url: "https://github.com/issues",
          title: "Issues",
        }),
      );
      yield* Effect.promise(() =>
        browser.waitFor(
          (message) => message.type === "sharedTab" && message.shareId === "share-two",
        ),
      );
      expect((yield* service.status).sharedTabs.map((grant) => grant.shareId)).toEqual([
        "share-two",
      ]);
      const revoked = yield* service.revokeSharedTabs({});
      expect(revoked.removed).toBe(1);
      expect((yield* service.status).sharedTabs).toEqual([]);
      expect(actions.some((action) => action.kind === "revokeSharedTabs")).toBe(true);
      browser.socket.close();
    }).pipe(Effect.provide(testLayer), Effect.scoped),
  );

  it.effect("keeps a failed browser stop visible instead of reporting it stopped", () =>
    Effect.gen(function* () {
      const service = yield* BrowserExtensionService;
      const pairing = yield* service.pairStart({});
      const browser = yield* Effect.promise(() =>
        connectPairedBrowser(pairing.relayPort, pairing.code),
      );
      let failStops = true;
      answerCommands(browser.socket, (action) => {
        if (action.kind === "stop" && failStops) return { ok: false, error: "browser busy" };
        return githubResponder(() => "https://github.com/")(action);
      });
      const session = yield* service.open({
        url: "https://github.com/",
        allowedOrigins: ["github.com"],
      });
      const failedStop = yield* Effect.exit(
        service.stop({ sessionId: session.sessionId, reason: "done" }),
      );
      expect(Exit.isFailure(failedStop)).toBe(true);
      const statusAfterFailure = yield* service.status;
      const failed = statusAfterFailure.sessions.find(
        (item) => item.sessionId === session.sessionId,
      );
      expect(failed?.state).toBe("failed");
      expect(failed?.lastError).toContain("did not acknowledge");
      expect(failed?.audit.some((entry) => entry.action === "stop_failed")).toBe(true);

      failStops = false;
      const stopped = yield* service.stop({ sessionId: session.sessionId, reason: "retry" });
      expect(stopped?.state).toBe("stopped");
      const statusAfterRetry = yield* service.status;
      expect(statusAfterRetry.sessions.some((item) => item.sessionId === session.sessionId)).toBe(
        false,
      );
      browser.socket.close();
    }).pipe(Effect.provide(testLayer), Effect.scoped),
  );
});
