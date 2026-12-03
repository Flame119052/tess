import { assert, describe, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { IdentityToolkit } from "./tools.ts";

describe("verify_requester_identity MCP tool", () => {
  it("accepts bounded freshness and only the known challenges", () => {
    const decode = Schema.decodeUnknownSync(
      IdentityToolkit.tools.verify_requester_identity.parametersSchema,
    );
    assert.deepEqual(decode({ action: "git push", reason: "Publish", challenge: "turn_head" }), {
      action: "git push",
      reason: "Publish",
      challenge: "turn_head",
    });
    assert.throws(() => decode({ action: "", reason: "Destructive" }));
    assert.throws(() =>
      decode({ action: "Delete branch", reason: "Destructive", requireFreshMs: 500 }),
    );
    assert.throws(() => decode({ action: "git push", reason: "Publish", challenge: "wave" }));
  });
});
