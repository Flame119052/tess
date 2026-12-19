import { useGT } from "gt-react";
import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type PeerLinkSummary,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { accountSharingReceipt } from "./providerDelivery";
import {
  ProviderSignInRoutes,
  type RouteCoverage,
  sharingNeedsAttention,
  sharingReceipt,
} from "./ProviderSignInRoutes";
import {
  planHomeEnrollment,
  sameRoute,
  signInChoice,
  type EnrollmentHostLinks,
  type SignInChoice,
} from "./homeEnrollment.logic";

const sender = EnvironmentId.make("Office");
const second = EnvironmentId.make("Laptop");
const target = EnvironmentId.make("Server");
const homes = [sender, second];
const grant = (overrides: Partial<PeerLinkSummary> = {}): PeerLinkSummary => ({
  environmentId: target,
  label: target,
  urls: ["https://worker.example.test"],
  access: "full-access",
  linkedAt: DateTime.makeUnsafe("2026-12-01T08:00:00Z"),
  expiresAt: DateTime.makeUnsafe("2027-01-01T08:00:00Z"),
  lastReachedAt: null,
  lastError: null,
  providerLoginSync: false,
  status: "reachable",
  ...overrides,
});
const makeHost = (hostId: EnvironmentId, link = grant()): EnrollmentHostLinks => ({
  hostId,
  hostLabel: hostId,
  links: [link],
  canSetLoginSync: true,
  state: "loaded",
});

function Choices({
  hosts,
  refresh = () => {},
  choose = () => {},
  connected = true,
  coverage,
}: {
  hosts: EnrollmentHostLinks[];
  connected?: boolean;
  coverage?: RouteCoverage;
  refresh?: (id: EnvironmentId) => void;
  choose?: () => void;
}) {
  const [choices, setChoices] = useState<SignInChoice[]>([]);
  const plan = planHomeEnrollment({
    machines: [...homes, target].map((environmentId) => ({
      label: environmentId,
      environmentId,
      known: true,
      connected: connected || environmentId !== target,
      currentHomeIds: homes,
      canWriteSettings: true,
    })),
    selectedHomes: homes,
    previouslyChosenHomes: homes,
    signInChoices: choices,
    linksByHost: hosts,
  });
  return (
    <ProviderSignInRoutes
      hosts={hosts}
      routes={plan.routes}
      disabled={false}
      {...(coverage === undefined ? {} : { coverage: () => coverage })}
      chooseHomes={choose}
      refresh={refresh}
      renderLink={(hostId) => <button type="button">Link from {hostId}</button>}
      renderRecovery={(route) =>
        route.blocked === "destination-unavailable" ? (
          <button type="button">Connect {route.targetLabel}</button>
        ) : (
          <button type="button">Reconnect {route.targetLabel}</button>
        )
      }
      change={(route, enabled) =>
        setChoices((prev) => [
          ...prev.filter((choice) => !sameRoute(choice, route)),
          signInChoice(route, enabled),
        ])
      }
    />
  );
}

it("shows explicit one-way choices for the same worker on two homes", async () => {
  await using _screen = await render(<Choices hosts={[makeHost(sender), makeHost(second)]} />);
  const office = page.getByRole("switch", { name: "Send provider sign-ins from Office to Server" });
  await expect.element(office).not.toBeChecked();
  await office.click();
  await expect.element(page.getByText("Starts when you save")).toBeVisible();
  const source = page.getByRole("combobox", { name: "Send from" });
  await source.click();
  await page.getByRole("option", { name: "Laptop" }).click();
  await expect
    .element(page.getByRole("switch", { name: "Send provider sign-ins from Laptop to Server" }))
    .not.toBeChecked();
  await source.click();
  await page.getByRole("option", { name: "Office" }).click();
  await expect.element(office).toBeChecked();
});

it("points to reconnect instead of offering a new opt-in on an expired grant", async () => {
  await using _screen = await render(
    <Choices hosts={[makeHost(sender, grant({ status: "expired", relinkRequired: true }))]} />,
  );
  await expect.element(page.getByRole("button", { name: "Reconnect Server" })).toBeVisible();
  await expect.element(page.getByRole("switch")).not.toBeInTheDocument();
});

it("keeps turning off possible when an earlier grant has expired", async () => {
  await using _screen = await render(
    <Choices hosts={[makeHost(sender, grant({ status: "expired", providerLoginSync: true }))]} />,
  );
  const toggle = page.getByRole("switch");
  await expect.element(toggle).toBeChecked();
  await toggle.click();
  await expect.element(toggle).not.toBeChecked();
  await expect.element(page.getByRole("button", { name: "Reconnect Server" })).toBeVisible();
});

it("keeps saved choices read-only without management permission", async () => {
  await using _screen = await render(
    <Choices
      hosts={[{ ...makeHost(sender, grant({ providerLoginSync: true })), canSetLoginSync: false }]}
    />,
  );
  await expect.element(page.getByText("Limited permissions")).toBeVisible();
  await expect.element(page.getByRole("switch")).toBeDisabled();
});

it("offers a retry only for the home that did not answer", async () => {
  const retry = vi.fn();
  await using _screen = await render(
    <Choices hosts={[{ ...makeHost(sender), state: "error" }]} refresh={retry} />,
  );
  await expect.element(page.getByRole("alert")).toBeVisible();
  expect(page.getByRole("alert").element().textContent).toContain("Office");
  await expect.element(page.getByRole("switch")).not.toBeInTheDocument();
  await page.getByRole("button", { name: "Refresh" }).click();
  expect(retry).toHaveBeenCalledExactlyOnceWith(sender);
});

it("gives a direct route to choosing the first home", async () => {
  const choose = vi.fn();
  await using _screen = await render(<Choices hosts={[]} choose={choose} />);
  await page.getByRole("button", { name: /Choose your machines/ }).click();
  expect(choose).toHaveBeenCalledOnce();
});

it("lets a home with no links start linking inside the editor", async () => {
  await using _screen = await render(<Choices hosts={[{ ...makeHost(sender), links: [] }]} />);
  await expect.element(page.getByRole("button", { name: "Link from Office" })).toBeVisible();
  await expect.element(page.getByRole("switch")).not.toBeInTheDocument();
});

it("names each provider that did not land and how to fix it", async () => {
  const item = (
    driver: string,
    instanceId: string,
    outcome: "synced" | "declined" | "pending",
    reason?: string,
  ) => ({
    driver: ProviderDriverKind.make(driver),
    instanceId: ProviderInstanceId.make(instanceId),
    outcome,
    ...(reason === undefined ? {} : { reason }),
  });
  function Result() {
    const gt = useGT();
    return (
      <p>
        {sharingReceipt(gt, "Studio", {
          providersSynced: 1,
          providersPending: 2,
          providersDeclined: 1,
          providers: [
            item("claudeAgent", "claudeAgent", "synced"),
            item("codex", "codex", "pending", "shared-sign-in"),
            item("codex", "codex_work", "declined", "turned-off-here"),
            item("opencode", "opencode", "pending", "a-reason-from-a-newer-tess"),
            item("cursor", "cursor", "synced", "install-failed"),
            item("claudeAgent", "claudeAgent_work", "pending", "keychain-failed"),
            item("muse", "muse", "pending", "installing"),
          ],
        })}
      </p>
    );
  }
  await using screen = await render(<Result />);
  await expect
    .element(
      screen.getByText(
        "Synced on Studio: Claude. Installing on Studio: Muse Code. Needs attention: " +
          "Codex · another account uses this sign-in. Choose the account on that machine · " +
          "OpenCode · no confirmation. Retry · " +
          "Grok Build · installation failed. Retry or install there · " +
          "Claude (claudeAgent_work) · unlock the Keychain there and retry. " +
          "Skipped: Codex (codex_work) · turned off there.",
        { exact: true },
      ),
    )
    .toBeVisible();
});

it("reports a worker failure by name without blaming a machine that opted out", async () => {
  const receipt = (machine: string, reason: string) => ({
    machine,
    result: {
      outcome: "unavailable" as const,
      delivery: {
        instanceId: ProviderInstanceId.make("codex"),
        driver: ProviderDriverKind.make("codex"),
        outcome: "declined" as const,
        reason,
      },
    },
  });
  function Result() {
    const gt = useGT();
    const optedOut = receipt("Office", "sign-ins-off");
    const backup = receipt("Laptop", "primary-active");
    const delivered = { machine: "Desktop", result: { outcome: "completed" as const } };
    const outcomes = [
      [optedOut, backup],
      [optedOut, delivered],
      [optedOut, delivered, receipt("Studio", "install-failed")],
      [receipt("Studio", "installing")],
    ].map((workers) => accountSharingReceipt(gt, workers, "Home"));
    return (
      <>
        {outcomes.map(({ type, description }) => (
          <p key={description}>
            {type} · {description}
          </p>
        ))}
      </>
    );
  }
  await using screen = await render(<Result />);
  await expect
    .element(screen.getByText(/info · Office · automatic sign-ins are off there/))
    .toBeVisible();
  await expect.element(screen.getByText("success · Desktop", { exact: true })).toBeVisible();
  await expect
    .element(
      screen.getByText("error · Studio · installation failed. Retry or install there", {
        exact: true,
      }),
    )
    .toBeVisible();
  await expect
    .element(screen.getByText("info · Studio · installing", { exact: true }))
    .toBeVisible();
});

it("treats what the receiver chose to skip as no problem", () => {
  const item = (
    instanceId: string,
    outcome: "synced" | "declined" | "pending",
    reason?: string,
  ) => ({
    driver: ProviderDriverKind.make("codex"),
    instanceId: ProviderInstanceId.make(instanceId),
    outcome,
    ...(reason === undefined ? {} : { reason }),
  });
  const chosen = {
    providersSynced: 1,
    providersDeclined: 2,
    providers: [
      item("codex", "synced"),
      item("codex_old", "declined", "removed-here"),
      item("codex_local", "declined", "kept-newer-local"),
    ],
  };
  expect(sharingNeedsAttention(chosen)).toBe(false);
  expect(
    sharingNeedsAttention({
      ...chosen,
      providers: [...chosen.providers, item("codex_new", "synced", "installing")],
    }),
  ).toBe(false);
  expect(
    sharingNeedsAttention({
      ...chosen,
      providers: [...chosen.providers, item("codex_new", "synced", "install-failed")],
    }),
  ).toBe(true);
  expect(
    sharingNeedsAttention({
      ...chosen,
      providers: [...chosen.providers, item("codex_old2", "declined", "declined-earlier")],
    }),
  ).toBe(false);
  // A count the items cannot explain still needs a look.
  expect(sharingNeedsAttention({ ...chosen, providersDeclined: 3 })).toBe(true);
  expect(
    sharingNeedsAttention({
      ...chosen,
      providers: [...chosen.providers, item("codex_x", "declined", "not-a-home")],
    }),
  ).toBe(true);
  expect(sharingNeedsAttention({ providersSynced: 1, providersDeclined: 1 })).toBe(true);
  expect(sharingNeedsAttention({ providersSynced: 2 })).toBe(false);
});

it("distinguishes a pending check, no sign-ins, a refusal and a verified delivery", async () => {
  function Results() {
    const gt = useGT();
    return (
      <div>
        {[
          {},
          { providersSynced: 0 },
          { providersSynced: 0, noShareableAccounts: true },
          { providersSynced: 0, providersPending: 1 },
          { providersSynced: 1, providersPending: 1 },
          { providersSynced: 0, providersDeclined: 1 },
          { providersSynced: 2 },
          { providersSynced: 1, providersDeclined: 1 },
        ].map((value) => {
          const message = sharingReceipt(gt, "Studio", value);
          return <p key={message}>{message}</p>;
        })}
      </div>
    );
  }
  await using screen = await render(<Results />);
  for (const text of [
    "Sharing is on for Studio. No sign-ins confirmed yet.",
    "Sharing is on for Studio. No sign-ins confirmed. Check Providers on your machine.",
    "Studio declined the sign-ins. Check Providers on that machine.",
    "Sign-ins synced on Studio",
    "No accounts to share. On your machine, enable the provider, sign in and turn on Share this account.",
    "Studio couldn’t save the sign-ins. Check Providers there and retry.",
    "Some sign-ins reached Studio. Check Providers there and retry the rest.",
    "Some sign-ins synced on Studio. Check Providers for the rest.",
  ])
    await expect.element(screen.getByText(text, { exact: true })).toBeVisible();
});

it("offers a direct app connection before a missing recipient can receive sign-ins", async () => {
  await using screen = await render(<Choices hosts={[makeHost(sender)]} connected={false} />);
  await expect.element(screen.getByRole("button", { name: "Connect Server" })).toBeVisible();
  const toggle = screen.getByRole("switch", {
    name: "Send provider sign-ins from Office to Server",
  });
  await expect.element(toggle).toBeDisabled();
  await expect.element(toggle).not.toBeChecked();
});

it("says what the home-wide choice covers: workers, not other homes or another fleet", async () => {
  const cases = [
    ["worker", false, "Sharing on · every remote server"],
    ["worker", true, "Sharing on · every remote server and this link"],
    ["joining", false, "Sharing on · every remote server, once it has your machine list"],
    ["home", false, "Sharing off · your machines keep their own sign-ins"],
    ["home", true, "Sharing on · this link only"],
    ["outside", false, "Sharing off · not one of this machine’s remote servers"],
  ] as const;
  for (const [coverage, explicit, text] of cases) {
    await using _screen = await render(
      <Choices
        hosts={[makeHost(sender, grant({ providerLoginSync: explicit }))]}
        coverage={coverage}
      />,
    );
    await expect.element(page.getByText(text, { exact: true })).toBeVisible();
  }
});
