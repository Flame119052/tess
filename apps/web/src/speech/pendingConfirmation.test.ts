import { describe, expect, it, vi } from "vite-plus/test";

import {
  createPendingConfirmationOwnership,
  postApprovalWhenOwned,
} from "./pendingConfirmation";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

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

describe("postApprovalWhenOwned", () => {
  it("posts when ownership survives a deferred verification ceremony", async () => {
    const ownership = createPendingConfirmationOwnership();
    ownership.claim("c1");
    const ceremony = deferred<string>();
    const post = vi.fn(async (): Promise<{ readonly ok: true }> => ({ ok: true }));

    const pending = (async () => {
      await ceremony.promise;
      return postApprovalWhenOwned({
        canApprove: () => ownership.consume("c1"),
        post,
      });
    })();
    ceremony.resolve("verified");

    await expect(pending).resolves.toEqual({ ok: true });
    expect(post).toHaveBeenCalledOnce();
    expect(ownership.peek()).toBeNull();
  });

  it("posts nothing when cancelled while the ceremony is in flight", async () => {
    const ownership = createPendingConfirmationOwnership();
    ownership.claim("c1");
    const ceremony = deferred<string>();
    const post = vi.fn(async (): Promise<{ readonly ok: true }> => ({ ok: true }));

    const pending = (async () => {
      await ceremony.promise;
      return postApprovalWhenOwned({
        canApprove: () => ownership.consume("c1"),
        post,
      });
    })();
    ownership.cancel("c1");
    ceremony.resolve("verified");

    await expect(pending).rejects.toThrow("no longer pending");
    expect(post).not.toHaveBeenCalled();
  });

  it("posts nothing when a newer confirmation replaced this one mid-ceremony", async () => {
    const ownership = createPendingConfirmationOwnership();
    ownership.claim("c1");
    const ceremony = deferred<string>();
    const post = vi.fn(async (): Promise<{ readonly ok: true }> => ({ ok: true }));

    const pending = (async () => {
      await ceremony.promise;
      return postApprovalWhenOwned({
        canApprove: () => ownership.consume("c1"),
        post,
      });
    })();
    ownership.claim("c2");
    ceremony.resolve("verified");

    await expect(pending).rejects.toThrow("no longer pending");
    expect(post).not.toHaveBeenCalled();
    expect(ownership.consume("c2")).toBe(true);
  });
});
