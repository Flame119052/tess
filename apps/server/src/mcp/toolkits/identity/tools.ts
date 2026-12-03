import {
  IdentityVerificationChallenge,
  IdentityVerificationResult,
  OrchestratorMcpFailure,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as IdentityVerification from "../../../identity/IdentityVerificationService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const VerifyRequesterIdentityTool = Tool.make("verify_requester_identity", {
  description:
    "Verify the device owner is physically present before a sensitive action. Explain the exact action and why verification is needed; cancel immediately if the person declines. Use blink or turn_head for critical actions. Returns a short-lived single-use attestation bound to the exact action or a structured failure reason.",
  parameters: Schema.Struct({
    action: TrimmedNonEmptyString.check(Schema.isMaxLength(240)).annotate({
      description: "Exact sensitive action the requester is being asked to approve.",
    }),
    reason: TrimmedNonEmptyString.check(Schema.isMaxLength(1_000)).annotate({
      description: "Why this action needs in-person owner verification.",
    }),
    requireFreshMs: Schema.optionalKey(
      Schema.Int.check(Schema.isBetween({ minimum: 1_000, maximum: 300_000 })).annotate({
        description: "Maximum attestation freshness required in milliseconds; default 60000.",
      }),
    ),
    preferTouchId: Schema.optionalKey(
      Schema.Boolean.annotate({ description: "Prefer Touch ID over camera face verification." }),
    ),
    challenge: Schema.optionalKey(
      IdentityVerificationChallenge.annotate({
        description:
          "Anti-spoofing challenge. Use blink or turn_head for critical actions such as sudo, git push, or spending money; none uses passive liveness only.",
      }),
    ),
  }),
  success: IdentityVerificationResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    IdentityVerification.IdentityVerificationService,
  ],
})
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const IdentityToolkit = Toolkit.make(VerifyRequesterIdentityTool);
