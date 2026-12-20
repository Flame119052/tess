import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  UsageLimitSourceId,
  type ServerProvider,
  type ServerProviderUsageLimits,
  type ServerSettings,
  type UsageLimitSourceSnapshots,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { LimitPool, LimitPresentations } from "./usageLimits.ts";
import {
  collectLimitNoticeEntries,
  cursorUsageWindowDetails,
  collectLimitNotices,
  isVisibleLimitNoticeKind,
  limitsNotice,
  openDesignNeedsKey,
  type LimitNoticeKind,
} from "./usageLimitsCopy.ts";

const checkedAt = "2026-12-18T10:00:00.000Z";

function provider(overrides: Partial<ServerProvider>): ServerProvider {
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

function presentationsOf(
  providers: readonly ServerProvider[],
  extras: {
    readonly settings?: Pick<ServerSettings, "providerInstances"> &
      Partial<Pick<ServerSettings, "providerSignInSource" | "homeEnvironmentIds">>;
    readonly usageLimitSources?: UsageLimitSourceSnapshots;
  } = {},
): LimitPresentations {
  return new Map([
    [
      EnvironmentId.make("a"),
      {
        entry: { target: { label: "Host" } },
        serverConfig: {
          providers,
          ...(extras.settings === undefined ? {} : { settings: extras.settings }),
          ...(extras.usageLimitSources === undefined
            ? {}
            : { usageLimitSources: extras.usageLimitSources }),
        },
      },
    ],
  ]);
}

const limits = (overrides: Partial<ServerProviderUsageLimits> = {}): ServerProviderUsageLimits => ({
  checkedAt,
  windows: [],
  ...overrides,
});

const oneWindow = {
  id: "weekly",
  kind: "weekly" as const,
  label: "Weekly",
  usedPercent: 25,
};

describe("usage limit notices copy", () => {
  it("names the first-party window for Grok Build, not Cursor", () => {
    const pool = {
      driver: ProviderDriverKind.make("cursor"),
      accounts: [],
      windows: [
        {
          id: "autoPercentUsed",
          kind: "weekly",
          label: "Grok Build Models",
          members: [],
          columns: [],
          remainingPercent: 90,
          usedPercent: 10,
          pace: null,
          paceRemainingPercent: null,
          resets: [],
        },
      ],
    } as unknown as LimitPool;
    expect(cursorUsageWindowDetails("autoPercentUsed", pool)).toMatchObject({
      label: "Grok Build Models",
      description: "Grok, Composer, and Auto use this allowance.",
    });
  });

  it("distinguishes allowing usage access, sign-in, missing CLI, check failure, and no limits", () => {
    expect(limitsNotice(limits({ needsUsageAccess: true }))).toBe(
      "Allow usage access to show this agent's limits.",
    );
    expect(limitsNotice(limits({ unavailable: { reason: "unsupported" } }))).toBe(
      "This account has no subscription limits.",
    );
    expect(limitsNotice(limits({ unavailable: { reason: "probeFailed" } }))).toBe(
      "Could not read limits.",
    );
    expect(limitsNotice(limits())).toBe("No limits reported.");
    expect(limitsNotice(limits({ windows: [oneWindow] }))).toBeNull();
  });

  it("keeps provider-supplied messages when they explain the exact problem", () => {
    expect(
      limitsNotice(
        limits({
          unavailable: { reason: "unsupported", message: "Sign in with Google first." },
        }),
      ),
    ).toBe("Sign in with Google first.");
    expect(
      limitsNotice(
        limits({
          unavailable: { reason: "probeFailed", message: "Qoder rejected the token (401)." },
        }),
      ),
    ).toBe("Qoder rejected the token (401).");
    const signedOut = provider({
      displayName: "Codex",
      status: "error",
      auth: { status: "unauthenticated" },
      message: "Codex CLI is not authenticated. Run `codex login` and try again.",
    });
    expect(collectLimitNotices(presentationsOf([signedOut]))).toEqual([
      "Codex: Codex CLI is not authenticated. Run `codex login` and try again.",
    ]);
  });

  it("uses the sign-in fallback when an available agent is signed out without a message", () => {
    const entries = collectLimitNoticeEntries(
      presentationsOf([
        provider({
          displayName: "Grok Build",
          status: "error",
          auth: { status: "unauthenticated" },
        }),
      ]),
    );
    expect(entries).toEqual([
      expect.objectContaining({
        subject: "Grok Build",
        kind: "signedOut",
        message: "Sign in to this agent to see usage limits.",
        text: "Grok Build: Sign in to this agent to see usage limits.",
      }),
    ]);
    expect(isVisibleLimitNoticeKind(entries[0]!.kind)).toBe(true);
  });

  it("asks to install the CLI when it is missing rather than calling the agent unavailable", () => {
    const entries = collectLimitNoticeEntries(
      presentationsOf([
        provider({
          displayName: "Muse Code",
          driver: ProviderDriverKind.make("muse"),
          instanceId: ProviderInstanceId.make("muse"),
          installed: false,
          status: "error",
          auth: { status: "unknown" },
          setup: { canAuthenticate: true, canInstall: true },
        }),
      ]),
    );
    expect(entries).toEqual([
      expect.objectContaining({
        kind: "installMissing",
        message: "Install the CLI to see usage limits.",
        canInstall: true,
      }),
    ]);
    expect(isVisibleLimitNoticeKind(entries[0]!.kind)).toBe(false);
  });

  it("keeps a provider's own install instructions", () => {
    const entries = collectLimitNoticeEntries(
      presentationsOf([
        provider({
          displayName: "Devin",
          driver: ProviderDriverKind.make("devin"),
          instanceId: ProviderInstanceId.make("devin"),
          installed: false,
          status: "error",
          message: "Devin CLI (`devin`) is not installed",
        }),
      ]),
    );
    expect(entries[0]).toMatchObject({
      kind: "installMissing",
      message: "Devin CLI (`devin`) is not installed",
    });
  });

  it("classifies an installed but unavailable agent as not set up", () => {
    const entries = collectLimitNoticeEntries(
      presentationsOf([
        provider({
          displayName: "Cline",
          driver: ProviderDriverKind.make("acpRegistry"),
          instanceId: ProviderInstanceId.make("cline"),
          availability: "unavailable",
          status: "error",
          auth: { status: "unknown" },
        }),
      ]),
    );
    expect(entries[0]).toMatchObject({
      kind: "notSetUp",
      message: "Agent is unavailable on this environment.",
    });
    expect(isVisibleLimitNoticeKind(entries[0]!.kind)).toBe(false);
  });

  it("marks a startup check failure as a visible failed run", () => {
    const entries = collectLimitNoticeEntries(
      presentationsOf([
        provider({
          displayName: "Muse Code",
          driver: ProviderDriverKind.make("muse"),
          instanceId: ProviderInstanceId.make("muse"),
          status: "error",
          auth: { status: "unknown" },
          message: "Muse Code CLI version check timed out.",
          usageLimitsReportedDuringTurn: true,
        }),
      ]),
    );
    expect(entries[0]).toMatchObject({
      kind: "failedToRun",
      message: "Muse Code CLI version check timed out.",
    });
    expect(isVisibleLimitNoticeKind(entries[0]!.kind)).toBe(true);
  });

  it("explains informational waits and missing usage sources without calling them failures", () => {
    const waiting = provider({
      displayName: "Muse Code",
      driver: ProviderDriverKind.make("muse"),
      instanceId: ProviderInstanceId.make("muse"),
      usageLimitsReportedDuringTurn: true,
    });
    const unverified = provider({
      displayName: "Muse Code",
      driver: ProviderDriverKind.make("muse"),
      instanceId: ProviderInstanceId.make("muse"),
      auth: { status: "unknown" },
      usageLimitsReportedDuringTurn: true,
    });
    const noSource = provider({
      displayName: "Local agent",
      driver: ProviderDriverKind.make("acpRegistry"),
      instanceId: ProviderInstanceId.make("local-acp"),
    });
    const entries = collectLimitNoticeEntries(presentationsOf([waiting, unverified, noSource]));
    expect(entries.map((entry) => [entry.kind, entry.message])).toEqual([
      ["informational", "Limits appear after this agent reports usage during a turn."],
      ["informational", "Could not verify this agent's sign-in."],
      ["informational", "No subscription usage source is available."],
    ]);
    for (const entry of entries) expect(isVisibleLimitNoticeKind(entry.kind)).toBe(false);
  });

  it("shows account-level limit states for a provider that knows its setup", () => {
    const states: ReadonlyArray<readonly [ServerProviderUsageLimits, LimitNoticeKind, string]> = [
      [
        limits({ needsUsageAccess: true }),
        "informational",
        "Allow usage access to show this agent's limits.",
      ],
      [limits({ unavailable: { reason: "probeFailed" } }), "failedToRun", "Could not read limits."],
      [
        limits({ unavailable: { reason: "unsupported" } }),
        "informational",
        "This account has no subscription limits.",
      ],
      [limits(), "informational", "No limits reported."],
    ];
    for (const [usageLimits, kind, message] of states) {
      const entries = collectLimitNoticeEntries(
        presentationsOf([provider({ displayName: "Codex", usageLimits })]),
      );
      expect(entries[0]).toMatchObject({ kind, message });
    }
    expect(
      collectLimitNoticeEntries(
        presentationsOf([
          provider({ displayName: "Codex", usageLimits: limits({ windows: [oneWindow] }) }),
        ]),
      ),
    ).toEqual([]);
  });

  it("asks for the OpenDesign API key only when it is missing", () => {
    const instance = {
      driver: ProviderDriverKind.make("opendesign"),
      enabled: true,
      config: {},
    };
    expect(openDesignNeedsKey(instance)).toBe(true);
    expect(openDesignNeedsKey({ ...instance, config: { apiKey: "key" } })).toBe(false);

    const entries = collectLimitNoticeEntries(
      presentationsOf(
        [
          provider({
            displayName: "OpenDesign",
            driver: ProviderDriverKind.make("opendesign"),
            instanceId: ProviderInstanceId.make("opendesign"),
            enabled: false,
            installed: false,
            availability: "unavailable",
            status: "error",
            auth: { status: "unauthenticated" },
          }),
        ],
        {
          settings: {
            providerInstances: {
              [ProviderInstanceId.make("opendesign")]: {
                driver: ProviderDriverKind.make("opendesign"),
                enabled: true,
                config: {},
              },
            },
          },
        },
      ),
    );
    expect(entries[0]).toMatchObject({
      kind: "signedOut",
      message: "Add your OpenDesign Go API key in Settings → Providers.",
    });
  });

  it("reports usage source failures and empty sources in plain language", () => {
    const failedSource = {
      id: UsageLimitSourceId.make("hub"),
      kind: "cliproxy" as const,
      label: "Hub",
      checkedAt,
      accounts: [],
      error: "The provider refused the hub request (HTTP 429).",
    };
    const emptySource = {
      id: UsageLimitSourceId.make("empty"),
      kind: "cliproxy" as const,
      label: "Empty",
      checkedAt,
      accounts: [],
    };
    const skippedSource = {
      id: UsageLimitSourceId.make("skipped"),
      kind: "cliproxy" as const,
      label: "Skipped",
      checkedAt,
      accounts: [],
      unreadProviders: ["gemini"],
    };
    const entries = collectLimitNoticeEntries(
      presentationsOf([], { usageLimitSources: [failedSource, emptySource, skippedSource] }),
    );
    expect(entries.map((entry) => [entry.kind, entry.message])).toEqual([
      ["failedToRun", "The provider refused the hub request (HTTP 429)."],
      ["informational", "No accounts reported."],
      ["informational", "Skipped: No Codex, Claude, or Grok accounts. Skipped gemini."],
    ]);
    expect(isVisibleLimitNoticeKind(entries[0]!.kind)).toBe(true);
    expect(isVisibleLimitNoticeKind(entries[1]!.kind)).toBe(false);
    expect(isVisibleLimitNoticeKind(entries[2]!.kind)).toBe(false);
  });

  it("covers every notice kind with the expected visibility", () => {
    const seen = new Set<LimitNoticeKind>();
    const entries = collectLimitNoticeEntries(
      presentationsOf([
        provider({
          displayName: "Signed out",
          auth: { status: "unauthenticated" },
        }),
        provider({
          displayName: "Missing CLI",
          driver: ProviderDriverKind.make("muse"),
          instanceId: ProviderInstanceId.make("muse"),
          installed: false,
          status: "error",
          auth: { status: "unknown" },
        }),
        provider({
          displayName: "Not set up",
          driver: ProviderDriverKind.make("acpRegistry"),
          instanceId: ProviderInstanceId.make("local-acp"),
          availability: "unavailable",
          status: "error",
          auth: { status: "unknown" },
        }),
        provider({
          displayName: "Failed",
          status: "error",
          auth: { status: "unknown" },
          message: "Startup failed.",
        }),
        provider({
          displayName: "No source",
          driver: ProviderDriverKind.make("acpRegistry"),
          instanceId: ProviderInstanceId.make("no-source"),
        }),
      ]),
    );
    for (const entry of entries) seen.add(entry.kind);
    expect([...seen].sort()).toEqual([
      "failedToRun",
      "informational",
      "installMissing",
      "notSetUp",
      "signedOut",
    ]);
    expect(
      (["failedToRun", "signedOut", "installMissing", "notSetUp", "informational"] as const).map(
        (kind) => [kind, isVisibleLimitNoticeKind(kind)],
      ),
    ).toEqual([
      ["failedToRun", true],
      ["signedOut", true],
      ["installMissing", false],
      ["notSetUp", false],
      ["informational", false],
    ]);
  });
});
