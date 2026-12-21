/**
 * Single-owner token for the one confirmation Tess is waiting on. Every approval
 * path must consume the claimed id immediately before posting; a cancel, a spoken
 * answer, or a replacement claim makes every delayed completion (passkey ceremony,
 * biometric verify) fail its consume check and post nothing.
 */
export type PendingConfirmationOwnership = {
  readonly claim: (confirmationId: string) => void;
  readonly peek: () => string | null;
  readonly matches: (confirmationId: string) => boolean;
  /** Atomically clears the claim if it still owns `confirmationId`; true only then. */
  readonly consume: (confirmationId: string) => boolean;
  readonly cancel: (confirmationId?: string) => void;
};

/**
 * Runs `post` only when `canApprove` consumes the pending claim at that moment;
 * this is the gate every approval POST sits behind, passkey included.
 */
export async function postApprovalWhenOwned<T>(input: {
  readonly canApprove: () => boolean;
  readonly post: () => Promise<T>;
}): Promise<T> {
  if (!input.canApprove()) throw new Error("Confirmation is no longer pending.");
  return input.post();
}

export function createPendingConfirmationOwnership(): PendingConfirmationOwnership {
  let pendingId: string | null = null;
  return {
    claim: (confirmationId) => {
      pendingId = confirmationId;
    },
    peek: () => pendingId,
    matches: (confirmationId) => pendingId === confirmationId,
    consume: (confirmationId) => {
      if (pendingId !== confirmationId) return false;
      pendingId = null;
      return true;
    },
    cancel: (confirmationId) => {
      if (confirmationId === undefined || pendingId === confirmationId) pendingId = null;
    },
  };
}
