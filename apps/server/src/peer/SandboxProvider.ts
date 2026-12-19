import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";

/**
 * The provider a box came from. Only the instabox implementation exists
 * today; the shapes below stay provider-neutral so a second provider adds a
 * member here and its own layer, not new methods on this interface.
 */
const SANDBOX_PROVIDER_INSTABOX = "instabox" as const;
export type SandboxProviderId = typeof SANDBOX_PROVIDER_INSTABOX;

/**
 * A coarse box state. Provider state strings outside the known set map to
 * "unknown" for listing. Removal refuses an unknown state.
 */
export type SandboxBoxState =
  | "running"
  | "paused"
  | "stopped"
  | "creating"
  | "deleting"
  | "error"
  | "unknown";

/**
 * The sanitized box identity every operation returns. Only these fields
 * survive: provider output beyond them (tokens, hosts, metadata, commands)
 * is dropped at the parse boundary and never reaches callers or errors.
 */
export interface SandboxBox {
  readonly provider: SandboxProviderId;
  /** The exact instabox account, as the string form of whoami's userId. */
  readonly accountId: string;
  /** The provider's immutable box id, fetched from ls/get. Never a name. */
  readonly boxId: string;
  readonly name: string;
  readonly state: SandboxBoxState;
}

export type SandboxOperation = "list" | "provision" | "remove" | "confirm";

export type SandboxErrorStage =
  | "invalid-input"
  | "not-activated"
  | "account-mismatch"
  | "process-failed"
  | "invalid-output"
  | "not-found"
  | "ambiguous"
  | "confirmation-failed"
  | "state-unknown"
  | "removal-unconfirmed";

/**
 * Output-free by design: the message is built only from the bounded
 * operation, stage and (validated) box id. No CLI stdout/stderr, arguments
 * beyond the box id, or cause text is retained on the error.
 */
export class SandboxProviderError extends Schema.TaggedError<SandboxProviderError>()(
  "SandboxProviderError",
  {
    operation: Schema.Literals(["list", "provision", "remove", "confirm"]),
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
          : this.operation === "remove"
            ? "Removing a sandbox"
            : "Checking a sandbox";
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

const INSTABOX_COMMAND = "instabox";
const MAX_BOXES = 256;
const MAX_OUTPUT_BYTES = 1_000_000;
const READ_TIMEOUT_MS = 30_000;
const CREATE_TIMEOUT_MS = 600_000;
const REMOVE_TIMEOUT_MS = 600_000;
/** Unique per provision request; the filtered ls is how create is confirmed. */
const REQUEST_META_KEY = "tess-sandbox-request";

const BOX_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;
// Instabox assigns negative IDs to some accounts. Keep the sign in every identity check.
const ACCOUNT_ID = /^-?[1-9][0-9]{0,18}$/;
// A single argv entry (never a shell string), still kept to a bounded,
// dash-safe token: no leading '-', path separators or control characters.
const PROVISION_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/;

const decodeJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const hasControlCharacter = (text: string): boolean =>
  [...text].some((character) => {
    const code = character.codePointAt(0) ?? 0;
    return code < 32 || code === 127;
  });

const normalizeBoxId = (value: unknown): string | null => {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value >= 0 ? String(value) : null;
  }
  return typeof value === "string" && BOX_ID.test(value) ? value : null;
};

const normalizeAccountId = (value: unknown): string | null => {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value !== 0 ? String(value) : null;
  }
  return typeof value === "string" && ACCOUNT_ID.test(value) ? value : null;
};

const normalizeState = (value: unknown): SandboxBoxState | null => {
  if (typeof value !== "string" || value.length === 0 || value.length > 32) return null;
  if (hasControlCharacter(value)) return null;
  switch (value.trim().toLowerCase()) {
    case "running":
    case "run":
    case "active":
      return "running";
    case "paused":
    case "pause":
    case "suspended":
    case "suspend":
    case "sleeping":
      return "paused";
    case "stopped":
    case "stop":
    case "halted":
    case "terminated":
      return "stopped";
    case "creating":
    case "provisioning":
    case "pending":
    case "starting":
      return "creating";
    case "deleting":
    case "removing":
    case "destroying":
      return "deleting";
    case "error":
    case "failed":
    case "failure":
      return "error";
    default:
      return "unknown";
  }
};

/**
 * One raw ls/get entry to a sanitized box, or null when anything required is
 * missing or malformed. Callers fail the whole operation on null: a partial
 * list is never silently shortened, and never grounds a removal.
 */
const parseBox = (value: unknown, accountId: string): SandboxBox | null => {
  if (!isRecord(value)) return null;
  const boxId = normalizeBoxId(value.id ?? value.sandboxId ?? value.boxId);
  if (boxId === null) return null;
  if (typeof value.name !== "string") return null;
  const name = value.name.trim();
  if (name.length === 0 || name.length > 128 || hasControlCharacter(name)) return null;
  const state = normalizeState(value.state);
  if (state === null) return null;
  // When the provider names an owner on the box it must be this account.
  for (const key of ["userId", "ownerId", "accountId", "user_id", "owner_id"]) {
    if (value[key] !== undefined && normalizeAccountId(value[key]) !== accountId) return null;
  }
  return {
    provider: SANDBOX_PROVIDER_INSTABOX,
    accountId,
    boxId,
    name,
    state,
  };
};

const validProvisionName = (name: string): string | null => {
  if (typeof name !== "string") return null;
  const trimmed = name.trim();
  return trimmed.length >= 1 && trimmed.length <= 64 && PROVISION_NAME.test(trimmed)
    ? trimmed
    : null;
};

/**
 * The name a removal caller confirmed earlier. Bounds match what a fetched
 * box name may be (see parseBox); the trimmed value is what list and get
 * must both report. The name itself never enters an error.
 */
const validConfirmedName = (name: string): string | null => {
  if (typeof name !== "string" || hasControlCharacter(name)) return null;
  const trimmed = name.trim();
  return trimmed.length >= 1 && trimmed.length <= 128 ? trimmed : null;
};

/**
 * The provider-neutral sandbox surface. Implementations bind every call to
 * the provider account whoami reports; removal additionally requires the
 * caller's expected account to match it exactly, and acts only on an
 * immutable id fetched from the provider — a name is never a selector.
 */
export class SandboxProvider extends Context.Service<
  SandboxProvider,
  {
    /** Every box on the signed-in account, sanitized. Fails whole on malformed output. */
    readonly listBoxes: () => Effect.Effect<ReadonlyArray<SandboxBox>, SandboxProviderError>;
    /** An empty list must still identify the account it was read from. */
    readonly inventory: Effect.Effect<
      { readonly accountId: string; readonly boxes: ReadonlyArray<SandboxBox> },
      SandboxProviderError
    >;
    /** Concurrent requests share one attempt. Later retries check the provider's request metadata. */
    readonly provisionBox: (input: {
      readonly name: string;
      readonly requestId?: string | undefined;
    }) => Effect.Effect<SandboxBox, SandboxProviderError>;
    /** The immutable id, account and confirmed name must still agree immediately before removal. */
    readonly removeBox: (input: {
      readonly accountId: string;
      readonly boxId: string;
      readonly confirmedName: string;
    }) => Effect.Effect<SandboxBox, SandboxProviderError>;
    /**
     * Freshly checks the exact account and asks for the immutable id directly. True only
     * for the CLI's exact missing-id response; any other result or failure is never absence.
     */
    readonly confirmMissingBox: (input: {
      readonly accountId: string;
      readonly boxId: string;
    }) => Effect.Effect<boolean, SandboxProviderError>;
  }
>()("t3/peer/SandboxProvider") {}

const make = Effect.gen(function* () {
  const processes = yield* VcsProcess.VcsProcess;
  const config = yield* ServerConfig.ServerConfig;
  const random = yield* SecureRandom.SecureRandom;
  const inFlightProvision = new Map<string, Deferred.Deferred<SandboxBox, SandboxProviderError>>();

  const makeError = (
    operation: SandboxOperation,
    stage: SandboxErrorStage,
    boxId?: string,
  ): SandboxProviderError =>
    new SandboxProviderError({
      operation,
      stage,
      ...(boxId === undefined ? {} : { boxId }),
    });

  /**
   * The only door to the CLI: an argv array via VcsProcess, never a shell
   * string. No endpoint, credential or insecure flag is passed — the host's
   * own instabox configuration owns auth and server selection. Process
   * failures become a stage only; output is never copied into the error.
   */
  const runCli = Effect.fn("SandboxProvider.runCli")(function* (
    operation: SandboxOperation,
    args: ReadonlyArray<string>,
    timeoutMs: number,
    boxId?: string,
    allowNonZeroExit = false,
  ) {
    return yield* processes
      .run({
        operation: `SandboxProvider.${operation}`,
        command: INSTABOX_COMMAND,
        cwd: config.cwd,
        args,
        timeoutMs,
        maxOutputBytes: MAX_OUTPUT_BYTES,
        ...(allowNonZeroExit ? { allowNonZeroExit: true } : {}),
      })
      .pipe(Effect.mapError(() => makeError(operation, "process-failed", boxId)));
  });

  const decodeOutput = Effect.fn("SandboxProvider.decodeOutput")(function* (
    operation: SandboxOperation,
    stdout: string,
    truncated: boolean,
    boxId?: string,
  ) {
    if (truncated) return yield* makeError(operation, "invalid-output", boxId);
    return yield* decodeJson(stdout).pipe(
      Effect.mapError(() => makeError(operation, "invalid-output", boxId)),
    );
  });

  /** The exact signed-in account; every operation starts here. */
  const accountId = Effect.fn("SandboxProvider.accountId")(function* (operation: SandboxOperation) {
    const output = yield* runCli(operation, ["whoami", "--json"], READ_TIMEOUT_MS);
    const decoded = yield* decodeOutput(operation, output.stdout, output.stdoutTruncated);
    if (!isRecord(decoded)) return yield* makeError(operation, "invalid-output");
    const account = normalizeAccountId(decoded.userId);
    if (account === null || typeof decoded.activated !== "boolean") {
      return yield* makeError(operation, "invalid-output");
    }
    if (!decoded.activated) return yield* makeError(operation, "not-activated");
    return account;
  });

  const parseList = (decoded: unknown, account: string): ReadonlyArray<SandboxBox> | null => {
    if (!Array.isArray(decoded) || decoded.length > MAX_BOXES) return null;
    const boxes: Array<SandboxBox> = [];
    for (const entry of decoded) {
      const box = parseBox(entry, account);
      if (box === null) return null;
      boxes.push(box);
    }
    return boxes;
  };

  /** The raw list reply; its owner is read separately so both CLI calls can start together. */
  const readList = Effect.fn("SandboxProvider.readList")(function* (
    operation: SandboxOperation,
    requestId?: string,
  ) {
    const args = ["ls", "--json"];
    if (requestId !== undefined) args.push("--meta", `${REQUEST_META_KEY}=${requestId}`);
    const output = yield* runCli(operation, args, READ_TIMEOUT_MS);
    return yield* decodeOutput(operation, output.stdout, output.stdoutTruncated);
  });

  const boxesFromList = Effect.fn("SandboxProvider.boxesFromList")(function* (
    operation: SandboxOperation,
    account: string,
    decoded: unknown,
    requestId?: string,
  ) {
    if (
      requestId !== undefined &&
      Array.isArray(decoded) &&
      !decoded.every(
        (value: unknown) =>
          isRecord(value) &&
          isRecord(value.metadata) &&
          value.metadata[REQUEST_META_KEY] === requestId,
      )
    ) {
      return yield* makeError(operation, "confirmation-failed");
    }
    const boxes = parseList(decoded, account);
    if (boxes === null) return yield* makeError(operation, "invalid-output");
    return boxes;
  });

  /** A full, strict ls. Any malformed entry fails the whole list. */
  const listFromProvider = Effect.fn("SandboxProvider.listFromProvider")(function* (
    operation: SandboxOperation,
    account: string,
    requestId?: string,
  ) {
    const decoded = yield* readList(operation, requestId);
    return yield* boxesFromList(operation, account, decoded, requestId);
  });

  const getFromProvider = Effect.fn("SandboxProvider.getFromProvider")(function* (
    account: string,
    fetchedId: string,
  ) {
    const output = yield* runCli(
      "remove",
      ["get", fetchedId, "--json"],
      READ_TIMEOUT_MS,
      fetchedId,
    );
    const decoded = yield* decodeOutput("remove", output.stdout, output.stdoutTruncated, fetchedId);
    const box = parseBox(decoded, account);
    if (box === null) return yield* makeError("remove", "invalid-output", fetchedId);
    return box;
  });

  const inventory = Effect.gen(function* () {
    // Both calls are independent, so a list costs one CLI round trip instead of two.
    const [account, decoded] = yield* Effect.all([accountId("list"), readList("list")], {
      concurrency: 2,
    });
    const boxes = yield* boxesFromList("list", account, decoded);
    if (new Set(boxes.map((box) => box.boxId)).size !== boxes.length) {
      return yield* makeError("list", "invalid-output");
    }
    return { accountId: account, boxes };
  }).pipe(Effect.withSpan("SandboxProvider.inventory"));
  const listBoxes = () => Effect.map(inventory, ({ boxes }) => boxes);

  /**
   * One actual provision attempt for a request id: adopt a box that id
   * already created, else create and confirm by filtered ls. Simultaneous
   * retries never run this twice for the same id (see provisionBox).
   */
  const provisionOnce = Effect.fn("SandboxProvider.provisionOnce")(function* (
    name: string,
    requestId: string,
  ) {
    const account = yield* accountId("provision");

    // A retry with the same request id adopts the box it already created
    // instead of creating a second one.
    const existing = yield* listFromProvider("provision", account, requestId);
    if (existing.length > 1) return yield* makeError("provision", "ambiguous");
    const prior = existing[0];
    if (prior !== undefined) {
      if (prior.name !== name) {
        return yield* makeError("provision", "confirmation-failed", prior.boxId);
      }
      return prior;
    }

    // create has no --json mode and its text output is not an identity:
    // confirmation is the filtered ls below, never the create output.
    // --no-vault keeps the box free of vault items from the start.
    const creation = yield* runCli(
      "provision",
      ["create", "--name", name, "--meta", `${REQUEST_META_KEY}=${requestId}`, "--no-vault"],
      CREATE_TIMEOUT_MS,
    ).pipe(Effect.asVoid, Effect.result);

    // A dropped create response can still mean a paid box. Confirm it once, never repeat create.
    if ((yield* accountId("provision")) !== account) {
      return yield* makeError("provision", "account-mismatch");
    }
    const confirmed = yield* listFromProvider("provision", account, requestId);
    if (confirmed.length !== 1) {
      if (Result.isFailure(creation)) return yield* creation.failure;
      return yield* makeError("provision", "confirmation-failed", confirmed[0]?.boxId);
    }
    const box = confirmed[0]!;
    if (box.name !== name) {
      return yield* makeError("provision", "confirmation-failed", box.boxId);
    }
    return box;
  });

  const provisionBox: SandboxProvider["Service"]["provisionBox"] = Effect.fn(
    "SandboxProvider.provisionBox",
  )(function* (input) {
    const name = validProvisionName(input.name);
    if (name === null || (input.requestId !== undefined && !REQUEST_ID.test(input.requestId))) {
      return yield* makeError("provision", "invalid-input");
    }
    const requestId = input.requestId ?? (yield* random.uuidV4());

    const attempt = yield* Deferred.make<SandboxBox, SandboxProviderError>();
    // Claim and release in one bracket so interruption cannot strand callers awaiting this id.
    return yield* Effect.acquireUseRelease(
      Effect.sync(() => {
        const active = inFlightProvision.get(requestId);
        if (active) return active;
        inFlightProvision.set(requestId, attempt);
        return attempt;
      }),
      (active) =>
        active === attempt
          ? provisionOnce(name, requestId)
          : Deferred.await(active).pipe(
              Effect.filterOrFail(
                (box) => box.name === name,
                (box) => makeError("provision", "confirmation-failed", box.boxId),
              ),
            ),
      (active, exit) => {
        if (active !== attempt) return Effect.void;
        inFlightProvision.delete(requestId);
        return Deferred.done(attempt, exit);
      },
    );
  });

  const removeBox: SandboxProvider["Service"]["removeBox"] = Effect.fn("SandboxProvider.removeBox")(
    function* (input) {
      const boxId = normalizeBoxId(input.boxId);
      const confirmedName = validConfirmedName(input.confirmedName);
      if (boxId === null || !ACCOUNT_ID.test(input.accountId) || confirmedName === null) {
        return yield* makeError("remove", "invalid-input");
      }
      const account = yield* accountId("remove");
      if (account !== input.accountId) {
        return yield* makeError("remove", "account-mismatch", boxId);
      }

      // Select by immutable id, even when a name happens to match another box's id.
      const boxes = yield* listFromProvider("remove", account);
      const matches = boxes.filter((box) => box.boxId === boxId);
      if (matches.length === 0) return yield* makeError("remove", "not-found", boxId);
      if (matches.length > 1) return yield* makeError("remove", "ambiguous", boxId);
      const listed = matches[0]!;
      if (
        listed.accountId !== input.accountId ||
        listed.boxId !== boxId ||
        listed.name !== confirmedName
      ) {
        return yield* makeError("remove", "confirmation-failed", boxId);
      }
      if (listed.state === "unknown") {
        return yield* makeError("remove", "state-unknown", boxId);
      }

      // The final identity check before rm: get must still report the same
      // account, immutable id and confirmed name as the list did.
      const fetched = yield* getFromProvider(account, listed.boxId);
      if (
        fetched.accountId !== account ||
        fetched.boxId !== boxId ||
        fetched.name !== confirmedName
      ) {
        return yield* makeError("remove", "confirmation-failed", boxId);
      }
      if (fetched.state === "unknown") {
        return yield* makeError("remove", "state-unknown", boxId);
      }

      // No --no-wait: rm blocks until the deletion completes, and only the
      // fetched immutable id is ever given to it.
      yield* runCli("remove", ["rm", fetched.boxId], REMOVE_TIMEOUT_MS, fetched.boxId);

      if ((yield* accountId("remove")) !== account) {
        return yield* makeError("remove", "removal-unconfirmed", fetched.boxId);
      }
      const after = yield* listFromProvider("remove", account);
      if (after.some((box) => box.boxId === fetched.boxId)) {
        return yield* makeError("remove", "removal-unconfirmed", fetched.boxId);
      }
      return fetched;
    },
  );

  const confirmMissingBox: SandboxProvider["Service"]["confirmMissingBox"] = Effect.fn(
    "SandboxProvider.confirmMissingBox",
  )(function* (input) {
    const boxId = normalizeBoxId(input.boxId);
    if (boxId === null || !ACCOUNT_ID.test(input.accountId)) {
      return yield* makeError("confirm", "invalid-input");
    }
    const account = yield* accountId("confirm");
    if (account !== input.accountId) {
      return yield* makeError("confirm", "account-mismatch", boxId);
    }
    const output = yield* runCli("confirm", ["get", boxId, "--json"], READ_TIMEOUT_MS, boxId, true);
    if ((yield* accountId("confirm")) !== account) {
      return yield* makeError("confirm", "account-mismatch", boxId);
    }
    if (
      output.stdoutTruncated ||
      output.stderrTruncated ||
      output.stdoutInvalidUtf8 === true ||
      output.stderrInvalidUtf8 === true
    ) {
      return yield* makeError("confirm", "invalid-output", boxId);
    }
    if (output.exitCode === 1) {
      if (
        output.stdout === "" &&
        output.stderr === `instabox: no sandbox with ID or name "${boxId}"\n`
      ) {
        return true;
      }
      return yield* makeError(
        "confirm",
        output.stdout === "" ? "process-failed" : "invalid-output",
        boxId,
      );
    }
    if (output.exitCode !== 0) {
      return yield* makeError("confirm", "process-failed", boxId);
    }
    const decoded = yield* decodeJson(output.stdout).pipe(
      Effect.mapError(() => makeError("confirm", "invalid-output", boxId)),
    );
    const found = parseBox(decoded, account);
    if (found === null) return yield* makeError("confirm", "invalid-output", boxId);
    if (found.boxId !== boxId) {
      return yield* makeError("confirm", "confirmation-failed", boxId);
    }
    return false;
  });

  return SandboxProvider.of({ inventory, listBoxes, provisionBox, removeBox, confirmMissingBox });
});

export const layer = Layer.effect(SandboxProvider, make);
