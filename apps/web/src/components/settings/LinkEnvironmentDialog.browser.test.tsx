import { ANOTHER_ADDRESS } from "@t3tools/client-runtime/link-request";
import { EnvironmentId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";

const mocks = vi.hoisted(() => ({
  link: vi.fn(async (_request: unknown): Promise<unknown> => undefined),
  pairThrough: vi.fn(async (_request: unknown): Promise<unknown> => undefined),
  through: { allowed: false },
  machines: [] as ReadonlyArray<Record<string, unknown>>,
  /** Targets the link-back rule of the linking environments would offer, before home mode. */
  backTargets: [] as ReadonlyArray<string>,
  homes: null as ReadonlyArray<string> | null,
}));

vi.mock(import("~/state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((_command: unknown, options?: { readonly label?: string }) =>
    options?.label === "pair link through a linked environment"
      ? mocks.pairThrough
      : mocks.link) as never,
}));
vi.mock(import("~/state/peerLinks"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const denied = Atom.make(false);
  const allowed = Atom.make(true);
  return {
    ...actual,
    peerLinkEnvironment: {
      ...actual.peerLinkEnvironment,
      pairLink: {
        ...actual.peerLinkEnvironment.pairLink,
        permissionAtom: () => (mocks.through.allowed ? allowed : denied),
      },
    },
    useLinkableMachines: (() => mocks.machines) as never,
    useLinkThroughRoutes: (() => new Map()) as never,
    useLinkBackOffers: (() => ({
      source: mocks.backTargets.length > 0 ? mocks.machines[0] : null,
      offerFor: (id: string | null) =>
        id !== null && mocks.backTargets.includes(id) ? { kind: "offered" } : { kind: "none" },
    })) as never,
  };
});
vi.mock(import("./EnvironmentsHomeMapSettings"), async (original) => ({
  ...(await original()),
  useHomeLinkPolicy: (() =>
    mocks.homes === null ? null : { homes: new Set(mocks.homes) }) as never,
}));
vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useEnvironment: ((environmentId: string | null) =>
    environmentId === "nucbox" || environmentId === "mac"
      ? { environmentId, label: environmentId }
      : null) as never,
}));
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  usePreparedConnection: (() => Option.none()) as never,
  useEnvironmentScope: (() => false) as never,
}));

import { LinkEnvironmentDialog, type LinkEnvironmentPrefill } from "./LinkedEnvironmentsSettings";

const sourceId = EnvironmentId.make("mac");
const vmId = EnvironmentId.make("vm");

const through = {
  viaEnvironmentId: EnvironmentId.make("nucbox"),
  environmentId: vmId,
  label: "vm",
};

const machine = (id: string) => ({
  environmentId: EnvironmentId.make(id),
  label: id,
  machine: "server",
  connected: false,
  connectOnly: false,
  linked: false,
  urls: [`https://${id}.example.ts.net`],
});

/** `homes` turns home mode on with those machines chosen; the targets are ubuntu and cloud. */
function renderDialog(
  prefill: Partial<LinkEnvironmentPrefill> = {},
  homes: ReadonlyArray<string> | null = null,
) {
  mocks.homes = homes;
  mocks.machines = homes === null ? [] : [machine("ubuntu"), machine("cloud")];
  // Without home mode both would be offered a link back.
  mocks.backTargets = homes === null ? [] : ["ubuntu", "cloud"];
  mocks.link.mockReset();
  // Settles as a cancelled link, so the dialog stays quiet once the request is seen.
  mocks.link.mockResolvedValue(AsyncResult.failure(Cause.interrupt()));
  mocks.pairThrough.mockReset();
  mocks.pairThrough.mockResolvedValue(
    AsyncResult.success({
      type: "credential",
      urls: ["https://vm.other.example"],
      environmentId: vmId,
      label: "vm",
      credential: "MINTED",
    }),
  );
  mocks.through.allowed = prefill.through !== undefined;
  return render(
    <AppAtomRegistryProvider>
      <LinkEnvironmentDialog
        environmentId={sourceId}
        open
        onOpenChange={() => {}}
        prefill={{
          choice: ANOTHER_ADDRESS,
          address: "https://vm.example.ts.net",
          expected: { environmentId: vmId, label: "vm" },
          ...prefill,
        }}
      />
    </AppAtomRegistryProvider>,
  );
}

const linkInput = () =>
  (mocks.link.mock.calls[0]![0] as { readonly input: Record<string, unknown> }).input;

describe("LinkEnvironmentDialog", () => {
  it("links a map machine at its reported address only if that address answers as it", async () => {
    await using _screen = await renderDialog();

    await userEvent.fill(
      page.getByPlaceholder("From Sharing & access there, or tess pair"),
      "CODE",
    );
    await userEvent.click(page.getByRole("button", { name: "Link", exact: true }));

    await vi.waitFor(() => expect(mocks.link).toHaveBeenCalledOnce());
    expect(linkInput()).toMatchObject({
      url: "https://vm.example.ts.net",
      expectedEnvironmentId: vmId,
      expectedLabel: "vm",
    });
  });

  it("still names the map machine when its address only gains surrounding spaces", async () => {
    await using _screen = await renderDialog();

    await userEvent.fill(
      page.getByPlaceholder("https://box.example.ts.net"),
      " https://vm.example.ts.net ",
    );
    await userEvent.fill(
      page.getByPlaceholder("From Sharing & access there, or tess pair"),
      "CODE",
    );
    await userEvent.click(page.getByRole("button", { name: "Link", exact: true }));

    await vi.waitFor(() => expect(mocks.link).toHaveBeenCalledOnce());
    expect(linkInput()).toMatchObject({ expectedEnvironmentId: vmId });
  });

  it("links again at every address the source saved, with a code got there or through a link", async () => {
    const saved = {
      address: "https://vm.lan",
      alternateAddresses: ["https://vm.example.ts.net"],
      saved: true,
    };
    {
      await using _screen = await renderDialog(saved);
      await userEvent.fill(
        page.getByPlaceholder("From Sharing & access there, or tess pair"),
        "CODE",
      );
      await userEvent.click(page.getByRole("button", { name: "Link", exact: true }));
      await vi.waitFor(() => expect(mocks.link).toHaveBeenCalledOnce());
      expect(linkInput()).toMatchObject({
        url: "https://vm.lan",
        alternateUrls: ["https://vm.example.ts.net"],
        expectedEnvironmentId: vmId,
        pairingCode: "CODE",
      });
    }
    {
      await using _screen = await renderDialog({ ...saved, through });
      await userEvent.click(page.getByRole("button", { name: "Link", exact: true }));
      await vi.waitFor(() => expect(mocks.link).toHaveBeenCalledOnce());
      expect(linkInput()).toMatchObject({
        url: "https://vm.lan",
        alternateUrls: ["https://vm.example.ts.net"],
        expectedEnvironmentId: vmId,
        pairingCode: "MINTED",
      });
    }
  });

  it("links a new link through another machine at that machine's addresses for it", async () => {
    await using _screen = await renderDialog({ through });
    await userEvent.click(page.getByRole("button", { name: "Link", exact: true }));
    await vi.waitFor(() => expect(mocks.link).toHaveBeenCalledOnce());
    expect(mocks.pairThrough).toHaveBeenCalledWith({
      environmentId: through.viaEnvironmentId,
      input: { environmentId: vmId, access: "approval-required" },
    });
    expect(linkInput()).toMatchObject({
      url: "https://vm.other.example",
      expectedEnvironmentId: vmId,
      pairingCode: "MINTED",
    });
    expect(linkInput()).not.toHaveProperty("alternateUrls");
  });

  it("links a typed address alone", async () => {
    await using _screen = await renderDialog();

    await userEvent.fill(
      page.getByPlaceholder("https://box.example.ts.net"),
      "https://other.example",
    );
    await userEvent.fill(
      page.getByPlaceholder("From Sharing & access there, or tess pair"),
      "CODE",
    );
    await userEvent.click(page.getByRole("button", { name: "Link", exact: true }));

    await vi.waitFor(() => expect(mocks.link).toHaveBeenCalledOnce());
    expect(linkInput()).toMatchObject({ url: "https://other.example" });
    expect(linkInput()).not.toHaveProperty("expectedEnvironmentId");
  });

  it("in home mode offers the link back only when the target is a chosen home", async () => {
    const homes = ["mac", "ubuntu"];
    {
      await using _screen = await renderDialog({ choice: "ubuntu" }, homes);
      await expect.element(page.getByText("Also link ubuntu back to mac")).toBeVisible();
    }
    {
      await using _screen = await renderDialog({ choice: "cloud" }, homes);
      await userEvent.fill(page.getByPlaceholder("Paste the code"), "CODE");
      await expect.element(page.getByText("Also link cloud back to mac")).not.toBeInTheDocument();
      // The worker is still a target: only the reverse link is withheld.
      await userEvent.click(page.getByRole("button", { name: "Link", exact: true }));
      await vi.waitFor(() => expect(mocks.link).toHaveBeenCalledOnce());
      expect(linkInput()).toMatchObject({ expectedEnvironmentId: EnvironmentId.make("cloud") });
    }
  });

  it("in home mode starts no link from a machine that is not a chosen home", async () => {
    await using _screen = await renderDialog({ choice: "ubuntu" }, ["ubuntu"]);

    await userEvent.fill(page.getByPlaceholder("Paste the code"), "CODE");
    await expect.element(page.getByRole("button", { name: "Link", exact: true })).toBeDisabled();
    // Enter submits the form without the button: the submit itself refuses.
    await userEvent.keyboard("{Enter}");
    expect(mocks.link).not.toHaveBeenCalled();
    await expect.element(page.getByText("Also link ubuntu back to mac")).not.toBeInTheDocument();
  });
});
