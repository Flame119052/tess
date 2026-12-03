/** @effect-diagnostics nodeBuiltinImport:skip-file globalDate:skip-file globalDateInEffect:skip-file globalTimers:skip-file runEffectInsideEffect:skip-file tryCatchInEffectGen:skip-file globalJsonInEffect:skip-file */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeWS from "@effect/platform-node/NodeWS";
import {
  BrowserExtensionError,
  type BrowserExtensionActInput,
  type BrowserExtensionActResult,
  type BrowserExtensionBrowser,
  type BrowserExtensionEvent,
  type BrowserExtensionOpenInput,
  type BrowserExtensionPairStartInput,
  type BrowserExtensionPairStartResult,
  type BrowserExtensionSession,
  type BrowserExtensionStatusResult,
  type BrowserExtensionStopInput,
  type BrowserExtensionUnpairInput,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";

const CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const CODE_TTL_MS = 10 * 60_000;
const MAX_AUDIT = 80;
const now = () => new Date().toISOString();

type Socket = {
  readonly send: (data: string) => void;
  readonly close: () => void;
};

type PendingCommand = {
  readonly resolve: (value: unknown) => void;
  readonly reject: (cause: Error) => void;
  readonly timer: NodeJS.Timeout;
};

interface BrowserRecord extends BrowserExtensionBrowser {
  readonly tokenSecret: string;
}

interface State {
  readonly browsers: ReadonlyMap<string, BrowserRecord>;
  readonly sessions: ReadonlyMap<string, BrowserExtensionSession>;
}

const hash = (value: string) => NodeCrypto.createHash("sha256").update(value).digest("hex");
const token = () => NodeCrypto.randomBytes(32).toString("base64url");
const id = (prefix: string) => `${prefix}-${NodeCrypto.randomUUID()}`;
const error = (operation: string, reason: string, extra: Partial<BrowserExtensionError> = {}) =>
  new BrowserExtensionError({ operation, reason, ...extra });

const normalizeCode = (value: string) => {
  const normalized = value
    .toUpperCase()
    .replace(/[\s-]/g, "")
    .replace(/[IL]/g, "1")
    .replace(/O/g, "0");
  return new RegExp(`^[${CODE_ALPHABET}]{8}$`).test(normalized) ? normalized : undefined;
};
const makeCode = () =>
  Array.from(NodeCrypto.randomBytes(8), (byte) => CODE_ALPHABET[byte & 31]).join("");
const formatCode = (value: string) => value.match(/.{1,4}/g)?.join("-") ?? value;

const isPrivateHost = (host: string) => {
  const value = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (value === "localhost" || value.endsWith(".localhost")) return true;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(value)) {
    const [a = -1, b = -1] = value.split(".").map(Number);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      a >= 224
    );
  }
  return (
    value === "::" ||
    value === "::1" ||
    value.startsWith("fc") ||
    value.startsWith("fd") ||
    value.startsWith("fe80")
  );
};

export const originAllowed = (rawUrl: string, patterns: ReadonlyArray<string>) => {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  const host = url.hostname.toLowerCase();
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  let exactPrivate = false;
  const matched = patterns.some((raw) => {
    const pattern = raw.trim().toLowerCase();
    if (!pattern) return false;
    const wildcard = pattern.startsWith("*.");
    const withoutWildcard = wildcard ? pattern.slice(2) : pattern;
    const withScheme = withoutWildcard.includes("://")
      ? withoutWildcard
      : `${url.protocol}//${withoutWildcard}`;
    try {
      const rule = new URL(withScheme);
      const ruleHost = rule.hostname.toLowerCase();
      const rulePort = rule.port || (rule.protocol === "https:" ? "443" : "80");
      if (rule.protocol !== url.protocol || rulePort !== port) return false;
      const hostMatches = wildcard
        ? host === ruleHost || host.endsWith(`.${ruleHost}`)
        : host === ruleHost;
      if (hostMatches && !wildcard) exactPrivate = true;
      return hostMatches;
    } catch {
      return false;
    }
  });
  return matched && (!isPrivateHost(host) || exactPrivate);
};

export class BrowserExtensionService extends Context.Service<
  BrowserExtensionService,
  {
    readonly pairStart: (
      input: BrowserExtensionPairStartInput,
    ) => Effect.Effect<BrowserExtensionPairStartResult, BrowserExtensionError>;
    readonly status: Effect.Effect<BrowserExtensionStatusResult, BrowserExtensionError>;
    readonly unpair: (
      input: BrowserExtensionUnpairInput,
    ) => Effect.Effect<{ readonly removed: boolean }, BrowserExtensionError>;
    readonly open: (
      input: BrowserExtensionOpenInput,
    ) => Effect.Effect<BrowserExtensionSession, BrowserExtensionError>;
    readonly act: (
      input: BrowserExtensionActInput,
    ) => Effect.Effect<BrowserExtensionActResult, BrowserExtensionError>;
    readonly stop: (
      input: BrowserExtensionStopInput,
    ) => Effect.Effect<BrowserExtensionSession | null, BrowserExtensionError>;
    readonly events: Stream.Stream<BrowserExtensionEvent>;
  }
>()("t3/browserExtension/BrowserExtensionService") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const events = yield* PubSub.unbounded<BrowserExtensionEvent>();
  const lock = yield* Semaphore.make(1);
  const stateRef = yield* Ref.make<State>({ browsers: new Map(), sessions: new Map() });
  const sockets = new Map<string, Set<Socket>>();
  const pendingCommands = new Map<string, PendingCommand>();
  const pendingCodes = new Map<string, { expiresAt: number; label?: string }>();
  const storePath = NodePath.join(config.stateDir, "tess-browser-extension.json");

  const publish = (event: BrowserExtensionEvent) =>
    PubSub.publish(events, event).pipe(Effect.asVoid);
  const publicStatus = (state: State, relayPort: number): BrowserExtensionStatusResult => ({
    relayPort,
    browsers: Array.from(state.browsers.values()).map(
      ({ tokenSecret: _tokenSecret, ...browser }) => ({
        ...browser,
        connected: sockets.has(browser.browserId),
      }),
    ),
    sessions: Array.from(state.sessions.values()).filter((session) => session.state !== "stopped"),
  });

  const persist = (state: State) => {
    try {
      NodeFS.mkdirSync(NodePath.dirname(storePath), { recursive: true, mode: 0o700 });
      const temporary = `${storePath}.tmp`;
      NodeFS.writeFileSync(
        temporary,
        JSON.stringify({ browsers: Array.from(state.browsers.values()) }, null, 2),
        { mode: 0o600 },
      );
      NodeFS.renameSync(temporary, storePath);
    } catch {}
  };
  try {
    const parsed = JSON.parse(NodeFS.readFileSync(storePath, "utf8")) as {
      browsers?: BrowserRecord[];
    };
    if (Array.isArray(parsed.browsers)) {
      yield* Ref.set(stateRef, {
        browsers: new Map(parsed.browsers.map((browser) => [browser.browserId, browser])),
        sessions: new Map(),
      });
    }
  } catch {}

  const server = yield* Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<NodeWS.WebSocketServer>((resolve, reject) => {
          const created: NodeWS.WebSocketServer = new NodeWS.WebSocketServer(
            { host: "127.0.0.1", port: 0 },
            () => resolve(created),
          );
          created.once("error", reject);
        }),
    ),
    (server) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            for (const client of server.clients) client.terminate();
            server.close(() => resolve());
          }),
      ),
  );
  const address = server.address();
  const relayPort = typeof address === "object" && address ? address.port : 0;
  if (relayPort <= 0)
    return yield* error("start", "The browser-extension relay did not bind a local port.");

  const statusEvent = Effect.gen(function* () {
    const state = yield* Ref.get(stateRef);
    yield* publish({ type: "status", status: publicStatus(state, relayPort) });
  });

  const sendCommand = (browserId: string, action: unknown) =>
    new Promise<unknown>((resolve, reject) => {
      const targets = sockets.get(browserId);
      const socket = targets?.values().next().value as Socket | undefined;
      if (!socket) {
        reject(new Error("The paired browser is not connected."));
        return;
      }
      const requestId = id("cmd");
      const timer = setTimeout(() => {
        pendingCommands.delete(requestId);
        reject(new Error("The browser extension timed out."));
      }, 15_000);
      pendingCommands.set(requestId, { resolve, reject, timer });
      socket.send(JSON.stringify({ type: "command", requestId, action }));
    });

  const readState = () => Effect.runPromise(Ref.get(stateRef));
  const writeBrowser = async (browser: BrowserRecord) => {
    await Effect.runPromise(
      Ref.update(stateRef, (state) => {
        const next = {
          ...state,
          browsers: new Map(state.browsers).set(browser.browserId, browser),
        };
        persist(next);
        return next;
      }).pipe(Effect.andThen(statusEvent)),
    );
  };

  const markUserStop = async (sessionId: string) => {
    let stopped: BrowserExtensionSession | undefined;
    await Effect.runPromise(
      Ref.update(stateRef, (state) => {
        const session = state.sessions.get(sessionId);
        if (session === undefined || (session.state !== "active" && session.state !== "handoff")) {
          return state;
        }
        const at = now();
        stopped = {
          ...session,
          state: "stopped",
          updatedAt: at,
          audit: [
            ...session.audit,
            { at, action: "stop", detail: "stopped from the browser" },
          ].slice(-MAX_AUDIT),
        };
        return {
          ...state,
          sessions: new Map(state.sessions).set(sessionId, stopped),
        };
      }).pipe(
        Effect.andThen(statusEvent),
        Effect.andThen(
          stopped === undefined
            ? Effect.void
            : publish({
                type: "activity",
                sessionId,
                action: "stop",
                at: now(),
                detail: "stopped from the browser",
              }),
        ),
      ),
    );
  };

  server.on("connection", (socket) => {
    let browserId: string | undefined;
    const nonce = NodeCrypto.randomBytes(24).toString("base64url");
    socket.send(JSON.stringify({ type: "challenge", nonce }));
    const wire: Socket = {
      send: (data) => socket.send(data),
      close: () => socket.close(),
    };
    socket.on("message", (data) => {
      void (async () => {
        let message: Record<string, unknown>;
        try {
          message = JSON.parse(String(data)) as Record<string, unknown>;
        } catch {
          return;
        }
        if (message.type === "hello") {
          const browserName =
            typeof message.browserName === "string" ? message.browserName : "Browser";
          const state = await readState();
          if (typeof message.proof === "string" && typeof message.browserId === "string") {
            const browser = state.browsers.get(message.browserId);
            const expected =
              browser === undefined
                ? ""
                : NodeCrypto.createHmac("sha256", browser.tokenSecret).update(nonce).digest("hex");
            if (
              browser &&
              expected.length === message.proof.length &&
              NodeCrypto.timingSafeEqual(Buffer.from(expected), Buffer.from(message.proof))
            ) {
              browserId = browser.browserId;
              if (!sockets.has(browserId)) sockets.set(browserId, new Set());
              sockets.get(browserId)!.add(wire);
              void writeBrowser({ ...browser, name: browserName, lastSeenAt: now() });
              socket.send(JSON.stringify({ type: "ready", browserId }));
              return;
            }
            socket.send(JSON.stringify({ type: "error", error: "unpaired" }));
            socket.close();
            return;
          }
          const code = typeof message.code === "string" ? normalizeCode(message.code) : undefined;
          const key = code === undefined ? undefined : hash(code);
          const pending = key === undefined ? undefined : pendingCodes.get(key);
          if (!key || !pending || pending.expiresAt < Date.now()) {
            socket.send(JSON.stringify({ type: "error", error: "invalid_pairing_code" }));
            socket.close();
            return;
          }
          pendingCodes.delete(key);
          browserId = id("browser");
          const secret = token();
          const browser: BrowserRecord = {
            browserId,
            name: browserName,
            pairedAt: now(),
            lastSeenAt: now(),
            connected: true,
            tokenSecret: secret,
          };
          void writeBrowser(browser);
          if (!sockets.has(browserId)) sockets.set(browserId, new Set());
          sockets.get(browserId)!.add(wire);
          socket.send(JSON.stringify({ type: "paired", browserId, token: secret }));
          return;
        }
        if (message.type === "userStop" && typeof message.sessionId === "string") {
          await markUserStop(message.sessionId);
          return;
        }
        if (message.type === "result" && typeof message.requestId === "string") {
          const pending = pendingCommands.get(message.requestId);
          if (!pending) return;
          pendingCommands.delete(message.requestId);
          clearTimeout(pending.timer);
          if (message.ok === true) pending.resolve(message.result ?? {});
          else
            pending.reject(
              new Error(
                typeof message.error === "string" ? message.error : "Browser command failed.",
              ),
            );
        }
      })();
    });
    socket.on("close", () => {
      if (browserId) {
        sockets.get(browserId)?.delete(wire);
        if (sockets.get(browserId)?.size === 0) sockets.delete(browserId);
      }
    });
  });

  const audit = (
    session: BrowserExtensionSession,
    action: string,
    detail?: string,
  ): BrowserExtensionSession => ({
    ...session,
    updatedAt: now(),
    audit: [
      ...session.audit,
      { at: now(), action, ...(detail === undefined ? {} : { detail }) },
    ].slice(-MAX_AUDIT),
  });

  const updateSession = (session: BrowserExtensionSession) =>
    Ref.update(stateRef, (state) => ({
      ...state,
      sessions: new Map(state.sessions).set(session.sessionId, session),
    })).pipe(Effect.andThen(statusEvent), Effect.as(session));

  const pairStart = Effect.fn("BrowserExtensionService.pairStart")(function* (
    input: BrowserExtensionPairStartInput,
  ) {
    const code = makeCode();
    const expiresAt = Date.now() + CODE_TTL_MS;
    pendingCodes.set(hash(code), {
      expiresAt,
      ...(input.label === undefined ? {} : { label: input.label }),
    });
    const formatted = formatCode(code);
    return {
      code: formatted,
      pairingText: `${relayPort}:${formatted}`,
      expiresAt: new Date(expiresAt).toISOString(),
      relayPort,
    } satisfies BrowserExtensionPairStartResult;
  });

  const status = Effect.gen(function* () {
    const state = yield* Ref.get(stateRef);
    return publicStatus(state, relayPort);
  });

  const unpair = Effect.fn("BrowserExtensionService.unpair")(function* (
    input: BrowserExtensionUnpairInput,
  ) {
    let removed = false;
    yield* Ref.update(stateRef, (state) => {
      const browsers = new Map(state.browsers);
      removed = browsers.delete(input.browserId);
      const next = { ...state, browsers };
      persist(next);
      return next;
    });
    for (const socket of sockets.get(input.browserId) ?? []) socket.close();
    sockets.delete(input.browserId);
    yield* statusEvent;
    return { removed };
  });

  const chooseBrowser = Effect.fn("BrowserExtensionService.chooseBrowser")(function* (
    requested?: string,
  ) {
    const state = yield* Ref.get(stateRef);
    const browsers = Array.from(state.browsers.values()).filter((browser) =>
      sockets.has(browser.browserId),
    );
    const browser =
      requested === undefined ? browsers[0] : browsers.find((item) => item.browserId === requested);
    if (!browser) {
      return yield* error(
        "open",
        "No paired browser is connected.",
        requested === undefined ? {} : { browserId: requested },
      );
    }
    return browser;
  });

  const open = Effect.fn("BrowserExtensionService.open")(function* (
    input: BrowserExtensionOpenInput,
  ) {
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        if (input.allowedOrigins.length === 0) {
          return yield* error(
            "open",
            "Name at least one allowed site before Tess can use your real browser.",
          );
        }
        if (!originAllowed(input.url, input.allowedOrigins)) {
          return yield* error(
            "open",
            `${input.url} is outside the allowed sites for this browser session.`,
          );
        }
        const browser = yield* chooseBrowser(input.browserId);
        const sessionId = id("page");
        const result = yield* Effect.tryPromise({
          try: () =>
            sendCommand(browser.browserId, {
              kind: "open",
              sessionId,
              url: input.url,
              sharedTabId: input.sharedTabId,
            }),
          catch: (cause) =>
            error("open", cause instanceof Error ? cause.message : String(cause), {
              browserId: browser.browserId,
            }),
        });
        const record =
          result && typeof result === "object" ? (result as Record<string, unknown>) : {};
        const at = now();
        const session: BrowserExtensionSession = {
          sessionId,
          browserId: browser.browserId,
          state: "active",
          createdAt: at,
          updatedAt: at,
          allowedOrigins: input.allowedOrigins,
          tabs: [
            {
              tabId: typeof record.tabId === "number" ? record.tabId : 1,
              ...(typeof record.windowId === "number" ? { windowId: record.windowId } : {}),
              ...(typeof record.groupId === "number" ? { groupId: record.groupId } : {}),
              url: typeof record.url === "string" ? record.url : input.url,
              title: typeof record.title === "string" ? record.title : "",
              sharedByUser: input.sharedTabId !== undefined,
            },
          ],
          audit: [{ at, action: "open", detail: input.url }],
          lastError: null,
        };
        yield* updateSession(session);
        return session;
      }),
    );
  });

  const requireSession = (sessionId: string) =>
    Ref.get(stateRef).pipe(
      Effect.flatMap((state) => {
        const session = state.sessions.get(sessionId);
        return session === undefined
          ? Effect.fail(
              error("session", "No matching paired-browser session is active.", { sessionId }),
            )
          : Effect.succeed(session);
      }),
    );

  const act = Effect.fn("BrowserExtensionService.act")(function* (input: BrowserExtensionActInput) {
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const session = yield* requireSession(input.sessionId);
        if (session.state === "stopped" || session.state === "stopping") {
          return yield* error("act", `Cannot act while the browser session is ${session.state}.`, {
            sessionId: input.sessionId,
          });
        }
        if (
          input.action.kind === "open" &&
          !originAllowed(input.action.url, session.allowedOrigins)
        ) {
          return yield* error(
            "act",
            `${input.action.url} is outside the allowed sites for this browser session.`,
            { sessionId: input.sessionId },
          );
        }
        const result = yield* Effect.tryPromise({
          try: () =>
            sendCommand(session.browserId, { sessionId: input.sessionId, ...input.action }),
          catch: (cause) =>
            error("act", cause instanceof Error ? cause.message : String(cause), {
              sessionId: input.sessionId,
            }),
        });
        const next = audit(
          {
            ...session,
            state:
              input.action.kind === "handoff"
                ? "handoff"
                : input.action.kind === "continue"
                  ? "active"
                  : session.state,
            ...(input.action.kind === "handoff" ? { handoffReason: input.action.reason } : {}),
          },
          input.action.kind,
          input.action.kind === "handoff" ? input.action.reason : undefined,
        );
        yield* updateSession(next);
        yield* publish({
          type: "activity",
          sessionId: input.sessionId,
          action: input.action.kind,
          at: now(),
        });
        return { session: next, result } satisfies BrowserExtensionActResult;
      }),
    );
  });

  const stop = Effect.fn("BrowserExtensionService.stop")(function* (
    input: BrowserExtensionStopInput,
  ) {
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const state = yield* Ref.get(stateRef);
        const session =
          input.sessionId === undefined
            ? Array.from(state.sessions.values()).find(
                (item) => item.state === "active" || item.state === "handoff",
              )
            : state.sessions.get(input.sessionId);
        if (!session) return null;
        yield* Effect.tryPromise({
          try: () => sendCommand(session.browserId, { kind: "stop", sessionId: session.sessionId }),
          catch: () =>
            error("stop", "The browser extension did not acknowledge the stop.", {
              sessionId: session.sessionId,
            }),
        }).pipe(Effect.ignore);
        const stopped = audit({ ...session, state: "stopped" }, "stop", input.reason);
        yield* updateSession(stopped);
        return stopped;
      }),
    );
  });

  yield* Effect.addFinalizer(() => PubSub.shutdown(events));

  return BrowserExtensionService.of({
    pairStart,
    status,
    unpair,
    open,
    act,
    stop,
    events: Stream.fromPubSub(events),
  });
});

export const layer = Layer.effect(BrowserExtensionService, make);
