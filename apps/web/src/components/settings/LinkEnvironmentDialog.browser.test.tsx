import { ANOTHER_ADDRESS, type LinkableMachine } from "@t3tools/client-runtime/link-request";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { EnvironmentId, type PeerLink, type PeerLinkClientPairingResult } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { AppAtomRegistryProvider, appAtomRegistry } from "../../rpc/atomRegistry";
import {
  LinkEnvironmentDialogView,
  type LinkEnvironmentActions,
  type LinkEnvironmentDialogViewProps,
} from "./LinkedEnvironmentsSettings";
import type { LinkEnvironmentPrefill } from "./LinkedEnvironmentsSettings";

const sourceId = EnvironmentId.make("mac");
const vmId = EnvironmentId.make("vm");

const through = {
  viaEnvironmentId: EnvironmentId.make("nucbox"),
  environmentId: vmId,
  label: "vm",
};

const machine = (id: string): LinkableMachine => ({
  environmentId: EnvironmentId.make(id),
  label: id,
  machine: "server",
  connected: false,
  linked: false,
  saved: null,
  urls: [`https://${id}.example.ts.net`],
});

const NUCBOX_LABEL_ATOM = Atom.make<string | null>("nucbox");
const NO_LABEL_ATOM = Atom.make<string | null>(null);

interface LinkBoundary {
  readonly view: Omit<
    LinkEnvironmentDialogViewProps,
    "environmentId" | "open" | "onOpenChange" | "trigger" | "prefill"
  >;
  readonly link: ReturnType<typeof makeLink>;
  readonly pairThrough: ReturnType<typeof makePairThrough>;
  readonly pairPermission: Atom.Writable<boolean, boolean>;
}

function makeLink() {
  return vi.fn(
    async (
      _value: Parameters<LinkEnvironmentActions["link"]>[0],
    ): Promise<AtomCommandResult<PeerLink, unknown>> => AsyncResult.failure(Cause.interrupt()),
  );
}

function makePairThrough() {
  return vi.fn(
    async (
      _value: Parameters<LinkEnvironmentActions["pairThrough"]>[0],
    ): Promise<AtomCommandResult<PeerLinkClientPairingResult, unknown>> =>
      AsyncResult.success({
        type: "credential",
        urls: ["https://vm.other.example"],
        environmentId: vmId,
        label: "vm",
        credential: "MINTED",
        expiresAt: DateTime.makeUnsafe("2027-01-01T00:00:00.000Z"),
      }),
  );
}

/** `homes` turns home mode on with those machines chosen; the targets are ubuntu and cloud. */
function setup({
  homes = null,
  throughAllowed = false,
}: {
  readonly homes?: ReadonlyArray<string> | null;
  readonly throughAllowed?: boolean;
} = {}): LinkBoundary {
  const link = makeLink();
  const pairThrough = makePairThrough();
  const pairPermission = Atom.writable<boolean, boolean>(
    (get) => Option.getOrElse(get.self<boolean>(), () => throughAllowed),
    (ctx, value) => ctx.setSelf(value),
  );
  const machines = homes === null ? [] : [machine("ubuntu"), machine("cloud")];
  // Without home mode both would be offered a link back.
  const backTargets = homes === null ? [] : ["ubuntu", "cloud"];
  return {
    view: {
      source: { label: "mac" },
      canLink: true,
      saved: machines,
      routes: new Map(),
      linkBack: {
        source: backTargets.length > 0 ? (machines[0] ?? null) : null,
        offerFor: (id: EnvironmentId | null) =>
          id !== null && backTargets.includes(String(id))
            ? { kind: "offered" as const }
            : { kind: "hidden" as const },
      },
      policy: homes === null ? null : { homes: new Set(homes.map((id) => EnvironmentId.make(id))) },
      viaLabelAtom: (viaEnvironmentId) =>
        viaEnvironmentId !== null && String(viaEnvironmentId) === "nucbox"
          ? NUCBOX_LABEL_ATOM
          : NO_LABEL_ATOM,
      pairLinkPermissionAtom: () => pairPermission,
      actions: { link, linkOnTarget: link, pairThrough },
    },
    link,
    pairThrough,
    pairPermission,
  };
}

function renderDialog(boundary: LinkBoundary, prefill: Partial<LinkEnvironmentPrefill> = {}) {
  return render(
    <AppAtomRegistryProvider>
      <LinkEnvironmentDialogView
        environmentId={sourceId}
        open
        onOpenChange={() => {}}
        prefill={{
          choice: ANOTHER_ADDRESS,
          address: "https://vm.example.ts.net",
          expected: { environmentId: vmId, label: "vm" },
          ...prefill,
        }}
        {...boundary.view}
      />
    </AppAtomRegistryProvider>,
  );
}

const linkInput = (boundary: LinkBoundary) => boundary.link.mock.calls[0]![0].input;

describe("LinkEnvironmentDialog", () => {
  it("links a map machine at its reported address only if that address answers as it", async () => {
    const boundary = setup();
    await using _screen = await renderDialog(boundary);

    await userEvent.fill(
      page.getByPlaceholder("From Sharing & access there, or tess pair"),
      "CODE",
    );
    await userEvent.click(page.getByRole("button", { name: "Link", exact: true }));

    await vi.waitFor(() => expect(boundary.link).toHaveBeenCalledOnce());
    expect(linkInput(boundary)).toMatchObject({
      url: "https://vm.example.ts.net",
      expectedEnvironmentId: vmId,
      expectedLabel: "vm",
    });
  });

  it("still names the map machine when its address only gains surrounding spaces", async () => {
    const boundary = setup();
    await using _screen = await renderDialog(boundary);

    await userEvent.fill(
      page.getByPlaceholder("https://box.example.ts.net"),
      " https://vm.example.ts.net ",
    );
    await userEvent.fill(
      page.getByPlaceholder("From Sharing & access there, or tess pair"),
      "CODE",
    );
    await userEvent.click(page.getByRole("button", { name: "Link", exact: true }));

    await vi.waitFor(() => expect(boundary.link).toHaveBeenCalledOnce());
    expect(linkInput(boundary)).toMatchObject({ expectedEnvironmentId: vmId });
  });

  it("links again at every address the source saved, with a code got there or through a link", async () => {
    const saved = {
      address: "https://vm.lan",
      alternateAddresses: ["https://vm.example.ts.net"],
      saved: true,
    };
    {
      const boundary = setup();
      await using _screen = await renderDialog(boundary, saved);
      await userEvent.fill(
        page.getByPlaceholder("From Sharing & access there, or tess pair"),
        "CODE",
      );
      await userEvent.click(page.getByRole("button", { name: "Link", exact: true }));
      await vi.waitFor(() => expect(boundary.link).toHaveBeenCalledOnce());
      expect(linkInput(boundary)).toMatchObject({
        url: "https://vm.lan",
        alternateUrls: ["https://vm.example.ts.net"],
        expectedEnvironmentId: vmId,
        pairingCode: "CODE",
      });
    }
    {
      const boundary = setup({ throughAllowed: true });
      await using _screen = await renderDialog(boundary, { ...saved, through });
      await userEvent.click(page.getByRole("button", { name: "Link", exact: true }));
      await vi.waitFor(() => expect(boundary.link).toHaveBeenCalledOnce());
      expect(linkInput(boundary)).toMatchObject({
        url: "https://vm.lan",
        alternateUrls: ["https://vm.example.ts.net"],
        expectedEnvironmentId: vmId,
        pairingCode: "MINTED",
      });
    }
  });

  it("links a new link through another machine at that machine's addresses for it", async () => {
    const boundary = setup({ throughAllowed: true });
    await using _screen = await renderDialog(boundary, { through });
    await userEvent.click(page.getByRole("button", { name: "Link", exact: true }));
    await vi.waitFor(() => expect(boundary.link).toHaveBeenCalledOnce());
    expect(boundary.pairThrough).toHaveBeenCalledWith({
      environmentId: through.viaEnvironmentId,
      input: { environmentId: vmId, access: "approval-required" },
    });
    expect(linkInput(boundary)).toMatchObject({
      url: "https://vm.other.example",
      expectedEnvironmentId: vmId,
      pairingCode: "MINTED",
    });
    expect(linkInput(boundary)).not.toHaveProperty("alternateUrls");
  });

  it("repaints through the linked machine when the pair permission changes while open", async () => {
    const boundary = setup({ throughAllowed: false });
    await using _screen = await renderDialog(boundary, { through });

    // No permission here yet: the dialog asks for a pairing code itself.
    await expect
      .element(page.getByPlaceholder("From Sharing & access there, or tess pair"))
      .toBeVisible();

    appAtomRegistry.set(boundary.pairPermission, true);

    await expect.element(page.getByText(/links to vm at full access/)).toBeVisible();
    await expect
      .element(page.getByPlaceholder("From Sharing & access there, or tess pair"))
      .not.toBeInTheDocument();
  });

  it("renews the exact saved machine and access only after confirmation", async () => {
    const boundary = setup({ homes: ["mac", "ubuntu"] });
    const ubuntu = EnvironmentId.make("ubuntu");
    const reconnect = {
      environmentId: ubuntu,
      label: "ubuntu",
      urls: ["https://ubuntu.known", "https://ubuntu.lan"],
      access: "read-only",
      linkedAt: DateTime.makeUnsafe("2026-10-01T00:00:00Z"),
      expiresAt: DateTime.makeUnsafe("2026-11-01T00:00:00Z"),
      lastReachedAt: null,
      lastError: null,
    } satisfies PeerLink;
    await using _screen = await renderDialog({
      ...boundary,
      view: { ...boundary.view, reconnect },
    });
    await expect
      .element(page.getByRole("heading", { name: /Reconnect mac to ubuntu/ }))
      .toBeVisible();
    expect(boundary.link).not.toHaveBeenCalled();
    await expect.element(page.getByRole("combobox")).not.toBeInTheDocument();
    await expect.element(page.getByText("Also link ubuntu back to mac")).not.toBeInTheDocument();
    await userEvent.fill(page.getByPlaceholder("Paste the code"), "CODE");
    await userEvent.click(page.getByRole("button", { name: "Reconnect", exact: true }));
    await vi.waitFor(() => expect(boundary.link).toHaveBeenCalledOnce());
    expect(boundary.link.mock.calls[0]![0]).toEqual({
      environmentId: sourceId,
      input: {
        url: "https://ubuntu.known",
        alternateUrls: ["https://ubuntu.lan"],
        expectedEnvironmentId: ubuntu,
        expectedLabel: "ubuntu",
        renewLinkedAt: reconnect.linkedAt,
        pairingCode: "CODE",
        access: "read-only",
      },
    });
  });

  it("ignores a mismatched target returned through another machine during reconnect", async () => {
    const boundary = setup({ throughAllowed: true });
    const reconnect = {
      environmentId: vmId,
      label: "vm",
      urls: ["https://vm.known"],
      access: "auto",
      linkedAt: DateTime.makeUnsafe("2026-10-01T00:00:00Z"),
      expiresAt: DateTime.makeUnsafe("2026-11-01T00:00:00Z"),
      lastReachedAt: null,
      lastError: null,
    } satisfies PeerLink;
    const routes = new Map([[vmId, { ...through, urls: ["https://vm.other.example"] }]]);
    {
      const denied = setup({ throughAllowed: true });
      await using _screen = await renderDialog({
        ...denied,
        view: { ...denied.view, reconnect, routes, canLink: false },
      });
      await expect
        .element(page.getByRole("button", { name: "Reconnect", exact: true }))
        .toBeDisabled();
      expect(denied.pairThrough).not.toHaveBeenCalled();
      expect(denied.link).not.toHaveBeenCalled();
    }
    boundary.pairThrough.mockResolvedValueOnce(
      AsyncResult.success({
        type: "credential",
        urls: ["https://elsewhere.invalid"],
        environmentId: EnvironmentId.make("different"),
        label: "other",
        credential: "MINTED",
        expiresAt: DateTime.makeUnsafe("2027-01-01T00:00:00.000Z"),
      }),
    );
    await using _screen = await renderDialog({
      ...boundary,
      view: {
        ...boundary.view,
        reconnect,
        routes,
      },
    });
    expect(boundary.pairThrough).not.toHaveBeenCalled();
    await userEvent.click(page.getByRole("button", { name: "Reconnect", exact: true }));
    await expect.element(page.getByPlaceholder("Paste the code")).toBeVisible();
    expect(boundary.pairThrough).toHaveBeenCalledWith({
      environmentId: through.viaEnvironmentId,
      input: { environmentId: vmId, access: "auto" },
    });
    expect(boundary.link).not.toHaveBeenCalled();
  });

  it("links a typed address alone", async () => {
    const boundary = setup();
    await using _screen = await renderDialog(boundary);

    await userEvent.fill(
      page.getByPlaceholder("https://box.example.ts.net"),
      "https://other.example",
    );
    await userEvent.fill(
      page.getByPlaceholder("From Sharing & access there, or tess pair"),
      "CODE",
    );
    await userEvent.click(page.getByRole("button", { name: "Link", exact: true }));

    await vi.waitFor(() => expect(boundary.link).toHaveBeenCalledOnce());
    expect(linkInput(boundary)).toMatchObject({ url: "https://other.example" });
    expect(linkInput(boundary)).not.toHaveProperty("expectedEnvironmentId");
  });

  it("in home mode offers the link back only when the target is a chosen home", async () => {
    const homes = ["mac", "ubuntu"];
    {
      const boundary = setup({ homes });
      await using _screen = await renderDialog(boundary, { choice: "ubuntu" });
      await expect.element(page.getByText("Also link ubuntu back to mac")).toBeVisible();
    }
    {
      const boundary = setup({ homes });
      await using _screen = await renderDialog(boundary, { choice: "cloud" });
      await userEvent.fill(page.getByPlaceholder("Paste the code"), "CODE");
      await expect.element(page.getByText("Also link cloud back to mac")).not.toBeInTheDocument();
      // The worker is still a target: only the reverse link is withheld.
      await userEvent.click(page.getByRole("button", { name: "Link", exact: true }));
      await vi.waitFor(() => expect(boundary.link).toHaveBeenCalledOnce());
      expect(linkInput(boundary)).toMatchObject({
        expectedEnvironmentId: EnvironmentId.make("cloud"),
      });
    }
  });

  it("in home mode starts no link from a machine that is not a chosen home", async () => {
    const boundary = setup({ homes: ["ubuntu"] });
    await using _screen = await renderDialog(boundary, { choice: "ubuntu" });

    await userEvent.fill(page.getByPlaceholder("Paste the code"), "CODE");
    await expect.element(page.getByRole("button", { name: "Link", exact: true })).toBeDisabled();
    // Enter submits the form without the button: the submit itself refuses.
    await userEvent.keyboard("{Enter}");
    expect(boundary.link).not.toHaveBeenCalled();
    await expect.element(page.getByText("Also link ubuntu back to mac")).not.toBeInTheDocument();
  });
});
