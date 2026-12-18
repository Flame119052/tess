import { RegistryContext } from "@effect/atom-react";
import {
  AuthProvidersManageScope,
  type AuthEnvironmentScope,
  type AuthSessionState,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUsageLimits,
} from "@t3tools/contracts";
import { AsyncResult, AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import "~/index.css";

import { environmentSession } from "../../state/session";
import { render } from "../../../test/render";
import { UsageLimitsPooled } from "./UsageLimitsPooled";

function authSession(scopes: ReadonlyArray<AuthEnvironmentScope>): AuthSessionState {
  return {
    authenticated: true,
    scopes,
    auth: {
      policy: "remote-reachable",
      bootstrapMethods: ["one-time-token"],
      sessionMethods: ["bearer-access-token"],
      sessionCookieName: "t3_session",
    },
  };
}

async function renderLimits(
  presentations: Parameters<typeof UsageLimitsPooled>[0]["presentations"],
  now: number,
  scopes: ReadonlyMap<EnvironmentId, ReadonlyArray<AuthEnvironmentScope>> = new Map(),
) {
  const ids = [...presentations.keys()];
  const registry = AtomRegistry.make({
    initialValues: ids.map(
      (id) =>
        [
          environmentSession.sessionStateAtom(id),
          AsyncResult.success<AuthSessionState>(authSession(scopes.get(id) ?? [])),
        ] as const,
    ),
  });
  const mounted = ids.map((id) => registry.mount(environmentSession.sessionStateAtom(id)));
  const screen = await render(
    <RegistryContext.Provider value={registry}>
      <UsageLimitsPooled presentations={presentations} now={now} />
    </RegistryContext.Provider>,
    { router: "/usage" },
  );
  return {
    ...screen,
    async [Symbol.asyncDispose]() {
      try {
        await screen[Symbol.asyncDispose]();
      } finally {
        for (const unmount of mounted) unmount();
        registry.dispose();
      }
    },
  };
}

const checkedAt = "2026-10-25T16:00:00.000Z";

function qoder(fingerprint: string, overrides: Partial<ServerProvider> = {}): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make("qoder"),
    driver: ProviderDriverKind.make("qoder"),
    displayName: "Qoder",
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt,
      plan: "pro",
      credentialFingerprint: fingerprint,
      windows: [
        {
          id: "plan",
          label: "Plan credits",
          kind: "monthly",
          usedPercent: 30,
          resetsAt: "2026-10-26T16:00:00.000Z",
        },
      ],
    },
    ...overrides,
  };
}

const machines = (providers: Record<string, ServerProvider[]>) =>
  new Map(
    Object.entries(providers).map(([label, list]) => [
      EnvironmentId.make(label.toLowerCase()),
      { entry: { target: { label } }, serverConfig: { providers: list } },
    ]),
  );

describe("UsageLimitsPooled account rows", () => {
  it("names accounts without machines, tells same-plan accounts apart, and links each to its settings", async () => {
    const presentations = machines({ Desk: [qoder("desk")], Studio: [qoder("studio")] });
    await using screen = await renderLimits(presentations, Date.parse(checkedAt));
    expect(screen.container.innerText).not.toContain("Desk");
    expect(screen.container.innerText).not.toContain("Studio");
    await expect.element(screen.getByText("Pro", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("Pro · 2", { exact: true })).toBeVisible();
    // The reset is readable on the row without opening anything.
    expect(screen.container.innerText.match(/Resets in|in 1d|1d/g)?.length ?? 0).toBeGreaterThan(0);

    const links = screen.getByRole("link", { name: "Open in provider settings" });
    await expect.element(links).toHaveLength(2);
    const hrefs = links.elements().map((link) => link.getAttribute("href"));
    expect(hrefs).toEqual(
      expect.arrayContaining([
        "/settings/providers?environmentId=desk&instanceId=qoder",
        "/settings/providers?environmentId=studio&instanceId=qoder",
      ]),
    );
    expect(screen.container.querySelector("#usage-qoder")).not.toBeNull();
  });

  it("keeps the machine in the account popover", async () => {
    const presentations = machines({ Desk: [qoder("desk")] });
    await using screen = await renderLimits(presentations, Date.parse(checkedAt));
    await screen.getByRole("button", { name: /Pro: 70% left/ }).click();
    await expect.element(screen.getByText("Host", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("Desk", { exact: true })).toBeVisible();
  });

  it("leaves out setup rows nobody chose, such as an uninstalled default", async () => {
    const devin: ServerProvider = {
      ...qoder("unused"),
      instanceId: ProviderInstanceId.make("devin"),
      driver: ProviderDriverKind.make("devin"),
      displayName: "Devin",
      installed: false,
      status: "error",
      message: "Devin CLI (`devin`) is not installed",
      usageLimits: undefined,
    };
    const presentations = machines({ Desk: [qoder("desk"), devin] });
    await using screen = await renderLimits(presentations, Date.parse(checkedAt));
    await expect.element(screen.getByText("Pro", { exact: true })).toBeVisible();
    expect(screen.container.textContent).not.toContain("Devin");
    expect(screen.container.textContent).not.toContain("Provider setup");
  });
});

const usageBlocked = (
  overrides: Partial<ServerProvider> = {},
  limits: ServerProviderUsageLimits = { checkedAt, windows: [], needsUsageAccess: true },
) =>
  qoder("blocked", {
    instanceId: ProviderInstanceId.make("antigravity"),
    driver: ProviderDriverKind.make("antigravity"),
    displayName: "Antigravity",
    usageLimits: limits,
    ...overrides,
  });

describe("UsageLimitsPooled usage access", () => {
  it("raises an unasked account even while it runs on several machines", async () => {
    const presentations = machines({
      Desk: [usageBlocked()],
      Studio: [usageBlocked()],
    });
    await using screen = await renderLimits(
      presentations,
      Date.parse(checkedAt),
      new Map([
        [EnvironmentId.make("desk"), [AuthProvidersManageScope]],
        [EnvironmentId.make("studio"), [AuthProvidersManageScope]],
      ]),
    );
    const alert = screen.container.querySelector<HTMLElement>("[role=alert]");
    expect(alert?.textContent).toContain("Antigravity");
    await expect
      .element(screen.getByRole("button", { name: "Allow usage access" }))
      .toHaveLength(1);
    expect(screen.container.textContent).not.toContain(
      "No provider on the selected environments reports subscription limits.",
    );
  });

  it("keeps a deliberate usage-access denial quiet instead of urgent", async () => {
    const denied: ServerProvider = usageBlocked();
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [denied],
            settings: {
              providerInstances: {
                [denied.instanceId]: {
                  driver: denied.driver,
                  usageAccess: "denied" as const,
                },
              },
            },
          },
        },
      ],
    ]);
    await using screen = await renderLimits(
      presentations,
      Date.parse(checkedAt),
      new Map([[EnvironmentId.make("desk"), [AuthProvidersManageScope]]]),
    );
    expect(screen.container.querySelector("[role=alert]")).toBeNull();
    await expect
      .element(screen.getByRole("button", { name: "Allow usage access" }))
      .not.toBeInTheDocument();
    // Denied is still a quiet account note, not an urgent action or setup prompt.
    await expect.element(screen.getByText(/Provider setup/)).toBeVisible();
    await expect.element(screen.getByRole("link", { name: "Provider settings" })).toBeVisible();
    expect(screen.container.textContent).toContain(
      "No provider on the selected environments reports subscription limits.",
    );
  });

  it("does not raise an urgent row for a read-only client that cannot grant access", async () => {
    const presentations = machines({ Desk: [usageBlocked()] });
    await using screen = await renderLimits(
      presentations,
      Date.parse(checkedAt),
      new Map([[EnvironmentId.make("desk"), []]]),
    );
    expect(screen.container.querySelector("[role=alert]")).toBeNull();
    await expect
      .element(screen.getByRole("button", { name: "Allow usage access" }))
      .not.toBeInTheDocument();
    await expect.element(screen.getByText(/Provider setup/)).toBeVisible();
  });

  it("uses each environment's own permission before deciding urgency", async () => {
    const presentations = machines({
      Desk: [usageBlocked()],
      Studio: [usageBlocked()],
    });
    await using screen = await renderLimits(
      presentations,
      Date.parse(checkedAt),
      new Map([
        [EnvironmentId.make("desk"), [AuthProvidersManageScope]],
        [EnvironmentId.make("studio"), []],
      ]),
    );
    const alert = screen.container.querySelector<HTMLElement>("[role=alert]");
    expect(alert?.textContent).toContain("Desk");
    await expect
      .element(screen.getByRole("button", { name: "Allow usage access" }))
      .toHaveLength(1);
  });

  it("keeps the empty-state explanation for quiet notices without pools, links, or quota sources", async () => {
    const uninstalled: ServerProvider = {
      ...usageBlocked(),
      instanceId: ProviderInstanceId.make("devin"),
      driver: ProviderDriverKind.make("devin"),
      displayName: "Devin",
      installed: false,
      status: "error",
      message: "Devin CLI (`devin`) is not installed",
      usageLimits: undefined,
    };
    const presentations = machines({ Desk: [uninstalled] });
    await using screen = await renderLimits(
      presentations,
      Date.parse(checkedAt),
      new Map([[EnvironmentId.make("desk"), [AuthProvidersManageScope]]]),
    );
    await expect
      .element(
        screen.getByText(/No provider on the selected environments reports subscription limits/),
      )
      .toBeVisible();
    await expect.element(screen.getByRole("link", { name: "Provider settings" })).toBeVisible();
    expect(screen.container.querySelector("[role=alert]")).toBeNull();
    expect(screen.container.textContent).not.toContain("Provider setup");
  });
});
