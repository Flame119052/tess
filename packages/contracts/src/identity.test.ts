import { assert, describe, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import {
  IdentityVerificationAttestation,
  IdentityVerificationEvent,
  IdentityVerifyInput,
} from "./identity.ts";

const decodeAttestation = Schema.decodeSync(IdentityVerificationAttestation);

describe("identity contracts", () => {
  it("accepts only the known active challenges", () => {
    const decodeInput = Schema.decodeUnknownSync(IdentityVerifyInput);
    assert.equal(
      decodeInput({ action: "git push", reason: "Publish changes", challenge: "blink" }).challenge,
      "blink",
    );
    assert.equal(
      decodeInput({ action: "git push", reason: "Publish changes", challenge: "turn_head" })
        .challenge,
      "turn_head",
    );
    assert.throws(() =>
      decodeInput({ action: "git push", reason: "Publish changes", challenge: "smile" }),
    );
  });

  it("exposes progressive verification states as typed events", () => {
    const decodeEvent = Schema.decodeUnknownSync(IdentityVerificationEvent);
    assert.equal(
      decodeEvent({
        type: "blink_now",
        requestId: "request-1",
        action: "tool:args",
        displayAction: "Run a shell command",
        at: "2026-12-03T00:00:00.000Z",
      }).type,
      "blink_now",
    );
    assert.throws(() =>
      decodeEvent({
        type: "failed",
        requestId: "request-1",
        action: "tool:args",
        at: "2026-12-03T00:00:00.000Z",
      }),
    );
  });

  it("carries the action and nonce an attestation is bound to", () => {
    const attestation = decodeAttestation({
      verified: true,
      requestId: "request-1",
      attestationId: "attestation-1",
      method: "face",
      action: "git push",
      nonce: "nonce-1",
      confidence: 0.9,
      verifiedAt: "2026-11-29T12:00:00.000Z",
      expiresAt: "2026-11-29T12:01:00.000Z",
      signature: "signature",
    });
    assert.equal(attestation.action, "git push");
    assert.equal(attestation.nonce, "nonce-1");
    assert.throws(() => decodeAttestation({ ...attestation, nonce: "" }));
  });
});
