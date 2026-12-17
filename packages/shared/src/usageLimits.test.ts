import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUsageLimits,
  type UsageLimitSourceAccount,
  UsageLimitSourceId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  type LimitAccount,
  collectProviderUsageLimits,
  hasProviderUsageLimits,
  sameUsageLimitCommandCoverage,
  withUsageLimitsCommands,
  collectHttpQuotaSources,
  collectLimitAccounts,
  collectLimitPools,
  elapsedShare,
  exhaustedUsageWindow,
  paceOf,
  paceRemainingPercent,
  usageLimitDisplayPercent,
  resolveNewThreadModelSelection,
  unshownFailedHubAccounts,
  usesChatGptSharing,
} from "./usageLimits.ts";
import {
  collectExternalUsageLinks,
  collectLimitNoticeEntries,
  collectLimitNotices,
  isVisibleLimitNoticeKind,
} from "./usageLimitsCopy.ts";

const now = Date.parse("2026-09-03T12:00:00.000Z");

const window = {
  id: "five_hour",
  kind: "session",
  label: "Session",
  usedPercent: 40,
  windowDurationMins: 300,
  resetsAt: "2026-09-03T14:00:00.000Z",
} as const;

function provider(overrides: Partial<ServerProvider>): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-09-03T11:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    ...overrides,
  };
}

const devinDriver = ProviderDriverKind.make("devin");
const devinCheckedAt = "2026-09-03T11:00:00.000Z";

function devinPooledUsageLimits(input: {
  readonly adaDaily: number;
  readonly adaWeekly: number;
  readonly bobDaily: number;
  readonly bobWeekly: number;
}): ServerProviderUsageLimits {
  return {
    checkedAt: devinCheckedAt,
    usageDriver: devinDriver,
    windows: [
      {
        id: "devin-ada-daily",
        kind: "session",
        label: "Ada · Daily",
        usedPercent: input.adaDaily,
        windowDurationMins: 1440,
        resetsAt: "2026-09-04T00:00:00.000Z",
      },
      {
        id: "devin-ada-weekly",
        kind: "weekly",
        label: "Ada · Weekly",
        usedPercent: input.adaWeekly,
        windowDurationMins: 10_080,
        resetsAt: "2026-09-06T12:00:00.000Z",
      },
      {
        id: "devin-bob-daily",
        kind: "session",
        label: "Devin 2 · Daily",
        usedPercent: input.bobDaily,
        windowDurationMins: 1440,
        resetsAt: "2026-09-04T00:00:00.000Z",
      },
      {
        id: "devin-bob-weekly",
        kind: "weekly",
        label: "Devin 2 · Weekly",
        usedPercent: input.bobWeekly,
        windowDurationMins: 10_080,
        resetsAt: "2026-09-06T12:00:00.000Z",
      },
    ],
    pooledAccounts: [
      {
        id: "ada",
        label: "Ada",
        checkedAt: devinCheckedAt,
        windowIds: ["devin-ada-daily", "devin-ada-weekly"],
      },
      {
        id: "bob",
        label: "Devin 2",
        checkedAt: devinCheckedAt,
        windowIds: ["devin-bob-daily", "devin-bob-weekly"],
      },
    ],
  };
}

function devinPoolProvider(usageLimits: ServerProviderUsageLimits): ServerProvider {
  return provider({
    instanceId: ProviderInstanceId.make("devin"),
    driver: devinDriver,
    usageLimits,
  });
}

describe("new thread model fallback", () => {
  const selection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.1-sol" };
  const fallback = { instanceId: ProviderInstanceId.make("claude"), model: "claude-fable-5-1" };
  const limited = provider({
    usageLimits: {
      checkedAt: "2026-09-03T11:00:00.000Z",
      windows: [{ ...window, usedPercent: 100 }],
    },
  });
  const available = provider({
    instanceId: fallback.instanceId,
    driver: ProviderDriverKind.make("claudeAgent"),
  });

  const defaults = {
    defaultSelection: selection,
    fallbackSelection: fallback,
    providers: [limited, available],
    now,
  };
  it.each([
    ["exhausted default", {}, fallback],
    ["explicit selection", { explicitSelection: selection }, selection],
    ["expired window", { now: Date.parse("2026-09-04T00:00:00Z") }, selection],
    [
      "environment disabled",
      {
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: {
            [fallback.instanceId]: { driver: available.driver, enabled: false, config: {} },
          },
        },
      },
      selection,
    ],
  ] as const)("resolves %s", (_name, overrides, expected) => {
    expect(resolveNewThreadModelSelection({ ...defaults, ...overrides }).selection).toEqual(
      expected,
    );
  });
  it.each([
    { enabled: false },
    { auth: { status: "unauthenticated" as const } },
    { usageLimits: limited.usageLimits },
  ])("rejects an unusable fallback: %j", (overrides) => {
    expect(
      resolveNewThreadModelSelection({
        ...defaults,
        providers: [limited, { ...available, ...overrides }],
      }).selection,
    ).toEqual(selection);
  });

  it.each([
    { label: "ChatGPT", type: "chatgpt" },
    { type: "chatgpt" },
    { label: "ChatGPT" },
    { subscriptionSharing: true },
    { label: "ChatGPT Subscription" },
  ])("keeps an unknown ChatGPT tier on its own account (%j)", (auth) => {
    const primary = { ...limited, auth: { status: "authenticated" as const, ...auth } };
    for (const label of ["ChatGPT Pro 200 Subscription", "ChatGPT Subscription"]) {
      const other = provider({
        instanceId: ProviderInstanceId.make("codex_other"),
        auth: { status: "authenticated", label },
      });
      const result = resolveNewThreadModelSelection({
        ...defaults,
        fallbackSelection: { ...selection, instanceId: other.instanceId },
        providers: [primary, other],
      });
      expect(result).toEqual({ selection, fallback: null });
    }
    expect(
      resolveNewThreadModelSelection({ ...defaults, providers: [primary, available] }),
    ).toEqual({
      selection,
      fallback: null,
    });
  });

  it("keeps plan scope so a Plus-only request never falls back to Pro or another subscription", () => {
    const plusSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.1-sol" };
    const plus = provider({
      auth: { status: "authenticated", label: "ChatGPT Plus Subscription" },
      usageLimits: {
        checkedAt: limited.checkedAt,
        plan: "ChatGPT Plus Subscription",
        windows: [{ ...window, usedPercent: 100 }],
      },
    });
    const samePlan = provider({
      instanceId: ProviderInstanceId.make("codex_plus_2"),
      auth: { status: "authenticated", label: "ChatGPT Plus Subscription" },
      usageLimits: {
        checkedAt: limited.checkedAt,
        plan: "ChatGPT Plus Subscription",
        windows: [{ ...window, usedPercent: 20 }],
      },
    });
    const pro = provider({
      instanceId: ProviderInstanceId.make("codex_pro"),
      auth: { status: "authenticated", label: "ChatGPT Pro 200 Subscription" },
      usageLimits: {
        checkedAt: limited.checkedAt,
        plan: "ChatGPT Pro 200 Subscription",
        windows: [{ ...window, usedPercent: 20 }],
      },
    });
    const claude = provider({
      instanceId: ProviderInstanceId.make("claude"),
      driver: ProviderDriverKind.make("claudeAgent"),
      auth: { status: "authenticated", label: "Claude Pro Subscription" },
      usageLimits: {
        checkedAt: limited.checkedAt,
        plan: "Claude Pro Subscription",
        windows: [{ ...window, usedPercent: 20 }],
      },
    });
    const resolveTo = (fallbackProvider: ServerProvider) =>
      resolveNewThreadModelSelection({
        defaultSelection: plusSelection,
        fallbackSelection: {
          instanceId: fallbackProvider.instanceId,
          model: "fallback-model",
        },
        providers: [plus, fallbackProvider],
        now,
      }).selection;

    expect(resolveTo(pro)).toEqual(plusSelection);
    expect(resolveTo(claude)).toEqual(plusSelection);
    expect(resolveTo(samePlan)).toEqual({
      instanceId: samePlan.instanceId,
      model: "fallback-model",
    });
    // A request without a subscription plan keeps the owner's cross-provider fallback.
    expect(
      resolveNewThreadModelSelection({
        defaultSelection: selection,
        fallbackSelection: fallback,
        providers: [limited, { ...available, usageLimits: claude.usageLimits }],
        now,
      }).selection,
    ).toEqual(fallback);
  });

  it("falls back from pooled Devin only when every pooled account is exhausted", () => {
    const devinSelection = { instanceId: ProviderInstanceId.make("devin"), model: "devin-model" };
    const input = {
      defaultSelection: devinSelection,
      fallbackSelection: fallback,
      providers: [
        devinPoolProvider(
          devinPooledUsageLimits({
            adaDaily: 100,
            adaWeekly: 100,
            bobDaily: 50,
            bobWeekly: 20,
          }),
        ),
        available,
      ],
      now,
    };
    expect(resolveNewThreadModelSelection(input).selection).toEqual(devinSelection);

    expect(
      resolveNewThreadModelSelection({
        ...input,
        providers: [
          devinPoolProvider(
            devinPooledUsageLimits({
              adaDaily: 100,
              adaWeekly: 100,
              bobDaily: 100,
              bobWeekly: 100,
            }),
          ),
          available,
        ],
      }).selection,
    ).toEqual(fallback);
  });

  it.each([undefined, "invalid"])("treats an unknown reset as exhausted: %s", (resetsAt) => {
    expect(
      exhaustedUsageWindow(
        provider({
          usageLimits: {
            checkedAt: limited.checkedAt,
            windows: [{ ...window, usedPercent: 100, resetsAt }],
          },
        }),
        now,
      ),
    ).toBeDefined();
  });
  it.each([
    ["cursor", ["autoPercentUsed"], "claude-opus-5-5", false, undefined, undefined],
    ["cursor", ["autoPercentUsed"], "composer-2.5", false, undefined, undefined],
    ["cursor", ["autoPercentUsed", "apiPercentUsed"], "composer-2.5", true, undefined, undefined],
    ["codex", ["individual"], "gpt-5.5", true, undefined, undefined],
    ["antigravity", ["3p-5h"], "gemini-4-carbon", false, undefined, undefined],
    ["antigravity", ["3p-5h"], "claude-opus-5-5", true, undefined, undefined],
    ["antigravity", ["3p-5h"], "antigravity-default", false, undefined, undefined],
    ["antigravity", ["gemini-5h"], "antigravity-default", true, undefined, undefined],
    ["opencode", ["go_weekly"], "opencode/big-pickle", false, undefined, undefined],
    ["opencode", ["go_weekly"], "opencode-go/big-pickle", true, undefined, undefined],
    ["opencode", ["budget_model"], "opencode/other", false, ["opencode/limited"], undefined],
    ["opencode", ["budget_model"], "opencode/limited", true, ["opencode/limited"], undefined],
    [
      "opencode",
      ["budget_all"],
      "anthropic/claude",
      false,
      undefined,
      ["opencode", "console-custom"],
    ],
    ["opencode", ["budget_all"], "opencode/model", true, undefined, ["opencode", "console-custom"]],
  ] as const)(
    "matches %s pools %s to %s",
    (driver, ids, model, usesFallback, modelIds, providerIds) => {
      const defaultSelection = { ...selection, model };
      expect(
        resolveNewThreadModelSelection({
          ...defaults,
          defaultSelection,
          providers: [
            provider({
              driver: ProviderDriverKind.make(driver),
              // Antigravity's saved default is an alias of the model the instance advertises.
              models: [
                {
                  slug: "gemini-4-carbon",
                  name: "Gemini 4 Carbon",
                  isCustom: false,
                  aliases: ["antigravity-default"],
                  capabilities: null,
                },
              ],
              usageLimits: {
                checkedAt: limited.checkedAt,
                windows: ids.map((id) => ({
                  ...window,
                  id,
                  usedPercent: 100,
                  ...(modelIds === undefined ? {} : { modelIds }),
                  ...(providerIds === undefined ? {} : { providerIds }),
                })),
              },
            }),
            available,
          ],
        }).selection,
      ).toEqual(usesFallback ? fallback : defaultSelection);
    },
  );
});

describe("model aliases in usage limits", () => {
  it("resolves a selected model name or alias before matching driver windows", () => {
    const cursor = provider({
      driver: ProviderDriverKind.make("cursor"),
      models: [
        {
          slug: "grok-code",
          name: "Grok Code",
          isCustom: false,
          aliases: ["cursor-grok"],
          capabilities: null,
        },
      ],
      usageLimits: {
        checkedAt: "2026-09-03T11:00:00.000Z",
        windows: [
          { ...window, id: "autoPercentUsed", label: "Cursor Models", usedPercent: 20 },
          { ...window, id: "apiPercentUsed", label: "Other Models", usedPercent: 100 },
        ],
      },
    });
    // Cursor Models spend both allowances, so only the API window being full leaves
    // Grok untouched. The display name and alias must resolve to the same model.
    for (const model of ["grok-code", "Grok Code", "cursor-grok"]) {
      expect(exhaustedUsageWindow(cursor, now, model)).toBeUndefined();
    }
    const withClaude = {
      ...cursor,
      models: [
        ...cursor.models,
        { slug: "claude-opus", name: "Claude Opus", isCustom: false, capabilities: null },
      ],
    };
    expect(exhaustedUsageWindow(withClaude, now, "Claude Opus")?.id).toBe("apiPercentUsed");
    const selection = { instanceId: cursor.instanceId, model: "Grok Code", options: [] };
    const resolved = resolveNewThreadModelSelection({
      defaultSelection: selection,
      fallbackSelection: {
        instanceId: availableProvider().instanceId,
        model: "other",
        options: [],
      },
      providers: [cursor, availableProvider()],
      now,
    });
    expect(resolved.selection).toEqual(selection);
  });

  it("reopens an expired window while another active cap still blocks", () => {
    const muse = provider({
      driver: ProviderDriverKind.make("muse"),
      models: [
        {
          slug: "muse-default",
          name: "Muse",
          isCustom: false,
          isDefault: true,
          capabilities: null,
        },
      ],
      usageLimits: {
        checkedAt: "2026-09-03T11:00:00.000Z",
        windows: [
          {
            ...window,
            id: "session",
            usedPercent: 100,
            resetsAt: "2026-09-03T11:10:00.000Z",
          },
          {
            ...window,
            id: "weekly",
            usedPercent: 100,
            resetsAt: "2026-09-05T00:00:00.000Z",
          },
        ],
      },
    });
    const afterSessionReset = Date.parse("2026-09-03T11:20:00.000Z");
    expect(exhaustedUsageWindow(muse, afterSessionReset, "muse-default")?.id).toBe("weekly");
    const fresh = {
      ...muse,
      usageLimits: {
        checkedAt: "2026-09-03T11:20:00.000Z",
        windows: [
          { ...window, id: "session", usedPercent: 5, resetsAt: "2026-09-03T16:20:00.000Z" },
          { ...window, id: "weekly", usedPercent: 100, resetsAt: "2026-09-05T00:00:00.000Z" },
        ],
      },
    };
    expect(exhaustedUsageWindow(fresh, afterSessionReset, "default")?.id).toBe("weekly");
  });
});

function availableProvider() {
  return provider({
    instanceId: ProviderInstanceId.make("opencode"),
    driver: ProviderDriverKind.make("opencode"),
    models: [{ slug: "other", name: "Other", isCustom: false, capabilities: null }],
  });
}

describe("pace", () => {
  it("shows consumed quota and elapsed pace when used display is selected", () => {
    expect(usageLimitDisplayPercent(80, false)).toBe(80);
    expect(usageLimitDisplayPercent(80, true)).toBe(20);
    expect(usageLimitDisplayPercent(40, true)).toBe(60);
    expect(usageLimitDisplayPercent(100, true)).toBe(0);
    expect(usageLimitDisplayPercent(0, true)).toBe(100);
  });
  it("places the clock three fifths through a five-hour window with two hours left", () => {
    expect(elapsedShare(window, now)).toBeCloseTo(0.6);
    expect(paceRemainingPercent(window, now)).toBe(40);
    expect(paceOf(window, now)).toBe("under");
    expect(paceOf({ ...window, usedPercent: 62 }, now)).toBe("on");
    expect(paceOf({ ...window, usedPercent: 80 }, now)).toBe("ahead");
  });
});

describe("pools", () => {
  const checkedAt = "2026-09-03T11:00:00.000Z";
  const weekly = {
    id: "seven_day",
    kind: "weekly",
    label: "Weekly",
    windowDurationMins: 7 * 24 * 60,
    resetsAt: "2026-09-06T12:00:00.000Z",
  } as const;
  const claude = ProviderDriverKind.make("claudeAgent");
  const source = {
    id: UsageLimitSourceId.make("hub"),
    kind: "cliproxy" as const,
    label: "hub",
    checkedAt,
  };
  const laptop = { entry: { target: { label: "Laptop" } } };

  it("merges one account reported natively on two environments and by a hub into one entry", () => {
    const native = provider({
      driver: claude,
      instanceId: ProviderInstanceId.make("claude"),
      auth: { status: "authenticated", email: "Same@example.com" },
      usageLimits: { checkedAt, windows: [{ ...window, usedPercent: 40 }] },
    });
    const input = new Map([
      [EnvironmentId.make("env-a"), { ...laptop, serverConfig: { providers: [native] } }],
      [
        EnvironmentId.make("env-b"),
        {
          entry: { target: { label: "Desktop" } },
          serverConfig: {
            providers: [
              {
                ...native,
                usageLimits: {
                  checkedAt: "2026-09-03T11:30:00.000Z",
                  windows: [{ ...window, usedPercent: 55 }],
                },
              },
            ],
            usageLimitSources: [
              {
                ...source,
                accounts: [
                  {
                    id: "claude-same@example.com.json",
                    driver: claude,
                    email: "same@example.com",
                    plan: "Claude Subscription",
                    usageLimits: { checkedAt, windows: [{ ...window, usedPercent: 10 }] },
                  },
                ],
              },
            ],
          },
        },
      ],
    ]);
    const accounts = collectLimitAccounts(input);
    expect(accounts).toHaveLength(1);
    expect(accounts[0]).toMatchObject({
      key: "env-a:claude",
      sourceLabel: null,
      redeem: { environmentId: "env-b", input: { instanceId: "claude" } },
      environments: [
        { environmentId: "env-a", label: "Laptop" },
        { environmentId: "env-b", label: "Desktop" },
      ],
    });
    expect(accounts[0]?.limits.windows[0]?.usedPercent).toBe(55);
  });

  it("matches Codex accounts across machines by the ChatGPT account id when email is missing", () => {
    const workspaceId = "6f413719-5038-4bd2-a46f-9f4e92978f9a";
    const signedIn = provider({
      instanceId: ProviderInstanceId.make("codex-mac"),
      auth: { status: "authenticated", email: "same@example.com", workspaceId },
      usageLimits: { checkedAt, windows: [{ ...window, usedPercent: 10 }] },
    });
    const withoutEmail = provider({
      instanceId: ProviderInstanceId.make("codex-vps"),
      auth: { status: "unauthenticated", workspaceId },
      usageLimits: {
        checkedAt: "2026-09-03T11:30:00.000Z",
        windows: [{ ...window, usedPercent: 4 }],
      },
    });
    const input = new Map([
      [EnvironmentId.make("env-a"), { ...laptop, serverConfig: { providers: [signedIn] } }],
      [
        EnvironmentId.make("env-b"),
        { entry: { target: { label: "VPS" } }, serverConfig: { providers: [withoutEmail] } },
      ],
    ]);
    const accounts = collectLimitAccounts(input);
    expect(accounts).toHaveLength(1);
    expect(accounts[0]?.limits.windows[0]?.usedPercent).toBe(4);
    expect(accounts[0]?.environments.map((environment) => environment.label)).toEqual([
      "Laptop",
      "VPS",
    ]);

    const otherAccount = {
      ...withoutEmail,
      auth: { status: "unauthenticated" as const, workspaceId: "other-account" },
    };
    input.set(EnvironmentId.make("env-b"), {
      entry: { target: { label: "VPS" } },
      serverConfig: { providers: [otherAccount] },
    });
    expect(collectLimitAccounts(input)).toHaveLength(2);
  });

  it("uses the freshest reported plan even when the newest quota has no plan", () => {
    const snapshot = (label: string | undefined, checkedAt: string, usedPercent: number) =>
      provider({
        driver: claude,
        auth: { status: "authenticated", email: "same@example.com", label },
        usageLimits: { checkedAt, windows: [{ ...window, usedPercent }] },
      });
    const stale = snapshot("Claude Team Subscription", checkedAt, 40);
    const fresh = snapshot("Claude Max Subscription", "2026-09-03T11:30:00.000Z", 7);
    const newest = snapshot(undefined, "2026-09-03T12:00:00.000Z", 5);
    for (const [reports, plan, usedPercent] of [
      [[stale, fresh], "Claude Max Subscription", 7],
      [[stale, newest], "Claude Team Subscription", 5],
      [[stale, fresh, newest], "Claude Max Subscription", 5],
    ] as const) {
      for (const order of reports.length === 2
        ? [reports, reports.toReversed()]
        : [
            [stale, fresh, newest],
            [stale, newest, fresh],
            [fresh, stale, newest],
            [fresh, newest, stale],
            [newest, stale, fresh],
            [newest, fresh, stale],
          ]) {
        const accounts = collectLimitAccounts(
          new Map(
            order.map((entry, index) => [
              EnvironmentId.make(`env-${index}`),
              { ...laptop, serverConfig: { providers: [entry] } },
            ]),
          ),
        );
        expect(accounts).toHaveLength(1);
        expect(accounts[0]?.plan).toBe(plan);
        expect(accounts[0]?.limits.windows[0]?.usedPercent).toBe(usedPercent);
      }
    }
  });

  it("merges OpenCode Go limits from machines with the same API key", () => {
    const go = provider({
      driver: ProviderDriverKind.make("opencode"),
      instanceId: ProviderInstanceId.make("opencode"),
      auth: { status: "authenticated" },
      usageLimits: {
        checkedAt,
        credentialFingerprint: "shared-go-key",
        windows: [{ ...window, id: "go_rolling", usedPercent: 3 }],
      },
    });
    const input = new Map([
      [EnvironmentId.make("env-a"), { ...laptop, serverConfig: { providers: [go] } }],
      [
        EnvironmentId.make("env-b"),
        {
          entry: { target: { label: "Desktop" } },
          serverConfig: {
            providers: [
              {
                ...go,
                usageLimits: {
                  ...go.usageLimits!,
                  checkedAt: "2026-09-03T11:30:00.000Z",
                  windows: [{ ...window, id: "go_rolling", usedPercent: 4 }],
                },
              },
            ],
          },
        },
      ],
    ]);
    const accounts = collectLimitAccounts(input);
    expect(accounts).toHaveLength(1);
    expect(accounts[0]?.environments).toEqual([
      { environmentId: "env-a", label: "Laptop" },
      { environmentId: "env-b", label: "Desktop" },
    ]);
    expect(collectLimitPools(accounts, now)[0]?.windows[0]?.members).toHaveLength(1);
    expect(accounts[0]?.limits.windows[0]?.usedPercent).toBe(4);

    const differentKey = {
      ...go,
      usageLimits: { ...go.usageLimits!, credentialFingerprint: "other-go-key" },
    };
    input.set(EnvironmentId.make("env-b"), {
      entry: { target: { label: "Desktop" } },
      serverConfig: { providers: [differentKey] },
    });
    expect(collectLimitAccounts(input)).toHaveLength(2);

    input.set(EnvironmentId.make("env-a"), {
      ...laptop,
      serverConfig: {
        providers: [{ ...go, auth: { status: "authenticated", email: "same@example.com" } }],
      },
    });
    input.set(EnvironmentId.make("env-b"), {
      entry: { target: { label: "Desktop" } },
      serverConfig: {
        providers: [
          { ...differentKey, auth: { status: "authenticated", email: "SAME@example.com" } },
        ],
      },
    });
    expect(collectLimitAccounts(input)).toHaveLength(1);
  });

  it("joins a fingerprint to a single known owner without guessing between emails or workspaces", () => {
    const reading = (email?: string, workspaceId?: string) =>
      provider({
        driver: ProviderDriverKind.make("opencode"),
        instanceId: ProviderInstanceId.make("go"),
        auth: { status: "authenticated", email, workspaceId },
        usageLimits: {
          checkedAt: email ? checkedAt : "2026-09-03T11:30:00.000Z",
          credentialFingerprint: "shared-go-key",
          windows: [{ ...window, id: "go_rolling", usedPercent: email ? 3 : 4 }],
        },
      });
    const reports = (...providers: ServerProvider[]) =>
      new Map(
        providers.map((entry, index) => [
          EnvironmentId.make(`env-${index}`),
          { ...laptop, serverConfig: { providers: [entry] } },
        ]),
      );
    const named = reading("same@example.com", "work");
    const input = reports(named, reading());
    for (const presentations of [input, new Map([...input].reverse())]) {
      const matched = collectLimitAccounts(presentations);
      expect(matched).toHaveLength(1);
      expect(matched[0]?.email).toBe("same@example.com");
      expect(matched[0]?.environments).toHaveLength(2);
      expect(matched[0]?.limits.windows[0]?.usedPercent).toBe(4);
      expect(matched[0]?.redeem).toEqual({ environmentId: "env-1", input: { instanceId: "go" } });
      expect(collectLimitPools(matched, now)[0]?.windows[0]?.members).toHaveLength(1);
    }
    expect(collectLimitAccounts(reports(named, reading(undefined, "personal")))).toHaveLength(2);
    const ambiguous = collectLimitAccounts(reports(named, reading(), reading("other@example.com")));
    expect(ambiguous).toHaveLength(3);
    expect(ambiguous.find((account) => !account.email)?.displayName).toContain("Laptop");
    expect(
      collectLimitAccounts(reports(named, reading(), reading("same@example.com", "personal"))),
    ).toHaveLength(3);
  });

  it("keeps identical Antigravity windows from different credentials independent", () => {
    const antigravity = ProviderDriverKind.make("antigravity");
    const windows = [
      {
        id: "3p-5h",
        kind: "session" as const,
        label: "Claude & GPT · 5-hour",
        usedPercent: 100,
        resetsAt: "2026-09-03T15:42:00.000Z",
        windowDurationMins: 300,
      },
      {
        id: "gemini-5h",
        kind: "session" as const,
        label: "Gemini · 5-hour",
        usedPercent: 15,
        resetsAt: "2026-09-03T14:16:00.000Z",
        windowDurationMins: 300,
      },
      {
        id: "3p-weekly",
        kind: "weekly" as const,
        label: "Claude & GPT · Weekly",
        usedPercent: 91,
        resetsAt: "2026-09-09T10:52:06.000Z",
        windowDurationMins: 10_080,
      },
      {
        id: "gemini-weekly",
        kind: "weekly" as const,
        label: "Gemini · Weekly",
        usedPercent: 83,
        resetsAt: "2026-09-09T09:10:18.000Z",
        windowDurationMins: 10_080,
      },
    ];
    const reading = (credentialFingerprint: string, checkedAt: string) =>
      provider({
        driver: antigravity,
        instanceId: ProviderInstanceId.make("antigravity"),
        auth: { status: "authenticated" },
        usageLimits: { checkedAt, credentialFingerprint, windows },
      });
    const input = new Map([
      [
        EnvironmentId.make("env-a"),
        { ...laptop, serverConfig: { providers: [reading("mac-token", checkedAt)] } },
      ],
      [
        EnvironmentId.make("env-b"),
        {
          entry: { target: { label: "omarchy" } },
          serverConfig: {
            providers: [reading("omarchy-token", "2026-09-03T11:01:00.000Z")],
          },
        },
      ],
    ]);

    const accounts = collectLimitAccounts(input);
    expect(accounts).toHaveLength(2);
    expect(accounts.map((account) => account.environments)).toEqual([
      [{ environmentId: "env-a", label: "Laptop" }],
      [{ environmentId: "env-b", label: "omarchy" }],
    ]);
    const [pool] = collectLimitPools(accounts, now);
    expect(pool?.windows).toHaveLength(4);
    expect(pool?.windows.every((window) => window.members.length === 2)).toBe(true);
  });

  it("labels same-named accounts by machine when their windows cannot prove one login", () => {
    const antigravity = ProviderDriverKind.make("antigravity");
    const reading = (credentialFingerprint: string) =>
      provider({
        driver: antigravity,
        instanceId: ProviderInstanceId.make("antigravity"),
        auth: { status: "authenticated" },
        usageLimits: {
          checkedAt,
          credentialFingerprint,
          windows: [
            { ...window, id: "gemini-weekly", usedPercent: 20, resetsAt: undefined },
            { ...window, id: "gemini-5h", usedPercent: 20, resetsAt: undefined },
          ],
        },
      });
    const accounts = collectLimitAccounts(
      new Map([
        [
          EnvironmentId.make("env-a"),
          { ...laptop, serverConfig: { providers: [reading("mac-token")] } },
        ],
        [
          EnvironmentId.make("env-b"),
          {
            entry: { target: { label: "omarchy" } },
            serverConfig: { providers: [reading("omarchy-token")] },
          },
        ],
      ]),
    );

    expect(accounts).toHaveLength(2);
    expect(accounts.map((account) => account.displayName)).toEqual([
      "Antigravity · Laptop",
      "Antigravity · omarchy",
    ]);
  });

  it("merges a local Antigravity login with its hub account by Google account fingerprint", () => {
    const antigravity = ProviderDriverKind.make("antigravity");
    const local = provider({
      driver: antigravity,
      instanceId: ProviderInstanceId.make("antigravity"),
      auth: { status: "authenticated" },
      usageLimits: {
        checkedAt,
        credentialFingerprint: "google-key",
        windows: [{ ...window, id: "gemini-weekly", usedPercent: 20 }],
      },
    });
    const hubAccount = {
      id: "antigravity-g@example.com.json",
      driver: antigravity,
      usageLimits: {
        checkedAt: "2026-09-03T11:30:00.000Z",
        credentialFingerprint: "google-key",
        windows: [{ ...window, id: "gemini-weekly", usedPercent: 30 }],
      },
    };
    const accounts = collectLimitAccounts(
      new Map([
        [
          EnvironmentId.make("env-a"),
          {
            ...laptop,
            serverConfig: {
              providers: [local],
              usageLimitSources: [{ ...source, accounts: [hubAccount] }],
            },
          },
        ],
      ]),
    );
    expect(accounts).toHaveLength(1);
    expect(accounts[0]?.limits.windows[0]?.usedPercent).toBe(30);
  });

  it("takes windows from a fresher hub read but credits and redeem from the native instance", () => {
    const native = provider({
      driver: claude,
      instanceId: ProviderInstanceId.make("claude"),
      auth: { status: "authenticated", email: "same@example.com" },
      usageLimits: {
        checkedAt,
        windows: [{ ...window, usedPercent: 40 }],
        resetCredits: { availableCount: 2 },
      },
    });
    const input = new Map([
      [
        EnvironmentId.make("env-a"),
        {
          ...laptop,
          serverConfig: {
            providers: [native],
            usageLimitSources: [
              {
                ...source,
                accounts: [
                  {
                    id: "claude-same@example.com.json",
                    driver: claude,
                    email: "same@example.com",
                    usageLimits: {
                      checkedAt: "2026-09-03T11:30:00.000Z",
                      windows: [{ ...window, usedPercent: 55 }],
                    },
                  },
                ],
              },
            ],
          },
        },
      ],
    ]);
    const [account] = collectLimitAccounts(input);
    expect(account?.limits.windows[0]?.usedPercent).toBe(55);
    expect(account?.limits.resetCredits?.availableCount).toBe(2);
    expect(account?.redeem).toEqual({ environmentId: "env-a", input: { instanceId: "claude" } });
    expect(account?.environments).toEqual([{ environmentId: "env-a", label: "Laptop" }]);
  });

  it("redeems on the environment whose snapshot supplied the credits on show", () => {
    const stale = provider({
      auth: { status: "authenticated", email: "same@example.com" },
      usageLimits: {
        checkedAt,
        windows: [window],
        resetCredits: { availableCount: 0 },
      },
    });
    const fresh = {
      ...stale,
      usageLimits: {
        checkedAt: "2026-09-03T11:30:00.000Z",
        windows: [window],
        resetCredits: { availableCount: 2 },
      },
    };
    const input = new Map([
      [EnvironmentId.make("env-a"), { ...laptop, serverConfig: { providers: [stale] } }],
      [
        EnvironmentId.make("env-b"),
        { entry: { target: { label: "Desktop" } }, serverConfig: { providers: [fresh] } },
      ],
    ]);
    const [account] = collectLimitAccounts(input);
    expect(account?.limits.resetCredits?.availableCount).toBe(2);
    expect(account?.redeem).toEqual({ environmentId: "env-b", input: { instanceId: "codex" } });
  });

  it("keeps one email in two workspaces apart while merging each workspace's duplicates", () => {
    const login = (instanceId: string, workspaceId: string, usedPercent: number) =>
      provider({
        instanceId: ProviderInstanceId.make(instanceId),
        auth: { status: "authenticated", email: "same@example.com", workspaceId },
        usageLimits: { checkedAt, windows: [{ ...weekly, usedPercent }] },
      });
    const hubAccount = (id: string, workspaceId?: string) => ({
      id,
      driver: ProviderDriverKind.make("codex"),
      email: "same@example.com",
      ...(workspaceId ? { workspaceId } : {}),
      usageLimits: { checkedAt, windows: [{ ...weekly, usedPercent: 50 }] },
    });
    const input = new Map([
      [
        EnvironmentId.make("env-a"),
        {
          ...laptop,
          serverConfig: {
            providers: [login("business", "ws-business", 8), login("personal", "ws-plus", 26)],
            usageLimitSources: [
              { ...source, accounts: [hubAccount("plus.json", "ws-plus"), hubAccount("x.json")] },
            ],
          },
        },
      ],
      [
        EnvironmentId.make("env-b"),
        {
          entry: { target: { label: "Desktop" } },
          serverConfig: { providers: [login("personal", "ws-plus", 26)] },
        },
      ],
    ]);
    const accounts = collectLimitAccounts(input);
    expect(accounts.map((account) => account.key)).toEqual([
      "env-a:business",
      "env-a:personal",
      "env-a:hub:x.json",
    ]);
    expect(accounts[0]?.limits.windows[0]?.usedPercent).toBe(8);
    const withoutEmail = (id: string, workspaceId: string) => {
      const { email: _email, ...account } = hubAccount(id, workspaceId);
      return account;
    };
    const sameFile = new Map([
      [
        EnvironmentId.make("env-a"),
        {
          ...laptop,
          serverConfig: {
            providers: [],
            usageLimitSources: [{ ...source, accounts: [withoutEmail("a.json", "ws-1")] }],
          },
        },
      ],
      [
        EnvironmentId.make("env-b"),
        {
          ...laptop,
          serverConfig: {
            providers: [],
            usageLimitSources: [{ ...source, accounts: [withoutEmail("a.json", "ws-2")] }],
          },
        },
      ],
    ]);
    expect(collectLimitAccounts(sameFile).map((account) => account.key)).toEqual([
      "env-a:hub:a.json:ws-1",
      "env-b:hub:a.json:ws-2",
    ]);
    expect(accounts[1]?.environments.map((environment) => environment.label)).toEqual([
      "Laptop",
      "Desktop",
    ]);
  });

  it("joins a report without a workspace to the only workspace signed in with its email", () => {
    const native = provider({
      driver: claude,
      auth: { status: "authenticated", email: "same@example.com", workspaceId: "org-a" },
      usageLimits: { checkedAt, windows: [window] },
    });
    const hubAccount = {
      id: "claude.json",
      driver: claude,
      email: "same@example.com",
      usageLimits: { checkedAt, windows: [window] },
    };
    const withOther = (other: ServerProvider) =>
      new Map([
        [
          EnvironmentId.make("env-a"),
          {
            ...laptop,
            serverConfig: {
              providers: [native, other],
              usageLimitSources: [{ ...source, accounts: [hubAccount] }],
            },
          },
        ],
      ]);
    const unrelated = provider({ instanceId: ProviderInstanceId.make("codex-2") });
    expect(collectLimitAccounts(withOther(unrelated)).map((account) => account.key)).toEqual([
      "env-a:codex",
    ]);
    const unreadable = provider({
      ...native,
      instanceId: ProviderInstanceId.make("team"),
      auth: { ...native.auth, workspaceId: "org-b" },
      usageLimits: { checkedAt, windows: [], unavailable: { reason: "probeFailed" } },
    });
    expect(collectLimitAccounts(withOther(unreadable)).map((account) => account.key)).toEqual([
      "env-a:codex",
      "env-a:hub:claude.json",
    ]);
  });

  it.each([
    [
      "one remote hub under environment-local ids",
      "http://hub:8317",
      "laptop-hub",
      "http://hub:8317",
      1,
    ],
    ["two remote hubs under one id", "http://hub:8317", "hub", "http://hub-8317", 2],
    [
      "each machine's own localhost hub",
      "http://localhost:8317",
      "hub",
      "http://localhost:8317",
      2,
    ],
  ] as const)(
    "keeps email-less hub identity across environments: %s",
    (_, firstEndpoint, secondId, secondEndpoint, count) => {
      const seat = {
        id: "claude-team-seat.json",
        driver: claude,
        usageLimits: { checkedAt, windows: [window] },
      };
      const hubAt = (id: string, endpoint: string | undefined) => ({
        ...source,
        id: UsageLimitSourceId.make(id),
        ...(endpoint ? { origin: new URL(endpoint).origin, endpoint } : {}),
        accounts: [seat],
      });
      const input = new Map([
        [
          EnvironmentId.make("env-a"),
          {
            ...laptop,
            serverConfig: { providers: [], usageLimitSources: [hubAt("hub", firstEndpoint)] },
          },
        ],
        [
          EnvironmentId.make("env-b"),
          {
            entry: { target: { label: "Desktop" } },
            serverConfig: { providers: [], usageLimitSources: [hubAt(secondId, secondEndpoint)] },
          },
        ],
      ]);
      const accounts = collectLimitAccounts(input);
      expect(accounts).toHaveLength(count);
      expect(accounts[0]?.displayName).toBe("claude-team-seat");
    },
  );

  it.each([
    ["an anonymous remote quota source once", "http://100.64.0.1:8320/quota", ["Gateway"]],
    [
      "a loopback quota source per environment",
      "http://localhost:8320/quota",
      ["Laptop · Gateway", "Desktop · Gateway"],
    ],
  ] as const)("shows %s", (_, endpoint, labels) => {
    const quota = (at: string) => ({
      ...source,
      kind: "http" as const,
      label: "Gateway",
      endpoint,
      checkedAt: at,
      accounts: [],
      quotaAccounts: [{ id: "a", label: at, windows: [window] }],
    });
    const input = new Map([
      [
        EnvironmentId.make("env-a"),
        { ...laptop, serverConfig: { providers: [], usageLimitSources: [quota(checkedAt)] } },
      ],
      [
        EnvironmentId.make("env-b"),
        {
          entry: { target: { label: "Desktop" } },
          serverConfig: { providers: [], usageLimitSources: [quota("2026-09-03T11:30:00.000Z")] },
        },
      ],
    ]);
    const sources = collectHttpQuotaSources(input);
    expect(sources.map((quotaSource) => quotaSource.label)).toEqual(labels);
    expect(sources.at(-1)?.quotaAccounts?.[0]?.label).toBe("2026-09-03T11:30:00.000Z");
  });

  it("names a failed account of a hub shared by two environments once", () => {
    const hub = {
      ...source,
      endpoint: "http://100.64.0.1:8317",
      accounts: [
        {
          id: "acct",
          driver: claude,
          email: "failed@example.com",
          usageLimits: { checkedAt, windows: [], unavailable: { reason: "probeFailed" as const } },
        },
      ],
    };
    const failed = unshownFailedHubAccounts(
      new Map([
        [
          EnvironmentId.make("env-a"),
          { ...laptop, serverConfig: { providers: [], usageLimitSources: [hub] } },
        ],
        [
          EnvironmentId.make("env-b"),
          {
            entry: { target: { label: "Desktop" } },
            serverConfig: { providers: [], usageLimitSources: [structuredClone(hub)] },
          },
        ],
      ]),
    );
    expect([...failed.values()]).toEqual(["failed@example.com"]);
  });

  it("pools Codex windows by kind, whichever slot reported them", () => {
    const codexAccount = (id: string, slots: readonly string[]) => ({
      id,
      driver: ProviderDriverKind.make("codex"),
      usageLimits: {
        checkedAt,
        windows: slots.map((slot) => ({ ...weekly, id: slot, usedPercent: 50 })),
      },
    });
    const pooled = (accounts: ReturnType<typeof codexAccount>[]) =>
      collectLimitPools(
        collectLimitAccounts(
          new Map([
            [
              EnvironmentId.make("env-a"),
              {
                ...laptop,
                serverConfig: { providers: [], usageLimitSources: [{ ...source, accounts }] },
              },
            ],
          ]),
        ),
        now,
      )[0]?.windows ?? [];
    for (const order of [
      [codexAccount("business", ["primary"]), codexAccount("plus", ["secondary"])],
      [codexAccount("plus", ["secondary"]), codexAccount("business", ["primary"])],
    ]) {
      const windows = pooled(order);
      expect(windows.map((window) => window.id)).toEqual(["weekly"]);
      expect(windows[0]?.members).toHaveLength(2);
    }
    expect(
      pooled([codexAccount("a", ["secondary"]), codexAccount("b", ["primary", "secondary"])]).map(
        (window) => window.id,
      ),
    ).toEqual(["weekly", "weekly:secondary"]);
  });

  it("merges the same pooled Devin account read on two machines by its stable account id", () => {
    const input = new Map([
      [
        EnvironmentId.make("env-a"),
        {
          ...laptop,
          serverConfig: {
            providers: [
              devinPoolProvider(
                devinPooledUsageLimits({
                  adaDaily: 20,
                  adaWeekly: 30,
                  bobDaily: 50,
                  bobWeekly: 60,
                }),
              ),
            ],
          },
        },
      ],
      [
        EnvironmentId.make("env-b"),
        {
          entry: { target: { label: "omarchy" } },
          serverConfig: {
            providers: [
              devinPoolProvider(
                devinPooledUsageLimits({
                  adaDaily: 25,
                  adaWeekly: 31,
                  bobDaily: 50,
                  bobWeekly: 60,
                }),
              ),
            ],
          },
        },
      ],
    ]);

    const accounts = collectLimitAccounts(input);
    expect(accounts).toHaveLength(2);
    const ada = accounts.find((account) => account.displayName === "Ada");
    expect(ada?.environments).toEqual([
      { environmentId: "env-a", label: "Laptop" },
      { environmentId: "env-b", label: "omarchy" },
    ]);
  });

  it("keeps pooled Devin accounts visible at zero remaining and pools their Daily and Weekly bars", () => {
    const input = new Map([
      [
        EnvironmentId.make("env-a"),
        {
          ...laptop,
          serverConfig: {
            providers: [
              devinPoolProvider(
                devinPooledUsageLimits({
                  adaDaily: 100,
                  adaWeekly: 100,
                  bobDaily: 50,
                  bobWeekly: 20,
                }),
              ),
            ],
          },
        },
      ],
    ]);

    const accounts = collectLimitAccounts(input);
    expect(
      accounts.map((account) => ({
        displayName: account.displayName,
        windows: account.limits.windows.map(({ id, usedPercent }) => [id, usedPercent]),
      })),
    ).toEqual([
      {
        displayName: "Ada",
        windows: [
          ["devin-ada-daily", 100],
          ["devin-ada-weekly", 100],
        ],
      },
      {
        displayName: "Devin 2",
        windows: [
          ["devin-bob-daily", 50],
          ["devin-bob-weekly", 20],
        ],
      },
    ]);

    const [pool] = collectLimitPools(accounts, now);
    expect(
      pool?.windows.map(({ id, label, kind, members, usedPercent, remainingPercent }) => ({
        id,
        label,
        kind,
        members: members.length,
        usedPercent,
        remainingPercent,
      })),
    ).toEqual([
      {
        id: "session",
        label: "Daily",
        kind: "session",
        members: 2,
        usedPercent: 75,
        remainingPercent: 25,
      },
      {
        id: "weekly",
        label: "Weekly",
        kind: "weekly",
        members: 2,
        usedPercent: 60,
        remainingPercent: 40,
      },
    ]);
  });

  it.each([
    [
      "antigravity",
      {
        id: "gemini-weekly",
        kind: "weekly",
        label: "Gemini · Weekly",
        usedPercent: 100,
        windowDurationMins: 10_080,
        resetsAt: "2026-09-06T12:00:00.000Z",
      },
    ],
    [
      "mistral",
      {
        id: "vibe-monthly",
        kind: "monthly",
        label: "Vibe monthly budget",
        usedPercent: 100,
        resetsAt: "2026-10-01T00:00:00.000Z",
      },
    ],
  ] as const)(
    "keeps a saturated %s window visible in accounts and pools",
    (driverName, saturated) => {
      const driver = ProviderDriverKind.make(driverName);
      const native = provider({
        instanceId: ProviderInstanceId.make(driverName),
        driver,
        usageLimits: { checkedAt, windows: [saturated] },
      });
      const input = new Map([
        [EnvironmentId.make("env-a"), { ...laptop, serverConfig: { providers: [native] } }],
      ]);

      const accounts = collectLimitAccounts(input);
      expect(accounts).toHaveLength(1);
      expect(accounts[0]?.driver).toBe(driver);
      expect(accounts[0]?.limits.windows).toEqual([saturated]);

      const [pool] = collectLimitPools(accounts, now);
      expect(
        pool?.windows.map(({ id, members, usedPercent, remainingPercent }) => ({
          id,
          members: members.length,
          usedPercent,
          remainingPercent,
        })),
      ).toEqual([{ id: saturated.id, members: 1, usedPercent: 100, remainingPercent: 0 }]);
    },
  );

  it("weights pooled Codex quota and resets by each account's plan capacity", () => {
    const [pool] = collectLimitPools(
      collectLimitAccounts(
        new Map([
          [
            EnvironmentId.make("env-a"),
            {
              ...laptop,
              serverConfig: {
                providers: [],
                usageLimitSources: [
                  {
                    ...source,
                    accounts: [
                      ["pro", "ChatGPT Pro 200 Subscription", 100],
                      ["plus", "ChatGPT Plus Subscription", 0],
                    ].map(([id, plan, usedPercent]) => ({
                      id: String(id),
                      email: `${id}@example.com`,
                      driver: ProviderDriverKind.make("codex"),
                      plan: String(plan),
                      usageLimits: {
                        checkedAt,
                        windows: [{ ...weekly, id: "secondary", usedPercent: Number(usedPercent) }],
                      },
                    })),
                  },
                ],
              },
            },
          ],
        ]),
      ),
      now,
    );
    const [pooledWeekly] = pool?.windows ?? [];
    // Pro 20x holds 20 of the pool's 21 capacity parts.
    expect(pooledWeekly?.remainingPercent).toBe(5);
    expect(
      pooledWeekly?.resets.map(({ member, restoresPercent }) => [
        member.account.email,
        restoresPercent,
      ]),
    ).toContainEqual(["pro@example.com", 95]);
  });

  it("pools windows by id across accounts and orders resets by when they land", () => {
    const input = new Map([
      [
        EnvironmentId.make("env-a"),
        {
          ...laptop,
          serverConfig: {
            providers: [],
            usageLimitSources: [
              {
                ...source,
                accounts: [
                  {
                    id: "a",
                    driver: claude,
                    usageLimits: {
                      checkedAt,
                      windows: [
                        { ...window, usedPercent: 80, resetsAt: "2026-09-03T13:00:00.000Z" },
                        { ...weekly, usedPercent: 20 },
                      ],
                    },
                  },
                  {
                    id: "b",
                    driver: claude,
                    usageLimits: {
                      checkedAt,
                      windows: [{ ...window, usedPercent: 40 }],
                    },
                  },
                  {
                    id: "c",
                    driver: ProviderDriverKind.make("codex"),
                    usageLimits: { checkedAt, windows: [{ ...weekly, usedPercent: 50 }] },
                  },
                  {
                    id: "unsupported",
                    driver: claude,
                    usageLimits: {
                      checkedAt,
                      windows: [],
                      unavailable: { reason: "unsupported" as const },
                    },
                  },
                ],
              },
            ],
          },
        },
      ],
    ]);
    const pools = collectLimitPools(collectLimitAccounts(input), now);
    expect(pools.map((pool) => [pool.driver, pool.accounts.length])).toEqual([
      ["claudeAgent", 2],
      ["codex", 1],
    ]);
    const [session, week] = pools[0]!.windows;
    const untimed = collectLimitPools(
      collectLimitAccounts(input).map((account) =>
        account.key === "env-a:hub:b"
          ? {
              ...account,
              limits: {
                ...account.limits,
                windows: account.limits.windows.map((w) => ({ ...w, resetsAt: undefined })),
              },
            }
          : account,
      ),
      now,
    );
    expect(untimed[0]?.windows[0]?.pace).toBe("on");
    expect(session).toMatchObject({
      id: "five_hour",
      remainingPercent: 40,
      usedPercent: 60,
      pace: "under",
      paceRemainingPercent: 30,
    });
    expect(
      session?.resets.map((reset) => [reset.member.account.key, reset.restoresPercent]),
    ).toEqual([
      ["env-a:hub:a", 40],
      ["env-a:hub:b", 20],
    ]);
    expect(week).toMatchObject({ id: "seven_day", remainingPercent: 80, members: [{}] });
    // Codex reports `primary` for both its five-hour and (on Go) monthly window.
    const mixed = collectLimitPools(
      [
        ...collectLimitAccounts(input),
        {
          key: "go",
          driver: claude,
          displayName: "Go",
          email: undefined,
          plan: undefined,
          accentColor: undefined,
          environments: [],
          sourceLabel: null,
          redeem: null,
          limits: {
            checkedAt,
            windows: [
              {
                id: "five_hour",
                kind: "monthly",
                label: "Monthly",
                usedPercent: 82,
                windowDurationMins: 30 * 24 * 60,
                resetsAt: "2026-09-14T12:00:00.000Z",
              },
            ],
          },
        },
      ],
      now,
    );
    expect(mixed[0]?.windows.map((window) => [window.kind, window.members.length])).toEqual([
      ["session", 2],
      ["weekly", 1],
      ["monthly", 1],
    ]);
    expect(session?.members.map((member) => member.account.key)).toEqual([
      "env-a:hub:a",
      "env-a:hub:b",
    ]);
    expect(pools[0]?.accounts.map((account) => account.key)).toEqual([
      "env-a:hub:a",
      "env-a:hub:b",
    ]);

    // Changing reset order must preserve the rounded percentages for the same readings.
    for (const { readings, used, left } of [
      { readings: [94, 94.3, 97.9, 99.8], used: 97, left: 4 },
      { readings: [70, 87, 85.50000000000001, 1e-30, 1e-30], used: 49, left: 51 },
    ]) {
      const resetTimes = readings.map((_, index) => `2026-09-03T1${3 + index}:00:00.000Z`);
      for (const order of [resetTimes, [...resetTimes].reverse()]) {
        const [pooled] = collectLimitPools(
          readings.map((usedPercent, index) => ({
            key: `pooled-${index}`,
            driver: claude,
            displayName: `Pooled ${index}`,
            email: undefined,
            plan: undefined,
            accentColor: undefined,
            environments: [],
            sourceLabel: null,
            redeem: null,
            limits: { checkedAt, windows: [{ ...window, usedPercent, resetsAt: order[index] }] },
          })),
          now,
        );
        expect(pooled?.windows[0]).toMatchObject({ usedPercent: used, remainingPercent: left });
      }
    }
  });
});

describe("pooled account columns", () => {
  const weekly = {
    ...window,
    id: "seven_day",
    kind: "weekly",
    label: "Weekly",
    windowDurationMins: 7 * 24 * 60,
  } as const;
  const account = (key: string, windows: LimitAccount["limits"]["windows"]): LimitAccount => ({
    key,
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName: key,
    email: undefined,
    plan: undefined,
    accentColor: undefined,
    environments: [],
    sourceLabel: "Hub",
    redeem: null,
    limits: { checkedAt: "2026-09-03T11:00:00.000Z", windows },
  });

  // regression: #20349 sessions stay visible while the weekly quota is exhausted
  it.each([
    ["claudeAgent", "13:00", 40, "14:00", 100],
    ["claudeAgent", "15:00", 100, "15:00", 100],
    ["codex", "15:00", 40, "14:00", 60],
  ] as const)(
    "%s session resetting at %s with %i percent spent becomes usable at %s with %i percent restored",
    (driver, sessionReset, usedPercent, usableAt, restoresPercent) => {
      const at = (time: string) => `2026-09-03T${time}:00.000Z`;
      const a = {
        ...account("a", [
          {
            ...window,
            id: driver === "codex" ? "primary" : window.id,
            usedPercent,
            resetsAt: at(sessionReset),
          },
          {
            ...weekly,
            id: driver === "codex" ? "secondary" : weekly.id,
            usedPercent: 100,
            resetsAt: at("14:00"),
          },
        ]),
        driver: ProviderDriverKind.make(driver),
      };
      const [session] = collectLimitPools([a], now)[0]!.windows;
      expect.soft(session?.remainingPercent).toBe(0);
      expect(session?.resets[0]).toMatchObject({
        at: Date.parse(at(usableAt)),
        restoresPercent,
      });
    },
  );

  it("excludes weekly-blocked sessions from the pool without changing snapshots or model allowances", () => {
    const blocked = account("blocked", [
      window,
      { ...weekly, usedPercent: 100 },
      { ...weekly, id: "seven_day_fable", usedPercent: 20 },
    ]);
    const accounts = [
      blocked,
      account("available", [
        { ...window, usedPercent: 20 },
        { ...weekly, usedPercent: 99 },
        { ...weekly, id: "seven_day_fable", usedPercent: 40 },
      ]),
      { ...blocked, key: "cursor", driver: ProviderDriverKind.make("cursor") },
    ];
    const snapshot = structuredClone(accounts);
    const [claude, cursor] = collectLimitPools(accounts, now);
    expect.soft(claude?.windows.map((row) => row.remainingPercent)).toEqual([40, 1, 70]);
    expect.soft(cursor?.windows.map((row) => row.remainingPercent)).toEqual([60, 0, 80]);
    expect(accounts).toEqual(snapshot);
  });

  it.each([false, true])("groups Antigravity model families (unnamed: %s)", (unnamed) => {
    const firstId = unnamed ? "alpha" : "gemini";
    const firstLabel = unnamed ? "Antigravity" : "Gemini Models";
    const secondId = unnamed ? "beta" : "3p";
    const secondLabel = unnamed ? "Antigravity" : "Claude and GPT models";
    const antigravity = ProviderDriverKind.make("antigravity");
    const interleaved = [
      {
        id: `${firstId}-weekly`,
        kind: "weekly" as const,
        label: `${firstLabel} · Weekly`,
        usedPercent: 55,
        windowDurationMins: 10_080,
      },
      {
        id: `${secondId}-5h`,
        kind: "session" as const,
        label: `${secondLabel} · 5-hour`,
        usedPercent: 10,
        windowDurationMins: 300,
      },
      {
        id: `${firstId}-5h`,
        kind: "session" as const,
        label: `${firstLabel} · 5-hour`,
        usedPercent: 80,
        windowDurationMins: 300,
      },
      {
        id: `${secondId}-weekly`,
        kind: "weekly" as const,
        label: `${secondLabel} · Weekly`,
        usedPercent: 25,
        windowDurationMins: 10_080,
      },
    ];
    const [pool] = collectLimitPools(
      [
        {
          key: "antigravity:a@example.com",
          driver: antigravity,
          displayName: "Antigravity",
          email: "a@example.com",
          plan: undefined,
          accentColor: undefined,
          environments: [{ environmentId: EnvironmentId.make("env-a"), label: "Laptop" }],
          sourceLabel: null,
          redeem: null,
          limits: { checkedAt: "2026-09-03T11:00:00.000Z", windows: interleaved },
        },
      ],
      now,
    );
    expect(pool?.windows.map((row) => row.id)).toEqual([
      `${firstId}-5h`,
      `${firstId}-weekly`,
      `${secondId}-5h`,
      `${secondId}-weekly`,
    ]);

    const agyInstance = provider({
      driver: antigravity,
      instanceId: ProviderInstanceId.make("antigravity"),
      usageLimits: { checkedAt: "2026-09-03T11:00:00.000Z", windows: interleaved },
    });
    const report = collectProviderUsageLimits(agyInstance.instanceId, [agyInstance], [], now);
    expect(report?.accounts[0]?.limits.windows.map((row) => row.id)).toEqual([
      `${firstId}-5h`,
      `${firstId}-weekly`,
      `${secondId}-5h`,
      `${secondId}-weekly`,
    ]);
  });
});

describe("/usage-limits", () => {
  const limits = { checkedAt: "2026-09-03T11:00:00.000Z", windows: [window] };
  const selected = provider({
    usageLimits: limits,
    auth: { status: "authenticated", email: "same@example.com" },
  });
  const sources = [
    {
      id: UsageLimitSourceId.make("hub"),
      kind: "cliproxy" as const,
      label: "Accounts",
      origin: "http://hub:8317",
      checkedAt: limits.checkedAt,
      accounts: [
        {
          id: "duplicate",
          driver: selected.driver,
          email: "SAME@example.com",
          usageLimits: limits,
        },
        { id: "oss", driver: selected.driver, plan: "Codex OSS", usageLimits: limits },
        { id: "other-provider", driver: ProviderDriverKind.make("claude"), usageLimits: limits },
      ],
    },
  ];

  it("uses hub credit balances and redemption targets in the composer, including native duplicates", () => {
    const hubs = sources.map((source) => ({
      ...source,
      accounts: source.accounts.map((account) => ({
        ...account,
        usageLimits: {
          ...account.usageLimits,
          resetCredits: { availableCount: 2, nextCreditId: `${account.id}-credit` },
        },
      })),
    }));
    const report = collectProviderUsageLimits(selected.instanceId, [selected], hubs, now);
    expect(report?.accounts[0]?.limits.resetCredits?.availableCount).toBe(2);
    expect(report?.accounts[0]?.resetCreditInput).toEqual({
      sourceId: "hub",
      accountId: "duplicate",
      creditId: "duplicate-credit",
    });
    expect(report?.accounts.find((account) => account.id === "hub:oss")?.resetCreditInput).toEqual({
      sourceId: "hub",
      accountId: "oss",
      creditId: "oss-credit",
    });
  });

  it("keeps unidentified custom instances separate, filtering by driver", () => {
    const report = collectProviderUsageLimits(
      selected.instanceId,
      [
        selected,
        provider({
          instanceId: ProviderInstanceId.make("codex-work"),
          displayName: "Work",
          usageLimits: { ...limits, resetCredits: { availableCount: 2 } },
        }),
        provider({
          driver: ProviderDriverKind.make("claude"),
          instanceId: ProviderInstanceId.make("claude"),
          usageLimits: limits,
        }),
      ],
      sources,
      now,
    );
    expect(report?.createdAt).toBe("2026-09-03T12:00:00.000Z");
    expect(report?.accounts.map((account) => account.id)).toEqual([
      "codex",
      "codex-work",
      "hub:oss",
    ]);
    expect(report?.accounts[0]).toMatchObject({
      instanceId: selected.instanceId,
      email: selected.auth.email,
    });
    expect(report?.accounts[1]).toMatchObject({
      displayName: "Work",
      limits: { resetCredits: { availableCount: 2 } },
    });
    expect(report?.accounts[2]).toMatchObject({
      label: "Accounts · oss",
      sourceLabel: "CLI Proxy",
      plan: "Codex OSS",
    });
    expect(report?.notices).toEqual([]);
  });

  it("supports a source-only provider and keeps duplicates when the native probe failed", () => {
    expect(
      collectProviderUsageLimits(selected.instanceId, [provider({})], sources, now)?.accounts.map(
        (account) => account.id,
      ),
    ).toEqual(["hub:duplicate", "hub:oss"]);
    const failed = provider({ usageLimits: { ...limits, unavailable: { reason: "probeFailed" } } });
    expect(
      collectProviderUsageLimits(selected.instanceId, [failed], sources, now)?.accounts.map(
        (account) => account.id,
      ),
    ).toEqual(["codex", "hub:duplicate", "hub:oss"]);
    expect(collectProviderUsageLimits(selected.instanceId, [provider({})], [], now)).toBeNull();
    expect(
      collectProviderUsageLimits(
        selected.instanceId,
        [provider({ enabled: false, usageLimits: limits })],
        [],
        now,
      ),
    ).toBeNull();
  });

  it("advertises global and workspace commands only for providers present in Limits", () => {
    const withWorkspace = provider({
      workspaceSnapshots: [
        { cwd: "/tmp/project", checkedAt: limits.checkedAt, slashCommands: [], skills: [] },
      ],
    });
    const [supported] = withUsageLimitsCommands([withWorkspace], sources);
    expect(supported?.slashCommands.map((command) => command.name)).toEqual(["usage-limits"]);
    expect(
      supported?.workspaceSnapshots?.[0]?.slashCommands.map((command) => command.name),
    ).toEqual(["usage-limits"]);
    expect(withUsageLimitsCommands([withWorkspace], [])[0]?.slashCommands).toEqual([]);
    const ownCommand = provider({
      slashCommands: [{ name: "usage-limits", description: "Provider's own" }],
    });
    expect(withUsageLimitsCommands([ownCommand], [])[0]?.slashCommands).toEqual([
      { name: "usage-limits", description: "Provider's own" },
    ]);
    const unreadable = { ...sources[0]!, accounts: [], error: "token expired" };
    expect(
      withUsageLimitsCommands([withWorkspace], [unreadable])[0]?.slashCommands.map(
        (command) => command.name,
      ),
    ).toEqual(["usage-limits"]);
    expect(
      withUsageLimitsCommands([selected], [])[0]?.slashCommands.map((command) => command.name),
    ).toEqual(["usage-limits"]);
    const unrelated = provider({ driver: ProviderDriverKind.make("claudeAgent") });
    const disabled = provider({ ...unrelated, enabled: false, usageLimits: limits });
    const mixed = withUsageLimitsCommands([selected, withWorkspace, unrelated, disabled], []);
    expect(mixed.map((entry) => entry.slashCommands.map((command) => command.name))).toEqual([
      ["usage-limits"],
      ["usage-limits"],
      [],
      [],
    ]);
    expect(mixed[2]).toBe(unrelated);
    expect(mixed[3]).toBe(disabled);
  });

  it("does not offer the command to every provider while an HTTP quota source is down", () => {
    const unrelated = provider({ driver: ProviderDriverKind.make("claudeAgent") });
    const httpSource = {
      id: UsageLimitSourceId.make("http-quota"),
      kind: "http" as const,
      label: "My quota server",
      checkedAt: limits.checkedAt,
      accounts: [],
    };
    const down = { ...httpSource, error: "Could not read the HTTP quota source." };
    expect(withUsageLimitsCommands([unrelated], [httpSource])[0]).toBe(unrelated);
    expect(withUsageLimitsCommands([unrelated], [down])[0]).toBe(unrelated);
    expect(hasProviderUsageLimits(unrelated.driver, [unrelated], [down])).toBe(false);
    expect(sameUsageLimitCommandCoverage([httpSource], [down])).toBe(true);
  });
});

describe("sameUsageLimitCommandCoverage", () => {
  const codexAccount = {
    id: "a",
    driver: ProviderDriverKind.make("codex"),
    usageLimits: { checkedAt: "2026-09-03T11:00:00.000Z", windows: [] },
  };
  const base = {
    id: UsageLimitSourceId.make("hub"),
    kind: "cliproxy" as const,
    label: "Accounts",
    checkedAt: "2026-09-03T11:00:00.000Z",
  };
  it("ignores quota movement but not the drivers offered the command", () => {
    const withCodex = [{ ...base, accounts: [codexAccount] }];
    const withCodexLater = [
      {
        ...base,
        accounts: [
          {
            ...codexAccount,
            usageLimits: { ...codexAccount.usageLimits, checkedAt: "2026-09-03T12:00:00.000Z" },
          },
        ],
      },
    ];
    expect(sameUsageLimitCommandCoverage(withCodex, withCodexLater)).toBe(true);
    expect(sameUsageLimitCommandCoverage(withCodex, [{ ...base, accounts: [] }])).toBe(false);
  });
  it("treats a failed read as a change in coverage, in both directions", () => {
    const empty = [{ ...base, accounts: [] }];
    const failed = [{ ...base, accounts: [], error: "token expired" }];
    expect(sameUsageLimitCommandCoverage(empty, failed)).toBe(false);
    expect(sameUsageLimitCommandCoverage(failed, empty)).toBe(false);
    expect(
      sameUsageLimitCommandCoverage(failed, [{ ...base, accounts: [], error: "still down" }]),
    ).toBe(true);
  });
});

describe("external usage settings", () => {
  it("deduplicates destinations across accounts and environments without inventing quota pools", () => {
    const managed = provider({
      usageLimits: {
        checkedAt: "2026-09-03T11:00:00.000Z",
        windows: [],
        unavailable: { reason: "unsupported", message: "Track usage in ChatGPT." },
        externalUsage: { label: "ChatGPT usage", url: "https://chatgpt.com/#settings/Usage" },
      },
    });
    const presentations = new Map([
      [
        EnvironmentId.make("a"),
        {
          entry: { target: { label: "A" } },
          serverConfig: {
            providers: [managed, { ...managed, instanceId: ProviderInstanceId.make("personal") }],
          },
        },
      ],
      [
        EnvironmentId.make("b"),
        { entry: { target: { label: "B" } }, serverConfig: { providers: [managed] } },
      ],
    ]);
    expect(collectExternalUsageLinks(presentations)).toEqual([
      {
        ...managed.usageLimits!.externalUsage,
        driver: managed.driver,
        message: "Track usage in ChatGPT.",
        accounts: [`${managed.instanceId} on A`, "personal on A", `${managed.instanceId} on B`],
      },
    ]);
    expect(collectLimitAccounts(presentations)).toEqual([]);
    expect(collectLimitNotices(presentations)).toEqual([]);
  });

  it("shows a notice once when environments with one label report the same failure", () => {
    const failing = provider({
      usageLimits: {
        checkedAt: "2026-09-03T11:00:00.000Z",
        windows: [],
        unavailable: { reason: "probeFailed" },
      },
    });
    const host = { entry: { target: { label: "Host" } }, serverConfig: { providers: [failing] } };
    const presentations = new Map([
      [EnvironmentId.make("a"), host],
      [EnvironmentId.make("b"), host],
      [EnvironmentId.make("c"), host],
    ]);
    expect(collectLimitNotices(presentations)).toEqual(["Host · codex: Could not read limits."]);
  });

  it("shows when an enabled account has no subscription limits", () => {
    const unsupported = (message?: string) =>
      provider({
        usageLimits: {
          checkedAt: "2026-09-03T11:00:00.000Z",
          windows: [],
          unavailable: { reason: "unsupported", ...(message ? { message } : {}) },
        },
      });
    const notices = (limited: ServerProvider) =>
      collectLimitNotices(
        new Map([
          [
            EnvironmentId.make("a"),
            { entry: { target: { label: "Host" } }, serverConfig: { providers: [limited] } },
          ],
        ]),
      );
    expect(notices(unsupported("Sign in with Google to see Antigravity limits."))).toEqual([
      "codex: Sign in with Google to see Antigravity limits.",
    ]);
    expect(notices(unsupported())).toEqual(["codex: This account has no subscription limits."]);
  });

  it("shows a Muse instance awaiting its first report and another instance with no source", () => {
    const muse = {
      ...provider({
        driver: ProviderDriverKind.make("muse"),
        instanceId: ProviderInstanceId.make("muse"),
        displayName: "Muse Code",
      }),
      usageLimitsReportedDuringTurn: true as const,
    };
    const acp = provider({
      driver: ProviderDriverKind.make("acpRegistry"),
      instanceId: ProviderInstanceId.make("local-acp"),
      displayName: "Local agent",
    });
    const entry = { target: { label: "Laptop" } };
    const presentations = new Map([
      [EnvironmentId.make("a"), { entry, serverConfig: { providers: [muse, acp] } }],
      [
        EnvironmentId.make("b"),
        { entry, serverConfig: { providers: [{ ...muse, enabled: false }] } },
      ],
    ]);
    expect(collectLimitNotices(presentations)).toEqual([
      "Laptop · Muse Code: Limits appear after this agent reports usage during a turn.",
      "Laptop · Local agent: No subscription usage source is available.",
    ]);
  });

  it.each([
    {
      name: "signed-out Codex",
      snapshot: provider({
        displayName: "Codex",
        status: "error",
        auth: { status: "unauthenticated" },
        message: "Codex CLI is not authenticated. Run `codex login` and try again.",
      }),
      notice: "Codex: Codex CLI is not authenticated. Run `codex login` and try again.",
    },
    {
      name: "signed-out Claude",
      snapshot: provider({
        driver: ProviderDriverKind.make("claudeAgent"),
        instanceId: ProviderInstanceId.make("claudeAgent"),
        displayName: "Claude Code",
        status: "error",
        auth: { status: "unauthenticated" },
        message: "Claude Code is not authenticated. Run `claude auth login` and try again.",
      }),
      notice:
        "Claude Code: Claude Code is not authenticated. Run `claude auth login` and try again.",
    },
    {
      name: "signed-out Grok Build without a provider message",
      snapshot: provider({
        driver: ProviderDriverKind.make("cursor"),
        instanceId: ProviderInstanceId.make("cursor"),
        displayName: "Grok Build",
        status: "error",
        auth: { status: "unauthenticated" },
      }),
      notice: "Grok Build: Sign in to this agent to see usage limits.",
    },
    {
      name: "failed Muse CLI check",
      snapshot: provider({
        driver: ProviderDriverKind.make("muse"),
        instanceId: ProviderInstanceId.make("muse"),
        displayName: "Muse Code",
        status: "error",
        auth: { status: "unknown" },
        message: "Muse Code CLI version check timed out.",
        usageLimitsReportedDuringTurn: true,
      }),
      notice: "Muse Code: Muse Code CLI version check timed out.",
    },
    {
      name: "ready Muse CLI with unverified sign-in",
      snapshot: provider({
        driver: ProviderDriverKind.make("muse"),
        instanceId: ProviderInstanceId.make("muse"),
        displayName: "Muse Code",
        status: "ready",
        auth: { status: "unknown" },
        usageLimitsReportedDuringTurn: true,
      }),
      notice: "Muse Code: Could not verify this agent's sign-in.",
    },
  ])("explains missing limits for $name", ({ snapshot, notice }) => {
    const presentation = {
      entry: { target: { label: "Laptop" } },
      serverConfig: { providers: [snapshot] },
    };
    expect(collectLimitNotices(new Map([[EnvironmentId.make("a"), presentation]]))).toEqual([
      notice,
    ]);
  });

  it("shows a configured instance whose driver is unavailable", () => {
    const grok = ProviderDriverKind.make("grok");
    const presentation = {
      entry: { target: { label: "Laptop" } },
      serverConfig: {
        providers: [
          provider({
            instanceId: ProviderInstanceId.make("retired"),
            driver: grok,
            enabled: false,
            installed: false,
            availability: "unavailable",
          }),
        ],
        settings: {
          providerInstances: {
            retired: { driver: grok, displayName: "Legacy Grok", enabled: true },
          },
        },
      },
    };
    expect(collectLimitNotices(new Map([[EnvironmentId.make("a"), presentation]]))).toEqual([
      "Legacy Grok: Agent is unavailable on this environment.",
    ]);
  });

  it("shows informational notes without hiding the windows they accompany", () => {
    const limited = provider({
      usageLimits: {
        checkedAt: "2026-09-03T11:00:00.000Z",
        windows: [window],
        notes: ["API spending this month: 12.34 USD. No monthly limit is set."],
      },
    });
    const presentations = new Map([
      [
        EnvironmentId.make("a"),
        { entry: { target: { label: "Host" } }, serverConfig: { providers: [limited] } },
      ],
    ]);
    expect(collectLimitAccounts(presentations)).toHaveLength(1);
    expect(collectLimitNotices(presentations)).toEqual([
      "codex: API spending this month: 12.34 USD. No monthly limit is set.",
    ]);
  });

  it("names a hub account whose read failed unless another environment read it", () => {
    const checkedAt = "2026-09-03T11:00:00.000Z";
    const account = {
      id: "claude-tg@example.com.json",
      driver: ProviderDriverKind.make("claudeAgent"),
      email: "tg@example.com",
    };
    const failed = {
      ...account,
      usageLimits: {
        checkedAt,
        windows: [],
        unavailable: {
          reason: "probeFailed" as const,
          message: "The provider refused the hub request (HTTP 429).",
        },
      },
    };
    const read = {
      ...account,
      usageLimits: { checkedAt, windows: [{ ...window, usedPercent: 10 }] },
    };
    const hub = (accounts: readonly UsageLimitSourceAccount[]) => ({
      providers: [],
      usageLimitSources: [
        {
          id: UsageLimitSourceId.make("hub"),
          kind: "cliproxy" as const,
          label: "hub",
          checkedAt,
          accounts,
        },
      ],
    });
    const desktop = { entry: { target: { label: "Desktop" } }, serverConfig: hub([failed]) };
    expect(collectLimitNotices(new Map([[EnvironmentId.make("a"), desktop]]))).toEqual([
      "hub · tg@example.com: The provider refused the hub request (HTTP 429).",
    ]);
    expect(
      collectLimitNotices(
        new Map([
          [EnvironmentId.make("a"), desktop],
          [
            EnvironmentId.make("b"),
            { entry: { target: { label: "WSL" } }, serverConfig: hub([read]) },
          ],
        ]),
      ),
    ).toEqual([]);
    // The row resolves an omitted workspace to the only one known, so the notice must too.
    expect(
      collectLimitNotices(
        new Map([
          [EnvironmentId.make("a"), desktop],
          [
            EnvironmentId.make("b"),
            {
              entry: { target: { label: "WSL" } },
              serverConfig: hub([{ ...read, workspaceId: "ws-1" }]),
            },
          ],
        ]),
      ),
    ).toEqual([]);
    // Without an email, same-named auth files on two environment-local hubs are different accounts.
    const { email: _failedEmail, ...anonymousFailed } = failed;
    const { email: _readEmail, ...anonymousRead } = read;
    expect(
      collectLimitNotices(
        new Map([
          [EnvironmentId.make("a"), { ...desktop, serverConfig: hub([anonymousFailed]) }],
          [
            EnvironmentId.make("b"),
            { entry: { target: { label: "WSL" } }, serverConfig: hub([anonymousRead]) },
          ],
        ]),
      ),
    ).toEqual([
      "Desktop · hub · claude-tg@example.com: The provider refused the hub request (HTTP 429).",
    ]);
  });
});

describe("limit notice entries", () => {
  const presentationOf = (providers: ServerProvider[]) => ({
    entry: { target: { label: "omarchy" } },
    serverConfig: { providers },
  });

  it("classifies setup noise as quiet and real failures as visible", () => {
    const devinMissing = provider({
      driver: ProviderDriverKind.make("devin"),
      instanceId: ProviderInstanceId.make("devin"),
      displayName: "Devin",
      enabled: true,
      installed: false,
      status: "error",
      message: "Devin CLI (`devin`) is not installed",
    });
    const acpUnconfigured = provider({
      driver: ProviderDriverKind.make("acpRegistry"),
      instanceId: ProviderInstanceId.make("local-acp"),
      displayName: "Cline",
      enabled: true,
      installed: false,
      status: "warning",
      message: "Select an ACP Registry agent or configure a local ACP executable.",
    });
    const noSubscription = provider({
      instanceId: ProviderInstanceId.make("opencode"),
      driver: ProviderDriverKind.make("opencode"),
      displayName: "OpenCode",
      usageLimits: {
        checkedAt: "2026-09-03T11:00:00.000Z",
        windows: [],
        unavailable: { reason: "unsupported" },
      },
    });
    const signedOutCodex = provider({
      displayName: "Codex",
      status: "error",
      auth: { status: "unauthenticated" },
      message: "Codex CLI is not authenticated. Run `codex login` and try again.",
    });
    const failedMuse = provider({
      driver: ProviderDriverKind.make("muse"),
      instanceId: ProviderInstanceId.make("muse"),
      displayName: "Muse Code",
      status: "error",
      auth: { status: "unknown" },
      message: "Muse Code CLI version check timed out.",
    });
    const presentations = new Map([
      [
        EnvironmentId.make("omarchy"),
        presentationOf([devinMissing, acpUnconfigured, noSubscription, signedOutCodex, failedMuse]),
      ],
    ]);
    const entries = collectLimitNoticeEntries(presentations);
    const bySubject = new Map(entries.map((entry) => [entry.subject, entry]));
    expect(bySubject.get("Devin")?.kind).toBe("installMissing");
    expect(bySubject.get("Cline")?.kind).toBe("installMissing");
    expect(bySubject.get("OpenCode")?.kind).toBe("informational");
    expect(bySubject.get("Codex")).toMatchObject({ kind: "signedOut", syncCovered: true });
    expect(bySubject.get("Muse Code")?.kind).toBe("failedToRun");
    expect(bySubject.get("Muse Code")?.syncCovered).toBe(false);
    const openDesign = collectLimitNoticeEntries(
      new Map([
        [
          EnvironmentId.make("omarchy"),
          presentationOf([
            provider({
              driver: ProviderDriverKind.make("opendesign"),
              instanceId: ProviderInstanceId.make("opendesign"),
              displayName: "OpenDesign",
              status: "error",
              auth: { status: "unauthenticated" },
              message: "Add your OpenDesign Go API key in Settings → Providers.",
            }),
          ]),
        ],
      ]),
    );
    expect(openDesign[0]).toMatchObject({ kind: "signedOut", syncCovered: true });
    const visible = entries.filter((entry) => isVisibleLimitNoticeKind(entry.kind));
    expect(visible.map((entry) => entry.subject)).toEqual(["Codex", "Muse Code"]);
    // The string wrapper keeps every entry for callers that still render plain text.
    expect(collectLimitNotices(presentations)).toHaveLength(entries.length);
  });

  it("offers sign-in sync when an enabled OpenDesign account could not start without a key", () => {
    const driver = ProviderDriverKind.make("opendesign");
    const instanceId = ProviderInstanceId.make("opendesign");
    const notices = (config: unknown, syncToLinkedMachines = true) =>
      collectLimitNoticeEntries(
        new Map([
          [
            EnvironmentId.make("worker"),
            {
              entry: { target: { label: "Worker" } },
              serverConfig: {
                providers: [
                  provider({
                    driver,
                    instanceId,
                    enabled: false,
                    installed: false,
                    status: "error",
                    availability: "unavailable",
                    auth: { status: "unknown" },
                  }),
                ],
                settings: {
                  providerInstances: {
                    [instanceId]: { driver, enabled: true, config, syncToLinkedMachines },
                  },
                },
              },
            },
          ],
        ]),
      );
    expect(notices({})[0]).toMatchObject({ kind: "signedOut", instanceId, syncCovered: true });
    expect(notices({}, false)[0]).toMatchObject({ kind: "signedOut", syncCovered: false });
    expect(notices({ apiKey: "[redacted]" })[0]?.kind).toBe("notSetUp");
  });

  it("classifies a configured but unavailable agent as not set up", () => {
    const grok = ProviderDriverKind.make("grok");
    const presentations = new Map([
      [
        EnvironmentId.make("a"),
        {
          entry: { target: { label: "Laptop" } },
          serverConfig: {
            providers: [
              provider({
                instanceId: ProviderInstanceId.make("retired"),
                driver: grok,
                enabled: false,
                installed: false,
                availability: "unavailable",
              }),
            ],
            settings: {
              providerInstances: {
                retired: { driver: grok, displayName: "Legacy Grok", enabled: true },
              },
            },
          },
        },
      ],
    ]);
    const entries = collectLimitNoticeEntries(presentations);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ kind: "notSetUp", subject: "Legacy Grok" });
    expect(entries.filter((entry) => isVisibleLimitNoticeKind(entry.kind))).toEqual([]);
  });
});

describe("ChatGPT sharing presentation", () => {
  it("requires verified sharing metadata rather than the Codex driver or login type", () => {
    const codex = provider({ auth: { status: "authenticated", type: "chatgpt" } });
    expect(usesChatGptSharing(codex)).toBe(false);
    expect(
      usesChatGptSharing({ ...codex, auth: { ...codex.auth, subscriptionSharing: true } }),
    ).toBe(true);
    expect(
      usesChatGptSharing({
        ...codex,
        auth: { status: "unauthenticated", subscriptionSharing: true },
      }),
    ).toBe(false);
  });
});
