import { studio } from "../desk/experiment";
import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import {
  EnvironmentId,
  TESS_CONNECTOR_CATALOG,
  type TessRuntimeBrainCatalog,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "~/index.css";

import { render } from "../../../test/render";
import { useEnvironmentScope } from "../../state/session";
import { TessRuntimeSettingsSection } from "./TessRuntimeSettingsSection";

vi.mock(import("../../state/session"), { spy: true });

const terraModel = {
  id: "gpt-6.1-terra",
  name: "Terra",
  isDefault: true,
  isCustom: false,
  isLegacy: false,
};
const sweModel = {
  id: "swe-2.1",
  name: "SWE-2.1",
  isDefault: true,
  isCustom: false,
  isLegacy: false,
};
const claudeModel = {
  id: "claude-haiku-5-5",
  name: "Claude Haiku",
  isDefault: true,
  isCustom: false,
  isLegacy: false,
};

const role = (providerInstanceId: string, model: string, inherited: boolean) => ({
  providerMode: "subscription-cli" as const,
  providerInstanceId,
  model,
  inherited,
});

const catalog: TessRuntimeBrainCatalog = {
  brain: {
    providerMode: "subscription-cli",
    providerInstanceId: "claude",
    model: "claude-haiku-5-5",
    automatic: false,
  },
  roleModels: {
    brain: role("claude", "claude-haiku-5-5", false),
    dreaming: role("acpRegistry_codex", "gpt-6.1-terra", false),
    selfImprovementScout: role("acpRegistry_codex", "gpt-6.1-terra", false),
    selfImprovementResearcher: role("acpRegistry_codex", "gpt-6.1-terra", false),
    selfImprovementReviewer: role("acpRegistry_codex", "gpt-6.1-terra", false),
    evalJudge: role("acpRegistry_devin", "swe-2.1", false),
  },
  providers: [
    {
      instanceId: "claude" as TessRuntimeBrainCatalog["providers"][number]["instanceId"],
      driverKind: "claudeAgent",
      displayName: "Claude",
      enabled: true,
      supported: true,
      detail: null,
      models: [claudeModel],
    },
    {
      instanceId: "acpRegistry_codex" as TessRuntimeBrainCatalog["providers"][number]["instanceId"],
      driverKind: "acpRegistry",
      displayName: "Codex",
      enabled: true,
      supported: false,
      detail: "Voice turns are not supported.",
      models: [terraModel],
    },
    {
      instanceId: "acpRegistry_devin" as TessRuntimeBrainCatalog["providers"][number]["instanceId"],
      driverKind: "acpRegistry",
      displayName: "Devin",
      enabled: true,
      supported: false,
      detail: "Voice turns are not supported.",
      models: [sweModel],
    },
  ],
};

function preparedConnection(): PreparedConnection {
  return {
    environmentId: EnvironmentId.make("test-host"),
    httpBaseUrl: window.location.origin,
    httpAuthorization: null,
  } as unknown as PreparedConnection;
}

async function withTessSettings(
  route: (url: URL, request: RequestInfo | URL, init?: RequestInit) => Promise<Response> | null,
  body: (screen: Awaited<ReturnType<typeof render>>) => Promise<void>,
) {
  vi.mocked(useEnvironmentScope).mockReturnValue(true);
  const fetch = globalThis.fetch;
  using _network = vi.spyOn(globalThis, "fetch").mockImplementation((request, init) => {
    const url = new URL(request instanceof Request ? request.url : request, window.location.href);
    return route(url, request, init) ?? fetch(request, init);
  });
  await using screen = await render(<TessRuntimeSettingsSection prepared={preparedConnection()} />);
  await expect
    .element(screen.getByText(studio ? "Conversation" : "Tess Runtime & Models", { exact: true }))
    .toBeVisible();
  await body(screen);
}

const jsonRequest = async (request: RequestInfo | URL, init?: RequestInit) =>
  new Request(request, init).json();

it("saves a role back to the brain fallback from its provider picker", async () => {
  const writes: unknown[] = [];
  await withTessSettings(
    (url, request, init) => {
      if (
        url.pathname === "/api/tess/runtime/brain" &&
        new Request(request, init).method !== "POST"
      )
        return Promise.resolve(Response.json(catalog));
      if (url.pathname === "/api/tess/runtime/connectors")
        return Promise.resolve(Response.json({ connectors: [], catalog: TESS_CONNECTOR_CATALOG }));
      if (url.pathname === "/api/tess/runtime/role-models" && init?.method === "POST") {
        return jsonRequest(request, init).then((body) => {
          writes.push(body);
          return Response.json(catalog);
        });
      }
      return null;
    },
    async (screen) => {
      if (studio) {
        await expect
          .element(screen.getByText("Pinned to acpRegistry_devin / swe-2.1"))
          .not.toBeVisible();
        await screen.getByText("Model overrides for individual jobs").click();
        await expect.element(screen.getByRole("link", { name: "Open Providers" })).toBeVisible();
        await screen.getByText("How Tess uses each provider").click();
        await expect.element(screen.getByText("Lean", { exact: true })).not.toBeInTheDocument();
        await expect.element(screen.getByText("Enabled", { exact: true }).first()).toBeVisible();
      }
      await expect.element(screen.getByText("Pinned to acpRegistry_devin / swe-2.1")).toBeVisible();
      await expect.element(screen.getByText("Claude Code")).toBeVisible();
      await expect.element(screen.getByText("ACP providers")).toBeVisible();

      const picker = screen.getByRole("combobox", { name: "Dreaming provider" });
      await expect.element(picker).toBeVisible();
      await picker.click();
      await page.getByRole("option", { name: studio ? "Use voice model" : "Follow brain" }).click();
      await vi.waitFor(() => expect(writes).toHaveLength(1));
      expect(writes[0]).toEqual({ role: "dreaming", selection: null });
    },
  );
});

it("connects the files connector with the entered root", async () => {
  const writes: unknown[] = [];
  await withTessSettings(
    (url, request, init) => {
      if (url.pathname === "/api/tess/runtime/brain")
        return Promise.resolve(Response.json(catalog));
      if (url.pathname === "/api/tess/runtime/connectors") {
        if (init?.method === "POST") {
          return jsonRequest(request, init).then((body) => {
            writes.push(body);
            return Response.json({ connectors: [], catalog: TESS_CONNECTOR_CATALOG });
          });
        }
        return Promise.resolve(Response.json({ connectors: [], catalog: TESS_CONNECTOR_CATALOG }));
      }
      return null;
    },
    async (screen) => {
      const root = screen.getByRole("textbox", { name: "Filesystem connector root" });
      await expect.element(root).toBeVisible();
      await userEvent.fill(root, "/tmp/project");
      await screen.getByRole("button", { name: "Connect Files" }).click();
      await vi.waitFor(() => expect(writes).toHaveLength(1));
      expect(writes[0]).toMatchObject({
        presetId: "filesystem",
        filesystemRoots: ["/tmp/project"],
      });
    },
  );
});
