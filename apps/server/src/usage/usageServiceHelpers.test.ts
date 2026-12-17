import { describe, expect, it } from "@effect/vitest";
import { USAGE_CONTRACT_VERSION, UsageDay, type UsageSummary } from "@t3tools/contracts";
import type { UsageRecord } from "@t3tools/provider-core/server/usage";

import { preAggregateFileRecords } from "./usageAggregation.ts";
import {
  classifyFileModelFilter,
  mergePreAggregatedRollups,
  parsePersistedSummaryCache,
} from "./usageServiceHelpers.ts";

function makeRecord(overrides: Partial<UsageRecord> = {}): UsageRecord {
  return {
    provider: "qoder",
    timestampMs: Date.parse("2026-08-01T10:00:00Z"),
    model: "qoder-pro",
    sessionId: "sess-1",
    totals: {
      uncachedInputTokens: 100,
      cachedInputTokens: 50,
      cacheCreationTokens: 0,
      outputTokens: 40,
      reasoningTokens: 0,
    },
    reportedCostUsd: null,
    speed: "standard",
    dedupeKey: null,
    ...overrides,
  };
}

function makeValidSummary(): UsageSummary {
  return {
    contractVersion: USAGE_CONTRACT_VERSION,
    readAt: "2026-08-02T00:00:00.000Z",
    timeZone: "UTC",
    sinceDay: UsageDay.make("2026-08-01"),
    untilDay: UsageDay.make("2026-08-02"),
    buckets: [
      {
        day: UsageDay.make("2026-08-01"),
        provider: "qoder",
        model: "qoder-pro",
        sourcePath: "/tmp/qoder",
        totals: {
          uncachedInputTokens: 100,
          cachedInputTokens: 50,
          cacheCreationTokens: 0,
          outputTokens: 40,
          reasoningTokens: 0,
        },
        costUsd: 0,
        reportedCredits: 3.5,
        creditRecords: 2,
        cacheSavingsUsd: 0,
        costSource: "unpriced",
        records: 2,
        unpricedRecords: 2,
        unpricedTokens: 190,
        sessions: 1,
      },
    ],
    sources: [
      {
        fingerprint: {
          hostId: "test-host",
          provider: "qoder",
          resolvedHomePath: "/tmp/qoder",
          volumeId: "1:2",
        },
        status: "ok",
        scannedFiles: 1,
        skippedFiles: 0,
        malformedRecords: 0,
        distinctSessions: 1,
        message: null,
      },
    ],
    pricing: {
      status: "cached",
      source: "https://example.invalid/rates.json",
      fetchedAt: "2026-08-01T00:00:00.000Z",
      knownModels: 10,
    },
    scanDurationMs: 5,
    accessRequests: [
      {
        instanceId: "pi" as UsageSummary["accessRequests"] extends
          | ReadonlyArray<infer T>
          | undefined
          ? T extends { readonly instanceId: infer Id }
            ? Id
            : never
          : never,
        driver: "pi" as NonNullable<UsageSummary["accessRequests"]>[number]["driver"],
        provider: "pi",
        paths: ["/tmp/pi/sessions"],
      },
    ],
    revision: "rev-abc",
  };
}

function wrapCache(summary: unknown): string {
  return JSON.stringify({
    version: 1,
    contractVersion: USAGE_CONTRACT_VERSION,
    scanCacheSize: 1024,
    scanCacheMtimeMs: 1_786_000_000_000,
    ratesCacheSize: 512,
    ratesCacheMtimeMs: 1_786_000_000_000,
    entries: [{ key: "k1", summary }],
  });
}

describe("usageServiceHelpers", () => {
  describe("mergePreAggregatedRollups", () => {
    const options = { timeZone: "UTC", rates: new Map() };

    it("preserves reportedCredits and creditRecords identically to full pre-aggregation", () => {
      const baseRecords = [
        makeRecord({ reportedCredits: 1.25 }),
        makeRecord({ sessionId: "sess-2" }),
      ];
      const addedRecords = [
        makeRecord({ reportedCredits: 2.5, sessionId: "sess-3" }),
        makeRecord({ reportedCredits: 0.75, sessionId: "sess-1" }),
      ];

      const merged = mergePreAggregatedRollups(
        preAggregateFileRecords(baseRecords, options),
        preAggregateFileRecords(addedRecords, options),
      );
      const full = preAggregateFileRecords([...baseRecords, ...addedRecords], options);

      expect(merged).toEqual(full);
      expect(merged.buckets[0]?.reportedCredits).toBeCloseTo(4.5, 12);
      expect(merged.buckets[0]?.creditRecords).toBe(3);
    });

    it("adds credits when only base or only added has reportedCredits and omits them when neither does", () => {
      const noCredits = preAggregateFileRecords([makeRecord()], options);
      const withCredits = preAggregateFileRecords([makeRecord({ reportedCredits: 2 })], options);

      const addedCredits = mergePreAggregatedRollups(noCredits, withCredits);
      expect(addedCredits.buckets[0]?.reportedCredits).toBe(2);
      expect(addedCredits.buckets[0]?.creditRecords).toBe(1);

      const keptCredits = mergePreAggregatedRollups(withCredits, noCredits);
      expect(keptCredits.buckets[0]?.reportedCredits).toBe(2);
      expect(keptCredits.buckets[0]?.creditRecords).toBe(1);

      const stillNoCredits = mergePreAggregatedRollups(noCredits, noCredits);
      expect(stillNoCredits.buckets[0]?.reportedCredits).toBeUndefined();
      expect(stillNoCredits.buckets[0]?.creditRecords).toBeUndefined();
    });
  });

  describe("parsePersistedSummaryCache", () => {
    it("accepts a valid persisted summary snapshot", () => {
      const summary = makeValidSummary();
      const parsed = parsePersistedSummaryCache(wrapCache(summary));
      expect(parsed).not.toBeNull();
      expect(parsed?.entries).toHaveLength(1);
      expect(parsed?.entries[0]?.summary).toEqual(summary);
    });

    it("rejects malformed bucket, source, pricing, accessRequest, and notModified elements", () => {
      const base = makeValidSummary();
      const invalidVariants: unknown[] = [
        { ...base, buckets: [null] },
        { ...base, buckets: [{ ...base.buckets[0], totals: null }] },
        {
          ...base,
          buckets: [
            { ...base.buckets[0], totals: { ...base.buckets[0]!.totals, outputTokens: -1 } },
          ],
        },
        { ...base, buckets: [{ ...base.buckets[0], provider: "unknown-provider" }] },
        { ...base, buckets: [{ ...base.buckets[0], day: "2026/08/01" }] },
        { ...base, buckets: [{ ...base.buckets[0], reportedCredits: -1 }] },
        { ...base, sources: [null] },
        { ...base, sources: [{ ...base.sources[0], fingerprint: null }] },
        { ...base, sources: [{ ...base.sources[0], status: "bogus" }] },
        { ...base, pricing: { ...base.pricing, status: "stale" } },
        { ...base, pricing: { ...base.pricing, knownModels: -2 } },
        { ...base, accessRequests: [null] },
        { ...base, accessRequests: [{ ...base.accessRequests![0], paths: [123] }] },
        { ...base, accessRequests: "bad" },
        { ...base, notModified: true },
      ];

      for (const variant of invalidVariants) {
        expect(parsePersistedSummaryCache(wrapCache(variant))).toBeNull();
      }
    });
  });

  describe("classifyFileModelFilter", () => {
    it("classifies all, none, and partial model matches accurately", () => {
      const models = [{ model: "claude-sonnet-4-5" }, { model: "claude-opus-4-5" }];
      expect(classifyFileModelFilter(undefined, "claude", models)).toBe("all");
      expect(classifyFileModelFilter({ exclude: [{ model: "gpt-5" }] }, "claude", models)).toBe(
        "all",
      );
      expect(
        classifyFileModelFilter({ exclude: [{ model: "claude-opus-4-5" }] }, "claude", models),
      ).toBe("partial");
      expect(classifyFileModelFilter({ include: [{ model: "gpt-5" }] }, "claude", models)).toBe(
        "none",
      );
    });
  });
});
