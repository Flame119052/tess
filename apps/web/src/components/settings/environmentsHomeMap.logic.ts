import type { ConnectionRouteKind } from "@t3tools/client-runtime/connection";
import type { PeerLinkHealth } from "@t3tools/client-runtime/state/peerLinks";
import type { EnvironmentId, EnvironmentMachineKind } from "@t3tools/contracts";

import {
  type FleetEnvironmentNode,
  type FleetGraph,
  type FleetLinkEdge,
  type FleetNode,
  type FleetPoint,
  type FleetRect,
  type FleetRouteEdge,
  fleetEnvironmentNodeId,
  isLinkEdge,
  isRouteEdge,
  linkTroubleRank,
} from "./environmentsMap.logic";

/**
 * The home map: the machines the owner works from in one row, each linked to the others, and
 * below them the workers they send agents to. Workers only receive links. The map draws only
 * links it has read; a machine whose own list it could not read says so instead of looking bare.
 */

export type HomeRole = "home" | "worker";

type FleetTargetNode = Extract<FleetNode, { kind: "target" }>;

/** How this app reaches a machine, which is not the same as whether agents can. */
export type HomeAppReach =
  | {
      readonly kind: "connected";
      /** The route carrying the connection, when the client knows it. */
      readonly route: { readonly kind: ConnectionRouteKind; readonly label?: string } | null;
      /** Saved routes not in use. A refused one is a fallback note, not a failure, while one works. */
      readonly standby: number;
      readonly refused: number;
    }
  | { readonly kind: "connecting" }
  /** Saved and switched on, but no route answers now. `refused`: every route refused sign-in. */
  | { readonly kind: "down"; readonly refused: boolean }
  /** Saved, not dialled yet. */
  | { readonly kind: "idle" }
  | { readonly kind: "off" }
  | { readonly kind: "update" }
  /** Known only through a link: this app has no entry for it. */
  | { readonly kind: "not-added" }
  /** Chosen as home, but neither saved here nor named by any link this app can read. */
  | { readonly kind: "missing" };

/** Whether the links a machine holds are known, which decides if a missing line means no link. */
export type HomeLinksKnown = "loaded" | "loading" | "error" | "off" | "unknown";

export interface HomeMachine {
  readonly id: string;
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly role: HomeRole;
  readonly node: FleetEnvironmentNode | FleetTargetNode | null;
  readonly machine: EnvironmentMachineKind | null;
  /** Its server is this computer's own environment. */
  readonly thisDevice: boolean;
  readonly app: HomeAppReach;
  readonly links: HomeLinksKnown;
  readonly out: ReadonlyArray<FleetLinkEdge>;
  readonly in: ReadonlyArray<FleetLinkEdge>;
}

/**
 * Two machines and the links between them, one each way at most. A two-way pair is one
 * connection whatever the two links' access, so the map draws one line for it.
 */
export interface HomeConnection {
  readonly id: string;
  readonly kind: "home" | "worker" | "other";
  /** For a worker connection, the home machine. Between homes, the one further left. */
  readonly a: string;
  readonly b: string;
  readonly ab: FleetLinkEdge | null;
  readonly ba: FleetLinkEdge | null;
  /** The machine at that end has its links listed, so a missing link that way is known absent. */
  readonly abKnown: boolean;
  readonly baKnown: boolean;
}

/** Why a home machine cannot be linked to another from here, or that it can. */
export type HomeGapReason =
  | "ready"
  | "disconnected"
  | "off"
  | "forbidden"
  /** Known only through a link, or not found: this app has no session there to link from. */
  | "not-added";

/** A link one home machine does not hold to another: never one from a worker. */
export interface HomeGap {
  readonly from: string;
  readonly to: string;
  /** The link exists but has expired, so linking again renews it. */
  readonly expired: boolean;
  readonly reason: HomeGapReason;
}

export interface HomeMapModel {
  readonly homes: ReadonlyArray<HomeMachine>;
  readonly workers: ReadonlyArray<HomeMachine>;
  readonly connections: ReadonlyArray<HomeConnection>;
  /** Missing links between home machines, in row order. */
  readonly gaps: ReadonlyArray<HomeGap>;
  readonly byId: ReadonlyMap<string, HomeMachine>;
}

export const HOME_MAP_MORE_ID = "home-map:more";

const labelOrder = new Intl.Collator("en", { numeric: true, sensitivity: "base" });

/** A link agents can use now: answering, if maybe close to expiry. */
export const homeLinkUsable = (health: PeerLinkHealth) => health.kind === "reachable";

/** The health most in trouble, or null for none. */
export function worstHealth(edges: ReadonlyArray<FleetLinkEdge>): PeerLinkHealth | null {
  let worst: PeerLinkHealth | null = null;
  for (const edge of edges) {
    if (worst === null || linkTroubleRank(edge.health) < linkTroubleRank(worst)) {
      worst = edge.health;
    }
  }
  return worst;
}

function appReach(
  node: FleetEnvironmentNode | FleetTargetNode | null,
  routes: ReadonlyArray<FleetRouteEdge>,
): HomeAppReach {
  if (node === null) return { kind: "missing" };
  if (node.kind === "target") return { kind: "not-added" };
  if (node.phase === "unsupported") return { kind: "update" };
  if (!node.enabled) return { kind: "off" };
  switch (node.phase) {
    case "connected": {
      const active = routes.find((edge) => edge.state === "in-use");
      return {
        kind: "connected",
        route:
          active === undefined
            ? null
            : {
                kind: active.routeKind,
                ...(active.routeLabel === undefined ? {} : { label: active.routeLabel }),
              },
        standby: routes.filter((edge) => edge.state === "standby").length,
        refused: routes.filter((edge) => edge.state === "refused").length,
      };
    }
    case "connecting":
      return { kind: "connecting" };
    case "available":
      return { kind: "idle" };
    case "reconnecting":
    case "error":
    case "offline":
      return {
        kind: "down",
        refused: routes.length > 0 && routes.every((edge) => edge.state === "refused"),
      };
  }
}

function linksKnown(node: FleetEnvironmentNode | FleetTargetNode | null): HomeLinksKnown {
  if (node === null || node.kind === "target") return "unknown";
  // A list read while connected stays readable; only a connected machine's list is current.
  if (node.phase !== "connected") return "unknown";
  return node.outgoing;
}

function gapReason(machine: HomeMachine): HomeGapReason {
  const node = machine.node;
  if (node === null || node.kind === "target") return "not-added";
  return node.linking === "ready" ? "ready" : node.linking;
}

/**
 * Splits the fleet into the chosen home machines, in the order chosen, and everything else as
 * workers. An id chosen as home that this app cannot find stays a card, so the choice is never
 * dropped silently.
 */
export function buildHomeMap(
  graph: FleetGraph,
  homeEnvironmentIds: ReadonlyArray<EnvironmentId>,
): HomeMapModel {
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  const links = graph.edges.filter(isLinkEdge);
  const routes = graph.edges.filter(isRouteEdge);
  // Keep the chosen order even when an id repeats in the setting.
  const homeEnvironments = [...new Set(homeEnvironmentIds)];
  const homeSet = new Set(homeEnvironments.map(fleetEnvironmentNodeId));
  const machine = (id: string, environmentId: EnvironmentId, role: HomeRole): HomeMachine => {
    const found = nodes.get(id);
    const node = found === undefined || found.kind === "client" ? null : found;
    const own = routes.filter((edge) => edge.to === id);
    return {
      id,
      environmentId,
      label: node?.label ?? environmentId,
      role,
      node,
      machine: node?.kind === "environment" ? node.machine : null,
      thisDevice: node?.kind === "environment" && node.thisDevice,
      app: appReach(node, own),
      links: linksKnown(node),
      out: links.filter((edge) => edge.from === id),
      in: links.filter((edge) => edge.to === id),
    };
  };
  const uniqueHomes = homeEnvironments.map((environmentId) =>
    machine(fleetEnvironmentNodeId(environmentId), environmentId, "home"),
  );
  const homeIndex = new Map(uniqueHomes.map((home, index) => [home.id, index]));
  const unsortedWorkers = graph.nodes
    .filter(
      (node): node is FleetEnvironmentNode | FleetTargetNode =>
        node.kind !== "client" && !homeSet.has(node.id),
    )
    .map((node) => machine(node.id, node.environmentId, "worker"));
  // Each worker sits under the homes that link to it, so its lines run short and do not cross.
  const place = (worker: HomeMachine) => {
    const sources = [...worker.in, ...worker.out]
      .map((edge) => homeIndex.get(edge.from === worker.id ? edge.to : edge.from))
      .filter((index): index is number => index !== undefined);
    return sources.length === 0
      ? Number.POSITIVE_INFINITY
      : sources.reduce((sum, index) => sum + index, 0) / sources.length;
  };
  const workers = unsortedWorkers.toSorted(
    (left, right) =>
      place(left) - place(right) ||
      labelOrder.compare(left.label, right.label) ||
      (left.id < right.id ? -1 : 1),
  );
  const byId = new Map<string, HomeMachine>(
    [...uniqueHomes, ...workers].map((entry) => [entry.id, entry]),
  );
  const order = new Map([...uniqueHomes, ...workers].map((entry, index) => [entry.id, index]));
  const connections = new Map<string, HomeConnection>();
  for (const edge of links) {
    const from = byId.get(edge.from);
    const to = byId.get(edge.to);
    if (from === undefined || to === undefined) continue;
    const kind =
      from.role === "home" && to.role === "home"
        ? "home"
        : from.role === "home" || to.role === "home"
          ? "worker"
          : "other";
    // A worker connection keeps its home first; otherwise the one placed first.
    const forward =
      kind === "worker" ? from.role === "home" : order.get(from.id)! < order.get(to.id)!;
    const a = forward ? from : to;
    const b = forward ? to : from;
    const id = `${kind}:${a.id}|${b.id}`;
    const previous = connections.get(id);
    connections.set(id, {
      id,
      kind,
      a: a.id,
      b: b.id,
      ab: forward ? edge : (previous?.ab ?? null),
      ba: forward ? (previous?.ba ?? null) : edge,
      abKnown: a.links === "loaded" || a.links === "off",
      baKnown: b.links === "loaded" || b.links === "off",
    });
  }
  const gaps: HomeGap[] = [];
  for (const from of uniqueHomes) {
    for (const to of uniqueHomes) {
      // A list that could not be read says nothing about what is missing from it.
      if (from.id === to.id || (from.links !== "loaded" && from.links !== "off")) continue;
      const held = from.out.find((edge) => edge.to === to.id);
      if (held !== undefined && held.health.kind !== "expired") continue;
      gaps.push({
        from: from.id,
        to: to.id,
        expired: held !== undefined,
        reason: gapReason(from),
      });
    }
  }
  return {
    homes: uniqueHomes,
    workers,
    connections: [...connections.values()],
    gaps,
    byId,
  };
}

/** What a map reader needs to know before trusting a missing line. */
export interface HomeMapSummary {
  readonly homes: number;
  readonly workers: number;
  readonly links: number;
  readonly usable: number;
  /** Links that are failing, expired, not answering or close to expiry. */
  readonly attention: number;
  /** Home pairs linked both ways, out of all home pairs. */
  readonly meshPairs: number;
  readonly meshTotal: number;
  /** Machines whose own links this app cannot list: their outgoing lines may be missing. */
  readonly unknownLinks: ReadonlyArray<string>;
  readonly missingHomes: ReadonlyArray<string>;
}

export function homeMapSummary(model: HomeMapModel): HomeMapSummary {
  const all = model.connections.flatMap((connection) =>
    [connection.ab, connection.ba].filter((edge): edge is FleetLinkEdge => edge !== null),
  );
  const pairs = model.connections.filter((connection) => connection.kind === "home");
  const count = model.homes.length;
  return {
    homes: count,
    workers: model.workers.length,
    links: all.length,
    usable: all.filter((edge) => homeLinkUsable(edge.health)).length,
    attention: all.filter(
      (edge) => edge.health.kind !== "reachable" || edge.health.expiresInDays !== null,
    ).length,
    meshPairs: pairs.filter(
      (pair) =>
        pair.ab !== null &&
        pair.ba !== null &&
        pair.ab.health.kind !== "expired" &&
        pair.ba.health.kind !== "expired",
    ).length,
    meshTotal: (count * (count - 1)) / 2,
    unknownLinks: [...model.homes, ...model.workers]
      .filter((entry) => entry.node !== null && entry.links !== "loaded" && entry.links !== "off")
      .map((entry) => entry.id),
    missingHomes: model.homes.filter((home) => home.node === null).map((home) => home.id),
  };
}

/** The first connection with a link that is failing, expired, unreachable, slow or close to expiry. */
export function homeMapFirstAttention(model: HomeMapModel): HomeConnection | null {
  for (const connection of model.connections) {
    for (const edge of [connection.ab, connection.ba]) {
      if (
        edge !== null &&
        (edge.health.kind !== "reachable" || edge.health.expiresInDays !== null)
      ) {
        return connection;
      }
    }
  }
  return null;
}

export type HomeFocus =
  | { readonly kind: "node"; readonly id: string }
  | { readonly kind: "connection"; readonly id: string }
  | { readonly kind: "more" };

/** One hop: a link does not chain, so a neighbour's neighbours are not reachable through it. */
export function homeMapNeighborhood(
  model: HomeMapModel,
  focus: HomeFocus,
  hiddenWorkers: ReadonlyArray<string>,
): { readonly nodes: ReadonlySet<string>; readonly connections: ReadonlySet<string> } {
  const nodes = new Set<string>();
  const connections = new Set<string>();
  const hidden = new Set(hiddenWorkers);
  const members =
    focus.kind === "more"
      ? hidden
      : focus.kind === "node"
        ? new Set([focus.id])
        : new Set<string>();
  if (focus.kind === "more") nodes.add(HOME_MAP_MORE_ID);
  for (const connection of model.connections) {
    const touches =
      focus.kind === "connection"
        ? connection.id === focus.id
        : members.has(connection.a) || members.has(connection.b);
    if (!touches) continue;
    connections.add(connection.id);
    for (const end of [connection.a, connection.b]) {
      nodes.add(hidden.has(end) ? HOME_MAP_MORE_ID : end);
    }
  }
  if (focus.kind === "node") nodes.add(hidden.has(focus.id) ? HOME_MAP_MORE_ID : focus.id);
  return { nodes, connections };
}

/** The connection a link belongs to, so selecting either link of a pair selects its one line. */
export function homeConnectionOf(model: HomeMapModel, linkId: string): HomeConnection | null {
  return (
    model.connections.find(
      (connection) => connection.ab?.id === linkId || connection.ba?.id === linkId,
    ) ?? null
  );
}

export interface HomeArrow {
  readonly x: number;
  readonly y: number;
  readonly dir: "up" | "down" | "left" | "right";
}

/** A line between two cards: a connection, or every link between one home and the folded workers. */
export interface HomeMapLine {
  readonly id: string;
  readonly kind: HomeConnection["kind"];
  /** The connection drawn, or null for the line into the card standing for folded workers. */
  readonly connectionId: string | null;
  readonly a: string;
  readonly b: string;
  /** Links from `a` to `b`, and back. Several only on a line into the folded workers. */
  readonly forward: ReadonlyArray<FleetLinkEdge>;
  readonly back: ReadonlyArray<FleetLinkEdge>;
  /** The whole line, for its hit area. */
  readonly d: string;
  /** Split where a two-way line changes from one direction's look to the other's. */
  readonly fromA: string;
  readonly intoB: string;
  readonly arrowA: HomeArrow | null;
  readonly arrowB: HomeArrow | null;
}

export interface HomeMapLayout {
  /**
   * `diagram` draws the rows and their lines. `stacked` is for a width the home row does not fit
   * in one line: cards flow in a grid and each one lists its links in words instead.
   */
  readonly mode: "diagram" | "stacked";
  readonly width: number;
  readonly height: number;
  readonly cards: ReadonlyMap<string, FleetRect>;
  readonly shownWorkers: ReadonlyArray<string>;
  /** Workers past what one row shows: one card stands for them, and the details list them. */
  readonly hiddenWorkers: ReadonlyArray<string>;
  readonly lines: ReadonlyArray<HomeMapLine>;
}

export const HOME_MAP_METRICS = {
  pad: 12,
  home: { min: 176, max: 252, height: 104, gapMin: 52, gapMax: 112 },
  worker: { min: 152, max: 224, height: 76, gap: 16 },
  /** Lines between homes that are not side by side run over the row, one level each. */
  arc: { rise: 18, step: 12, inset: 20, pitch: 10 },
  /** Between the rows, each home with workers keeps one lane. */
  channel: { top: 18, step: 12, bottom: 24, empty: 32 },
  port: 10,
  arrow: 6,
  corner: 8,
  /** Past this many homes the arcs over the row stop reading: the cards stack instead. */
  maxDiagramHomes: 5,
} as const;

const M = HOME_MAP_METRICS;

/** Straight runs with rounded corners through `points`. */
function roundedPath(points: ReadonlyArray<FleetPoint>, radius: number = M.corner): string {
  const [first, ...rest] = points;
  if (first === undefined) return "";
  let d = `M${first.x} ${first.y}`;
  for (let index = 0; index < rest.length; index++) {
    const at = rest[index]!;
    const next = rest[index + 1];
    const before = index === 0 ? first : rest[index - 1]!;
    if (next === undefined) {
      d += `L${at.x} ${at.y}`;
      break;
    }
    const inLength = Math.hypot(at.x - before.x, at.y - before.y);
    const outLength = Math.hypot(next.x - at.x, next.y - at.y);
    if (inLength === 0 || outLength === 0) continue;
    const r = Math.min(radius, inLength / 2, outLength / 2);
    const inX = (at.x - before.x) / inLength;
    const inY = (at.y - before.y) / inLength;
    const outX = (next.x - at.x) / outLength;
    const outY = (next.y - at.y) / outLength;
    d += `L${at.x - inX * r} ${at.y - inY * r}Q${at.x} ${at.y} ${at.x + outX * r} ${at.y + outY * r}`;
  }
  return d;
}

/** The polyline cut at half its length: the half from its start, then the rest. */
function splitPolyline(
  points: ReadonlyArray<FleetPoint>,
): readonly [ReadonlyArray<FleetPoint>, ReadonlyArray<FleetPoint>] {
  const lengths = points
    .slice(1)
    .map((point, index) => Math.hypot(point.x - points[index]!.x, point.y - points[index]!.y));
  let remaining = lengths.reduce((sum, length) => sum + length, 0) / 2;
  for (let index = 0; index < lengths.length; index++) {
    const length = lengths[index]!;
    if (remaining <= length && length > 0) {
      const from = points[index]!;
      const to = points[index + 1]!;
      const t = remaining / length;
      const mid = { x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t };
      return [
        [...points.slice(0, index + 1), mid],
        [mid, ...points.slice(index + 1)],
      ];
    }
    remaining -= length;
  }
  return [points, points.slice(-1)];
}

interface ArcPlan {
  readonly connection: HomeConnection;
  readonly left: number;
  readonly right: number;
  level: number;
}

/**
 * Levels for the lines over the home row: shorter spans lower, and two on one level never share
 * any stretch of it.
 */
function planArcs(arcs: ArcPlan[]): number {
  const levels: Array<Array<readonly [number, number]>> = [];
  for (const arc of arcs.toSorted(
    (left, right) => left.right - left.left - (right.right - right.left) || left.left - right.left,
  )) {
    let level = 0;
    while (levels[level]?.some(([start, end]) => arc.left < end && start < arc.right) === true) {
      level++;
    }
    arc.level = level;
    (levels[level] ??= []).push([arc.left, arc.right]);
  }
  return levels.length;
}

function lineFor(input: {
  readonly id: string;
  readonly kind: HomeConnection["kind"];
  readonly connectionId: string | null;
  readonly a: string;
  readonly b: string;
  readonly forward: ReadonlyArray<FleetLinkEdge>;
  readonly back: ReadonlyArray<FleetLinkEdge>;
  readonly points: ReadonlyArray<FleetPoint>;
  readonly arrowA: HomeArrow;
  readonly arrowB: HomeArrow;
}): HomeMapLine {
  const twoWay = input.forward.length > 0 && input.back.length > 0;
  const [first, second] = splitPolyline(input.points);
  return {
    id: input.id,
    kind: input.kind,
    connectionId: input.connectionId,
    a: input.a,
    b: input.b,
    forward: input.forward,
    back: input.back,
    d: roundedPath(input.points),
    fromA: twoWay ? roundedPath(first) : "",
    intoB: twoWay ? roundedPath(second) : "",
    arrowA: input.back.length > 0 ? input.arrowA : null,
    arrowB: input.forward.length > 0 ? input.arrowB : null,
  };
}

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

/** Lays the map out for a canvas this wide. Heights do not depend on the width. */
export function layoutHomeMap(model: HomeMapModel, width: number): HomeMapLayout {
  const inner = width - M.pad * 2;
  const count = model.homes.length;
  const stacked: HomeMapLayout = {
    mode: "stacked",
    width,
    height: 0,
    cards: new Map(),
    shownWorkers: model.workers.map((worker) => worker.id),
    hiddenWorkers: [],
    lines: [],
  };
  if (
    count === 0 ||
    count > M.maxDiagramHomes ||
    count * M.home.min + (count - 1) * M.home.gapMin > inner
  ) {
    return stacked;
  }
  const cards = new Map<string, FleetRect>();
  const lines: HomeMapLine[] = [];
  const homeWidth = Math.floor(
    clamp((inner - (count - 1) * M.home.gapMin) / count, M.home.min, M.home.max),
  );
  const gap =
    count > 1
      ? Math.floor(clamp((inner - count * homeWidth) / (count - 1), M.home.gapMin, M.home.gapMax))
      : 0;
  const homeRow = count * homeWidth + (count - 1) * gap;
  const homeLeft = M.pad + Math.floor((inner - homeRow) / 2);
  const homeIndex = new Map(model.homes.map((home, index) => [home.id, index]));
  const homeConnections = model.connections.filter((connection) => connection.kind === "home");
  const arcs: ArcPlan[] = homeConnections
    .map((connection) => ({
      connection,
      left: homeIndex.get(connection.a)!,
      right: homeIndex.get(connection.b)!,
      level: 0,
    }))
    .filter((arc) => arc.right - arc.left > 1);
  const levels = planArcs(arcs);
  const homeTop = M.pad + (levels === 0 ? 0 : M.arc.rise + (levels - 1) * M.arc.step);
  const homeRect = (index: number): FleetRect => ({
    x: homeLeft + index * (homeWidth + gap),
    y: homeTop,
    width: homeWidth,
    height: M.home.height,
  });
  model.homes.forEach((home, index) => cards.set(home.id, homeRect(index)));
  const homeBottom = homeTop + M.home.height;

  // Side by side: one straight line between the facing edges.
  for (const connection of homeConnections) {
    const left = homeIndex.get(connection.a)!;
    const right = homeIndex.get(connection.b)!;
    if (right - left !== 1) continue;
    const from = homeRect(left);
    const to = homeRect(right);
    const y = homeTop + Math.round(M.home.height / 2);
    lines.push(
      lineFor({
        id: connection.id,
        kind: "home",
        connectionId: connection.id,
        a: connection.a,
        b: connection.b,
        forward: connection.ab === null ? [] : [connection.ab],
        back: connection.ba === null ? [] : [connection.ba],
        points: [
          { x: from.x + from.width, y },
          { x: to.x, y },
        ],
        arrowA: { x: from.x + from.width, y, dir: "left" },
        arrowB: { x: to.x, y, dir: "right" },
      }),
    );
  }
  // Further apart: over the row. At each card the outer line leaves nearer the middle, so lines
  // leaving one card never cross each other.
  const portOrder = (cardIndex: number, side: "left" | "right", level: number) =>
    arcs
      .filter((arc) => (side === "right" ? arc.left === cardIndex : arc.right === cardIndex))
      .filter((arc) => arc.level < level).length;
  for (const arc of arcs) {
    const from = homeRect(arc.left);
    const to = homeRect(arc.right);
    const y = homeTop - M.arc.rise - arc.level * M.arc.step;
    const startX =
      from.x + from.width - M.arc.inset - portOrder(arc.left, "right", arc.level) * M.arc.pitch;
    const endX = to.x + M.arc.inset + portOrder(arc.right, "left", arc.level) * M.arc.pitch;
    const { connection } = arc;
    lines.push(
      lineFor({
        id: connection.id,
        kind: "home",
        connectionId: connection.id,
        a: connection.a,
        b: connection.b,
        forward: connection.ab === null ? [] : [connection.ab],
        back: connection.ba === null ? [] : [connection.ba],
        points: [
          { x: startX, y: homeTop },
          { x: startX, y },
          { x: endX, y },
          { x: endX, y: homeTop },
        ],
        arrowA: { x: startX, y: homeTop, dir: "down" },
        arrowB: { x: endX, y: homeTop, dir: "down" },
      }),
    );
  }

  const workerCount = model.workers.length;
  if (workerCount === 0) {
    return {
      mode: "diagram",
      width,
      height: homeBottom + M.pad,
      cards,
      shownWorkers: [],
      hiddenWorkers: [],
      lines,
    };
  }
  const columns = Math.max(1, Math.floor((inner + M.worker.gap) / (M.worker.min + M.worker.gap)));
  const fits = workerCount <= columns;
  const shownWorkers = model.workers
    .slice(0, fits ? workerCount : columns - 1)
    .map((worker) => worker.id);
  const hiddenWorkers = model.workers.slice(shownWorkers.length).map((worker) => worker.id);
  const slots = shownWorkers.length + (hiddenWorkers.length > 0 ? 1 : 0);
  const workerWidth = Math.floor(
    clamp(
      (inner - (slots - 1) * M.worker.gap) / slots,
      Math.min(M.worker.min, inner),
      M.worker.max,
    ),
  );
  const workerRow = slots * workerWidth + (slots - 1) * M.worker.gap;
  const workerLeft = M.pad + Math.floor((inner - workerRow) / 2);
  const hidden = new Set(hiddenWorkers);
  // One line per home into the folded workers: what they hold, merged.
  type Run = {
    readonly id: string;
    readonly connectionId: string | null;
    readonly home: string;
    readonly worker: string;
    readonly forward: FleetLinkEdge[];
    readonly back: FleetLinkEdge[];
  };
  const runs = new Map<string, Run>();
  for (const connection of model.connections) {
    if (connection.kind !== "worker") continue;
    const folded = hidden.has(connection.b);
    const worker = folded ? HOME_MAP_MORE_ID : connection.b;
    const id = folded ? `more:${connection.a}` : connection.id;
    const run = runs.get(id) ?? {
      id,
      connectionId: folded ? null : connection.id,
      home: connection.a,
      worker,
      forward: [],
      back: [],
    };
    if (connection.ab !== null) run.forward.push(connection.ab);
    if (connection.ba !== null) run.back.push(connection.ba);
    runs.set(id, run);
  }
  const laneHomes = model.homes
    .map((home) => home.id)
    .filter((id) => [...runs.values()].some((run) => run.home === id));
  const lane = new Map(laneHomes.map((id, index) => [id, index]));
  const workerTop =
    laneHomes.length === 0
      ? homeBottom + M.channel.empty
      : homeBottom + M.channel.top + (laneHomes.length - 1) * M.channel.step + M.channel.bottom;
  const slotIds = [...shownWorkers, ...(hiddenWorkers.length > 0 ? [HOME_MAP_MORE_ID] : [])];
  slotIds.forEach((id, index) =>
    cards.set(id, {
      x: workerLeft + index * (workerWidth + M.worker.gap),
      y: workerTop,
      width: workerWidth,
      height: M.worker.height,
    }),
  );
  const sourcesOf = new Map<string, string[]>();
  for (const run of runs.values()) {
    const into = sourcesOf.get(run.worker) ?? [];
    into.push(run.home);
    sourcesOf.set(run.worker, into);
  }
  for (const run of runs.values()) {
    const home = cards.get(run.home)!;
    const worker = cards.get(run.worker)!;
    const sources = (sourcesOf.get(run.worker) ?? []).toSorted(
      (left, right) => homeIndex.get(left)! - homeIndex.get(right)!,
    );
    const slot = sources.indexOf(run.home);
    const pitch = Math.min(M.port, (worker.width - 24) / Math.max(1, sources.length));
    const portX = Math.round(
      worker.x + worker.width / 2 + (slot - (sources.length - 1) / 2) * pitch,
    );
    const trunkX = Math.round(home.x + home.width / 2);
    const laneY = homeBottom + M.channel.top + lane.get(run.home)! * M.channel.step;
    lines.push(
      lineFor({
        id: run.id,
        kind: "worker",
        connectionId: run.connectionId,
        a: run.home,
        b: run.worker,
        forward: run.forward,
        back: run.back,
        points:
          portX === trunkX
            ? [
                { x: trunkX, y: homeBottom },
                { x: portX, y: workerTop },
              ]
            : [
                { x: trunkX, y: homeBottom },
                { x: trunkX, y: laneY },
                { x: portX, y: laneY },
                { x: portX, y: workerTop },
              ],
        arrowA: { x: trunkX, y: homeBottom, dir: "up" },
        arrowB: { x: portX, y: workerTop, dir: "down" },
      }),
    );
  }
  return {
    mode: "diagram",
    width,
    height: workerTop + M.worker.height + M.pad,
    cards,
    shownWorkers,
    hiddenWorkers,
    lines,
  };
}

/** Arrowhead outline with its tip at the point, `length` long. */
export function arrowPoints(arrow: HomeArrow, length: number = M.arrow): string {
  const half = length * 0.6;
  switch (arrow.dir) {
    case "down":
      return `${arrow.x},${arrow.y} ${arrow.x - half},${arrow.y - length} ${arrow.x + half},${arrow.y - length}`;
    case "up":
      return `${arrow.x},${arrow.y} ${arrow.x - half},${arrow.y + length} ${arrow.x + half},${arrow.y + length}`;
    case "right":
      return `${arrow.x},${arrow.y} ${arrow.x - length},${arrow.y - half} ${arrow.x - length},${arrow.y + half}`;
    case "left":
      return `${arrow.x},${arrow.y} ${arrow.x + length},${arrow.y - half} ${arrow.x + length},${arrow.y + half}`;
  }
}

/** Adds or removes a machine from the home list, keeping the chosen order of the rest. */
export function toggleHomeEnvironment(
  current: ReadonlyArray<EnvironmentId>,
  environmentId: EnvironmentId,
  home: boolean,
): ReadonlyArray<EnvironmentId> {
  const without = current.filter((id) => id !== environmentId);
  return home ? [...without, environmentId] : without;
}

/** Moves a home machine one place left or right in the row. */
export function moveHomeEnvironment(
  current: ReadonlyArray<EnvironmentId>,
  environmentId: EnvironmentId,
  by: -1 | 1,
): ReadonlyArray<EnvironmentId> {
  const index = current.indexOf(environmentId);
  const to = index + by;
  if (index < 0 || to < 0 || to >= current.length) return current;
  const next = [...current];
  next[index] = next[to]!;
  next[to] = environmentId;
  return next;
}

/**
 * Whether the map may offer a new link from this machine: never from a worker, whose links only
 * come in, and only from a machine the app may link from.
 */
export function homeMapMayLinkFrom(model: HomeMapModel, nodeId: string): boolean {
  const machine = model.byId.get(nodeId);
  return machine?.role === "home" && gapReason(machine) === "ready";
}

/**
 * The link-back rule for this map: offered only when both ends are home machines. A worker is
 * never asked to link back to the home that sends it work.
 */
export function homeMapMayLinkBack(model: HomeMapModel, edge: FleetLinkEdge): boolean {
  return model.byId.get(edge.to)?.role === "home" && model.byId.get(edge.from)?.role === "home";
}

/** The link that would bring an agent's pairing to this machine without a code: full access, answering. */
export function directPairingVia(
  model: HomeMapModel,
  nodeId: string,
): { readonly viaEnvironmentId: EnvironmentId; readonly viaLabel: string } | null {
  const machine = model.byId.get(nodeId);
  if (machine === undefined || machine.node?.kind !== "target") return null;
  const candidates = machine.in.filter((edge) => {
    const source = model.byId.get(edge.from);
    return (
      edge.link.access === "full-access" &&
      edge.health.kind === "reachable" &&
      source?.node?.kind === "environment" &&
      source.node.phase === "connected"
    );
  });
  // Prefer a home machine's link: it is the one the owner works from.
  const via =
    candidates.find((edge) => model.byId.get(edge.from)?.role === "home") ?? candidates[0];
  if (via === undefined) return null;
  return {
    viaEnvironmentId: via.sourceEnvironmentId,
    viaLabel: model.byId.get(via.from)?.label ?? "",
  };
}

/**
 * Home mode's rule for agent links, from `homeEnvironmentIds`. Null when no home machine is
 * chosen: every machine links as before. Otherwise only a chosen home starts a link or sends
 * provider sign-ins over one; every other machine is a worker that only receives links. It
 * narrows what is offered and never widens any link's access.
 */
export type HomeLinkPolicy = { readonly homes: ReadonlySet<EnvironmentId> } | null;

export function homeLinkPolicy(homeEnvironmentIds: ReadonlyArray<EnvironmentId>): HomeLinkPolicy {
  return homeEnvironmentIds.length === 0 ? null : { homes: new Set(homeEnvironmentIds) };
}

/** Whether a new link may start at `sourceId`. Unknown machines never may in home mode. */
export function homeLinkSourceAllowed(
  policy: HomeLinkPolicy,
  sourceId: EnvironmentId | null,
): boolean {
  return policy === null || (sourceId !== null && policy.homes.has(sourceId));
}

/**
 * Whether the link from `sourceId` to `targetId` may also be made the other way. The reverse
 * link starts at the target, so in home mode both ends must be chosen homes.
 */
export function homeLinkBackAllowed(
  policy: HomeLinkPolicy,
  sourceId: EnvironmentId | null,
  targetId: EnvironmentId | null,
): boolean {
  return homeLinkSourceAllowed(policy, sourceId) && homeLinkSourceAllowed(policy, targetId);
}

/**
 * Whether a link held by `hostId` may change whether it sends provider sign-ins. Turning it off
 * is always allowed; turning it on is a home machine's alone.
 */
export function homeProviderSyncAllowed(
  policy: HomeLinkPolicy,
  hostId: EnvironmentId,
  enabling: boolean,
): boolean {
  return !enabling || homeLinkSourceAllowed(policy, hostId);
}
