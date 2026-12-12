import { TESS_TOOL_RISK_POLICY, type TessToolRiskLevel } from "@t3tools/contracts";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- fingerprints must be identical on both hosts.
import * as NodeCrypto from "node:crypto";

const stableJson = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map((entry) => stableJson(entry)).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .toSorted(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => `${JSON.stringify(key)}:${stableJson(entry)}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
};

const sha256Hex = (value: string) => NodeCrypto.createHash("sha256").update(value).digest("hex");

/** The attestation action names the session, tool, and a canonical hash of its exact arguments. */
export const tessActionBinding = (
  sessionId: string,
  toolName: string,
  args: Readonly<Record<string, unknown>>,
) => {
  const argumentsHash = sha256Hex(stableJson(args));
  const action = JSON.stringify(["tess-runtime-action", "v1", sessionId, toolName, argumentsHash]);
  return { action, fingerprint: sha256Hex(action) };
};

export const policyForRisk = (riskLevel: TessToolRiskLevel) =>
  TESS_TOOL_RISK_POLICY.find((entry) => entry.riskLevel === riskLevel);
