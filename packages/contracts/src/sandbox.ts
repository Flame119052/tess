import * as Schema from "effect/Schema";

import { AuthMcpClientAccess } from "./auth.ts";
import { TrimmedNonEmptyString } from "./baseSchemas.ts";

/**
 * A sandbox box as this environment reports it. Only these sanitized fields
 * cross the wire: provider output beyond them (tokens, hosts, metadata,
 * commands) never reaches a client.
 */
export const SandboxBoxState = Schema.Literals([
  "running",
  "paused",
  "stopped",
  "creating",
  "deleting",
  "error",
  "unknown",
]);
export type SandboxBoxState = typeof SandboxBoxState.Type;

export const SandboxBox = Schema.Struct({
  provider: Schema.Literal("instabox"),
  /** The exact provider account that owns the box. */
  accountId: TrimmedNonEmptyString,
  /** The provider's immutable box id. Never a name. */
  boxId: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  state: SandboxBoxState,
});
export type SandboxBox = typeof SandboxBox.Type;

export const SandboxManagedOrigin = Schema.Literals(["created", "attached", "manual"]);
export type SandboxManagedOrigin = typeof SandboxManagedOrigin.Type;

export const SandboxManagedState = Schema.Literals(["active", "quarantined", "forgotten"]);
export type SandboxManagedState = typeof SandboxManagedState.Type;

/** The manager and the box's verified environment are distinct. Match boxes by account and id. */
export const SandboxManagedLink = Schema.Struct({
  provider: Schema.Literal("instabox"),
  accountId: TrimmedNonEmptyString,
  boxId: TrimmedNonEmptyString,
  environmentId: TrimmedNonEmptyString,
  targetEnvironmentId: Schema.optionalKey(TrimmedNonEmptyString),
  origin: SandboxManagedOrigin,
  state: SandboxManagedState,
  /** Bumped on every lifecycle change; forget requires the revision the user saw. */
  revision: Schema.Number,
  lastSeenAt: Schema.optionalKey(TrimmedNonEmptyString),
  /** The verified link's access level, when the box is currently linked. */
  access: Schema.optionalKey(AuthMcpClientAccess),
  /** Whether this machine shares provider sign-ins on that link. */
  providerLoginSync: Schema.optionalKey(Schema.Boolean),
});
export type SandboxManagedLink = typeof SandboxManagedLink.Type;

export const SandboxesListInput = Schema.Struct({});
export type SandboxesListInput = typeof SandboxesListInput.Type;

export const SandboxesListResult = Schema.Struct({
  boxes: Schema.Array(SandboxBox),
  /**
   * Managed links this environment keeps for its boxes. Optional so older
   * servers and payloads still decode; forgotten tombstones are excluded.
   */
  links: Schema.optionalKey(Schema.Array(SandboxManagedLink)),
});
export type SandboxesListResult = typeof SandboxesListResult.Type;

const shareNeedsFullAccess = Schema.makeFilter(
  (input: { readonly access?: AuthMcpClientAccess; readonly shareProviderLogins?: boolean }) =>
    input.shareProviderLogins !== true || input.access === "full-access",
  { expected: "provider login sharing only with full access" },
);

export const SandboxesProvisionInput = Schema.Struct({
  /** The name for the new box. The provider bounds and validates it again. */
  name: TrimmedNonEmptyString,
  /**
   * Unique per provision request: a retry with the same id adopts the box
   * that request already created instead of creating a second one.
   */
  requestId: Schema.String.check(Schema.isUUID()),
  /** Only after the user agrees to run Tess and publish the authenticated HTTPS endpoint. */
  connect: Schema.optionalKey(Schema.Boolean),
  /** Access chosen for the new link; omitted keeps Auto for older callers. */
  access: Schema.optionalKey(AuthMcpClientAccess),
  /** Explicit opt-in to share provider sign-ins; requires full access. */
  shareProviderLogins: Schema.optionalKey(Schema.Boolean),
}).check(shareNeedsFullAccess);
export type SandboxesProvisionInput = typeof SandboxesProvisionInput.Type;

const SandboxOperationStage = Schema.Literals([
  "invalid-input",
  "not-activated",
  "account-mismatch",
  "process-failed",
  "invalid-output",
  "not-found",
  "ambiguous",
  "confirmation-failed",
  "state-unknown",
  "removal-unconfirmed",
  "setup-failed",
  "port-failed",
  "pairing-failed",
  "version-mismatch",
  "link-unreachable",
  "environment-mismatch",
  "already-managed",
  "not-managed",
  "stale-revision",
  "jobs-running",
  "not-allowed",
  "state-unavailable",
  "state-corrupt",
]);

export const SandboxesProvisionResult = Schema.Struct({
  box: SandboxBox,
  connection: Schema.optionalKey(Schema.Literals(["linked", "setup-needed"])),
  setupStage: Schema.optionalKey(SandboxOperationStage),
});
export type SandboxesProvisionResult = typeof SandboxesProvisionResult.Type;

export const SandboxesRemoveInput = Schema.Struct({
  /** The exact account the box must belong to. */
  accountId: TrimmedNonEmptyString,
  /** The immutable box id, fetched from a fresh list. Never a name. */
  boxId: TrimmedNonEmptyString,
  /**
   * The caller must retype the box's name exactly as a fresh list shows it;
   * removal is refused when it does not match.
   */
  confirmedName: TrimmedNonEmptyString,
});
export type SandboxesRemoveInput = typeof SandboxesRemoveInput.Type;

export const SandboxesRemoveResult = Schema.Struct({
  box: SandboxBox,
});
export type SandboxesRemoveResult = typeof SandboxesRemoveResult.Type;

export const SandboxesAdoptInput = Schema.Struct({
  /** The exact account the box must belong to, from a fresh list. */
  accountId: TrimmedNonEmptyString,
  /** The immutable box id, from a fresh list. Never a name. */
  boxId: TrimmedNonEmptyString,
  /** Consent to start Tess and publish the authenticated address on this exact box. */
  connect: Schema.Literal(true),
  /** Access chosen for the link; omitted keeps Auto for older callers. */
  access: Schema.optionalKey(AuthMcpClientAccess),
  /** Explicit opt-in to share provider sign-ins; requires full access. */
  shareProviderLogins: Schema.optionalKey(Schema.Boolean),
}).check(shareNeedsFullAccess);
export type SandboxesAdoptInput = typeof SandboxesAdoptInput.Type;

export const SandboxesAdoptResult = Schema.Struct({
  link: SandboxManagedLink,
});
export type SandboxesAdoptResult = typeof SandboxesAdoptResult.Type;

export const SandboxesForgetInput = Schema.Struct({
  accountId: TrimmedNonEmptyString,
  boxId: TrimmedNonEmptyString,
  /** The manager environment whose managed link is retired. */
  environmentId: TrimmedNonEmptyString,
  /** The link revision the user saw; a stale row is refused. */
  expectedRevision: Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0)),
});
export type SandboxesForgetInput = typeof SandboxesForgetInput.Type;

export const SandboxesForgetResult = Schema.Struct({
  link: SandboxManagedLink,
});
export type SandboxesForgetResult = typeof SandboxesForgetResult.Type;

/**
 * Why a sandbox operation failed, in words built only from the bounded
 * operation, stage and (validated) box id. No provider output, command
 * arguments beyond that id, or cause text is retained on the wire.
 */
export class SandboxOperationError extends Schema.TaggedError<SandboxOperationError>()(
  "SandboxOperationError",
  {
    operation: Schema.Literals(["list", "provision", "remove", "adopt", "forget"]),
    stage: SandboxOperationStage,
    boxId: Schema.optionalKey(Schema.String),
  },
) {
  override get message(): string {
    const what =
      this.operation === "list"
        ? "Listing sandboxes"
        : this.operation === "provision"
          ? "Provisioning a sandbox"
          : this.operation === "remove"
            ? "Removing a sandbox"
            : this.operation === "adopt"
              ? "Connecting a sandbox"
              : "Retiring a sandbox connection";
    const box = this.boxId === undefined ? "" : ` (${this.boxId})`;
    switch (this.stage) {
      case "invalid-input":
        return `${what} was refused: the input is outside the accepted bounds.`;
      case "not-activated":
        return `${what} failed: the instabox account is not activated.`;
      case "account-mismatch":
        return `${what} failed: the signed-in account is not the expected account${box}.`;
      case "process-failed":
        return `${what} failed: the instabox CLI did not complete${box}.`;
      case "invalid-output":
        return `${what} failed: the instabox CLI returned output that could not be verified${box}.`;
      case "not-found":
        return `${what} failed: no sandbox with that id exists on this account${box}.`;
      case "ambiguous":
        return `${what} failed: more than one sandbox matches${box}; nothing was changed.`;
      case "confirmation-failed":
        if (this.operation === "provision") {
          return "Instabox could not confirm this purchase. Refresh Sandboxes and use Connect if the box is listed. Creating another box may cost extra.";
        }
        return `${what} could not be confirmed against the provider${box}; nothing further was done.`;
      case "state-unknown":
        return `${what} was refused: the sandbox state is unknown${box}.`;
      case "removal-unconfirmed":
        return `${what} failed: the sandbox is still listed after removal${box}.`;
      case "setup-failed":
        return "Tess could not install or start on this sandbox. Retry Connect on the same sandbox.";
      case "port-failed":
        return "Instabox could not publish a verified HTTPS address. Retry Connect on the same sandbox.";
      case "pairing-failed":
        return "Tess could not pair with this sandbox. Retry Connect to get a fresh pairing code.";
      case "version-mismatch":
        return "The sandbox runs a different version of Tess. Match the two versions before connecting.";
      case "link-unreachable":
        return "This computer could not reach the sandbox’s Tess address. Check the connection and retry Connect.";
      case "environment-mismatch":
        return `${what} failed: that environment is not a verified linked environment here${box}.`;
      case "already-managed":
        return `${what} was refused: this sandbox already has a managed connection${box}.`;
      case "not-managed":
        return `${what} failed: this sandbox has no managed connection here${box}.`;
      case "stale-revision":
        return `${what} was refused: the connection changed since it was shown${box}. Refresh and try again.`;
      case "jobs-running":
        return `Work is still running on this sandbox${box}. Try again when it finishes.`;
      case "state-unavailable":
        return "Tess could not read or save sandbox connections on this machine.";
      case "state-corrupt":
        return "Tess could not verify the saved sandbox connections on this machine.";
      case "not-allowed":
        return "Only a home machine can connect to a sandbox.";
    }
  }
}
