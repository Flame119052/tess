import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId, type TessEntityHost } from "@t3tools/contracts";

import { decideTessModelPlacement } from "./tessModelPlacement.ts";

const capabilities: TessEntityHost["capabilities"] = {
  microphone: false,
  camera: false,
  screen: false,
  touchId: false,
  localModels: true,
  foregroundComputerControl: false,
  backgroundWorkspace: true,
  visibleBrowser: false,
  headlessBrowser: true,
  workers: true,
};

const host = (
  hostId: string,
  memoryPercent: number,
  options?: { approved?: boolean; reachable?: boolean; tierReady?: boolean },
): TessEntityHost => ({
  hostId,
  environmentId: EnvironmentId.make(hostId),
  kind: "server",
  label: hostId,
  urls: [],
  capabilities,
  lastSeenAt: "2026-12-05T00:00:00.000Z",
  stateVersion: 1,
  reachable: options?.reachable ?? true,
  resources: {
    cpuPercent: 10,
    memoryPercent,
    load1: 0,
    load5: 0,
    load15: 0,
    sampledAt: "2026-12-05T00:00:00.000Z",
  },
  machineSetup: {
    state: "ready",
    approved: options?.approved ?? true,
    installed: true,
    versionCompatible: true,
    homeCreated: true,
    models: [],
    ttsTiers: [
      {
        tierId: "local-low",
        label: "Low memory local",
        ready: options?.tierReady ?? true,
        activeModelId: "kokoro-onnx-compat",
        reasons: [],
      },
    ],
    steps: [],
    installPlan: [],
    detail: null,
    updatedAt: "2026-12-05T00:00:00.000Z",
  },
});

const placement = (mode: "local" | "auto" | "host", hostId: string | null = null) => ({
  mind: { mode, hostId },
  tts: { mode, hostId },
});

describe("decideTessModelPlacement", () => {
  it("keeps local placement local", () => {
    expect(
      decideTessModelPlacement({
        placement: placement("local"),
        role: "mind",
        hosts: [host("local", 90), host("peer", 10)],
        localHostId: "local",
      }),
    ).toEqual({ type: "local", reason: "placement is local" });
  });

  it("uses a named approved peer only when reachable", () => {
    const decision = decideTessModelPlacement({
      placement: placement("host", "peer"),
      role: "mind",
      hosts: [host("local", 90), host("peer", 10)],
      localHostId: "local",
    });
    expect(decision.type).toBe("host");
    expect(
      decideTessModelPlacement({
        placement: placement("host", "peer"),
        role: "mind",
        hosts: [host("local", 90), host("peer", 10, { approved: false })],
        localHostId: "local",
      }).type,
    ).toBe("local");
  });

  it("auto-offloads only when local memory pressure is high and a peer is clearly lighter", () => {
    const decision = decideTessModelPlacement({
      placement: placement("auto"),
      role: "mind",
      hosts: [host("local", 82), host("peer", 60)],
      localHostId: "local",
    });
    expect(decision.type).toBe("host");
    expect(
      decideTessModelPlacement({
        placement: placement("auto"),
        role: "mind",
        hosts: [host("local", 82), host("peer", 75)],
        localHostId: "local",
      }).type,
    ).toBe("local");
    expect(
      decideTessModelPlacement({
        placement: placement("auto"),
        role: "mind",
        hosts: [host("local", 50), host("peer", 10)],
        localHostId: "local",
      }).type,
    ).toBe("local");
  });

  it("requires the requested speech tier to be ready on a TTS peer", () => {
    expect(
      decideTessModelPlacement({
        placement: placement("host", "peer"),
        role: "tts",
        hosts: [host("local", 90), host("peer", 10, { tierReady: false })],
        localHostId: "local",
        ttsTierId: "local-low",
      }).type,
    ).toBe("local");
  });
});
