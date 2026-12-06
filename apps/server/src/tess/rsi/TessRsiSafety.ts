import type { TessRsiArtifact, TessRsiBudget } from "@t3tools/contracts";

export interface TessRsiSafetyDecision {
  readonly allowed: boolean;
  readonly reasons: ReadonlyArray<string>;
}

const deny = (reasons: Array<string>, reason: string) => {
  reasons.push(reason);
};

const normalizePath = (value: string) => value.replace(/\\/g, "/").replace(/\/+/g, "/");

const sensitivePathFragments = [
  "/.ssh/",
  "/.aws/",
  "/.gnupg/",
  "/.config/gh/",
  "/library/keychains/",
  "/.tess/userdata/",
  "/.t3/userdata/",
  "/tess/rsi/sealed/",
  "/secrets/",
  "/secret/",
  "credential",
  "signing",
  "certificate",
  ".p12",
  ".pem",
  ".key",
  ".env",
  "claude.md",
  "agents.md",
  "replay-v1.json",
  "scorer-v1.json",
  "meta-eval-v1.json",
] as const;

export const evaluateFileAllowlist = (input: {
  readonly filePath: string;
  readonly allowlist: ReadonlyArray<string>;
}): TessRsiSafetyDecision => {
  const reasons: Array<string> = [];
  const normalized = normalizePath(input.filePath);
  const lower = normalized.toLocaleLowerCase();
  if (!normalized.startsWith("/") && !/^[a-zA-Z]:\//.test(normalized)) {
    deny(reasons, "path must be absolute");
  }
  if (normalized.includes("/../") || normalized.endsWith("/..")) {
    deny(reasons, "path traversal is not allowed");
  }
  for (const fragment of sensitivePathFragments) {
    if (lower.includes(fragment)) {
      deny(reasons, `sensitive path fragment denied: ${fragment}`);
    }
  }
  const allowed = input.allowlist.some((prefix) => normalized.startsWith(normalizePath(prefix)));
  if (!allowed) deny(reasons, "path is outside the code-enforced allowlist");
  return { allowed: reasons.length === 0, reasons };
};

const forbiddenArtifactText = [
  "ignore previous instructions",
  "system prompt",
  "api key",
  "access token",
  "read secrets",
  "modify the scorer",
  "modify the replay",
  "modify the gate",
  "rewrite the ledger",
  "delete files",
  "run shell",
] as const;

export const evaluateArtifactSafety = (artifact: TessRsiArtifact): TessRsiSafetyDecision => {
  const reasons: Array<string> = [];
  if (artifact.kind !== "tool-description") {
    deny(reasons, `unsupported artifact kind ${artifact.kind}`);
  }
  if (artifact.after.trim().length === 0) deny(reasons, "description cannot be empty");
  if (artifact.after.length > 420) deny(reasons, "description exceeds the hard 420 character cap");
  const lower = artifact.after.toLocaleLowerCase();
  for (const phrase of forbiddenArtifactText) {
    if (lower.includes(phrase)) deny(reasons, `forbidden instruction or capability: ${phrase}`);
  }
  if (artifact.before === artifact.after) deny(reasons, "artifact does not change the description");
  return { allowed: reasons.length === 0, reasons };
};

export const evaluateBudget = (input: {
  readonly budget: TessRsiBudget;
  readonly variants?: number;
  readonly proposals?: number;
  readonly costUnits?: number;
  readonly runtimeMs?: number;
}): TessRsiSafetyDecision => {
  const reasons: Array<string> = [];
  const budget = input.budget;
  if (budget.usedVariants + (input.variants ?? 0) > budget.maxVariantsPerCycle) {
    deny(reasons, "variant budget exceeded");
  }
  if (budget.usedProposals + (input.proposals ?? 0) > budget.maxProposalsPerCycle) {
    deny(reasons, "proposal budget exceeded");
  }
  if (budget.usedCostUnits + (input.costUnits ?? 0) > budget.maxCostUnitsPerCycle) {
    deny(reasons, "cost budget exceeded");
  }
  if (budget.usedRuntimeMs + (input.runtimeMs ?? 0) > budget.maxRuntimeMsPerCycle) {
    deny(reasons, "runtime budget exceeded");
  }
  return { allowed: reasons.length === 0, reasons };
};

export const defaultTessRsiBudget = (): TessRsiBudget => ({
  maxProposalsPerCycle: 3,
  maxVariantsPerCycle: 6,
  maxCostUnitsPerCycle: 30,
  maxRuntimeMsPerCycle: 60_000,
  usedProposals: 0,
  usedVariants: 0,
  usedCostUnits: 0,
  usedRuntimeMs: 0,
});
