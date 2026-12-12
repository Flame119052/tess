import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  autoLinkMayIntroduce,
  autoLinkMayReceive,
  autoLinkOfferRecipients,
  peerLinkMayCreate,
  peerTopologyKind,
} from "./PeerTopology.ts";

const LAPTOP = EnvironmentId.make("environment-laptop");
const SERVER = EnvironmentId.make("environment-server");
const WORKER = EnvironmentId.make("environment-worker");
const WORKER_B = EnvironmentId.make("environment-worker-b");
const FLEET = [LAPTOP, SERVER];

describe("peer topology", () => {
  it("keeps the legacy mesh while no fleet is configured", () => {
    expect(peerTopologyKind(WORKER, [])).toBe("legacy");
    expect(peerLinkMayCreate(WORKER, [])).toBe(true);
    expect(autoLinkMayIntroduce(WORKER, [])).toBe(true);
    expect(autoLinkOfferRecipients(WORKER, [], LAPTOP, SERVER)).toBe("both");
    expect(autoLinkMayReceive(WORKER, [], LAPTOP)).toBe(true);
  });

  it("an enrolled home links, introduces pairs, and takes offers from enrolled carriers", () => {
    expect(peerTopologyKind(LAPTOP, FLEET)).toBe("home");
    expect(peerLinkMayCreate(LAPTOP, FLEET)).toBe(true);
    expect(autoLinkMayIntroduce(LAPTOP, FLEET)).toBe(true);
    // Two homes link both ways; the home side of a mixed pair links to the worker.
    expect(autoLinkOfferRecipients(LAPTOP, FLEET, SERVER, LAPTOP)).toBe("both");
    expect(autoLinkOfferRecipients(LAPTOP, FLEET, WORKER, SERVER)).toBe("next");
    expect(autoLinkOfferRecipients(LAPTOP, FLEET, SERVER, WORKER)).toBe("member");
    expect(autoLinkOfferRecipients(LAPTOP, FLEET, WORKER, WORKER_B)).toBe("none");
    // Offers arrive only over a link to an enrolled machine, whatever they offer.
    expect(autoLinkMayReceive(LAPTOP, FLEET, SERVER)).toBe(true);
    expect(autoLinkMayReceive(LAPTOP, FLEET, WORKER)).toBe(false);
  });

  it("a worker links out nowhere, introduces nothing, and takes no offer", () => {
    expect(peerTopologyKind(WORKER, FLEET)).toBe("worker");
    expect(peerLinkMayCreate(WORKER, FLEET)).toBe(false);
    expect(autoLinkMayIntroduce(WORKER, FLEET)).toBe(false);
    // Even where a worker's links are to enrolled machines, it introduces none.
    expect(autoLinkOfferRecipients(WORKER, FLEET, LAPTOP, SERVER)).toBe("none");
    expect(autoLinkMayReceive(WORKER, FLEET, LAPTOP)).toBe(false);
  });
});
