import { describe, expect, it } from "vite-plus/test";

import { createPendingConfirmationOwnership } from "./pendingConfirmation";

describe("createPendingConfirmationOwnership", () => {
  it("consumes the claimed id exactly once", () => {
    const ownership = createPendingConfirmationOwnership();
    ownership.claim("c1");
    expect(ownership.matches("c1")).toBe(true);
    expect(ownership.consume("c1")).toBe(true);
    expect(ownership.consume("c1")).toBe(false);
    expect(ownership.peek()).toBeNull();
  });

  it("a cancel during a delayed ceremony makes the later consume fail", () => {
    const ownership = createPendingConfirmationOwnership();
    ownership.claim("c1");
    ownership.cancel("c1");
    expect(ownership.consume("c1")).toBe(false);
  });

  it("a replacement claim invalidates the previous confirmation's delayed completion", () => {
    const ownership = createPendingConfirmationOwnership();
    ownership.claim("c1");
    ownership.claim("c2");
    expect(ownership.consume("c1")).toBe(false);
    expect(ownership.consume("c2")).toBe(true);
  });

  it("cancelling a different id leaves the pending claim intact", () => {
    const ownership = createPendingConfirmationOwnership();
    ownership.claim("c1");
    ownership.cancel("other");
    expect(ownership.matches("c1")).toBe(true);
    expect(ownership.consume("c1")).toBe(true);
  });
});
