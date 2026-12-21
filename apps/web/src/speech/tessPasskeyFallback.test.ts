import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  confirm: vi.fn(async () => ({ ok: true })),
  challenge: vi.fn(async () => ({
    challengeId: "challenge-1",
    nonce: "bm9uY2U",
    methods: ["passkey"],
  })),
}));

vi.mock("@t3tools/client-runtime/tess-runtime", () => ({
  confirmTessRuntimeAction: mocks.confirm,
  requestTessEntityAuthChallenge: mocks.challenge,
}));

import { confirmTessActionWithPasskey } from "./tessPasskeyFallback";
import { createPendingConfirmationOwnership } from "./pendingConfirmation";

const prepared = {} as Parameters<typeof confirmTessActionWithPasskey>[0];

function fakeCredential() {
  return {
    id: "cred-1",
    response: {
      clientDataJSON: new ArrayBuffer(2),
      authenticatorData: new ArrayBuffer(3),
    },
  } as unknown as PublicKeyCredential;
}

function installPasskeyCeremony(get: () => Promise<PublicKeyCredential | null>) {
  vi.stubGlobal("PublicKeyCredential", class {});
  vi.stubGlobal("navigator", {
    credentials: { get },
  });
  vi.stubGlobal("window", { location: { hostname: "example.test" } });
}

describe("confirmTessActionWithPasskey", () => {
  afterEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it("approves only when ownership is still pending at POST time", async () => {
    const ownership = createPendingConfirmationOwnership();
    ownership.claim("c1");
    installPasskeyCeremony(async () => fakeCredential());

    await confirmTessActionWithPasskey(prepared, {
      confirmationId: "c1",
      action: "delete",
      canApprove: () => ownership.consume("c1"),
    });

    expect(mocks.confirm).toHaveBeenCalledOnce();
    expect(mocks.confirm.mock.calls[0]?.[1]).toMatchObject({
      confirmationId: "c1",
      approved: true,
    });
    expect(ownership.peek()).toBeNull();
  });

  it("posts nothing when the user cancels while the ceremony is in flight", async () => {
    const ownership = createPendingConfirmationOwnership();
    ownership.claim("c1");
    let releaseCeremony: ((credential: PublicKeyCredential) => void) | undefined;
    const ceremony = new Promise<PublicKeyCredential>((resolve) => {
      releaseCeremony = resolve;
    });
    installPasskeyCeremony(() => ceremony);

    const pending = confirmTessActionWithPasskey(prepared, {
      confirmationId: "c1",
      action: "delete",
      canApprove: () => ownership.consume("c1"),
    });
    // The user cancels (or answers by voice) before the ceremony finishes.
    ownership.cancel("c1");
    releaseCeremony?.(fakeCredential());

    await expect(pending).rejects.toThrow("no longer pending");
    expect(mocks.confirm).not.toHaveBeenCalled();
  });

  it("posts nothing when a newer confirmation replaced this one mid-ceremony", async () => {
    const ownership = createPendingConfirmationOwnership();
    ownership.claim("c1");
    let releaseCeremony: ((credential: PublicKeyCredential) => void) | undefined;
    const ceremony = new Promise<PublicKeyCredential>((resolve) => {
      releaseCeremony = resolve;
    });
    installPasskeyCeremony(() => ceremony);

    const pending = confirmTessActionWithPasskey(prepared, {
      confirmationId: "c1",
      action: "delete",
      canApprove: () => ownership.consume("c1"),
    });
    ownership.claim("c2");
    releaseCeremony?.(fakeCredential());

    await expect(pending).rejects.toThrow("no longer pending");
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(ownership.consume("c2")).toBe(true);
  });
});
