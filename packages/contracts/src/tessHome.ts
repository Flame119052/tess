import * as Schema from "effect/Schema";

// Tess's home: a local git repo of her improvable, non-private artifacts, plus a git-ignored
// scratch area for one-off delegated work that dreaming keeps tidy.

export const TessHomeCommit = Schema.Struct({
  sha: Schema.String,
  subject: Schema.String,
  at: Schema.String,
  proposalId: Schema.NullOr(Schema.String),
  revertOf: Schema.NullOr(Schema.String),
});
export type TessHomeCommit = typeof TessHomeCommit.Type;

export const TessScratchFolder = Schema.Struct({
  name: Schema.String,
  title: Schema.String,
  files: Schema.Number,
  bytes: Schema.Number,
  modifiedAt: Schema.String,
  active: Schema.Boolean,
});
export type TessScratchFolder = typeof TessScratchFolder.Type;

export const TessTidyActionKind = Schema.Literals([
  "trash",
  "move",
  "merge",
  "archive",
  "purge",
  "restore",
]);

/** One reversible tidy step; paths are relative to the home. */
export const TessTidyAction = Schema.Struct({
  id: Schema.String,
  at: Schema.String,
  kind: TessTidyActionKind,
  from: Schema.String,
  to: Schema.NullOr(Schema.String),
  reason: Schema.String,
  of: Schema.NullOr(Schema.String),
  restored: Schema.Boolean,
});
export type TessTidyAction = typeof TessTidyAction.Type;

export const TessHomeStatus = Schema.Struct({
  root: Schema.String,
  created: Schema.Boolean,
  pendingProposals: Schema.Array(Schema.String),
  history: Schema.Array(TessHomeCommit),
  scratch: Schema.Array(TessScratchFolder),
  tidyLog: Schema.Array(TessTidyAction),
});
export type TessHomeStatus = typeof TessHomeStatus.Type;

export const TessTidyRestoreRequest = Schema.Struct({ actionId: Schema.String });
export type TessTidyRestoreRequest = typeof TessTidyRestoreRequest.Type;

export const TESS_HOME_STATUS_PATH = "/api/tess/home";
export const TESS_HOME_TIDY_PATH = "/api/tess/home/tidy";
export const TESS_HOME_RESTORE_PATH = "/api/tess/home/restore";
