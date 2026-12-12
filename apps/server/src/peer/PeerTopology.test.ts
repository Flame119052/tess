import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  autoLinkMayIntroduce,
  autoLinkMayReceive,
  autoLinkPairAllowed,
  peerTopologyKind,
} from "./PeerTopology.ts";

const LAPTOP = EnvironmentId.make("environment-laptop");
const SERVER = EnvironmentId.make("environment-server");
const WORKER = EnvironmentId.make("environment-worker");
const FLEET = [LAPTOP, SERVER];

describe("peer topology", () => {
  it("keeps the legacy mesh while no fleet is configured", () => {
    expect(peerTopologyKind(WORKER, [])).toBe("legacy");
    expect(autoLinkMayIntroduce(WORKER, [])).toBe(true);
    expect(autoLinkPairAllowed(WORKER, [], LAPTOP, SERVER)).toBe(true);
    expect(autoLinkMayReceive(WORKER, [], LAPTOP, SERVER)).toBe(true);
  });

  it("lets an enrolled home introduce only enrolled pairs", () => {
    expect(peerTopologyKind(LAPTOP, FLEET)).toBe("home");
    expect(autoLinkMayIntroduce(LAPTOP, FLEET)).toBe(true);
    expect(autoLinkPairAllowed(LAPTOP, FLEET, SERVER, LAPTOP)).toBe(true);
    expect(autoLinkPairAllowed(LAPTOP, FLEET, WORKER, SERVER)).toBe(false);
    expect(autoLinkPairAllowed(LAPTOP, FLEET, SERVER, WORKER)).toBe(false);
    expect(autoLinkPairAllowed(LAPTOP, FLEET, WORKER, WORKER)).toBe(false);
  });

  it("lets an enrolled home take an offer only between enrolled machines", () => {
    expect(autoLinkMayReceive(SERVER, FLEET, LAPTOP, LAPTOP)).toBe(true);
    expect(autoLinkMayReceive(SERVER, FLEET, WORKER, LAPTOP)).toBe(false);
    expect(autoLinkMayReceive(SERVER, FLEET, LAPTOP, WORKER)).toBe(false);
  });

  it("a worker neither starts nor takes an introduction", () => {
    expect(peerTopologyKind(WORKER, FLEET)).toBe("worker");
    expect(autoLinkMayIntroduce(WORKER, FLEET)).toBe(false);
    // Even where a worker's links are to enrolled machines, it introduces none.
    expect(autoLinkPairAllowed(WORKER, FLEET, LAPTOP, SERVER)).toBe(false);
    expect(autoLinkMayReceive(WORKER, FLEET, LAPTOP, SERVER)).toBe(false);
    expect(autoLinkMayReceive(WORKER, FLEET, WORKER, LAPTOP)).toBe(false);
  });
});
