import { assert, describe, it } from "@effect/vitest";
import * as Redacted from "effect/Redacted";

import {
  decryptZCodeCredentialV1,
  encryptZCodeCredentialV1,
  isoFromZCodeEpoch,
  zcodeCredentialMaterial,
  zcodeUsageResponsesToLimits,
} from "./zcodeUsageLimits.ts";

describe("zcodeUsageLimits", () => {
  it("round-trips v1 credentials without exposing the plaintext shape", () => {
    const encrypted = encryptZCodeCredentialV1("secret-value", "test-secret");
    assert.notInclude(encrypted, "secret-value");
    assert.equal(decryptZCodeCredentialV1(encrypted, "test-secret"), "secret-value");
  });

  it("handles ZCode's mixed seconds and milliseconds epoch fields", () => {
    assert.equal(isoFromZCodeEpoch(1_700_000_000), "2023-11-14T22:13:20.000Z");
    assert.equal(isoFromZCodeEpoch(1_700_000_000_000), "2023-11-14T22:13:20.000Z");
  });

  it("keeps a saturated plan window and adds the idle-time window", () => {
    const limits = zcodeUsageResponsesToLimits({
      checkedAt: "2026-01-01T00:00:00.000Z",
      credentialFingerprint: "fingerprint",
      nowMs: Date.parse("2026-01-01T00:00:00.000Z"),
      quota: {
        data: {
          level: "pro",
          total_usage: { used: 100, limit: 100 },
          next_refresh_at: Date.parse("2026-01-08T00:00:00.000Z") / 1000,
        },
      },
      availability: {
        data: { can_take_number: false, next_take_at: Date.parse("2026-01-01T01:00:00.000Z") },
      },
    });
    assert.equal(limits.windows.length, 2);
    assert.equal(limits.windows[0]?.id, "zcode-plan");
    assert.equal(limits.windows[0]?.usedPercent, 100);
    assert.equal(limits.windows[0]?.resetsAt, "2026-01-08T00:00:00.000Z");
    assert.equal(limits.windows[1]?.id, "zcode-offpeak");
    assert.equal(limits.windows[1]?.usedPercent, 100);
    assert.equal(limits.windows[1]?.resetsAt, "2026-01-01T01:00:00.000Z");
    assert.equal(limits.plan, "pro");
    assert.equal(limits.credentialFingerprint, "fingerprint");
  });

  it("selects credential material without exposing secrets", () => {
    const material = zcodeCredentialMaterial({
      store: {
        zcodejwttoken: Redacted.make("jwt"),
        "account-provider:coding-plan:account:one:individual-coding-plan:api-key":
          Redacted.make("key"),
      },
    });
    assert.isDefined(material);
    assert.equal(Redacted.value(material!.jwt), "jwt");
    assert.equal(Redacted.value(material!.apiKey!), "key");
  });
});
