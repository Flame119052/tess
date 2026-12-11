import {
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2Run,
  ProviderInstanceId,
  RunId,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import { ProviderBlockLedger } from "./ProviderBlocks.ts";

const claude = ProviderInstanceId.make("claude");
const HOUR = 60 * 60_000;
const now = Date.parse("2026-12-11T12:00:00.000Z");

const runEvent = (
  id: string,
  status: OrchestrationV2Run["status"],
  model = "claude-opus",
  startedAt = now,
): OrchestrationV2DomainEvent =>
  ({
    type: "run.updated",
    payload: {
      id: RunId.make(id),
      providerInstanceId: claude,
      modelSelection: { instanceId: claude, model },
      status,
      startedAt: DateTime.makeUnsafe(startedAt),
    },
  }) as never;

const errorEvent = (
  runId: string,
  failure: Partial<OrchestrationV2ProviderFailure>,
  status: "running" | "failed" = "failed",
): OrchestrationV2DomainEvent =>
  ({
    type: "turn-item.updated",
    payload: {
      type: "error",
      status,
      runId: RunId.make(runId),
      failure: { class: "provider_error", message: "", code: null, retryable: null, ...failure },
      retry: { attempt: 3, maxAttempts: 3 },
    },
  }) as never;

describe("ProviderBlockLedger", () => {
  it("blocks the model a quota failure names until its reset time", () => {
    const ledger = new ProviderBlockLedger();
    ledger.observe(runEvent("run-1", "running"), now);
    ledger.observe(
      errorEvent("run-1", {
        class: "usage_limit",
        message: "You have reached your quota for this period.",
        resetAt: "2026-12-11T15:00:00.000Z",
      }),
      now,
    );

    expect(ledger.find(claude, "claude-opus", now)).toMatchObject({
      kind: "quota",
      resetKnown: true,
      until: Date.parse("2026-12-11T15:00:00.000Z"),
    });
    expect(ledger.find(claude, "claude-haiku", now)).toBeUndefined();
    expect(ledger.find(claude, "claude-opus", Date.parse("2026-12-11T15:00:00.001Z"))).toBe(
      undefined,
    );
  });

  it("holds a quota failure with no reset time for an hour", () => {
    const ledger = new ProviderBlockLedger();
    ledger.observe(runEvent("run-1", "running"), now);
    ledger.observe(errorEvent("run-1", { class: "usage_limit", message: "Quota exhausted." }), now);

    expect(ledger.find(claude, "claude-opus", now + HOUR - 1)).toMatchObject({
      resetKnown: false,
    });
    expect(ledger.find(claude, "claude-opus", now + HOUR)).toBeUndefined();
  });

  it("blocks every model after a failed sign-in until a turn on it completes", () => {
    const ledger = new ProviderBlockLedger();
    ledger.observe(runEvent("run-1", "running"), now);
    ledger.observe(
      errorEvent("run-1", { message: "Claude could not authenticate. Run claude auth login." }),
      now,
    );
    ledger.observe(runEvent("run-1", "failed"), now);
    expect(ledger.find(claude, "claude-haiku", now)).toMatchObject({ kind: "signIn" });

    ledger.observe(runEvent("run-0", "completed", "claude-haiku", now - HOUR), now);
    expect(ledger.find(claude, "claude-opus", now), "a turn begun before it failed").toMatchObject({
      kind: "signIn",
    });
    ledger.observe(runEvent("run-2", "running", "claude-haiku", now + 1), now + 1);
    ledger.observe(runEvent("run-2", "completed", "claude-haiku", now + 1), now + 2);
    expect(ledger.find(claude, "claude-opus", now + 2)).toBeUndefined();
  });

  it("learns once retries run out, but not while the provider is still retrying", () => {
    const ledger = new ProviderBlockLedger();
    ledger.observe(runEvent("run-1", "running"), now);
    ledger.observe(errorEvent("run-1", { class: "usage_limit", message: "429" }, "running"), now);
    expect(ledger.find(claude, "claude-opus", now)).toBeUndefined();
    ledger.observe(errorEvent("run-1", { class: "usage_limit", message: "429" }), now);
    expect(ledger.find(claude, "claude-opus", now)).toMatchObject({ kind: "quota" });
  });

  it("ignores other errors, and sign-in words in a failure about the work", () => {
    const ledger = new ProviderBlockLedger();
    ledger.observe(runEvent("run-1", "running"), now);
    ledger.observe(errorEvent("run-1", { message: "The tool crashed." }), now);
    ledger.observe(
      errorEvent("run-1", {
        class: "permission_error",
        message: "The MCP server says: please sign in again.",
      }),
      now,
    );
    ledger.observe(errorEvent("run-unknown", { class: "usage_limit", message: "429" }), now);

    expect(ledger.find(claude, "claude-opus", now)).toBeUndefined();
  });
});
