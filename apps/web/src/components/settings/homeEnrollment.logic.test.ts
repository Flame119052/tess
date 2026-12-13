import { EnvironmentId, type PeerLinkSummary } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  defaultExcludedSyncTargets,
  matchesEnrollmentPreview,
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

const plan = (input: Partial<HomeEnrollmentInput> = {}) =>
  planHomeEnrollment({
    machines: [machine("Desktop"), machine("Laptop"), machine("cloud")],
    selectedHomes: [id("Desktop")],
    previouslyChosenHomes: [],
    linksByHost: [],
    excludedSyncTargets: [],
    shareConsent: false,
    ...input,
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
      shareConsent: true,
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
      shareConsent: true,
    });

    // Direct settings update for the home itself is preserved...
    expect(result.settings).toEqual([
      { kind: "write", environmentId: id("Desktop"), label: "Desktop", homeIds: [id("Desktop")] },
    ]);
    // ...but nothing is enrolled or enabled from a list that is still loading.
    expect(result.loadingHosts).toEqual([{ environmentId: id("Desktop"), label: "Desktop" }]);
    expect(result.syncEnable).toEqual([]);
    expect(result.syncDisable).toEqual([]);
    expect(result.targets).toEqual([]);
  });

  it("plans no enables from a refreshing (stale) list, even when its links look enableable", () => {
    const result = plan({
      linksByHost: [host("Desktop", [link("cloud")], { state: "refreshing" })],
      shareConsent: true,
    });

    expect(result.refreshingHosts).toEqual([{ environmentId: id("Desktop"), label: "Desktop" }]);
    expect(result.syncEnable).toEqual([]);
    expect(result.targets).toEqual([]);
  });

  it("does not let one offline host block an unrelated loaded host", () => {
    const result = plan({
      selectedHomes: [id("Desktop"), id("Laptop")],
      linksByHost: [host("Desktop", [], { state: "error" }), host("Laptop", [link("cloud")])],
      shareConsent: true,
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

    const consented = plan({ linksByHost, shareConsent: true });
    expect(consented.syncEnable).toEqual([
      { hostId: id("Desktop"), hostLabel: "Desktop", targetId: id("cloud"), targetLabel: "cloud" },
    ]);
    expect(consented.targets).toEqual([
      { environmentId: id("cloud"), label: "cloud", currentlySyncing: false },
    ]);
  });

  it("never lets a worker send, but lets a former home turn sending off", () => {
    // cloud is a worker: its links are read because it was a home before this edit.
    const result = plan({
      linksByHost: [host("cloud", [link("Desktop", { providerLoginSync: true }), link("Laptop")])],
      shareConsent: true,
    });

    expect(result.syncEnable).toEqual([]);
    expect(result.syncDisable).toEqual([
      { hostId: id("cloud"), hostLabel: "cloud", targetId: id("Desktop"), targetLabel: "Desktop" },
    ]);
  });

  it("keeps a per-machine Don't sync opt-out: no turn-on, and a turn-off when already sending", () => {
    const result = plan({
      linksByHost: [host("Desktop", [link("cloud", { providerLoginSync: true }), link("Laptop")])],
      excludedSyncTargets: [id("cloud")],
      shareConsent: true,
    });

    expect(result.syncEnable.map((item) => item.targetId)).toEqual([id("Laptop")]);
    expect(result.syncDisable).toEqual([
      { hostId: id("Desktop"), hostLabel: "Desktop", targetId: id("cloud"), targetLabel: "cloud" },
    ]);
    expect(result.targets).toContainEqual({
      environmentId: id("cloud"),
      label: "cloud",
      currentlySyncing: true,
    });
  });

  it("blocks the call when the host may not set sign-in sync", () => {
    const result = plan({
      linksByHost: [host("Desktop", [link("cloud")], { canSetLoginSync: false })],
      shareConsent: true,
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
      shareConsent: true,
    });
    expect(unknownRecipient.syncEnable).toEqual([]);
    expect(unknownRecipient.syncBlocked).toEqual([
      expect.objectContaining({ targetId: id("cloud"), reason: "destination-unavailable" }),
    ]);

    const offlineRecipient = plan({
      machines: [machine("Desktop"), machine("cloud", { connected: false })],
      linksByHost,
      shareConsent: true,
    });
    expect(offlineRecipient.syncEnable).toEqual([]);
    expect(offlineRecipient.syncBlocked).toEqual([
      expect.objectContaining({ targetId: id("cloud"), reason: "destination-unavailable" }),
    ]);

    const unreadableSource = plan({
      machines: [machine("Desktop", { currentHomeIds: null }), machine("cloud")],
      linksByHost,
      shareConsent: true,
    });
    expect(unreadableSource.syncEnable).toEqual([]);
    expect(unreadableSource.syncBlocked).toEqual([
      expect.objectContaining({ hostId: id("Desktop"), reason: "source-unavailable" }),
    ]);
  });

  it("defaults off targets to excluded in home mode, so reopening cannot re-enable them", () => {
    const linksByHost = [
      host("Desktop", [link("cloud"), link("Laptop", { providerLoginSync: true })]),
    ];

    expect(
      defaultExcludedSyncTargets({ linksByHost, previouslyChosenHomes: [id("Desktop")] }),
    ).toEqual([id("cloud")]);
    // No saved homes yet: consent alone may include a machine for the first time.
    expect(defaultExcludedSyncTargets({ linksByHost, previouslyChosenHomes: [] })).toEqual([]);

    const excluded = defaultExcludedSyncTargets({
      linksByHost,
      previouslyChosenHomes: [id("Desktop")],
    });
    const result = plan({
      previouslyChosenHomes: [id("Desktop")],
      linksByHost,
      excludedSyncTargets: excluded,
      shareConsent: true,
    });
    expect(result.syncEnable).toEqual([]);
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
      shareConsent: true,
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
