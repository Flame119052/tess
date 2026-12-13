import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  EnvironmentId,
  NodeId,
  ThreadId,
  type PeerLink,
  PeerLinkError,
  type SandboxBox,
} from "@t3tools/contracts";
import { describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { ChildProcessSpawner } from "effect/process";
import { expect } from "vite-plus/test";

import packageJson from "../../package.json" with { type: "json" };
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { descriptorOf, noLinks } from "./PeerLinks.testkit.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as SandboxConnection from "./SandboxConnection.ts";
import * as SandboxLifecycle from "./SandboxLifecycle.ts";
import * as SandboxManagement from "./SandboxManagement.ts";
import * as SandboxProvider from "./SandboxProvider.ts";

const manager = EnvironmentId.make("manager");
const target = EnvironmentId.make("worker");
const box: SandboxBox = {
  provider: "instabox",
  accountId: "123",
  boxId: "m_0123456789abcdefghijklmnop",
  name: "workspace",
  state: "running",
};
const consent = { accountId: box.accountId, boxId: box.boxId, connect: true } as const;
const request = { name: box.name, requestId: "d14b23e9-5607-4a3f-be03-ff9ed0805d91" };
const address = "https://3774-0123456789abcdefghijklmnop.instabox.tech";
const publication = {
  id: "port-1",
  machineId: box.boxId,
  port: 3774,
  name: "",
  url: address,
  createdAt: "2026-12-13T09:18:00Z",
  expiresAt: null,
};

const fixture = () => {
  const state = {
    accountId: box.accountId,
    boxes: [box],
    running: false,
    published: publication,
    ports: [] as Array<typeof publication> | null,
    enabled: true,
    resolvedUrl: address,
    expires: false,
    peer: target,
    version: String(packageJson.version),
    linked: false,
    worker: false,
    purchases: 0,
    removals: 0,
    publishedCount: 0,
    pairs: 0,
    invocations: 0,
    truncated: false,
    unreachable: false,
    failStep: "" as "" | "setup" | "pair" | "port",
    inventoryChecks: 0,
    switchAt: 0,
  };
  const link: PeerLink = {
    environmentId: target,
    label: box.name,
    urls: [address],
    access: "auto",
    linkedAt: DateTime.makeUnsafe(0),
    expiresAt: DateTime.makeUnsafe(1_900_000_000_000),
    lastReachedAt: null,
    lastError: null,
  };
  const provider = Layer.succeed(SandboxProvider.SandboxProvider, {
    listBoxes: () => Effect.sync(() => state.boxes),
    inventory: Effect.sync(() => ({
      accountId: ++state.inventoryChecks === state.switchAt ? "other" : state.accountId,
      boxes: state.boxes,
    })),
    provisionBox: () =>
      Effect.sync(() => {
        state.purchases++;
        return box;
      }),
    removeBox: (input) =>
      Effect.sync(() => {
        expect(input).toEqual({
          accountId: box.accountId,
          boxId: box.boxId,
          confirmedName: box.name,
        });
        state.removals++;
        state.boxes = [];
        return box;
      }),
  });
  const processes = Layer.succeed(VcsProcess.VcsProcess, {
    run: (input) =>
      Effect.sync(() => {
        state.invocations++;
        expect(input.command).toBe("instabox");
        const step =
          input.args[0] === "port"
            ? input.args[1] === "ls"
              ? "list-ports"
              : "port"
            : input.stdin?.includes(" pair --base-dir")
              ? "pair"
              : "setup";
        let stdout: string;
        if (step === "list-ports") {
          expect(input.args).toEqual(["port", "ls", box.boxId, "--json"]);
          stdout = JSON.stringify({ enabled: state.enabled, ports: state.ports });
        } else if (step === "port") {
          expect(input.args).toEqual(["port", "publish", box.boxId, "3774", "--json"]);
          state.publishedCount++;
          stdout = JSON.stringify(state.published);
        } else {
          expect(input.args).toEqual([
            "exec",
            box.boxId,
            "--timeout",
            "600",
            "--stdin",
            "--",
            "bash",
            "-s",
          ]);
          expect(input.stdin).toBeDefined();
          if (step === "pair") {
            expect(input.stdin).not.toContain("T3CODE_SANDBOX_PUBLIC_ORIGIN");
            stdout = "fixture-pair-code";
          } else {
            expect(input.stdin).toContain(
              `T3CODE_SANDBOX_PUBLIC_ORIGIN='${address}' nohup "$cli" serve`,
            );
            expect(input.stdin).not.toContain(box.boxId);
            expect(input.stdin).toContain("SHA256SUMS");
            expect(input.stdin).toContain("sha256sum archive");
            stdout = JSON.stringify({
              ...descriptorOf(state.peer, box.name),
              serverVersion: state.version,
            });
          }
        }
        return {
          stdout,
          stderr: "PRIVATE-STDERR",
          stdoutTruncated: state.truncated,
          stderrTruncated: false,
          exitCode: ChildProcessSpawner.ExitCode(state.failStep === step ? 1 : 0),
        };
      }),
  });
  const peers = Layer.succeed(PeerLinks.PeerLinks, {
    ...noLinks,
    homeEnvironments: Effect.sync(() => [state.worker ? target : manager]),
    names: Effect.sync(() => (state.linked ? [{ environmentId: target, label: box.name }] : [])),
    get: () => Effect.sync(() => (state.linked ? Option.some(link) : Option.none())),
    linkUnlessLinked: (input) =>
      Effect.gen(function* () {
        if (state.unreachable) {
          return yield* new PeerLinkError({ reason: "unreachable", message: "PRIVATE-PEER-ERROR" });
        }
        expect(input).toEqual({
          url: address,
          expectedEnvironmentId: target,
          expectedLabel: box.name,
          pairingCode: "fixture-pair-code",
          access: "auto",
        });
        state.pairs++;
        state.linked = true;
        return { link, alreadyLinked: false };
      }),
    resolve: (id) =>
      Effect.gen(function* () {
        expect(id).toBe(target);
        expect(state.linked).toBe(true);
        if (state.expires)
          return yield* new PeerLinkError({ reason: "expired", message: "expired" });
        return {
          link,
          url: state.resolvedUrl,
          token: "fixture",
          capabilities: descriptorOf(target, box.name).capabilities,
        };
      }),
  });
  const services = Layer.mergeAll(
    provider,
    peers,
    processes,
    NodeServices.layer,
    NodeCrypto.layer,
    ServerConfig.layerTest(process.cwd(), { prefix: "tess-sandbox-management-" }).pipe(
      Layer.provide(NodeServices.layer),
    ),
    Layer.succeed(ServerEnvironment.ServerEnvironment, {
      getEnvironmentId: Effect.succeed(manager),
      getDescriptor: Effect.succeed(descriptorOf(manager, "Manager")),
    }),
  );
  const all = Layer.mergeAll(SandboxLifecycle.layer, SandboxConnection.layer).pipe(
    Layer.provideMerge(services),
  );
  const open = Layer.build(all).pipe(
    Effect.flatMap((context) =>
      SandboxManagement.make(
        Effect.sync(() =>
          state.running
            ? [
                {
                  parentThreadId: ThreadId.make("parent"),
                  taskId: NodeId.make("task"),
                  remoteEnvironmentId: target,
                },
              ]
            : [],
        ),
      ).pipe(Effect.provideContext(context)),
    ),
  );
  return { state, open };
};

describe("sandbox setup and management", () => {
  it.effect("purchases without setup by default and reuses a verified link on reconnect", () =>
    Effect.gen(function* () {
      const { state, open } = fixture();
      const service = yield* open;
      expect(yield* service.provision(request)).toEqual({ box });
      expect(state.invocations).toBe(0);
      const first = yield* service.connect(consent);
      expect(first.link.targetEnvironmentId).toBe(target);
      expect((yield* service.connect(consent)).link.targetEnvironmentId).toBe(target);
      expect(state.purchases).toBe(1);
      expect(state.pairs).toBe(1);
      expect(state.publishedCount).toBe(1);
      expect((yield* service.list).links?.[0]?.targetEnvironmentId).toBe(target);
      state.linked = false;
      expect((yield* service.list).links?.[0]?.targetEnvironmentId).toBeUndefined();
    }),
  );
  it.effect(
    "recognizes a linked older server only on explicit Connect through the same address",
    () =>
      Effect.gen(function* () {
        const { state, open } = fixture();
        const service = yield* open;
        state.version = "0.1.15-nightly.20261213.1422";
        expect((yield* Effect.flip(service.connect(consent))).stage).toBe("version-mismatch");
        state.linked = true;
        state.expires = true;
        expect((yield* Effect.flip(service.connect(consent))).stage).toBe("version-mismatch");
        state.expires = false;
        state.resolvedUrl = "https://other.instabox.tech";
        expect((yield* Effect.flip(service.connect(consent))).stage).toBe("environment-mismatch");
        state.resolvedUrl = address;
        expect(yield* service.provision({ ...request, connect: true })).toEqual({
          box,
          connection: "setup-needed",
          setupStage: "version-mismatch",
        });
        expect((yield* service.connect(consent)).link.targetEnvironmentId).toBe(target);
        state.version = "999.0.0";
        expect((yield* Effect.flip(service.connect(consent))).stage).toBe("version-mismatch");
        expect(state.publishedCount).toBe(0);
        expect(state.pairs).toBe(0);
      }),
  );
  it.effect("keeps a purchase on setup failure and retries without charging again", () =>
    Effect.gen(function* () {
      const { state, open } = fixture();
      const service = yield* open;
      state.failStep = "setup";
      expect(yield* service.provision({ ...request, connect: true })).toEqual({
        box,
        connection: "setup-needed",
        setupStage: "setup-failed",
      });
      expect(state.publishedCount).toBe(0);
      const created = (yield* service.list).links?.[0];
      expect(created?.origin).toBe("created");
      expect(created?.targetEnvironmentId).toBeUndefined();
      state.failStep = "pair";
      expect((yield* Effect.flip(service.connect(consent))).stage).toBe("pairing-failed");
      expect(state.publishedCount).toBe(0);
      state.ports = null;
      state.failStep = "port";
      const error = yield* Effect.flip(service.connect(consent));
      expect(error.stage).toBe("port-failed");
      expect(JSON.stringify(error)).not.toContain("PRIVATE-STDERR");
      expect(state.pairs).toBe(0);
      state.failStep = "";
      state.unreachable = true;
      const offline = yield* Effect.flip(service.connect(consent));
      expect(offline.stage).toBe("link-unreachable");
      expect(JSON.stringify(offline)).not.toContain("PRIVATE-PEER-ERROR");
      expect((yield* service.list).links?.[0]?.targetEnvironmentId).toBeUndefined();
      state.unreachable = false;
      state.ports = [publication];
      const alreadyPublished = state.publishedCount;
      expect((yield* service.connect(consent)).link.targetEnvironmentId).toBe(target);
      expect(state.publishedCount).toBe(alreadyPublished);
      expect(state.purchases).toBe(1);
      state.peer = EnvironmentId.make("some-other-box");
      expect((yield* Effect.flip(service.connect(consent))).stage).toBe("environment-mismatch");
      expect(state.pairs).toBe(1);
    }),
  );
  it.effect("checks the home role, identity, descriptor, version and account before pairing", () =>
    Effect.gen(function* () {
      const { state, open } = fixture();
      const service = yield* open;
      state.worker = true;
      expect((yield* Effect.flip(service.connect(consent))).stage).toBe("not-allowed");
      state.worker = false;
      state.accountId = "other";
      expect((yield* Effect.flip(service.connect(consent))).stage).toBe("account-mismatch");
      state.accountId = box.accountId;
      state.boxes = [{ ...box, state: "paused" }];
      expect((yield* Effect.flip(service.connect(consent))).stage).toBe("state-unknown");
      expect(state.invocations).toBe(0);
      for (const boxId of ["m_bad", box.boxId + ".com", box.boxId + "/other", box.boxId + "'"]) {
        state.boxes = [{ ...box, boxId }];
        expect((yield* Effect.flip(service.connect({ ...consent, boxId }))).stage).toBe(
          "invalid-input",
        );
      }
      expect(state.invocations).toBe(0);
      state.boxes = [box];
      state.truncated = true;
      const invalid = yield* Effect.flip(service.connect(consent));
      expect(invalid.stage).toBe("invalid-output");
      expect(JSON.stringify(invalid)).not.toContain("PRIVATE-STDERR");
      state.truncated = false;
      state.peer = manager;
      expect((yield* Effect.flip(service.connect(consent))).stage).toBe("environment-mismatch");
      state.peer = target;
      state.version = "0.0.0-wrong";
      expect((yield* Effect.flip(service.connect(consent))).stage).toBe("version-mismatch");
      state.version = packageJson.version;
      state.switchAt = state.inventoryChecks + 3;
      expect((yield* Effect.flip(service.connect(consent))).stage).toBe("account-mismatch");
      expect(state.publishedCount).toBe(0);
      for (const wrongAddress of [
        "https://3774-unrelated.instabox.tech",
        address + ".example.com",
        address + "/other",
        address.replace("https:", "http:"),
        address.replace("3774", "3775"),
      ]) {
        state.published = { ...publication, url: wrongAddress };
        expect((yield* Effect.flip(service.connect(consent))).stage).toBe("environment-mismatch");
      }
      state.published = { ...publication, machineId: "m_9999999999abcdefghijklmnop" };
      expect((yield* Effect.flip(service.connect(consent))).stage).toBe("environment-mismatch");
      state.published = { ...publication, port: 3775 };
      expect((yield* Effect.flip(service.connect(consent))).stage).toBe("environment-mismatch");
      const before = state.publishedCount;
      state.enabled = false;
      state.ports = [publication];
      expect((yield* Effect.flip(service.connect(consent))).stage).toBe("port-failed");
      state.enabled = true;
      state.published = publication;
      for (const ports of [
        [{ ...publication, port: 3775 }],
        [{ ...publication, machineId: "m_9999999999abcdefghijklmnop" }],
        [{ ...publication, url: address + "/wrong" }],
        [publication, publication],
      ]) {
        state.ports = ports;
        expect((yield* Effect.flip(service.connect(consent))).stage).toBe("environment-mismatch");
      }
      expect(state.publishedCount).toBe(before);
      expect(state.pairs).toBe(0);
    }),
  );
  it.effect("refuses removal during work and retires just the confirmed record", () =>
    Effect.gen(function* () {
      const { state, open } = fixture();
      const service = yield* open;
      expect(yield* service.provision({ ...request, connect: true })).toEqual({
        box,
        connection: "linked",
      });
      const input = { accountId: box.accountId, boxId: box.boxId, confirmedName: box.name };
      state.running = true;
      expect((yield* Effect.flip(service.remove(input))).stage).toBe("jobs-running");
      expect(state.removals).toBe(0);
      state.running = false;
      expect(yield* service.remove(input)).toEqual({ box });
      expect(state.removals).toBe(1);
      expect((yield* service.list).links).toEqual([]);
    }),
  );
  it.effect("isolates empty inventories by account and refuses a stale retirement", () =>
    Effect.gen(function* () {
      const { state, open } = fixture();
      const service = yield* open;
      yield* service.connect(consent);
      state.accountId = "other";
      state.boxes = [];
      for (let i = 0; i < 3; i++) expect((yield* service.list).links).toEqual([]);
      state.accountId = box.accountId;
      expect((yield* service.list).links?.[0]?.state).toBe("active");
      const links = (yield* service.list).links;
      expect(links?.[0]?.state).toBe("quarantined");
      const input = {
        environmentId: manager,
        accountId: box.accountId,
        boxId: box.boxId,
        expectedRevision: links![0]!.revision,
      };
      expect(
        (yield* Effect.flip(
          service.forget({ ...input, expectedRevision: input.expectedRevision + 1 }),
        )).stage,
      ).toBe("stale-revision");
      state.boxes = [box];
      expect((yield* Effect.flip(service.forget(input))).stage).toBe("confirmation-failed");
      expect((yield* service.list).links?.[0]?.state).toBe("active");
    }),
  );
});
