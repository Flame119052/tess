import { assert, describe, it } from "@effect/vitest";

import { verboseServerLogLevelEnv } from "./DesktopBackendConfiguration.ts";

describe("verboseServerLogLevelEnv", () => {
  it("asks the server for Debug logs when the toggle is on", () => {
    assert.deepEqual(verboseServerLogLevelEnv({ verboseServerLogs: true, parentEnv: {} }), {
      T3CODE_LOG_LEVEL: "Debug",
    });
  });

  it("adds nothing when the toggle is off", () => {
    assert.deepEqual(verboseServerLogLevelEnv({ verboseServerLogs: false, parentEnv: {} }), {});
  });

  it("lets an explicit launch-time level win over the toggle", () => {
    assert.deepEqual(
      verboseServerLogLevelEnv({
        verboseServerLogs: true,
        parentEnv: { T3CODE_LOG_LEVEL: "Error" },
      }),
      {},
    );
    assert.deepEqual(
      verboseServerLogLevelEnv({
        verboseServerLogs: true,
        parentEnv: { TESS_LOG_LEVEL: "Trace" },
      }),
      {},
    );
  });
});
