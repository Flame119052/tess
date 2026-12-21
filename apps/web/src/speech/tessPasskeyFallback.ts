import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import {
  confirmTessRuntimeAction,
  requestTessEntityAuthChallenge,
} from "@t3tools/client-runtime/tess-runtime";
import type { TessRuntimeConfirmResponse } from "@t3tools/contracts";
import { postApprovalWhenOwned } from "./pendingConfirmation";

const base64 = (buffer: ArrayBuffer): string =>
  btoa(String.fromCharCode(...new Uint8Array(buffer)));

/**
 * Answers a pending Tess confirmation with the entity's registered passkey. The challenge is minted
 * on the environment that owns the session and bound to the exact action being approved, so the
 * assertion cannot be replayed for a different operation. The server still adjudicates: it refuses
 * fallback whenever the caller or another enrolled device can run a biometric verify instead.
 */
export const confirmTessActionWithPasskey = async (
  prepared: PreparedConnection,
  input: {
    readonly confirmationId: string;
    readonly action: string;
    /**
     * Ownership check run immediately before the approval POST. It must atomically
     * consume the pending confirmation and return false when the user cancelled,
     * answered by voice, or a newer confirmation replaced this one — a ceremony
     * that finishes after any of those must approve nothing.
     */
    readonly canApprove?: () => boolean;
  },
): Promise<TessRuntimeConfirmResponse> => {
  if (typeof PublicKeyCredential === "undefined") {
    throw new Error("This browser does not support passkeys.");
  }
  const challenge = await requestTessEntityAuthChallenge(prepared, {
    action: input.action,
    method: "passkey",
  });
  if (!challenge.methods.includes("passkey")) {
    throw new Error("No passkey is registered for Tess fallback authentication.");
  }
  const credential = (await navigator.credentials.get({
    publicKey: {
      challenge: new TextEncoder().encode(challenge.nonce),
      userVerification: "required",
    },
  })) as PublicKeyCredential | null;
  if (credential === null) throw new Error("Passkey verification was cancelled.");
  const response = credential.response as AuthenticatorAssertionResponse;
  return postApprovalWhenOwned({
    canApprove: input.canApprove ?? (() => true),
    post: () =>
      confirmTessRuntimeAction(prepared, {
        confirmationId: input.confirmationId,
        approved: true,
        fallback: {
          challengeId: challenge.challengeId,
          method: "passkey",
          relyingPartyId: window.location.hostname,
          passkeyAssertion: {
            credentialId: credential.id,
            clientDataJSON: base64(response.clientDataJSON),
            authenticatorData: base64(response.authenticatorData),
            signature: base64(response.signature),
          },
        },
      }),
  });
};
