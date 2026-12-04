import { assert, describe, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import {
  TESS_CONFIRMATION_LAYER_POLICY,
  TESS_TOOL_RISK_POLICY,
  TessPendingConfirmation,
  TessRuntimeRiskPolicyResponse,
  TessRuntimeStreamEvent,
  TessTurnTrace,
} from "./tessRuntime.ts";

const layerTrace = {
  layer: "voice",
  outcome: "passed",
  speakerMatch: "unavailable",
  finishedAt: "2026-12-03T00:00:00.000Z",
} as const;

const decodePendingConfirmation = Schema.decodeSync(TessPendingConfirmation);
const decodeStreamEvent = Schema.decodeSync(TessRuntimeStreamEvent);
const decodeRiskPolicyResponse = Schema.decodeSync(TessRuntimeRiskPolicyResponse);
const decodeTurnTrace = Schema.decodeSync(TessTurnTrace);

describe("tess runtime security contracts", () => {
  it("declares risky-action policy and its mandatory layer order as data", () => {
    assert.deepEqual(
      TESS_TOOL_RISK_POLICY.map((entry) => [entry.riskLevel, entry.confirmation]),
      [
        ["read", "none"],
        ["reversible", "none"],
        ["sensitive", "owner_presence"],
        ["destructive", "owner_presence"],
      ],
    );
    assert.deepEqual(
      TESS_CONFIRMATION_LAYER_POLICY.map((entry) => [entry.layer, entry.requirement]),
      [
        ["voice", "always"],
        ["face", "always"],
        ["touchid", "when_face_absent"],
      ],
    );
    assert.deepEqual(
      TESS_TOOL_RISK_POLICY.find((entry) => entry.riskLevel === "destructive")?.confirmationLayers,
      TESS_CONFIRMATION_LAYER_POLICY,
    );
    assert.equal(
      TESS_TOOL_RISK_POLICY.find((entry) => entry.riskLevel === "destructive")?.challenge,
      "blink",
    );
  });

  it("carries the active layer through a pending confirmation", () => {
    const pending = decodePendingConfirmation({
      confirmationId: "confirm-1",
      turnId: "turn-1",
      callId: "call-1",
      toolName: "run_shell",
      argumentsJson: "{}",
      action: "run_shell {}",
      actionFingerprint: "fingerprint-1",
      currentLayer: "voice",
      layers: TESS_CONFIRMATION_LAYER_POLICY,
      challenge: "blink",
      verificationRequestId: null,
      summary: "Run a shell command",
      createdAt: "2026-12-03T00:00:00.000Z",
    });
    assert.equal(pending.currentLayer, "voice");
    assert.equal(pending.layers[2]?.requirement, "when_face_absent");
  });

  it("exposes layer progress, resolution, and policy responses on the wire", () => {
    const started = decodeStreamEvent({
      type: "confirmation_layer_started",
      turnId: "turn-1",
      confirmationId: "confirm-1",
      callId: "call-1",
      toolName: "send_message",
      layer: "touchid",
      verificationRequestId: "identity-request-2",
      action: "action-1",
      challenge: "blink",
      summary: "Run a shell command",
    });
    assert.equal(started.type, "confirmation_layer_started");

    const resolved = decodeStreamEvent({
      type: "confirmation_resolved",
      turnId: "turn-1",
      confirmationId: "confirm-1",
      callId: "call-1",
      toolName: "send_message",
      outcome: "approved",
      method: "touchid",
      failureReason: null,
      layers: [
        layerTrace,
        {
          layer: "face",
          outcome: "unavailable",
          failureReason: "no_face",
          finishedAt: "2026-12-03T00:00:01.000Z",
        },
        { layer: "touchid", outcome: "passed", finishedAt: "2026-12-03T00:00:02.000Z" },
      ],
      detail: null,
    });
    assert.equal(resolved.type, "confirmation_resolved");

    const policy = decodeRiskPolicyResponse({
      policy: TESS_TOOL_RISK_POLICY,
      tools: [{ name: "send_message", description: "Send a message", riskLevel: "sensitive" }],
    });
    assert.equal(policy.tools[0]?.riskLevel, "sensitive");
  });

  it("keeps layered confirmation evidence in turn traces", () => {
    const trace = decodeTurnTrace({
      messages: [],
      tools: [],
      confirmations: [
        {
          confirmationId: "confirm-1",
          toolName: "delete_file",
          actionFingerprint: "fingerprint-1",
          outcome: "failed",
          method: null,
          verificationMethod: "face",
          failureReason: "mismatch",
          layers: [
            layerTrace,
            {
              layer: "face",
              outcome: "failed",
              failureReason: "mismatch",
              finishedAt: "2026-12-03T00:00:01.000Z",
            },
          ],
          decidedAt: "2026-12-03T00:00:02.000Z",
        },
      ],
      meta: {
        thread_id: "thread",
        title: "title",
        run_id: "turn-1",
        provider_instance: "test",
        label: null,
        model: "model",
        outcome: "denied",
        started_at: "2026-12-03T00:00:00.000Z",
        first_token_ms: null,
        first_sentence_ms: null,
        total_ms: 1,
      },
    });
    assert.equal(trace.confirmations[0]?.failureReason, "mismatch");
    assert.equal(trace.confirmations[0]?.layers[1]?.outcome, "failed");
  });
});
