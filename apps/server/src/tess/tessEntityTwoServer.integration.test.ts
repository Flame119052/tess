// @effect-diagnostics nodeBuiltinImport:off globalFetch:off globalTimers:off globalDate:off globalConsole:off -- this integration test owns two real server processes and loopback HTTP clients.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as NodeURL from "node:url";

import {
  TESS_ENTITY_AUTH_CHALLENGE_PATH,
  TESS_ENTITY_AUTH_REGISTER_PATH,
  TESS_ENTITY_AUTH_VERIFY_PATH,
  TESS_ENTITY_HOSTS_PATH,
  TESS_ENTITY_HOST_APPROVE_PATH,
  TESS_ENTITY_HOST_UNAPPROVE_PATH,
  TESS_ENTITY_MOVE_PATH,
  TESS_ENTITY_STATUS_PATH,
  TESS_ENTITY_TAILSCALE_PAIR_PATH,
  TESS_ENTITY_TAILSCALE_PATH,
  type TessEntityMachineSetup,
  type TessEntityStatus,
  type TessEntityTailscaleNode,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { tessRuntimeSecretName } from "../settingsSecrets.ts";

const execFileAsync = NodeUtil.promisify(NodeChildProcess.execFile);

const secretPath = (server: { readonly home: string }, secretName: string) =>
  NodePath.join(server.home, "userdata", "secrets", `${secretName}.bin`);

const cborHead = (major: number, value: number) => {
  if (value < 24) return Buffer.from([(major << 5) | value]);
  if (value < 256) return Buffer.from([(major << 5) | 24, value]);
  if (value < 65_536) {
    const out = Buffer.alloc(3);
    out[0] = (major << 5) | 25;
    out.writeUInt16BE(value, 1);
    return out;
  }
  const out = Buffer.alloc(5);
  out[0] = (major << 5) | 26;
  out.writeUInt32BE(value, 1);
  return out;
};
const cborInt = (value: number) => (value >= 0 ? cborHead(0, value) : cborHead(1, -1 - value));
const cborBytes = (value: Buffer) => Buffer.concat([cborHead(2, value.length), value]);
const cborText = (value: string) => {
  const bytes = Buffer.from(value, "utf8");
  return Buffer.concat([cborHead(3, bytes.length), bytes]);
};
const cborMap = (entries: ReadonlyArray<readonly [Buffer, Buffer]>) =>
  Buffer.concat([cborHead(5, entries.length), ...entries.flatMap(([key, value]) => [key, value])]);

const coseEc2Key = (x: Buffer, y: Buffer) =>
  cborMap([
    [cborInt(1), cborInt(2)],
    [cborInt(3), cborInt(-7)],
    [cborInt(-1), cborInt(1)],
    [cborInt(-2), cborBytes(x)],
    [cborInt(-3), cborBytes(y)],
  ]);

const testPasskey = () => {
  const pair = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const publicJwk = pair.publicKey.export({ format: "jwk" }) as { x: string; y: string };
  return {
    credentialId: NodeCrypto.randomBytes(24).toString("base64url"),
    privateKey: pair.privateKey,
    x: Buffer.from(publicJwk.x, "base64url"),
    y: Buffer.from(publicJwk.y, "base64url"),
  };
};

const passkeyClientData = (
  type: "webauthn.create" | "webauthn.get",
  nonce: string,
  origin: string,
) =>
  Buffer.from(
    JSON.stringify({
      type,
      challenge: Buffer.from(nonce, "utf8").toString("base64url"),
      origin,
      crossOrigin: false,
    }),
  );

const passkeyAttestation = (input: {
  readonly credentialId: string;
  readonly x: Buffer;
  readonly y: Buffer;
  readonly relyingPartyId: string;
  readonly nonce: string;
  readonly origin: string;
}) => {
  const credentialId = Buffer.from(input.credentialId, "base64url");
  const credentialLength = Buffer.alloc(2);
  credentialLength.writeUInt16BE(credentialId.length);
  const authData = Buffer.concat([
    NodeCrypto.createHash("sha256").update(input.relyingPartyId).digest(),
    Buffer.from([0x45]),
    Buffer.from([0, 0, 0, 1]),
    Buffer.alloc(16),
    credentialLength,
    credentialId,
    coseEc2Key(input.x, input.y),
  ]);
  const attestationObject = cborMap([
    [cborText("fmt"), cborText("none")],
    [cborText("attStmt"), cborMap([])],
    [cborText("authData"), cborBytes(authData)],
  ]);
  return {
    credentialId: input.credentialId,
    clientDataJSON: passkeyClientData("webauthn.create", input.nonce, input.origin).toString(
      "base64",
    ),
    attestationObject: attestationObject.toString("base64"),
  };
};

const passkeyAssertion = (input: {
  readonly credentialId: string;
  readonly privateKey: NodeCrypto.KeyObject;
  readonly relyingPartyId: string;
  readonly nonce: string;
  readonly origin: string;
}) => {
  const clientDataBytes = passkeyClientData("webauthn.get", input.nonce, input.origin);
  const authenticatorBytes = Buffer.concat([
    NodeCrypto.createHash("sha256").update(input.relyingPartyId).digest(),
    Buffer.from([0x05]),
    Buffer.from([0, 0, 0, 2]),
  ]);
  const message = Buffer.concat([
    authenticatorBytes,
    NodeCrypto.createHash("sha256").update(clientDataBytes).digest(),
  ]);
  return {
    credentialId: input.credentialId,
    clientDataJSON: clientDataBytes.toString("base64"),
    authenticatorData: authenticatorBytes.toString("base64"),
    signature: NodeCrypto.sign("sha256", message, input.privateKey).toString("base64"),
  };
};
const repositoryRoot = NodePath.join(import.meta.dirname, "../../../..");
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

async function waitFor<A>(description: string, read: () => Promise<A | null>, timeoutMs = 20_000) {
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

  // The servers are separate logical tailnet machines, but the test must not depend on a real
  // tailnet or change production safety rules. This process-local DNS shim resolves only the
  // fixture's two MagicDNS-shaped names to IPv6 loopback inside each spawned server.
  const dnsShimPath = NodePath.join(binDir, "fixture-dns.mjs");
  await NodeFSP.writeFile(
    dnsShimPath,
    `import dns from "node:dns";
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
        NODE_OPTIONS: `--import=${NodeURL.pathToFileURL(dnsShimPath).href}`,
        SHELL: shellPath,
        T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD: "0",
        T3_TESS_MACHINE_SETUP_SIMULATE: "1",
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

const entityStatus = (server: RunningServer) =>
  api<TessEntityStatus>(server, TESS_ENTITY_STATUS_PATH);

describe("Tess entity two real servers", () => {
  it("pairs both directions over the discovered tailnet route and forwards a move from the standby", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "tess-two-servers-"));
    // Distinct MagicDNS-shaped names exercise the real Tailscale probe and credential policy.
    // IPv6 loopback lets the fixture use the production discovery ports even when the
    // developer's real servers already occupy them on IPv4 loopback.
    const imacIp = "::1";
    const vpsIp = "::1";
    const imacName = "imac.tess-fixture.ts.net";
    const vpsName = "vps.tess-fixture.ts.net";
    const imacPort = 13_773;
    const vpsPort = 3_773;
    const imac = await startServer({
      root,
      name: "imac",
      label: "Integration iMac",
      ip: imacIp,
      port: imacPort,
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

      const discovered = await api<{ nodes: TessEntityTailscaleNode[] }>(
        imac,
        TESS_ENTITY_TAILSCALE_PATH,
      );
      expect(discovered.nodes.map((node) => node.nodeId)).toContain("node-vps");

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
      const relyingPartyId = "tess-fixture.ts.net";
      const originFor = (server: RunningServer) =>
        server === imac ? `http://${imacName}:${imacPort}` : `http://${vpsName}:${vpsPort}`;
      const passkey = testPasskey();
      const registrationChallenge = await api<{
        challengeId: string;
        nonce: string;
        relyingPartyId?: string;
      }>(standby, TESS_ENTITY_AUTH_CHALLENGE_PATH, {
        method: "POST",
        headers: { origin: originFor(standby) },
        body: { action: "tess-entity-auth-register", method: "passkey" },
      });
      const registered = await api<{ passkeyRegistered: boolean }>(
        standby,
        TESS_ENTITY_AUTH_REGISTER_PATH,
        {
          method: "POST",
          headers: { origin: originFor(standby) },
          body: {
            challengeId: registrationChallenge.challengeId,
            method: "passkey",
            passkeyAttestation: passkeyAttestation({
              credentialId: passkey.credentialId,
              x: passkey.x,
              y: passkey.y,
              relyingPartyId,
              nonce: registrationChallenge.nonce,
              origin: originFor(standby),
            }),
          },
        },
      );
      expect(registrationChallenge.relyingPartyId).toBe(relyingPartyId);
      expect(registered.passkeyRegistered).toBe(true);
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
      targetInitialSettings.tessEnvironmentOverrides = {
        ttsRate: 0.85,
        tessWakeWordSensitivity: "high",
      };
      await NodeFSP.writeFile(
        targetSettingsPath,
        `${JSON.stringify(targetInitialSettings, null, 2)}\n`,
      );

      const activeSettingsPath = NodePath.join(active.home, "userdata/settings.json");
      const activeSettings = JSON.parse(
        await NodeFSP.readFile(activeSettingsPath, "utf8"),
      ) as Record<string, unknown>;
      activeSettings.ttsRate = 1.4;
      activeSettings.tessWakeWordEnabled = true;
      activeSettings.tessAutoSpeakResponses = false;
      const connectorKey = "integration-move-openai-key-9f27c1";
      const existingTessRuntime =
        typeof activeSettings.tessRuntime === "object" && activeSettings.tessRuntime !== null
          ? (activeSettings.tessRuntime as Record<string, unknown>)
          : {};
      activeSettings.tessRuntime = { ...existingTessRuntime, apiKey: connectorKey };
      await NodeFSP.writeFile(activeSettingsPath, `${JSON.stringify(activeSettings, null, 2)}\n`);
      const connectorSecretName = tessRuntimeSecretName("apiKey");
      await waitFor("the connector key to enter the active host secret store", async () => {
        try {
          const stored = await NodeFSP.readFile(secretPath(active, connectorSecretName), "utf8");
          return stored === connectorKey ? true : null;
        } catch {
          return null;
        }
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

      await waitFor("both servers to agree on the moved owner", async () => {
        const a = await entityStatus(imac);
        const b = await entityStatus(vps);
        return a.activeHostId === targetHostId && b.activeHostId === targetHostId ? true : null;
      });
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
      expect(targetEntityStore).not.toContain(Buffer.from(connectorKey, "utf8").toString("base64"));

      const verificationChallenge = await api<{
        challengeId: string;
        nonce: string;
        relyingPartyId?: string;
      }>(active, TESS_ENTITY_AUTH_CHALLENGE_PATH, {
        method: "POST",
        headers: { origin: originFor(active) },
        body: { action: "prove passkey after Tess moves", method: "passkey" },
      });
      const verified = await api<{ approved: boolean; refusal: string | null }>(
        active,
        TESS_ENTITY_AUTH_VERIFY_PATH,
        {
          method: "POST",
          headers: { origin: originFor(active) },
          body: {
            challengeId: verificationChallenge.challengeId,
            method: "passkey",
            passkeyAssertion: passkeyAssertion({
              credentialId: passkey.credentialId,
              privateKey: passkey.privateKey,
              relyingPartyId,
              nonce: verificationChallenge.nonce,
              origin: originFor(active),
            }),
          },
        },
      );
      expect(verificationChallenge.relyingPartyId).toBe(relyingPartyId);
      expect(verified).toMatchObject({ approved: true, refusal: null });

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
