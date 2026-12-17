import { useGT } from "gt-react";
import { EnvironmentId, type PeerLinkSummary } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { ProviderSignInRoutes, sharingReceipt } from "./ProviderSignInRoutes";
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
}: {
  hosts: EnrollmentHostLinks[];
  connected?: boolean;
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
  await page.getByRole("button", { name: /Choose home machines/ }).click();
  expect(choose).toHaveBeenCalledOnce();
});

it("lets a home with no links start linking inside the editor", async () => {
  await using _screen = await render(<Choices hosts={[{ ...makeHost(sender), links: [] }]} />);
  await expect.element(page.getByRole("button", { name: "Link from Office" })).toBeVisible();
  await expect.element(page.getByRole("switch")).not.toBeInTheDocument();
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
    "Sharing is on for Studio. No sign-ins confirmed. Check Providers on the home machine.",
    "Studio declined the sign-ins. Check Providers on that machine.",
    "Sign-ins synced on Studio",
    "No accounts to share. On the home machine, enable the provider, sign in and turn on Share this account.",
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
