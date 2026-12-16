import { ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpServer } from "effect/http";
import * as NetAddress from "effect/net/NetAddress";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpProviderSession from "@t3tools/provider-core/server/mcpSession";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- synchronous auth hashing keeps every MCP request off the crypto worker.
import * as NodeCrypto from "node:crypto";

export interface McpCredentialRequest {
  readonly threadId: ThreadId;
  readonly providerInstanceId: ProviderInstanceId;
  /** False omits the preview capability wherever the token is honored. Defaults to full access. */
  readonly browserToolsAvailable?: boolean;
  readonly capabilities?: ReadonlySet<McpInvocationContext.McpCapability>;
  readonly subagent?: boolean;
}

export interface McpIssuedCredential {
  readonly config: McpProviderSession.McpProviderSessionConfig;
}

export interface McpSessionRegistryShape {
  readonly issue: (request: McpCredentialRequest) => Effect.Effect<McpIssuedCredential>;
  readonly resolve: (
    rawToken: string,
  ) => Effect.Effect<McpInvocationContext.McpThreadInvocationScope | undefined>;
  readonly touch: (threadId: ThreadId) => Effect.Effect<void>;
  readonly revokeProviderSession: (providerSessionId: string) => Effect.Effect<void>;
  readonly revokeThread: (threadId: ThreadId) => Effect.Effect<void>;
  readonly revokeAll: Effect.Effect<void>;
}

export class McpSessionRegistry extends Context.Service<
  McpSessionRegistry,
  McpSessionRegistryShape
>()("t3/mcp/McpSessionRegistry") {}

interface AliveMark {
  readonly wallMs: number;
  readonly monotonicMs: number;
}

interface MutableCredentialRecord {
  readonly tokenHash: string;
  readonly scope: McpInvocationContext.McpThreadInvocationScope;
  lastAlive: AliveMark;
  /** Set when a request finds the token idle; only `touch` clears it, whatever the clocks do. */
  expired: boolean;
}

export interface McpSessionRegistryOptions {
  readonly livenessWindowMs?: number;
  /** Drives both the wall and monotonic readings. */
  readonly now?: () => number;
}

/**
 * `/mcp` is outside environment auth, so idle tokens stop authenticating.
 * Keep expired records until explicit revocation: a trusted provider turn can
 * refresh the token its subprocess still holds; MCP requests cannot.
 */
const DEFAULT_LIVENESS_WINDOW_MS = 24 * 60 * 60 * 1_000;

const tokenFromBytes = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64url");

// The larger elapsed reading wins: stepping the wall clock back cannot extend a token,
// and wall time that passes while the host sleeps still counts.
const idleMs = (since: AliveMark, now: AliveMark): number =>
  Math.max(now.wallMs - since.wallMs, now.monotonicMs - since.monotonicMs);

const getHttpMcpEndpointHost = (address: NetAddress.IpAddress): string =>
  NetAddress.isUnspecified(address)
    ? "127.0.0.1"
    : NetAddress.formatUrlHostString(NetAddress.formatIp(address));

const makeWithOptions = Effect.fn("McpSessionRegistry.make")(function* (
  options: McpSessionRegistryOptions = {},
) {
  const random = yield* SecureRandom.SecureRandom;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const environmentId = yield* environment.getEnvironmentId;
  const httpServer = yield* HttpServer.HttpServer;
  const records = new Map<string, MutableCredentialRecord>();
  const tokenHashesByThread = new Map<ThreadId, Set<string>>();
  const tokenHashByProviderSession = new Map<string, string>();
  const { now } = options;
  const currentAliveMark: Effect.Effect<AliveMark> = now
    ? Effect.sync(() => {
        const timestamp = now();
        return { wallMs: timestamp, monotonicMs: timestamp };
      })
    : Effect.zipWith(Clock.currentTimeMillis, Clock.monotonicTimeNanos, (wallMs, nanos) => ({
        wallMs,
        monotonicMs: Number(nanos / 1_000_000n),
      }));
  const livenessWindowMs = options.livenessWindowMs ?? DEFAULT_LIVENESS_WINDOW_MS;
  const endpoint = NetAddress.isInetAddress(httpServer.address)
    ? `http://${getHttpMcpEndpointHost(httpServer.address.address)}:${httpServer.address.port}/mcp`
    : "http://127.0.0.1/mcp";

  const hashTokenSync = (token: string): string =>
    NodeCrypto.createHash("sha256").update(token).digest("hex");

  const issue: McpSessionRegistryShape["issue"] = Effect.fn("McpSessionRegistry.issue")(
    function* (request) {
      const issuedAlive = yield* currentAliveMark;
      const providerSessionId = yield* random.uuidV4();
      const rawToken = yield* random.randomBytes(32).pipe(Effect.map(tokenFromBytes), Effect.orDie);
      const tokenHash = hashTokenSync(rawToken);
      const browserToolsAvailable = request.browserToolsAvailable ?? true;
      const scope: McpInvocationContext.McpThreadInvocationScope = {
        environmentId,
        requestNamespace: providerSessionId,
        thread: {
          threadId: ThreadId.make(request.threadId),
          providerSessionId,
          providerInstanceId: ProviderInstanceId.make(request.providerInstanceId),
          subagent: request.subagent === true,
        },
        client: undefined,
        capabilities: new Set<McpInvocationContext.McpCapability>([
          "orchestration",
          "worktree",
          "pull-requests",
          "issues",
          ...(request.capabilities ?? (browserToolsAvailable ? (["preview"] as const) : [])),
        ]),
        issuedAt: issuedAlive.wallMs,
      };
      records.set(tokenHash, { tokenHash, scope, lastAlive: issuedAlive, expired: false });
      const threadHashes = tokenHashesByThread.get(scope.thread.threadId) ?? new Set<string>();
      threadHashes.add(tokenHash);
      tokenHashesByThread.set(scope.thread.threadId, threadHashes);
      tokenHashByProviderSession.set(providerSessionId, tokenHash);
      return {
        config: {
          environmentId,
          threadId: scope.thread.threadId,
          providerSessionId,
          providerInstanceId: scope.thread.providerInstanceId,
          endpoint,
          authorizationHeader: `Bearer ${rawToken}`,
          browserToolsAvailable: scope.capabilities.has("preview"),
          capabilities: scope.capabilities,
        },
      };
    },
  );

  const resolve: McpSessionRegistryShape["resolve"] = Effect.fnUntraced(function* (rawToken) {
    if (rawToken.length === 0) return undefined;
    const tokenHash = hashTokenSync(rawToken);
    const alive = yield* currentAliveMark;
    const record = records.get(tokenHash);
    if (!record || record.expired) return undefined;
    if (idleMs(record.lastAlive, alive) > livenessWindowMs) {
      record.expired = true;
      return undefined;
    }
    record.lastAlive = alive;
    return record.scope;
  });

  const touch: McpSessionRegistryShape["touch"] = Effect.fnUntraced(function* (threadId) {
    const alive = yield* currentAliveMark;
    for (const tokenHash of tokenHashesByThread.get(threadId) ?? []) {
      const record = records.get(tokenHash);
      if (record !== undefined) {
        record.lastAlive = alive;
        record.expired = false;
      }
    }
  });

  const deleteTokenHash = (tokenHash: string) => {
    const record = records.get(tokenHash);
    if (record === undefined) return;
    records.delete(tokenHash);
    tokenHashByProviderSession.delete(record.scope.thread.providerSessionId);
    const threadHashes = tokenHashesByThread.get(record.scope.thread.threadId);
    threadHashes?.delete(tokenHash);
    if (threadHashes?.size === 0) tokenHashesByThread.delete(record.scope.thread.threadId);
  };

  return McpSessionRegistry.of({
    issue,
    resolve,
    touch,
    revokeProviderSession: Effect.fn("McpSessionRegistry.revokeProviderSession")(
      (providerSessionId) =>
        Effect.sync(() => {
          const tokenHash = tokenHashByProviderSession.get(providerSessionId);
          if (tokenHash !== undefined) deleteTokenHash(tokenHash);
        }),
    ),
    revokeThread: Effect.fn("McpSessionRegistry.revokeThread")((threadId) =>
      Effect.sync(() => {
        for (const tokenHash of Array.from(tokenHashesByThread.get(threadId) ?? [])) {
          deleteTokenHash(tokenHash);
        }
      }),
    ),
    revokeAll: Effect.sync(() => {
      records.clear();
      tokenHashesByThread.clear();
      tokenHashByProviderSession.clear();
    }),
  });
});

let activeMcpSessionRegistry: McpSessionRegistryShape | undefined;

const make = Effect.acquireRelease(
  makeWithOptions().pipe(
    Effect.tap((registry) =>
      Effect.sync(() => {
        activeMcpSessionRegistry = registry;
      }),
    ),
  ),
  (registry) =>
    Effect.sync(() => {
      if (activeMcpSessionRegistry === registry) {
        activeMcpSessionRegistry = undefined;
      }
    }),
);

export const layer = Layer.effect(McpSessionRegistry, make);

export const touchActiveMcpThread = (threadId: ThreadId): Effect.Effect<void> =>
  activeMcpSessionRegistry ? activeMcpSessionRegistry.touch(threadId) : Effect.void;

export const __testing = {
  make: makeWithOptions,
};
