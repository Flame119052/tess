// oxlint-disable effecttsgo/global-date, effecttsgo/global-date-in-effect, effecttsgo/global-json-in-effect, effecttsgo/global-timers, effecttsgo/node-builtin-import, effecttsgo/run-effect-inside-effect, effecttsgo/try-catch-in-effect-gen -- Browser callbacks use the Node socket, wall clock and promise runtime outside Effect fibers.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeWS from "@effect/platform-node/NodeWS";
import { getPublicSuffix } from "tldts";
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
  type BrowserExtensionSharedTab,
  type BrowserExtensionStatusResult,
  type BrowserExtensionStopInput,
  type BrowserExtensionUnpairInput,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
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

interface SharedTabGrant extends BrowserExtensionSharedTab {
  readonly expiresAtMs: number;
}

interface State {
  readonly browsers: ReadonlyMap<string, BrowserRecord>;
  readonly sessions: ReadonlyMap<string, BrowserExtensionSession>;
  readonly sharedTabs: ReadonlyMap<string, SharedTabGrant>;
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

export const isPrivateHost = (host: string) => {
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

const normalizeOriginPattern = (input: string) => {
  let pattern = input.trim().toLowerCase();
  if (pattern.length === 0 || pattern === "*" || /\s/.test(pattern)) return undefined;

  let scheme: "http" | "https" | undefined;
  const schemeMatch = pattern.match(/^(https?):\/\//);
  if (schemeMatch) {
    scheme = schemeMatch[1] as "http" | "https";
    pattern = pattern.slice(schemeMatch[0].length);
  } else if (/^[a-z][a-z0-9+.-]*:\/\//.test(pattern)) {
    return undefined;
  }

  const wildcard = pattern.startsWith("*.");
  if (wildcard) pattern = pattern.slice(2);
  if (pattern.length === 0 || pattern.includes("*")) return undefined;

  let rule: URL;
  try {
    rule = new URL(`${scheme ?? "http"}://${pattern}`);
  } catch {
    return undefined;
  }
  if (
    rule.username !== "" ||
    rule.password !== "" ||
    rule.pathname !== "/" ||
    rule.search !== "" ||
    rule.hash !== ""
  ) {
    return undefined;
  }

  const host = rule.hostname.toLowerCase().replace(/\.$/, "");
  if (host.length === 0) return undefined;
  if (wildcard) {
    const publicSuffix = getPublicSuffix(host, { allowPrivateDomains: true });
    if (publicSuffix === null || publicSuffix === host) return undefined;
  }

  const canonicalHost = host.endsWith(".") ? host.slice(0, -1) : host;
  const canonical = `${canonicalHost}${rule.port === "" ? "" : `:${rule.port}`}`;
  return `${scheme === undefined ? "" : `${scheme}://`}${wildcard ? "*." : ""}${canonical}`;
};

export const normalizeOriginPatterns = (patterns: ReadonlyArray<string>) => {
  const normalized: Array<string> = [];
  for (const pattern of patterns) {
    const value = normalizeOriginPattern(pattern);
    if (value === undefined) return undefined;
    if (!normalized.includes(value)) normalized.push(value);
  }
  return normalized;
};

export const originAllowed = (rawUrl: string, patterns: ReadonlyArray<string>) => {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  let exactPrivate = false;
  const matched = patterns.some((raw) => {
    const normalized = normalizeOriginPattern(raw);
    if (normalized === undefined) return false;

    let pattern = normalized;
    let scheme: "http" | "https" | undefined;
    const schemeMatch = pattern.match(/^(https?):\/\//);
    if (schemeMatch) {
      scheme = schemeMatch[1] as "http" | "https";
      pattern = pattern.slice(schemeMatch[0].length);
    }
    const wildcard = pattern.startsWith("*.");
    if (wildcard) pattern = pattern.slice(2);

    const ruleProtocol = scheme ?? (url.protocol === "https:" ? "https" : "http");
    try {
      const rule = new URL(`${ruleProtocol}://${pattern}`);
      const ruleHost = rule.hostname.toLowerCase().replace(/\.$/, "");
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
    readonly revokeSharedTabs: (input: {
      readonly browserId?: string;
    }) => Effect.Effect<{ readonly removed: number }, BrowserExtensionError>;
    readonly events: Stream.Stream<BrowserExtensionEvent>;
  }
>()("t3/browserExtension/BrowserExtensionService") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const events = yield* PubSub.unbounded<BrowserExtensionEvent>();
  const lock = yield* Semaphore.make(1);
  const stateRef = yield* Ref.make<State>({
    browsers: new Map(),
    sessions: new Map(),
    sharedTabs: new Map(),
  });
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
    sharedTabs: Array.from(state.sharedTabs.values())
      .filter((grant) => grant.expiresAtMs > Date.now())
      .map(({ expiresAtMs: _expiresAtMs, ...grant }) => grant),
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
        sharedTabs: new Map(),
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

  const recordSharedTab = async (browserId: string, message: Record<string, unknown>) => {
    if (
      typeof message.shareId !== "string" ||
      message.shareId.trim().length === 0 ||
      message.shareId !== message.shareId.trim() ||
      message.shareId.length > 96 ||
      typeof message.tabId !== "number" ||
      !Number.isInteger(message.tabId) ||
      message.tabId <= 0 ||
      typeof message.url !== "string" ||
      typeof message.title !== "string"
    ) {
      return false;
    }
    try {
      const protocol = new URL(message.url).protocol;
      if (protocol !== "http:" && protocol !== "https:") return false;
    } catch {
      return false;
    }
    const current = await readState();
    const existing = current.sharedTabs.get(message.shareId);
    if (existing !== undefined && existing.browserId !== browserId) return false;
    const sharedAtMs = Date.now();
    const expiresAtMs = sharedAtMs + CODE_TTL_MS;
    const grant: SharedTabGrant = {
      shareId: message.shareId,
      browserId,
      tabId: message.tabId,
      ...(typeof message.windowId === "number" &&
      Number.isInteger(message.windowId) &&
      message.windowId > 0
        ? { windowId: message.windowId }
        : {}),
      url: message.url,
      title: message.title,
      sharedAt: new Date(sharedAtMs).toISOString(),
      expiresAt: new Date(expiresAtMs).toISOString(),
      expiresAtMs,
    };
    await Effect.runPromise(
      Ref.update(stateRef, (state) => ({
        ...state,
        sharedTabs: new Map(state.sharedTabs).set(grant.shareId, grant),
      })).pipe(Effect.andThen(statusEvent)),
    );
    return true;
  };

  const clearSharedTabs = async (browserId: string) => {
    await Effect.runPromise(
      Ref.update(stateRef, (state) => {
        const sharedTabs = new Map(state.sharedTabs);
        for (const [shareId, grant] of sharedTabs) {
          if (grant.browserId === browserId) sharedTabs.delete(shareId);
        }
        return { ...state, sharedTabs };
      }).pipe(Effect.andThen(statusEvent)),
    );
  };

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
        if (
          session === undefined ||
          (session.state !== "active" &&
            session.state !== "handoff" &&
            session.state !== "stopping" &&
            session.state !== "failed")
        ) {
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
        if (message.type === "shareTab" && browserId !== undefined) {
          const recorded = await recordSharedTab(browserId, message);
          socket.send(
            JSON.stringify(
              recorded
                ? { type: "sharedTab", shareId: message.shareId }
                : { type: "shareTabRejected", shareId: message.shareId },
            ),
          );
          return;
        }
        if (message.type === "revokeSharedTabs" && browserId !== undefined) {
          await clearSharedTabs(browserId);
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
        if (sockets.get(browserId)?.size === 0) {
          sockets.delete(browserId);
          void clearSharedTabs(browserId);
        }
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

  const pairStart = Effect.fn("BrowserExtensionService.pairStart")(
    (input: BrowserExtensionPairStartInput) =>
      Effect.sync(() => {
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
      }),
  );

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
      const sharedTabs = new Map(state.sharedTabs);
      for (const [shareId, grant] of sharedTabs) {
        if (grant.browserId === input.browserId) sharedTabs.delete(shareId);
      }
      const next = { ...state, browsers, sharedTabs };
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
        const allowedOrigins = normalizeOriginPatterns(input.allowedOrigins);
        if (allowedOrigins === undefined) {
          return yield* error(
            "open",
            "Allowed sites must be exact hosts or narrow wildcard hosts, without paths, credentials, or broad public suffixes.",
          );
        }
        if (allowedOrigins.length === 0) {
          return yield* error(
            "open",
            "Name at least one allowed site before Tess can use your real browser.",
          );
        }
        if (!originAllowed(input.url, allowedOrigins)) {
          return yield* error(
            "open",
            `${input.url} is outside the allowed sites for this browser session.`,
          );
        }
        const browser = yield* chooseBrowser(input.browserId);
        const state = yield* Ref.get(stateRef);
        const grant = input.shareId === undefined ? undefined : state.sharedTabs.get(input.shareId);
        if (input.shareId !== undefined) {
          if (
            grant === undefined ||
            grant.browserId !== browser.browserId ||
            grant.expiresAtMs <= Date.now()
          ) {
            return yield* error(
              "open",
              "That tab was not explicitly shared with Tess, or the share expired. Share it again from the browser extension.",
              { browserId: browser.browserId },
            );
          }
          yield* Ref.update(stateRef, (current) => {
            const sharedTabs = new Map(current.sharedTabs);
            sharedTabs.delete(grant.shareId);
            return { ...current, sharedTabs };
          });
        }

        const sessionId = id("page");
        const result = yield* Effect.tryPromise({
          try: () =>
            sendCommand(browser.browserId, {
              kind: "open",
              sessionId,
              url: input.url,
              allowedOrigins,
              ...(grant === undefined ? {} : { shareId: grant.shareId, sharedTabId: grant.tabId }),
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
          allowedOrigins,
          tabs: [
            {
              tabId: typeof record.tabId === "number" ? record.tabId : 1,
              ...(typeof record.windowId === "number" ? { windowId: record.windowId } : {}),
              ...(typeof record.groupId === "number" ? { groupId: record.groupId } : {}),
              url: typeof record.url === "string" ? record.url : input.url,
              title: typeof record.title === "string" ? record.title : "",
              sharedByUser: grant !== undefined,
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

  const tabIdForAction = (
    session: BrowserExtensionSession,
    action: BrowserExtensionActInput["action"],
  ) => {
    const explicit = "tabId" in action ? action.tabId : undefined;
    return explicit ?? session.tabs[0]?.tabId;
  };

  const mergeObservedTab = (
    session: BrowserExtensionSession,
    result: unknown,
    fallbackTabId?: number,
  ): BrowserExtensionSession => {
    if (result === null || typeof result !== "object") return session;
    const record = result as Record<string, unknown>;
    const tabId = typeof record.tabId === "number" ? record.tabId : fallbackTabId;
    if (tabId === undefined) return session;
    const existing = session.tabs.find((tab) => tab.tabId === tabId);
    const url = typeof record.url === "string" ? record.url : existing?.url;
    if (url === undefined) return session;
    const tab = {
      tabId,
      ...(typeof record.windowId === "number"
        ? { windowId: record.windowId }
        : existing?.windowId !== undefined
          ? { windowId: existing.windowId }
          : {}),
      ...(typeof record.groupId === "number"
        ? { groupId: record.groupId }
        : existing?.groupId !== undefined
          ? { groupId: existing.groupId }
          : {}),
      url,
      title: typeof record.title === "string" ? record.title : (existing?.title ?? ""),
      sharedByUser:
        typeof record.sharedByUser === "boolean"
          ? record.sharedByUser
          : (existing?.sharedByUser ?? false),
    };
    const tabs = existing
      ? session.tabs.map((candidate) => (candidate.tabId === tabId ? tab : candidate))
      : [...session.tabs, tab];
    return { ...session, tabs };
  };

  const requiresLiveOriginCheck = (action: BrowserExtensionActInput["action"]) =>
    action.kind === "read" ||
    action.kind === "screenshot" ||
    action.kind === "click" ||
    action.kind === "type" ||
    action.kind === "scroll" ||
    action.kind === "continue";

  const act = Effect.fn("BrowserExtensionService.act")(function* (input: BrowserExtensionActInput) {
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const session = yield* requireSession(input.sessionId);
        if (
          session.state === "stopped" ||
          session.state === "stopping" ||
          session.state === "failed"
        ) {
          return yield* error("act", `Cannot act while the browser session is ${session.state}.`, {
            sessionId: input.sessionId,
          });
        }
        if (session.state === "handoff" && input.action.kind !== "continue") {
          return yield* error(
            "act",
            "The user has control of this browser session. Tess cannot read or act until the user continues.",
            { sessionId: input.sessionId },
          );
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

        const explicitTabId = "tabId" in input.action ? input.action.tabId : undefined;
        if (
          explicitTabId !== undefined &&
          !session.tabs.some((tab) => tab.tabId === explicitTabId)
        ) {
          return yield* error("act", "That tab is not part of this paired-browser session.", {
            sessionId: input.sessionId,
          });
        }

        let currentSession = session;
        const actionTabId = tabIdForAction(session, input.action);
        if (requiresLiveOriginCheck(input.action)) {
          if (actionTabId === undefined) {
            return yield* error("act", "This browser session does not control a tab yet.", {
              sessionId: input.sessionId,
            });
          }
          const inspectionExit = yield* Effect.exit(
            Effect.tryPromise({
              try: () =>
                sendCommand(session.browserId, {
                  kind: "inspect",
                  sessionId: input.sessionId,
                  tabId: actionTabId,
                  allowedOrigins: session.allowedOrigins,
                }),
              catch: (cause) =>
                error("act", cause instanceof Error ? cause.message : String(cause), {
                  sessionId: input.sessionId,
                }),
            }),
          );
          if (Exit.isFailure(inspectionExit)) {
            return yield* error(
              "act",
              "The browser extension did not report the live page location, so Tess did not act.",
              { sessionId: input.sessionId },
            );
          }
          const inspection = inspectionExit.value;
          const inspectedUrl =
            inspection !== null && typeof inspection === "object" && "url" in inspection
              ? (inspection as { readonly url?: unknown }).url
              : undefined;
          if (typeof inspectedUrl !== "string") {
            return yield* error(
              "act",
              "The browser extension did not include the live page location, so Tess did not act.",
              { sessionId: input.sessionId },
            );
          }
          currentSession = mergeObservedTab(session, inspection, actionTabId);
          if (!originAllowed(inspectedUrl, session.allowedOrigins)) {
            const reason = `The page is now ${inspectedUrl}, outside the allowed sites for this browser session.`;
            const blocked = audit(
              { ...currentSession, lastError: reason },
              "scope_blocked",
              inspectedUrl,
            );
            yield* updateSession(blocked);
            yield* publish({
              type: "error",
              sessionId: input.sessionId,
              message: reason,
              at: now(),
            });
            return yield* error("act", reason, { sessionId: input.sessionId });
          }
        }

        const result = yield* Effect.tryPromise({
          try: () =>
            sendCommand(session.browserId, {
              sessionId: input.sessionId,
              ...input.action,
              allowedOrigins: session.allowedOrigins,
            }),
          catch: (cause) =>
            error("act", cause instanceof Error ? cause.message : String(cause), {
              sessionId: input.sessionId,
            }),
        });
        let merged = mergeObservedTab(currentSession, result, actionTabId);
        if (input.action.kind === "closeTab" && actionTabId !== undefined) {
          merged = {
            ...merged,
            tabs: merged.tabs.filter((tab) => tab.tabId !== actionTabId),
          };
        }
        const next = audit(
          {
            ...merged,
            state:
              input.action.kind === "handoff"
                ? "handoff"
                : input.action.kind === "continue"
                  ? "active"
                  : currentSession.state,
            ...(input.action.kind === "handoff" ? { handoffReason: input.action.reason } : {}),
            lastError: null,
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

  const revokeSharedTabs = Effect.fn("BrowserExtensionService.revokeSharedTabs")(function* (input: {
    readonly browserId?: string;
  }) {
    let removed = 0;
    yield* Ref.update(stateRef, (state) => {
      const sharedTabs = new Map(state.sharedTabs);
      for (const [shareId, grant] of sharedTabs) {
        if (input.browserId === undefined || grant.browserId === input.browserId) {
          sharedTabs.delete(shareId);
          removed += 1;
        }
      }
      return { ...state, sharedTabs };
    });
    const browserIds = new Set(
      input.browserId === undefined ? Array.from(sockets.keys()) : [input.browserId],
    );
    yield* Effect.forEach(
      browserIds,
      (browserId) =>
        Effect.tryPromise({
          try: () => sendCommand(browserId, { kind: "revokeSharedTabs" }),
          catch: (cause) =>
            error("revokeSharedTabs", cause instanceof Error ? cause.message : String(cause), {
              browserId,
            }),
        }).pipe(Effect.ignore),
      { discard: true },
    );
    yield* statusEvent;
    return { removed };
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
                (item) =>
                  item.state === "active" ||
                  item.state === "handoff" ||
                  item.state === "stopping" ||
                  item.state === "failed",
              )
            : state.sessions.get(input.sessionId);
        if (!session) return null;
        if (session.state === "stopped") return session;

        const stopping = audit({ ...session, state: "stopping" }, "stop_requested", input.reason);
        yield* updateSession(stopping);
        const stopExit = yield* Effect.exit(
          Effect.tryPromise({
            try: () =>
              sendCommand(session.browserId, { kind: "stop", sessionId: session.sessionId }),
            catch: (cause) =>
              error("stop", cause instanceof Error ? cause.message : String(cause), {
                sessionId: session.sessionId,
              }),
          }),
        );
        if (Exit.isFailure(stopExit)) {
          const reason = "The browser extension did not acknowledge the stop.";
          const failed = audit(
            { ...stopping, state: "failed", lastError: reason },
            "stop_failed",
            input.reason ?? reason,
          );
          yield* updateSession(failed);
          yield* publish({
            type: "error",
            sessionId: session.sessionId,
            message: reason,
            at: now(),
          });
          return yield* error("stop", reason, { sessionId: session.sessionId });
        }

        const stopped = audit(
          { ...stopping, state: "stopped", lastError: null },
          "stop",
          input.reason,
        );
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
    revokeSharedTabs,
    events: Stream.fromPubSub(events),
  });
});

export const layer = Layer.effect(BrowserExtensionService, make);
