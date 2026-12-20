import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUsageLimits,
  type ServerProviderUsageWindow,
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
  setUsageLimitWindowShown,
  shownUsageLimitWindowKeys,
  usageLimitDisplayPercent,
  usageLimitWindowKey,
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
    ["cursor", ["autoPercentUsed"], "claude-opus-5-5", true, undefined, undefined],
    ["cursor", ["autoPercentUsed"], "composer-2.5", true, undefined, undefined],
    ["cursor", ["autoPercentUsed", "apiPercentUsed"], "composer-2.5", true, undefined, undefined],
    ["cursor", ["totalPercentUsed"], "composer-2.5", true, undefined, undefined],
    ["cursor", ["totalPercentUsed"], "grok-4.5", true, undefined, undefined],
    ["cursor", ["totalPercentUsed"], "claude-opus-5-5", true, undefined, undefined],
    ["cursor", ["autoPercentUsed"], "auto", true, undefined, undefined],
    ["cursor", ["apiPercentUsed"], "auto", false, undefined, undefined],
    ["cursor", ["totalPercentUsed"], "auto", true, undefined, undefined],
    [
      "cursor",
      ["autoPercentUsed", "totalPercentUsed"],
      "claude-opus-5-5",
      true,
      undefined,
      undefined,
    ],
    ["cursor", ["autoPercentUsed", "totalPercentUsed"], "grok-4.5", true, undefined, undefined],
    ["cursor", ["autoPercentUsed", "totalPercentUsed"], "composer-2.5", true, undefined, undefined],
    ["cursor", ["autoPercentUsed", "totalPercentUsed"], "auto", true, undefined, undefined],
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

describe("unified Grok Build plans", () => {
  const cursorWindow = (id: string, usedPercent: number) => ({
    ...window,
    id,
    kind: "weekly" as const,
    label: id,
    usedPercent,
  });
  const cursorProvider = (
    windows: ReturnType<typeof cursorWindow>[],
    plan?: string,
  ): ServerProvider =>
    provider({
      instanceId: ProviderInstanceId.make("grok-build"),
      driver: ProviderDriverKind.make("cursor"),
      displayName: "Grok Build",
      usageLimits: {
        checkedAt: "2026-09-03T11:00:00.000Z",
        ...(plan === undefined ? {} : { plan }),
        windows,
      },
    });
  // The owner's unified shape: the weekly pool reported as both windows, no apiPercentUsed.
  const unified = (usedPercent: number) =>
    cursorProvider([
      cursorWindow("totalPercentUsed", usedPercent),
      cursorWindow("autoPercentUsed", usedPercent),
    ]);

  it("blocks Grok, Composer, and Auto when the unified weekly pool is spent", () => {
    const spent = unified(100);
    for (const model of ["grok-4.5", "composer-2.5", "auto", "default"]) {
      expect(exhaustedUsageWindow(spent, now, model)).toBeDefined();
    }
  });

  it("always blocks third-party models on a unified account, even with pool room", () => {
    const withRoom = unified(10);
    for (const model of ["claude-opus-5-5", "gpt-5.5", "gemini-3-pro"]) {
      expect(exhaustedUsageWindow(withRoom, now, model)?.id).toBe("prepaidCredit");
    }
    for (const model of ["grok-4.5", "composer-2.5", "auto"]) {
      expect(exhaustedUsageWindow(withRoom, now, model)).toBeUndefined();
    }
  });

  it("keeps legacy behavior when apiPercentUsed is present", () => {
    const legacy = (apiUsed: number) =>
      cursorProvider([
        cursorWindow("totalPercentUsed", 10),
        cursorWindow("autoPercentUsed", 10),
        cursorWindow("apiPercentUsed", apiUsed),
      ]);
    expect(exhaustedUsageWindow(legacy(10), now, "claude-opus-5-5")).toBeUndefined();
    expect(exhaustedUsageWindow(legacy(100), now, "claude-opus-5-5")?.id).toBe("apiPercentUsed");
    expect(exhaustedUsageWindow(legacy(100), now, "grok-4.5")).toBeUndefined();
  });

  it("does not invent a block when no usage windows were reported", () => {
    const unknown = cursorProvider([]);
    expect(exhaustedUsageWindow(unknown, now, "claude-opus-5-5")).toBeUndefined();
    expect(exhaustedUsageWindow(unknown, now, "grok-4.5")).toBeUndefined();
  });

  it("treats a plan that says unified or merged as prepaid for third-party models", () => {
    for (const plan of ["Unified", "Merged account"]) {
      const planned = cursorProvider(
        [cursorWindow("autoPercentUsed", 10), cursorWindow("apiPercentUsed", 10)],
        plan,
      );
      expect(exhaustedUsageWindow(planned, now, "claude-opus-5-5")?.id).toBe("prepaidCredit");
      expect(exhaustedUsageWindow(planned, now, "grok-4.5")).toBeUndefined();
    }
  });

  it("falls back a new thread off a unified third-party default even with pool room", () => {
    const fallbackProvider = provider({
      instanceId: ProviderInstanceId.make("claude"),
      driver: ProviderDriverKind.make("claudeAgent"),
    });
    const fallbackSelection = {
      instanceId: fallbackProvider.instanceId,
      model: "claude-fable-5-1",
    };
    const resolve = (model: string) =>
      resolveNewThreadModelSelection({
        defaultSelection: { instanceId: ProviderInstanceId.make("grok-build"), model },
        fallbackSelection,
        providers: [unified(10), fallbackProvider],
        now,
      }).selection;
    expect(resolve("claude-opus-5-5")).toEqual(fallbackSelection);
    expect(resolve("grok-4.5")).toEqual({
      instanceId: ProviderInstanceId.make("grok-build"),
      model: "grok-4.5",
    });
  });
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
          { ...window, id: "autoPercentUsed", label: "Grok Build Models", usedPercent: 20 },
          { ...window, id: "apiPercentUsed", label: "Other Models", usedPercent: 100 },
        ],
      },
    });
    // Grok spends the included (total) pool, so the API window being full leaves
    // it untouched. The display name and alias must resolve to the same model.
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
    const includedExhausted = {
      ...withClaude,
      usageLimits: {
        checkedAt: "2026-09-03T11:00:00.000Z",
        windows: [
          { ...window, id: "totalPercentUsed", label: "Overall", usedPercent: 100 },
          { ...window, id: "autoPercentUsed", label: "Grok Build Models", usedPercent: 20 },
          { ...window, id: "apiPercentUsed", label: "Other Models", usedPercent: 20 },
        ],
      },
    };
    expect(exhaustedUsageWindow(includedExhausted, now, "grok-code")?.id).toBe("totalPercentUsed");
    expect(exhaustedUsageWindow(includedExhausted, now, "Claude Opus")).toBeUndefined();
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

describe("qoder add-on credits", () => {
  const qoderProvider = (planUsedPercent: number | undefined, addOnUsedPercent: number) =>
    provider({
      instanceId: ProviderInstanceId.make("qoder"),
      driver: ProviderDriverKind.make("qoder"),
      usageLimits: {
        checkedAt: "2026-09-03T11:00:00.000Z",
        windows: [
          ...(planUsedPercent === undefined
            ? []
            : [
                {
                  id: "qoder-plan-credits",
                  kind: "monthly" as const,
                  label: "Plan credits",
                  usedPercent: planUsedPercent,
                },
              ]),
          {
            id: "qoder-add-on-credits",
            kind: "other" as const,
            label: "Add-on credits",
            usedPercent: addOnUsedPercent,
          },
        ],
      },
    });

  it("does not block on an exhausted add-on pool while plan credits remain", () => {
    const qoder = qoderProvider(60, 100);
    expect(exhaustedUsageWindow(qoder, now, "auto")).toBeUndefined();
    expect(exhaustedUsageWindow(qoder, now)).toBeUndefined();
  });

  it("blocks on plan credits only once every supplementary pool is also exhausted", () => {
    expect(exhaustedUsageWindow(qoderProvider(100, 100), now)?.id).toBe("qoder-plan-credits");
    expect(exhaustedUsageWindow(qoderProvider(100, 100), now, "auto")?.id).toBe(
      "qoder-plan-credits",
    );
  });

  it("keeps working on add-on credits after the plan pool is used up", () => {
    expect(exhaustedUsageWindow(qoderProvider(100, 50), now)).toBeUndefined();
    expect(exhaustedUsageWindow(qoderProvider(100, 50), now, "auto")).toBeUndefined();
  });

  it("keeps blocking on an exhausted add-on pool when no plan window is reported", () => {
    expect(exhaustedUsageWindow(qoderProvider(undefined, 100), now)?.id).toBe(
      "qoder-add-on-credits",
    );
  });
});

describe("provider pool rules", () => {
  const win = (id: string, usedPercent: number) => ({ ...window, id, usedPercent });
  const usageProvider = (driver: ServerProvider["driver"], windows: ReturnType<typeof win>[]) =>
    provider({
      driver,
      usageLimits: { checkedAt: "2026-09-03T11:00:00.000Z", windows },
    });

  it("does not block Codex on the individual credit cap while plan windows remain", () => {
    const codex = usageProvider(ProviderDriverKind.make("codex"), [
      win("primary", 40),
      win("secondary", 40),
      win("individual", 100),
    ]);
    expect(exhaustedUsageWindow(codex, now, "gpt-5.5")).toBeUndefined();
    const planSpent = usageProvider(ProviderDriverKind.make("codex"), [
      win("primary", 100),
      win("secondary", 40),
      win("individual", 100),
    ]);
    expect(exhaustedUsageWindow(planSpent, now, "gpt-5.5")?.id).toBe("primary");
    const creditOnly = usageProvider(ProviderDriverKind.make("codex"), [win("individual", 100)]);
    expect(exhaustedUsageWindow(creditOnly, now, "gpt-5.5")?.id).toBe("individual");
  });

  it("scopes Claude model windows and never spends paid extra usage past an exhausted plan", () => {
    const claude = (windows: ReturnType<typeof win>[]) =>
      usageProvider(ProviderDriverKind.make("claudeAgent"), windows);
    expect(
      exhaustedUsageWindow(
        claude([win("five_hour", 20), win("seven_day_sonnet", 100)]),
        now,
        "claude-opus-5-5",
      ),
    ).toBeUndefined();
    expect(
      exhaustedUsageWindow(
        claude([win("five_hour", 20), win("seven_day_sonnet", 100)]),
        now,
        "claude-sonnet-5-5",
      )?.id,
    ).toBe("seven_day_sonnet");
    expect(
      exhaustedUsageWindow(
        claude([win("five_hour", 20), win("seven_day", 20), win("monthly_spend", 100)]),
        now,
        "claude-opus-5-5",
      ),
    ).toBeUndefined();
    expect(
      exhaustedUsageWindow(
        claude([win("seven_day", 100), win("monthly_spend", 50)]),
        now,
        "claude-opus-5-5",
      )?.id,
    ).toBe("seven_day");
    expect(
      exhaustedUsageWindow(
        claude([win("seven_day", 100), win("monthly_spend", 100)]),
        now,
        "claude-opus-5-5",
      )?.id,
    ).toBe("seven_day");
    expect(
      exhaustedUsageWindow(claude([win("monthly_spend", 100)]), now, "claude-opus-5-5")?.id,
    ).toBe("monthly_spend");
  });

  it("matches Antigravity buckets to their own model families", () => {
    const antigravity = (windows: ReturnType<typeof win>[]) =>
      usageProvider(ProviderDriverKind.make("antigravity"), windows);
    expect(
      exhaustedUsageWindow(antigravity([win("gemini-carbon-5h", 100)]), now, "gemini-4-argon"),
    ).toBeUndefined();
    expect(
      exhaustedUsageWindow(antigravity([win("gemini-carbon-5h", 100)]), now, "gemini-4-carbon")?.id,
    ).toBe("gemini-carbon-5h");
    expect(
      exhaustedUsageWindow(antigravity([win("gemini-5h", 100)]), now, "gemini-4-carbon")?.id,
    ).toBe("gemini-5h");
    expect(
      exhaustedUsageWindow(antigravity([win("gpt-6", 100)]), now, "claude-opus-5-5"),
    ).toBeUndefined();
    expect(exhaustedUsageWindow(antigravity([win("gpt-6", 100)]), now, "gpt-6")?.id).toBe("gpt-6");
  });

  it("scopes OpenCode Go windows to Go models", () => {
    const opencode = usageProvider(ProviderDriverKind.make("opencode"), [
      win("go_rolling", 100),
      win("go_weekly", 100),
      win("go_monthly", 100),
    ]);
    expect(exhaustedUsageWindow(opencode, now, "opencode/big-pickle")).toBeUndefined();
    expect(exhaustedUsageWindow(opencode, now, "opencode-go/big-pickle")?.id).toBe("go_rolling");
  });

  it("blocks Muse on either account window", () => {
    const muse = usageProvider(ProviderDriverKind.make("muse"), [
      win("session", 100),
      win("weekly", 20),
    ]);
    expect(exhaustedUsageWindow(muse, now, "muse-default")?.id).toBe("session");
  });

  it("blocks pooled Devin only when every account is exhausted", () => {
    const oneLeft = devinPoolProvider(
      devinPooledUsageLimits({ adaDaily: 100, adaWeekly: 100, bobDaily: 20, bobWeekly: 20 }),
    );
    expect(exhaustedUsageWindow(oneLeft, now, "devin-model")).toBeUndefined();
    const noneLeft = devinPoolProvider(
      devinPooledUsageLimits({ adaDaily: 100, adaWeekly: 100, bobDaily: 100, bobWeekly: 100 }),
    );
    expect(exhaustedUsageWindow(noneLeft, now, "devin-model")).toBeDefined();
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

  it("merges one verified Devin account across bare CLI, single pool, and multi pool machines", () => {
    const ada = "a".repeat(32);
    const bob = "b".repeat(32);
    const dailyReset = "2026-09-03T14:30:00.000Z";
    const devinLimits = (input: {
      readonly accounts: ReadonlyArray<{
        readonly id: string;
        readonly label: string;
        readonly at: string;
        readonly daily: number;
        readonly weekly: number;
        readonly dailyReset: string;
        readonly weeklyReset?: string;
      }>;
      readonly resetCredits?: { readonly availableCount: number };
    }): ServerProviderUsageLimits => {
      const accounts = input.accounts.map((account) => ({
        ...account,
        dailyId: `devin-${account.id}-daily`,
        weeklyId: `devin-${account.id}-weekly`,
      }));
      return {
        checkedAt: accounts
          .map((account) => account.at)
          .sort()
          .at(-1)!,
        usageDriver: devinDriver,
        plan: "Pro",
        credentialFingerprint:
          accounts.length === 1
            ? accounts[0]!.id
            : `set:${accounts
                .map((account) => account.id)
                .sort()
                .join(",")}`,
        ...(input.resetCredits ? { resetCredits: input.resetCredits } : {}),
        windows: accounts.flatMap((account) => [
          {
            id: account.dailyId,
            kind: "session" as const,
            label: "Daily",
            usedPercent: account.daily,
            windowDurationMins: 1440,
            resetsAt: account.dailyReset,
          },
          {
            id: account.weeklyId,
            kind: "weekly" as const,
            label: "Weekly",
            usedPercent: account.weekly,
            windowDurationMins: 10_080,
            resetsAt: account.weeklyReset ?? "2026-09-06T12:00:00.000Z",
          },
        ]),
        pooledAccounts: accounts.map((account) => ({
          id: account.id,
          label: account.label,
          checkedAt: account.at,
          windowIds: [account.dailyId, account.weeklyId],
        })),
      };
    };
    const machine = (
      accountId: string,
      label: string,
      at: string,
      daily: number,
      weekly: number,
      options?: {
        readonly dailyReset?: string;
        readonly resetCredits?: { readonly availableCount: number };
      },
    ) =>
      devinPoolProvider(
        devinLimits({
          accounts: [
            {
              id: accountId,
              label,
              at,
              daily,
              weekly,
              dailyReset: options?.dailyReset ?? "2026-09-03T14:00:00.000Z",
            },
          ],
          ...(options?.resetCredits ? { resetCredits: options.resetCredits } : {}),
        }),
      );
    const multiv = devinPoolProvider(
      devinLimits({
        accounts: [
          {
            id: ada,
            label: "Ada",
            at: "2026-09-03T11:15:00.000Z",
            daily: 45,
            weekly: 35,
            dailyReset: "2026-09-03T13:45:00.000Z",
          },
          {
            id: bob,
            label: "Devin 2",
            at: "2026-09-03T11:15:00.000Z",
            daily: 50,
            weekly: 20,
            dailyReset: "2026-09-03T13:45:00.000Z",
          },
        ],
      }),
    );
    const bare = machine(ada, "Devin", checkedAt, 20, 30, {
      dailyReset: "2026-09-03T13:00:00.000Z",
      resetCredits: { availableCount: 1 },
    });
    const single = machine(ada, "Ada", "2026-09-03T11:30:00.000Z", 25, 31, { dailyReset });
    const entries = [
      [EnvironmentId.make("env-a"), "Laptop", bare],
      [EnvironmentId.make("env-b"), "VPS", single],
      [EnvironmentId.make("env-c"), "Desktop", multiv],
    ] as const;
    for (const order of [
      entries,
      [entries[1]!, entries[2]!, entries[0]!],
      [entries[2]!, entries[0]!, entries[1]!],
    ]) {
      const collections = collectLimitAccounts(
        new Map(
          order.map(([environmentId, label, entry]) => [
            environmentId,
            { entry: { target: { label } }, serverConfig: { providers: [entry] } },
          ]),
        ),
      );
      expect(collections).toHaveLength(2);
      const row = collections.find((account) => account.displayName === "Ada");
      expect(row?.key).toBe(`devin:pool:${ada}`);
      expect(row?.environments.map((environment) => environment.label).toSorted()).toEqual([
        "Desktop",
        "Laptop",
        "VPS",
      ]);
      expect(row?.limits.checkedAt).toBe("2026-09-03T11:30:00.000Z");
      expect(row?.limits.windows.find((window) => window.kind === "session")).toMatchObject({
        id: `devin-${ada}-daily`,
        usedPercent: 25,
        resetsAt: dailyReset,
      });
      expect(row?.limits.windows.find((window) => window.kind === "weekly")).toMatchObject({
        id: `devin-${ada}-weekly`,
        usedPercent: 31,
      });
      expect(row?.limits.resetCredits?.availableCount).toBe(1);
      expect(row?.redeem).toEqual({
        environmentId: "env-a",
        input: { instanceId: bare.instanceId },
      });
      const other = collections.find((account) => account.displayName === "Devin 2");
      expect(other?.key).toBe(`devin:pool:${bob}`);
      expect(other?.environments).toEqual([{ environmentId: "env-c", label: "Desktop" }]);
      const [pool] = collectLimitPools(collections, now);
      expect(
        pool?.windows.map((window) => [window.kind, window.label, window.members.length]),
      ).toEqual([
        ["session", "Daily", 2],
        ["weekly", "Weekly", 2],
      ]);
      const adaLimits = pool?.windows[0]?.members.find(
        (member) => member.account.key === `devin:pool:${ada}`,
      );
      expect(adaLimits?.window).toMatchObject({ usedPercent: 25, resetsAt: dailyReset });
    }
  });

  it("deduplicates repeated Devin pool entries and keeps their reported windows", () => {
    const ada = "a".repeat(32);
    const dailyId = `devin-${ada}-daily`;
    const weeklyId = `devin-${ada}-weekly`;
    const input = new Map([
      [
        EnvironmentId.make("env-a"),
        {
          ...laptop,
          serverConfig: {
            providers: [
              devinPoolProvider({
                checkedAt: "2026-09-03T11:30:00.000Z",
                usageDriver: devinDriver,
                plan: "Pro",
                credentialFingerprint: `set:${ada}`,
                windows: [
                  {
                    id: dailyId,
                    kind: "session",
                    label: "Daily",
                    usedPercent: 30,
                    windowDurationMins: 1440,
                    resetsAt: "2026-09-03T14:30:00.000Z",
                    checkedAt: "2026-09-03T11:30:00.000Z",
                  },
                  {
                    id: weeklyId,
                    kind: "weekly",
                    label: "Weekly",
                    usedPercent: 40,
                    windowDurationMins: 10_080,
                    resetsAt: "2026-09-06T12:00:00.000Z",
                    checkedAt: "2026-09-03T11:00:00.000Z",
                  },
                ],
                pooledAccounts: [
                  {
                    id: ada,
                    label: "Ada",
                    checkedAt: "2026-09-03T11:30:00.000Z",
                    windowIds: [dailyId],
                  },
                  {
                    id: ada,
                    label: "Ada",
                    checkedAt: "2026-09-03T11:00:00.000Z",
                    windowIds: [dailyId, weeklyId],
                  },
                ],
              }),
            ],
          },
        },
      ],
    ]);

    const accounts = collectLimitAccounts(input);
    expect(accounts).toHaveLength(1);
    expect(accounts[0]?.key).toBe(`devin:pool:${ada}`);
    expect(accounts[0]?.limits.checkedAt).toBe("2026-09-03T11:30:00.000Z");
    expect(
      accounts[0]?.limits.windows.map((window) => [window.id, window.usedPercent, window.resetsAt]),
    ).toEqual([
      [dailyId, 30, "2026-09-03T14:30:00.000Z"],
      [weeklyId, 40, "2026-09-06T12:00:00.000Z"],
    ]);
    const [pool] = collectLimitPools(accounts, now);
    expect(pool?.windows.every((window) => window.members.length === 1)).toBe(true);
  });

  it("keeps distinct Devin pools apart when their labels, plans, and windows match", () => {
    const ada = "a".repeat(32);
    const bob = "b".repeat(32);
    const reading = (id: string) =>
      devinPoolProvider({
        checkedAt,
        usageDriver: devinDriver,
        plan: "Pro",
        credentialFingerprint: `set:${id}`,
        windows: [
          {
            id: `devin-${id}-daily`,
            kind: "session",
            label: "Daily",
            usedPercent: 50,
            windowDurationMins: 1440,
            resetsAt: "2026-09-03T14:00:00.000Z",
          },
          {
            id: `devin-${id}-weekly`,
            kind: "weekly",
            label: "Weekly",
            usedPercent: 25,
            windowDurationMins: 10_080,
            resetsAt: "2026-09-06T12:00:00.000Z",
          },
        ],
        pooledAccounts: [
          {
            id,
            label: "Ada",
            checkedAt,
            windowIds: [`devin-${id}-daily`, `devin-${id}-weekly`],
          },
        ],
      });
    const input = new Map([
      [EnvironmentId.make("env-a"), { ...laptop, serverConfig: { providers: [reading(ada)] } }],
      [
        EnvironmentId.make("env-b"),
        {
          entry: { target: { label: "VPS" } },
          serverConfig: { providers: [reading(bob)] },
        },
      ],
    ]);

    const accounts = collectLimitAccounts(input);
    expect(accounts.map((account) => account.key)).toEqual([
      `devin:pool:${ada}`,
      `devin:pool:${bob}`,
    ]);
    expect(accounts.map((account) => account.environments)).toEqual([
      [{ environmentId: "env-a", label: "Laptop" }],
      [{ environmentId: "env-b", label: "VPS" }],
    ]);
    const [pool] = collectLimitPools(accounts, now);
    expect(pool?.windows.map((window) => window.members.length)).toEqual([2, 2]);
  });

  it("does not guess legacy Devin identity from equal windows, plans, or labels", () => {
    const legacy = provider({
      instanceId: ProviderInstanceId.make("devin"),
      driver: devinDriver,
      displayName: "Devin",
      usageLimits: {
        checkedAt,
        usageDriver: devinDriver,
        plan: "Pro",
        windows: [
          {
            id: "devin-direct-daily",
            kind: "session",
            label: "Daily",
            usedPercent: 50,
            windowDurationMins: 1440,
            resetsAt: "2026-09-03T14:00:00.000Z",
          },
          {
            id: "devin-direct-weekly",
            kind: "weekly",
            label: "Weekly",
            usedPercent: 25,
            windowDurationMins: 10_080,
            resetsAt: "2026-09-06T12:00:00.000Z",
          },
        ],
      },
    });
    const input = new Map([
      [EnvironmentId.make("env-a"), { ...laptop, serverConfig: { providers: [legacy] } }],
      [
        EnvironmentId.make("env-b"),
        {
          entry: { target: { label: "VPS" } },
          serverConfig: { providers: [structuredClone(legacy)] },
        },
      ],
    ]);

    const accounts = collectLimitAccounts(input);
    expect(accounts).toHaveLength(2);
    expect(accounts.map((account) => account.environments)).toEqual([
      [{ environmentId: "env-a", label: "Laptop" }],
      [{ environmentId: "env-b", label: "VPS" }],
    ]);
  });

  it("keeps the last usable allowance through a newer failed or unsupported provider check", () => {
    const active = provider({
      driver: ProviderDriverKind.make("claudeAgent"),
      auth: { status: "authenticated", email: "account@example.com" },
      usageLimits: { checkedAt, windows: [{ ...window, usedPercent: 32 }] },
    });
    for (const reason of ["unsupported", "probeFailed"] as const) {
      const unavailable = provider({
        driver: ProviderDriverKind.make("claudeAgent"),
        instanceId: ProviderInstanceId.make("other"),
        auth: active.auth,
        usageLimits: {
          checkedAt: "2026-09-03T11:30:00.000Z",
          unavailable: { reason },
          windows: [],
        },
      });
      for (const providers of [
        [active, unavailable],
        [unavailable, active],
      ]) {
        const rows = collectProviderUsageLimits(active.instanceId, providers, [], now)?.accounts;
        expect(rows).toHaveLength(1);
        expect(rows?.[0]?.limits.windows).toEqual(active.usageLimits?.windows);
      }
    }
  });

  it("does not show or route on superseded windows from a single provider reading", () => {
    const daily = { ...window, usedPercent: 100, checkedAt };
    const latest = { ...daily, checkedAt: "2026-09-03T11:30:00.000Z", usedPercent: 31 };
    for (const windows of [
      [daily, latest],
      [latest, daily],
    ]) {
      for (const item of [
        provider({ usageLimits: { checkedAt, windows } }),
        devinPoolProvider({
          checkedAt,
          windows,
          pooledAccounts: [{ id: "ada", label: "Ada", windowIds: [daily.id], checkedAt }],
        }),
      ]) {
        const rows = collectLimitAccounts(
          new Map([[EnvironmentId.make("a"), { ...laptop, serverConfig: { providers: [item] } }]]),
        );
        expect(rows[0]?.limits.windows).toEqual([latest]);
        expect(exhaustedUsageWindow(item, now)).toBeUndefined();
        expect(
          collectProviderUsageLimits(item.instanceId, [item], [], now)?.accounts[0]?.limits.windows,
        ).toEqual([latest]);
      }
    }
  });

  it("shows an overlapping pool member once in chat and preserves the individual account controls", () => {
    const later = "2026-09-03T11:30:00.000Z";
    const limits = devinPooledUsageLimits({
      adaDaily: 23,
      adaWeekly: 11,
      bobDaily: 75,
      bobWeekly: 53,
    });
    const multi = provider({
      ...devinPoolProvider({
        ...limits,
        checkedAt: later,
        pooledAccounts: limits.pooledAccounts?.map((row) => ({ ...row, checkedAt: later })),
      }),
      auth: { status: "authenticated", label: "Devin account pool (2)" },
    });
    const single = provider({
      ...devinPoolProvider({
        checkedAt,
        plan: "Pro",
        resetCredits: { availableCount: 1 },
        windows: limits.windows.slice(0, 2).map((w) => ({ ...w, usedPercent: 15 })),
        pooledAccounts: [
          {
            id: "ada",
            label: "Devin",
            checkedAt,
            windowIds: ["devin-ada-daily", "devin-ada-weekly"],
          },
        ],
      }),
      instanceId: ProviderInstanceId.make("direct"),
      auth: { status: "authenticated", email: "ada@example.com" },
    });
    for (const pair of [
      [multi, single],
      [single, multi],
    ]) {
      const accounts = collectProviderUsageLimits(single.instanceId, pair, [], now)?.accounts;
      expect(accounts).toHaveLength(2);
      const ada = accounts?.find((a) => a.displayName === "Ada");
      expect(ada).toMatchObject({
        plan: "Pro",
        email: "ada@example.com",
        resetCreditInput: { instanceId: single.instanceId },
        limits: { resetCredits: { availableCount: 1 } },
      });
      expect(ada?.limits.windows.map((w) => w.usedPercent)).toEqual([23, 11]);
      expect(accounts?.find((a) => a.displayName === "Devin 2")?.resetCreditInput).toBeUndefined();
      const rows = collectLimitAccounts(
        new Map(
          pair.map((item, i) => [
            EnvironmentId.make(String(i)),
            { ...laptop, serverConfig: { providers: [item] } },
          ]),
        ),
      );
      expect(rows.find((a) => a.displayName === "Ada")?.plan).toBe("Pro");
      expect(rows.find((a) => a.displayName === "Devin 2")?.plan).toBeUndefined();
    }
  });

  it("keeps direct Devin controls and credits when a single pooled account identifies it", () => {
    const ada = "a".repeat(32);
    const entry = devinPoolProvider({
      checkedAt,
      usageDriver: devinDriver,
      plan: "Pro",
      credentialFingerprint: ada,
      resetCredits: { availableCount: 1 },
      windows: [
        {
          id: `devin-${ada}-daily`,
          kind: "session",
          label: "Daily",
          usedPercent: 30,
          windowDurationMins: 1440,
          resetsAt: "2026-09-03T14:00:00.000Z",
        },
      ],
      pooledAccounts: [
        {
          id: ada,
          label: "Devin",
          checkedAt,
          windowIds: [`devin-${ada}-daily`],
        },
      ],
    });
    const report = collectProviderUsageLimits(entry.instanceId, [entry], [], now);
    expect(report?.accounts).toHaveLength(1);
    expect(report?.accounts[0]).toMatchObject({
      displayName: "Devin",
      instanceId: entry.instanceId,
      resetCreditInput: { instanceId: entry.instanceId },
      limits: { plan: "Pro", resetCredits: { availableCount: 1 } },
    });
    expect(report?.accounts[0]?.limits.windows.map((window) => window.id)).toEqual([
      `devin-${ada}-daily`,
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

  it("merges one known account and its freshest multiple windows across machines for every provider", () => {
    type WindowSpec = {
      readonly id: string;
      readonly kind: "session" | "weekly" | "monthly" | "other";
      readonly label: string;
      readonly duration?: number;
      readonly oldUsed: number;
      readonly newUsed: number;
      readonly oldReset: string;
      readonly newReset: string;
    };
    const freshAt = "2026-09-03T11:30:00.000Z";
    const oldReset = "2026-09-03T13:00:00.000Z";
    const newReset = "2026-09-03T15:00:00.000Z";
    const windowsFor = (
      specs: readonly WindowSpec[],
      variant: "old" | "new" | "distinct",
    ): NonNullable<ServerProvider["usageLimits"]>["windows"] =>
      specs.map((spec) => ({
        id: spec.id,
        kind: spec.kind,
        label: spec.label,
        usedPercent:
          variant === "old" ? spec.oldUsed : variant === "new" ? spec.newUsed : spec.newUsed + 5,
        resetsAt: variant === "old" ? spec.oldReset : spec.newReset,
        ...(spec.duration === undefined ? {} : { windowDurationMins: spec.duration }),
      }));
    const cases: ReadonlyArray<{
      readonly name: string;
      readonly driver: ReturnType<typeof ProviderDriverKind.make>;
      readonly usageDriver?: ReturnType<typeof ProviderDriverKind.make>;
      readonly auth: ServerProvider["auth"];
      readonly distinctAuth?: ServerProvider["auth"];
      readonly credentialFingerprint?: string;
      readonly distinctCredentialFingerprint?: string;
      readonly specs: readonly WindowSpec[];
    }> = [
      {
        name: "Claude workspace",
        driver: ProviderDriverKind.make("claudeAgent"),
        auth: {
          status: "authenticated",
          email: "same@example.com",
          workspaceId: "org-work",
          label: "Claude Subscription",
        },
        distinctAuth: {
          status: "authenticated",
          email: "same@example.com",
          workspaceId: "org-personal",
          label: "Claude Subscription",
        },
        specs: [
          {
            id: "five_hour",
            kind: "session",
            label: "Session",
            duration: 300,
            oldUsed: 40,
            newUsed: 12,
            oldReset,
            newReset,
          },
          {
            id: "seven_day",
            kind: "weekly",
            label: "Weekly",
            duration: 10_080,
            oldUsed: 80,
            newUsed: 25,
            oldReset: "2026-09-06T12:00:00.000Z",
            newReset: "2026-09-07T12:00:00.000Z",
          },
        ],
      },
      {
        name: "Codex ChatGPT account",
        driver: ProviderDriverKind.make("codex"),
        auth: {
          status: "authenticated",
          email: "same@example.com",
          workspaceId: "chatgpt-account-work",
          label: "ChatGPT Plus Subscription",
        },
        distinctAuth: {
          status: "authenticated",
          email: "same@example.com",
          workspaceId: "chatgpt-account-personal",
          label: "ChatGPT Plus Subscription",
        },
        specs: [
          {
            id: "primary",
            kind: "session",
            label: "Session",
            duration: 300,
            oldUsed: 40,
            newUsed: 12,
            oldReset,
            newReset,
          },
          {
            id: "secondary",
            kind: "weekly",
            label: "Weekly",
            duration: 10_080,
            oldUsed: 80,
            newUsed: 25,
            oldReset: "2026-09-06T12:00:00.000Z",
            newReset: "2026-09-07T12:00:00.000Z",
          },
        ],
      },
      {
        name: "Grok Build account",
        driver: ProviderDriverKind.make("cursor"),
        auth: {
          status: "authenticated",
          email: "same@example.com",
          label: "Grok Build API key (work)",
        },
        distinctAuth: {
          status: "authenticated",
          email: "other@example.com",
          label: "Grok Build API key (work)",
        },
        specs: [
          {
            id: "totalPercentUsed",
            kind: "monthly",
            label: "Overall",
            oldUsed: 40,
            newUsed: 12,
            oldReset,
            newReset,
          },
          {
            id: "apiPercentUsed",
            kind: "monthly",
            label: "Other Models",
            oldUsed: 80,
            newUsed: 25,
            oldReset,
            newReset,
          },
        ],
      },
      {
        name: "Qoder shared personal credits",
        driver: ProviderDriverKind.make("qoder"),
        auth: { status: "authenticated", label: "Qoder access token" },
        credentialFingerprint: "qoder-personal-one",
        distinctCredentialFingerprint: "qoder-personal-two",
        specs: [
          {
            id: "qoder-plan-credits",
            kind: "monthly",
            label: "Plan credits",
            oldUsed: 40,
            newUsed: 12,
            oldReset,
            newReset,
          },
        ],
      },
      {
        name: "Mistral Vibe and API spending",
        driver: ProviderDriverKind.make("mistral"),
        auth: { status: "authenticated", label: "Mistral API key" },
        credentialFingerprint: "mistral-customer-1",
        distinctCredentialFingerprint: "mistral-customer-2",
        specs: [
          {
            id: "vibe-monthly",
            kind: "monthly",
            label: "Vibe monthly budget",
            oldUsed: 40,
            newUsed: 12,
            oldReset,
            newReset,
          },
          {
            id: "api-spending-monthly",
            kind: "monthly",
            label: "API spending",
            oldUsed: 80,
            newUsed: 25,
            oldReset,
            newReset,
          },
        ],
      },
      {
        name: "OpenCode Go key",
        driver: ProviderDriverKind.make("opencode"),
        auth: { status: "authenticated" },
        credentialFingerprint: "opencode-go-key",
        distinctCredentialFingerprint: "opencode-go-other-key",
        specs: [
          {
            id: "go_rolling",
            kind: "session",
            label: "Go · Session",
            duration: 300,
            oldUsed: 40,
            newUsed: 12,
            oldReset,
            newReset,
          },
          {
            id: "go_weekly",
            kind: "weekly",
            label: "Go · Weekly",
            duration: 10_080,
            oldUsed: 80,
            newUsed: 25,
            oldReset: "2026-09-06T12:00:00.000Z",
            newReset: "2026-09-07T12:00:00.000Z",
          },
          {
            id: "go_monthly",
            kind: "monthly",
            label: "Go · Monthly",
            oldUsed: 60,
            newUsed: 18,
            oldReset: "2026-10-01T00:00:00.000Z",
            newReset: "2026-10-02T00:00:00.000Z",
          },
        ],
      },
      {
        name: "OpenCode workspace",
        driver: ProviderDriverKind.make("opencode"),
        auth: { status: "authenticated" },
        credentialFingerprint: "workspace:ws-1",
        distinctCredentialFingerprint: "workspace:ws-2",
        specs: [
          {
            id: "budget_1",
            kind: "other",
            label: "Console · Individual · All spend",
            oldUsed: 40,
            newUsed: 12,
            oldReset,
            newReset,
          },
          {
            id: "budget_2",
            kind: "other",
            label: "Console · Shared · All spend",
            oldUsed: 80,
            newUsed: 25,
            oldReset,
            newReset,
          },
        ],
      },
      {
        name: "Antigravity Google login",
        driver: ProviderDriverKind.make("antigravity"),
        auth: { status: "authenticated" },
        credentialFingerprint: "google-key",
        distinctCredentialFingerprint: "google-other-key",
        specs: [
          {
            id: "gemini-5h",
            kind: "session",
            label: "Gemini · 5-hour",
            duration: 300,
            oldUsed: 40,
            newUsed: 12,
            oldReset,
            newReset,
          },
          {
            id: "gemini-weekly",
            kind: "weekly",
            label: "Gemini · Weekly",
            duration: 10_080,
            oldUsed: 80,
            newUsed: 25,
            oldReset: "2026-09-06T12:00:00.000Z",
            newReset: "2026-09-07T12:00:00.000Z",
          },
        ],
      },
      {
        name: "Copilot ACP account",
        driver: ProviderDriverKind.make("acpRegistry"),
        usageDriver: ProviderDriverKind.make("github-copilot-cli"),
        auth: { status: "authenticated" },
        credentialFingerprint: "copilot-account",
        distinctCredentialFingerprint: "copilot-other-account",
        specs: [
          {
            id: "copilot-premium_interactions",
            kind: "monthly",
            label: "Premium interactions",
            oldUsed: 40,
            newUsed: 12,
            oldReset,
            newReset,
          },
          {
            id: "copilot-chat",
            kind: "monthly",
            label: "Chat",
            oldUsed: 80,
            newUsed: 25,
            oldReset,
            newReset,
          },
        ],
      },
      {
        name: "GLM ACP account",
        driver: ProviderDriverKind.make("acpRegistry"),
        usageDriver: ProviderDriverKind.make("glm-acp-agent"),
        auth: { status: "authenticated" },
        credentialFingerprint: "glm-key",
        distinctCredentialFingerprint: "glm-other-key",
        specs: [
          {
            id: "glm-tokens-session-0",
            kind: "session",
            label: "5-hour tokens",
            duration: 300,
            oldUsed: 40,
            newUsed: 12,
            oldReset,
            newReset,
          },
          {
            id: "glm-mcp-monthly",
            kind: "monthly",
            label: "MCP tool usage",
            duration: 30 * 24 * 60,
            oldUsed: 80,
            newUsed: 25,
            oldReset,
            newReset,
          },
        ],
      },
    ];

    for (const testCase of cases) {
      const makeProvider = (variant: "old" | "new" | "distinct", at: string): ServerProvider => {
        const fingerprint =
          testCase.credentialFingerprint && variant === "distinct"
            ? testCase.distinctCredentialFingerprint
            : testCase.credentialFingerprint;
        const auth =
          variant === "distinct" && testCase.distinctAuth ? testCase.distinctAuth : testCase.auth;
        return provider({
          driver: testCase.driver,
          instanceId: ProviderInstanceId.make("shared-instance"),
          displayName: "Shared login",
          auth,
          checkedAt: at,
          usageLimits: {
            checkedAt: at,
            ...(testCase.usageDriver ? { usageDriver: testCase.usageDriver } : {}),
            ...(fingerprint ? { credentialFingerprint: fingerprint } : {}),
            plan: "Pro",
            windows: windowsFor(testCase.specs, variant),
          },
        });
      };
      const oldEntry = makeProvider("old", checkedAt);
      const newEntry = makeProvider("new", freshAt);
      const distinctEntry = makeProvider("distinct", freshAt);
      const entries = [
        [EnvironmentId.make("env-a"), "Laptop", oldEntry],
        [EnvironmentId.make("env-b"), "VPS", newEntry],
        [EnvironmentId.make("env-c"), "Desktop", distinctEntry],
      ] as const;
      for (const order of [entries, [...entries].reverse()]) {
        const accounts = collectLimitAccounts(
          new Map(
            order.map(([environmentId, label, entry]) => [
              environmentId,
              { entry: { target: { label } }, serverConfig: { providers: [entry] } },
            ]),
          ),
        );
        expect(accounts, testCase.name).toHaveLength(2);
        const merged = accounts.find((account) => account.environments.length === 2);
        expect(merged, testCase.name).toBeDefined();
        expect(merged?.environments.map((environment) => environment.label).toSorted()).toEqual([
          "Laptop",
          "VPS",
        ]);
        expect(merged?.limits.checkedAt, testCase.name).toBe(freshAt);
        expect(merged?.limits.windows, testCase.name).toEqual(windowsFor(testCase.specs, "new"));
        expect(merged?.plan, testCase.name).toBe("Pro");
        const distinct = accounts.find((account) => account.environments.length === 1);
        expect(distinct?.environments, testCase.name).toEqual([
          { environmentId: "env-c", label: "Desktop" },
        ]);
        expect(distinct?.limits.windows, testCase.name).toEqual(
          windowsFor(testCase.specs, "distinct"),
        );
      }
    }
  });

  it("keeps one account for aliases of the same credential and picks labels, plans and windows independent of order", () => {
    const reading = (name: string, authLabel: string, at: string, usedPercent: number) =>
      provider({
        driver: ProviderDriverKind.make("opencode"),
        instanceId: ProviderInstanceId.make("go"),
        displayName: name,
        auth: { status: "authenticated", label: authLabel },
        checkedAt: at,
        usageLimits: {
          checkedAt: at,
          credentialFingerprint: "shared-go-key",
          windows: [{ ...window, id: "go_rolling", usedPercent }],
        },
      });
    const older = [
      EnvironmentId.make("env-a"),
      reading("Older Key", "Pro Plan A", checkedAt, 30),
    ] as const;
    const alias = [
      EnvironmentId.make("env-b"),
      reading("Alias", "Pro Plan B", "2026-09-03T11:30:00.000Z", 12),
    ] as const;
    const neutral = [
      EnvironmentId.make("env-c"),
      reading("OpenCode", "Pro Plan C", "2026-09-03T11:45:00.000Z", 8),
    ] as const;
    const entries = [older, alias, neutral] as const;
    const permutations = <T>(items: readonly T[]): T[][] =>
      items.length <= 1
        ? [[...items]]
        : items.flatMap((item, index) =>
            permutations([...items.slice(0, index), ...items.slice(index + 1)]).map((rest) => [
              item,
              ...rest,
            ]),
          );
    for (const order of permutations(entries)) {
      const accounts = collectLimitAccounts(
        new Map(
          order.map(([environmentId, entry]) => [
            environmentId,
            {
              entry: { target: { label: String(environmentId) } },
              serverConfig: { providers: [entry] },
            },
          ]),
        ),
      );
      expect(accounts).toHaveLength(1);
      expect(accounts[0]?.displayName).toBe("Alias");
      expect(accounts[0]?.plan).toBe("Pro Plan C");
      expect(accounts[0]?.limits.windows[0]?.usedPercent).toBe(8);
      expect(accounts[0]?.limits.checkedAt).toBe("2026-09-03T11:45:00.000Z");
      expect(accounts[0]?.redeem).toEqual({
        environmentId: "env-c",
        input: { instanceId: "go" },
      });
    }
  });

  it("deduplicates repeated pooled entries using the freshest real account label", () => {
    const ada = "a".repeat(32);
    const dailyId = `devin-${ada}-daily`;
    const weeklyId = `devin-${ada}-weekly`;
    for (const pooledAccounts of [
      [
        { id: ada, label: "Older Ada", checkedAt, windowIds: [weeklyId] },
        {
          id: ada,
          label: "Ada",
          checkedAt: "2026-09-03T11:30:00.000Z",
          windowIds: [dailyId],
        },
      ],
      [
        {
          id: ada,
          label: "Ada",
          checkedAt: "2026-09-03T11:30:00.000Z",
          windowIds: [dailyId],
        },
        { id: ada, label: "Older Ada", checkedAt, windowIds: [weeklyId] },
      ],
    ]) {
      const accounts = collectLimitAccounts(
        new Map([
          [
            EnvironmentId.make("env-a"),
            {
              ...laptop,
              serverConfig: {
                providers: [
                  devinPoolProvider({
                    checkedAt: "2026-09-03T11:30:00.000Z",
                    usageDriver: devinDriver,
                    plan: "Pro",
                    windows: [
                      {
                        id: dailyId,
                        kind: "session",
                        label: "Daily",
                        usedPercent: 30,
                        windowDurationMins: 1440,
                        resetsAt: "2026-09-03T14:30:00.000Z",
                      },
                      {
                        id: weeklyId,
                        kind: "weekly",
                        label: "Weekly",
                        usedPercent: 40,
                        windowDurationMins: 10_080,
                        resetsAt: "2026-09-06T12:00:00.000Z",
                      },
                    ],
                    pooledAccounts,
                  }),
                ],
              },
            },
          ],
        ]),
      );
      expect(accounts).toHaveLength(1);
      expect(accounts[0]?.displayName).toBe("Ada");
      expect(accounts[0]?.limits.windows.map((candidate) => candidate.id)).toEqual([
        dailyId,
        weeklyId,
      ]);
    }
  });

  it("merges the freshest reading of each window and reset for one account", () => {
    const snapshot = (
      sessionAt: string,
      sessionUsed: number,
      sessionReset: string,
      weeklyAt: string,
      weeklyUsed: number,
      weeklyReset: string,
    ) =>
      provider({
        driver: claude,
        instanceId: ProviderInstanceId.make("shared"),
        displayName: "Claude",
        auth: { status: "authenticated", email: "same@example.com" },
        usageLimits: {
          checkedAt: "2026-09-03T11:30:00.000Z",
          windows: [
            {
              ...window,
              id: "five_hour",
              usedPercent: sessionUsed,
              resetsAt: sessionReset,
              checkedAt: sessionAt,
            },
            {
              ...weekly,
              id: "seven_day",
              usedPercent: weeklyUsed,
              resetsAt: weeklyReset,
              checkedAt: weeklyAt,
            },
          ],
        },
      });
    const left = snapshot(
      "2026-09-03T11:30:00.000Z",
      10,
      "2026-09-03T15:00:00.000Z",
      checkedAt,
      80,
      "2026-09-06T12:00:00.000Z",
    );
    const right = snapshot(
      checkedAt,
      50,
      "2026-09-03T13:00:00.000Z",
      "2026-09-03T11:30:00.000Z",
      20,
      "2026-09-07T12:00:00.000Z",
    );
    for (const order of [
      [left, right],
      [right, left],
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
      expect(accounts[0]?.limits.checkedAt).toBe("2026-09-03T11:30:00.000Z");
      expect(
        accounts[0]?.limits.windows.map((candidate) => [
          candidate.id,
          candidate.usedPercent,
          candidate.resetsAt,
        ]),
      ).toEqual([
        ["five_hour", 10, "2026-09-03T15:00:00.000Z"],
        ["seven_day", 20, "2026-09-07T12:00:00.000Z"],
      ]);
    }
  });

  it("keeps direct Codex instances apart in /usage-limits while Settings merges duplicate reports", () => {
    const older = provider({
      driver: ProviderDriverKind.make("codex"),
      instanceId: ProviderInstanceId.make("codex-a"),
      displayName: "Work",
      auth: {
        status: "authenticated",
        email: "same@example.com",
        workspaceId: "chatgpt-account",
        label: "ChatGPT Plus Subscription",
      },
      usageLimits: {
        checkedAt,
        plan: "ChatGPT Plus Subscription",
        resetCredits: { availableCount: 2 },
        windows: [
          {
            ...window,
            id: "primary",
            usedPercent: 40,
            resetsAt: "2026-09-03T13:00:00.000Z",
            checkedAt,
          },
          {
            ...weekly,
            id: "secondary",
            usedPercent: 77,
            resetsAt: "2026-09-03T17:00:00.000Z",
            checkedAt: "2026-09-03T11:45:00.000Z",
          },
        ],
      },
    });
    const newer = provider({
      driver: ProviderDriverKind.make("codex"),
      instanceId: ProviderInstanceId.make("codex-b"),
      displayName: "Codex",
      auth: {
        status: "authenticated",
        workspaceId: "chatgpt-account",
      },
      usageLimits: {
        checkedAt: "2026-09-03T11:30:00.000Z",
        windows: [
          {
            ...window,
            id: "primary",
            usedPercent: 10,
            resetsAt: "2026-09-03T15:00:00.000Z",
            checkedAt: "2026-09-03T11:30:00.000Z",
          },
          {
            ...weekly,
            id: "secondary",
            usedPercent: 20,
            resetsAt: "2026-09-07T12:00:00.000Z",
            checkedAt: "2026-09-03T11:30:00.000Z",
          },
        ],
      },
    });
    for (const providers of [
      [older, newer],
      [newer, older],
    ]) {
      const olderReport = collectProviderUsageLimits(older.instanceId, providers, [], now);
      expect(olderReport?.accounts).toHaveLength(1);
      expect(olderReport?.accounts[0]).toMatchObject({
        displayName: "Work",
        label: "Work [codex-a]",
        plan: "ChatGPT Plus Subscription",
        email: "same@example.com",
        resetCreditInput: { instanceId: "codex-a" },
        limits: {
          checkedAt,
          resetCredits: { availableCount: 2 },
        },
      });
      expect(
        olderReport?.accounts[0]?.limits.windows.map((candidate) => [
          candidate.id,
          candidate.usedPercent,
          candidate.resetsAt,
        ]),
      ).toEqual([
        ["primary", 40, "2026-09-03T13:00:00.000Z"],
        ["secondary", 77, "2026-09-03T17:00:00.000Z"],
      ]);
      const newerReport = collectProviderUsageLimits(newer.instanceId, providers, [], now);
      expect(newerReport?.accounts).toHaveLength(1);
      expect(newerReport?.accounts[0]).toMatchObject({
        displayName: "Codex",
        label: "Codex [codex-b]",
        resetCreditInput: { instanceId: "codex-b" },
        limits: { checkedAt: "2026-09-03T11:30:00.000Z" },
      });
      expect(newerReport?.accounts[0]?.plan).toBeUndefined();
      expect(newerReport?.accounts[0]?.limits.resetCredits).toBeUndefined();
      expect(
        newerReport?.accounts[0]?.limits.windows.map((candidate) => [
          candidate.id,
          candidate.usedPercent,
          candidate.resetsAt,
        ]),
      ).toEqual([
        ["primary", 10, "2026-09-03T15:00:00.000Z"],
        ["secondary", 20, "2026-09-07T12:00:00.000Z"],
      ]);
    }
    // Settings still merges the same account's duplicate readings across environments.
    const merged = collectLimitAccounts(
      new Map([
        [EnvironmentId.make("env-a"), { ...laptop, serverConfig: { providers: [older] } }],
        [
          EnvironmentId.make("env-b"),
          { entry: { target: { label: "VPS" } }, serverConfig: { providers: [newer] } },
        ],
      ]),
    );
    expect(merged).toHaveLength(1);
    expect(merged[0]?.displayName).toBe("Work");
    expect(merged[0]?.limits.checkedAt).toBe("2026-09-03T11:30:00.000Z");
    expect(merged[0]?.limits.resetCredits).toEqual({ availableCount: 2 });
    expect(
      merged[0]?.limits.windows.map((candidate) => [
        candidate.id,
        candidate.usedPercent,
        candidate.resetsAt,
      ]),
    ).toEqual([
      ["primary", 10, "2026-09-03T15:00:00.000Z"],
      ["secondary", 77, "2026-09-03T17:00:00.000Z"],
    ]);
  });

  it("keeps separate services and ambiguous credential owners apart despite matching windows, plans and labels", () => {
    const sharedLimits = (
      driver: ReturnType<typeof ProviderDriverKind.make>,
      fingerprint: string,
      usageDriver?: ReturnType<typeof ProviderDriverKind.make>,
    ) =>
      provider({
        driver,
        instanceId: ProviderInstanceId.make("service"),
        displayName: "Shared login",
        auth: { status: "authenticated" },
        usageLimits: {
          checkedAt,
          ...(usageDriver ? { usageDriver } : {}),
          credentialFingerprint: fingerprint,
          plan: "Pro",
          windows: [{ ...weekly, usedPercent: 50 }],
        },
      });
    const accounts = collectLimitAccounts(
      new Map([
        [
          EnvironmentId.make("env-a"),
          {
            ...laptop,
            serverConfig: {
              providers: [
                sharedLimits(ProviderDriverKind.make("opencode"), "go-key"),
                sharedLimits(ProviderDriverKind.make("opencode"), "workspace:ws-1"),
              ],
            },
          },
        ],
        [
          EnvironmentId.make("env-b"),
          {
            entry: { target: { label: "VPS" } },
            serverConfig: {
              providers: [
                sharedLimits(
                  ProviderDriverKind.make("acpRegistry"),
                  "shared-fingerprint",
                  ProviderDriverKind.make("github-copilot-cli"),
                ),
                sharedLimits(
                  ProviderDriverKind.make("acpRegistry"),
                  "shared-fingerprint",
                  ProviderDriverKind.make("glm-acp-agent"),
                ),
              ],
            },
          },
        ],
      ]),
    );
    expect(accounts).toHaveLength(4);
    expect(accounts.map((account) => account.environments)).toEqual([
      [{ environmentId: "env-a", label: "Laptop" }],
      [{ environmentId: "env-a", label: "Laptop" }],
      [{ environmentId: "env-b", label: "VPS" }],
      [{ environmentId: "env-b", label: "VPS" }],
    ]);

    const ambiguous = (email?: string) =>
      provider({
        driver: ProviderDriverKind.make("opencode"),
        instanceId: ProviderInstanceId.make("go"),
        auth: { status: "authenticated", email },
        usageLimits: {
          checkedAt,
          credentialFingerprint: "ambiguous-key",
          plan: "Pro",
          windows: [{ ...weekly, usedPercent: 50 }],
        },
      });
    const rows = collectLimitAccounts(
      new Map([
        [
          EnvironmentId.make("env-c"),
          {
            entry: { target: { label: "Desktop" } },
            serverConfig: {
              providers: [ambiguous("same@example.com"), ambiguous("other@example.com")],
            },
          },
        ],
      ]),
    );
    expect(rows).toHaveLength(2);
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
    const hubSelected = { ...selected, auth: { ...selected.auth, endpoint: sources[0]!.origin } };
    const report = collectProviderUsageLimits(hubSelected.instanceId, [hubSelected], hubs, now);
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

  it("keeps the selected Codex sign-in separate from siblings and unrelated hubs", () => {
    const sibling = provider({
      instanceId: ProviderInstanceId.make("codex-work"),
      displayName: selected.displayName,
      usageLimits: { ...limits, resetCredits: { availableCount: 2 } },
    });
    const report = collectProviderUsageLimits(
      selected.instanceId,
      [selected, sibling],
      sources,
      now,
    );
    expect(report?.createdAt).toBe("2026-09-03T12:00:00.000Z");
    expect(report?.accounts.map((account) => account.id)).toEqual(["codex"]);
    expect(report?.accounts[0]?.email).toBe(selected.auth.email);
    expect(report?.notices).toEqual([]);
    expect(
      collectProviderUsageLimits(selected.instanceId, [provider({}), sibling], sources, now),
    ).toBeNull();
    expect(
      collectProviderUsageLimits(
        selected.instanceId,
        [{ ...selected, enabled: false }],
        sources,
        now,
      ),
    ).toBeNull();
    const failed = provider({
      usageLimits: { ...limits, windows: [], unavailable: { reason: "probeFailed" } },
    });
    const unavailable = collectProviderUsageLimits(
      failed.instanceId,
      [failed, sibling],
      sources,
      now,
    );
    expect(unavailable?.accounts.map((account) => account.id)).toEqual(["codex"]);
    expect(unavailable?.accounts[0]?.limits.unavailable?.reason).toBe("probeFailed");
  });

  it("uses only the matched hub for a Codex instance without native limits", () => {
    const hub = provider({ auth: { status: "authenticated", endpoint: "http://hub:8317" } });
    const other = { ...sources[0]!, id: UsageLimitSourceId.make("other"), origin: "http://other" };
    const report = collectProviderUsageLimits(hub.instanceId, [hub], [...sources, other], now);
    expect(report?.accounts.map((account) => account.id)).toEqual(["hub:duplicate", "hub:oss"]);
    expect(report?.accounts[1]).toMatchObject({
      label: "Accounts · oss",
      sourceLabel: "CLI Proxy",
      plan: "Codex OSS",
    });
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
    // A usage-only hub has no receiving instance to target.
    expect(
      collectLimitNoticeEntries(new Map([[EnvironmentId.make("a"), desktop]]))[0]?.syncCovered,
    ).toBe(false);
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

  it.each(["qoder", "codex"])(
    "only offers sign-in sync for %s while the machine allows it",
    (name) => {
      const driver = ProviderDriverKind.make(name);
      const instanceId = ProviderInstanceId.make(name);
      const syncable = (mode: "off" | "linked", homes: readonly string[] = []) =>
        collectLimitNoticeEntries(
          new Map([
            [
              EnvironmentId.make("worker"),
              {
                entry: { target: { label: "Worker" } },
                serverConfig: {
                  providers: [
                    provider({ driver, instanceId, auth: { status: "unauthenticated" } }),
                  ],
                  settings: {
                    providerInstances: { [instanceId]: { driver, enabled: true } },
                    providerSignInSource: { mode },
                    homeEnvironmentIds: homes.map((id) => EnvironmentId.make(id)),
                  },
                },
              },
            ],
          ]),
        )[0];
      expect(syncable("linked")).toMatchObject({ kind: "signedOut", syncCovered: true });
      expect(syncable("linked", ["worker"])).toMatchObject({ syncCovered: false });
      expect(syncable("linked", ["home"])).toMatchObject({ syncCovered: true });
      expect(syncable("off")).toMatchObject({ kind: "signedOut", syncCovered: false });
    },
  );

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

  it("does not clear another provider instance's warning just because the driver matches", () => {
    const driver = ProviderDriverKind.make("acpRegistry");
    const ready = provider({
      driver,
      instanceId: ProviderInstanceId.make("copilot"),
      auth: { status: "authenticated" },
    });
    const signedOut = provider({
      driver,
      instanceId: ProviderInstanceId.make("cline"),
      auth: { status: "unauthenticated" },
    });
    const entries = collectLimitNoticeEntries(
      new Map([
        [EnvironmentId.make("office"), presentationOf([ready])],
        [EnvironmentId.make("desk"), presentationOf([signedOut])],
      ]),
    );
    expect(entries.find((entry) => entry.instanceId === "cline")?.readyElsewhere).toBe(false);
  });

  it("marks a sign-out covered by another machine, and a default nobody set up", () => {
    const ready = provider({ displayName: "Codex", auth: { status: "authenticated" } });
    const signedOut = provider({ displayName: "Codex", auth: { status: "unauthenticated" } });
    const configured = {
      entry: { target: { label: "dell" } },
      serverConfig: {
        providers: [signedOut],
        settings: { providerInstances: { [signedOut.instanceId]: { driver: signedOut.driver } } },
      },
    };
    const entries = collectLimitNoticeEntries(
      new Map([
        [EnvironmentId.make("mac"), presentationOf([ready])],
        [EnvironmentId.make("dell"), configured],
        [
          EnvironmentId.make("vps"),
          { ...presentationOf([signedOut]), entry: { target: { label: "vps" } } },
        ],
      ]),
    );
    const byMachine = new Map(
      entries
        .filter((entry) => entry.kind === "signedOut")
        .map((entry) => [entry.environmentId, entry]),
    );
    expect(byMachine.get("dell")).toMatchObject({
      kind: "signedOut",
      configured: true,
      readyElsewhere: true,
    });
    expect(byMachine.get("vps")).toMatchObject({ configured: false, readyElsewhere: true });
    expect(byMachine.has("mac")).toBe(false);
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

describe("Two distinct Codex Hub accounts & cross-machine dedup", () => {
  const checkedAt = "2026-12-18T10:00:00.000Z";
  it("keeps two distinct Codex Hub accounts separate while deduplicating one matched native account across machines", () => {
    const codexDriver = ProviderDriverKind.make("codex");
    const hubSource = {
      id: UsageLimitSourceId.make("cliproxy_local"),
      kind: "cliproxy" as const,
      label: "CLIProxyAPI",
      endpoint: "http://127.0.0.1:8317",
      checkedAt,
      accounts: [
        {
          id: "pro100.json",
          driver: codexDriver,
          email: "owner@example.com",
          workspaceId: "ws-pro100",
          plan: "Pro",
          usageLimits: {
            checkedAt: "2026-12-18T10:05:00.000Z",
            windows: [{ ...window, id: "weekly", usedPercent: 18 }],
          },
        },
        {
          id: "plus.json",
          driver: codexDriver,
          email: "owner@example.com",
          workspaceId: "ws-plus",
          plan: "Plus",
          usageLimits: {
            checkedAt: "2026-12-18T10:05:00.000Z",
            windows: [{ ...window, id: "weekly", usedPercent: 62 }],
          },
        },
      ],
    };
    const nativeProOnMac = provider({
      driver: codexDriver,
      instanceId: ProviderInstanceId.make("codex"),
      displayName: "Codex",
      auth: {
        status: "authenticated",
        email: "owner@example.com",
        workspaceId: "ws-pro100",
      },
      usageLimits: {
        checkedAt: "2026-12-18T10:00:00.000Z",
        plan: "Pro",
        windows: [{ ...window, id: "weekly", usedPercent: 15 }],
      },
    });
    const nativeProOnOmarchy = provider({
      driver: codexDriver,
      instanceId: ProviderInstanceId.make("codex"),
      displayName: "Codex",
      auth: {
        status: "authenticated",
        email: "owner@example.com",
        workspaceId: "ws-pro100",
      },
      usageLimits: {
        checkedAt: "2026-12-18T10:02:00.000Z",
        plan: "Pro",
        windows: [{ ...window, id: "weekly", usedPercent: 16 }],
      },
    });

    const accounts = collectLimitAccounts(
      new Map([
        [
          EnvironmentId.make("mac"),
          {
            entry: { target: { label: "iMac" } },
            serverConfig: {
              providers: [nativeProOnMac],
              usageLimitSources: [hubSource],
            },
          },
        ],
        [
          EnvironmentId.make("omarchy"),
          {
            entry: { target: { label: "omarchy" } },
            serverConfig: {
              providers: [nativeProOnOmarchy],
            },
          },
        ],
      ]),
    );

    expect(accounts).toHaveLength(2);
    const proAccount = accounts.find((account) => account.plan === "Pro");
    const plusAccount = accounts.find((account) => account.plan === "Plus");
    expect(proAccount?.environments.map((env) => env.label)).toEqual(["iMac", "omarchy"]);
    expect(proAccount?.limits.windows[0]?.usedPercent).toBe(18);
    expect(plusAccount?.limits.windows[0]?.usedPercent).toBe(62);
    expect(plusAccount?.environments).toEqual([]);
  });

  it("qualifies repeated email-less accounts by distinct plan before falling back to machine names", () => {
    const codexDriver = ProviderDriverKind.make("codex");
    const accounts = collectLimitAccounts(
      new Map([
        [
          EnvironmentId.make("mac"),
          {
            entry: { target: { label: "iMac" } },
            serverConfig: {
              providers: [
                provider({
                  driver: codexDriver,
                  instanceId: ProviderInstanceId.make("codex"),
                  displayName: "Codex",
                  auth: { status: "authenticated" },
                  usageLimits: {
                    checkedAt,
                    plan: "Pro",
                    credentialFingerprint: "fp-pro",
                    windows: [{ ...window, usedPercent: 10 }],
                  },
                }),
              ],
            },
          },
        ],
        [
          EnvironmentId.make("omarchy"),
          {
            entry: { target: { label: "omarchy" } },
            serverConfig: {
              providers: [
                provider({
                  driver: codexDriver,
                  instanceId: ProviderInstanceId.make("codex"),
                  displayName: "Codex",
                  auth: { status: "authenticated" },
                  usageLimits: {
                    checkedAt,
                    plan: "Plus",
                    credentialFingerprint: "fp-plus",
                    windows: [{ ...window, usedPercent: 40 }],
                  },
                }),
              ],
            },
          },
        ],
      ]),
    );

    expect(accounts.map((account) => account.displayName)).toEqual(["Codex · Pro", "Codex · Plus"]);
  });

  it("pools a mixed fleet with two Codex Hub accounts, synced and unsynced copies, and local Claude", () => {
    const fleetNow = Date.parse("2026-12-18T10:30:00.000Z");
    const ownerEmail = "owner@example.com";
    const proPlan = "ChatGPT Pro 100 Subscription";
    const plusPlan = "ChatGPT Plus Subscription";
    const claudePlan = "Claude Pro Subscription";
    const proFingerprint = "acct-pro100";
    const plusFingerprint = "acct-plus";
    const claudeFingerprint = "claude-local";
    const codexDriver = ProviderDriverKind.make("codex");
    const claudeDriver = ProviderDriverKind.make("claudeAgent");
    const codexWindows = (primary: number, secondary: number) => [
      {
        id: "primary",
        kind: "session" as const,
        label: "Session",
        usedPercent: primary,
        windowDurationMins: 300,
        resetsAt: "2026-12-18T15:00:00.000Z",
      },
      {
        id: "secondary",
        kind: "weekly" as const,
        label: "Weekly",
        usedPercent: secondary,
        windowDurationMins: 10_080,
        resetsAt: "2026-12-24T10:00:00.000Z",
      },
    ];
    const hubSource = {
      id: UsageLimitSourceId.make("cliproxy_local"),
      kind: "cliproxy" as const,
      label: "CLIProxyAPI",
      origin: "http://127.0.0.1:8317",
      endpoint: "http://127.0.0.1:8317",
      checkedAt: "2026-12-18T10:05:00.000Z",
      accounts: [
        {
          id: "codex-pro100.json",
          driver: codexDriver,
          email: ownerEmail,
          workspaceId: "acct-pro100",
          plan: proPlan,
          usageLimits: {
            checkedAt: "2026-12-18T10:05:00.000Z",
            plan: proPlan,
            credentialFingerprint: proFingerprint,
            windows: codexWindows(18, 30),
          },
        },
        {
          id: "codex-plus.json",
          driver: codexDriver,
          email: ownerEmail,
          workspaceId: "acct-plus",
          plan: plusPlan,
          usageLimits: {
            checkedAt: "2026-12-18T10:05:00.000Z",
            plan: plusPlan,
            credentialFingerprint: plusFingerprint,
            windows: codexWindows(55, 70),
          },
        },
      ],
    };
    const nativeProOnMac = provider({
      driver: codexDriver,
      instanceId: ProviderInstanceId.make("codex"),
      displayName: "Codex",
      auth: {
        status: "authenticated",
        email: ownerEmail,
        workspaceId: "acct-pro100",
      },
      checkedAt: "2026-12-18T10:00:00.000Z",
      usageLimits: {
        checkedAt: "2026-12-18T10:00:00.000Z",
        plan: proPlan,
        credentialFingerprint: proFingerprint,
        windows: codexWindows(15, 25),
      },
    });
    const localClaudeOnMac = provider({
      driver: claudeDriver,
      instanceId: ProviderInstanceId.make("claude"),
      displayName: "Claude",
      auth: { status: "authenticated", email: "claude-local@example.com", label: claudePlan },
      checkedAt: "2026-12-18T10:00:00.000Z",
      usageLimits: {
        checkedAt: "2026-12-18T10:00:00.000Z",
        plan: claudePlan,
        credentialFingerprint: claudeFingerprint,
        windows: [
          {
            id: "five_hour",
            kind: "session",
            label: "Session",
            usedPercent: 22,
            windowDurationMins: 300,
            resetsAt: "2026-12-18T15:00:00.000Z",
          },
          {
            id: "seven_day",
            kind: "weekly",
            label: "Weekly",
            usedPercent: 44,
            windowDurationMins: 10_080,
            resetsAt: "2026-12-24T10:00:00.000Z",
          },
        ],
      },
    });
    const syncedProOnRemoteOne = provider({
      driver: codexDriver,
      instanceId: ProviderInstanceId.make("codex"),
      displayName: "Codex",
      auth: {
        status: "authenticated",
        email: ownerEmail,
        workspaceId: "acct-pro100",
      },
      checkedAt: "2026-12-18T10:01:00.000Z",
      usageLimits: {
        checkedAt: "2026-12-18T10:01:00.000Z",
        plan: proPlan,
        credentialFingerprint: proFingerprint,
        windows: codexWindows(16, 26),
      },
    });
    const unsyncedProOnRemoteTwo = provider({
      driver: codexDriver,
      instanceId: ProviderInstanceId.make("codex-local"),
      displayName: "Codex",
      auth: {
        status: "authenticated",
        email: ownerEmail,
        workspaceId: "acct-pro100",
      },
      checkedAt: "2026-12-18T10:02:00.000Z",
      usageLimits: {
        checkedAt: "2026-12-18T10:02:00.000Z",
        plan: proPlan,
        credentialFingerprint: proFingerprint,
        windows: codexWindows(17, 27),
      },
    });
    const presentations = new Map([
      [
        EnvironmentId.make("mac"),
        {
          entry: { target: { label: "Mac" } },
          serverConfig: {
            providers: [nativeProOnMac, localClaudeOnMac],
            usageLimitSources: [hubSource],
          },
        },
      ],
      [
        EnvironmentId.make("remote-1"),
        {
          entry: { target: { label: "Remote Server 1" } },
          serverConfig: { providers: [syncedProOnRemoteOne] },
        },
      ],
      [
        EnvironmentId.make("remote-2"),
        {
          entry: { target: { label: "Remote Server 2" } },
          serverConfig: { providers: [unsyncedProOnRemoteTwo] },
        },
      ],
    ]);

    const accounts = collectLimitAccounts(presentations);
    expect(accounts).toHaveLength(3);
    const codexAccounts = accounts.filter((account) => account.driver === codexDriver);
    expect(codexAccounts).toHaveLength(2);
    const proAccount = codexAccounts.find((account) => account.plan === proPlan);
    const plusAccount = codexAccounts.find((account) => account.plan === plusPlan);
    expect(proAccount).toBeDefined();
    expect(plusAccount).toBeDefined();

    expect(proAccount?.environments).toEqual([
      { environmentId: "mac", label: "Mac" },
      { environmentId: "remote-1", label: "Remote Server 1" },
      { environmentId: "remote-2", label: "Remote Server 2" },
    ]);
    expect(proAccount?.email).toBe(ownerEmail);
    expect(proAccount?.limits.credentialFingerprint).toBe(proFingerprint);
    const proPrimaryTitle = proAccount?.displayName ?? proAccount?.plan ?? "";
    expect(proPrimaryTitle).not.toMatch(/Mac|Remote Server/);
    expect(
      proAccount?.limits.windows.map(({ id, kind, usedPercent }) => ({ id, kind, usedPercent })),
    ).toEqual([
      { id: "primary", kind: "session", usedPercent: 18 },
      { id: "secondary", kind: "weekly", usedPercent: 30 },
    ]);

    expect(plusAccount?.environments).toEqual([]);
    expect(plusAccount?.email).toBe(ownerEmail);
    expect(plusAccount?.sourceLabel).toBe("Mac · CLIProxyAPI");
    expect(plusAccount?.limits.credentialFingerprint).toBe(plusFingerprint);
    expect(
      plusAccount?.limits.windows.map(({ id, kind, usedPercent }) => ({
        id,
        kind,
        usedPercent,
      })),
    ).toEqual([
      { id: "primary", kind: "session", usedPercent: 55 },
      { id: "secondary", kind: "weekly", usedPercent: 70 },
    ]);

    const pools = collectLimitPools(accounts, fleetNow);
    const codexPool = pools.find((pool) => pool.driver === codexDriver);
    expect(codexPool?.accounts).toHaveLength(2);
    expect(codexPool?.accounts.map((account) => account.plan).toSorted()).toEqual(
      [proPlan, plusPlan].toSorted(),
    );
    expect(codexPool?.windows.map((poolWindow) => poolWindow.id)).toEqual(["session", "weekly"]);
    for (const poolWindow of codexPool?.windows ?? []) {
      expect(poolWindow.members).toHaveLength(2);
      const proMember = poolWindow.members.find((member) => member.account === proAccount);
      const plusMember = poolWindow.members.find((member) => member.account === plusAccount);
      expect(proMember?.window.usedPercent).toBe(poolWindow.id === "session" ? 18 : 30);
      expect(plusMember?.window.usedPercent).toBe(poolWindow.id === "session" ? 55 : 70);
    }

    const macCodexReport = collectProviderUsageLimits(
      nativeProOnMac.instanceId,
      [nativeProOnMac, localClaudeOnMac],
      [hubSource],
      fleetNow,
    );
    expect(macCodexReport?.accounts).toHaveLength(1);
    expect(macCodexReport?.accounts[0]?.plan).toBe(proPlan);
    expect(macCodexReport?.accounts[0]?.instanceId).toBe(nativeProOnMac.instanceId);
    expect(
      macCodexReport?.accounts[0]?.limits.windows.map((poolWindow) => poolWindow.usedPercent),
    ).toEqual([15, 25]);

    // The Codex Hub instance reaches the hub at its configured base URL and shows each account once.
    const codexHubOnMac = provider({
      driver: codexDriver,
      instanceId: ProviderInstanceId.make("codex_hub"),
      displayName: "Codex Hub",
      auth: { status: "authenticated", endpoint: "http://127.0.0.1:8317" },
      checkedAt: "2026-12-18T10:00:00.000Z",
    });
    const hubReport = collectProviderUsageLimits(
      codexHubOnMac.instanceId,
      [nativeProOnMac, codexHubOnMac, localClaudeOnMac],
      [hubSource],
      fleetNow,
    );
    expect(
      hubReport?.accounts.map((account) => [account.plan, account.limits.windows.length]),
    ).toEqual(
      expect.arrayContaining([
        [proPlan, 2],
        [plusPlan, 2],
      ]),
    );
    expect(hubReport?.accounts).toHaveLength(2);

    const claudeAccounts = accounts.filter((account) => account.driver === claudeDriver);
    expect(claudeAccounts).toHaveLength(1);
    expect(claudeAccounts[0]).toMatchObject({
      email: "claude-local@example.com",
      plan: claudePlan,
      environments: [{ environmentId: "mac", label: "Mac" }],
      sourceLabel: null,
      limits: { credentialFingerprint: claudeFingerprint },
    });
    expect(
      claudeAccounts[0]?.limits.windows.map(({ id, kind, usedPercent }) => ({
        id,
        kind,
        usedPercent,
      })),
    ).toEqual([
      { id: "five_hour", kind: "session", usedPercent: 22 },
      { id: "seven_day", kind: "weekly", usedPercent: 44 },
    ]);
    const claudePool = pools.find((pool) => pool.driver === claudeDriver);
    expect(claudePool?.accounts).toHaveLength(1);
    expect(claudePool?.windows.map((poolWindow) => poolWindow.id)).toEqual([
      "five_hour",
      "seven_day",
    ]);
    expect(claudePool?.windows.map((poolWindow) => poolWindow.members.length)).toEqual([1, 1]);
    expect(claudePool?.windows.map((poolWindow) => poolWindow.usedPercent)).toEqual([22, 44]);

    const macClaudeReport = collectProviderUsageLimits(
      localClaudeOnMac.instanceId,
      [nativeProOnMac, localClaudeOnMac],
      [hubSource],
      fleetNow,
    );
    expect(macClaudeReport?.accounts).toHaveLength(1);
    expect(macClaudeReport?.accounts[0]?.plan).toBe(claudePlan);
    expect(
      macClaudeReport?.accounts[0]?.limits.windows.map(({ id, usedPercent }) => [id, usedPercent]),
    ).toEqual([
      ["five_hour", 22],
      ["seven_day", 44],
    ]);
  });
});

describe("usage limit window visibility", () => {
  const qoder = ProviderDriverKind.make("qoder");
  const claudeAgent = ProviderDriverKind.make("claudeAgent");
  const limit = (
    id: string,
    kind: ServerProviderUsageWindow["kind"],
  ): Pick<ServerProviderUsageWindow, "id" | "kind"> => ({ id, kind });

  it("keeps session, weekly, and plan windows in view and leaves bonus credits behind", () => {
    const windows = [
      limit("session", "session"),
      limit("weekly", "weekly"),
      limit("qoder-plan-credits", "monthly"),
      limit("qoder-add-on-credits", "other"),
    ];
    const shown = shownUsageLimitWindowKeys(qoder, windows, undefined);
    expect([...shown]).toEqual(["session:session", "weekly:weekly", "monthly:qoder-plan-credits"]);
  });

  it("keeps bonus-only providers visible because they have no plan window", () => {
    const shown = shownUsageLimitWindowKeys(
      qoder,
      [limit("qoder-add-on-credits", "other")],
      undefined,
    );
    expect(shown).toEqual(new Set(["other:qoder-add-on-credits"]));
  });

  it("honors a pinned bonus credit and a hidden plan window per provider", () => {
    const windows = [
      limit("qoder-plan-credits", "monthly"),
      limit("qoder-add-on-credits", "other"),
    ];
    const shown = shownUsageLimitWindowKeys(qoder, windows, {
      qoder: {
        "monthly:qoder-plan-credits": "hidden",
        "other:qoder-add-on-credits": "shown",
      },
    });
    expect(shown).toEqual(new Set(["other:qoder-add-on-credits"]));
  });

  it("keys limits by kind and id so pooled windows stay distinct", () => {
    expect(usageLimitWindowKey(limit("primary", "session"))).toBe("session:primary");
    expect(usageLimitWindowKey(limit("session", "session"))).toBe("session:session");
  });

  it("records a toggle for one provider without disturbing another", () => {
    expect(
      setUsageLimitWindowShown(
        { [claudeAgent]: { "session:five_hour": "hidden" } },
        qoder,
        limit("qoder-add-on-credits", "other"),
        true,
      ),
    ).toEqual({
      [claudeAgent]: { "session:five_hour": "hidden" },
      qoder: { "other:qoder-add-on-credits": "shown" },
    });
  });
});
