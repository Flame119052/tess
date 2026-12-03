import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as IdentityVerification from "../../../identity/IdentityVerificationService.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { unavailable } from "../../threadAccess.ts";
import { IdentityToolkit } from "./tools.ts";

export const layer = McpToolAccess.toLayer(IdentityToolkit, {
  verify_requester_identity: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const identity = yield* IdentityVerification.IdentityVerificationService;
      return yield* identity.verify(input).pipe(
        Effect.catchTags({
          IdentityVerificationError: (error) =>
            Effect.fail(
              error.reason === "unsupported_platform"
                ? new OrchestratorMcpFailure({
                    code: "invalid_request",
                    message: "Requester identity verification runs only on a macOS server.",
                  })
                : unavailable(),
            ),
        }),
      );
    }),
  ),
});
