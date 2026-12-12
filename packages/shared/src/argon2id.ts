// oxlint-disable-next-line effecttsgo/node-builtin-import -- password verification needs exact constant-time byte handling.
import * as NodeCrypto from "node:crypto";

import { argon2id } from "@noble/hashes/argon2.js";

const MEMORY_KIB = 64 * 1024;
const ITERATIONS = 3;
const PARALLELISM = 1;
const KEY_BYTES = 32;
const SALT_BYTES = 16;

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
const unb64 = (value: string) => new Uint8Array(Buffer.from(value, "base64"));

export function hashArgon2idPassword(password: string): string {
  const salt = NodeCrypto.randomBytes(SALT_BYTES);
  const key = argon2id(password, salt, {
    t: ITERATIONS,
    m: MEMORY_KIB,
    p: PARALLELISM,
    dkLen: KEY_BYTES,
    version: 0x13,
  });
  return `argon2id$v=19$m=${MEMORY_KIB},t=${ITERATIONS},p=${PARALLELISM}$${b64(salt)}$${b64(key)}`;
}

export function verifyArgon2idPassword(encoded: string, password: string): boolean {
  const parts = encoded.split("$");
  if (parts.length !== 5 || parts[0] !== "argon2id" || parts[1] !== "v=19") return false;
  const parameterText = parts[2];
  const saltText = parts[3];
  const keyText = parts[4];
  if (parameterText === undefined || saltText === undefined || keyText === undefined) return false;
  const parameters = new Map(
    parameterText.split(",").map((entry) => entry.split("=") as [string, string]),
  );
  const memory = Number(parameters.get("m"));
  const iterations = Number(parameters.get("t"));
  const parallelism = Number(parameters.get("p"));
  if (
    !Number.isInteger(memory) ||
    !Number.isInteger(iterations) ||
    !Number.isInteger(parallelism)
  ) {
    return false;
  }
  const salt = unb64(saltText);
  const expected = unb64(keyText);
  const actual = argon2id(password, salt, {
    t: iterations,
    m: memory,
    p: parallelism,
    dkLen: expected.length,
    version: 0x13,
  });
  return (
    actual.length === expected.length &&
    NodeCrypto.timingSafeEqual(Buffer.from(actual), Buffer.from(expected))
  );
}
