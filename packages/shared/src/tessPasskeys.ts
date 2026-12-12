// oxlint-disable effecttsgo/node-builtin-import -- WebAuthn verification is exact byte-for-byte cryptographic work.
import * as NodeCrypto from "node:crypto";

import {
  ClientDataType,
  COSEKeyType,
  coseAlgorithmEdDSA,
  coseAlgorithmES256,
  createAssertionSignatureMessage,
  parseAttestationObject,
  parseAuthenticatorData,
  parseClientDataJSON,
} from "@oslojs/webauthn";

export interface TessPasskeyCredential {
  readonly credentialId: string;
  readonly algorithm: number;
  readonly ec2X?: string;
  readonly ec2Y?: string;
  readonly ed25519X?: string;
  readonly signatureCounter: number;
}

const bytes = (base64: string) => new Uint8Array(Buffer.from(base64, "base64"));
const b64url = (value: Uint8Array) => Buffer.from(value).toString("base64url");
const hex = (value: bigint) => {
  const text = value.toString(16);
  return text.length % 2 === 0 ? text : `0${text}`;
};
const sameBytes = (left: Uint8Array, right: Uint8Array) =>
  left.length === right.length && NodeCrypto.timingSafeEqual(Buffer.from(left), Buffer.from(right));

/**
 * Tess machines in one tailnet are `<machine>.<tailnet>.ts.net`. Registering passkeys for the
 * tailnet-wide registrable suffix lets the same credential verify wherever she runs in that
 * tailnet, while localhost and other direct origins keep their exact narrower RP ID.
 */
export function tessPasskeyRelyingPartyId(hostname: string): string {
  const normalized = hostname.replace(/\.+$/u, "").toLowerCase();
  const parts = normalized.split(".");
  return parts.length >= 3 && parts.at(-2) === "ts" && parts.at(-1) === "net"
    ? parts.slice(-3).join(".")
    : normalized;
}

const challengeMatches = (clientDataChallenge: Uint8Array, expectedNonce: string) =>
  sameBytes(clientDataChallenge, new TextEncoder().encode(expectedNonce));

export function verifyTessPasskeyRegistration(input: {
  readonly attestationObject: string;
  readonly clientDataJSON: string;
  readonly credentialId: string;
  readonly challenge: string;
  readonly relyingPartyId: string;
  readonly expectedOrigin?: string;
}): TessPasskeyCredential {
  const clientData = parseClientDataJSON(bytes(input.clientDataJSON));
  if (
    clientData.type !== ClientDataType.Create ||
    !challengeMatches(clientData.challenge, input.challenge) ||
    (input.expectedOrigin !== undefined && clientData.origin !== input.expectedOrigin)
  ) {
    throw new Error("The passkey registration answer does not match its single-use challenge.");
  }
  const { authenticatorData } = parseAttestationObject(bytes(input.attestationObject));
  if (
    !authenticatorData.userPresent ||
    !authenticatorData.userVerified ||
    !authenticatorData.verifyRelyingPartyIdHash(input.relyingPartyId) ||
    authenticatorData.credential === null
  ) {
    throw new Error("The passkey did not verify the user for this relying party.");
  }
  const credential = authenticatorData.credential;
  if (input.credentialId !== Buffer.from(credential.id).toString("base64url")) {
    throw new Error("The passkey credential id does not match the ceremony result.");
  }
  const key = credential.publicKey;
  const algorithm = key.algorithm();
  if (key.type() === COSEKeyType.EC2 && algorithm === coseAlgorithmES256) {
    const ec2 = key.ec2();
    return {
      credentialId: input.credentialId,
      algorithm,
      ec2X: hex(ec2.x),
      ec2Y: hex(ec2.y),
      signatureCounter: authenticatorData.signatureCounter,
    };
  }
  if (key.type() === COSEKeyType.OKP && algorithm === coseAlgorithmEdDSA) {
    return {
      credentialId: input.credentialId,
      algorithm,
      ed25519X: Buffer.from(key.okp().x).toString("hex"),
      signatureCounter: authenticatorData.signatureCounter,
    };
  }
  throw new Error("Only ES256 and Ed25519 passkeys are supported.");
}

const verifySignature = (
  credential: TessPasskeyCredential,
  message: Uint8Array,
  signature: Uint8Array,
) => {
  if (credential.algorithm === coseAlgorithmES256 && credential.ec2X && credential.ec2Y) {
    const key = NodeCrypto.createPublicKey({
      key: {
        kty: "EC",
        crv: "P-256",
        x: b64url(Buffer.from(credential.ec2X, "hex")),
        y: b64url(Buffer.from(credential.ec2Y, "hex")),
      },
      format: "jwk",
    });
    return NodeCrypto.verify("sha256", Buffer.from(message), key, Buffer.from(signature));
  }
  if (credential.algorithm === coseAlgorithmEdDSA && credential.ed25519X) {
    const key = NodeCrypto.createPublicKey({
      key: { kty: "OKP", crv: "Ed25519", x: b64url(Buffer.from(credential.ed25519X, "hex")) },
      format: "jwk",
    });
    return NodeCrypto.verify(null, Buffer.from(message), key, Buffer.from(signature));
  }
  return false;
};

export function verifyTessPasskeyAssertion(input: {
  readonly credential: TessPasskeyCredential;
  readonly credentialId: string;
  readonly clientDataJSON: string;
  readonly authenticatorData: string;
  readonly signature: string;
  readonly challenge: string;
  readonly relyingPartyId: string;
  readonly expectedOrigin?: string;
}): { readonly signatureCounter: number } {
  if (input.credential.credentialId !== input.credentialId) {
    throw new Error("This passkey is not registered for Tess fallback authentication.");
  }
  const clientDataBytes = bytes(input.clientDataJSON);
  const authenticatorBytes = bytes(input.authenticatorData);
  const clientData = parseClientDataJSON(clientDataBytes);
  const authenticatorData = parseAuthenticatorData(authenticatorBytes);
  if (
    clientData.type !== ClientDataType.Get ||
    !challengeMatches(clientData.challenge, input.challenge) ||
    (input.expectedOrigin !== undefined && clientData.origin !== input.expectedOrigin) ||
    !authenticatorData.userPresent ||
    !authenticatorData.userVerified ||
    !authenticatorData.verifyRelyingPartyIdHash(input.relyingPartyId)
  ) {
    throw new Error("The passkey assertion does not prove this user for this relying party.");
  }
  const message = createAssertionSignatureMessage(authenticatorBytes, clientDataBytes);
  if (!verifySignature(input.credential, message, bytes(input.signature))) {
    throw new Error("The passkey assertion signature is invalid.");
  }
  return { signatureCounter: authenticatorData.signatureCounter };
}
