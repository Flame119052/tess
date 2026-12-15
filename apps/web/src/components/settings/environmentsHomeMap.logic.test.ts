import { EnvironmentId, type PeerLinkSummary } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  buildFleetGraph,
  type FleetEnvironmentInput,
  fleetEnvironmentNodeId,
  isLinkEdge,
} from "./environmentsMap.logic";
import {
  buildHomeMap,
  directPairingVia,
  HOME_MAP_METRICS,
  HOME_MAP_MORE_ID,
  homeLinkBackAllowed,
  homeLinkPolicy,
  homeLinkSourceAllowed,
  homeMapFirstAttention,
  homeMapMayLinkBack,
  homeMapMayLinkFrom,
  homeMapNeighborhood,
  homeMapSummary,
  homeProviderSyncAllowed,
  layoutHomeMap,
  moveHomeEnvironment,
  toggleHomeEnvironment,
} from "./environmentsHomeMap.logic";

const now = DateTime.makeUnsafe("2026-12-12T12:00:00.000Z");
const id = (value: string) => EnvironmentId.make(value);
const node = (value: string) => fleetEnvironmentNodeId(id(value));

const link = (target: string, overrides: Partial<PeerLinkSummary> = {}): PeerLinkSummary => ({
  environmentId: id(target),
  label: target,
  urls: [`https://${target}.example.ts.net`],
  access: "full-access",
  linkedAt: DateTime.makeUnsafe("2026-12-01T00:00:00.000Z"),
  expiresAt: DateTime.makeUnsafe("2027-06-01T00:00:00.000Z"),
  lastReachedAt: null,
  lastError: null,
  status: "reachable",
  ...overrides,
});

const environment = (
  name: string,
  links: ReadonlyArray<PeerLinkSummary> | "unknown",
  overrides: Partial<FleetEnvironmentInput> = {},
): FleetEnvironmentInput => ({
  environmentId: id(name),
  label: name,
  machine: "desktop",
  phase: "connected",
  enabled: true,
  routes: [{ id: "tailnet", kind: "tailnet" }],
  activeRouteId: "tailnet",
  refusedRouteIds: [],
  offersLinks: true,
  canWriteAccess: true,
  hasLinkAddress: true,
  outgoing: links === "unknown" ? { state: "unknown" } : { state: "loaded", links },
  ...overrides,
});

const graphOf = (environments: ReadonlyArray<FleetEnvironmentInput>) =>
  buildFleetGraph({ clientLabel: "This device", environments, now });

/** Desktop, Laptop and Ubuntu each linked to the other two; every one links to the cloud worker. */
const meshed = (extra: Partial<Record<string, Partial<FleetEnvironmentInput>>> = {}) =>
  graphOf(
    ["Desktop", "Laptop", "Ubuntu"].map((name) =>
      environment(
        name,
        [...["Desktop", "Laptop", "Ubuntu"].filter((other) => other !== name), "cloud"].map(
          (target) => link(target),
        ),
        extra[name],
      ),
    ),
  );
const HOMES = [id("Desktop"), id("Laptop"), id("Ubuntu")];

describe("buildHomeMap", () => {
  it("keeps the chosen homes in order and collapses each two-way pair into one connection", () => {
    const model = buildHomeMap(meshed(), [id("Ubuntu"), id("Desktop"), id("Laptop")]);

    expect(model.homes.map((home) => home.label)).toEqual(["Ubuntu", "Desktop", "Laptop"]);
    // The cloud worker is known only through links: it still sits in the workers row.
    expect(model.workers.map((worker) => worker.label)).toEqual(["cloud"]);
    const homePairs = model.connections.filter((connection) => connection.kind === "home");
    expect(homePairs).toHaveLength(3);
    expect(homePairs.every((pair) => pair.ab !== null && pair.ba !== null)).toBe(true);
    const workerLines = model.connections.filter((connection) => connection.kind === "worker");
    expect(workerLines).toHaveLength(3);
    // Home first, so an arrow into the worker is the forward direction.
    expect(workerLines.every((line) => line.b === node("cloud") && line.ba === null)).toBe(true);
    expect(model.gaps).toEqual([]);
    expect(homeMapSummary(model)).toMatchObject({ meshPairs: 3, meshTotal: 3, usable: 9 });
  });

  it("tells a missing link from one it cannot see", () => {
    const graph = graphOf([
      // Desktop holds no link to Laptop, and says so: a gap it can fill.
      environment("Desktop", [link("Ubuntu")]),
      environment("Laptop", [link("Desktop"), link("Ubuntu")]),
      // Ubuntu is offline here, so what it holds is unknown, not empty.
      environment("Ubuntu", "unknown", { phase: "offline", activeRouteId: null }),
    ]);
    const model = buildHomeMap(graph, HOMES);

    expect(model.gaps).toEqual([
      { from: node("Desktop"), to: node("Laptop"), expired: false, reason: "ready" },
    ]);
    const desktopUbuntu = model.connections.find(
      (connection) => connection.a === node("Desktop") && connection.b === node("Ubuntu"),
    )!;
    expect(desktopUbuntu.ab).not.toBeNull();
    expect(desktopUbuntu.ba).toBeNull();
    expect(desktopUbuntu.baKnown).toBe(false);
    expect(homeMapSummary(model).unknownLinks).toEqual([node("Ubuntu")]);
  });

  it("treats a machine with linked environments off as known absent, not unreadable", () => {
    const graph = graphOf([
      environment("Desktop", [link("Laptop")]),
      environment("Laptop", [], {
        offersLinks: false,
        outgoing: { state: "off" },
      }),
    ]);
    const model = buildHomeMap(graph, [id("Desktop"), id("Laptop")]);

    const pair = model.connections.find(
      (connection) => connection.a === node("Desktop") && connection.b === node("Laptop"),
    )!;
    expect(pair.ab).not.toBeNull();
    expect(pair.ba).toBeNull();
    expect(pair.abKnown).toBe(true);
    expect(pair.baKnown).toBe(true);
    expect(model.gaps.map((gap) => gap.reason)).toEqual(["off"]);
    expect(homeMapSummary(model).unknownLinks).toEqual([]);
  });

  it("points at the first connection whose link needs attention", () => {
    const healthy = buildHomeMap(
      graphOf([environment("Desktop", [link("Laptop")]), environment("Laptop", [link("Desktop")])]),
      [id("Desktop"), id("Laptop")],
    );
    expect(homeMapFirstAttention(healthy)).toBeNull();

    const expiring = buildHomeMap(
      graphOf([
        environment("Desktop", [
          link("Laptop", {
            expiresAt: DateTime.makeUnsafe("2026-12-14T12:00:00.000Z"),
          }),
        ]),
        environment("Laptop", [link("Desktop")]),
      ]),
      [id("Desktop"), id("Laptop")],
    );
    expect(homeMapSummary(expiring).attention).toBe(1);
    expect(homeMapFirstAttention(expiring)?.id).toContain("home:");
  });

  it("calls a connection that works over a fallback connected, not failed", () => {
    const graph = graphOf([
      environment("Desktop", [], {
        routes: [
          { id: "lan", kind: "lan" },
          { id: "tailnet", kind: "tailnet" },
        ],
        refusedRouteIds: ["lan"],
        activeRouteId: "tailnet",
      }),
      environment("Laptop", [], {
        phase: "error",
        activeRouteId: null,
        routes: [{ id: "lan", kind: "lan" }],
        refusedRouteIds: ["lan"],
      }),
    ]);
    const model = buildHomeMap(graph, [id("Desktop"), id("Laptop")]);

    expect(model.homes[0]!.app).toEqual({
      kind: "connected",
      route: { kind: "tailnet" },
      standby: 0,
      refused: 1,
    });
    expect(model.homes[1]!.app).toEqual({ kind: "down", refused: true });
  });

  it("does not call a machine this device just because one saved route uses loopback", () => {
    const loopbackOnly = {
      routes: [
        { id: "loopback", kind: "loopback" as const },
        { id: "ssh", kind: "ssh" as const },
      ],
      activeRouteId: "ssh",
    };
    const model = buildHomeMap(
      graphOf([environment("Desktop", [], loopbackOnly), environment("omarchy", [], loopbackOnly)]),
      [id("Desktop"), id("omarchy")],
    );

    expect(model.homes.map((home) => home.thisDevice)).toEqual([false, false]);

    const environments = [
      environment("Desktop", [], loopbackOnly),
      environment("omarchy", [], loopbackOnly),
    ];
    const local = buildHomeMap(
      buildFleetGraph({
        clientLabel: "This device",
        clientHostEnvironmentId: id("Desktop"),
        environments,
        now,
      }),
      [id("Desktop"), id("omarchy")],
    );
    expect(local.homes.map((home) => home.thisDevice)).toEqual([true, false]);
  });

  it("keeps a chosen home it cannot find as a card", () => {
    const model = buildHomeMap(meshed(), [...HOMES, id("gone")]);

    expect(model.homes.at(-1)).toMatchObject({
      label: "gone",
      node: null,
      app: { kind: "missing" },
    });
    expect(homeMapSummary(model).missingHomes).toEqual([node("gone")]);
  });
});

describe("home map links", () => {
  it("never offers a worker a link, back or otherwise", () => {
    const graph = graphOf([
      environment("Desktop", [link("Laptop"), link("cloud")]),
      environment("Laptop", [link("Desktop")]),
      // A saved worker that could link: the map still does not offer it.
      environment("cloud", [], { machine: "cloud" }),
    ]);
    const model = buildHomeMap(graph, [id("Desktop"), id("Laptop")]);
    const toWorker = graph.edges.filter(isLinkEdge).find((edge) => edge.to === node("cloud"))!;
    const toHome = graph.edges.filter(isLinkEdge).find((edge) => edge.to === node("Laptop"))!;

    expect(homeMapMayLinkFrom(model, node("cloud"))).toBe(false);
    expect(homeMapMayLinkFrom(model, node("Desktop"))).toBe(true);
    expect(homeMapMayLinkBack(model, toWorker)).toBe(false);
    expect(homeMapMayLinkBack(model, toHome)).toBe(true);
  });

  it("pairs directly only through a full-access link that answers", () => {
    const graph = graphOf([
      environment("Desktop", [link("sandbox", { access: "approval-required" }), link("cloud")]),
    ]);
    const model = buildHomeMap(graph, [id("Desktop")]);

    expect(directPairingVia(model, node("cloud"))).toEqual({
      viaEnvironmentId: id("Desktop"),
      viaLabel: "Desktop",
    });
    expect(directPairingVia(model, node("sandbox"))).toBeNull();
    // A saved environment is already this app's: nothing to pair.
    expect(directPairingVia(model, node("Desktop"))).toBeNull();
  });

  it("focuses one hop: a neighbour's neighbours stay out", () => {
    const model = buildHomeMap(
      graphOf([environment("Desktop", [link("Laptop")]), environment("Laptop", [link("cloud")])]),
      [id("Desktop"), id("Laptop")],
    );

    const around = homeMapNeighborhood(model, { kind: "node", id: node("Desktop") }, []);
    expect([...around.nodes].toSorted()).toEqual([node("Desktop"), node("Laptop")].toSorted());
  });
});

describe("layoutHomeMap", () => {
  it("draws three equal home cards in a row with workers below, and arcs only over the row", () => {
    const model = buildHomeMap(meshed(), HOMES);
    const layout = layoutHomeMap(model, 840);

    expect(layout.mode).toBe("diagram");
    const homes = model.homes.map((home) => layout.cards.get(home.id)!);
    expect(new Set(homes.map((rect) => rect.width)).size).toBe(1);
    expect(new Set(homes.map((rect) => rect.y)).size).toBe(1);
    expect(homes[0]!.x).toBeLessThan(homes[1]!.x);
    const worker = layout.cards.get(node("cloud"))!;
    expect(worker.y).toBeGreaterThan(homes[0]!.y + homes[0]!.height);
    // Neighbours get one straight line each; Desktop and Ubuntu meet over the row.
    const homeLines = layout.lines.filter((line) => line.kind === "home");
    expect(homeLines).toHaveLength(3);
    const arc = homeLines.find((line) => line.a === node("Desktop") && line.b === node("Ubuntu"))!;
    expect(arc.arrowA?.dir).toBe("down");
    expect(arc.arrowB?.dir).toBe("down");
    const straight = homeLines.filter((line) => line !== arc);
    expect(
      straight.every((line) => line.arrowA?.dir === "left" && line.arrowB?.dir === "right"),
    ).toBe(true);
    // Every line stays inside the canvas.
    expect(layout.height).toBe(worker.y + worker.height + HOME_MAP_METRICS.pad);
    // Into the worker only: no arrow heads back up to a home.
    const workerLines = layout.lines.filter((line) => line.kind === "worker");
    expect(workerLines).toHaveLength(3);
    expect(workerLines.every((line) => line.arrowA === null && line.arrowB?.dir === "down")).toBe(
      true,
    );
    expect(new Set(workerLines.map((line) => line.arrowB!.x)).size).toBe(3);
  });

  it("keeps lines over a longer row on separate levels with nested ports", () => {
    const names = ["A", "B", "C", "D"];
    const graph = graphOf(
      names.map((name) =>
        environment(
          name,
          names.filter((other) => other !== name).map((target) => link(target)),
        ),
      ),
    );
    const model = buildHomeMap(graph, names.map(id));
    const layout = layoutHomeMap(model, 1100);
    const arcs = layout.lines.filter((line) => line.kind === "home" && line.arrowA?.dir === "down");
    // A–C, B–D and A–D: the two short ones overlap, so all three sit on their own level.
    expect(arcs).toHaveLength(3);
    const top = (d: string) =>
      Math.min(...[...d.matchAll(/[ML]\S+ (-?[\d.]+)/g)].map((m) => Number(m[1])));
    expect(new Set(arcs.map((arc) => top(arc.d))).size).toBe(3);
    const ac = arcs.find((arc) => arc.a === node("A") && arc.b === node("C"))!;
    const ad = arcs.find((arc) => arc.a === node("A") && arc.b === node("D"))!;
    // The outer line leaves A nearer its middle, so it never crosses the inner one.
    expect(ad.arrowA!.x).toBeLessThan(ac.arrowA!.x);
    expect(top(ad.d)).toBeLessThan(top(ac.d));
    expect(Math.min(...arcs.map((arc) => top(arc.d)))).toBeGreaterThanOrEqual(0);
  });

  it("folds workers past one row into a card with one line per home", () => {
    const workers = Array.from({ length: 9 }, (_, index) => `vm-${index + 1}`);
    const graph = graphOf([
      environment("Desktop", [link("Laptop"), ...workers.map((name) => link(name))]),
      environment("Laptop", [link("Desktop"), ...workers.map((name) => link(name))]),
    ]);
    const model = buildHomeMap(graph, [id("Desktop"), id("Laptop")]);
    const layout = layoutHomeMap(model, 720);

    expect(layout.mode).toBe("diagram");
    expect(layout.hiddenWorkers.length).toBeGreaterThan(0);
    expect(layout.shownWorkers.length + layout.hiddenWorkers.length).toBe(9);
    expect(layout.cards.has(HOME_MAP_MORE_ID)).toBe(true);
    const intoMore = layout.lines.filter((line) => line.b === HOME_MAP_MORE_ID);
    expect(intoMore).toHaveLength(2);
    expect(intoMore[0]!.forward).toHaveLength(layout.hiddenWorkers.length);
    // Every card fits the width.
    for (const rect of layout.cards.values()) {
      expect(rect.x).toBeGreaterThanOrEqual(0);
      expect(rect.x + rect.width).toBeLessThanOrEqual(720);
    }
  });

  it("stacks the cards when the home row does not fit", () => {
    const layout = layoutHomeMap(buildHomeMap(meshed(), HOMES), 360);

    expect(layout.mode).toBe("stacked");
    expect(layout.lines).toEqual([]);
    expect(layout.shownWorkers).toEqual([node("cloud")]);
  });
});

describe("home machines setting", () => {
  it("lets only chosen homes start links or send sign-ins, and links back only home to home", () => {
    const policy = homeLinkPolicy([id("Desktop"), id("Laptop")]);

    expect(homeLinkSourceAllowed(policy, id("Desktop"))).toBe(true);
    expect(homeLinkSourceAllowed(policy, id("cloud"))).toBe(false);
    expect(homeLinkSourceAllowed(policy, null)).toBe(false);
    // The reverse link starts at the target: a worker never gets one.
    expect(homeLinkBackAllowed(policy, id("Desktop"), id("Laptop"))).toBe(true);
    expect(homeLinkBackAllowed(policy, id("Desktop"), id("cloud"))).toBe(false);
    expect(homeLinkBackAllowed(policy, id("cloud"), id("Desktop"))).toBe(false);
    expect(homeProviderSyncAllowed(policy, id("cloud"), true)).toBe(false);
    expect(homeProviderSyncAllowed(policy, id("cloud"), false)).toBe(true);
    expect(homeProviderSyncAllowed(policy, id("Laptop"), true)).toBe(true);
  });

  it("leaves every machine as it was with no home chosen", () => {
    const policy = homeLinkPolicy([]);

    expect(policy).toBeNull();
    expect(homeLinkSourceAllowed(policy, id("cloud"))).toBe(true);
    expect(homeLinkBackAllowed(policy, id("Desktop"), id("cloud"))).toBe(true);
    expect(homeProviderSyncAllowed(policy, id("cloud"), true)).toBe(true);
  });

  it("adds at the end, removes in place and moves within bounds", () => {
    const start = [id("a"), id("b")];
    expect(toggleHomeEnvironment(start, id("c"), true)).toEqual(["a", "b", "c"]);
    expect(toggleHomeEnvironment(start, id("a"), false)).toEqual(["b"]);
    expect(moveHomeEnvironment(start, id("b"), -1)).toEqual(["b", "a"]);
    expect(moveHomeEnvironment(start, id("a"), -1)).toBe(start);
  });
});
