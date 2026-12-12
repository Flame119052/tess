// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-date-in-effect, effecttsgo/global-json-in-effect, effecttsgo/global-error-in-effect-catch, effecttsgo/global-error-in-effect-failure -- fallback credentials must be random, constant-time and synchronously durable before a response.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  type TessEntityAuthChallengeRequest,
  type TessEntityAuthChallenge,
  type TessEntityAuthRegisterRequest,
  type TessEntityAuthStatus,
  type TessEntityAuthVerifyRequest,
  type TessEntityAuthVerifyResponse,
} from "@t3tools/contracts";
import { hashArgon2idPassword, verifyArgon2idPassword } from "@t3tools/shared/argon2id";
import {
  type TessPasskeyCredential,
  tessPasskeyRelyingPartyId,
  verifyTessPasskeyAssertion,
  verifyTessPasskeyRegistration,
} from "@t3tools/shared/tessPasskeys";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Context from "effect/Context";

import * as ServerConfig from "../../config.ts";

interface StoredChallenge {
  readonly challengeId: string;
  readonly action: string;
  readonly nonce: string;
  readonly expiresAtMs: number;
  usedAtMs: number | null;
}

interface StoredAuthState {
  passwordHash: string | null;
  totpSecret: string | null;
  passkeys: TessPasskeyCredential[];
  challenges: StoredChallenge[];
  failures: number[];
  lockedUntilMs: number | null;
}

const emptyState = (): StoredAuthState => ({
  passwordHash: null,
  totpSecret: null,
  passkeys: [],
  challenges: [],
  failures: [],
  lockedUntilMs: null,
});

const writeAtomic = (path: string, text: string) => {
  NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
  const temporary = `${path}.tmp-${process.pid}`;
  NodeFS.writeFileSync(temporary, text, "utf8");
  NodeFS.renameSync(temporary, path);
  try {
    const directory = NodeFS.openSync(NodePath.dirname(path), "r");
    try {
      NodeFS.fsyncSync(directory);
    } finally {
      NodeFS.closeSync(directory);
    }
  } catch {}
};

const base32Decode = (input: string) => {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const clean = input.replace(/=+$/u, "").replace(/\s+/gu, "").toUpperCase();
  let bits = 0;
  let value = 0;
  const output: number[] = [];
  for (const character of clean) {
    const index = alphabet.indexOf(character);
    if (index < 0) throw new Error("TOTP secrets must use base32 characters.");
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      output.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(output);
};

const totp = (secret: string, step: number) => {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const digest = NodeCrypto.createHmac("sha1", base32Decode(secret)).update(counter).digest();
  const offset = digest[digest.length - 1]! & 0xf;
  return (
    (((digest[offset]! & 0x7f) << 24) |
      (digest[offset + 1]! << 16) |
      (digest[offset + 2]! << 8) |
      digest[offset + 3]!) %
    1_000_000
  );
};

const isValidTotp = (secret: string, code: string, nowMs: number) => {
  const step = Math.floor(nowMs / 30_000);
  return [-1, 0, 1].some((offset) => String(totp(secret, step + offset)).padStart(6, "0") === code);
};

const configured = (state: StoredAuthState) => ({
  passkeyRegistered: state.passkeys.length > 0,
  passwordConfigured: state.passwordHash !== null,
  totpEnabled: state.totpSecret !== null,
});

export class TessEntityAuthService extends Context.Service<
  TessEntityAuthService,
  {
    readonly status: Effect.Effect<TessEntityAuthStatus>;
    readonly register: (
      input: TessEntityAuthRegisterRequest,
      options?: { readonly expectedOrigin?: string },
    ) => Effect.Effect<TessEntityAuthStatus, Error>;
    readonly challenge: (
      input: TessEntityAuthChallengeRequest,
      options?: { readonly expectedOrigin?: string },
    ) => Effect.Effect<TessEntityAuthChallenge, Error>;
    readonly verify: (
      input: TessEntityAuthVerifyRequest,
      options?: { readonly expectedOrigin?: string },
    ) => Effect.Effect<TessEntityAuthVerifyResponse, Error>;
  }
>()("t3/tess/entity/TessEntityAuthService") {}

const loadState = (path: string): StoredAuthState => {
  try {
    return {
      ...emptyState(),
      ...(JSON.parse(NodeFS.readFileSync(path, "utf8")) as StoredAuthState),
    };
  } catch {
    return emptyState();
  }
};

const prune = (state: StoredAuthState, nowMs: number): StoredAuthState => ({
  ...state,
  challenges: state.challenges.filter(
    (challenge) => challenge.expiresAtMs > nowMs && nowMs - challenge.expiresAtMs < 86_400_000,
  ),
  failures: state.failures.filter((failure) => nowMs - failure < 15 * 60_000),
});

const makeWithStateDir = (stateDir: string) =>
  Effect.sync(() => {
    const path = NodePath.join(stateDir, "tess", "entity", "fallback-auth.json");

    const mutate = <A>(
      fn: (state: StoredAuthState, nowMs: number) => readonly [StoredAuthState, A],
    ) =>
      Effect.try({
        try: () => {
          const nowMs = Date.now();
          const [next, value] = fn(prune(loadState(path), nowMs), nowMs);
          writeAtomic(path, `${JSON.stringify(next, null, 2)}\n`);
          return value;
        },
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      });

    const checkedState = Effect.fn("TessEntityAuthService.checkedState")(function* (
      action: string,
    ) {
      const nowMs = Date.now();
      const state = prune(loadState(path), nowMs);
      if (state.lockedUntilMs !== null && state.lockedUntilMs > nowMs) {
        return yield* Effect.fail(
          new Error(
            `Fallback authentication is locked for ${Math.ceil((state.lockedUntilMs - nowMs) / 1000)} more seconds.`,
          ),
        );
      }
      if (state.failures.length >= 8) {
        const locked = { ...state, lockedUntilMs: nowMs + 15 * 60_000 };
        writeAtomic(path, `${JSON.stringify(locked, null, 2)}\n`);
        return yield* Effect.fail(
          new Error(
            `Too many failed fallback attempts while ${action}; authentication is locked for fifteen minutes.`,
          ),
        );
      }
      return state;
    });

    const consumeChallenge = (
      state: StoredAuthState,
      challengeId: string | undefined,
      action: string,
      nowMs: number,
    ) => {
      const challenge = state.challenges.find(
        (entry) => entry.challengeId === challengeId && entry.action === action,
      );
      if (
        challenge === undefined ||
        challenge.usedAtMs !== null ||
        challenge.expiresAtMs <= nowMs ||
        challenge.action !== action
      ) {
        throw new Error(
          "Fallback authentication requires a fresh single-use challenge for this exact action.",
        );
      }
      return state.challenges.map((entry) =>
        entry.challengeId === challenge.challengeId ? { ...entry, usedAtMs: nowMs } : entry,
      );
    };

    const statusOf = (state: StoredAuthState, nowMs = Date.now()): TessEntityAuthStatus => ({
      ...configured(state),
      rateLimitedUntil: null,
      lockedUntil:
        state.lockedUntilMs !== null && state.lockedUntilMs > nowMs
          ? new Date(state.lockedUntilMs).toISOString()
          : null,
    });

    const availableMethods = (state: StoredAuthState): TessEntityAuthChallenge["methods"] => [
      ...(state.passkeys.length > 0 ? (["passkey"] as const) : []),
      ...(state.passwordHash !== null
        ? state.totpSecret !== null
          ? (["password_totp"] as const)
          : (["password"] as const)
        : []),
    ];

    const relyingPartyFor = (relyingPartyId: string | undefined, expectedOrigin?: string) => {
      if (expectedOrigin !== undefined) {
        try {
          return tessPasskeyRelyingPartyId(new URL(expectedOrigin).hostname);
        } catch {
          throw new Error("The browser origin for this passkey ceremony is invalid.");
        }
      }
      return tessPasskeyRelyingPartyId(relyingPartyId ?? "localhost");
    };

    const register = Effect.fn("TessEntityAuthService.register")(function* (
      input: TessEntityAuthRegisterRequest,
      options?: { readonly expectedOrigin?: string },
    ) {
      const relyingPartyId = relyingPartyFor(input.relyingPartyId, options?.expectedOrigin);
      return yield* mutate((current, nowMs) => {
        const next = {
          ...current,
          challenges: consumeChallenge(
            current,
            input.challengeId,
            "tess-entity-auth-register",
            nowMs,
          ),
        };
        if (input.method === "passkey" && input.passkeyAttestation === undefined) {
          throw new Error("Passkey registration requires the WebAuthn attestation.");
        }
        if (
          (input.method === "password" || input.method === "password_totp") &&
          input.password === undefined
        ) {
          throw new Error("Password fallback registration requires a password.");
        }
        if (input.method === "password_totp" && input.totpSecret === undefined) {
          throw new Error("Password plus TOTP registration requires the TOTP secret.");
        }
        if (input.password !== undefined) {
          if (input.password.length < 12)
            throw new Error("Fallback passwords must be at least twelve characters.");
          next.passwordHash = hashArgon2idPassword(input.password);
        }
        if (input.totpSecret !== undefined) {
          base32Decode(input.totpSecret);
          next.totpSecret = input.totpSecret.replace(/\s+/gu, "").toUpperCase();
        }
        if (input.passkeyAttestation !== undefined) {
          const attestation = input.passkeyAttestation;
          const challenge = current.challenges.find(
            (entry) => entry.challengeId === input.challengeId,
          );
          if (challenge === undefined) throw new Error("Missing passkey registration challenge.");
          const credential = verifyTessPasskeyRegistration({
            ...attestation,
            challenge: challenge.nonce,
            relyingPartyId,
            ...(options?.expectedOrigin !== undefined
              ? { expectedOrigin: options.expectedOrigin }
              : {}),
          });
          next.passkeys = [
            ...next.passkeys.filter((entry) => entry.credentialId !== credential.credentialId),
            credential,
          ];
        }
        if (!configured(next).passkeyRegistered && !configured(next).passwordConfigured) {
          throw new Error(
            "Register a passkey or a password; empty fallback authentication is not useful.",
          );
        }
        return [next, statusOf(next, nowMs)] as const;
      }).pipe(
        Effect.mapError((error) => (error instanceof Error ? error : new Error(String(error)))),
      );
    });

    const challenge = Effect.fn("TessEntityAuthService.challenge")(function* (
      input: TessEntityAuthChallengeRequest,
      options?: { readonly expectedOrigin?: string },
    ) {
      const relyingPartyId = relyingPartyFor(undefined, options?.expectedOrigin);
      return yield* mutate((state, nowMs) => {
        const nonce = NodeCrypto.randomBytes(32).toString("base64url");
        const entry: StoredChallenge = {
          challengeId: NodeCrypto.randomUUID(),
          action: input.action,
          nonce,
          expiresAtMs: nowMs + 2 * 60_000,
          usedAtMs: null,
        };
        const next = { ...state, challenges: [...state.challenges, entry] };
        return [
          next,
          {
            challengeId: entry.challengeId,
            action: entry.action,
            actionFingerprint: NodeCrypto.createHash("sha256").update(entry.action).digest("hex"),
            nonce,
            expiresAt: new Date(entry.expiresAtMs).toISOString(),
            methods: availableMethods(state),
            relyingPartyId,
          },
        ] as const;
      });
    });

    const verify = Effect.fn("TessEntityAuthService.verify")(function* (
      input: TessEntityAuthVerifyRequest,
      options?: { readonly expectedOrigin?: string },
    ) {
      yield* checkedState(`verify with ${input.method}`);
      const relyingPartyId = relyingPartyFor(input.relyingPartyId, options?.expectedOrigin);
      const result = mutate((current, nowMs) => {
        const storedChallenge = current.challenges.find(
          (entry) => entry.challengeId === input.challengeId,
        );
        if (storedChallenge === undefined) {
          throw new Error("Missing fallback challenge.");
        }
        const challenges = consumeChallenge(
          current,
          input.challengeId,
          storedChallenge.action,
          nowMs,
        );
        let next: StoredAuthState = { ...current, challenges };
        let method: TessEntityAuthVerifyResponse["method"] | null = null;
        if (input.method === "passkey") {
          if (input.passkeyAssertion === undefined) {
            throw new Error("Passkey verification requires the WebAuthn assertion.");
          }
          const credential = current.passkeys.find(
            (entry) => entry.credentialId === input.passkeyAssertion?.credentialId,
          );
          if (credential === undefined) throw new Error("This passkey is not registered.");
          const challenge = current.challenges.find(
            (entry) => entry.challengeId === input.challengeId,
          );
          if (challenge === undefined) throw new Error("Missing fallback challenge.");
          const assertion = verifyTessPasskeyAssertion({
            credential,
            ...input.passkeyAssertion,
            challenge: challenge.nonce,
            relyingPartyId,
            ...(options?.expectedOrigin !== undefined
              ? { expectedOrigin: options.expectedOrigin }
              : {}),
          });
          if (
            assertion.signatureCounter > 0 &&
            assertion.signatureCounter <= credential.signatureCounter
          ) {
            throw new Error(
              "The passkey signature counter moved backwards; refusing a possibly cloned authenticator.",
            );
          }
          next = {
            ...next,
            passkeys: next.passkeys.map((entry) =>
              entry.credentialId === credential.credentialId
                ? {
                    ...entry,
                    signatureCounter: Math.max(assertion.signatureCounter, entry.signatureCounter),
                  }
                : entry,
            ),
          };
          method = "passkey";
        } else if (input.method === "password" || input.method === "password_totp") {
          if (input.password === undefined) {
            throw new Error("Password verification requires a password.");
          }
          if (
            current.passwordHash === null ||
            !verifyArgon2idPassword(current.passwordHash, input.password)
          ) {
            throw new Error("The fallback password is incorrect.");
          }
          if (
            current.totpSecret !== null &&
            (input.totpCode === undefined ||
              !isValidTotp(current.totpSecret, input.totpCode, nowMs))
          ) {
            throw new Error("The time-based fallback code is incorrect or missing.");
          }
          method = current.totpSecret !== null ? "password_totp" : "password";
          if (input.method === "password_totp" && method !== "password_totp") {
            throw new Error("TOTP is not configured for this fallback password.");
          }
        }
        if (method === null || method !== input.method) {
          throw new Error("No usable fallback proof was supplied for the requested method.");
        }
        return [
          { ...next, failures: [], lockedUntilMs: null },
          [method, storedChallenge.action],
        ] as const;
      });
      return yield* result.pipe(
        Effect.map(([method, action]): TessEntityAuthVerifyResponse => ({
          approved: true,
          method,
          action,
          refusal: null,
        })),
        Effect.mapError((error) => {
          const state = prune(loadState(path), Date.now());
          writeAtomic(
            path,
            `${JSON.stringify({ ...state, failures: [...state.failures, Date.now()] }, null, 2)}\n`,
          );
          return error instanceof Error ? error : new Error(String(error));
        }),
      );
    });

    return {
      status: Effect.sync(() => statusOf(prune(loadState(path), Date.now()))),
      register,
      challenge,
      verify,
    };
  });

export const layerWithStateDir = (stateDir: string) =>
  Layer.effect(TessEntityAuthService, makeWithStateDir(stateDir));

export const layer = Layer.effect(
  TessEntityAuthService,
  Effect.flatMap(ServerConfig.ServerConfig, (serverConfig) =>
    makeWithStateDir(serverConfig.stateDir),
  ),
);
