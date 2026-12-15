import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import {
  type CreditAlertObservation,
  UsageLimitsCreditAlertLedger,
} from "./UsageLimitsCreditAlerts.ts";

const nowAt = DateTime.makeUnsafe("2026-12-15T12:00:00.000Z");
const now = DateTime.toEpochMillis(nowAt);
const at = (minutesAgo: number) =>
  DateTime.formatIso(DateTime.subtract(nowAt, { minutes: minutesAgo }));

const observation = (overrides: Partial<CreditAlertObservation> = {}): CreditAlertObservation => ({
  service: "codex",
  accountScope: "instance:codex-work:account:ada",
  source: { kind: "provider-balance", label: "ChatGPT usage endpoint", authoritative: true },
  observedAt: at(1),
  outcome: "quota_exhausted",
  ...overrides,
});

describe("UsageLimitsCreditAlertLedger", () => {
  it("never says credits ran out for a failed workflow, rate limit, timeout or absent data", () => {
    const ledger = new UsageLimitsCreditAlertLedger();

    const failedWorkflow = ledger.observe(
      observation({
        source: { kind: "workflow", label: "Worker run", authoritative: false },
        outcome: "workflow_failed",
        reason: "Tool call failed",
        balance: { remainingPercent: 60 },
      }),
      now,
    );
    expect(failedWorkflow.claim).toBe("workflow_failed");
    expect(failedWorkflow.alert).toBe(false);
    expect(failedWorkflow.message).toBe(
      "The workflow failed. That alone does not show credits ran out.",
    );
    expect(failedWorkflow.message).not.toMatch(/^Credits ran out/);

    const rateLimited = ledger.observe(
      observation({
        source: { kind: "http-response", label: "HTTP 429", authoritative: false },
        outcome: "rate_limited",
        reason: "Too many requests",
      }),
      now,
    );
    expect(rateLimited.claim).toBe("rate_limited");
    expect(rateLimited.alert).toBe(false);
    expect(rateLimited.message).not.toMatch(/^Credits ran out/);

    for (const [outcome, reason] of [
      ["timeout", "Balance check timed out"],
      ["absent_data", "No usage returned"],
    ] as const) {
      const result = ledger.observe(
        observation({
          source: { kind: "probe", label: "Balance probe", authoritative: false },
          outcome,
          reason,
        }),
        now,
      );
      expect(result.claim).toBe("could_not_verify");
      expect(result.alert).toBe(false);
      expect(result.retryable).toBe(true);
      expect(result.message).toContain("couldn't verify");
      expect(result.message).not.toMatch(/^Credits ran out/);
    }
    expect(ledger.activeWarnings()).toEqual([]);
  });

  it("alerts only for fresh authoritative evidence scoped to that balance and dedupes the incident", () => {
    const ledger = new UsageLimitsCreditAlertLedger();
    const exhausted = ledger.observe(
      observation({
        reason: "Monthly credits exhausted",
        balance: { usedPercent: 100, resetsAt: "2026-12-16T00:00:00.000Z" },
      }),
      now,
    );
    expect(exhausted.claim).toBe("credits_exhausted");
    expect(exhausted.alert).toBe(true);
    expect(exhausted.warning).toMatchObject({
      service: "codex",
      accountScope: "instance:codex-work:account:ada",
      source: { label: "ChatGPT usage endpoint", authoritative: true },
      observedAt: at(1),
      reason: "Monthly credits exhausted",
    });
    expect(exhausted.message).toBe("Credits ran out for codex (instance:codex-work:account:ada).");

    const repeat = ledger.observe(observation({ observedAt: at(0) }), now);
    expect(repeat.claim).toBe("credits_exhausted");
    expect(repeat.alert).toBe(false);
    expect(repeat.warning?.id).toBe(exhausted.warning?.id);

    // Evidence for another account or service cannot clear or create this account's warning.
    const otherAccount = ledger.observe(
      observation({
        accountScope: "instance:codex-work:account:bob",
        outcome: "balance_ok",
      }),
      now,
    );
    expect(otherAccount.claim).toBe("no_alert");
    expect(ledger.activeWarnings().map((warning) => warning.accountScope)).toEqual([
      "instance:codex-work:account:ada",
    ]);
  });

  it("keeps stale healthy numbers dated, clears the old warning on a valid reset, and stays cleared after restart", () => {
    const ledger = new UsageLimitsCreditAlertLedger();
    const exhausted = ledger.observe(observation(), now);
    expect(exhausted.alert).toBe(true);

    const staleHealthy = ledger.observe(
      observation({
        observedAt: at(30),
        outcome: "balance_ok",
        balance: { remainingPercent: 80 },
      }),
      now,
    );
    expect(staleHealthy.claim).toBe("could_not_verify");
    expect(staleHealthy.freshness).toBe("stale");
    expect(staleHealthy.retryable).toBe(true);
    expect(staleHealthy.alert).toBe(false);
    expect(staleHealthy.warning?.id).toBe(exhausted.warning?.id);
    expect(staleHealthy.message).toContain(at(30));

    const reset = ledger.observe(
      observation({
        outcome: "quota_reset",
        observedAt: at(0),
        balance: { usedPercent: 0, resetsAt: "2026-12-15T17:00:00.000Z" },
      }),
      now,
    );
    expect(reset.claim).toBe("no_alert");
    expect(reset.alert).toBe(false);
    expect(ledger.activeWarnings()).toEqual([]);

    // A restart restores the serialized ledger; the old warning does not return.
    const restarted = new UsageLimitsCreditAlertLedger(
      JSON.parse(JSON.stringify(ledger.snapshot())),
    );
    expect(restarted.activeWarnings()).toEqual([]);
    const nextIncident = restarted.observe(observation({ observedAt: at(0) }), now);
    expect(nextIncident.alert).toBe(true);
    expect(nextIncident.warning?.id).not.toBe(exhausted.warning?.id);
  });
});
