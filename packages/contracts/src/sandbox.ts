import * as Schema from "effect/Schema";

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

export const SandboxesListInput = Schema.Struct({});
export type SandboxesListInput = typeof SandboxesListInput.Type;

export const SandboxesListResult = Schema.Struct({
  boxes: Schema.Array(SandboxBox),
});
export type SandboxesListResult = typeof SandboxesListResult.Type;

export const SandboxesProvisionInput = Schema.Struct({
  /** The name for the new box. The provider bounds and validates it again. */
  name: TrimmedNonEmptyString,
  /**
   * Unique per provision request: a retry with the same id adopts the box
   * that request already created instead of creating a second one.
   */
  requestId: Schema.String.check(Schema.isUUID()),
});
export type SandboxesProvisionInput = typeof SandboxesProvisionInput.Type;

export const SandboxesProvisionResult = Schema.Struct({
  box: SandboxBox,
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

/**
 * Why a sandbox operation failed, in words built only from the bounded
 * operation, stage and (validated) box id. No provider output, command
 * arguments beyond that id, or cause text is retained on the wire.
 */
export class SandboxOperationError extends Schema.TaggedError<SandboxOperationError>()(
  "SandboxOperationError",
  {
    operation: Schema.Literals(["list", "provision", "remove"]),
    stage: Schema.Literals([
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
    ]),
    boxId: Schema.optionalKey(Schema.String),
  },
) {
  override get message(): string {
    const what =
      this.operation === "list"
        ? "Listing sandboxes"
        : this.operation === "provision"
          ? "Provisioning a sandbox"
          : "Removing a sandbox";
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
        return `${what} could not be confirmed against the provider${box}; nothing further was done.`;
      case "state-unknown":
        return `${what} was refused: the sandbox state is unknown${box}.`;
      case "removal-unconfirmed":
        return `${what} failed: the sandbox is still listed after removal${box}.`;
    }
  }
}
