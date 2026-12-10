import type {
  ProviderApprovalDecision,
  ProviderApprovalOption,
  ProviderRequestKind,
} from "@t3tools/contracts";
import { mFallback, msg, type M, type Msg } from "gt-i18n";

export interface ApprovalOptionTemplate {
  readonly decision: ProviderApprovalDecision;
  readonly label: string | Msg;
}

const ALLOW = msg({ context: "button, let the agent do this one thing" })`Allow`;
const ALLOW_ONCE = msg({
  context: "button, let the agent do this one thing, and ask again later",
})`Allow once`;
const ALLOW_FOR_SESSION = msg({
  context: "button, let the agent do this until the session ends",
})`Allow for this session`;
const DENY = msg({ context: "button, refuse what the agent asked to do" })`Deny`;
const DENY_AND_STOP = msg({
  context: "button, refuse and stop the agent's run",
})`Deny and stop`;

/** The options shown when the provider sends none, least to most permissive. */
export const DEFAULT_APPROVAL_OPTIONS = [
  { decision: "cancel", label: DENY_AND_STOP },
  { decision: "decline", label: DENY },
  { decision: "acceptForSession", label: ALLOW_FOR_SESSION },
  { decision: "accept", label: ALLOW_ONCE },
] as const satisfies ReadonlyArray<ApprovalOptionTemplate>;

/**
 * Providers send these words as their labels, and T3's own adapters send the plain
 * ones. Both read as plain choices here; any other label (for example "Always allow
 * Safari") is the provider's own wording and stays as it is.
 */
export function plainApprovalLabel(
  option: ProviderApprovalOption,
  asksAgainLater: boolean,
  resolve: M = mFallback,
): string {
  if (
    option.decision === "accept" &&
    (option.label === "Approve" || option.label === "Allow" || option.label === "Allow once")
  ) {
    return resolve(asksAgainLater ? ALLOW_ONCE : ALLOW);
  }
  if (option.decision === "decline" && (option.label === "Decline" || option.label === "Deny")) {
    return resolve(DENY);
  }
  if (
    option.decision === "cancel" &&
    (option.label === "Cancel" || option.label === "Deny and stop")
  ) {
    return resolve(DENY_AND_STOP);
  }
  if (
    option.decision === "acceptForSession" &&
    (option.label === "Always allow this session" || option.label === "Allow for this session")
  ) {
    return resolve(ALLOW_FOR_SESSION);
  }
  return option.label;
}

/** The provider's options in plain words, defaulting to the standard four when it sends none. */
export function resolveApprovalOptions(
  options: ReadonlyArray<ProviderApprovalOption> | undefined,
  resolve: M = mFallback,
): ReadonlyArray<ProviderApprovalOption> {
  if (options === undefined) {
    return DEFAULT_APPROVAL_OPTIONS.map((option) => ({
      decision: option.decision,
      label: resolve(option.label),
    }));
  }
  const asksAgainLater = options.some(
    (option) => option.decision === "acceptForSession" || option.decision === "acceptAlways",
  );
  return options.map((option) => ({
    ...option,
    label: plainApprovalLabel(option, asksAgainLater, resolve),
  }));
}

const APPROVAL_KIND_LABELS = {
  command: msg("Command approval"),
  "file-change": msg("File change approval"),
  "file-read": msg("File read approval"),
  permission: msg("App permission approval"),
  "mcp-elicitation": msg("App access approval"),
} satisfies Record<ProviderRequestKind, string>;

/** What an approval is about, in plain words, when the provider names no app. */
export function approvalKindLabel(kind: ProviderRequestKind, resolve: M = mFallback): string {
  return resolve(APPROVAL_KIND_LABELS[kind]);
}
