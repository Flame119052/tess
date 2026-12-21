import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

/** Per-machine Nexus sign-in from the local CLI; separate from Fireworks Platform API keys.
 * Sign-in does not establish plan coverage for a model. */
export const NexusMachineState = Schema.Literals([
  "signed-in",
  "signed-out",
  "unverified",
  "not-installed",
  "error",
]);
export type NexusMachineState = typeof NexusMachineState.Type;

/** Why the local check landed where it did; mirrors `nexus status` reasons. */
export const NexusMachineReason = Schema.Literals([
  "no-key",
  "rejected",
  "unreachable",
  "key-store-undecryptable",
]);
export type NexusMachineReason = typeof NexusMachineReason.Type;

/** OpenCode routing through Nexus on this machine, from the CLI's own harness report.
 * Carries no key material, URLs, account detail, or other harnesses. */
export const NexusMachineOpencodeRouting = Schema.Literals([
  "current",
  "missing-or-disabled",
  "stale-key",
  "unsupported-residency",
  "exhausted",
  "unknown",
]);
export type NexusMachineOpencodeRouting = typeof NexusMachineOpencodeRouting.Type;

/** A browser sign-in this server started on this machine, still in flight. */
export const NexusMachineSignInFlow = Schema.Struct({
  phase: Schema.Literals(["waiting", "succeeded", "failed"]),
  /** Sign-in page for providers-manage callers only; memory-held, cleared at flow end, never logged. */
  authorizationUrl: Schema.optionalKey(TrimmedNonEmptyString),
  /** Safe, fixed text for the failed phase; never carries CLI output. */
  message: Schema.optionalKey(TrimmedNonEmptyString),
});
export type NexusMachineSignInFlow = typeof NexusMachineSignInFlow.Type;

export const NexusMachineStatus = Schema.Struct({
  state: NexusMachineState,
  /** Present for signed-out, unverified, and error states when the CLI named one. */
  reason: Schema.optionalKey(NexusMachineReason),
  /** Installed Nexus CLI version from `nexus status --json`, when readable. */
  cliVersion: Schema.optionalKey(TrimmedNonEmptyString),
  /** ISO 8601 expiry of this machine's stored browser key, when the CLI reported one. */
  keyExpiresAt: Schema.optionalKey(TrimmedNonEmptyString),
  /** Secret-storage backend label (for example "macOS Keychain"); never a key location with secrets. */
  backendLabel: Schema.optionalKey(TrimmedNonEmptyString),
  /** OpenCode routing through Nexus, when the CLI reported harness status. Absent on older CLIs and unreadable probes. */
  opencodeRouting: Schema.optionalKey(NexusMachineOpencodeRouting),
  checkedAt: TrimmedNonEmptyString,
  /** The in-flight browser sign-in this server started, when there is one. */
  signIn: Schema.optionalKey(NexusMachineSignInFlow),
  /**
   * Exact local commands for signing in on this machine when Tess cannot
   * finish a browser sign-in for the person asking. Present only when a
   * local sign-in is the next step.
   */
  installCommand: Schema.optionalKey(TrimmedNonEmptyString),
  signInCommand: Schema.optionalKey(TrimmedNonEmptyString),
  pasteCodeCommand: Schema.optionalKey(TrimmedNonEmptyString),
  /** Safe one-line guidance for the current state; never carries CLI output or secrets. */
  message: Schema.optionalKey(TrimmedNonEmptyString),
});
export type NexusMachineStatus = typeof NexusMachineStatus.Type;

/** What starting a sign-in did: waiting on the browser, already signed in, or local guidance. */
export const NexusMachineSignInStartResult = Schema.Struct({
  outcome: Schema.Literals(["waiting", "signed-in", "guidance"]),
  status: NexusMachineStatus,
});
export type NexusMachineSignInStartResult = typeof NexusMachineSignInStartResult.Type;
