import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult, AtomRegistry } from "effect/reactivity";
import { environmentCatalog } from "../../connection/catalog";
import { environmentPresentations } from "../../state/presentation";
import { studio } from "../desk/experiment";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import "~/index.css";

import { render } from "../../../test/render";
import { TessMachinesSettings } from "./TessMachinesSettings";

it.each(studio ? [false, true] : [false])(
  "keeps machine controls usable and discovery separate (Tailscale connected: %s)",
  async (connected) => {
    const hosts = [
      { hostId: "local", label: "Workstation", kind: "desktop", reachable: true, capabilities: {} },
      ...(studio
        ? [
            {
              hostId: "worker",
              environmentId: "worker",
              label: "Render worker",
              kind: "server",
              reachable: false,
              capabilities: {},
            },
          ]
        : []),
      {
        hostId: "remote",
        tailscaleNodeId: "paired",
        label: "Always-on server",
        kind: "server",
        reachable: true,
        capabilities: {},
        machineSetup: {
          approved: true,
          installed: true,
          versionCompatible: true,
          homeCreated: true,
          state: "ready",
          models: [],
          ttsTiers: [],
          steps: [],
        },
      },
    ];
    const status = {
      localHostId: "local",
      activeHostId: "local",
      pin: { hostId: null },
      policy: { autoMoveEnabled: true, failoverHostId: studio ? "retired" : null },
    };
    const requests: Array<{ path: string; body: unknown }> = [];
    const fetch = globalThis.fetch;
    using _network = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input, window.location.href);
      const path = url.pathname.replace(/^\/api\/tess\/entity\//, "");
      if (path === url.pathname) return fetch(input, init);
      if (init?.method === "POST") {
        requests.push({ path, body: await new Request(url, init).json() });
        return Response.json({});
      }
      switch (path) {
        case "status":
          return Response.json(status);
        case "hosts":
          return Response.json({ hosts });
        case "tailscale":
          return Response.json({
            available: connected,
            nodes: connected
              ? [
                  {
                    nodeId: "paired",
                    hostName: "Already paired",
                    online: true,
                    platform: "linux",
                    addresses: [],
                  },
                  {
                    nodeId: "new",
                    hostName: "New computer",
                    online: true,
                    platform: "linux",
                    addresses: [],
                  },
                ]
              : [],
          });
        case "audit":
          return Response.json({ entries: [] });
        default:
          return Response.json({});
      }
    });

    const registry = AtomRegistry.make({
      initialValues: [
        [
          environmentCatalog.catalogAtom,
          AsyncResult.success({ isReady: true, entries: new Map() }),
          { skipInitialRun: true },
        ],
        [
          environmentPresentations.presentationsAtom,
          new Map([
            [
              EnvironmentId.make("worker"),
              {
                connection: { phase: "connected" },
                entry: {
                  target: {
                    _tag: "PrimaryConnectionTarget",
                    label: "Render worker",
                    httpBaseUrl: "http://localhost",
                  },
                },
              },
            ],
          ]),
        ],
      ],
    });
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <TessMachinesSettings />
      </RegistryContext.Provider>,
    );
    const move = screen.getByRole("button", { name: "Move here", exact: true });
    const automaticMove = screen.getByRole(studio ? "switch" : "checkbox", {
      name: /Move away from heavily loaded/,
    });
    const failover = screen.getByRole("combobox", {
      name: studio ? "Backup machine" : "Always-on failover box",
    });
    const approve = screen.getByRole("button", { name: "Approve and set up" });

    if (studio) {
      await expect.element(screen.getByText("App connected · Hosting unavailable")).toBeVisible();
      await expect
        .element(screen.getByRole("link", { name: "Check links" }))
        .toHaveAttribute("href", "/settings/connections#remote-environments");
      const policy = screen
        .getByText("Automatic moves and backup machine", { exact: false })
        .first();
      await expect.element(policy).toBeVisible();
      expect(automaticMove.query()).toBeNull();
      expect(failover.query()).toBeNull();
      await expect
        .element(screen.getByRole("heading", { name: "Machines Tess can use" }))
        .toBeVisible();
      await expect.element(screen.getByText("Ready for Tess")).toBeVisible();
      if (connected) {
        const choose = screen.getByRole("button", { name: "Show computers (1)" });
        await expect.element(choose).toBeVisible();
        await expect.element(screen.getByText("New computer")).not.toBeVisible();
        await choose.click();
        await expect.element(screen.getByText("New computer")).toBeVisible();
        await expect.element(screen.getByText("Already paired")).not.toBeInTheDocument();
        await screen.getByRole("button", { name: "Hide computers" }).click();
        await expect.element(screen.getByText("New computer")).not.toBeVisible();
      } else {
        await expect.element(screen.getByText("Tailscale · Unavailable")).toBeVisible();
      }
      await expect
        .element(screen.getByText("No other computers are on your tailnet."))
        .not.toBeInTheDocument();
      await expect
        .element(screen.getByText("Compatible", { exact: false }).first())
        .not.toBeVisible();
      const shutdown = screen.getByRole("switch", { name: "Delay shutdown while Tess is active" });
      await expect.element(shutdown).toBeEnabled();
      await shutdown.click();
      if (connected) {
        document.getElementById("tess-machines-backup")?.focus();
      } else {
        await policy.click();
      }
      await expect.element(automaticMove).toBeEnabled();
      await expect.element(automaticMove).toBeChecked();
      await automaticMove.click();
      await expect.element(failover).toBeEnabled();
      await expect.element(failover).toHaveValue("retired");
      await userEvent.selectOptions(failover, "");
      await expect.element(approve).toBeEnabled();
      await screen.getByText("Details", { exact: true }).last().click();
      await expect.element(move).toBeEnabled();
      await move.click();
      await expect.element(approve).toBeEnabled();
      await approve.click();
      await vi.waitFor(() =>
        expect(requests).toEqual([
          { path: "policy", body: { shutdownGuardEnabled: false } },
          { path: "policy", body: { autoMoveEnabled: false } },
          { path: "policy", body: { failoverHostId: null } },
          { path: "move", body: { targetHostId: "remote" } },
          { path: "host/approve", body: { hostId: "local" } },
        ]),
      );
      return;
    }
    await expect.element(screen.getByText("Not ready yet", { exact: true }).first()).toBeVisible();
    await expect.element(move).toHaveAccessibleDescription("Not ready yet");
    await expect.element(automaticMove).toHaveAccessibleDescription("Not ready yet");
    await expect.element(failover).toHaveAccessibleDescription("Not ready yet");
    await expect.element(approve).not.toHaveAttribute("aria-describedby");

    await move.click();
    await expect.element(automaticMove).toBeEnabled();
    await automaticMove.click();
    await expect.element(failover).toBeEnabled();
    await userEvent.selectOptions(failover, "remote");
    await expect.element(approve).toBeEnabled();
    await approve.click();
    await vi.waitFor(() =>
      expect(requests).toEqual([
        { path: "move", body: { targetHostId: "remote" } },
        { path: "policy", body: { autoMoveEnabled: false } },
        { path: "policy", body: { failoverHostId: "remote" } },
        { path: "host/approve", body: { hostId: "local" } },
      ]),
    );
  },
);
