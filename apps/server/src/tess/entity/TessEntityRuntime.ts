import {
  type EnvironmentId,
  type TessEntityCapabilities,
  type TessEntityHost,
  type TessEntityHostKind,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../config.ts";
import * as DirectEndpoints from "../../environment/DirectEndpoints.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import * as TessMachineSetupService from "../TessMachineSetupService.ts";
import * as TessRuntimeService from "../TessRuntimeService.ts";
import {
  make as makeTessEntityService,
  TessEntityService,
  type TessEntityServiceConfig,
} from "./TessEntityService.ts";
import { makeLocalResourceSampler } from "./TessEntityResources.ts";
import { TessEntityShutdownInhibitor } from "./TessEntityShutdownInhibitor.ts";

const kindFor = (label: string, machine: string | undefined): TessEntityHostKind => {
  const value = `${label} ${machine ?? ""}`.toLowerCase();
  if (value.includes("vps") || value.includes("cloud")) return "vps";
  if (value.includes("dell")) return "dell";
  if (value.includes("imac") || value.includes("mac")) return "imac";
  return "other";
};

const emptyCapabilities: TessEntityCapabilities = {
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

const localCapabilities = (input: {
  readonly os: string;
  readonly machine: string | undefined;
}): TessEntityCapabilities => {
  const desktopLike =
    input.os === "darwin" ||
    input.machine === "desktop" ||
    input.machine === "laptop" ||
    input.machine === "mac-mini" ||
    input.machine === "mac-studio";
  return {
    microphone: desktopLike,
    camera: input.os === "darwin",
    screen: desktopLike,
    touchId: input.os === "darwin",
    // Local model hosting is possible on the machines but not proven by the server yet.
    localModels: false,
    foregroundComputerControl: input.os === "darwin",
    backgroundWorkspace: true,
    visibleBrowser: desktopLike,
    headlessBrowser: true,
    workers: true,
  };
};

const peerHost = (input: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly urls: ReadonlyArray<string>;
  readonly lastReachedAt: string | null;
  readonly reachable: boolean;
}): TessEntityHost => ({
  hostId: input.environmentId,
  environmentId: input.environmentId,
  kind: kindFor(input.label, undefined),
  label: input.label,
  urls: [...input.urls],
  capabilities: emptyCapabilities,
  lastSeenAt: input.lastReachedAt,
  stateVersion: 0,
  reachable: input.reachable,
});

/** Production entity service. Peers come from T3's existing linked-environment registry. */
export const layerProduction = Layer.effect(
  TessEntityService,
  Effect.gen(function* () {
    const serverConfig = yield* ServerConfig.ServerConfig;
    const environment = yield* ServerEnvironment.ServerEnvironment;
    const directEndpoints = yield* DirectEndpoints.DirectEndpoints;
    const peerLinks = yield* PeerLinks.PeerLinks;
    const descriptor = yield* environment.getDescriptor;
    const endpoints = yield* directEndpoints.resolve().pipe(Effect.orElseSucceed(() => []));
    const machine = descriptor.platform.machine;
    const hostKind = kindFor(descriptor.label, machine);
    const localHost: TessEntityServiceConfig["localHost"] = {
      hostId: descriptor.environmentId,
      environmentId: descriptor.environmentId,
      kind: hostKind,
      label: descriptor.label,
      urls: endpoints.map((endpoint) => endpoint.httpBaseUrl),
      capabilities: localCapabilities({
        os: descriptor.platform.os,
        machine,
      }),
    };
    const config: TessEntityServiceConfig = {
      stateDir: serverConfig.stateDir,
      localHost,
      leaseDurationMs: 30_000,
      heartbeatIntervalMs: 5_000,
    };
    const runtime = yield* TessRuntimeService.TessRuntimeService;
    const service = yield* makeTessEntityService({
      ...config,
      sampleResources: makeLocalResourceSampler(),
      hasActiveReply: runtime.hasActiveTurn,
    });
    const machineSetup = yield* TessMachineSetupService.TessMachineSetupService;
    // Approval snapshots the setup at request time, but the job runs detached and only its
    // completion makes this host ready. Mirror each finished job into the entity record so
    // readiness replicates to peers instead of staying at the "setting_up" snapshot.
    const syncMachineSetup = Effect.gen(function* () {
      const setup = yield* machineSetup.status.pipe(Effect.option);
      if (Option.isNone(setup)) return;
      const status = yield* service.getStatus;
      const self = status.hosts.find((host) => host.hostId === status.localHostId);
      if (self === undefined) return;
      yield* service.registerHost({ ...self, machineSetup: setup.value });
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning(
          `Tess machine setup synchronization failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        ),
      ),
    );
    yield* syncMachineSetup;
    yield* Effect.forkScoped(
      Stream.runForEach(machineSetup.events, (event) =>
        event.type === "job-completed" || event.type === "job-failed"
          ? syncMachineSetup
          : Effect.void,
      ),
    );
    const links = yield* peerLinks.list.pipe(Effect.orElseSucceed(() => []));
    for (const link of links) {
      if (link.environmentId === descriptor.environmentId) continue;
      yield* service.registerHost(
        peerHost({
          environmentId: link.environmentId,
          label: link.label,
          urls: link.urls,
          lastReachedAt:
            link.lastReachedAt === null ? null : DateTime.formatIso(link.lastReachedAt),
          reachable: link.status === "reachable",
        }),
      );
    }
    yield* service.start;
    if (descriptor.platform.os === "linux") {
      const inhibitor = new TessEntityShutdownInhibitor();
      const syncInhibitor = (status: {
        readonly activeHostId: string | null;
        readonly localHostId: string;
        readonly policy?: { readonly shutdownGuardEnabled?: boolean } | undefined;
        readonly hosts: ReadonlyArray<{
          readonly hostId: string;
          readonly shutdownGuardOptOut?: boolean | undefined;
        }>;
      }) => {
        const self = status.hosts.find((host) => host.hostId === status.localHostId);
        inhibitor.update(
          status.activeHostId === status.localHostId &&
            status.policy?.shutdownGuardEnabled !== false &&
            self?.shutdownGuardOptOut !== true,
        );
      };
      syncInhibitor(yield* service.getStatus);
      yield* Effect.forkScoped(
        Stream.runForEach(service.events, (event) =>
          Effect.sync(() => {
            if (event.type === "status_changed") syncInhibitor(event.status);
          }),
        ),
      );
      yield* Effect.addFinalizer(() => Effect.sync(() => inhibitor.stop()));
    }
    return service;
  }),
);
