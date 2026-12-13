// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch, effecttsgo/global-timers, effecttsgo/global-date, effecttsgo/global-console -- this integration test owns two real server processes and loopback HTTP clients.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as NodeURL from "node:url";

import {
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  ORCHESTRATION_PROTOCOL_VERSION,
  WS_METHODS,
  TESS_ENTITY_HOSTS_PATH,
  TESS_ENTITY_HOST_APPROVE_PATH,
  TESS_ENTITY_HOST_UNAPPROVE_PATH,
  TESS_ENTITY_MOVE_PATH,
  TESS_ENTITY_POLICY_PATH,
  TESS_ENTITY_STATUS_PATH,
  TESS_ENTITY_TAILSCALE_PAIR_PATH,
  TESS_ENTITY_TAILSCALE_PATH,
  TESS_RUNTIME_STATUS_PATH,
  TESS_RUNTIME_TURN_PATH,
  type TessEntityMachineSetup,
  type TessEntityStatus,
  type TessEntityTailscaleNode,
  type TessRuntimeStatus,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { tessRuntimeSecretName } from "../settingsSecrets.ts";

const execFileAsync = NodeUtil.promisify(NodeChildProcess.execFile);

const secretPath = (server: { readonly home: string }, secretName: string) =>
  NodePath.join(server.home, "userdata", "secrets", `${secretName}.bin`);

const repositoryRoot = NodePath.join(import.meta.dirname, "../../../..");

const freeLoopbackPort = () =>
  new Promise<number>((resolve, reject) => {
    const probe = NodeHttp.createServer();
    probe.once("error", reject);
    probe.listen(0, "::1", () => {
      const address = probe.address();
      if (typeof address !== "object" || address === null) {
        probe.close(() => reject(new Error("loopback probe has no address")));
        return;
      }
      const { port } = address;
      probe.close(() => resolve(port));
    });
  });
const serverEntrypoint = NodePath.join(repositoryRoot, "apps/server/src/bin.ts");
interface RunningServer {
  readonly label: string;
  readonly ip: string;
  readonly origin: string;
  readonly home: string;
  readonly process: NodeChildProcess.ChildProcess;
  stderr: string;
  stdout: string;
  token?: string;
}

const sleep = (ms: number) =>
  // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- two external servers expose convergence only through HTTP; there is no local event to await.
  new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor<A>(description: string, read: () => Promise<A | null>, timeoutMs = 60_000) {
  // oxlint-disable-next-line t3code/no-wall-clock-in-tests -- the deadline is a hung-process guard for external servers, not an elapsed-time assertion.
  const started = Date.now();
  let lastError: unknown = null;
  // oxlint-disable-next-line t3code/no-wall-clock-in-tests -- the deadline is a hung-process guard for external servers, not an elapsed-time assertion.
  while (Date.now() - started < timeoutMs) {
    try {
      const value = await read();
      if (value !== null) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(100);
  }
  throw new Error(
    `Timed out waiting for ${description}.${lastError instanceof Error ? ` Last error: ${lastError.message}` : ""}`,
  );
}

const tailscaleStatus = (input: {
  readonly selfIp: string;
  readonly selfTailscaleIp: string;
  readonly peerNodeId: string;
  readonly peerHostName: string;
  readonly peerIp: string;
  readonly peerTailscaleIp: string;
  readonly peerOs: string;
}) =>
  `${JSON.stringify(
    {
      BackendState: "Running",
      Self: {
        DNSName: input.selfIp,
        TailscaleIPs: [input.selfTailscaleIp],
        CapMap: { https: {} },
      },
      Peer: {
        [input.peerNodeId]: {
          ID: input.peerNodeId,
          HostName: input.peerHostName,
          DNSName: input.peerIp,
          OS: input.peerOs,
          TailscaleIPs: [input.peerTailscaleIp],
          Online: true,
          Tags: input.peerOs === "linux" ? ["tag:server"] : [],
        },
      },
    },
    null,
    2,
  )}\n`;

async function startServer(input: {
  readonly root: string;
  readonly name: "imac" | "vps";
  readonly label: string;
  readonly ip: string;
  readonly port: number;
  readonly probePorts: string;
  readonly peer: {
    readonly nodeId: string;
    readonly hostName: string;
    readonly ip: string;
    readonly tailscaleIp: string;
    readonly os: string;
  };
  readonly tailscaleIp: string;
  readonly machineName: string;
  readonly initialSettings?: Record<string, unknown>;
}): Promise<RunningServer> {
  const home = NodePath.join(input.root, input.name);
  const binDir = NodePath.join(input.root, `${input.name}-bin`);
  await NodeFSP.mkdir(NodePath.join(home, "userdata"), { recursive: true });
  await NodeFSP.mkdir(binDir, { recursive: true });
  await NodeFSP.writeFile(
    NodePath.join(home, "userdata/settings.json"),
    `${JSON.stringify({ linkedEnvironmentsEnabled: true, ...input.initialSettings }, null, 2)}\n`,
  );
  const statusPath = NodePath.join(input.root, `${input.name}-tailscale.json`);
  await NodeFSP.writeFile(
    statusPath,
    tailscaleStatus({
      selfIp: input.machineName,
      selfTailscaleIp: input.tailscaleIp,
      peerNodeId: input.peer.nodeId,
      peerHostName: input.peer.hostName,
      peerIp: input.peer.ip,
      peerTailscaleIp: input.peer.tailscaleIp,
      peerOs: input.peer.os,
    }),
  );
  const tailscalePath = NodePath.join(binDir, "tailscale");
  await NodeFSP.writeFile(
    tailscalePath,
    '#!/bin/sh\necho "$0 $*" >> "$T3_MOCK_TAILSCALE_LOG"\nif [ "$1" = "status" ]; then cat "$T3_MOCK_TAILSCALE_STATUS"; exit 0; fi\necho "mock tailscale only supports status" >&2\nexit 1\n',
    { mode: 0o755 },
  );
  // Server startup re-reads the login shell and normally puts the user's real PATH ahead of the
  // fixture. This minimal shell answers that probe with the mock bin first; everything else in the
  // server still runs as a real process.
  const shellPath = NodePath.join(binDir, "fixture-shell");
  await NodeFSP.writeFile(
    shellPath,
    String.raw`#!/bin/sh
printf '%s\n' '__T3CODE_ENV_PATH_START__'
printf '%s\n' "$T3_FIXTURE_SHELL_PATH"
printf '%s\n' '__T3CODE_ENV_PATH_END__'
`,
    { mode: 0o755 },
  );

  // The two servers must use neither the real tailnet nor the user's login Keychain.
  // A temporary HOME alone still lets /usr/bin/security open a system dialog.
  const fixtureShimPath = NodePath.join(binDir, "fixture-host.mjs");
  await NodeFSP.writeFile(
    fixtureShimPath,
    `import dns from "node:dns";
import { ChildProcess } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
const originalSpawn = ChildProcess.prototype.spawn;
ChildProcess.prototype.spawn = function spawn(options) {
  if (options.file === "/usr/bin/security" || options.file === "security") {
    return originalSpawn.call(this, { ...options, file: "/usr/bin/false", args: ["false"] });
  }
  return originalSpawn.call(this, options);
};
const originalLookup = dns.lookup;
const hosts = new Map(Object.entries(JSON.parse(process.env.T3_FIXTURE_DNS_MAP ?? "{}")));
dns.lookup = function lookup(hostname, options, callback) {
  const normalized = hostname.replace(/\\.$/u, "").toLowerCase();
  const address = hosts.get(normalized);
  if (address === undefined) return originalLookup.call(dns, hostname, options, callback);
  if (typeof options === "function") {
    callback = options;
    options = {};
  }
  const family = address.includes(":") ? 6 : 4;
  if (options?.all === true) callback(null, [{ address, family }]);
  else callback(null, address, family);
};
syncBuiltinESMExports();
`,
  );

  const child = NodeChildProcess.spawn(
    process.execPath,
    [
      serverEntrypoint,
      "serve",
      "--host",
      input.ip,
      "--port",
      String(input.port),
      "--base-dir",
      home,
    ],
    {
      cwd: repositoryRoot,
      env: {
        HOME: NodeOS.homedir(),
        PATH: `${binDir}:${process.env.PATH ?? ""}`,
        T3_MOCK_TAILSCALE_STATUS: statusPath,
        T3_MOCK_TAILSCALE_LOG: NodePath.join(input.root, `${input.name}-tailscale.log`),
        T3_FIXTURE_SHELL_PATH: `${binDir}:/usr/bin:/bin`,
        T3_FIXTURE_DNS_MAP: JSON.stringify({
          [input.machineName]: "::1",
          [input.peer.ip]: "::1",
        }),
        NODE_OPTIONS: `--import=${NodeURL.pathToFileURL(fixtureShimPath).href}`,
        SHELL: shellPath,
        T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD: "0",
        T3_TESS_MACHINE_SETUP_SIMULATE: "1",
        TESS_ENTITY_TAILSCALE_PROBE_PORTS: input.probePorts,
        T3CODE_ENVIRONMENT_LABEL: input.label,
        T3CODE_ENVIRONMENT_MACHINE_KIND: input.name === "vps" ? "server" : "laptop",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const server: RunningServer = {
    label: input.label,
    ip: input.ip,
    origin: `http://${input.ip.includes(":") ? `[${input.ip}]` : input.ip}:${input.port}`,
    home,
    process: child,
    stderr: "",
    stdout: "",
  };
  child.stderr.on("data", (chunk: Buffer) => {
    server.stderr += chunk.toString("utf8");
  });
  child.stdout.on("data", (chunk: Buffer) => {
    server.stdout += chunk.toString("utf8");
  });
  return server;
}

async function stopServer(server: RunningServer) {
  if (server.process.exitCode !== null || server.process.signalCode !== null) return;
  server.process.kill("SIGTERM");
  await new Promise<void>((resolve) => {
    // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- this watchdog only fires if a real server ignores SIGTERM.
    const timer = setTimeout(() => {
      server.process.kill("SIGKILL");
      resolve();
    }, 5_000);
    server.process.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

async function issueSession(server: RunningServer) {
  const { stdout } = await execFileAsync(
    process.execPath,
    [serverEntrypoint, "auth", "session", "issue", "--token-only", "--base-dir", server.home],
    { cwd: repositoryRoot },
  );
  return stdout.trim();
}

async function verifyPeerInference(
  source: RunningServer,
  target: RunningServer,
  targetHostId: string,
) {
  const model = "integration-peer-model";
  const answer = "This reply came from the peer inference endpoint.";
  const requests: unknown[] = [];
  await using modelServer = NodeHttp.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
        response.writeHead(404).end();
        return;
      }
      requests.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      response
        .writeHead(200, { "content-type": "text/event-stream" })
        .end(
          [
            { choices: [{ delta: { content: answer } }] },
            { choices: [{ delta: {}, finish_reason: "stop" }] },
          ]
            .map((frame) => `data: ${JSON.stringify(frame)}\n\n`)
            .join(""),
        );
    });
  });
  await new Promise<void>((resolve, reject) => {
    modelServer.once("error", reject);
    modelServer.listen(0, "127.0.0.1", resolve);
  });
  const address = modelServer.address();
  if (address === null || typeof address === "string") throw new Error("No fixture model port");

  const sourcePath = NodePath.join(source.home, "userdata/settings.json");
  const targetPath = NodePath.join(target.home, "userdata/settings.json");
  const [originalSource, originalTarget] = await Promise.all([
    NodeFSP.readFile(sourcePath, "utf8"),
    NodeFSP.readFile(targetPath, "utf8"),
  ]);
  const runtime = { enabled: true, providerMode: "openai-compatible", model };
  try {
    await NodeFSP.writeFile(
      sourcePath,
      JSON.stringify({
        ...JSON.parse(originalSource),
        tessEnvironmentOverrides: {
          tessRuntime: { ...runtime, baseUrl: "http://127.0.0.1:0/v1" },
          tessModelPlacement: { mind: { mode: "host", hostId: targetHostId } },
        },
      }),
    );
    await NodeFSP.writeFile(
      targetPath,
      JSON.stringify({
        ...JSON.parse(originalTarget),
        tessEnvironmentOverrides: {
          tessRuntime: { ...runtime, baseUrl: `http://127.0.0.1:${address.port}/v1` },
        },
      }),
    );
    for (const server of [source, target]) {
      await waitFor(`${server.label} model settings`, async () => {
        const status = await api<TessRuntimeStatus>(server, TESS_RUNTIME_STATUS_PATH);
        return status.enabled && status.model === model ? true : null;
      });
    }
    const response = await fetch(`${source.origin}${TESS_RUNTIME_TURN_PATH}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${source.token}`,
        "content-type": "application/json",
        accept: "text/event-stream",
      },
      body: JSON.stringify({ input: "Give me a brief greeting.", channel: "typed" }),
      signal: AbortSignal.timeout(20_000),
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain(answer);
    expect(requests).toEqual([expect.objectContaining({ model, stream: true })]);
  } finally {
    await Promise.all([
      NodeFSP.writeFile(sourcePath, originalSource),
      NodeFSP.writeFile(targetPath, originalTarget),
    ]);
  }
}

async function api<A = unknown>(
  server: RunningServer,
  path: string,
  init: {
    readonly method?: string;
    readonly body?: unknown;
    readonly headers?: Record<string, string>;
  } = {},
): Promise<A> {
  if (server.token === undefined) throw new Error(`Server ${server.label} has no session token.`);
  const response = await fetch(`${server.origin}${path}`, {
    method: init.method ?? "GET",
    headers: {
      authorization: `Bearer ${server.token}`,
      ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
      ...init.headers,
    },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
  const text = await response.text();
  const payload = text.length > 0 ? (JSON.parse(text) as unknown) : null;
  if (!response.ok) {
    throw new Error(
      `${server.label} ${path} answered ${response.status}: ${text}. Server stdout tail: ${server.stdout.slice(-1600)}\nServer stderr tail: ${server.stderr.slice(-1200)}`,
    );
  }
  return payload as A;
}

async function updateSettings(server: RunningServer, patch: Record<string, unknown>) {
  const { ticket } = await api<{ ticket: string }>(server, "/api/auth/websocket-ticket/rpc", {
    method: "POST",
  });
  const url = new URL("/ws", server.origin);
  url.protocol = "ws:";
  url.searchParams.set(ORCHESTRATION_PROTOCOL_QUERY_PARAM, String(ORCHESTRATION_PROTOCOL_VERSION));
  url.searchParams.set("wsTicket", ticket);
  const socket = new WebSocket(url);
  try {
    await new Promise<void>((resolve, reject) => {
      const timeout = AbortSignal.timeout(10_000);
      timeout.addEventListener("abort", () => reject(new Error("Settings RPC timed out.")), {
        once: true,
      });
      socket.addEventListener("error", () => reject(new Error("Settings socket failed.")), {
        once: true,
      });
      socket.addEventListener(
        "open",
        () => {
          socket.send(
            JSON.stringify({
              _tag: "Request",
              id: "1",
              tag: WS_METHODS.serverUpdateSettings,
              payload: { patch },
              headers: [],
            }),
          );
        },
        { once: true },
      );
      socket.addEventListener("message", (event) => {
        if (typeof event.data !== "string") return;
        const message = JSON.parse(event.data) as { _tag: string; exit?: { _tag: string } };
        if (message._tag === "Exit" && message.exit?._tag === "Success") resolve();
        else if (message._tag === "Exit" || message._tag === "Defect") {
          reject(new Error("Settings RPC failed."));
        }
      });
    });
  } finally {
    socket.close();
  }
}

const entityStatus = (server: RunningServer) =>
  api<TessEntityStatus>(server, TESS_ENTITY_STATUS_PATH);

describe("Tess entity two real servers", () => {
  it.each([
    { mode: "offload", title: "streams a configured API model from the approved standby" },
    {
      mode: "move",
      title:
        "pairs both directions over the discovered tailnet route and forwards a move from the standby",
    },
  ])("$title", async ({ mode }) => {
    const fixtureTmpDir = process.env.TESS_TWO_SERVER_TMPDIR ?? NodeOS.tmpdir();
    const root = await NodeFSP.mkdtemp(NodePath.join(fixtureTmpDir, "tess-two-servers-"));
    // Distinct MagicDNS-shaped names exercise the real Tailscale probe and credential policy.
    // IPv6 loopback keeps the fixture off the developer's real IPv4 servers.
    const imacIp = "::1";
    const vpsIp = "::1";
    const imacName = "imac.tess-fixture.ts.net";
    const vpsName = "vps.tess-fixture.ts.net";
    // Ephemeral ports: fixed production ports can collide with a real T3 server on ::1.
    const imacPort = await freeLoopbackPort();
    const vpsPort = await freeLoopbackPort();
    const imac = await startServer({
      root,
      name: "imac",
      label: "Integration iMac",
      ip: imacIp,
      port: imacPort,
      probePorts: `${vpsPort},${imacPort}`,
      tailscaleIp: "100.64.0.3",
      machineName: imacName,
      peer: {
        nodeId: "node-vps",
        hostName: "vps",
        ip: vpsName,
        tailscaleIp: "100.64.0.4",
        os: "linux",
      },
    });
    const vps = await startServer({
      root,
      name: "vps",
      label: "Integration VPS",
      ip: vpsIp,
      port: vpsPort,

      probePorts: `${imacPort},${vpsPort}`,
      tailscaleIp: "100.64.0.4",
      machineName: vpsName,
      peer: {
        nodeId: "node-imac",
        hostName: "imac",
        ip: imacName,
        tailscaleIp: "100.64.0.3",
        os: "macos",
      },
    });
    try {
      for (const server of [imac, vps]) {
        server.token = await waitFor(
          `${server.label} session issuance`,
          async () => {
            if (server.process.exitCode !== null) {
              throw new Error(`server exited ${server.process.exitCode}: ${server.stderr}`);
            }
            try {
              return await issueSession(server);
            } catch {
              return null;
            }
          },
          30_000,
        );
        await waitFor(`${server.label} entity status`, async () => {
          const status = await entityStatus(server);
          return status.localHostId.length > 0 ? status : null;
        });
      }

      await waitFor("iMac to discover the VPS on its fixture tailnet", async () => {
        const { nodes } = await api<{ nodes: TessEntityTailscaleNode[] }>(
          imac,
          TESS_ENTITY_TAILSCALE_PATH,
        );
        return nodes.find((node) => node.nodeId === "node-vps") ?? null;
      });

      const pairingCode = (
        await execFileAsync(
          process.execPath,
          [serverEntrypoint, "auth", "pairing", "create", "--json", "--base-dir", vps.home],
          { cwd: repositoryRoot },
        )
      ).stdout.trim();
      const credential = (JSON.parse(pairingCode) as { credential?: string }).credential;
      expect(credential).toEqual(expect.any(String));

      const pairResponse = await api<{
        deviceKeysExchanged: boolean;
        peerEnrolled: boolean;
        reverseLink?: unknown;
      }>(imac, TESS_ENTITY_TAILSCALE_PAIR_PATH, {
        method: "POST",
        body: { nodeId: "node-vps", consent: true, pairingCode: credential },
      });
      expect(pairResponse.deviceKeysExchanged).toBe(true);
      expect(pairResponse.peerEnrolled).toBe(true);
      expect(pairResponse.reverseLink).not.toBeNull();

      const hostsOnImac = await api<{ hosts: Array<{ hostId: string }> }>(
        imac,
        TESS_ENTITY_HOSTS_PATH,
      );
      const hostsOnVps = await api<{ hosts: Array<{ hostId: string }> }>(
        vps,
        TESS_ENTITY_HOSTS_PATH,
      );
      expect(hostsOnImac.hosts).toHaveLength(2);
      expect(hostsOnVps.hosts).toHaveLength(2);

      const before = await waitFor("one active owner after pairing", async () => {
        const a = await entityStatus(imac);
        const b = await entityStatus(vps);
        return a.activeHostId !== null && a.activeHostId === b.activeHostId
          ? { a, b, activeHostId: a.activeHostId }
          : null;
      });
      const standby = before.a.localHostId === before.activeHostId ? vps : imac;
      const active = standby === vps ? imac : vps;
      expect(active).toBe(imac);
      expect(standby).toBe(vps);
      const fallbackAuthPath = (server: RunningServer) =>
        NodePath.join(server.home, "userdata", "tess", "entity", "fallback-auth.json");
      const privateFallback = '{"fixture":"keep-local"}';
      await NodeFSP.mkdir(NodePath.dirname(fallbackAuthPath(active)), { recursive: true });
      await NodeFSP.writeFile(fallbackAuthPath(active), privateFallback);
      const standbyStatus = await entityStatus(standby);
      const targetHostId = standbyStatus.localHostId;
      const approveHost = async (server: RunningServer, hostId: string) => {
        const response = await api<{ host: { machineSetup?: TessEntityMachineSetup } }>(
          server,
          TESS_ENTITY_HOST_APPROVE_PATH,
          { method: "POST", body: { hostId } },
        );
        expect(response.host.machineSetup?.state).toBe("ready");
        return response.host.machineSetup;
      };
      await expect(
        api(standby, TESS_ENTITY_MOVE_PATH, {
          method: "POST",
          body: { targetHostId, reason: "integration-unapproved-target" },
        }),
      ).rejects.toThrow(/host_not_ready|not approved and ready/);
      const activeHostId = before.activeHostId;
      const targetSetup = await approveHost(standby, targetHostId);
      const sourceSetup = await approveHost(active, activeHostId);
      expect(targetSetup?.installPlan.join("\n")).toContain("Kokoro");
      expect(targetSetup?.models.some((model) => model.required && model.installed)).toBe(true);
      expect(targetSetup?.ttsTiers).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ tierId: "local-low", ready: true }),
          expect.objectContaining({ tierId: "local-high", ready: false }),
          expect.objectContaining({ tierId: "cloud-expressive", ready: false }),
        ]),
      );
      expect(sourceSetup?.state).toBe("ready");
      await waitFor("approval readiness to replicate to both servers", async () => {
        const a = await entityStatus(imac);
        const b = await entityStatus(vps);
        return [a, b].every((status) =>
          [activeHostId, targetHostId].every(
            (hostId) =>
              status.hosts.find((host) => host.hostId === hostId)?.machineSetup?.state === "ready",
          ),
        )
          ? true
          : null;
      });
      if (mode === "offload") {
        await verifyPeerInference(active, standby, targetHostId);
        return;
      }
      for (const machine of [active, standby]) {
        await waitFor(`${machine.label} simulated machine setup artifacts`, async () => {
          try {
            const stat = await NodeFSP.stat(
              NodePath.join(machine.home, "tess-home", ".git", "HEAD"),
            );
            return stat.isFile() ? true : null;
          } catch {
            return null;
          }
        });
        expect(
          (await NodeFSP.readdir(NodePath.join(machine.home, "userdata", "tess", "models"))).length,
        ).toBeGreaterThan(0);
      }

      const targetSettingsPath = NodePath.join(standby.home, "userdata/settings.json");
      const targetInitialSettings = JSON.parse(
        await NodeFSP.readFile(targetSettingsPath, "utf8"),
      ) as Record<string, unknown>;
      const targetPreviewTunnel = targetInitialSettings.enablePreviewTunnel as boolean;
      await updateSettings(standby, {
        tessEnvironmentOverrides: { ttsRate: 0.85, tessWakeWordSensitivity: "high" },
      });

      const connectorKey = "integration-move-openai-key-9f27c1";
      const fixtureConnectorId = "migration-fixture";
      const fixtureConnectorKey = "fixture-connector-credential";
      const fixtureConnectorSlot = `tess-connector-${Buffer.from(fixtureConnectorId).toString("base64url")}-bearer-token`;
      await updateSettings(active, {
        ttsRate: 1.4,
        tessWakeWordEnabled: true,
        tessAutoSpeakResponses: false,
        tessRuntime: { apiKey: connectorKey },
        tessConnectors: [
          {
            id: fixtureConnectorId,
            label: "Migration fixture",
            transport: "http",
            enabled: false,
            capabilities: [],
            toolAllowlist: [],
            requiredSecrets: [],
            args: [],
            env: {},
            url: "https://mcp.example.test/",
            headers: {},
            auth: { type: "bearer", token: fixtureConnectorKey },
            createdAt: "2026-01-01T00:00:00Z",
            updatedAt: "2026-01-01T00:00:00Z",
          },
        ],
      });
      const connectorSecretName = tessRuntimeSecretName("apiKey");
      await waitFor("the connector key to enter the active host secret store", async () => {
        try {
          const stored = await NodeFSP.readFile(secretPath(active, connectorSecretName), "utf8");
          return stored === connectorKey ? true : null;
        } catch {
          return null;
        }
      });

      // Readiness replication can lag the status gate under load; the policy write is
      // rejected until the failover host is ready, so retry through that window.
      await waitFor("the failover policy to apply", async () => {
        try {
          await api(active, TESS_ENTITY_POLICY_PATH, {
            method: "POST",
            body: { failoverHostId: targetHostId },
          });
          return true;
        } catch {
          return null;
        }
      });

      await waitFor("a sealed connector credential on the failover standby", async () => {
        const stored = await NodeFSP.readFile(secretPath(standby, fixtureConnectorSlot), "utf8");
        return stored === fixtureConnectorKey ? true : null;
      });

      const activeVoiceStore = NodePath.join(
        active.home,
        "userdata",
        "tess",
        "voice-stores",
        "call-templates",
        "owner.json",
      );
      await NodeFSP.mkdir(NodePath.dirname(activeVoiceStore), { recursive: true });
      await NodeFSP.writeFile(activeVoiceStore, JSON.stringify({ exemplars: ["desk-call"] }));
      const targetSceneStore = NodePath.join(
        standby.home,
        "userdata",
        "tess",
        "scene",
        "zones.json",
      );
      await NodeFSP.mkdir(NodePath.dirname(targetSceneStore), { recursive: true });
      await NodeFSP.writeFile(targetSceneStore, JSON.stringify({ zones: ["desk"] }));

      const moved = await api<{ status: TessEntityStatus }>(standby, TESS_ENTITY_MOVE_PATH, {
        method: "POST",
        body: { targetHostId, reason: "integration-move-from-standby" },
      });
      expect(moved.status.activeHostId).toBe(targetHostId);

      const [sourceStatus, targetStatus] = await Promise.all([
        entityStatus(active),
        entityStatus(standby),
      ]);
      for (const status of [moved.status, sourceStatus, targetStatus]) {
        expect(status).toMatchObject({
          activeHostId: targetHostId,
          migration: { phase: "completed", targetHostId },
        });
      }
      const targetSettings = await waitFor(
        "Tess settings to arrive on the move target",
        async () => {
          const settings = JSON.parse(
            await NodeFSP.readFile(NodePath.join(standby.home, "userdata/settings.json"), "utf8"),
          ) as Record<string, unknown>;
          return settings.ttsRate === 1.4 &&
            settings.tessWakeWordEnabled === true &&
            settings.tessAutoSpeakResponses === false
            ? settings
            : null;
        },
      );
      expect(targetSettings.enablePreviewTunnel).toBe(targetPreviewTunnel);
      expect(targetSettings.tessConnectors).toEqual([
        expect.objectContaining({
          id: fixtureConnectorId,
          auth: { type: "bearer", token: "••••••" },
        }),
      ]);
      expect(targetSettings.tessEnvironmentOverrides).toEqual({
        ttsRate: 0.85,
        tessWakeWordSensitivity: "high",
      });
      await waitFor("the moved connector key in the target secret store", async () => {
        try {
          const stored = await NodeFSP.readFile(secretPath(standby, connectorSecretName), "utf8");
          return stored === connectorKey ? true : null;
        } catch {
          return null;
        }
      });
      expect((targetSettings.tessRuntime as Record<string, unknown> | undefined)?.apiKey).toBe(
        "••••••",
      );
      await waitFor("the portable voice store to arrive on the move target", async () => {
        try {
          const movedVoiceStore = await NodeFSP.readFile(
            NodePath.join(
              standby.home,
              "userdata",
              "tess",
              "voice-stores",
              "call-templates",
              "owner.json",
            ),
            "utf8",
          );
          return movedVoiceStore.includes("desk-call") ? true : null;
        } catch {
          return null;
        }
      });
      expect(JSON.parse(await NodeFSP.readFile(targetSceneStore, "utf8"))).toEqual({
        zones: ["desk"],
      });
      const targetEntityStore = await NodeFSP.readFile(
        NodePath.join(standby.home, "userdata", "tess", "entity", "entity-store.json"),
        "utf8",
      );
      expect(targetEntityStore).not.toContain(connectorKey);
      expect(targetEntityStore).not.toContain(fixtureConnectorKey);
      expect(targetEntityStore).not.toContain(Buffer.from(fixtureConnectorKey).toString("base64"));
      expect(targetEntityStore).not.toContain(Buffer.from(connectorKey, "utf8").toString("base64"));

      expect(await NodeFSP.readFile(fallbackAuthPath(active), "utf8")).toBe(privateFallback);
      await expect(NodeFSP.stat(fallbackAuthPath(standby))).rejects.toMatchObject({
        code: "ENOENT",
      });
      expect(targetEntityStore).not.toContain(Buffer.from(privateFallback).toString("base64"));
      const unapproved = await api<{ host: { machineSetup?: TessEntityMachineSetup } }>(
        standby,
        TESS_ENTITY_HOST_UNAPPROVE_PATH,
        { method: "POST", body: { hostId: targetHostId } },
      );
      expect(unapproved.host.machineSetup?.approved).toBe(false);
      expect(unapproved.host.machineSetup?.state).toBe("unapproved");
    } finally {
      await Promise.all([stopServer(imac), stopServer(vps)]);
      if (process.env.KEEP_TESS_TWO_SERVER_TEMP === "1") {
        console.log(`kept Tess two-server fixture at ${root}`);
      } else {
        await NodeFSP.rm(root, { recursive: true, force: true });
      }
    }
  });
});
