// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-fetch, effecttsgo/effect-fn-opportunity, effecttsgo/global-console, effecttsgo/global-timers -- local process orchestration is intentionally a plain Node demo harness.
import {
  emptyTessEntityPortableState,
  TESS_ENTITY_PEER_ACTIVATE_PATH,
  TESS_ENTITY_PEER_CHANGES_PATH,
  TESS_ENTITY_PEER_CHANGES_SINCE_PATH,
  TESS_ENTITY_PEER_DEACTIVATE_PATH,
  TESS_ENTITY_PEER_HEARTBEAT_PATH,
  TESS_ENTITY_PEER_LEASE_PATH,
  TESS_ENTITY_PEER_PIN_PATH,
  TESS_ENTITY_PEER_MEMBERSHIP_PATH,
  TESS_ENTITY_PEER_MERGE_OFFLINE_PATH,
  TESS_ENTITY_PEER_MACHINE_SETUP_PATH,
  TESS_ENTITY_PEER_SECRET_HANDOFF_PATH,
  TESS_ENTITY_PEER_SECRET_HANDOFF_PREPARE_PATH,
  TESS_ENTITY_PEER_SNAPSHOT_PATH,
  TessEntityActivateRequest,
  TessEntityAppendChangesRequest,
  TessEntityChangesSinceRequest,
  TessEntityDeactivateRequest,
  TessEntityHeartbeat,
  TessEntityInstallSnapshotRequest,
  TessEntityMoveRequest,
  TessEntitySecretHandoffRequest,
  TessEntityWriteLeaseRequest,
  TessEntityWritePinRequest,
  type TessEntityChangesSinceResponse,
  type TessEntityHost,
  type TessEntityMergeOfflineResponse,
  type TessEntityPortableState,
  type TessEntitySecretHandoffPrepareResponse,
  type TessEntityWriteLeaseResponse,
  type TessEntityWritePinResponse,
  type TessEntityPeerMachineSetupResponse,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as NodeChildProcess from "node:child_process";
import * as NodeHttp from "node:http";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import {
  layerWithConfig,
  TessEntityService,
  TessEntityStateProvider,
} from "../src/tess/entity/TessEntityService.ts";
import {
  TessEntityTransport,
  TessEntityTransportError,
} from "../src/tess/entity/TessEntityTransport.ts";

const scriptPath = NodeURL.fileURLToPath(import.meta.url);
const textDecoder = new TextDecoder();

const readyMachineSetup = {
  state: "ready" as const,
  approved: true,
  installed: true,
  versionCompatible: true,
  homeCreated: true,
  models: (
    [
      ["kokoro-onnx-compat", "tts", "Kokoro ONNX compatibility runtime"],
      ["bge-small-en-v1-5", "embedding", "BGE small English v1.5"],
      ["ms-marco-minilm-l-6-v2", "reranker", "MS MARCO MiniLM L6 v2"],
      ["tess-wake-word", "wake", "Tess wake word"],
    ] as const
  ).map(([modelId, role, label]) => ({
    modelId,
    role,
    label,
    installed: true,
    required: true,
    detail: null,
  })),
  ttsTiers: [
    {
      tierId: "local-low",
      label: "Low-RAM local",
      ready: true,
      activeModelId: "kokoro-onnx-compat",
      reasons: [],
    },
  ],
  steps: [],
  installPlan: [],
  detail: null,
  updatedAt: new Date(0).toISOString(),
};

const capabilities = {
  microphone: false,
  camera: false,
  screen: false,
  touchId: false,
  localModels: false,
  foregroundComputerControl: false,
  backgroundWorkspace: true,
  visibleBrowser: false,
  headlessBrowser: true,
  workers: true,
};

const hostRecord = (input: {
  readonly hostId: string;
  readonly label: string;
  readonly url: string;
}): TessEntityHost => ({
  hostId: input.hostId,
  environmentId: null,
  kind: "other",
  label: input.label,
  urls: [input.url],
  capabilities,
  lastSeenAt: new Date().toISOString(),
  stateVersion: 0,
  reachable: true,
  machineSetup: readyMachineSetup,
});

const portableFor = (text: string): TessEntityPortableState => ({
  ...emptyTessEntityPortableState,
  conversations:
    text.length === 0
      ? []
      : [
          {
            sessionId: "default",
            messages: [
              { role: "user", content: text },
              { role: "assistant", content: `Tess remembers: ${text}` },
            ],
            updatedAt: new Date(0).toISOString(),
          },
        ],
});

const conversationText = (state: TessEntityPortableState) =>
  state.conversations[0]?.messages[0]?.content ?? "";

const json = (response: NodeHttp.ServerResponse, status: number, value: unknown) => {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(JSON.stringify(value));
};

const readBody = async (request: NodeHttp.IncomingMessage): Promise<unknown> => {
  const chunks: Uint8Array[] = [];
  for await (const chunk of request) {
    chunks.push(typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk);
  }
  if (chunks.length === 0) return {};
  const bytes = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
  const text = textDecoder.decode(bytes);
  return text.length === 0 ? {} : (JSON.parse(text) as unknown);
};

const errorDetails = (error: unknown) =>
  error instanceof Error
    ? error.message
    : typeof error === "object" && error !== null && "message" in error
      ? String(error.message)
      : String(error);

const postJson = async <A>(url: string, body: unknown): Promise<A> => {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}: ${text.slice(0, 240)}`);
  }
  return (text.length === 0 ? {} : JSON.parse(text)) as A;
};

const getJson = async <A>(url: string): Promise<A> => {
  const response = await fetch(url, { headers: { accept: "application/json" } });
  const text = await response.text();
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${text.slice(0, 240)}`);
  return JSON.parse(text) as A;
};

interface ChildOptions {
  readonly hostId: string;
  readonly label: string;
  readonly port: number;
  readonly stateDir: string;
  readonly peerId: string;
  readonly peerLabel: string;
  readonly peerPort: number;
}

const makeDemoTransport = (): TessEntityTransport["Service"] => {
  const post = <A>(
    target: TessEntityHost,
    operation: string,
    path: string,
    body: unknown,
  ): Effect.Effect<A, TessEntityTransportError> =>
    Effect.tryPromise({
      try: async () => {
        const baseUrl = target.urls[0];
        if (baseUrl === undefined) throw new Error("The demo host has no URL.");
        return await postJson<A>(`${baseUrl.replace(/\/$/, "")}${path}`, body);
      },
      catch: (cause) =>
        new TessEntityTransportError({
          hostId: target.hostId,
          operation,
          detail: cause instanceof Error ? cause.message : String(cause),
        }),
    });
  return TessEntityTransport.of({
    heartbeat: (target, heartbeat) =>
      post<{ readonly receivedAtMs: number; readonly processingMs?: number }>(
        target,
        "heartbeat",
        TESS_ENTITY_PEER_HEARTBEAT_PATH,
        heartbeat,
      ).pipe(Effect.map((receipt) => ({ ...receipt, processingMs: receipt.processingMs ?? 0 }))),
    writeLease: (target, lease) =>
      post<TessEntityWriteLeaseResponse>(target, "writeLease", TESS_ENTITY_PEER_LEASE_PATH, {
        lease,
      }),
    writePin: (target, pin) =>
      post<TessEntityWritePinResponse>(target, "writePin", TESS_ENTITY_PEER_PIN_PATH, { pin }),
    writeMembership: (target, membership) =>
      post(target, "writeMembership", TESS_ENTITY_PEER_MEMBERSHIP_PATH, { membership }),
    installSnapshot: (target, snapshot) =>
      post(target, "installSnapshot", TESS_ENTITY_PEER_SNAPSHOT_PATH, { snapshot }).pipe(
        Effect.asVoid,
      ),
    appendChanges: (target, changes) =>
      post(target, "appendChanges", TESS_ENTITY_PEER_CHANGES_PATH, { changes }).pipe(Effect.asVoid),
    changesSince: (target, sequence) =>
      post<TessEntityChangesSinceResponse>(
        target,
        "changesSince",
        TESS_ENTITY_PEER_CHANGES_SINCE_PATH,
        { sequence },
      ),
    mergeOfflineChanges: (target, batch) =>
      post<TessEntityMergeOfflineResponse>(
        target,
        "mergeOfflineChanges",
        TESS_ENTITY_PEER_MERGE_OFFLINE_PATH,
        { batch },
      ),
    activate: (target, request) =>
      post(target, "activate", TESS_ENTITY_PEER_ACTIVATE_PATH, request).pipe(Effect.asVoid),
    deactivate: (target, request) =>
      post(target, "deactivate", TESS_ENTITY_PEER_DEACTIVATE_PATH, request).pipe(Effect.asVoid),
    prepareSecretHandoff: (target) =>
      post<TessEntitySecretHandoffPrepareResponse>(
        target,
        "prepareSecretHandoff",
        TESS_ENTITY_PEER_SECRET_HANDOFF_PREPARE_PATH,
        {},
      ),
    receiveSecretHandoff: (target, request) =>
      post(target, "receiveSecretHandoff", TESS_ENTITY_PEER_SECRET_HANDOFF_PATH, request).pipe(
        Effect.asVoid,
      ),
    machineSetup: (target, request) =>
      post<TessEntityPeerMachineSetupResponse>(
        target,
        "machineSetup",
        TESS_ENTITY_PEER_MACHINE_SETUP_PATH,
        request,
      ),
  });
};

const runEffect = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);

const runChild = async (options: ChildOptions) => {
  let currentText = "";
  let mode: "active" | "standby" | "quiesced" = "standby";
  const stateProvider = TessEntityStateProvider.of({
    capture: Effect.sync(() => portableFor(currentText)),
    changeSignature: Effect.sync(() => currentText),
    restore: (state) =>
      Effect.sync(() => {
        currentText = conversationText(state);
      }),
    quiesce: Effect.sync(() => {
      mode = "quiesced";
    }),
    activate: Effect.sync(() => {
      mode = "active";
    }),
    deactivate: Effect.sync(() => {
      mode = "standby";
    }),
    exportConnectorSecrets: Effect.succeed([]),
    importConnectorSecrets: () => Effect.void,
    recordOfflineMergeConflict: () => Effect.void,
    listOfflineMergeConflicts: Effect.succeed([]),
    readOfflineMergeConflict: () => Effect.succeed(null),
  });
  const localUrl = `http://127.0.0.1:${options.port}`;
  const peerUrl = `http://127.0.0.1:${options.peerPort}`;
  const layer = layerWithConfig({
    stateDir: options.stateDir,
    localHost: {
      hostId: options.hostId,
      environmentId: null,
      kind: "other",
      label: options.label,
      urls: [localUrl],
      capabilities,
    },
    leaseDurationMs: 30_000,
    heartbeatIntervalMs: 1_000,
  }).pipe(
    Layer.provide(Layer.succeed(TessEntityTransport, makeDemoTransport())),
    Layer.provide(Layer.succeed(TessEntityStateProvider, stateProvider)),
  );
  const context = await runEffect(Layer.build(layer).pipe(Effect.scoped));
  const service = Context.get(context, TessEntityService);
  await runEffect(
    service.registerHost(
      hostRecord({ hostId: options.peerId, label: options.peerLabel, url: peerUrl }),
    ),
  );

  const decode = Schema.decodeUnknownSync;
  const respondEffect = async <A, E>(
    response: NodeHttp.ServerResponse,
    effect: Effect.Effect<A, E>,
    okStatus = 200,
  ) => {
    try {
      json(response, okStatus, await runEffect(effect));
    } catch (error) {
      json(response, 500, { error: errorDetails(error) });
    }
  };

  const server = NodeHttp.createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? "/", localUrl);
      if (request.method === "GET" && url.pathname === "/status") {
        await respondEffect(response, service.getStatus);
        return;
      }
      if (request.method === "GET" && url.pathname === "/demo/value") {
        await respondEffect(
          response,
          Effect.map(service.getStatus, (status) => ({ mode, text: currentText, status })),
        );
        return;
      }
      if (request.method === "GET" && url.pathname === "/demo/log") {
        await respondEffect(response, service.getLog);
        return;
      }
      if (request.method !== "POST") {
        json(response, 404, { error: "not found" });
        return;
      }
      const body = await readBody(request);
      if (url.pathname === "/demo/recover") {
        await respondEffect(response, service.recoverNow);
        return;
      }
      if (url.pathname === "/demo/publish") {
        const text =
          typeof body === "object" && body !== null && "text" in body ? String(body.text) : "";
        currentText = text;
        await respondEffect(response, service.publishLocalState({ waitForReplication: true }));
        return;
      }
      if (url.pathname === "/demo/move") {
        await respondEffect(response, service.moveNow(decode(TessEntityMoveRequest)(body)));
        return;
      }
      if (url.pathname === TESS_ENTITY_PEER_HEARTBEAT_PATH) {
        await respondEffect(
          response,
          service.peerHeartbeat(decode(TessEntityHeartbeat)(body)).pipe(Effect.as({ ok: true })),
        );
        return;
      }
      if (url.pathname === TESS_ENTITY_PEER_LEASE_PATH) {
        const decoded = decode(TessEntityWriteLeaseRequest)(body);
        await respondEffect(response, service.peerWriteLease(decoded.lease));
        return;
      }
      if (url.pathname === TESS_ENTITY_PEER_PIN_PATH) {
        const decoded = decode(TessEntityWritePinRequest)(body);
        await respondEffect(response, service.peerWritePin(decoded.pin));
        return;
      }
      if (url.pathname === TESS_ENTITY_PEER_SNAPSHOT_PATH) {
        const decoded = decode(TessEntityInstallSnapshotRequest)(body);
        await respondEffect(
          response,
          service.peerInstallSnapshot(decoded.snapshot).pipe(Effect.as({ ok: true })),
        );
        return;
      }
      if (url.pathname === TESS_ENTITY_PEER_CHANGES_PATH) {
        const decoded = decode(TessEntityAppendChangesRequest)(body);
        await respondEffect(
          response,
          service.peerAppendChanges(decoded.changes).pipe(Effect.as({ ok: true })),
        );
        return;
      }
      if (url.pathname === TESS_ENTITY_PEER_CHANGES_SINCE_PATH) {
        const decoded = decode(TessEntityChangesSinceRequest)(body);
        await respondEffect(response, service.peerChangesSince(decoded.sequence));
        return;
      }
      if (url.pathname === TESS_ENTITY_PEER_ACTIVATE_PATH) {
        await respondEffect(
          response,
          service
            .peerActivate(decode(TessEntityActivateRequest)(body))
            .pipe(Effect.as({ ok: true })),
        );
        return;
      }
      if (url.pathname === TESS_ENTITY_PEER_DEACTIVATE_PATH) {
        await respondEffect(
          response,
          service
            .peerDeactivate(decode(TessEntityDeactivateRequest)(body))
            .pipe(Effect.as({ ok: true })),
        );
        return;
      }
      if (url.pathname === TESS_ENTITY_PEER_SECRET_HANDOFF_PREPARE_PATH) {
        await respondEffect(response, service.peerPrepareSecretHandoff());
        return;
      }
      if (url.pathname === TESS_ENTITY_PEER_SECRET_HANDOFF_PATH) {
        await respondEffect(
          response,
          service
            .peerReceiveSecretHandoff(decode(TessEntitySecretHandoffRequest)(body))
            .pipe(Effect.as({ ok: true })),
        );
        return;
      }
      json(response, 404, { error: "not found" });
    })().catch((error) => json(response, 500, { error: errorDetails(error) }));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, "127.0.0.1", () => resolve());
  });
  console.log(
    `[tess-entity-demo:${options.hostId}] listening on ${localUrl}; state ${options.stateDir}`,
  );
  await new Promise<void>((resolve) => {
    process.once("SIGTERM", () => {
      server.close(() => resolve());
      setTimeout(resolve, 500).unref();
    });
    process.once("SIGINT", () => {
      server.close(() => resolve());
      setTimeout(resolve, 500).unref();
    });
  });
};

const valueFor = async (port: number) =>
  getJson<{
    readonly mode: string;
    readonly text: string;
    readonly status: { readonly activeHostId: string | null };
  }>(`http://127.0.0.1:${port}/demo/value`);

const waitForHost = async (hostId: string, port: number) => {
  const deadline = Date.now() + 10_000;
  let lastError: unknown = null;
  while (Date.now() < deadline) {
    try {
      await getJson(`http://127.0.0.1:${port}/status`);
      return;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  throw new Error(`Demo host ${hostId} did not listen on ${port}: ${errorDetails(lastError)}`);
};

const childExit = (child: NodeChildProcess.ChildProcess) =>
  new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
  });

const stopChild = async (child: NodeChildProcess.ChildProcess) => {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = childExit(child).then(() => true);
  child.kill("SIGTERM");
  if (
    !(await Promise.race([
      exited,
      new Promise<false>((resolve) => setTimeout(() => resolve(false), 1_500)),
    ]))
  ) {
    child.kill("SIGKILL");
    await childExit(child).catch(() => undefined);
  }
};

const runParent = async () => {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "tess-entity-local-demo-"));
  const alphaPort = 18_781;
  const betaPort = 18_782;
  const alphaDir = NodePath.join(root, "alpha");
  const betaDir = NodePath.join(root, "beta");
  const common = { cwd: process.cwd(), stdio: "inherit" as const };
  const alpha = NodeChildProcess.spawn(
    process.execPath,
    [
      scriptPath,
      "child",
      "local-alpha",
      "Local alpha",
      String(alphaPort),
      alphaDir,
      "local-beta",
      "Local beta",
      String(betaPort),
    ],
    common,
  );
  const beta = NodeChildProcess.spawn(
    process.execPath,
    [
      scriptPath,
      "child",
      "local-beta",
      "Local beta",
      String(betaPort),
      betaDir,
      "local-alpha",
      "Local alpha",
      String(alphaPort),
    ],
    common,
  );
  try {
    await Promise.all([waitForHost("local-alpha", alphaPort), waitForHost("local-beta", betaPort)]);
    await postJson(`http://127.0.0.1:${alphaPort}/demo/recover`, {});
    await postJson(`http://127.0.0.1:${alphaPort}/demo/publish`, {
      text: "the plant stayed alive while it moved",
    });
    const beforeMove = await valueFor(betaPort);
    const move = await postJson<{ readonly migration: unknown; readonly status: unknown }>(
      `http://127.0.0.1:${alphaPort}/demo/move`,
      { targetHostId: "local-beta", reason: "two-process local demo" },
    );
    const alphaAfter = await valueFor(alphaPort);
    const betaAfter = await valueFor(betaPort);
    const log = await getJson(`http://127.0.0.1:${betaPort}/demo/log`);
    const passed =
      beforeMove.text === "the plant stayed alive while it moved" &&
      betaAfter.mode === "active" &&
      betaAfter.text === "the plant stayed alive while it moved" &&
      betaAfter.status.activeHostId === "local-beta" &&
      alphaAfter.status.activeHostId === "local-beta";
    console.log(
      JSON.stringify(
        {
          result: passed ? "passed" : "failed",
          isolatedStateRoot: root,
          ports: { alpha: alphaPort, beta: betaPort },
          proof: {
            warmReplicaBeforeMove: beforeMove,
            activeAfterMove: betaAfter,
            sourceAfterMove: alphaAfter,
            migration: (move as { migration?: unknown }).migration ?? move,
            targetLog: log,
          },
        },
        null,
        2,
      ),
    );
    if (!passed) process.exitCode = 1;
  } finally {
    await Promise.all([stopChild(alpha), stopChild(beta)]);
  }
};

const childArgs = process.argv.slice(2);
if (childArgs[0] === "child") {
  const [, hostId, label, port, stateDir, peerId, peerLabel, peerPort] = childArgs;
  if (
    hostId === undefined ||
    label === undefined ||
    port === undefined ||
    stateDir === undefined ||
    peerId === undefined ||
    peerLabel === undefined ||
    peerPort === undefined
  ) {
    throw new Error(
      "usage: tess-entity-local-demo.ts child <host-id> <label> <port> <state-dir> <peer-id> <peer-label> <peer-port>",
    );
  }
  await runChild({
    hostId,
    label,
    port: Number(port),
    stateDir,
    peerId,
    peerLabel,
    peerPort: Number(peerPort),
  });
} else {
  console.log(
    "Running the opt-in two-process Tess entity demo. State stays in a fresh temporary directory, never ~/.t3/userdata.",
  );
  await runParent();
}
