import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Link,
  Outlet,
  RouterProvider,
  useLocation,
} from "@tanstack/react-router";
import { expect, it } from "vite-plus/test";
import { render } from "../../../test/render";
import { SettingsBreadcrumb } from "../settings/SettingsBreadcrumb";
import { useRenderedSettingsPathname } from "../settings/useRenderedSettingsPathname";
import { DeskSettings } from "./DeskSettings";
import { studio } from "./experiment";

function SettingsFrame() {
  const pathname = useRenderedSettingsPathname();
  const pending = useLocation({ select: (location) => location.pathname !== pathname });
  return (
    <>
      <Link to="/settings/voice">Open voice</Link>
      <Link to="/settings/tess" hash="tess-memory">
        Open memory
      </Link>
      {pending && <span>Loading page</span>}
      <SettingsBreadcrumb pathname={pathname} />
      <Outlet />
    </>
  );
}

it.runIf(studio)(
  "keeps the open Tess section, breadcrumb and focus while the next page loads",
  async () => {
    const loading = Promise.withResolvers<void>();
    const root = createRootRoute({ component: SettingsFrame });
    const tess = createRoute({
      getParentRoute: () => root,
      path: "/settings/tess",
      component: DeskSettings,
    });
    const voice = createRoute({
      getParentRoute: () => root,
      path: "/settings/voice",
      loader: () => loading.promise,
      component: () => <h1>Voice options</h1>,
    });
    const router = createRouter({
      routeTree: root.addChildren([tess, voice]),
      history: createMemoryHistory({ initialEntries: ["/settings/tess"] }),
      disableGlobalCatchBoundary: true,
    });
    await using screen = await render(<RouterProvider router={router} />, { router: false });
    if (studio) {
      await expect
        .element(screen.getByRole("button", { name: /^Space coordinators/ }))
        .toBeDisabled();
      await expect
        .element(screen.getByRole("button", { name: /^Project instructions/ }))
        .toBeDisabled();
    }
    const memory = screen.getByRole("button", { name: /^Saved memories/ });
    const heading = screen.getByRole("heading", { name: "Saved memories", level: 1 });
    const back = screen.getByRole("button", { name: "Tess settings" });
    await memory.click();
    await expect.element(heading).toHaveFocus();
    await back.click();
    await expect.element(memory).toHaveFocus();
    await memory.click();
    await expect.element(heading).toHaveFocus();
    const next = screen.getByRole("link", { name: "Open voice" });
    try {
      await next.click();
      await expect.element(screen.getByText("Loading page")).toBeInTheDocument();
      expect(memory.query()).toBeNull();
      expect(heading.query()).not.toBeNull();
      expect(back.query()).not.toBeNull();
      expect(document.activeElement).toBe(next.element());
    } finally {
      loading.resolve();
    }
    await expect.element(screen.getByRole("heading", { name: "Voice options" })).toBeVisible();
    await screen.getByRole("link", { name: "Open memory" }).click();
    await expect.element(heading).toHaveFocus();
    await back.click();
    await expect.element(memory).toHaveFocus();
  },
);
