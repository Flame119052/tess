import { EnvironmentId } from "@t3tools/contracts";
import { DateTime } from "effect";
import { describe, expect, it } from "vite-plus/test";
import {
  formerSenders,
  sourceOption,
  sourceState,
  sourceKey,
  type SignInMachine,
} from "./signInSource.logic";

const homeId = EnvironmentId.make("home");
const workerId = EnvironmentId.make("worker");
const worker: SignInMachine = {
  id: workerId,
  label: "Studio",
  connected: true,
  current: true,
  writable: true,
  source: { mode: "home", environmentId: homeId },
  homes: [homeId],
};
const home = { ...worker, id: homeId, label: "Mac", source: { mode: "linked" as const } };
const pairing = {
  environmentId: workerId,
  label: worker.label,
  access: "full-access" as const,
  providerLoginSync: true,
  linkedAt: DateTime.makeUnsafe(100),
  expiresAt: DateTime.makeUnsafe(999),
  urls: [],
  lastError: null,
  lastReachedAt: null,
  status: "reachable" as const,
};
const host = { machine: home, canSend: true, links: [pairing] };
const option = sourceOption(worker, host);
describe("provider sign-in sources", () => {
  it("releases an older sender with access permission even without settings permission", () => {
    const old = sourceOption(worker, {
      ...host,
      machine: { ...home, current: false, writable: false },
      canSend: false,
      canShare: true,
    });
    expect(formerSenders(worker, null, [old])).toEqual({ release: [old], pending: false });
    expect(formerSenders(worker, null, [{ ...old, canShare: false }])).toEqual({
      release: [],
      pending: true,
    });
  });
  it("flags an unreachable previous home but leaves unrelated machines alone", () => {
    const offline = sourceOption(worker, {
      ...host,
      machine: { ...home, connected: false },
      links: null,
    });
    expect(formerSenders(worker, null, [offline])).toEqual({ release: [], pending: true });
    expect(formerSenders(worker, null, [])).toEqual({ release: [], pending: true });
    const enrolled = [worker.id, EnvironmentId.make("not-paired-here")];
    const linked = { ...worker, source: { mode: "linked" as const } };
    expect(formerSenders(linked, null, [], enrolled).pending).toBe(true);
    expect(formerSenders(linked, option, [option], [worker.id, option.from.id]).pending).toBe(
      false,
    );
    expect(formerSenders({ ...worker, source: { mode: "linked" } }, null, [offline]).pending).toBe(
      true,
    );
    expect(formerSenders({ ...worker, source: { mode: "off" } }, null, [offline]).pending).toBe(
      false,
    );
    expect(formerSenders(worker, option, [option])).toEqual({ release: [], pending: false });
  });
  it("keeps automatic delivery distinct from granting permission", () => {
    expect(sourceState(worker, [option]).kind).toBe("ready");
    expect(sourceState({ ...worker, source: { mode: "off" } }, [option])).toEqual({ kind: "off" });
    expect(sourceState({ ...worker, source: { mode: "linked" } }, [option]).kind).toBe("linked");
    expect(
      sourceState(worker, [
        sourceOption(worker, { ...host, links: [{ ...pairing, providerLoginSync: false }] }),
      ]).kind,
    ).toBe("grant");
  });
  it("does not mistake an unavailable or missing selected source for Off or pick another machine", () => {
    expect(sourceState(worker, []).kind).toBe("missing");
    const other = { ...home, id: EnvironmentId.make("other") };
    expect(sourceState(worker, [sourceOption(worker, { ...host, machine: other })]).kind).toBe(
      "missing",
    );
    expect(sourceOption(worker, { ...host, machine: { ...home, connected: false } }).issue).toBe(
      "offline",
    );
    expect(sourceOption(worker, { ...host, links: null }).issue).toBe("reading");
    expect(sourceOption(worker, { ...host, canSend: false }).issue).toBe("permission");
    expect(sourceOption(worker, { ...host, links: [] }).issue).toBe("link");
  });
  it("links a newly added machine before suggesting a home save that would do nothing", () => {
    const fresh = { ...worker, homes: [] };
    expect(sourceOption(fresh, { ...host, links: [] }).issue).toBe("link");
    expect(
      sourceOption(fresh, { ...host, links: [{ ...pairing, access: "read-only" }] }).issue,
    ).toBe("access");
    expect(sourceOption(fresh, host).issue).toBe("homes");
  });
  it("requires both home lists and a confirmed, live, full-access link", () => {
    expect(sourceOption({ ...worker, homes: [] }, host).issue).toBe("homes");
    expect(sourceOption(worker, { ...host, machine: { ...home, homes: [] } }).issue).toBe("homes");
    expect(
      sourceOption(worker, { ...host, links: [{ ...pairing, status: "expired" }] }).issue,
    ).toBe("link");
    expect(
      sourceOption(worker, { ...host, links: [{ ...pairing, relinkRequired: true }] }).issue,
    ).toBe("link");
    expect(
      sourceOption(worker, { ...host, links: [{ ...pairing, status: "unreachable" }] }).issue,
    ).toBe("unreachable");
    expect(
      sourceOption(worker, { ...host, links: [{ ...pairing, access: "read-only" }] }).issue,
    ).toBe("access");
    expect(sourceOption(home, host).issue).toBe("self");
    expect(sourceOption({ ...worker, current: false }, host).issue).toBe("update");
    expect(sourceOption(worker, { ...host, machine: { ...home, current: false } }).issue).toBe(
      "update",
    );
  });
  it("never lets a change to the link, sharing permission or receiver replace a pending choice", () => {
    const key = sourceKey(worker, option);
    expect(
      sourceKey(
        worker,
        sourceOption(worker, {
          ...host,
          links: [{ ...pairing, linkedAt: DateTime.makeUnsafe(110) }],
        }),
      ),
    ).not.toBe(key);
    expect(
      sourceKey(
        worker,
        sourceOption(worker, { ...host, links: [{ ...pairing, providerLoginSync: false }] }),
      ),
    ).not.toBe(key);
    expect(sourceKey({ ...worker, source: { mode: "linked" } }, option)).not.toBe(key);
    expect(sourceKey(worker, null)).not.toBe(key);
  });
});

describe("home-wide sharing", () => {
  const offLink = { ...pairing, providerLoginSync: false };
  const fleetHome = { ...home, homes: [homeId], allWorkers: true };
  const linkedWorker: SignInMachine = { ...worker, source: { mode: "linked" } };

  it("counts a worker that lists the home as shared, though its link's switch is off", () => {
    const shared = sourceOption(linkedWorker, { ...host, machine: fleetHome, links: [offLink] });
    expect(shared.sharing).toBe(true);
    expect(sourceState(linkedWorker, [shared])).toEqual({ kind: "linked", senders: [shared] });
  });

  it("never counts a machine outside the fleet, or one with the choice off", () => {
    const outside = { ...linkedWorker, homes: [] };
    expect(sourceOption(outside, { ...host, machine: fleetHome, links: [offLink] }).sharing).toBe(
      false,
    );
    expect(
      sourceOption(linkedWorker, {
        ...host,
        machine: { ...fleetHome, allWorkers: false },
        links: [offLink],
      }).sharing,
    ).toBe(false);
    expect(
      sourceOption(linkedWorker, {
        ...host,
        machine: fleetHome,
        links: [{ ...offLink, relinkRequired: true }],
      }).sharing,
    ).toBe(false);
  });
});
