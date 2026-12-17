import { EnvironmentId, type PeerLinkSummary } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  fleetSignInSource,
  makeWorkerAttempts,
  planAllWorkers,
  planWorkerRosters,
  planWorkerSources,
  chosenHomeLinksPending,
  matchesEnrollmentPreview,
  enrollmentNeedsRetry,
  planHomeEnrollment,
  type EnrollmentHostLinks,
  type EnrollmentMachine,
  type HomeEnrollmentInput,
} from "./homeEnrollment.logic";

const id = (value: string) => EnvironmentId.make(value);

const machine = (name: string, overrides: Partial<EnrollmentMachine> = {}): EnrollmentMachine => ({
  environmentId: id(name),
  label: name,
  known: true,
  connected: true,
  currentHomeIds: [],
  canWriteSettings: true,
  ...overrides,
});

const link = (target: string, overrides: Partial<PeerLinkSummary> = {}): PeerLinkSummary => ({
  environmentId: id(target),
  label: target,
  urls: [`https://${target}.example.ts.net`],
  access: "full-access",
  linkedAt: DateTime.makeUnsafe("2026-12-01T00:00:00.000Z"),
  expiresAt: DateTime.makeUnsafe("2027-06-01T00:00:00.000Z"),
  lastReachedAt: null,
  lastError: null,
  status: "reachable",
  providerLoginSync: false,
  ...overrides,
});

const host = (
  name: string,
  links: ReadonlyArray<PeerLinkSummary>,
  overrides: Partial<EnrollmentHostLinks> = {},
): EnrollmentHostLinks => ({
  hostId: id(name),
  hostLabel: name,
  canSetLoginSync: true,
  state: "loaded",
  links,
  ...overrides,
});

const choice = (source = "Desktop", target = "cloud", enabled = true) => ({
  hostId: id(source),
  targetId: id(target),
  enabled,
  linkedAt: DateTime.toEpochMillis(link(target).linkedAt),
});

const plan = (input: Partial<HomeEnrollmentInput> = {}) =>
  planHomeEnrollment({
    machines: [machine("Desktop"), machine("Laptop"), machine("cloud")],
    selectedHomes: [id("Desktop")],
    previouslyChosenHomes: [],
    linksByHost: [],
    signInChoices: [],
    ...input,
  });

it("keeps link permissions from enabling a route that the receiver has explicitly excluded", () => {
  for (const signInSource of [
    { mode: "off" as const },
    { mode: "home" as const, environmentId: id("Laptop") },
  ]) {
    const blocked = plan({
      machines: [machine("Desktop"), machine("cloud", { signInSource })],
      linksByHost: [host("Desktop", [link("cloud")])],
      signInChoices: [choice()],
    });
    expect(blocked.routes[0]?.blocked).toBe("source-restricted");
    expect(blocked.syncEnable).toHaveLength(0);
    expect(blocked.syncBlocked[0]?.reason).toBe("source-restricted");
  }
});

describe("matchesEnrollmentPreview", () => {
  it("requires the same settled link, access and sign-in choice at save", () => {
    const preview = host("Desktop", [link("cloud"), link("Laptop")]);
    expect(matchesEnrollmentPreview(preview, [link("Laptop"), link("cloud")])).toBe(true);
    expect(matchesEnrollmentPreview(preview, [link("cloud")])).toBe(false);
    expect(matchesEnrollmentPreview({ ...preview, state: "refreshing" }, preview.links)).toBe(
      false,
    );
    for (const changed of [
      link("cloud", { access: "approval-required" }),
      link("cloud", { providerLoginSync: true }),
      link("cloud", { linkedAt: DateTime.makeUnsafe("2026-12-03T00:00:00.000Z") }),
    ]) {
      expect(matchesEnrollmentPreview(preview, [link("Laptop"), changed])).toBe(false);
    }
  });
});

describe("planHomeEnrollment settings", () => {
  it("enrolls chosen homes and known full-access destinations with the same list, nothing unrelated", () => {
    const result = plan({
      machines: [
        machine("Desktop"),
        machine("Laptop"),
        machine("cloud", { known: false, connected: false, currentHomeIds: null }),
      ],
      selectedHomes: [id("Desktop"), id("Laptop")],
      linksByHost: [
        host("Desktop", [link("cloud"), link("stray", { access: "approval-required" })]),
      ],
    });

    expect(result.settings).toEqual([
      {
        kind: "write",
        environmentId: id("Desktop"),
        label: "Desktop",
        homeIds: [id("Desktop"), id("Laptop")],
      },
      {
        kind: "write",
        environmentId: id("Laptop"),
        label: "Laptop",
        homeIds: [id("Desktop"), id("Laptop")],
      },
      // cloud is known only through the link here: named, but no RPC path writes its settings.
      { kind: "blocked", environmentId: id("cloud"), label: "cloud", reason: "unknown-machine" },
    ]);
    // A below-full-access machine is never a trusted destination.
    expect(result.settings.map((item) => item.environmentId)).not.toContain(id("stray"));
  });

  it("plans nothing for uncertain settings or an unreadable link list", () => {
    const result = plan({
      machines: [
        machine("Desktop", { currentHomeIds: null }),
        machine("Laptop"),
        machine("cloud", { known: true, connected: false }),
      ],
      selectedHomes: [id("Desktop"), id("Laptop")],
      linksByHost: [host("Desktop", [], { state: "error" })],
      signInChoices: [choice()],
    });

    expect(result.settings).toContainEqual({
      kind: "blocked",
      environmentId: id("Desktop"),
      label: "Desktop",
      reason: "uncertain-settings",
    });
    expect(result.uncertainHosts).toEqual([{ environmentId: id("Desktop"), label: "Desktop" }]);
    expect(result.syncEnable).toEqual([]);
    expect(result.syncDisable).toEqual([]);
    // cloud was only reachable through Desktop's unreadable list: not enrolled, not claimed.
    expect(result.settings.map((item) => item.environmentId)).not.toContain(id("cloud"));
  });

  it("still writes a home's settings while its links load, but plans no link changes yet", () => {
    const result = plan({
      linksByHost: [host("Desktop", [link("cloud")], { state: "loading" })],
      signInChoices: [choice()],
    });

    // Direct settings update for the home itself is preserved...
    expect(result.settings).toEqual([
      { kind: "write", environmentId: id("Desktop"), label: "Desktop", homeIds: [id("Desktop")] },
    ]);
    // ...but nothing is enrolled or enabled from a list that is still loading.
    expect(result.loadingHosts).toEqual([{ environmentId: id("Desktop"), label: "Desktop" }]);
    expect(result.syncEnable).toEqual([]);
    expect(result.syncDisable).toEqual([]);
    expect(result.routes).toEqual([]);
  });

  it("plans no enables from a refreshing (stale) list, even when its links look enableable", () => {
    const result = plan({
      linksByHost: [host("Desktop", [link("cloud")], { state: "refreshing" })],
      signInChoices: [choice()],
    });

    expect(result.refreshingHosts).toEqual([{ environmentId: id("Desktop"), label: "Desktop" }]);
    expect(result.syncEnable).toEqual([]);
    expect(result.routes).toEqual([]);
  });

  it("does not let one offline host block an unrelated loaded host", () => {
    const result = plan({
      selectedHomes: [id("Desktop"), id("Laptop")],
      linksByHost: [host("Desktop", [], { state: "error" }), host("Laptop", [link("cloud")])],
      signInChoices: [choice("Laptop")],
    });

    expect(result.uncertainHosts).toEqual([{ environmentId: id("Desktop"), label: "Desktop" }]);
    expect(result.syncEnable).toEqual([
      { hostId: id("Laptop"), hostLabel: "Laptop", targetId: id("cloud"), targetLabel: "cloud" },
    ]);
    expect(result.settings.map((item) => item.environmentId)).toContain(id("Desktop"));
  });

  it("reports an unavailable destination instead of writing it", () => {
    const result = plan({
      linksByHost: [host("Desktop", [link("cloud")])],
      machines: [machine("Desktop"), machine("cloud", { connected: false })],
    });

    expect(result.settings).toContainEqual({
      kind: "blocked",
      environmentId: id("cloud"),
      label: "cloud",
      reason: "not-connected",
    });
  });

  it("needs no write when a machine already has the chosen list", () => {
    const homes = [id("Desktop"), id("Laptop")];
    const result = plan({
      machines: [machine("Desktop", { currentHomeIds: homes }), machine("Laptop")],
      selectedHomes: homes,
    });

    expect(result.settings).toContainEqual({
      kind: "already",
      environmentId: id("Desktop"),
      label: "Desktop",
    });
  });
});

describe("planHomeEnrollment sign-in sharing", () => {
  it("turns on only with consent, only from a chosen home, only to included full-access machines", () => {
    const linksByHost = [
      host("Desktop", [link("cloud"), link("Laptop", { access: "approval-required" })]),
    ];

    expect(plan({ linksByHost }).syncEnable).toEqual([]);

    const consented = plan({ linksByHost, signInChoices: [choice()] });
    expect(consented.syncEnable).toEqual([
      { hostId: id("Desktop"), hostLabel: "Desktop", targetId: id("cloud"), targetLabel: "cloud" },
    ]);
    expect(consented.routes.map((route) => [route.targetId, route.enabled, route.blocked])).toEqual(
      [
        [id("cloud"), true, null],
        [id("Laptop"), false, "full-access-required"],
      ],
    );
  });

  it("never lets a worker send, but lets a former home turn sending off", () => {
    // cloud is a worker: its links are read because it was a home before this edit.
    const result = plan({
      linksByHost: [host("cloud", [link("Desktop", { providerLoginSync: true }), link("Laptop")])],
      signInChoices: [choice()],
    });

    expect(result.syncEnable).toEqual([]);
    expect(result.syncDisable).toEqual([
      { hostId: id("cloud"), hostLabel: "cloud", targetId: id("Desktop"), targetLabel: "Desktop" },
    ]);
  });

  it("turns one link off and another on independently", () => {
    const result = plan({
      linksByHost: [host("Desktop", [link("cloud", { providerLoginSync: true }), link("Laptop")])],
      signInChoices: [choice("Desktop", "cloud", false), choice("Desktop", "Laptop")],
    });

    expect(result.syncEnable.map((item) => item.targetId)).toEqual([id("Laptop")]);
    expect(result.syncDisable).toEqual([
      { hostId: id("Desktop"), hostLabel: "Desktop", targetId: id("cloud"), targetLabel: "cloud" },
    ]);
    expect(result.routes[0]?.enabled).toBe(false);
  });

  it("blocks the call when the host may not set sign-in sync", () => {
    const result = plan({
      linksByHost: [host("Desktop", [link("cloud")], { canSetLoginSync: false })],
      signInChoices: [choice()],
    });

    expect(result.syncEnable).toEqual([]);
    expect(result.syncBlocked).toEqual([
      {
        hostId: id("Desktop"),
        hostLabel: "Desktop",
        targetId: id("cloud"),
        targetLabel: "cloud",
        enabled: true,
        reason: "no-permission",
      },
    ]);
  });

  it("never enables to an unknown or offline recipient, or from an unreadable source", () => {
    const linksByHost = [host("Desktop", [link("cloud")])];

    const unknownRecipient = plan({
      machines: [machine("Desktop"), machine("cloud", { known: false, currentHomeIds: null })],
      linksByHost,
      signInChoices: [choice()],
    });
    expect(unknownRecipient.syncEnable).toEqual([]);
    expect(unknownRecipient.syncBlocked).toEqual([
      expect.objectContaining({ targetId: id("cloud"), reason: "destination-unavailable" }),
    ]);

    const offlineRecipient = plan({
      machines: [machine("Desktop"), machine("cloud", { connected: false })],
      linksByHost,
      signInChoices: [choice()],
    });
    expect(offlineRecipient.syncEnable).toEqual([]);
    expect(offlineRecipient.syncBlocked).toEqual([
      expect.objectContaining({ targetId: id("cloud"), reason: "destination-unavailable" }),
    ]);

    const unreadableSource = plan({
      machines: [machine("Desktop", { currentHomeIds: null }), machine("cloud")],
      linksByHost,
      signInChoices: [choice()],
    });
    expect(unreadableSource.syncEnable).toEqual([]);
    expect(unreadableSource.syncBlocked).toEqual([
      expect.objectContaining({ hostId: id("Desktop"), reason: "source-unavailable" }),
    ]);
  });

  it("keeps existing on and off choices on reopen, even when a new link arrives", () => {
    const result = plan({
      previouslyChosenHomes: [id("Desktop")],
      linksByHost: [host("Desktop", [link("cloud"), link("Laptop", { providerLoginSync: true })])],
    });
    expect(result.routes.map((route) => route.enabled)).toEqual([false, true]);
    expect(result.syncEnable).toEqual([]);
    expect(result.syncDisable).toEqual([]);
  });

  it("does not treat a missing setting as a confirmed off switch", () => {
    const { providerLoginSync: _, ...oldLink } = link("cloud");
    const result = plan({ linksByHost: [host("Desktop", [oldLink])], signInChoices: [choice()] });
    expect(result.syncEnable).toEqual([]);
    expect(result.syncBlocked[0]?.reason).toBe("update-required");
  });

  it("clearing the roster re-enrolls former homes and their workers, and stops former senders", () => {
    const roster = [id("Desktop"), id("Laptop")];
    const result = plan({
      machines: [
        machine("Desktop", { currentHomeIds: roster }),
        machine("Laptop", { currentHomeIds: roster }),
        machine("cloud", { currentHomeIds: roster }),
      ],
      selectedHomes: [],
      previouslyChosenHomes: roster,
      linksByHost: [host("Desktop", [link("cloud", { providerLoginSync: true })])],
      signInChoices: [choice()],
    });

    expect(result.settings).toEqual([
      { kind: "write", environmentId: id("Desktop"), label: "Desktop", homeIds: [] },
      { kind: "write", environmentId: id("Laptop"), label: "Laptop", homeIds: [] },
      { kind: "write", environmentId: id("cloud"), label: "cloud", homeIds: [] },
    ]);
    expect(result.syncEnable).toEqual([]);
    expect(result.syncDisable).toEqual([
      { hostId: id("Desktop"), hostLabel: "Desktop", targetId: id("cloud"), targetLabel: "cloud" },
    ]);
  });
});

describe("explicit sharing by home and destination", () => {
  const homes = [id("Desktop"), id("Laptop")];
  const selected = {
    hostId: id("Desktop"),
    targetId: id("cloud"),
    enabled: true,
    linkedAt: DateTime.toEpochMillis(link("cloud").linkedAt),
  };
  it("enables exactly the selected link even when the same worker has two homes", () => {
    const result = plan({
      selectedHomes: homes,
      previouslyChosenHomes: homes,
      linksByHost: [
        host("Desktop", [link("cloud"), link("Laptop")]),
        host("Laptop", [link("cloud")]),
      ],
      signInChoices: [selected],
    });
    expect(result.syncEnable).toEqual([
      { hostId: id("Desktop"), hostLabel: "Desktop", targetId: id("cloud"), targetLabel: "cloud" },
    ]);
    expect(result.syncDisable).toEqual([]);
  });

  it("never changes a saved opt-in from another home", () => {
    const result = plan({
      selectedHomes: homes,
      previouslyChosenHomes: homes,
      linksByHost: homes.map((h) => host(h, [link("cloud", { providerLoginSync: true })])),
      signInChoices: [{ ...selected, enabled: false }],
    });
    expect(result.syncDisable.map((x) => x.hostId)).toEqual([id("Desktop")]);
    expect(result.syncEnable).toEqual([]);
  });

  it.each(["expired", "unreachable"] as const)(
    "blocks a new opt-in on a %s link but still permits off",
    (status) => {
      const listed = (enabled: boolean) =>
        plan({
          linksByHost: [host("Desktop", [link("cloud", { status, providerLoginSync: !enabled })])],
          signInChoices: [{ ...selected, enabled }],
        });
      expect(listed(true).syncEnable).toEqual([]);
      expect(listed(true).syncBlocked[0]?.reason).toBe("link-unavailable");
      expect(listed(false).syncDisable).toHaveLength(1);
    },
  );

  it("does not transfer consent across a new pairing or silently discard an absent choice", () => {
    for (const links of [
      [],
      [link("cloud", { linkedAt: DateTime.makeUnsafe("2026-12-05T00:00:00.000Z") })],
    ]) {
      const result = plan({ linksByHost: [host("Desktop", links)], signInChoices: [selected] });
      expect(result.syncEnable).toEqual([]);
      expect(result.syncBlocked[0]?.reason).toBe("link-changed");
    }
  });

  it("recognizes a grant or availability transition while reviewing a draft", () => {
    const preview = host("Desktop", [link("cloud")]);
    expect(matchesEnrollmentPreview(preview, [link("cloud", { status: "expired" })])).toBe(false);
    expect(
      matchesEnrollmentPreview(preview, [
        link("cloud", { expiresAt: DateTime.makeUnsafe("2026-12-08T00:00:00.000Z") }),
      ]),
    ).toBe(false);
  });
});

describe("enrollmentNeedsRetry", () => {
  it("confirms a saved switch even while another machine is offline", () => {
    const ids = [id("Desktop")];
    const result = plan({
      machines: [
        machine("Desktop", { currentHomeIds: ids }),
        machine("Laptop", { currentHomeIds: ids }),
        machine("cloud", { connected: false }),
      ],
      previouslyChosenHomes: ids,
      linksByHost: [host("Desktop", [link("Laptop"), link("cloud")])],
      signInChoices: [choice("Desktop", "Laptop")],
    });
    expect(result.settings.some((item) => item.kind === "blocked")).toBe(true);
    expect(result.syncEnable).toHaveLength(1);
    expect(enrollmentNeedsRetry(result, false, [])).toBe(false);
    expect(enrollmentNeedsRetry(result, true, [])).toBe(true);
  });
  it("retains explicitly blocked changes and removed senders whose links could not be checked", () => {
    const result = plan({ linksByHost: [host("Desktop", [], { state: "error" })] });
    expect(enrollmentNeedsRetry(result, false, [])).toBe(false);
    expect(enrollmentNeedsRetry(result, true, [id("Desktop")])).toBe(true);
    expect(enrollmentNeedsRetry(plan({ signInChoices: [choice()] }), false, [])).toBe(true);
  });
});

it("waits for a chosen home's links so its machines get the home list in the same save", () => {
  // Studio's links are in and name the worker; Laptop's are still loading.
  const reading = plan({
    machines: [machine("Studio"), machine("Laptop"), machine("worker")],
    selectedHomes: [id("Studio"), id("Laptop")],
    linksByHost: [
      host("Studio", [link("worker")]),
      host("Laptop", [link("worker")], { state: "loading" }),
    ],
  });
  expect(chosenHomeLinksPending(reading, [id("Studio"), id("Laptop")])).toBe(true);

  const loaded = plan({
    machines: [machine("Studio"), machine("Laptop"), machine("worker")],
    selectedHomes: [id("Studio"), id("Laptop")],
    linksByHost: [host("Studio", [link("worker")]), host("Laptop", [link("worker")])],
  });
  expect(chosenHomeLinksPending(loaded, [id("Studio"), id("Laptop")])).toBe(false);
  expect(loaded.settings.map((item) => [item.environmentId, item.kind])).toEqual([
    [id("Studio"), "write"],
    [id("Laptop"), "write"],
    [id("worker"), "write"],
  ]);
  // A home being dropped may still be loading; that blocks a removal, not this save.
  expect(
    chosenHomeLinksPending(plan({ linksByHost: [host("Laptop", [], { state: "refreshing" })] }), [
      id("Desktop"),
    ]),
  ).toBe(false);
});

describe("planAllWorkers", () => {
  const studio = EnvironmentId.make("studio");
  const laptop = EnvironmentId.make("laptop");
  it("is one choice for every chosen home, written only where it differs", () => {
    const homes = [
      { environmentId: studio, supported: true, enabled: true },
      { environmentId: laptop, supported: true, enabled: false },
    ];
    expect(planAllWorkers([studio, laptop], homes, null)).toEqual({
      supported: true,
      value: false,
      writes: [studio],
    });
    expect(planAllWorkers([studio, laptop], homes, true).writes).toEqual([laptop]);
  });

  it("is not offered while a chosen home cannot honor it", () => {
    const plan = planAllWorkers(
      [studio, laptop],
      [
        { environmentId: studio, supported: true, enabled: false },
        { environmentId: laptop, supported: false, enabled: false },
      ],
      true,
    );
    expect(plan.supported).toBe(false);
    expect(plan.writes).toEqual([]);
  });
});

describe("planWorkerRosters", () => {
  const studio = EnvironmentId.make("studio");
  const laptop = EnvironmentId.make("laptop");
  const workshop = EnvironmentId.make("workshop");
  const spare = EnvironmentId.make("spare");
  const other = EnvironmentId.make("other");
  const link = (environmentId: EnvironmentId) => ({
    environmentId,
    access: "full-access" as const,
    status: "reachable" as const,
    relinkRequired: false,
  });
  const machine = (environmentId: EnvironmentId, homeIds: ReadonlyArray<EnvironmentId> | null) => ({
    environmentId,
    connected: true,
    writable: true,
    homeIds,
  });

  it("gives a new worker the home list, refreshes an older one, and leaves another fleet alone", () => {
    expect(
      planWorkerRosters({
        primaryId: studio,
        roster: [studio, laptop],
        allWorkers: true,
        links: [link(laptop), link(workshop), link(spare), link(other)],
        machines: [
          machine(laptop, []),
          machine(workshop, []),
          machine(spare, [studio]),
          machine(other, [EnvironmentId.make("elsewhere")]),
        ],
      }),
    ).toEqual([workshop, spare]);
  });

  it("enrolls nobody unless the home sends to every worker", () => {
    expect(
      planWorkerRosters({
        primaryId: studio,
        roster: [studio],
        allWorkers: false,
        links: [link(workshop)],
        machines: [machine(workshop, [])],
      }),
    ).toEqual([]);
  });

  it("writes nothing from a worker, or before the links or settings are known", () => {
    const machines = [machine(workshop, [])];
    expect(
      planWorkerRosters({
        primaryId: workshop,
        roster: [studio],
        allWorkers: true,
        links: [link(spare)],
        machines,
      }),
    ).toEqual([]);
    expect(
      planWorkerRosters({
        primaryId: studio,
        roster: [studio],
        allWorkers: true,
        links: null,
        machines,
      }),
    ).toEqual([]);
    expect(
      planWorkerRosters({
        primaryId: studio,
        roster: [studio],
        allWorkers: true,
        links: [link(workshop)],
        machines: [machine(workshop, null)],
      }),
    ).toEqual([]);
  });
});

describe("fleet main home and backups", () => {
  const studio = EnvironmentId.make("studio");
  const laptop = EnvironmentId.make("laptop");
  const spare = EnvironmentId.make("spare");
  const workshop = EnvironmentId.make("workshop");
  const elsewhere = EnvironmentId.make("elsewhere");
  const roster = [studio, laptop];
  const withBackups = { mode: "home" as const, environmentId: studio, backups: [laptop] };

  it("leaves a worker’s explicit one-home choice in place across reorder and reconnect", () => {
    const fixed = { mode: "home" as const, environmentId: laptop, backups: [] };
    expect(fleetSignInSource(roster, fixed, true)).toBeNull();
    expect(fleetSignInSource([laptop, studio], fixed, true)).toBeNull();
    expect(fleetSignInSource(roster, fixed, false)).toBeNull();
  });

  it("points a default or in-fleet worker at the main home with the rest as backups", () => {
    expect(fleetSignInSource(roster, undefined, true)).toEqual(withBackups);
    expect(fleetSignInSource(roster, { mode: "linked" }, true)).toEqual(withBackups);
    expect(fleetSignInSource(roster, { mode: "home", environmentId: laptop }, true)).toEqual(
      withBackups,
    );
    expect(fleetSignInSource(roster, withBackups, true)).toBeNull();
    // The main home changed: workers follow the new order.
    expect(fleetSignInSource([laptop, studio], withBackups, true)).toEqual({
      mode: "home",
      environmentId: laptop,
      backups: [studio],
    });
  });

  it("keeps a worker's own Off and a home outside the fleet, and needs two homes", () => {
    expect(fleetSignInSource(roster, { mode: "off" }, true)).toBeNull();
    expect(fleetSignInSource(roster, { mode: "home", environmentId: elsewhere }, true)).toBeNull();
    expect(fleetSignInSource([studio], undefined, true)).toBeNull();
  });

  it("turning backups off leaves each worker its main home alone, and changes nothing else", () => {
    expect(fleetSignInSource(roster, withBackups, false)).toEqual({
      mode: "home",
      environmentId: studio,
    });
    expect(fleetSignInSource(roster, undefined, false)).toBeNull();
    expect(fleetSignInSource(roster, { mode: "home", environmentId: studio }, false)).toBeNull();
  });

  const link = (environmentId: EnvironmentId) => ({
    environmentId,
    access: "full-access" as const,
    status: "reachable" as const,
    relinkRequired: false,
  });
  const machine = (
    environmentId: EnvironmentId,
    overrides: Partial<Parameters<typeof planWorkerSources>[0]["machines"][number]> = {},
  ) => ({
    environmentId,
    connected: true,
    writable: true,
    homeIds: roster,
    signInSource: undefined,
    supportsBackups: true,
    ...overrides,
  });

  it("reaches new and enrolled workers, never an older server, another fleet or an unknown one", () => {
    expect(
      planWorkerSources({
        primaryId: studio,
        roster,
        allWorkers: true,
        backups: true,
        links: [
          link(laptop),
          link(spare),
          link(workshop),
          link(elsewhere),
          link(EnvironmentId.make("old")),
        ],
        mainLinks: [link(spare)],
        machines: [
          machine(laptop),
          machine(spare, { homeIds: [] }),
          machine(workshop, { signInSource: { mode: "off" } }),
          machine(elsewhere, { homeIds: [elsewhere] }),
          machine(EnvironmentId.make("old"), { supportsBackups: false }),
        ],
      }),
    ).toEqual([{ environmentId: spare, source: withBackups }]);
    expect(
      planWorkerSources({
        primaryId: studio,
        roster,
        allWorkers: true,
        backups: true,
        links: [{ ...link(spare), relinkRequired: true }],
        mainLinks: [link(spare)],
        machines: [machine(spare)],
      }),
    ).toEqual([]);
  });

  it("turns backups on only with the home-wide choice, and off without it", () => {
    const input = {
      primaryId: studio,
      roster,
      links: [link(spare)],
      mainLinks: [link(spare)],
    };
    expect(
      planWorkerSources({ ...input, allWorkers: false, backups: true, machines: [machine(spare)] }),
    ).toEqual([]);
    expect(
      planWorkerSources({
        ...input,
        allWorkers: false,
        backups: false,
        machines: [machine(spare, { signInSource: withBackups })],
      }),
    ).toEqual([{ environmentId: spare, source: { mode: "home", environmentId: studio } }]);
  });

  it("never points a worker at a main home that has no usable link to it", () => {
    const fromLaptop = {
      primaryId: laptop,
      roster,
      allWorkers: true,
      backups: true,
      links: [link(spare)],
      machines: [machine(spare, { signInSource: { mode: "home", environmentId: laptop } })],
    };
    expect(planWorkerSources({ ...fromLaptop, mainLinks: [] })).toEqual([]);
    expect(planWorkerSources({ ...fromLaptop, mainLinks: null })).toEqual([]);
    expect(
      planWorkerSources({ ...fromLaptop, mainLinks: [{ ...link(spare), status: "expired" }] }),
    ).toEqual([]);
    expect(planWorkerSources({ ...fromLaptop, mainLinks: [link(spare)] })).toEqual([
      { environmentId: spare, source: withBackups },
    ]);
  });

  it("follows the fleet when the main home is replaced or leaves the list", () => {
    // The main home left the list: a fleet-made source moves to the new first home.
    expect(fleetSignInSource([laptop], withBackups, true)).toEqual({
      mode: "home",
      environmentId: laptop,
    });
    expect(fleetSignInSource([laptop, spare], withBackups, true)).toEqual({
      mode: "home",
      environmentId: laptop,
      backups: [spare],
    });
    expect(fleetSignInSource([laptop, spare], withBackups, false)).toEqual({
      mode: "home",
      environmentId: laptop,
    });
  });
});

describe("worker write attempts", () => {
  it("runs a change again after it left the plan and came back", () => {
    const attempts = makeWorkerAttempts();
    expect(attempts.begin("spare", "backups-on")).toBe(true);
    expect(attempts.finish("spare", "backups-on", false)).toBe(false);
    expect(attempts.begin("spare", "backups-on")).toBe(false);
    attempts.prune(new Set(["backups-off"]));
    expect(attempts.begin("spare", "backups-off")).toBe(true);
    attempts.finish("spare", "backups-off", false);
    attempts.prune(new Set(["backups-on"]));
    expect(attempts.begin("spare", "backups-on")).toBe(true);
  });

  it("sends one write per worker at a time and asks for another pass for the one it held back", () => {
    const attempts = makeWorkerAttempts();
    expect(attempts.begin("spare", "first")).toBe(true);
    expect(attempts.begin("spare", "second")).toBe(false);
    expect(attempts.begin("workshop", "first-workshop")).toBe(true);
    expect(attempts.finish("spare", "first", false)).toBe(true);
    expect(attempts.begin("spare", "second")).toBe(true);
  });

  it("retries a write that failed to send", () => {
    const attempts = makeWorkerAttempts();
    attempts.begin("spare", "change");
    attempts.finish("spare", "change", true);
    expect(attempts.begin("spare", "change")).toBe(true);
  });
});
