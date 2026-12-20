import { describe, expect, it } from "vite-plus/test";

import { resolveLaunchAttempt } from "./launchRequestId";

describe("resolveLaunchAttempt", () => {
  it("reuses the id for retries of the same launch and mints a new one when inputs change", () => {
    let minted = 0;
    const freshId = () => `launch-${++minted}`;

    const first = resolveLaunchAttempt(null, "task-a|local", freshId);
    expect(first.id).toBe("launch-1");

    // Retry / double-tap with unchanged inputs keeps the attempt (and its id).
    expect(resolveLaunchAttempt(first, "task-a|local", freshId)).toBe(first);
    expect(minted).toBe(1);

    // A second, different launch in the same sheet is a new attempt, not a replay.
    const second = resolveLaunchAttempt(first, "task-b|local", freshId);
    expect(second.id).toBe("launch-2");
    const third = resolveLaunchAttempt(second, "task-b|env-peer", freshId);
    expect(third.id).toBe("launch-3");
  });
});
