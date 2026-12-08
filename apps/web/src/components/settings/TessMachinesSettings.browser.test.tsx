import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import "~/index.css";

import { render } from "../../../test/render";
import { TessMachinesSettings } from "./TessMachinesSettings";

it("marks move and failover as not ready while keeping machine controls usable", async () => {
  const hosts = [
    { hostId: "local", label: "Workstation", kind: "desktop", reachable: true, capabilities: {} },
    {
      hostId: "remote",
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
  const status = { localHostId: "local", activeHostId: "local", pin: { hostId: null } };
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
        return Response.json({ available: false, nodes: [] });
      case "audit":
        return Response.json({ entries: [] });
      default:
        return Response.json({});
    }
  });

  await using screen = await render(<TessMachinesSettings />);
  const move = screen.getByRole("button", { name: "Move here", exact: true });
  const automaticMove = screen.getByRole("switch", {
    name: "Move away from busy computers automatically",
  });
  const failover = screen.getByRole("combobox", { name: "Always-on machine" });
  const approve = screen.getByRole("button", { name: "Approve and set up" });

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
});
