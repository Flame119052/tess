import { EnvironmentId, type PeerLinkSummary } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { HomeMapCanvas, HomeMapLegend } from "./EnvironmentsHomeMap";
import {
  buildFleetGraph,
  type FleetEnvironmentInput,
  fleetEnvironmentNodeId,
} from "./environmentsMap.logic";
import { buildHomeMap } from "./environmentsHomeMap.logic";

const now = DateTime.makeUnsafe("2026-12-12T12:00:00.000Z");
const link = (target: string, access: PeerLinkSummary["access"]): PeerLinkSummary => ({
  environmentId: EnvironmentId.make(target),
  label: target,
  urls: [`https://${target}.example.ts.net`],
  access,
  linkedAt: now,
  expiresAt: DateTime.makeUnsafe("2027-06-01T00:00:00.000Z"),
  lastReachedAt: null,
  lastError: null,
  status: "reachable",
});
const home = (label: string, links: ReadonlyArray<PeerLinkSummary>): FleetEnvironmentInput => ({
  environmentId: EnvironmentId.make(label),
  label,
  machine: "desktop",
  phase: "connected",
  enabled: true,
  routes: [{ id: "tailnet", kind: "tailnet" }],
  activeRouteId: "tailnet",
  refusedRouteIds: [],
  offersLinks: true,
  canWriteAccess: true,
  hasLinkAddress: true,
  outgoing: { state: "loaded", links },
});

it("pairs a linked-only worker through a full-access link, else asks for a code", async () => {
  await page.viewport(900, 600);
  const graph = buildFleetGraph({
    clientLabel: "This device",
    now,
    environments: [
      home("Desktop", [link("Laptop", "full-access"), link("cloud", "full-access")]),
      home("Laptop", [link("Desktop", "full-access"), link("sandbox", "approval-required")]),
    ],
  });
  const model = buildHomeMap(graph, [EnvironmentId.make("Desktop"), EnvironmentId.make("Laptop")]);
  const onConnect = vi.fn();
  const onAddWithCode = vi.fn();
  await using _screen = await render(
    <HomeMapCanvas
      model={model}
      environments={[]}
      focus={null}
      onFocus={() => {}}
      connectStates={new Map()}
      onConnect={onConnect}
      onAddWithCode={onAddWithCode}
      width={860}
    />,
  );

  await expect.element(page.getByRole("button", { name: /^Desktop, Your machine/ })).toBeVisible();
  await page.getByRole("button", { name: "Connect", exact: true }).click();
  expect(onConnect).toHaveBeenCalledWith(expect.objectContaining({ label: "cloud" }));
  // Below full access the link may not hand this app a pairing: the code flow, never a reverse link.
  await page.getByRole("button", { name: "Add…", exact: true }).click();
  expect(onAddWithCode).toHaveBeenCalledWith(expect.objectContaining({ label: "sandbox" }));
  expect(onConnect).toHaveBeenCalledTimes(1);
});

it("switches a direct pairing that cannot be reached to the pairing-code flow", async () => {
  await page.viewport(900, 600);
  const cloud = EnvironmentId.make("cloud");
  const graph = buildFleetGraph({
    clientLabel: "This device",
    now,
    environments: [home("Desktop", [link("cloud", "full-access")])],
  });
  const model = buildHomeMap(graph, [EnvironmentId.make("Desktop")]);
  const onConnect = vi.fn();
  const onAddWithCode = vi.fn();
  await using _screen = await render(
    <HomeMapCanvas
      model={model}
      environments={[]}
      focus={null}
      onFocus={() => {}}
      connectStates={
        new Map([[fleetEnvironmentNodeId(cloud), { phase: "unreachable", label: "cloud" }]])
      }
      onConnect={onConnect}
      onAddWithCode={onAddWithCode}
      width={860}
    />,
  );

  await expect.element(page.getByText("Unreachable from this device")).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Connect", exact: true }))
    .not.toBeInTheDocument();
  await page.getByRole("button", { name: "Add…", exact: true }).click();
  expect(onAddWithCode).toHaveBeenCalledWith(expect.objectContaining({ label: "cloud" }));
  expect(onConnect).not.toHaveBeenCalled();
});

it("explains only the directions, weights and problems present on the home map", async () => {
  const map = (both: boolean) =>
    buildHomeMap(
      buildFleetGraph({
        clientLabel: "This device",
        now,
        environments: [
          home("Desktop", [link("Laptop", "full-access")]),
          home(
            "Laptop",
            both ? [{ ...link("Desktop", "approval-required"), status: "expired" }] : [],
          ),
        ],
      }),
      [EnvironmentId.make("Desktop"), EnvironmentId.make("Laptop")],
    );
  await using screen = await render(<HomeMapLegend model={map(false)} />);
  expect(screen.container.textContent).toBe("Links to");
  await screen.rerender(<HomeMapLegend model={map(true)} />);
  expect(screen.container.textContent).toContain("Linked both ways");
  expect(screen.container.textContent).toContain("Expired");
  expect(screen.container.textContent).toContain("Heavier");
  expect(screen.container.textContent).not.toContain("Failing");
  expect(screen.container.textContent).not.toContain("Links to");
});
