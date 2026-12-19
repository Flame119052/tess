import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import type { LimitNoticeEntry } from "@t3tools/shared/usageLimitsCopy";
import { describe, expect, it } from "vite-plus/test";

import { actionableUsageAccessKeys, groupLimitNotices } from "./UsageLimitsNotices.logic";

function entry(overrides: Partial<LimitNoticeEntry>): LimitNoticeEntry {
  return {
    environmentId: "omarchy",
    environmentLabel: "omarchy",
    instanceId: "codex",
    driver: ProviderDriverKind.make("codex"),
    subject: "Codex",
    message: "Codex CLI is not authenticated.",
    text: `${overrides.environmentLabel ?? "omarchy"} · ${overrides.subject ?? "Codex"}: ${overrides.message ?? overrides.kind ?? "signedOut"}`,
    kind: "signedOut",
    canInstall: false,
    syncCovered: true,
    configured: true,
    readyElsewhere: false,
    ...overrides,
  };
}

describe("actionableUsageAccessKeys", () => {
  const provider = (overrides: Partial<ServerProvider> = {}): ServerProvider => ({
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-18T10:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt: "2026-12-18T10:00:00.000Z",
      windows: [],
      needsUsageAccess: true,
    },
    ...overrides,
  });
  const presentations = (usageAccess: "allowed" | "denied" | undefined) =>
    new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [provider()],
            ...(usageAccess === undefined
              ? {}
              : {
                  settings: {
                    providerInstances: {
                      codex: { driver: ProviderDriverKind.make("codex"), usageAccess },
                    },
                  },
                }),
          },
        },
      ],
    ]);

  it("only treats unasked usage access on manageable environments as actionable", () => {
    const desk = EnvironmentId.make("desk");
    expect([...actionableUsageAccessKeys(presentations(undefined), new Set([desk]))]).toEqual([
      "desk\u0000codex",
    ]);
    expect(actionableUsageAccessKeys(presentations("denied"), new Set([desk])).size).toBe(0);
    expect(actionableUsageAccessKeys(presentations("allowed"), new Set([desk])).size).toBe(0);
    expect(actionableUsageAccessKeys(presentations(undefined), new Set()).size).toBe(0);
  });
});

describe("groupLimitNotices", () => {
  it("keeps sign-outs quiet when the provider runs on another selected machine", () => {
    const qoder = ProviderDriverKind.make("qoder");
    const { urgent, quiet } = groupLimitNotices([
      entry({ driver: qoder, instanceId: "qoder", subject: "Qoder", readyElsewhere: true }),
      entry({
        driver: qoder,
        instanceId: "qoder",
        subject: "Qoder",
        environmentId: "en",
        environmentLabel: "EN",
        readyElsewhere: true,
      }),
    ]);
    expect(urgent).toEqual([]);
    expect(quiet.map((group) => group.key)).toEqual(["qoder"]);
  });

  it("quiets a failing default nobody set up while the provider runs elsewhere", () => {
    const opencode = ProviderDriverKind.make("opencode");
    const failing = {
      driver: opencode,
      instanceId: "opencode",
      subject: "OpenCode",
      kind: "failedToRun" as const,
      configured: false,
    };
    expect(groupLimitNotices([entry({ ...failing, readyElsewhere: true })]).urgent).toEqual([]);
    // With no working copy anywhere it is the only signal, so it stays visible.
    expect(groupLimitNotices([entry(failing)]).urgent).toHaveLength(1);
  });

  it("still raises a set-up provider that fails here even when it runs elsewhere", () => {
    const { urgent } = groupLimitNotices([
      entry({ kind: "failedToRun", message: "Crashed.", readyElsewhere: true }),
      entry({ environmentId: "en", environmentLabel: "EN", readyElsewhere: true }),
    ]);
    expect(urgent).toHaveLength(1);
    expect(urgent[0]!.primary).toMatchObject({ kind: "failedToRun", environmentId: "omarchy" });
  });

  it("puts one provider's problems on every machine into one group", () => {
    const { urgent, quiet } = groupLimitNotices([
      entry({}),
      entry({ environmentId: "en", environmentLabel: "EN" }),
    ]);

    expect(quiet).toEqual([]);
    expect(urgent).toHaveLength(1);
    expect(urgent[0]).toMatchObject({ key: "codex", label: "Codex", more: 1, syncCovered: true });
    expect(urgent[0]!.machines.map((machine) => machine.label)).toEqual(["omarchy", "EN"]);
    expect(urgent[0]!.primary.environmentLabel).toBe("omarchy");
  });

  it("leads with a failed run over a sign-out, and counts setup gaps as further problems", () => {
    const { urgent } = groupLimitNotices([
      entry({}),
      entry({
        environmentId: "en",
        environmentLabel: "EN",
        kind: "failedToRun",
        message: "Crashed.",
      }),
      entry({ environmentId: "vps", environmentLabel: "VPS", kind: "installMissing" }),
      entry({ environmentId: "vps", environmentLabel: "VPS", kind: "informational", subject: "x" }),
    ]);

    expect(urgent[0]!.primary).toMatchObject({ environmentId: "en", kind: "failedToRun" });
    expect(urgent[0]!.more).toBe(2);
  });

  it("keeps two accounts of one provider on one machine as separate lines", () => {
    const { urgent } = groupLimitNotices([
      entry({}),
      entry({ instanceId: "codex_work", subject: "Work" }),
    ]);

    expect(urgent[0]!.machines).toHaveLength(1);
    expect(urgent[0]!.machines[0]!.entries.map((line) => line.instanceId)).toEqual([
      "codex",
      "codex_work",
    ]);
  });

  it("collapses providers that only lack setup and counts their machines", () => {
    const devin = ProviderDriverKind.make("devin");
    const { urgent, quiet, quietMachines } = groupLimitNotices([
      entry({}),
      entry({ driver: devin, instanceId: "devin", subject: "Devin", kind: "installMissing" }),
      entry({
        driver: devin,
        instanceId: "devin",
        subject: "Devin",
        kind: "installMissing",
        environmentId: "en",
        environmentLabel: "EN",
      }),
    ]);

    expect(urgent.map((group) => group.key)).toEqual(["codex"]);
    expect(quiet.map((group) => group.key)).toEqual(["devin"]);
    expect(quiet[0]).toMatchObject({ urgent: false, syncCovered: false, more: 1 });
    expect(quietMachines).toBe(2);
  });

  it("splits ACP agents and keeps notices without a provider apart", () => {
    const acp = ProviderDriverKind.make("acpRegistry");
    const {
      driver: _driver,
      instanceId: _instanceId,
      ...hubFailure
    } = entry({
      subject: "Usage hub",
      kind: "failedToRun",
    });
    const { urgent } = groupLimitNotices([
      entry({ driver: acp, instanceId: "goose", subject: "Goose", kind: "failedToRun" }),
      entry({ driver: acp, instanceId: "kimi", subject: "Kimi", kind: "failedToRun" }),
      hubFailure,
    ]);

    expect(urgent.map((group) => [group.key, group.label])).toEqual([
      ["acpRegistry:Goose", "Goose"],
      ["acpRegistry:Kimi", "Kimi"],
      ["subject:Usage hub", "Usage hub"],
    ]);
  });
});
