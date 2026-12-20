import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  EnvironmentId,
  NodeId,
  ThreadId,
  type PeerLink,
  type PeerLinkCreateInput,
  PeerLinkError,
  type SandboxBox,
  type SandboxManagedLink,
} from "@t3tools/contracts";
import { describe, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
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
const forgetInput = (link: SandboxManagedLink) => ({
  accountId: link.accountId,
  boxId: link.boxId,
  expectedRevision: link.revision,
});
const forgetInputForBox = () => ({
  accountId: box.accountId,
  boxId: box.boxId,
});
const request = { name: box.name, requestId: "d14b23e9-5607-4a3f-be03-ff9ed0805d91" };
const address = "https://3774-0123456789abcdefghijklmnop.instabox.tech";
const retiredAt = DateTime.formatIso(DateTime.makeUnsafe("2026-12-13T09:18:00Z"));
const retiredBox = (index: number): SandboxBox => ({
  ...box,
  boxId: `m_0123456789abcdefghijklmno${["a", "b", "c"][index]}`,
  name: `retired-${index}`,
});
const retiredEnvironment = (index: number) => EnvironmentId.make(`worker-${index}`);
const retiredAddress = (current: SandboxBox) =>
  `https://3774-${current.boxId.replace(/^m_/, "")}.instabox.tech`;
const seedRetired = (index: number) => (lifecycle: SandboxLifecycle.SandboxLifecycle["Service"]) =>
  Effect.gen(function* () {
    const current = retiredBox(index);
    yield* lifecycle.recordProvisioned({
      box: current,
      managerEnvironmentId: manager,
      requestId: `retired-${index}`,
      now: retiredAt,
    });
    yield* lifecycle.adopt({
      box: current,
      managerEnvironmentId: manager,
      targetEnvironmentId: retiredEnvironment(index),
      targetLinkedAt: retiredAt,
      now: retiredAt,
    });
    yield* lifecycle.confirmForget({
      accountId: current.accountId,
      boxId: current.boxId,
      managerEnvironmentId: manager,
      activeBoxIds: [],
      now: retiredAt,
    });
  });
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
  const initialLink: PeerLink = {
    environmentId: target,
    label: box.name,
    urls: [address],
    access: "auto",
    linkedAt: DateTime.makeUnsafe("2026-12-13T09:18:00Z"),
    expiresAt: DateTime.makeUnsafe(1_900_000_000_000),
    lastReachedAt: null,
    lastError: null,
  };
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
    cardLink: initialLink as PeerLink,
    worker: false,
    purchases: 0,
    removals: 0,
    publishedCount: 0,
    pairs: 0,
    invocations: 0,
    truncated: false,
    unreachable: false,
    failStep: "" as "" | "setup" | "pair" | "port",
    startedDuringConfirmation: false,
    failInventory: false,
    failRemove: false,
    failUnlink: false,
    failSync: false as false | "disabled" | "pairing_rejected" | "storage",
    unlinks: [] as Array<string>,
    unlinkRequests: [] as Array<{ environmentId: string; expectedLinkedAt: string | null }>,
    unlinkFailures: 0,
    // Every started unlink parks here so a test can prove the batch ran together.
    unlinkBarrier: null as null | {
      readonly expected: number;
      readonly reached: Deferred.Deferred<void, never>;
      readonly release: Deferred.Deferred<void, never>;
    },
    unlinkWaiting: 0,
    offlineTargets: new Set<string>(),
    replacement: null as PeerLink | null,
    raceAfterRead: null as PeerLink | null,
    alreadyLinked: false,
    expiredLinkDuringPair: false,
    replaceOnResolve: null as PeerLink | null,
    extraLinks: new Map<string, PeerLink>(),
    inventoryChecks: 0,
    switchAt: 0,
    linkUnlessCalls: [] as Array<PeerLinkCreateInput>,
    linkCalls: [] as Array<PeerLinkCreateInput>,
    syncCalls: [] as Array<{
      environmentId: string;
      enabled: boolean;
      expectedLinkedAt: string | null;
    }>,
    confirmations: [] as Array<{ accountId: string; boxId: string }>,
    confirmMissing: "missing" as "missing" | "present" | "error",
  };
  const link = initialLink;
  const heldLink = () => state.replacement ?? state.cardLink;
  const provider = Layer.succeed(SandboxProvider.SandboxProvider, {
    listBoxes: () => Effect.sync(() => state.boxes),
    inventory: Effect.suspend(() =>
      state.failInventory
        ? Effect.fail(
            new SandboxProvider.SandboxProviderError({
              operation: "list",
              stage: "process-failed",
            }),
          )
        : Effect.sync(() => ({
            accountId: ++state.inventoryChecks === state.switchAt ? "other" : state.accountId,
            boxes: state.boxes,
          })),
    ),
    provisionBox: () =>
      Effect.sync(() => {
        state.purchases++;
        return box;
      }),
    confirmMissingBox: (input) =>
      Effect.suspend(() => {
        state.confirmations.push({ accountId: input.accountId, boxId: input.boxId });
        if (state.startedDuringConfirmation) state.running = true;
        if (state.accountId !== input.accountId)
          return Effect.fail(
            new SandboxProvider.SandboxProviderError({
              operation: "remove",
              stage: "account-mismatch",
              boxId: input.boxId,
            }),
          );
        if (state.confirmMissing === "error")
          return Effect.fail(
            new SandboxProvider.SandboxProviderError({
              operation: "remove",
              stage: "process-failed",
              boxId: input.boxId,
            }),
          );
        return Effect.succeed(state.confirmMissing === "missing");
      }),
    removeBox: (input) =>
      state.failRemove
        ? Effect.fail(
            new SandboxProvider.SandboxProviderError({
              operation: "remove",
              stage: "process-failed",
              boxId: input.boxId,
            }),
          )
        : Effect.sync(() => {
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
    names: Effect.sync(() => [
      ...(state.linked ? [{ environmentId: target, label: box.name }] : []),
      ...[...state.extraLinks.values()].map((held) => ({
        environmentId: held.environmentId,
        label: held.label,
      })),
    ]),
    get: (environmentId) =>
      Effect.gen(function* () {
        if (environmentId !== target) {
          if (state.offlineTargets.has(environmentId))
            return yield* new PeerLinkError({
              reason: "unreachable",
              message: "PRIVATE-PEER-ERROR",
            });
          return Option.fromNullishOr(state.extraLinks.get(environmentId));
        }
        const held = heldLink();
        // A pairing that lands right after this read is the race the delete re-checks.
        if (state.raceAfterRead !== null) {
          state.replacement = state.raceAfterRead;
          state.raceAfterRead = null;
        }
        return state.linked ? Option.some(held) : Option.none();
      }),
    storedLinks: Effect.sync(() => [
      ...(state.linked ? [heldLink()] : []),
      ...state.extraLinks.values(),
    ]),
    unlink: (environmentId, options) =>
      Effect.gen(function* () {
        if (state.failUnlink) {
          state.unlinkFailures++;
          return yield* new PeerLinkError({
            reason: "storage",
            message: "PRIVATE-PEER-ERROR",
          });
        }
        if (state.unlinkBarrier !== null) {
          state.unlinkWaiting++;
          const barrier = state.unlinkBarrier;
          if (state.unlinkWaiting === barrier.expected)
            yield* Deferred.succeed(barrier.reached, undefined);
          yield* Deferred.await(barrier.release);
        }
        state.unlinkRequests.push({
          environmentId,
          expectedLinkedAt:
            options?.expectedLinkedAt === undefined
              ? null
              : DateTime.formatIso(options.expectedLinkedAt),
        });
        if (environmentId === target) {
          if (!state.linked) return { removed: false, endedThere: false };
          const held = state.replacement ?? state.cardLink;
          if (
            options?.expectedLinkedAt !== undefined &&
            DateTime.formatIso(held.linkedAt) !== DateTime.formatIso(options.expectedLinkedAt)
          ) {
            return { removed: false, endedThere: false };
          }
          state.unlinks.push(environmentId);
          state.linked = false;
          return { removed: true, endedThere: false };
        }
        const removed = state.extraLinks.delete(environmentId);
        if (removed) state.unlinks.push(environmentId);
        return { removed, endedThere: false };
      }),
    link: (input) =>
      Effect.gen(function* () {
        if (state.unreachable) {
          return yield* new PeerLinkError({ reason: "unreachable", message: "PRIVATE-PEER-ERROR" });
        }
        expect(input).toMatchObject({
          url: address,
          expectedEnvironmentId: target,
          expectedLabel: box.name,
          pairingCode: "fixture-pair-code",
        });
        state.linkCalls.push(input);
        state.pairs++;
        state.cardLink = {
          ...state.cardLink,
          urls: [input.url],
          access: input.access,
          linkedAt: DateTime.add(state.cardLink.linkedAt, { seconds: 60 }),
          // PeerLinks preserves the stored sharing flag when replacing a row.
          providerLoginSync: state.cardLink.providerLoginSync === true,
        };
        state.replacement = null;
        state.expires = false;
        state.linked = true;
        return state.cardLink;
      }),
    linkUnlessLinked: (input) =>
      Effect.gen(function* () {
        if (state.unreachable) {
          return yield* new PeerLinkError({ reason: "unreachable", message: "PRIVATE-PEER-ERROR" });
        }
        expect(input).toMatchObject({
          url: address,
          expectedEnvironmentId: target,
          expectedLabel: box.name,
          pairingCode: "fixture-pair-code",
        });
        state.linkUnlessCalls.push(input);
        const replacedLinkedAt =
          state.expiredLinkDuringPair || state.linked
            ? DateTime.formatIso((state.replacement ?? state.cardLink).linkedAt)
            : undefined;
        if (!state.alreadyLinked) state.pairs++;
        if (!state.alreadyLinked) {
          state.cardLink = {
            ...state.cardLink,
            urls: [input.url],
            access: input.access,
            providerLoginSync: state.linked ? state.cardLink.providerLoginSync === true : false,
          };
          state.replacement = null;
        }
        state.expires = false;
        state.linked = true;
        return {
          link: heldLink(),
          alreadyLinked: state.alreadyLinked,
          ...(replacedLinkedAt === undefined ? {} : { replacedLinkedAt }),
        };
      }),
    setProviderLoginSync: (environmentId, enabled, expectedLinkedAt) =>
      Effect.gen(function* () {
        state.syncCalls.push({
          environmentId,
          enabled,
          expectedLinkedAt:
            expectedLinkedAt === undefined ? null : DateTime.formatIso(expectedLinkedAt),
        });
        if (state.failSync !== false) {
          return yield* new PeerLinkError({
            reason: state.failSync,
            message: "PRIVATE-PEER-ERROR",
          });
        }
        if (environmentId !== target || !state.linked) {
          return yield* new PeerLinkError({
            reason: "unknown_link",
            message: "PRIVATE-PEER-ERROR",
          });
        }
        const held = heldLink();
        if (
          expectedLinkedAt !== undefined &&
          DateTime.formatIso(held.linkedAt) !== DateTime.formatIso(expectedLinkedAt)
        ) {
          return yield* new PeerLinkError({
            reason: "pairing_rejected",
            message: "This link has changed.",
          });
        }
        if (state.expires) {
          return yield* new PeerLinkError({ reason: "expired", message: "PRIVATE-PEER-ERROR" });
        }
        if (enabled && held.access !== "full-access") {
          return yield* new PeerLinkError({
            reason: "pairing_rejected",
            message: "PRIVATE-PEER-ERROR",
          });
        }
        const updated = { ...held, providerLoginSync: enabled };
        if (state.replacement !== null) state.replacement = updated;
        else state.cardLink = updated;
        return updated;
      }),
    resolve: (id) =>
      Effect.gen(function* () {
        expect(id).toBe(target);
        expect(state.linked).toBe(true);
        if (state.expires)
          return yield* new PeerLinkError({ reason: "expired", message: "expired" });
        return {
          link: state.replaceOnResolve ?? heldLink(),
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
  const build = (
    seed?: (
      lifecycle: SandboxLifecycle.SandboxLifecycle["Service"],
    ) => Effect.Effect<void, SandboxLifecycle.SandboxLifecycleError>,
  ) =>
    Layer.build(all).pipe(
      Effect.flatMap((context) =>
        Effect.gen(function* () {
          if (seed !== undefined) {
            yield* seed(Context.get(context, SandboxLifecycle.SandboxLifecycle));
          }
          return yield* SandboxManagement.make(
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
          ).pipe(Effect.provideContext(context));
        }),
      ),
    );
  return { state, link, open: build(), openWith: build };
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
  it.effect("keeps Auto access and provider sign-in sharing off when older callers omit them", () =>
    Effect.gen(function* () {
      const { state, open } = fixture();
      const service = yield* open;
      expect((yield* service.connect(consent)).link.targetEnvironmentId).toBe(target);
      expect(state.linkUnlessCalls[0]?.access).toBe("auto");
      expect(state.cardLink.access).toBe("auto");
      expect(state.cardLink.providerLoginSync).toBe(false);
      expect(state.syncCalls).toEqual([]);
      expect((yield* service.list).links?.[0]).toMatchObject({
        access: "auto",
        providerLoginSync: false,
      });
    }),
  );
  it.effect("connects with chosen full access and explicit provider sign-in sharing", () =>
    Effect.gen(function* () {
      const { state, open } = fixture();
      const service = yield* open;
      expect(
        yield* service.provision({
          ...request,
          connect: true,
          access: "full-access",
          shareProviderLogins: true,
        }),
      ).toEqual({ box, connection: "linked" });
      expect(state.linkUnlessCalls[0]?.access).toBe("full-access");
      expect(state.cardLink.access).toBe("full-access");
      expect(state.cardLink.providerLoginSync).toBe(true);
      expect(state.syncCalls).toEqual([
        {
          environmentId: target,
          enabled: true,
          expectedLinkedAt: DateTime.formatIso(state.cardLink.linkedAt),
        },
      ]);
      expect((yield* service.list).links?.[0]).toMatchObject({
        access: "full-access",
        providerLoginSync: true,
        targetEnvironmentId: target,
      });
    }),
  );
  it.effect(
    "recovers an existing Auto link to full access with login sharing and keeps cleanup proof",
    () =>
      Effect.gen(function* () {
        const { state, open } = fixture();
        const service = yield* open;
        yield* service.connect(consent);
        expect(state.cardLink.access).toBe("auto");
        const recovered = yield* service.connect({
          ...consent,
          access: "full-access",
          shareProviderLogins: true,
        });
        expect(recovered.link.targetEnvironmentId).toBe(target);
        expect(recovered.link).toMatchObject({
          access: "full-access",
          providerLoginSync: true,
        });
        expect(state.linkCalls).toHaveLength(1);
        expect(state.linkCalls[0]?.access).toBe("full-access");
        expect(state.pairs).toBe(2);
        expect(state.cardLink.access).toBe("full-access");
        expect(state.cardLink.providerLoginSync).toBe(true);
        expect(state.syncCalls.at(-1)).toEqual({
          environmentId: target,
          enabled: true,
          expectedLinkedAt: DateTime.formatIso(state.cardLink.linkedAt),
        });
        expect((yield* service.list).links?.[0]).toMatchObject({
          access: "full-access",
          providerLoginSync: true,
        });
        expect(yield* service.remove({ ...forgetInputForBox(), confirmedName: box.name })).toEqual({
          box,
        });
        expect(state.unlinks).toEqual([target]);
        expect(state.linked).toBe(false);
      }),
  );
  it.effect("enables and disables login sharing in place on a full-access link", () =>
    Effect.gen(function* () {
      const { state, open } = fixture();
      const service = yield* open;
      yield* service.connect({ ...consent, access: "full-access" });
      expect(state.pairs).toBe(1);
      expect(state.syncCalls).toEqual([]);
      yield* service.connect({ ...consent, access: "full-access", shareProviderLogins: true });
      expect(state.pairs).toBe(1);
      expect(state.linkCalls).toEqual([]);
      expect(state.cardLink.providerLoginSync).toBe(true);
      expect(state.syncCalls.at(-1)?.enabled).toBe(true);
      yield* service.connect({ ...consent, access: "full-access", shareProviderLogins: false });
      expect(state.pairs).toBe(1);
      expect(state.cardLink.providerLoginSync).toBe(false);
      expect(state.syncCalls.at(-1)?.enabled).toBe(false);
    }),
  );
  it.effect("rejects sharing logins without full access before purchasing or pairing", () =>
    Effect.gen(function* () {
      const { state, open } = fixture();
      const service = yield* open;
      expect(
        (yield* Effect.flip(
          service.connect({ ...consent, access: "auto", shareProviderLogins: true }),
        )).stage,
      ).toBe("invalid-input");
      expect(
        (yield* Effect.flip(
          service.provision({
            ...request,
            connect: true,
            access: "approval-required",
            shareProviderLogins: true,
          }),
        )).stage,
      ).toBe("invalid-input");
      expect(state.purchases).toBe(0);
      expect(state.invocations).toBe(0);
      expect(state.pairs).toBe(0);
    }),
  );
  it.effect("maps login-sharing failures to bounded stages without peer causes", () =>
    Effect.gen(function* () {
      const { state, open } = fixture();
      const service = yield* open;
      state.failSync = "disabled";
      const disabled = yield* Effect.flip(
        service.connect({ ...consent, access: "full-access", shareProviderLogins: true }),
      );
      expect(disabled.stage).toBe("not-allowed");
      expect(JSON.stringify(disabled)).not.toContain("PRIVATE-PEER-ERROR");
      state.failSync = "pairing_rejected";
      const rejected = yield* Effect.flip(
        service.connect({ ...consent, access: "full-access", shareProviderLogins: true }),
      );
      expect(rejected.stage).toBe("pairing-failed");
      state.failSync = "storage";
      const storage = yield* Effect.flip(
        service.connect({ ...consent, access: "full-access", shareProviderLogins: true }),
      );
      expect(storage.stage).toBe("state-unavailable");
    }),
  );
  it.effect("shares logins on a manual full-access link without claiming its cleanup", () =>
    Effect.gen(function* () {
      const { state, open } = fixture();
      const service = yield* open;
      state.linked = true;
      state.cardLink = { ...state.cardLink, access: "full-access", providerLoginSync: false };
      yield* service.connect({ ...consent, access: "full-access", shareProviderLogins: true });
      expect(state.pairs).toBe(0);
      expect(state.linkCalls).toEqual([]);
      expect(state.cardLink.providerLoginSync).toBe(true);
      expect(yield* service.remove({ ...forgetInputForBox(), confirmedName: box.name })).toEqual({
        box,
      });
      expect(state.unlinks).toEqual([]);
      expect(state.linked).toBe(true);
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
      const { state, link, open } = fixture();
      const service = yield* open;
      expect(yield* service.provision({ ...request, connect: true })).toEqual({
        box,
        connection: "linked",
      });
      const input = { accountId: box.accountId, boxId: box.boxId, confirmedName: box.name };
      state.running = true;
      expect((yield* Effect.flip(service.remove(input))).stage).toBe("jobs-running");
      expect(state.removals).toBe(0);
      expect(state.unlinks).toEqual([]);
      state.running = false;
      expect(yield* service.remove(input)).toEqual({ box });
      expect(state.removals).toBe(1);
      expect((yield* service.list).links).toEqual([]);
      expect(state.unlinks).toEqual([target]);
      // Only the link this box was adopted with is removed.
      expect(state.unlinkRequests).toEqual([
        { environmentId: target, expectedLinkedAt: DateTime.formatIso(link.linkedAt) },
      ]);
    }),
  );
  it.effect("removes only the deleted box's link, never another box with the same name", () =>
    Effect.gen(function* () {
      const { state, link, openWith } = fixture();
      const sibling: SandboxBox = { ...box, boxId: "m_9876543210abcdefghijklmnop" };
      const siblingTarget = EnvironmentId.make("sibling-worker");
      const service = yield* openWith((lifecycle) =>
        Effect.gen(function* () {
          yield* lifecycle.recordProvisioned({
            box: sibling,
            managerEnvironmentId: manager,
            requestId: "00000000-0000-4000-8000-000000000001",
            now: "2026-12-13T09:00:00Z",
          });
          yield* lifecycle.adopt({
            box: sibling,
            managerEnvironmentId: manager,
            targetEnvironmentId: siblingTarget,
            now: "2026-12-13T09:01:00Z",
          });
        }),
      );
      state.extraLinks.set(siblingTarget, { ...link, environmentId: siblingTarget });
      expect((yield* service.connect(consent)).link.targetEnvironmentId).toBe(target);
      const input = { accountId: box.accountId, boxId: box.boxId, confirmedName: box.name };
      expect(yield* service.remove(input)).toEqual({ box });
      expect(state.unlinks).toEqual([target]);
      expect(state.extraLinks.has(siblingTarget)).toBe(true);
    }),
  );
  it.effect("retires the link of a box deleted outside Tess once its absence is confirmed", () =>
    Effect.gen(function* () {
      const { state, open } = fixture();
      const service = yield* open;
      yield* service.connect(consent);
      state.boxes = [];
      yield* service.list;
      yield* service.list;
      const link = (yield* service.list).links?.[0];
      expect(link?.state).toBe("quarantined");
      expect(
        yield* service.forget({ ...forgetInput(link!), environmentId: manager }),
      ).toMatchObject({
        link: { boxId: box.boxId, state: "forgotten" },
      });
      expect(state.unlinks).toEqual([target]);
      expect(state.linked).toBe(false);
    }),
  );
  it.effect(
    "automatically retires a box deleted directly once its absence and missing id are confirmed",
    () =>
      Effect.gen(function* () {
        const { state, link, open } = fixture();
        const service = yield* open;
        yield* service.connect(consent);
        state.boxes = [];
        yield* service.list;
        yield* service.list;
        const quarantined = (yield* service.list).links?.[0];
        expect(quarantined?.state).toBe("quarantined");
        expect(state.unlinks).toEqual([]);
        expect(state.confirmations).toEqual([]);

        yield* service.retryLinkCleanup;
        expect(state.confirmations).toEqual([{ accountId: box.accountId, boxId: box.boxId }]);
        expect(state.unlinks).toEqual([target]);
        expect(state.unlinkRequests).toEqual([
          { environmentId: target, expectedLinkedAt: DateTime.formatIso(link.linkedAt) },
        ]);
        expect(state.linked).toBe(false);
        expect((yield* service.list).links).toEqual([]);
      }),
  );
  it.live("starts every retired link's unlink before waiting for any one to finish", () =>
    Effect.gen(function* () {
      const { state, openWith } = fixture();
      const reached = yield* Deferred.make<void, never>();
      const release = yield* Deferred.make<void, never>();
      const service = yield* openWith((lifecycle) =>
        Effect.forEach([0, 1, 2], (index) => seedRetired(index)(lifecycle), { discard: true }),
      );
      const targets = [0, 1, 2].map((index) => {
        const current = retiredBox(index);
        const environment = retiredEnvironment(index);
        state.extraLinks.set(environment, {
          environmentId: environment,
          label: current.name,
          urls: [retiredAddress(current)],
          access: "auto",
          linkedAt: DateTime.makeUnsafe(retiredAt),
          expiresAt: DateTime.makeUnsafe(1_900_000_000_000),
          lastReachedAt: null,
          lastError: null,
        });
        return environment;
      });
      state.unlinkBarrier = { expected: targets.length, reached, release };
      const cleanup = yield* service.retryLinkCleanup.pipe(Effect.forkChild);
      yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined).pipe(Effect.ignore));
      // A serial batch never reaches this milestone, so the timeout fails the test.
      const allStarted = yield* Deferred.await(reached).pipe(Effect.timeoutOption("2 seconds"));
      expect(Option.isSome(allStarted)).toBe(true);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(cleanup);
      expect(state.unlinks.toSorted()).toEqual([...targets].map(String).sort());
      expect(state.unlinkRequests).toHaveLength(targets.length);
    }),
  );
  it.effect("unlinks a reachable retired link while another linked machine is offline", () =>
    Effect.gen(function* () {
      const { state, openWith } = fixture();
      const service = yield* openWith((lifecycle) =>
        Effect.forEach([0, 1], (index) => seedRetired(index)(lifecycle), { discard: true }),
      );
      const targets = [0, 1].map((index) => {
        const current = retiredBox(index);
        const environment = retiredEnvironment(index);
        state.extraLinks.set(environment, {
          environmentId: environment,
          label: current.name,
          urls: [retiredAddress(current)],
          access: "auto",
          linkedAt: DateTime.makeUnsafe(retiredAt),
          expiresAt: DateTime.makeUnsafe(1_900_000_000_000),
          lastReachedAt: null,
          lastError: null,
        });
        return environment;
      });
      const [offline, online] = targets;
      state.offlineTargets.add(offline!);
      yield* service.retryLinkCleanup;
      expect(state.unlinks).toEqual([online]);
      // The offline record stays queued, so a later retry still removes it.
      state.offlineTargets.delete(offline!);
      yield* service.retryLinkCleanup;
      expect(state.unlinks.toSorted()).toEqual(targets.map(String).sort());
    }),
  );
  it.effect(
    "requires repeated absence and a fresh exact provider confirmation before cleanup",
    () =>
      Effect.gen(function* () {
        const { state, open } = fixture();
        const service = yield* open;
        yield* service.connect(consent);
        state.boxes = [];
        expect((yield* service.list).links?.[0]?.state).toBe("active");
        yield* service.retryLinkCleanup;
        expect(state.confirmations).toEqual([]);
        expect(state.unlinks).toEqual([]);
        expect(state.linked).toBe(true);

        expect((yield* service.list).links?.[0]?.state).toBe("quarantined");
        state.confirmMissing = "error";
        yield* service.retryLinkCleanup;
        expect(state.unlinks).toEqual([]);
        expect(state.linked).toBe(true);
        expect((yield* service.list).links?.[0]?.state).toBe("quarantined");

        state.confirmMissing = "present";
        yield* service.retryLinkCleanup;
        expect(state.unlinks).toEqual([]);
        expect(state.linked).toBe(true);
        expect((yield* service.list).links?.[0]?.state).toBe("quarantined");

        state.confirmMissing = "missing";
        yield* service.retryLinkCleanup;
        expect(state.unlinks).toEqual([target]);
        expect(state.linked).toBe(false);
        expect((yield* service.list).links).toEqual([]);
      }),
  );
  it.effect("keeps a replaced link paired at the same address and still quarantined", () =>
    Effect.gen(function* () {
      const { state, link, open } = fixture();
      const service = yield* open;
      yield* service.connect(consent);
      state.boxes = [];
      yield* service.list;
      yield* service.list;
      state.replacement = {
        ...link,
        linkedAt: DateTime.makeUnsafe("2026-12-13T10:00:00Z"),
      };
      yield* service.retryLinkCleanup;
      expect(state.confirmations).toEqual([]);
      expect(state.unlinks).toEqual([]);
      expect(state.linked).toBe(true);
      expect((yield* service.list).links?.[0]).toMatchObject({ state: "quarantined" });
    }),
  );
  it.effect("keeps a quarantined link whose address is not the box's own", () =>
    Effect.gen(function* () {
      const { state, link, open } = fixture();
      const service = yield* open;
      yield* service.connect(consent);
      state.boxes = [];
      yield* service.list;
      yield* service.list;
      state.replacement = { ...link, urls: ["https://3774-recreated.instabox.tech"] };
      yield* service.retryLinkCleanup;
      expect(state.confirmations).toEqual([]);
      expect(state.unlinks).toEqual([]);
      expect(state.linked).toBe(true);
      expect((yield* service.list).links?.[0]).toMatchObject({ state: "quarantined" });
    }),
  );
  it.effect("keeps a quarantined link with running work, then retires it after work drains", () =>
    Effect.gen(function* () {
      const { state, open } = fixture();
      const service = yield* open;
      yield* service.connect(consent);
      state.boxes = [];
      yield* service.list;
      yield* service.list;
      state.running = true;
      yield* service.retryLinkCleanup;
      expect(state.confirmations).toEqual([]);
      expect(state.unlinks).toEqual([]);
      expect(state.linked).toBe(true);
      expect((yield* service.list).links?.[0]).toMatchObject({ state: "quarantined" });
      state.running = false;
      yield* service.retryLinkCleanup;
      expect(state.confirmations).toEqual([{ accountId: box.accountId, boxId: box.boxId }]);
      expect(state.unlinks).toEqual([target]);
      expect(state.linked).toBe(false);
      expect((yield* service.list).links).toEqual([]);
    }),
  );
  it.effect("requires the fresh confirmation on the record's own account", () =>
    Effect.gen(function* () {
      const { state, open } = fixture();
      const service = yield* open;
      yield* service.connect(consent);
      state.boxes = [];
      yield* service.list;
      yield* service.list;
      state.accountId = "other";
      yield* service.retryLinkCleanup;
      expect(state.confirmations).toEqual([{ accountId: box.accountId, boxId: box.boxId }]);
      expect(state.unlinks).toEqual([]);
      expect(state.linked).toBe(true);
      state.accountId = box.accountId;
      expect((yield* service.list).links?.[0]).toMatchObject({ state: "quarantined" });
      yield* service.retryLinkCleanup;
      expect(state.unlinks).toEqual([target]);
      expect(state.linked).toBe(false);
    }),
  );
  it.effect("keeps an unprovable quarantined link for its owner", () =>
    Effect.gen(function* () {
      const { state, open } = fixture();
      const service = yield* open;
      state.linked = true;
      yield* service.connect(consent);
      state.boxes = [];
      yield* service.list;
      yield* service.list;
      expect((yield* service.list).links?.[0]).toMatchObject({ state: "quarantined" });
      yield* service.retryLinkCleanup;
      expect(state.confirmations).toEqual([]);
      expect(state.unlinks).toEqual([]);
      expect(state.linked).toBe(true);
    }),
  );
  it.effect("keeps auto-retired cleanup pending for the next retry and notifies on unlink", () =>
    Effect.gen(function* () {
      const { state, open } = fixture();
      const service = yield* open;
      yield* service.connect(consent);
      state.boxes = [];
      yield* service.list;
      yield* service.list;
      state.failUnlink = true;
      yield* service.retryLinkCleanup;
      expect(state.confirmations).toHaveLength(1);
      expect(state.unlinkFailures).toBe(1);
      expect(state.linked).toBe(true);
      expect(yield* Stream.runHead(service.linkRevisions)).toEqual(Option.some(0));
      state.failUnlink = false;
      yield* service.retryLinkCleanup;
      expect(state.confirmations).toHaveLength(1);
      expect(state.unlinks).toEqual([target]);
      expect(state.linked).toBe(false);
      expect(yield* Stream.runHead(service.linkRevisions)).toEqual(Option.some(1));
    }),
  );
  it.effect(
    "automatically confirms deletion after two background checks without opening Settings",
    () =>
      Effect.gen(function* () {
        const { state, open } = fixture();
        const service = yield* open;
        yield* service.connect(consent);
        state.boxes = [];
        yield* service.pollManagedLinks;
        expect(state.unlinks).toEqual([]);
        state.failInventory = true;
        yield* service.pollManagedLinks;
        expect(state.confirmations).toEqual([]);
        state.failInventory = false;
        yield* service.pollManagedLinks;
        expect(state.unlinks).toEqual([target]);
        expect(state.removals).toBe(0);
      }),
  );
  it.effect("keeps a deleted sandbox linked when a task starts during the confirmation", () =>
    Effect.gen(function* () {
      const { state, open } = fixture();
      const service = yield* open;
      yield* service.connect(consent);
      state.boxes = [];
      yield* service.list;
      yield* service.list;
      state.startedDuringConfirmation = true;
      yield* service.pollManagedLinks;
      expect(state.confirmations).toHaveLength(1);
      expect(state.unlinks).toEqual([]);
      state.running = false;
      state.startedDuringConfirmation = false;
      yield* service.pollManagedLinks;
      expect(state.unlinks).toEqual([target]);
    }),
  );
  it.effect("skips background inventory on a host with no managed boxes", () =>
    Effect.gen(function* () {
      const { state, open } = fixture();
      const service = yield* open;
      yield* service.pollManagedLinks;
      expect(state.inventoryChecks).toBe(0);
      expect(state.confirmations).toHaveLength(0);
    }),
  );
  it.effect("does no provider work on idle cleanup retries", () =>
    Effect.gen(function* () {
      const { state, open } = fixture();
      const service = yield* open;
      yield* service.connect(consent);
      const invocations = state.invocations;
      const checks = state.inventoryChecks;
      yield* service.retryLinkCleanup;
      yield* service.retryLinkCleanup;
      yield* service.retryLinkCleanup;
      expect(state.confirmations).toEqual([]);
      expect(state.invocations).toBe(invocations);
      expect(state.inventoryChecks).toBe(checks);
      expect(state.unlinks).toEqual([]);
    }),
  );
  it.effect("keeps the link when a provider list or delete fails transiently", () =>
    Effect.gen(function* () {
      const { state, open } = fixture();
      const service = yield* open;
      yield* service.connect(consent);
      state.failInventory = true;
      expect((yield* Effect.flip(service.list)).stage).toBe("process-failed");
      expect(state.unlinks).toEqual([]);
      state.failInventory = false;
      state.failRemove = true;
      const input = { accountId: box.accountId, boxId: box.boxId, confirmedName: box.name };
      expect((yield* Effect.flip(service.remove(input))).stage).toBe("process-failed");
      expect(state.removals).toBe(0);
      expect(state.unlinks).toEqual([]);
      state.failRemove = false;
      expect((yield* service.list).links?.[0]?.state).toBe("active");
      expect(state.unlinks).toEqual([]);
    }),
  );
  it.effect("retires the link after running work drains a pending removal", () =>
    Effect.gen(function* () {
      const { state, open } = fixture();
      const service = yield* open;
      yield* service.connect(consent);
      state.boxes = [];
      state.running = true;
      yield* service.list;
      yield* service.list;
      const link = (yield* service.list).links?.[0];
      expect(link?.state).toBe("quarantined");
      expect(
        (yield* Effect.flip(service.forget({ ...forgetInput(link!), environmentId: manager })))
          .stage,
      ).toBe("jobs-running");
      expect(state.unlinks).toEqual([]);
      state.running = false;
      // Reading is how the pending removal settles, but the list itself removes no link.
      expect((yield* service.list).links).toEqual([]);
      expect(state.unlinks).toEqual([]);
      yield* service.retryLinkCleanup;
      expect(state.unlinks).toEqual([target]);
    }),
  );
  it.effect("keeps a replacement paired at the same address after a failed cleanup", () =>
    Effect.gen(function* () {
      const { state, link, open } = fixture();
      const service = yield* open;
      yield* service.connect(consent);
      state.failUnlink = true;
      const input = { accountId: box.accountId, boxId: box.boxId, confirmedName: box.name };
      expect(yield* service.remove(input)).toEqual({ box });
      expect(state.unlinkFailures).toBe(1);
      expect(state.linked).toBe(true);

      // Same address and Auto access, but a new pairing: only the remembered identity tells.
      state.replacement = {
        ...link,
        linkedAt: DateTime.makeUnsafe("2026-12-13T10:00:00Z"),
      };
      state.failUnlink = false;
      yield* service.retryLinkCleanup;
      expect(state.unlinks).toEqual([]);
      expect(state.linked).toBe(true);
      expect(state.unlinkRequests).toEqual([]);

      // Its record stops asking, so no later retry can take the replacement.
      yield* service.retryLinkCleanup;
      expect(state.unlinks).toEqual([]);
      expect(state.linked).toBe(true);
    }),
  );
  it.effect("keeps a replacement that lands between the read and the delete", () =>
    Effect.gen(function* () {
      const { state, link, open } = fixture();
      const service = yield* open;
      yield* service.connect(consent);
      state.failUnlink = true;
      const input = { accountId: box.accountId, boxId: box.boxId, confirmedName: box.name };
      expect(yield* service.remove(input)).toEqual({ box });
      state.failUnlink = false;
      const replacement = {
        ...link,
        linkedAt: DateTime.makeUnsafe("2026-12-13T10:00:00Z"),
      };
      state.raceAfterRead = replacement;
      yield* service.retryLinkCleanup;
      // The read still saw the old link; the delete refused the replacement.
      expect(state.unlinkRequests).toEqual([
        { environmentId: target, expectedLinkedAt: DateTime.formatIso(link.linkedAt) },
      ]);
      expect(state.unlinks).toEqual([]);
      expect(state.linked).toBe(true);
      expect(state.replacement).toBe(replacement);

      // The record stops asking once it cannot match, so the replacement is never taken.
      yield* service.retryLinkCleanup;
      expect(state.unlinkRequests).toHaveLength(1);
      expect(state.linked).toBe(true);
    }),
  );
  it.effect("keeps a link that is not the retired box's own address", () =>
    Effect.gen(function* () {
      const { state, link, open } = fixture();
      const service = yield* open;
      yield* service.connect(consent);
      state.failUnlink = true;
      const input = { accountId: box.accountId, boxId: box.boxId, confirmedName: box.name };
      expect(yield* service.remove(input)).toEqual({ box });
      state.replacement = { ...link, urls: ["https://3774-recreated.instabox.tech"] };
      state.failUnlink = false;
      yield* service.retryLinkCleanup;
      expect(state.unlinks).toEqual([]);
      expect(state.linked).toBe(true);
    }),
  );
  it.effect("never claims a link paired by hand before Connect", () =>
    Effect.gen(function* () {
      const { state, open } = fixture();
      const service = yield* open;
      // A matching Auto link already exists, made outside the sandbox flow.
      state.linked = true;
      expect((yield* service.connect(consent)).link.targetEnvironmentId).toBe(target);
      expect(state.pairs).toBe(0);
      const input = { accountId: box.accountId, boxId: box.boxId, confirmedName: box.name };
      expect(yield* service.remove(input)).toEqual({ box });
      // Reusing it is not proof this sandbox made it, so removal leaves it for its owner.
      expect(state.unlinks).toEqual([]);
      expect(state.linked).toBe(true);
    }),
  );
  it.effect("never claims a manual link after repairing it on Retry", () =>
    Effect.gen(function* () {
      const { state, open } = fixture();
      const service = yield* open;
      state.linked = true;
      yield* service.connect(consent);
      state.expires = true;
      yield* service.connect(consent);
      expect(state.pairs).toBe(1);
      yield* service.remove({
        accountId: box.accountId,
        boxId: box.boxId,
        confirmedName: box.name,
      });
      expect(state.unlinks).toEqual([]);
      expect(state.linked).toBe(true);
    }),
  );
  it.effect("does not claim an expired link that appeared during Connect", () =>
    Effect.gen(function* () {
      const { state, open } = fixture();
      const service = yield* open;
      state.expiredLinkDuringPair = true;
      yield* service.connect(consent);
      yield* service.remove({
        accountId: box.accountId,
        boxId: box.boxId,
        confirmedName: box.name,
      });
      expect(state.unlinks).toEqual([]);
      expect(state.linked).toBe(true);
    }),
  );
  it.effect("keeps proof when renewing its own expired link", () =>
    Effect.gen(function* () {
      const { state, open } = fixture();
      const service = yield* open;
      yield* service.connect(consent);
      state.expires = true;
      yield* service.connect(consent);
      expect(state.pairs).toBe(2);
      yield* service.remove({
        accountId: box.accountId,
        boxId: box.boxId,
        confirmedName: box.name,
      });
      expect(state.unlinks).toEqual([target]);
      expect(state.linked).toBe(false);
    }),
  );
  it.effect("keeps cleanup proof through a reconnect that reuses the same link", () =>
    Effect.gen(function* () {
      const { state, open } = fixture();
      const service = yield* open;
      yield* service.connect(consent);
      yield* service.connect(consent);
      expect(state.pairs).toBe(1);
      const input = { accountId: box.accountId, boxId: box.boxId, confirmedName: box.name };
      expect(yield* service.remove(input)).toEqual({ box });
      expect(state.unlinks).toEqual([target]);
      expect(state.linked).toBe(false);
    }),
  );
  it.effect("never claims a link that appeared while connecting", () =>
    Effect.gen(function* () {
      const { state, open } = fixture();
      const service = yield* open;
      // The link appears between the lookup and pairing, so this flow did not make it.
      state.alreadyLinked = true;
      expect((yield* service.connect(consent)).link.targetEnvironmentId).toBe(target);
      expect(state.pairs).toBe(0);
      const input = { accountId: box.accountId, boxId: box.boxId, confirmedName: box.name };
      expect(yield* service.remove(input)).toEqual({ box });
      expect(state.unlinks).toEqual([]);
      expect(state.linked).toBe(true);
    }),
  );
  it.effect("refuses to claim a link replaced between pairing and reading it", () =>
    Effect.gen(function* () {
      const { state, link, open } = fixture();
      const service = yield* open;
      state.replaceOnResolve = {
        ...link,
        linkedAt: DateTime.makeUnsafe("2026-12-13T10:00:00Z"),
      };
      expect((yield* Effect.flip(service.connect(consent))).stage).toBe("environment-mismatch");
      const input = { accountId: box.accountId, boxId: box.boxId, confirmedName: box.name };
      expect(yield* service.remove(input)).toEqual({ box });
      expect(state.unlinks).toEqual([]);
      expect(state.linked).toBe(true);
    }),
  );
  it.effect("updates open maps when the link was deleted before unlink reported an error", () =>
    Effect.gen(function* () {
      const { state, open } = fixture();
      const service = yield* open;
      yield* service.connect(consent);
      state.failUnlink = true;
      yield* service.remove({
        accountId: box.accountId,
        boxId: box.boxId,
        confirmedName: box.name,
      });
      expect(state.unlinkFailures).toBe(1);
      // The link row disappeared even though removing the corresponding secret failed.
      state.linked = false;
      state.failUnlink = false;
      yield* service.retryLinkCleanup;
      yield* service.retryLinkCleanup;
      expect(yield* Stream.runHead(service.linkRevisions)).toEqual(Option.some(1));
      expect(state.unlinkRequests).toEqual([]);
    }),
  );
  it.effect("keeps a denied link cleanup pending for a later retry", () =>
    Effect.gen(function* () {
      const { state, open } = fixture();
      const service = yield* open;
      yield* service.connect(consent);
      state.failUnlink = true;
      const input = { accountId: box.accountId, boxId: box.boxId, confirmedName: box.name };
      expect(yield* service.remove(input)).toEqual({ box });
      expect(state.unlinks).toEqual([]);
      expect(state.linked).toBe(true);
      // Reading the list never removes a link; only a confirmed removal or its retry does.
      yield* service.list;
      expect(state.unlinks).toEqual([]);
      const revision = () => Stream.runHead(service.linkRevisions);
      expect(yield* revision()).toEqual(Option.some(0));
      state.failUnlink = false;
      yield* service.retryLinkCleanup;
      expect(state.unlinks).toEqual([target]);
      expect(state.linked).toBe(false);
      expect(yield* revision()).toEqual(Option.some(1));
      yield* service.retryLinkCleanup;
      expect(yield* revision()).toEqual(Option.some(1));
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
