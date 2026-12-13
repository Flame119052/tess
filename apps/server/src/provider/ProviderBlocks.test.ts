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

  it("learns the advertised slug from a failed alias and clears it after another alias succeeds", () => {
    const ledger = new ProviderBlockLedger();
    const models = [
      {
        slug: "claude-opus",
        aliases: ["opus", "latest-opus"],
        name: "Opus",
        capabilities: null,
        isCustom: false,
      },
    ];
    ledger.observe(runEvent("alias", "running", "OPUS"), now, models);
    // A transient empty catalog during the same turn must not change its identity.
    ledger.observe(runEvent("alias", "running", "OPUS"), now + 1, []);
    ledger.observe(errorEvent("alias", { class: "usage_limit", message: "Limit" }), now + 2);
    ledger.observe(runEvent("alias", "failed", "OPUS"), now + 3, models);
    expect(ledger.find(claude, "claude-opus", now + 4)).toMatchObject({ kind: "quota" });
    expect(ledger.find(claude, "claude-haiku", now + 4)).toBeUndefined();
    ledger.observe(runEvent("overlap", "completed", "latest-opus", now), now + 5, models);
    expect(ledger.find(claude, "claude-opus", now + 5)).toBeDefined();
    ledger.observe(runEvent("later", "completed", "latest-opus", now + 6), now + 7, models);
    expect(ledger.find(claude, "claude-opus", now + 8)).toBeUndefined();
    expect(ledger.find(claude, "OPUS", now + 8)).toBeUndefined();
  });

  it("prefers a real slug over the same alias on another model", () => {
    const ledger = new ProviderBlockLedger();
    const models = [
      {
        slug: "other",
        aliases: ["claude-opus"],
        name: "Other",
        capabilities: null,
        isCustom: false,
      },
      { slug: "claude-opus", name: "Opus", capabilities: null, isCustom: false },
    ];
    ledger.observe(runEvent("direct", "running"), now, models);
    ledger.observe(errorEvent("direct", { class: "usage_limit", message: "Limit" }), now);
    expect(ledger.find(claude, "claude-opus", now)?.kind).toBe("quota");
    expect(ledger.find(claude, "other", now)).toBeUndefined();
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
