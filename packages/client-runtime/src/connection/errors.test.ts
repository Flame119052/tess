import { EnvironmentAuthInvalidError } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";

import { isHostCredentialRefusal, mapRemoteDpopEnvironmentError } from "./errors.ts";
import { RemoteEnvironmentAuthFetchError, RemoteEnvironmentAuthTimeoutError } from "../rpc/http.ts";
import { NETWORK_BLOCKING_HINT } from "../errors/network.ts";
import { DPOP_UNKNOWN_HINT } from "../errors/dpopFailure.ts";

describe("mapRemoteEnvironmentError", () => {
  it("adds the network hint to a request that never reached the host", () => {
    const mapped = mapRemoteDpopEnvironmentError(
      new RemoteEnvironmentAuthFetchError({
        message: "socket hang up",
        cause: new Error("socket hang up"),
      }),
    );
    expect(mapped).toMatchObject({
      _tag: "ConnectionTransientError",
      reason: "network",
      hop: "server",
    });
    expect("detail" in mapped ? mapped.detail : "").toContain(NETWORK_BLOCKING_HINT);
  });

  it("maps a timeout to the server hop", () => {
    const mapped = mapRemoteDpopEnvironmentError(
      new RemoteEnvironmentAuthTimeoutError({
        requestUrl: "https://environment.example.test/oauth/token",
        timeoutMs: 1_000,
      }),
    );
    expect(mapped).toMatchObject({ reason: "timeout", hop: "server" });
  });
});

describe("mapRemoteDpopEnvironmentError", () => {
  it("keeps a direct host's clock refusal apart from a refused pairing", () => {
    const mapped = mapRemoteDpopEnvironmentError(
      new EnvironmentAuthInvalidError({
        code: "auth_invalid",
        reason: "invalid_credential",
        dpopFailureReason: "time_window",
        traceId: "trace-clock",
      }),
    );
    expect(mapped).toMatchObject({ hop: "server", failureCause: "clock_skew" });
    expect(isHostCredentialRefusal(mapped)).toBe(false);
  });

  it("hints that an unknown DPoP failure may be clock skew", () => {
    const mapped = mapRemoteDpopEnvironmentError(
      new EnvironmentAuthInvalidError({
        code: "auth_invalid",
        reason: "invalid_credential",
        traceId: "trace-unknown",
      }),
    );
    expect(mapped).toMatchObject({
      _tag: "ConnectionBlockedError",
      reason: "authentication",
      hop: "server",
    });
    expect(mapped.i18nMessage).toEqual(expect.arrayContaining([DPOP_UNKNOWN_HINT]));
  });
});
