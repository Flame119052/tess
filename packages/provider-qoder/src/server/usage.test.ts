import { assert, describe, it } from "@effect/vitest";
import type { UsageInfo } from "@qoder-ai/qoder-agent-sdk";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import {
  makeQoderAccountReader,
  QODER_ACCOUNT_TTL_MS,
  QoderControlError,
  readQoderControlReport,
  type QoderControlReport,
} from "./account.ts";
import {
  normalizeQoderPromptUsage,
  qoderUsageLimits,
  readQoderPromptQuota,
  readQoderUsageInfo,
} from "./usage.ts";

const checkedAt = "2026-12-17T10:00:00.000Z";

const usageInfoResponse = {
  usage: {
    userType: "pro",
    totalUsagePercentage: 30,
    isQuotaExceeded: false,
    expiresAt: 1_800_000_000_000,
    userQuota: { total: 2000, used: 600, remaining: 1400, percentage: 30, unit: "credits" },
    addOnQuota: { total: 0, used: 0, remaining: 0, percentage: 0, detailUrl: "https://x" },
    orgResourcePackage: { cap: 100, used: 10, remaining: 90, available: false },
  },
  session: { total_credits: 3, model_usage: [] },
};

describe("Qoder usage", () => {
  it.effect("identifies a shared personal allowance even when Qoder omits the account id", () =>
    Effect.gen(function* () {
      const personal = { userQuota: usageInfoResponse.usage.userQuota };
      const read = Effect.fnUntraced(function* (usage: UsageInfo, token?: string) {
        const report = yield* readQoderControlReport(
          {
            command: "/fake/qodercli",
            environment: token ? { QODER_PERSONAL_ACCESS_TOKEN: token } : {},
          },
          async () => ({
            async getUsageInfo() {
              return usage;
            },
            async getModels() {
              return [];
            },
            async stop() {},
          }),
        );
        const reader = yield* makeQoderAccountReader({ readReport: Effect.succeed(report) });
        const limits = (yield* reader.read).usageLimits;
        if (token) assert.notInclude(JSON.stringify({ report, limits }), token);
        return limits.credentialFingerprint;
      });
      const token = "test-only-personal-access";
      const first = yield* read(personal, token);
      assert.match(first ?? "", /^[a-f0-9]{32}$/);
      assert.equal(first, yield* read(personal, token));
      assert.equal(
        first,
        yield* read({ addOnQuota: { total: 10, used: 1, percentage: 10 } }, token),
      );
      assert.notEqual(first, yield* read(personal, "second-test-access"));
      const known = { ...personal, userId: "verified-account" };
      assert.isDefined(yield* read(known));
      assert.equal(yield* read(known, token), yield* read(known));
      assert.isUndefined(
        yield* read({ ...known, dedicatedResourcePackages: [{ id: "team" }] }, token),
      );
      assert.isUndefined(yield* read({ userQuota: {} }, token));
      assert.isUndefined(yield* read(personal));
      assert.isUndefined(yield* read(usageInfoResponse.usage, token));
      assert.isUndefined(
        yield* read({ ...personal, dedicatedResourcePackages: [{ id: "test" }] }, token),
      );
      assert.isUndefined(yield* read({}, token));
    }),
  );

  it("counts cache reads and writes as input, as T3 does", () => {
    assert.deepEqual(
      normalizeQoderPromptUsage({
        inputTokens: 10,
        outputTokens: 5,
        totalTokens: 15,
        cachedReadTokens: 100,
        cachedWriteTokens: 20,
      }),
      {
        inputTokens: 130,
        outputTokens: 5,
        totalTokens: 135,
        cachedReadTokens: 100,
        cachedWriteTokens: 20,
      },
    );
  });

  it("reads the session credits a prompt result reports, and nothing it does not", () => {
    assert.deepEqual(
      readQoderPromptQuota({
        quota: {
          token_count: { input_tokens: 10 },
          total_credits: 1.5,
          credits_by_model: { "qwen3.8-max": 1.5 },
          model_usage: [
            {
              model: "qwen3.8-max",
              token_count: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100 },
            },
          ],
        },
      }),
      {
        sessionCredits: 1.5,
        sessionCreditsByModel: { "qwen3.8-max": 1.5 },
        creditsHistoryIncomplete: false,
        modelTokens: [
          {
            model: "qwen3.8-max",
            inputTokens: 10,
            outputTokens: 5,
            cacheReadTokens: 100,
            cacheCreationTokens: 0,
          },
        ],
      },
    );
    assert.deepEqual(readQoderPromptQuota({ quota: { credits_history_incomplete: true } }), {
      creditsHistoryIncomplete: true,
      modelTokens: [],
    });
    assert.isUndefined(readQoderPromptQuota({ other: 1 }));
    assert.isUndefined(readQoderPromptQuota(undefined));
  });

  it("keeps a plan balance reported without a used count and skips incomplete pools", () => {
    const limits = qoderUsageLimits(
      {
        userQuota: { total: 200, remaining: 50 },
        addOnQuota: { cap: 100, remaining: -1 },
        orgResourcePackage: { remaining: 20 },
      },
      checkedAt,
    );
    assert.deepEqual(limits.windows, [
      {
        id: "qoder-plan-credits",
        kind: "monthly",
        label: "Plan credits",
        usedPercent: 75,
        credits: { total: 200, remaining: 50 },
      },
    ]);
  });

  it("maps get_usage_info onto credit windows without a reset time", () => {
    const info = readQoderUsageInfo(usageInfoResponse);
    if (info === undefined) return assert.fail("usage info was not read");
    const limits = qoderUsageLimits(info, checkedAt);
    assert.deepEqual(limits, {
      checkedAt,
      plan: "pro",
      windows: [
        {
          id: "qoder-plan-credits",
          kind: "monthly",
          label: "Plan credits",
          usedPercent: 30,
          credits: { total: 2000, used: 600, remaining: 1400 },
        },
        {
          id: "qoder-add-on-credits",
          kind: "other",
          label: "Add-on credits",
          usedPercent: 100,
          credits: { total: 0, used: 0, remaining: 0 },
        },
      ],
    });
    assert.isUndefined(readQoderUsageInfo({ usage: null, usage_error: "Not logged in" }));
    const empty = qoderUsageLimits({ isQuotaExceeded: true }, checkedAt);
    assert.equal(empty.unavailable?.reason, "probeFailed");
    assert.deepEqual(empty.notes, ["Qoder reports the Credits quota is used up."]);
    assert.equal(
      qoderUsageLimits(
        {
          userType: "personal_professional",
          userQuota: { total: 2000, used: 0, remaining: 2000, percentage: 0 },
        },
        checkedAt,
      ).plan,
      "Pro",
    );
  });

  it.effect("discards the cached balance on a new login even if its first read fails", () =>
    Effect.gen(function* () {
      let reads = 0;
      const reader = yield* makeQoderAccountReader({
        readReport: Effect.suspend(() =>
          ++reads === 1
            ? Effect.succeed<QoderControlReport>({ models: [], usageInfo: usageInfoResponse })
            : Effect.fail(new QoderControlError({ detail: "offline" })),
        ),
      });
      yield* reader.setLogin("first");
      assert.equal((yield* reader.read).usageLimits.windows[0]?.usedPercent, 30);
      const cached = yield* reader.lastLimits;
      assert.equal(cached?.windows[0]?.usedPercent, 30);
      yield* TestClock.adjust(50);
      assert.deepEqual(yield* reader.lastLimits, cached);
      assert.equal(yield* reader.setLogin("first"), false);
      assert.equal((yield* reader.read).usageLimits.windows[0]?.usedPercent, 30);
      assert.equal(reads, 1);
      assert.equal(yield* reader.setLogin("second"), true);
      assert.isUndefined(yield* reader.lastLimits);
      assert.equal((yield* reader.read).usageLimits.unavailable?.reason, "probeFailed");
      assert.equal(reads, 2);
      yield* reader.setLogin(undefined);
      yield* reader.setLogin("second");
      yield* reader.read;
      assert.equal(reads, 3);
    }),
  );

  it.effect("reuses a reading for the TTL, keeps the last good one, and never stacks probes", () =>
    Effect.gen(function* () {
      const reads: Array<"ok" | "fail" | "empty"> = ["ok", "fail", "empty", "ok"];
      let launches = 0;
      const reader = yield* makeQoderAccountReader({
        readReport: Effect.suspend(() => {
          launches += 1;
          const next = reads.shift();
          return next === "fail"
            ? Effect.fail(new QoderControlError({ detail: "boom" }))
            : Effect.succeed<QoderControlReport>({
                models: [{ value: "auto", displayName: "Auto" }],
                usageInfo: next === "ok" ? usageInfoResponse : { usage: null },
              });
        }),
      });

      const first = yield* Effect.all([reader.read, reader.read, reader.read], {
        concurrency: "unbounded",
      });
      assert.equal(launches, 1);
      assert.equal(first[0].usageLimits.windows[0]?.usedPercent, 30);
      assert.deepEqual(
        (yield* reader.lastModels).map((model) => model.slug),
        ["auto"],
      );

      yield* TestClock.adjust(QODER_ACCOUNT_TTL_MS - 1);
      yield* reader.read;
      assert.equal(launches, 1);

      yield* reader.invalidate;
      const failed = yield* reader.read;
      assert.equal(launches, 2);
      assert.equal(failed.usageLimits.windows[0]?.usedPercent, 30);
      yield* reader.read;
      assert.equal(launches, 2, "a failure is held for the TTL too");

      yield* TestClock.adjust(QODER_ACCOUNT_TTL_MS);
      const empty = yield* reader.read;
      assert.equal(launches, 3);
      assert.deepEqual(
        empty.usageLimits,
        first[0].usageLimits,
        "an empty report keeps the last good one",
      );
    }),
  );

  it.effect(
    "reads the live catalog without a prompt, falls back to cache when live is empty, and closes the SDK even when quota is unavailable",
    () =>
      Effect.gen(function* () {
        let stopped = 0;
        const strategies: Array<string | undefined> = [];
        const report = yield* readQoderControlReport(
          { command: "/fake/qodercli", environment: {} },
          async () => ({
            async getModels(options) {
              strategies.push(options?.fetchStrategy);
              return options?.fetchStrategy === "cache"
                ? [
                    {
                      value: "mmodel_latest",
                      displayName: "MiniMax-M4",
                      description: "",
                      priceFactor: 0.2,
                    },
                  ]
                : [];
            },
            async getUsageInfo() {
              throw new Error("quota temporarily unavailable");
            },
            async stop() {
              stopped++;
            },
          }),
        );
        assert.deepEqual(strategies, ["live", "cache"]);
        assert.strictEqual(stopped, 1);
        assert.strictEqual(report.models.length, 1);
        assert.deepEqual(report.usageInfo, { usage: null });
      }),
  );

  it.effect(
    "reads live model multipliers without touching getUsageInfo when includeUsage is false",
    () =>
      Effect.gen(function* () {
        let usageCalls = 0;
        let modelCalls = 0;
        const report = yield* readQoderControlReport(
          { command: "/fake/qodercli", environment: {}, includeUsage: false },
          async () => ({
            async getModels() {
              modelCalls += 1;
              return [
                { value: "auto", displayName: "Auto", description: "", priceFactor: 0.3 },
                {
                  value: "gmodel_latest",
                  displayName: "GLM-5.4",
                  description: "",
                  priceFactor: 0.8,
                },
              ];
            },
            async getUsageInfo() {
              usageCalls += 1;
              return usageInfoResponse.usage;
            },
            async stop() {},
          }),
        );
        assert.strictEqual(usageCalls, 0);
        assert.strictEqual(modelCalls, 1);
        assert.strictEqual(report.models.length, 2);
        assert.deepEqual(report.usageInfo, { usage: null });

        let fullReads = 0;
        let modelsOnlyReads = 0;
        const reader = yield* makeQoderAccountReader({
          readReport: Effect.sync(() => {
            fullReads += 1;
            return {
              models: [{ value: "gmodel_latest", displayName: "GLM-5.4", priceFactor: 0.8 }],
              usageInfo: usageInfoResponse,
            };
          }),
          readModelsReport: Effect.sync(() => {
            modelsOnlyReads += 1;
            return {
              models: [{ value: "gmodel_latest", displayName: "GLM-5.4", priceFactor: 0.8 }],
              usageInfo: { usage: null },
            };
          }),
        });
        const models = yield* reader.readModels;
        assert.strictEqual(modelsOnlyReads, 1);
        assert.strictEqual(fullReads, 0);
        assert.equal(models[0]?.creditRate?.priceFactor, 0.8);
        assert.equal((yield* reader.lastModels)[0]?.slug, "gmodel_latest");

        // Once usage access is granted, `read` still probes quota immediately.
        const full = yield* reader.read;
        assert.strictEqual(fullReads, 1);
        assert.equal(full.usageLimits.windows[0]?.usedPercent, 30);
        // Subsequent `readModels` within TTL reuses the cached catalog with zero extra probes.
        yield* reader.readModels;
        assert.strictEqual(modelsOnlyReads, 1);
      }),
  );
});
