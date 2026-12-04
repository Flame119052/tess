import { describe, expect, it } from "@effect/vitest";

import { connectionDiagnosisText, presentConnectionDiagnosis } from "./diagnosis.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  ConnectionBlockedError,
  ConnectionTransientError,
  type ConnectionAttemptError,
  type SupervisorConnectionState,
} from "./model.ts";

const backoff = (lastFailure: ConnectionAttemptError): SupervisorConnectionState => ({
  ...AVAILABLE_CONNECTION_STATE,
  desired: true,
  network: "online",
  phase: "backoff",
  attempt: 3,
  lastFailure,
  retryAt: Date.UTC(2026, 9, 19, 12, 0, 30),
});

const diagnose = (state: SupervisorConnectionState) =>
  presentConnectionDiagnosis({ hostLabel: "Mac mini", state });

const results = (state: SupervisorConnectionState) =>
  diagnose(state)?.hops.map((hop) => `${hop.hop}:${hop.result}`);

describe("presentConnectionDiagnosis", () => {
  it("reports nothing while the connection has not failed", () => {
    expect(diagnose({ ...AVAILABLE_CONNECTION_STATE, desired: true })).toBeNull();
  });

  it("blames this device when it is offline", () => {
    const diagnosis = diagnose({ ...AVAILABLE_CONNECTION_STATE, network: "offline" });
    expect(diagnosis?.headline).toBe("This device is offline");
    expect(diagnosis?.hops.map((hop) => hop.hop)).toEqual(["device", "server"]);
  });

  it("blames the host when it refuses this device's credential", () => {
    const state = backoff(
      new ConnectionBlockedError({
        reason: "authentication",
        detail: "The environment credential is invalid.",
        hop: "server",
      }),
    );
    expect(results(state)).toEqual(["device:ok", "server:failed"]);
    expect(diagnose(state)?.headline).toBe("T3 Code on Mac mini did not accept this device");
  });

  it("names a host that did not answer in time", () => {
    const state = backoff(
      new ConnectionTransientError({
        reason: "timeout",
        detail: "timed out",
        hop: "server",
        failureCause: "timeout",
      }),
    );
    expect(diagnose(state)?.headline).toBe("Mac mini did not answer in time");
  });

  it("keeps the report printable for a bug report", () => {
    const state = backoff(
      new ConnectionBlockedError({
        reason: "authentication",
        detail: "nope",
        hop: "server",
        traceId: "trace-1",
      }),
    );
    const diagnosis = diagnose(state);
    const text = connectionDiagnosisText("Mac mini", diagnosis!);
    expect(text).toContain("T3 Code on Mac mini did not accept this device");
    expect(text).toContain("Trace ID: trace-1");
    expect(text).toContain("T3 Code on Mac mini: FAILED");
  });
});
