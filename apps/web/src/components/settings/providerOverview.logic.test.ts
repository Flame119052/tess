import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildProviderOverview,
  providerOverviewLabel,
  type ProviderOverviewMachineInput,
} from "./providerOverview.logic";

const checkedAt = "2026-12-13T10:00:00.000Z";
const mac = EnvironmentId.make("mac");
const dell = EnvironmentId.make("dell");
const vps = EnvironmentId.make("vps");

function provider(overrides: Partial<ServerProvider> = {}): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    ...overrides,
  };
}

function claude(overrides: Partial<ServerProvider> = {}): ServerProvider {
  return provider({
    instanceId: ProviderInstanceId.make("claudeAgent"),
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName: "Claude",
    ...overrides,
  });
}

function machine(
  environmentId: EnvironmentId,
  overrides: Partial<ProviderOverviewMachineInput> = {},
): ProviderOverviewMachineInput {
  return {
    environmentId,
    label: String(environmentId).toUpperCase(),
    connected: true,
    providers: [],
    instances: {},
    ...overrides,
  };
}

const groupFor = (overview: ReturnType<typeof buildProviderOverview>, key: string) => {
  const group = overview.groups.find((candidate) => candidate.key === key);
  if (!group) throw new Error(`missing group ${key}`);
  return group;
};

describe("buildProviderOverview", () => {
  it("builds one row per provider across machines, naming each machine's state", () => {
    const overview = buildProviderOverview({
      machines: [
        machine(mac, { providers: [provider()] }),
        machine(dell, {
          providers: [provider({ auth: { status: "unauthenticated" }, status: "error" })],
        }),
        machine(vps, { providers: [provider({ installed: false, status: "error" })] }),
      ],
    });

    const codex = groupFor(overview, "codex");
    expect(overview.groups.filter((group) => group.driver === "codex")).toHaveLength(1);
    expect(codex.label).toBe("Codex");
    expect(codex.machines.map((entry) => [entry.environmentId, entry.accounts[0]?.state])).toEqual([
      [mac, "ready"],
      [dell, "signedOut"],
      [vps, "notInstalled"],
    ]);
    expect(codex.readyMachines).toBe(1);
    // A default account that was never set up and isn't installed is not in use there.
    expect(codex.activeMachines).toBe(2);
  });

  it("keeps an OpenDesign account visible when the driver needs its key before it starts", () => {
    const driver = ProviderDriverKind.make("opendesign");
    const instanceId = ProviderInstanceId.make("opendesign");
    const overview = buildProviderOverview({
      machines: [
        machine(dell, {
          providers: [
            provider({
              driver,
              instanceId,
              enabled: false,
              installed: false,
              availability: "unavailable",
              status: "error",
              auth: { status: "unknown" },
            }),
          ],
          instances: { [instanceId]: { driver, enabled: true } },
        }),
      ],
    });
    const group = groupFor(overview, "opendesign");
    expect(group.machines[0]?.accounts[0]?.state).toBe("signedOut");
    expect(group.activeMachines).toBe(1);
  });

  it("keeps two accounts of one provider on one machine apart", () => {
    const overview = buildProviderOverview({
      machines: [
        machine(mac, {
          providers: [
            provider(),
            provider({
              instanceId: ProviderInstanceId.make("codex_work"),
              displayName: "Work",
              auth: { status: "authenticated", email: "work@example.com" },
            }),
          ],
          instances: {
            codex_work: { driver: ProviderDriverKind.make("codex"), displayName: "Work" },
          },
        }),
      ],
    });

    const accounts = groupFor(overview, "codex").machines[0]!.accounts;
    expect(accounts.map((account) => [account.instanceId, account.label, account.email])).toEqual([
      ["codex", "Codex", undefined],
      ["codex_work", "Work", "work@example.com"],
    ]);
  });

  it("splits ACP registry agents by agent id", () => {
    const acp = ProviderDriverKind.make("acpRegistry");
    const overview = buildProviderOverview({
      machines: [
        machine(mac, {
          providers: [
            provider({
              driver: acp,
              instanceId: ProviderInstanceId.make("goose"),
              displayName: "Goose",
            }),
            provider({
              driver: acp,
              instanceId: ProviderInstanceId.make("kimi"),
              displayName: "Kimi",
            }),
          ],
          instances: {
            goose: { driver: acp, config: { agentId: "goose" } },
            kimi: { driver: acp, config: { agentId: "kimi-cli" } },
          },
        }),
      ],
    });

    expect(
      overview.groups
        .filter((group) => group.driver === "acpRegistry")
        .map((group) => [group.key, group.label]),
    ).toEqual([
      ["acpRegistry:goose", "Goose"],
      ["acpRegistry:kimi-cli", "Kimi"],
    ]);
  });

  it("shows machines without the provider as not present and offline machines as a machine issue", () => {
    const overview = buildProviderOverview({
      machines: [
        machine(mac, { providers: [provider()] }),
        machine(dell),
        machine(vps, { connected: false, providers: [provider()] }),
      ],
    });

    const codex = groupFor(overview, "codex");
    expect(codex.machines.map((entry) => [entry.environmentId, entry.state])).toEqual([
      [mac, "connected"],
      [dell, "notPresent"],
      [vps, "offline"],
    ]);
    expect(codex.problem).toMatchObject({ kind: "offline", environmentId: vps });
  });

  it("names a provider the main home lacks, but drops that note once the home has it", () => {
    const onlyElsewhere = buildProviderOverview({
      homeEnvironmentId: mac,
      machines: [machine(mac), machine(dell, { providers: [provider()] })],
    });
    expect(groupFor(onlyElsewhere, "codex").onlyOn.map((entry) => entry.label)).toEqual(["DELL"]);

    const atHome = buildProviderOverview({
      homeEnvironmentId: mac,
      machines: [machine(mac, { providers: [provider()] }), machine(dell)],
    });
    expect(groupFor(atHome, "codex").onlyOn).toEqual([]);
  });

  it("names exactly one problem per provider, choosing the most actionable", () => {
    const overview = buildProviderOverview({
      machines: [
        machine(mac, { providers: [provider({ installed: false, status: "error" })] }),
        machine(dell, {
          providers: [
            provider({
              auth: { status: "unauthenticated" },
              status: "error",
              message: "Codex CLI is not authenticated.",
            }),
          ],
        }),
        machine(vps, { providers: [provider({ status: "warning" })] }),
      ],
    });

    const codex = groupFor(overview, "codex");
    expect(codex.problem).toMatchObject({
      kind: "signedOut",
      environmentId: dell,
      environmentLabel: "DELL",
      instanceId: "codex",
      message: "Codex CLI is not authenticated.",
    });
    expect(codex.otherProblems).toBe(1);
  });

  it("reports a configured account that is not installed", () => {
    const overview = buildProviderOverview({
      machines: [
        machine(mac, {
          providers: [provider({ installed: false, status: "error" })],
          instances: {
            codex: {
              driver: ProviderDriverKind.make("codex"),
              config: { binaryPath: "/opt/codex" },
            },
          },
        }),
      ],
    });

    expect(groupFor(overview, "codex").problem).toMatchObject({
      kind: "notInstalled",
      environmentId: mac,
    });
  });

  it("leaves providers that are on by default but installed nowhere in the add list", () => {
    const devin = ProviderDriverKind.make("devin");
    const overview = buildProviderOverview({
      machines: [
        machine(mac, {
          providers: [
            provider(),
            provider({
              driver: devin,
              instanceId: ProviderInstanceId.make("devin"),
              installed: false,
              status: "error",
            }),
          ],
        }),
        machine(dell, {
          providers: [
            provider({
              driver: devin,
              instanceId: ProviderInstanceId.make("devin"),
              installed: false,
              status: "error",
            }),
          ],
        }),
      ],
    });

    expect(overview.groups.map((group) => group.key)).toEqual(["codex"]);
    expect(overview.unused.map((entry) => entry.driver)).toContain("devin");
  });

  it("prefers a failed run over a sign-in problem", () => {
    const overview = buildProviderOverview({
      machines: [
        machine(mac, { providers: [provider({ auth: { status: "unauthenticated" } })] }),
        machine(dell, { providers: [provider({ status: "error", message: "Crashed." })] }),
      ],
    });

    expect(groupFor(overview, "codex").problem).toMatchObject({
      kind: "error",
      environmentId: dell,
    });
  });

  it("does not report a disabled account as a problem", () => {
    const overview = buildProviderOverview({
      machines: [
        machine(mac, { providers: [provider()] }),
        machine(dell, {
          providers: [provider({ enabled: false, installed: false })],
          instances: { codex: { driver: ProviderDriverKind.make("codex"), enabled: false } },
        }),
      ],
    });

    const codex = groupFor(overview, "codex");
    expect(codex.problem).toBeNull();
    expect(codex.machines[1]!.accounts[0]!.state).toBe("disabled");
  });

  it("moves providers nobody uses to the add list", () => {
    const overview = buildProviderOverview({
      machines: [
        machine(mac, {
          providers: [
            provider(),
            claude({ enabled: false }),
            provider({
              driver: ProviderDriverKind.make("devin"),
              instanceId: ProviderInstanceId.make("devin"),
              enabled: false,
              installed: false,
            }),
          ],
        }),
      ],
    });

    expect(overview.groups.map((group) => group.key)).toEqual(["codex"]);
    expect(overview.unused.map((entry) => entry.driver)).toContain("claudeAgent");
    expect(overview.unused.map((entry) => entry.driver)).toContain("devin");
    expect(overview.unused.map((entry) => entry.driver)).not.toContain("codex");
    expect(overview.unused.find((entry) => entry.driver === "claudeAgent")).toMatchObject({
      label: "Claude",
      hasDefaultInstance: true,
    });
  });

  it("keeps a provider that is configured but turned off everywhere", () => {
    const overview = buildProviderOverview({
      machines: [
        machine(mac, {
          providers: [claude({ enabled: false })],
          instances: {
            claudeAgent: {
              driver: ProviderDriverKind.make("claudeAgent"),
              enabled: false,
              displayName: "Claude Work",
            },
          },
        }),
      ],
    });

    expect(groupFor(overview, "claudeAgent").machines[0]!.accounts[0]!.label).toBe("Claude Work");
  });

  it("marks accounts excluded from sign-in sync", () => {
    const overview = buildProviderOverview({
      machines: [
        machine(mac, {
          providers: [provider()],
          instances: {
            codex: { driver: ProviderDriverKind.make("codex"), syncToLinkedMachines: false },
          },
        }),
      ],
    });

    expect(groupFor(overview, "codex").machines[0]!.accounts[0]!.syncExcluded).toBe(true);
  });

  it("explains each account's sharing readiness and names the machines that need something", () => {
    const overview = buildProviderOverview({
      machines: [
        machine(mac, {
          providers: [provider()],
          credentialSync: [
            {
              instanceId: ProviderInstanceId.make("codex"),
              driver: ProviderDriverKind.make("codex"),
              syncEnabled: true,
              support: "synced",
              sourceLabel: "Office",
              fullAccessMachines: 1,
            },
          ],
        }),
        machine(dell, {
          providers: [provider({ auth: { status: "unauthenticated" } })],
          credentialSync: [
            {
              instanceId: ProviderInstanceId.make("codex"),
              driver: ProviderDriverKind.make("codex"),
              syncEnabled: true,
              support: "synced",
              fullAccessMachines: 1,
            },
          ],
        }),
        machine(vps, {
          providers: [provider({ installed: false, status: "error" })],
          instances: { codex: { driver: ProviderDriverKind.make("codex") } },
          credentialSync: [
            {
              instanceId: ProviderInstanceId.make("codex"),
              driver: ProviderDriverKind.make("codex"),
              syncEnabled: true,
              support: "synced",
              fullAccessMachines: 1,
            },
          ],
        }),
      ],
    });

    const codex = groupFor(overview, "codex");
    expect(codex.machines.map((entry) => entry.accounts[0]?.sharing)).toEqual([
      "readyToShare",
      "needsSignIn",
      "missingCli",
    ]);
    expect(codex.machines[0]!.accounts[0]).toMatchObject({
      syncedFrom: "Office",
      sharingReason: undefined,
    });
    expect(codex.sharing).toEqual({
      sources: ["MAC"],
      signInNeeded: ["DELL"],
      installNeeded: ["VPS"],
      localOnly: [],
    });
  });

  it("keeps sign-in-here and local-only accounts honest instead of calling them ready to share", () => {
    const driver = ProviderDriverKind.make("devin");
    const instanceId = ProviderInstanceId.make("devin");
    const overview = buildProviderOverview({
      machines: [
        machine(mac, {
          providers: [
            provider(),
            provider({
              driver,
              instanceId,
              enabled: true,
              installed: true,
              auth: { status: "authenticated" },
            }),
          ],
          credentialSync: [
            {
              instanceId: ProviderInstanceId.make("codex"),
              driver: ProviderDriverKind.make("codex"),
              syncEnabled: false,
              support: "synced",
              fullAccessMachines: 1,
            },
            {
              instanceId,
              driver,
              syncEnabled: true,
              support: "sign-in-here",
              signInReason: "Devin keeps its login on this machine.",
              fullAccessMachines: 1,
            },
          ],
        }),
      ],
    });

    expect(groupFor(overview, "codex").machines[0]!.accounts[0]).toMatchObject({
      sharing: "localOnly",
    });
    expect(groupFor(overview, "codex").sharing.localOnly).toEqual(["MAC"]);
    expect(groupFor(overview, "devin").machines[0]!.accounts[0]).toMatchObject({
      sharing: "signInHere",
      sharingReason: "Devin keeps its login on this machine.",
    });
  });

  it("carries the tightest pooled usage window for the provider", () => {
    const overview = buildProviderOverview({
      machines: [machine(mac, { providers: [provider()] })],
      usage: new Map([
        [
          ProviderDriverKind.make("codex"),
          [
            { label: "Weekly", remainingPercent: 64 },
            { label: "5 hours", remainingPercent: 12 },
          ],
        ],
      ]),
    });

    expect(groupFor(overview, "codex").usage).toEqual({ label: "5 hours", remainingPercent: 12 });
  });

  it("shows the legacy limited Claude account as plain Claude", () => {
    const overview = buildProviderOverview({
      machines: [
        machine(mac, {
          providers: [claude({ displayName: "Claude (limited t3agent)" })],
          instances: {
            claudeAgent: {
              driver: ProviderDriverKind.make("claudeAgent"),
              displayName: "Claude (limited t3agent)",
            },
          },
        }),
      ],
    });

    expect(groupFor(overview, "claudeAgent").machines[0]!.accounts[0]!.label).toBe("Claude");
  });
});

describe("providerOverviewLabel", () => {
  it("plainly names only the known legacy Claude account", () => {
    expect(providerOverviewLabel("Claude (limited t3agent)")).toBe("Claude");
    expect(providerOverviewLabel("  claude (Limited T3agent) ")).toBe("Claude");
  });

  it("leaves custom account names alone", () => {
    for (const name of ["Claude Work", "Claude (personal)", "Claude (limited)", "Codex"]) {
      expect(providerOverviewLabel(name)).toBe(name);
    }
  });
});
