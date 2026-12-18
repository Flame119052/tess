import { RegistryContext } from "@effect/atom-react";
import { connectLinkedEnvironment } from "@t3tools/client-runtime/linked-thread";
import type { PeerLinkHealth } from "@t3tools/client-runtime/state/peerLinks";
import type { EnvironmentId, PeerLinkSummary } from "@t3tools/contracts";
import { n, part, plural, useGT, useMessages } from "gt-react";
import {
  ArrowLeftIcon,
  ArrowLeftRightIcon,
  ArrowRightIcon,
  HouseIcon,
  LinkIcon,
  PlusIcon,
} from "lucide-react";
import { type KeyboardEvent, type ReactNode, useContext, useEffect, useState } from "react";

import { connectPairing, reachesEnvironment } from "~/connection/onboarding";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import type { EnvironmentPresentation } from "~/state/environments";
import type { AddEnvironmentPrefill } from "~/state/linkedThreadView";
import { peerLinkEnvironment } from "~/state/peerLinks";
import { useAtomCommand } from "~/state/use-atom-command";
import { accessConfig } from "../auth/ConnectAgentSurface";
import { connectionPhaseDotClassName } from "../ConnectionStatusDot";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  ACCESS_STROKE_WIDTHS,
  healthDash,
  linkDialogPrefill,
  routeKindLabel,
  useFleetGraph,
} from "./EnvironmentsMap";
import {
  AccessMeter,
  accessLevel,
  FleetDetails,
  type FleetDetailsProps,
  HealthGlyph,
  healthLabel,
  healthTone,
} from "./EnvironmentsMapDetails";
import {
  type FleetDirection,
  type FleetFocus,
  type FleetLinkEdge,
  fleetLinkOffer,
  linkNeedsAttention,
  nextFleetNode,
} from "./environmentsMap.logic";
import {
  arrowPoints,
  buildHomeMap,
  directPairingVia,
  HOME_MAP_MORE_ID,
  type HomeConnection,
  type HomeFocus,
  type HomeGap,
  type HomeMachine,
  type HomeMapLayout,
  type HomeMapLine,
  type HomeMapModel,
  homeConnectionOf,
  homeLinkUsable,
  homeMapFirstAttention,
  homeMapMayLinkBack,
  homeMapMayLinkFrom,
  homeMapNeighborhood,
  homeMapSummary,
  layoutHomeMap,
  worstHealth,
} from "./environmentsHomeMap.logic";
import { LinkEnvironmentDialog, type LinkEnvironmentPrefill } from "./LinkedEnvironmentsSettings";
import { savedBackendStatus } from "./SavedEnvironmentRows";
import { SettingsSearchTarget } from "./settingsLayout";

type GT = ReturnType<typeof useGT>;
type Messages = ReturnType<typeof useMessages>;

const ARROW_KEYS: Record<string, FleetDirection> = {
  ArrowUp: "up",
  ArrowDown: "down",
  ArrowLeft: "left",
  ArrowRight: "right",
};

/** Where a pairing through a link stands for one machine. Success clears it: the card turns into an environment. */
export type DirectConnectState =
  | { readonly phase: "connecting" }
  | { readonly phase: "unreachable"; readonly label: string };

function appText(
  machine: HomeMachine,
  environment: EnvironmentPresentation | undefined,
  gt: GT,
  m: Messages,
): string {
  const { app } = machine;
  switch (app.kind) {
    case "connected":
      return app.route === null
        ? gt`Connected`
        : gt({
            context: "this app's connection to a machine, then the network it uses",
          })`Connected · ${{
            route: app.route.label ?? routeKindLabel(app.route.kind, gt),
          }}`;
    case "connecting":
      return gt`Connecting…`;
    case "down":
      return app.refused
        ? gt`Sign-in refused on every route`
        : environment
          ? savedBackendStatus(environment, m).text
          : gt`Not connected`;
    case "idle":
      return gt`Not connected`;
    case "off":
      return gt`Switched off in this app`;
    case "update":
      return gt`Needs an update to connect`;
    case "not-added":
      return gt`Not added to this app`;
    case "missing":
      return gt`Not found`;
  }
}

/** The fallbacks behind a working connection, in words: a note, not a fault. */
function fallbackText(machine: HomeMachine, gt: GT): string | null {
  const { app } = machine;
  if (app.kind !== "connected") return null;
  const parts = [
    app.standby > 0
      ? gt`${plural(
          { count: app.standby },
          { one: part`${n} more route on standby`, other: part`${n} more routes on standby` },
        )}`
      : null,
    app.refused > 0
      ? gt`${plural(
          { count: app.refused },
          { one: part`${n} route refused sign-in`, other: part`${n} routes refused sign-in` },
        )}`
      : null,
  ].filter((entry): entry is string => entry !== null);
  return parts.length === 0 ? null : parts.join(", ");
}

function dotClass(machine: HomeMachine): string {
  const node = machine.node;
  if (node?.kind !== "environment") return "border border-muted-foreground/60 bg-transparent";
  return node.enabled ? connectionPhaseDotClassName(node.phase) : "bg-muted-foreground/40";
}

/**
 * What agents have of a machine, as short parts the card lists with dots between them: its
 * links, and whether this app could read the ones it holds at all.
 */
function agentsText(machine: HomeMachine, gt: GT): string {
  const incoming = machine.in.length;
  const into = gt({ context: "how many links other machines hold to this machine" })`${plural(
    { count: incoming },
    { "=0": "No links in", one: part`${n} link in`, other: part`${n} links in` },
  )}`;
  const parts = ((): string[] => {
    switch (machine.links) {
      case "loaded":
        return machine.role === "worker" && machine.out.length === 0
          ? [into]
          : [
              gt({ context: "links a machine holds to others, then links others hold to it" })`${{
                out: machine.out.length,
              }} out · ${{ in: incoming }} in`,
            ];
      case "off":
        return [into, gt`Linking off there`];
      case "loading":
        return [into, gt`Loading its own links…`];
      case "error":
        return [into, gt`Its own links could not load`];
      case "unknown":
        // A worker's own list matters only once it has one: what comes in is its story.
        return machine.role === "worker" ? [into] : [into, gt`Its own links unknown`];
    }
  })();
  return parts.join(" · ");
}

function roleText(machine: HomeMachine, gt: GT): string {
  return machine.role === "home"
    ? gt({
        context: "role of a machine on the machine map: one you use, which shares sign-ins",
      })`Your machine`
    : gt({
        context: "role of a machine on the machine map: it only receives links and sign-ins",
      })`Remote server`;
}

function gapReasonText(gap: HomeGap, labelOf: (id: string) => string, gt: GT): string | null {
  const from = labelOf(gap.from);
  switch (gap.reason) {
    case "ready":
      return null;
    case "disconnected":
      return gt`Connect this app to ${{ from }} to link from it.`;
    case "off":
      return gt`Turn on Linked environments in ${{ from }}'s Labs settings to link from it.`;
    case "forbidden":
      return gt`This app's session on ${{ from }} may not manage access, so it cannot link from there.`;
    case "not-added":
      return gt`Add ${{ from }} to this app to link from it.`;
  }
}

/** How a set of links is drawn: the worst health's colour and dash, the highest access's weight. */
function strokeFor(edges: ReadonlyArray<FleetLinkEdge>): {
  readonly tone: string;
  readonly width: number;
  readonly dash: string | undefined;
  readonly health: PeerLinkHealth | null;
} {
  const health = worstHealth(edges);
  const level = Math.max(0, ...edges.map((edge) => accessLevel(edge.link.access)));
  return {
    health,
    tone: health === null ? "text-muted-foreground" : healthTone(health),
    width: (ACCESS_STROKE_WIDTHS[level] ?? 1) + 0.25,
    dash: health === null ? undefined : healthDash(health),
  };
}

function LineView({
  line,
  dimmed,
  emphasized,
  onPick,
  onHover,
}: {
  readonly line: HomeMapLine;
  readonly dimmed: boolean;
  readonly emphasized: boolean;
  readonly onPick: () => void;
  readonly onHover: (hovering: boolean) => void;
}) {
  const forward = strokeFor(line.forward);
  const back = strokeFor(line.back);
  const twoWay = line.forward.length > 0 && line.back.length > 0;
  const only = line.forward.length > 0 ? forward : back;
  // Links to workers stay quiet until a machine is in focus: the homes' own mesh reads first.
  const quiet = line.kind === "worker" && !emphasized;
  const segment = (d: string, style: ReturnType<typeof strokeFor>) => (
    <path
      d={d}
      fill="none"
      stroke="currentColor"
      strokeWidth={style.width + (emphasized ? 0.5 : 0)}
      strokeDasharray={style.dash}
      strokeLinecap="round"
      className={style.tone}
    />
  );
  return (
    <g
      className={cn(
        "transition-opacity duration-150 motion-reduce:transition-none",
        dimmed ? "opacity-15" : quiet ? "opacity-55" : "opacity-100",
      )}
      data-home-map-line={line.id}
    >
      {twoWay ? (
        <>
          {segment(line.fromA, back)}
          {segment(line.intoB, forward)}
        </>
      ) : (
        segment(line.d, only)
      )}
      {line.arrowA ? (
        <polygon points={arrowPoints(line.arrowA)} fill="currentColor" className={back.tone} />
      ) : null}
      {line.arrowB ? (
        <polygon points={arrowPoints(line.arrowB)} fill="currentColor" className={forward.tone} />
      ) : null}
      <path
        d={line.d}
        fill="none"
        stroke="transparent"
        strokeWidth={12}
        className="pointer-events-auto cursor-pointer"
        onClick={onPick}
        onPointerEnter={() => onHover(true)}
        onPointerLeave={() => onHover(false)}
      />
    </g>
  );
}

function NeighborList({
  machine,
  model,
}: {
  readonly machine: HomeMachine;
  readonly model: HomeMapModel;
}) {
  const gt = useGT();
  const touching = model.connections.filter(
    (connection) => connection.a === machine.id || connection.b === machine.id,
  );
  if (touching.length === 0) return null;
  const shown = touching.slice(0, 4);
  return (
    <ul className="mt-1.5 space-y-0.5 text-2xs text-muted-foreground">
      {shown.map((connection) => {
        const other = connection.a === machine.id ? connection.b : connection.a;
        const out = connection.a === machine.id ? connection.ab : connection.ba;
        const into = connection.a === machine.id ? connection.ba : connection.ab;
        const label = model.byId.get(other)?.label ?? "";
        const edges = [out, into].filter((edge): edge is FleetLinkEdge => edge !== null);
        const health = worstHealth(edges);
        return (
          <li key={connection.id} className="flex min-w-0 items-center gap-1.5">
            {out !== null && into !== null ? (
              <ArrowLeftRightIcon
                role="img"
                aria-label={gt`Linked both ways with`}
                className="size-3 shrink-0"
              />
            ) : out !== null ? (
              <ArrowRightIcon role="img" aria-label={gt`Links to`} className="size-3 shrink-0" />
            ) : (
              <ArrowLeftIcon role="img" aria-label={gt`Linked from`} className="size-3 shrink-0" />
            )}
            <span className="truncate text-foreground/80">{label}</span>
            {health !== null && linkNeedsAttention(health) ? (
              <span className={cn("shrink-0", healthTone(health))}>{healthLabel(health, gt)}</span>
            ) : null}
          </li>
        );
      })}
      {touching.length > shown.length ? (
        <li>
          {gt`${plural(
            { count: touching.length - shown.length },
            { one: part`and ${n} more`, other: part`and ${n} more` },
          )}`}
        </li>
      ) : null}
    </ul>
  );
}

interface CardProps {
  readonly machine: HomeMachine;
  readonly model: HomeMapModel;
  readonly environment: EnvironmentPresentation | undefined;
  readonly selected: boolean;
  readonly dimmed: boolean;
  readonly stacked: boolean;
  readonly connect: DirectConnectState | null;
  readonly onSelect: () => void;
  readonly onHover: (hovering: boolean) => void;
  readonly onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void;
  readonly onConnect: (() => void) | null;
  readonly onAddWithCode: (() => void) | null;
}

function MachineCard({
  machine,
  model,
  environment,
  selected,
  dimmed,
  stacked,
  connect,
  onSelect,
  onHover,
  onKeyDown,
  onConnect,
  onAddWithCode,
}: CardProps) {
  const gt = useGT();
  const m = useMessages();
  const app =
    connect?.phase === "unreachable"
      ? gt`Unreachable from this device`
      : appText(machine, environment, gt, m);
  const agents = agentsText(machine, gt);
  const fallbacks = fallbackText(machine, gt);
  const health = worstHealth([...machine.in, ...machine.out]);
  const troubled = health !== null && linkNeedsAttention(health);
  const appDown =
    machine.app.kind === "down" || machine.app.kind === "missing" || machine.app.kind === "update";
  const faded = machine.app.kind === "off" || machine.app.kind === "missing";
  const home = machine.role === "home";
  const action =
    connect?.phase === "connecting" ? (
      <Button size="xs" variant="outline" disabled>
        {gt`Connecting…`}
      </Button>
    ) : onConnect ? (
      <Button size="xs" variant="outline" onClick={onConnect}>
        <LinkIcon aria-hidden className="size-3" />
        {gt({ context: "button: pair this app with a machine known only through a link" })`Connect`}
      </Button>
    ) : onAddWithCode ? (
      <Button size="xs" variant="outline" onClick={onAddWithCode}>
        <PlusIcon aria-hidden className="size-3" />
        {gt({ context: "button: add a machine to this app with a pairing code" })`Add…`}
      </Button>
    ) : null;
  const spoken = [
    machine.label,
    roleText(machine, gt),
    ...(machine.thisDevice ? [gt`This device`] : []),
    gt`App: ${{ status: app }}`,
    ...(fallbacks === null ? [] : [fallbacks]),
    gt`Agents: ${{ links: agents }}`,
    ...(health !== null && troubled ? [healthLabel(health, gt)] : []),
  ].join(", ");
  return (
    <div className="relative size-full" data-home-map-card={machine.id}>
      <button
        type="button"
        data-home-map-node={machine.id}
        aria-pressed={selected}
        aria-label={spoken}
        onClick={onSelect}
        onKeyDown={onKeyDown}
        onPointerEnter={() => onHover(true)}
        onPointerLeave={() => onHover(false)}
        onFocus={() => onHover(true)}
        onBlur={() => onHover(false)}
        className={cn(
          "flex size-full cursor-pointer flex-col items-stretch justify-between gap-0.5 rounded-xl border bg-card text-left text-card-foreground shadow-sm/5 outline-none hover:border-foreground/45 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background motion-safe:transition-[opacity,border-color] motion-safe:duration-150",
          home ? "px-3 py-2.5" : "px-2.5 py-2",
          selected ? "border-primary ring-1 ring-primary" : "border-foreground/20",
          machine.node?.kind !== "environment" && !selected && "border-dashed",
          dimmed && "opacity-40",
        )}
      >
        <span className={cn("flex min-w-0 items-center gap-2", action !== null && "pr-20")}>
          <span
            className={cn(
              "relative flex shrink-0 items-center justify-center rounded-md bg-muted text-foreground/80 forced-colors:border",
              home ? "size-7" : "size-6",
              faded && "opacity-60",
            )}
          >
            <EnvironmentMachineIcon
              kind={machine.machine ?? (home ? "desktop" : "server")}
              className={home ? "size-4" : "size-3.5"}
            />
            <span
              aria-hidden
              className={cn(
                "absolute -right-1 -bottom-1 size-2.5 rounded-full border-2 border-card",
                dotClass(machine),
              )}
            />
          </span>
          <span
            className={cn(
              "min-w-0 flex-1 truncate font-semibold",
              home ? "text-sm" : "text-xs",
              faded && "opacity-70",
            )}
          >
            {machine.label}
          </span>
          {machine.thisDevice ? (
            <Badge size="sm" variant="secondary">
              {gt`This device`}
            </Badge>
          ) : null}
        </span>
        <span
          className={cn(
            "flex min-w-0 items-center gap-1.5 text-2xs leading-4",
            appDown ? "text-foreground/80" : "text-muted-foreground",
          )}
        >
          <span className="shrink-0 font-medium text-muted-foreground">
            {gt({ context: "label: this app's own connection to the machine" })`App`}
          </span>
          <span className="truncate">{app}</span>
        </span>
        <span
          className={cn(
            "flex min-w-0 items-center gap-1.5 text-2xs leading-4",
            health !== null && troubled ? healthTone(health) : "text-muted-foreground",
          )}
        >
          <span className="shrink-0 font-medium text-muted-foreground">
            {gt({ context: "label: the links agents use to reach the machine" })`Agents`}
          </span>
          {health === null ? null : <HealthGlyph health={health} />}
          <span className="truncate">{agents}</span>
        </span>
        {home && fallbacks !== null ? (
          <span className="truncate text-2xs leading-4 text-muted-foreground/80">{fallbacks}</span>
        ) : null}
        {stacked ? <NeighborList machine={machine} model={model} /> : null}
      </button>
      {action === null ? null : (
        <span className={cn("absolute right-2", home ? "top-2" : "top-1.5")}>{action}</span>
      )}
      {connect?.phase === "unreachable" ? (
        <span role="status" className="sr-only">
          {gt`This device could not reach ${{ label: connect.label }} at its linked addresses.`}
        </span>
      ) : null}
    </div>
  );
}

function MoreCard({
  count,
  model,
  hidden,
  selected,
  dimmed,
  onSelect,
  onKeyDown,
}: {
  readonly count: number;
  readonly model: HomeMapModel;
  readonly hidden: ReadonlyArray<string>;
  readonly selected: boolean;
  readonly dimmed: boolean;
  readonly onSelect: () => void;
  readonly onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void;
}) {
  const gt = useGT();
  const machines = hidden
    .map((id) => model.byId.get(id))
    .filter((entry): entry is HomeMachine => entry !== undefined);
  const usable = machines.filter((entry) =>
    entry.in.some((edge) => homeLinkUsable(edge.health)),
  ).length;
  const title = gt`${plural({ count }, { one: part`${n} more remote server`, other: part`${n} more remote servers` })}`;
  const detail = gt({
    context: "of a group of remote servers: how many have a link that works",
  })`${{
    usable,
  }} reachable by agents`;
  return (
    <button
      type="button"
      data-home-map-node={HOME_MAP_MORE_ID}
      aria-pressed={selected}
      aria-label={`${title}, ${detail}`}
      onClick={onSelect}
      onKeyDown={onKeyDown}
      className={cn(
        "flex size-full cursor-pointer flex-col justify-center gap-0.5 rounded-xl border border-dashed bg-card/60 px-3 text-left outline-none hover:border-foreground/45 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        selected ? "border-primary" : "border-foreground/25",
        dimmed && "opacity-40",
      )}
    >
      <span className="text-xs font-semibold text-foreground">{title}</span>
      <span className="text-2xs text-muted-foreground">{detail}</span>
    </button>
  );
}

export interface HomeMapCanvasProps {
  readonly model: HomeMapModel;
  readonly environments: ReadonlyArray<EnvironmentPresentation>;
  readonly focus: HomeFocus | null;
  readonly onFocus: (focus: HomeFocus | null) => void;
  readonly connectStates: ReadonlyMap<string, DirectConnectState>;
  /** Pairs this app with a machine known only through a link, through that link. */
  readonly onConnect: (machine: HomeMachine) => void;
  /** Opens the add-environment flow for a machine no link here can pair this app with. */
  readonly onAddWithCode: (machine: HomeMachine) => void;
  /** Laid out at this width instead of the measured one: for tests. */
  readonly width?: number;
}

/**
 * The home map itself. Cards are buttons in reading order, so a keyboard reaches each machine
 * and the arrow keys move between them; the lines are a drawing of what the cards and details
 * already say in words.
 */
export function HomeMapCanvas({
  model,
  environments,
  focus,
  onFocus,
  connectStates,
  onConnect,
  onAddWithCode,
  width: fixedWidth,
}: HomeMapCanvasProps) {
  const gt = useGT();
  const [canvas, setCanvas] = useState<HTMLDivElement | null>(null);
  const [measured, setMeasured] = useState<number | null>(null);
  const [hover, setHover] = useState<HomeFocus | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the canvas with ResizeObserver
  useEffect(() => {
    if (canvas === null || fixedWidth !== undefined) return;
    return observeResize(canvas, ([entry]) => {
      if (entry) setMeasured(Math.floor(entry.contentRect.width));
    });
  }, [canvas, fixedWidth]);
  const width = fixedWidth ?? measured;
  const layout: HomeMapLayout | null = width === null ? null : layoutHomeMap(model, width);
  const shown = hover ?? focus;
  const neighborhood =
    shown === null ? null : homeMapNeighborhood(model, shown, layout?.hiddenWorkers ?? []);
  const environmentById = new Map(
    environments.map((environment) => [environment.environmentId, environment]),
  );
  const focusedNode =
    focus?.kind === "node" ? focus.id : focus?.kind === "more" ? HOME_MAP_MORE_ID : null;
  const order =
    layout === null
      ? []
      : [
          ...model.homes.map((home) => home.id),
          ...layout.shownWorkers,
          ...(layout.hiddenWorkers.length > 0 ? [HOME_MAP_MORE_ID] : []),
        ];
  const moveFocus = (fromId: string, direction: FleetDirection) => {
    if (layout === null) return;
    const nextId =
      layout.mode === "diagram"
        ? nextFleetNode(layout.cards, fromId, direction)
        : order[order.indexOf(fromId) + (direction === "left" || direction === "up" ? -1 : 1)];
    if (nextId === undefined || nextId === null) return;
    canvas?.querySelector<HTMLElement>(`[data-home-map-node="${CSS.escape(nextId)}"]`)?.focus();
  };
  const keyDown = (id: string) => (event: KeyboardEvent<HTMLButtonElement>) => {
    const direction = ARROW_KEYS[event.key];
    if (direction !== undefined) {
      event.preventDefault();
      moveFocus(id, direction);
      return;
    }
    if (event.key === "Escape" && focus !== null) {
      // Base UI's dialog closes on a document Esc listener.
      event.stopPropagation();
      event.preventDefault();
      onFocus(null);
    }
  };
  const card = (machine: HomeMachine, stacked: boolean) => {
    const via = machine.node?.kind === "target" ? directPairingVia(model, machine.id) : null;
    const connect = connectStates.get(machine.id) ?? null;
    const target = machine.node?.kind === "target";
    const unreachable = connect?.phase === "unreachable";
    return (
      <MachineCard
        machine={machine}
        model={model}
        environment={environmentById.get(machine.environmentId)}
        selected={focusedNode === machine.id}
        dimmed={neighborhood !== null && !neighborhood.nodes.has(machine.id)}
        stacked={stacked}
        connect={connect}
        onSelect={() =>
          onFocus(focusedNode === machine.id ? null : { kind: "node", id: machine.id })
        }
        onHover={(hovering) => setHover(hovering ? { kind: "node", id: machine.id } : null)}
        onKeyDown={keyDown(machine.id)}
        onConnect={target && via !== null && !unreachable ? () => onConnect(machine) : null}
        onAddWithCode={
          target && (via === null || unreachable) ? () => onAddWithCode(machine) : null
        }
      />
    );
  };
  const moreRect = layout?.cards.get(HOME_MAP_MORE_ID);
  const moreCard = (count: number) => (
    <MoreCard
      count={count}
      model={model}
      hidden={layout?.hiddenWorkers ?? []}
      selected={focus?.kind === "more"}
      dimmed={neighborhood !== null && !neighborhood.nodes.has(HOME_MAP_MORE_ID)}
      onSelect={() => onFocus(focus?.kind === "more" ? null : { kind: "more" })}
      onKeyDown={keyDown(HOME_MAP_MORE_ID)}
    />
  );
  return (
    <div ref={setCanvas} className="relative w-full" data-home-map="">
      {layout === null ? (
        <div className="h-40" />
      ) : layout.mode === "stacked" ? (
        <div className="space-y-4 p-3 sm:p-4">
          <section aria-label={gt`Your machines`}>
            <h4 className="mb-2 text-xs font-medium text-muted-foreground">{gt`Your machines`}</h4>
            <ul className="grid gap-3 sm:grid-cols-2">
              {model.homes.map((home) => (
                <li key={home.id} className="min-h-28">
                  {card(home, true)}
                </li>
              ))}
            </ul>
          </section>
          {model.workers.length > 0 ? (
            <section aria-label={gt`Remote servers`}>
              <h4 className="mb-2 text-xs font-medium text-muted-foreground">{gt`Remote servers`}</h4>
              <ul className="grid gap-3 sm:grid-cols-2">
                {model.workers.map((worker) => (
                  <li key={worker.id} className="min-h-24">
                    {card(worker, true)}
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
        </div>
      ) : (
        <div className="relative" style={{ height: layout.height }}>
          <svg
            aria-hidden
            className="pointer-events-none absolute inset-0 overflow-visible"
            width={layout.width}
            height={layout.height}
          >
            {layout.lines.map((line) => {
              const touched =
                neighborhood === null ||
                (line.connectionId !== null
                  ? neighborhood.connections.has(line.connectionId)
                  : neighborhood.nodes.has(line.a) && neighborhood.nodes.has(HOME_MAP_MORE_ID));
              const pick = (): HomeFocus =>
                line.connectionId === null
                  ? { kind: "more" }
                  : { kind: "connection", id: line.connectionId };
              return (
                <LineView
                  key={line.id}
                  line={line}
                  dimmed={!touched}
                  emphasized={neighborhood !== null && touched}
                  onPick={() => onFocus(pick())}
                  onHover={(hovering) => setHover(hovering ? pick() : null)}
                />
              );
            })}
          </svg>
          <ul role="list" aria-label={gt`Your machines`} className="contents">
            {model.homes.map((home) => {
              const rect = layout.cards.get(home.id);
              return rect === undefined ? null : (
                <li
                  key={home.id}
                  className="absolute"
                  style={{ left: rect.x, top: rect.y, width: rect.width, height: rect.height }}
                >
                  {card(home, false)}
                </li>
              );
            })}
          </ul>
          {layout.shownWorkers.length + layout.hiddenWorkers.length > 0 ? (
            <ul role="list" aria-label={gt`Remote servers`} className="contents">
              {layout.shownWorkers.map((id) => {
                const rect = layout.cards.get(id);
                const worker = model.byId.get(id);
                return rect === undefined || worker === undefined ? null : (
                  <li
                    key={id}
                    className="absolute"
                    style={{ left: rect.x, top: rect.y, width: rect.width, height: rect.height }}
                  >
                    {card(worker, false)}
                  </li>
                );
              })}
              {moreRect === undefined ? null : (
                <li
                  className="absolute"
                  style={{
                    left: moreRect.x,
                    top: moreRect.y,
                    width: moreRect.width,
                    height: moreRect.height,
                  }}
                >
                  {moreCard(layout.hiddenWorkers.length)}
                </li>
              )}
            </ul>
          ) : null}
        </div>
      )}
    </div>
  );
}

function HomeMapStatus({
  model,
  onFocus,
}: {
  readonly model: HomeMapModel;
  readonly onFocus: (focus: HomeFocus) => void;
}) {
  const gt = useGT();
  const summary = homeMapSummary(model);
  const attention = summary.attention;
  const firstAttention = homeMapFirstAttention(model);
  const labelOf = (id: string) => model.byId.get(id)?.label ?? "";
  const linkable = model.gaps.filter((gap) => gap.reason === "ready");
  const firstGap = linkable[0];
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-border/60 px-3 py-3 text-xs leading-5 sm:px-4">
      <p className="text-foreground">
        {gt`${plural(
          { homes: summary.homes },
          { one: part`${n} machine you use`, other: part`${n} machines you use` },
        )}, ${plural(
          { workers: summary.workers },
          {
            "=0": "no remote servers",
            one: part`${n} remote server`,
            other: part`${n} remote servers`,
          },
        )}`}
        <span className="text-muted-foreground">
          {" · "}
          {summary.links === 0
            ? summary.unknownLinks.length > 0
              ? gt`No links read yet`
              : gt`No links`
            : summary.usable === summary.links
              ? gt`${plural({ count: summary.links }, { one: part`${n} link ready`, other: part`${n} links ready` })}`
              : gt`${{ usable: summary.usable }} of ${{ total: summary.links }} links ready`}
          {summary.meshTotal > 0
            ? ` · ${gt`${{ linked: summary.meshPairs }} of ${{ total: summary.meshTotal }} pairs of your machines linked both ways`}`
            : ""}
        </span>
      </p>
      {attention > 0 && firstAttention !== null ? (
        <p className="flex items-center gap-2 font-medium text-warning">
          {gt({
            context: "after a count of links: how many of those links have a problem",
          })`${plural(
            { count: attention },
            {
              one: part`${n} needs attention`,
              other: part`${n} need attention`,
            },
          )}`}{" "}
          <Button
            size="xs"
            variant="link"
            onClick={() => onFocus({ kind: "connection", id: firstAttention.id })}
          >
            {gt`Review`}
          </Button>
        </p>
      ) : null}
      {summary.unknownLinks.length > 0 ? (
        <p className="order-last w-full break-words text-muted-foreground">
          {gt`Some links may be hidden. Can’t read links from ${{
            machines: summary.unknownLinks.map(labelOf).join(", "),
          }}.`}
        </p>
      ) : null}
      {summary.missingHomes.length > 0 ? (
        <p className="text-warning">
          {gt`${plural(
            { count: summary.missingHomes.length },
            {
              one: part`${n} machine you use is not found in this app or in any link it can read.`,
              other: part`${n} machines you use are not found in this app or in any link it can read.`,
            },
          )}`}
        </p>
      ) : null}
      {firstGap !== undefined ? (
        <p className="text-muted-foreground">
          {gt`${plural(
            { count: linkable.length },
            {
              one: part`${n} link between your machines is missing.`,
              other: part`${n} links between your machines are missing.`,
            },
          )}`}{" "}
          <Button
            size="xs"
            variant="link"
            onClick={() => onFocus({ kind: "node", id: firstGap.from })}
          >
            {gt`Review`}
          </Button>
        </p>
      ) : null}
    </div>
  );
}

export function HomeMapLegend({ model }: { readonly model: HomeMapModel }) {
  const gt = useGT();
  const kinds = new Set<PeerLinkHealth["kind"]>();
  const widths = new Set<number>();
  let oneWay = false;
  let bothWays = false;
  for (const { ab, ba } of model.connections) {
    if (ab && ba) bothWays = true;
    else if (ab || ba) oneWay = true;
    for (const edge of [ab, ba])
      if (edge) {
        kinds.add(edge.health.kind);
        widths.add(accessLevel(edge.link.access));
      }
  }
  const swatch = (children: ReactNode) => (
    <svg aria-hidden viewBox="0 0 28 8" className="h-2 w-7 shrink-0 overflow-visible">
      {children}
    </svg>
  );
  return (
    <ul className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-border/60 px-3 py-2 text-2xs text-muted-foreground sm:px-4">
      {oneWay ? (
        <li className="flex items-center gap-1.5">
          {swatch(
            <>
              <path d="M0 4H22" stroke="currentColor" strokeWidth={1.5} />
              <polygon points="28,4 22,0.5 22,7.5" fill="currentColor" />
            </>,
          )}
          {gt`Links to`}
        </li>
      ) : null}
      {bothWays ? (
        <li className="flex items-center gap-1.5">
          {swatch(
            <>
              <path d="M6 4H22" stroke="currentColor" strokeWidth={1.5} />
              <polygon points="28,4 22,0.5 22,7.5" fill="currentColor" />
              <polygon points="0,4 6,0.5 6,7.5" fill="currentColor" />
            </>,
          )}
          {gt`Linked both ways`}
        </li>
      ) : null}
      {widths.size > 1 ? (
        <li className="flex items-center gap-1.5">
          {swatch(<path d="M0 4H28" stroke="currentColor" strokeWidth={2.5} />)}
          {gt`Heavier: more access`}
        </li>
      ) : null}
      {kinds.has("slow") ? (
        <li className="flex items-center gap-1.5 text-warning">
          {swatch(
            <path d="M0 4H28" stroke="currentColor" strokeWidth={1.5} strokeDasharray="2 3" />,
          )}
          {gt`Slow to answer`}
        </li>
      ) : null}
      {kinds.has("failing") ? (
        <li className="flex items-center gap-1.5 text-destructive">
          {swatch(
            <path
              d="M0 4H28"
              stroke="currentColor"
              strokeWidth={1.5}
              strokeDasharray={healthDash({ kind: "failing", detail: "" })}
            />,
          )}
          {healthLabel({ kind: "failing", detail: "" }, gt)}
        </li>
      ) : null}
      {kinds.has("expired") ? (
        <li className="flex items-center gap-1.5 text-destructive">
          {swatch(
            <path
              d="M0 4H28"
              stroke="currentColor"
              strokeWidth={1.5}
              strokeDasharray={healthDash({ kind: "expired" })}
            />,
          )}
          {healthLabel({ kind: "expired" }, gt)}
        </li>
      ) : null}
      {kinds.has("unreachable") ? (
        <li className="flex items-center gap-1.5">
          {swatch(
            <path d="M0 4H28" stroke="currentColor" strokeWidth={1.5} strokeDasharray="5 4" />,
          )}
          {gt`Not answering`}
        </li>
      ) : null}
    </ul>
  );
}

function DirectionRow({
  from,
  to,
  edge,
  known,
  model,
  onShow,
  onLink,
}: {
  readonly from: HomeMachine;
  readonly to: HomeMachine;
  readonly edge: FleetLinkEdge | null;
  readonly known: boolean;
  readonly model: HomeMapModel;
  readonly onShow: (edge: FleetLinkEdge) => void;
  readonly onLink: ((from: string, to: string) => void) | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const gap = model.gaps.find((entry) => entry.from === from.id && entry.to === to.id);
  const reason =
    gap === undefined ? null : gapReasonText(gap, (id) => model.byId.get(id)?.label ?? "", gt);
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <span className="flex min-w-0 items-center gap-1.5 font-medium text-foreground">
        <span className="truncate">{from.label}</span>
        <ArrowRightIcon
          role="img"
          aria-label={gt({ context: "between two machine names: A links to B" })`links to`}
          className="size-3.5 shrink-0 text-muted-foreground"
        />
        <span className="truncate">{to.label}</span>
      </span>
      {edge !== null ? (
        <>
          <span className="flex items-center gap-1.5 text-foreground/80">
            <AccessMeter access={edge.link.access} className="text-foreground/80" />
            {m(accessConfig[edge.link.access].label)}
          </span>
          <span
            className={cn(
              "flex items-center gap-1.5",
              linkNeedsAttention(edge.health) ? healthTone(edge.health) : "text-muted-foreground",
            )}
          >
            <HealthGlyph health={edge.health} />
            {healthLabel(edge.health, gt)}
          </span>
          <Button size="xs" variant="ghost" onClick={() => onShow(edge)}>
            {gt({ context: "button: show the details of one link" })`Details`}
          </Button>
        </>
      ) : (
        <span className="text-muted-foreground">
          {known
            ? from.role === "worker"
              ? gt`No link. Remote servers only receive links.`
              : gt`No link.`
            : gt`Unknown: this app cannot list the links ${{ label: from.label }} holds.`}
        </span>
      )}
      {(edge === null || edge.health.kind === "expired") &&
      gap !== undefined &&
      onLink !== null &&
      from.role === "home" &&
      to.role === "home" ? (
        reason === null ? (
          <Button size="xs" variant="outline" onClick={() => onLink(from.id, to.id)}>
            {gap.expired
              ? gt({ context: "button: make an expired link again" })`Renew…`
              : gt({ context: "verb, links an environment" })`Link…`}
          </Button>
        ) : (
          <span className="text-muted-foreground">{reason}</span>
        )
      ) : null}
    </li>
  );
}

function ConnectionInspector({
  connection,
  model,
  onShow,
  onLink,
}: {
  readonly connection: HomeConnection;
  readonly model: HomeMapModel;
  readonly onShow: (edge: FleetLinkEdge) => void;
  readonly onLink: (from: string, to: string) => void;
}) {
  const a = model.byId.get(connection.a);
  const b = model.byId.get(connection.b);
  if (a === undefined || b === undefined) return null;
  return (
    <ul className="space-y-1.5">
      <DirectionRow
        from={a}
        to={b}
        edge={connection.ab}
        known={connection.abKnown}
        model={model}
        onShow={onShow}
        onLink={onLink}
      />
      <DirectionRow
        from={b}
        to={a}
        edge={connection.ba}
        known={connection.baKnown}
        model={model}
        onShow={onShow}
        onLink={onLink}
      />
    </ul>
  );
}

function MachineInspector({
  machine,
  model,
  connect,
  onLink,
  onSetHome,
  onConnect,
  onAddWithCode,
}: {
  readonly machine: HomeMachine;
  readonly model: HomeMapModel;
  readonly connect: DirectConnectState | null;
  readonly onLink: (from: string, to: string) => void;
  readonly onSetHome: ((environmentId: EnvironmentId, home: boolean) => void) | null;
  readonly onConnect: (machine: HomeMachine) => void;
  readonly onAddWithCode: (machine: HomeMachine) => void;
}) {
  const gt = useGT();
  const labelOf = (id: string) => model.byId.get(id)?.label ?? "";
  const gapsOut = model.gaps.filter((gap) => gap.from === machine.id);
  const gapsIn = model.gaps.filter((gap) => gap.to === machine.id);
  const via = directPairingVia(model, machine.id);
  const fallbacks = fallbackText(machine, gt);
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <Badge size="sm" variant={machine.role === "home" ? "info" : "outline"}>
          {machine.role === "home" ? <HouseIcon aria-hidden className="size-3" /> : null}
          {roleText(machine, gt)}
        </Badge>
        {machine.thisDevice ? (
          <Badge size="sm" variant="secondary">
            {gt`This device`}
          </Badge>
        ) : null}
        {onSetHome !== null ? (
          <Button
            size="xs"
            variant="ghost"
            onClick={() => onSetHome(machine.environmentId, machine.role !== "home")}
          >
            {machine.role === "home" ? gt`Make it a remote server` : gt`Use as your machine`}
          </Button>
        ) : null}
      </div>
      {machine.role === "worker" ? (
        <p className="text-muted-foreground">
          {gt`Remote servers only receive links and sign-ins. Your machines start agent links and share sign-ins.`}
        </p>
      ) : null}
      {machine.node === null ? (
        <p className="text-warning">
          {gt`Chosen as your machine, but this app has no entry for it and no link it can read names it.`}
        </p>
      ) : null}
      {fallbacks !== null ? (
        <p className="text-muted-foreground">
          {gt`This app's connection works. The saved routes are listed below.`} {fallbacks}
        </p>
      ) : null}
      {machine.node?.kind === "target" && connect?.phase !== "unreachable" ? (
        <p className="text-muted-foreground">
          {via !== null
            ? gt`Connect pairs this app with ${{ label: machine.label }} through ${{ via: via.viaLabel }}'s full-access link, after checking it answers as that machine. Nothing changes on the link itself.`
            : gt`No full-access link that answers can pair this app with ${{ label: machine.label }}. Add it with a pairing code from that machine: Settings → Sharing & access → Authorized clients → Create link.`}
          {via !== null && connect?.phase !== "connecting" ? (
            <>
              {" "}
              <Button size="xs" variant="outline" onClick={() => onConnect(machine)}>
                {gt({
                  context: "button: pair this app with a machine known only through a link",
                })`Connect`}
              </Button>
            </>
          ) : null}
        </p>
      ) : null}
      {connect?.phase === "unreachable" ? (
        <p role="status" className="flex flex-wrap items-center gap-2 text-warning">
          <span>
            {gt`This device could not reach ${{ label: connect.label }} at its linked addresses. Add it with a pairing code at an address this device can reach.`}
          </span>
          <Button size="xs" variant="outline" onClick={() => onAddWithCode(machine)}>
            <PlusIcon aria-hidden className="size-3" />
            {gt({ context: "button: add a machine to this app with a pairing code" })`Add…`}
          </Button>
        </p>
      ) : null}
      {machine.role === "home" && machine.links !== "loaded" && machine.node !== null ? (
        <p className="text-muted-foreground">
          {gt`This app cannot list the links ${{ label: machine.label }} holds right now, so lines from it may be missing.`}
        </p>
      ) : null}
      {gapsOut.length + gapsIn.length > 0 ? (
        <ul className="space-y-1.5">
          {[...gapsOut, ...gapsIn].map((gap) => {
            const reason = gapReasonText(gap, labelOf, gt);
            return (
              <li
                key={`${gap.from}>${gap.to}`}
                className="flex flex-wrap items-center gap-x-3 gap-y-1"
              >
                <span className="text-foreground">
                  {gap.expired
                    ? gt`${{ from: labelOf(gap.from) }}'s link to ${{ to: labelOf(gap.to) }} has expired.`
                    : gt`${{ from: labelOf(gap.from) }} does not link to ${{ to: labelOf(gap.to) }}.`}
                </span>
                {reason === null ? (
                  <Button size="xs" variant="outline" onClick={() => onLink(gap.from, gap.to)}>
                    {gap.expired
                      ? gt({ context: "button: make an expired link again" })`Renew…`
                      : gt({ context: "verb, links an environment" })`Link…`}
                  </Button>
                ) : (
                  <span className="text-muted-foreground">{reason}</span>
                )}
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}

function HiddenWorkers({
  model,
  hidden,
  onFocus,
}: {
  readonly model: HomeMapModel;
  readonly hidden: ReadonlyArray<string>;
  readonly onFocus: (focus: HomeFocus) => void;
}) {
  const gt = useGT();
  return (
    <ul className="-mx-1.5 max-h-60 overflow-y-auto">
      {hidden.map((id) => {
        const worker = model.byId.get(id);
        if (worker === undefined) return null;
        const health = worstHealth(worker.in);
        return (
          <li key={id}>
            <button
              type="button"
              className="grid w-full cursor-pointer grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 rounded-md px-1.5 py-1 text-left outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              onClick={() => onFocus({ kind: "node", id })}
            >
              <span className="truncate font-medium text-foreground">{worker.label}</span>
              <span
                className={cn(
                  "flex items-center gap-1.5",
                  health !== null && linkNeedsAttention(health)
                    ? healthTone(health)
                    : "text-muted-foreground",
                )}
              >
                {health === null ? null : <HealthGlyph health={health} />}
                {agentsText(worker, gt)}
              </span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

/**
 * The trusted pairing a linked thread uses to connect in place: the machine holding a full-access
 * link asks the linked one for a pairing credential for this client, which never carries more
 * than the client's own scopes there, and this client pairs only at an address that answers as
 * that machine. Anything else falls back to the add-environment flow and a code the user brings.
 */
function useDirectConnect(onManual: (prefill: AddEnvironmentPrefill) => void) {
  const registry = useContext(RegistryContext);
  const quiet = { reportFailure: false, reportDefect: false } as const;
  const requestPairing = useAtomCommand(peerLinkEnvironment.pairClient, quiet);
  const reaches = useAtomCommand(reachesEnvironment, quiet);
  const pair = useAtomCommand(connectPairing, quiet);
  const [states, setStates] = useState<ReadonlyMap<string, DirectConnectState>>(new Map());
  const setState = (id: string, state: DirectConnectState | null) =>
    setStates((current) => {
      const next = new Map(current);
      if (state === null) next.delete(id);
      else next.set(id, state);
      return next;
    });
  const connect = async (
    machine: Pick<HomeMachine, "id" | "label" | "environmentId">,
    viaEnvironmentId: EnvironmentId | null,
  ) => {
    if (states.get(machine.id)?.phase === "connecting") return;
    setState(machine.id, { phase: "connecting" });
    const { environmentId } = machine;
    // Read when asked: the permission follows the session, which can change while the map is open.
    const mayPair =
      viaEnvironmentId !== null &&
      registry.get(peerLinkEnvironment.pairClient.permissionAtom(viaEnvironmentId));
    const outcome = await connectLinkedEnvironment({
      label: machine.label,
      requestPairing: async () => {
        if (!mayPair || viaEnvironmentId === null) return null;
        const result = await requestPairing({
          environmentId: viaEnvironmentId,
          input: { environmentId },
        });
        return result._tag === "Success" ? result.value : null;
      },
      reaches: async (host) => {
        const result = await reaches({ host, environmentId });
        return result._tag === "Success" && result.value;
      },
      pair: async ({ host, pairingCode }) => {
        const result = await pair({ host, pairingCode, expectedEnvironmentId: environmentId });
        return result._tag === "Success";
      },
    });
    if (outcome.type === "connected") {
      setState(machine.id, null);
      return;
    }
    if (outcome.type === "unreachable") {
      setState(machine.id, { phase: "unreachable", label: outcome.label });
      return;
    }
    setState(machine.id, null);
    onManual({ environmentId, label: outcome.label, host: outcome.host });
  };
  return { states, connect };
}

export function ConnectLinkedMachineAction({
  environmentId,
  label,
  viaEnvironmentId,
  disabled,
  onManual,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly viaEnvironmentId: EnvironmentId;
  readonly disabled: boolean;
  readonly onManual: (prefill: AddEnvironmentPrefill) => void;
}) {
  const gt = useGT();
  const { states, connect } = useDirectConnect(onManual);
  const state = states.get(environmentId);
  if (state?.phase === "unreachable") {
    return (
      <Button
        size="xs"
        variant="outline"
        disabled={disabled}
        onClick={() => onManual({ environmentId, label, host: null })}
      >
        {gt`Add`}
      </Button>
    );
  }
  return (
    <Button
      size="xs"
      variant="outline"
      disabled={disabled || state?.phase === "connecting"}
      onClick={() => void connect({ id: environmentId, environmentId, label }, viaEnvironmentId)}
    >
      {state?.phase === "connecting"
        ? gt`Connecting…`
        : gt({
            context: "button: pair this app with a machine known only through a link",
          })`Connect`}
    </Button>
  );
}

interface LinkRequest {
  readonly serial: number;
  readonly environmentId: EnvironmentId;
  readonly prefill: LinkEnvironmentPrefill;
  readonly reconnect?: PeerLinkSummary;
  readonly open: boolean;
}

/**
 * Connections' home map: the chosen home machines in one row, the workers below, every link
 * this app can read between them, and the details of whatever is in focus. It offers links only
 * between home machines, so a worker is never asked to link back.
 */
export function EnvironmentsHomeMap(
  props: Pick<FleetDetailsProps, "renderSavedEnvironment" | "onAddEnvironment"> & {
    readonly homeEnvironmentIds: ReadonlyArray<EnvironmentId>;
    readonly footerId?: string | undefined;
    /** Changes one machine's place, or null where the setting cannot be saved from here. */
    readonly onSetHome: ((environmentId: EnvironmentId, home: boolean) => void) | null;
  },
) {
  const gt = useGT();
  const { graph, environments } = useFleetGraph();
  const [focus, setFocus] = useState<HomeFocus | null>(null);
  // Which of a connection's two links the details show.
  const [detailEdgeId, setDetailEdgeId] = useState<string | null>(null);
  const [linkRequest, setLinkRequest] = useState<LinkRequest | null>(null);
  const { states, connect } = useDirectConnect(props.onAddEnvironment);
  const model = buildHomeMap(graph, props.homeEnvironmentIds);
  // A focus whose machine or line left the map goes with it.
  const present =
    focus === null
      ? null
      : focus.kind === "node"
        ? model.byId.has(focus.id)
          ? focus
          : null
        : focus.kind === "connection"
          ? model.connections.some((connection) => connection.id === focus.id)
            ? focus
            : null
          : model.workers.length > 0
            ? focus
            : null;
  const connection =
    present?.kind === "connection"
      ? (model.connections.find((entry) => entry.id === present.id) ?? null)
      : null;
  const select = (next: HomeFocus | null) => {
    setFocus(next);
    setDetailEdgeId(null);
  };
  const detailsSelection: FleetFocus | null =
    present === null || present.kind === "more"
      ? null
      : present.kind === "node"
        ? { kind: "node", id: present.id }
        : connection === null
          ? null
          : {
              kind: "edge",
              id:
                [connection.ab, connection.ba].find((edge) => edge?.id === detailEdgeId)?.id ??
                connection.ab?.id ??
                connection.ba?.id ??
                "",
            };
  /** Only between home machines: the map never opens a link toward or from a worker. */
  const requestLink = (sourceId: string, targetId: string) => {
    if (!homeMapMayLinkFrom(model, sourceId)) return;
    if (model.byId.get(targetId)?.role !== "home") return;
    const offer = fleetLinkOffer(graph, sourceId, targetId);
    if (offer.kind !== "link") return;
    setLinkRequest((current) => ({
      serial: (current?.serial ?? 0) + 1,
      environmentId: offer.sourceEnvironmentId,
      prefill: linkDialogPrefill(offer),
      ...(offer?.reconnect ? { reconnect: offer.reconnect } : {}),
      open: true,
    }));
  };
  const focusMachine = present?.kind === "node" ? model.byId.get(present.id) : undefined;
  const allWorkers = model.workers.map((worker) => worker.id);
  const addWithCode = (machine: HomeMachine) =>
    props.onAddEnvironment({
      environmentId: machine.environmentId,
      label: machine.label,
      host: machine.node?.kind === "target" ? machine.node.address : null,
    });
  return (
    <>
      <div role="group" aria-label={gt`Machine map`} className="text-xs">
        <HomeMapStatus model={model} onFocus={select} />
        <HomeMapCanvas
          model={model}
          environments={environments}
          focus={present}
          onFocus={select}
          connectStates={states}
          onConnect={(machine) =>
            void connect(machine, directPairingVia(model, machine.id)?.viaEnvironmentId ?? null)
          }
          onAddWithCode={addWithCode}
        />
        {model.connections.length > 0 ? <HomeMapLegend model={model} /> : null}
      </div>
      <SettingsSearchTarget id={props.footerId}>
        {present !== null ? (
          <div
            className="border-t border-border/60 px-3 py-3 text-xs sm:px-4"
            role="group"
            aria-label={gt`Selected on the machine map`}
          >
            {focusMachine !== undefined ? (
              <MachineInspector
                machine={focusMachine}
                model={model}
                connect={states.get(focusMachine.id) ?? null}
                onLink={requestLink}
                onSetHome={props.onSetHome}
                onConnect={(machine) =>
                  void connect(
                    machine,
                    directPairingVia(model, machine.id)?.viaEnvironmentId ?? null,
                  )
                }
                onAddWithCode={addWithCode}
              />
            ) : connection !== null ? (
              <ConnectionInspector
                connection={connection}
                model={model}
                onShow={(edge) => setDetailEdgeId(edge.id)}
                onLink={requestLink}
              />
            ) : present.kind === "more" ? (
              <MoreWorkers model={model} onFocus={select} workers={allWorkers} />
            ) : null}
          </div>
        ) : null}
        {detailsSelection === null ? null : (
          <FleetDetails
            graph={graph}
            stacks={[]}
            environments={environments}
            selection={detailsSelection}
            found={null}
            onSelect={(next) => {
              if (next === null) return select(null);
              if (next.kind === "node") return select({ kind: "node", id: next.id });
              if (next.kind !== "edge") return;
              const owner = homeConnectionOf(model, next.id);
              if (owner === null) return;
              setFocus({ kind: "connection", id: owner.id });
              setDetailEdgeId(next.id);
            }}
            // Open-ended linking would let the dialog offer a worker a link back: the gaps above
            // name each missing link between home machines instead.
            onLinkFrom={() => {}}
            onLinkBack={(edge) => {
              if (homeMapMayLinkBack(model, edge)) requestLink(edge.to, edge.from);
            }}
            onToggleStack={() => {}}
            renderSavedEnvironment={props.renderSavedEnvironment}
            onAddEnvironment={props.onAddEnvironment}
            mayLinkFrom={() => false}
            mayLinkBack={(edge) => homeMapMayLinkBack(model, edge)}
            renderTargetAction={(node) => {
              const machine = model.byId.get(node.id);
              if (machine === undefined) return null;
              const via = directPairingVia(model, node.id);
              const unreachable = states.get(node.id)?.phase === "unreachable";
              return via === null || unreachable ? (
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() =>
                    props.onAddEnvironment({
                      environmentId: node.environmentId,
                      label: node.label,
                      host: node.address,
                    })
                  }
                >
                  <PlusIcon className="size-3" />
                  {gt`Add environment`}
                </Button>
              ) : (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={states.get(node.id)?.phase === "connecting"}
                  onClick={() => void connect(machine, via.viaEnvironmentId)}
                >
                  <LinkIcon className="size-3" />
                  {states.get(node.id)?.phase === "connecting"
                    ? gt`Connecting…`
                    : gt({
                        context: "button: pair this app with a machine known only through a link",
                      })`Connect`}
                </Button>
              );
            }}
          />
        )}
      </SettingsSearchTarget>
      {linkRequest ? (
        <LinkEnvironmentDialog
          key={linkRequest.serial}
          environmentId={linkRequest.environmentId}
          open={linkRequest.open}
          prefill={linkRequest.prefill}
          {...(linkRequest.reconnect ? { reconnect: linkRequest.reconnect } : {})}
          onOpenChange={(open) =>
            setLinkRequest((current) => (current === null ? null : { ...current, open }))
          }
        />
      ) : null}
    </>
  );
}

/** The workers the map folds into one card, listed in full. */
function MoreWorkers({
  model,
  onFocus,
  workers,
}: {
  readonly model: HomeMapModel;
  readonly onFocus: (focus: HomeFocus) => void;
  readonly workers: ReadonlyArray<string>;
}) {
  const gt = useGT();
  return (
    <div className="space-y-2">
      <p className="text-muted-foreground">
        {gt`Every remote server, in the order the map places them. Select one for its links and controls.`}
      </p>
      <HiddenWorkers model={model} hidden={workers} onFocus={onFocus} />
    </div>
  );
}
