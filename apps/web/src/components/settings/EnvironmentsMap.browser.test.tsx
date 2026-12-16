import { EnvironmentId, type PeerLinkSummary } from "@t3tools/contracts";
import { PrimaryConnectionTarget } from "@t3tools/client-runtime/connection";
import * as DateTime from "effect/DateTime";
import { Option } from "effect";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { useState } from "react";
import { FleetCanvas } from "./EnvironmentsMap";
import { FleetDetails } from "./EnvironmentsMapDetails";
import {
  buildFleetGraph,
  type FleetEnvironmentInput,
  type FleetFocus,
  fleetEnvironmentNodeId,
  fleetStacks,
} from "./environmentsMap.logic";

vi.mock("../chat/GlobalVoiceInputIndicator", () => ({ GlobalVoiceInputIndicator: () => null }));
// One linked machine on the map, so a search can reach a node that is not this browser.
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: () => ({
    isReady: true,
    networkStatus: "online" as const,
    environments: [
      {
        environmentId: EnvironmentId.make("desk"),
        label: "Desk",
        displayUrl: "http://localhost:12345",
        relayManaged: false,
        pinned: false,
        entry: {
          target: new PrimaryConnectionTarget({
            environmentId: EnvironmentId.make("desk"),
            label: "Desk",
            httpBaseUrl: "http://localhost:12345",
            wsBaseUrl: "ws://localhost:12345/ws",
          }),
          profile: Option.none(),
          enabled: true,
        },
        connection: { phase: "connected", error: null, traceId: null },
        refusedRouteIds: [],
        serverConfig: null,
      },
    ],
    presentationById: new Map(),
  }),
}));

const linkedAt = DateTime.makeUnsafe("2026-11-19T12:00:00.000Z");
const hubLinks: ReadonlyArray<PeerLinkSummary> = Array.from({ length: 10 }, (_, index) => ({
  environmentId: EnvironmentId.make(`vm-${index + 1}`),
  label: `vm-${index + 1}`,
  urls: [],
  access: "approval-required",
  linkedAt,
  expiresAt: DateTime.makeUnsafe("2027-01-01T00:00:00.000Z"),
  lastReachedAt: null,
  lastError: null,
  status: "reachable",
}));
const hub: FleetEnvironmentInput = {
  environmentId: EnvironmentId.make("hub"),
  label: "hub",
  machine: "server",
  phase: "connected",
  enabled: true,
  routes: [],
  activeRouteId: null,
  refusedRouteIds: [],
  offersLinks: true,
  canWriteAccess: true,
  hasLinkAddress: true,
  outgoing: { state: "loaded", links: hubLinks },
};

describe("EnvironmentsMap", () => {
  it("adds a machine known only through a link as that machine, at its address", async () => {
    const vm = EnvironmentId.make("vm-1");
    const graph = buildFleetGraph({
      clientLabel: "This browser",
      environments: [
        {
          ...hub,
          outgoing: {
            state: "loaded",
            links: [{ ...hubLinks[0]!, urls: ["https://vm.example.ts.net"] }],
          },
        },
      ],
      now: linkedAt,
    });
    const onAddEnvironment = vi.fn();
    await using _screen = await render(
      <FleetDetails
        graph={graph}
        stacks={fleetStacks(graph, new Set())}
        environments={[]}
        selection={{ kind: "node", id: fleetEnvironmentNodeId(vm) }}
        found={null}
        onSelect={() => {}}
        onLinkFrom={() => {}}
        onLinkBack={() => {}}
        onToggleStack={() => {}}
        renderSavedEnvironment={() => null}
        onAddEnvironment={onAddEnvironment}
      />,
    );

    await page.getByRole("button", { name: "Add environment" }).click();

    // The pairing code goes only to an address that still answers as this machine.
    expect(onAddEnvironment).toHaveBeenCalledWith({
      environmentId: vm,
      label: "vm-1",
      host: "https://vm.example.ts.net",
    });
  });
});

it("fits the linked-only worker and shows alternate routes on demand", async () => {
  await page.viewport(870, 580);
  const hosts = ["VPS", "Laptop", "Cloud", "Desktop"];
  const graph = buildFleetGraph({
    clientLabel: "This device",
    now: linkedAt,
    environments: hosts.map((label, index) => ({
      ...hub,
      environmentId: EnvironmentId.make(label),
      label,
      machine: index === 1 ? "laptop" : index === 3 ? "desktop" : "cloud",
      phase: index === 2 ? "error" : "connected",
      routes:
        index === 1
          ? [
              { id: "local", kind: "loopback" },
              { id: "alt", kind: "tailnet" },
              { id: "ssh", kind: "ssh" },
            ]
          : [{ id: "main", kind: index === 3 ? "loopback" : "tailnet" }],
      refusedRouteIds: index === 1 ? ["local", "alt"] : [],
      activeRouteId: index === 1 ? "ssh" : index === 2 ? null : "main",
      outgoing: {
        state: "loaded",
        links: (index === 2
          ? []
          : [...hosts.filter((x) => x !== label), ...(index === 1 ? [] : ["Worker"])]
        ).map((name) => ({
          ...hubLinks[0]!,
          environmentId: EnvironmentId.make(name),
          label: name,
          access: "full-access" as const,
        })),
      },
    })),
  });
  function Example() {
    const [selection, onSelect] = useState<FleetFocus | null>(null);
    return (
      <div style={{ width: 840, maxWidth: "100%" }}>
        <FleetCanvas
          graph={graph}
          stacks={[]}
          environments={[]}
          selection={selection}
          selected={new Set()}
          onSelect={onSelect}
          onTick={vi.fn()}
          onLink={vi.fn()}
          onToggleStack={vi.fn()}
          onClearTicked={vi.fn()}
          onLinkSeveral={vi.fn()}
          dropped={null}
          onLinkOne={vi.fn()}
          onDismissDropped={vi.fn()}
          onFind={vi.fn()}
        />
      </div>
    );
  }
  await using screen = await render(<Example />);
  const laptop = page.getByRole("button", { name: /^Laptop,/ });
  await expect.element(laptop).toBeVisible();
  const scene = screen.container.querySelector("[data-fleet-scene]")!;
  const worker = page.getByRole("button", { name: /^Worker,/ });
  await expect.element(worker).toBeVisible();
  expect(worker.element().getBoundingClientRect().right).toBeLessThanOrEqual(
    scene.parentElement!.getBoundingClientRect().right,
  );
  expect(scene.querySelectorAll("path[stroke=transparent]")).toHaveLength(2);
  await laptop.click();
  await expect
    .poll(() => scene.querySelectorAll("path[stroke=transparent]").length)
    .toBeGreaterThan(2);
  await expect.element(page.getByText("Sign-in refused")).toBeVisible();
});

describe("EnvironmentsMap narrow labels", () => {
  it("keeps machine link status and the browser label whole at 768px", async () => {
    await page.viewport(768, 800);
    const graph = buildFleetGraph({
      clientLabel: "This browser",
      now: linkedAt,
      environments: [
        {
          ...hub,
          label: "Desk",
          outgoing: { state: "off" },
        },
      ],
    });
    await using screen = await render(
      <div style={{ width: 480, maxWidth: "100%" }}>
        <FleetCanvas
          graph={graph}
          stacks={[]}
          environments={[]}
          selection={null}
          selected={new Set()}
          onSelect={vi.fn()}
          onTick={vi.fn()}
          onLink={vi.fn()}
          onToggleStack={vi.fn()}
          onClearTicked={vi.fn()}
          onLinkSeveral={vi.fn()}
          dropped={null}
          onLinkOne={vi.fn()}
          onDismissDropped={vi.fn()}
          onFind={vi.fn()}
        />
      </div>,
    );

    const clientLabel = screen.getByText("This browser");
    await expect.element(clientLabel).toBeVisible();
    expect(clientLabel.element().scrollWidth).toBeLessThanOrEqual(
      clientLabel.element().clientWidth,
    );

    const status = screen.getByText("Links off");
    await expect.element(status).toBeVisible();
    expect(status.element().scrollWidth).toBeLessThanOrEqual(status.element().clientWidth);
  });

  it("links the unlinked-machine Labs guidance to the machine's Labs settings", async () => {
    const graph = buildFleetGraph({
      clientLabel: "This browser",
      now: linkedAt,
      environments: [
        {
          ...hub,
          label: "Desk",
          outgoing: { state: "off" },
        },
      ],
    });
    await using screen = await render(
      <FleetDetails
        graph={graph}
        stacks={fleetStacks(graph, new Set())}
        environments={[]}
        selection={{ kind: "node", id: fleetEnvironmentNodeId(EnvironmentId.make("hub")) }}
        found={null}
        onSelect={() => {}}
        onLinkFrom={() => {}}
        onLinkBack={() => {}}
        onToggleStack={() => {}}
        renderSavedEnvironment={() => null}
        onAddEnvironment={() => {}}
      />,
    );

    await expect
      .element(
        screen.getByText("To link from Desk, turn on Linked environments in its Labs settings."),
      )
      .toBeVisible();
    const link = screen.getByRole("link", { name: "Open Labs settings" });
    await expect.element(link).toBeVisible();
    const href = link.element().getAttribute("href") ?? "";
    expect(href).toContain("/settings/labs");
    expect(href).toContain("machine=hub");
    expect(href).toContain("#linked-environments-beta");
  });
});
