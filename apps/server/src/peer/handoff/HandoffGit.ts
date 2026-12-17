import {
  MAX_HANDOFF_SUBAGENT_BRANCHES,
  T3_PROJECT_FILE_NAME,
  VcsProcessTimeoutError,
  type WorktreeSubmodules,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { resolveProjectFileBackedSetting } from "@t3tools/shared/projectSettings";
import { parseT3ProjectFile } from "@t3tools/shared/t3ProjectFile";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { branchNameFromHeadRef } from "../../vcs/gitRefs.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";

/** A bundle larger than one upload can carry is refused; push the branch first. */
export const MAX_HANDOFF_BUNDLE_BYTES = 50 * 1024 * 1024;

const SUBMODULE_CHECKOUT_TIMEOUT_MS = 120_000;
const MAX_SUBMODULE_DEPTH = 16;

const LFS_POINTER_MAX_BYTES = 1024;
// 250 SHA-256 ids are about 16,000 characters, well under Windows' 32,767-character command line.
const LFS_GREP_BATCH = 250;

const NON_INTERACTIVE_ENV: NodeJS.ProcessEnv = {
  GCM_INTERACTIVE: "never",
  GIT_ASKPASS: "",
  GIT_LFS_SKIP_SMUDGE: "1",
  GIT_TERMINAL_PROMPT: "0",
  SSH_ASKPASS: "",
  SSH_ASKPASS_REQUIRE: "never",
};

const isTimeoutError = Schema.is(VcsProcessTimeoutError);

/** The work a thread hands off: its branch tip and the working tree on top of it. */
export interface HandoffPackage {
  /** The git bundle: commits not on any remote, plus the snapshot commit. */
  readonly bundlePath: string;
  readonly bundleBytes: number;
  /** The branch the work is on, or null for a detached checkout. */
  readonly branch: string | null;
  /** The branch tip. The thread's committed work ends here. */
  readonly tip: string;
  /** A commit on top of `tip` holding the working tree, untracked files included. */
  readonly snapshot: string;
  /** The remote commit the bundle builds on, for a peer to fetch when it lacks it. */
  readonly baseRemoteUrl: string | null;
  /** Whether the work holds Git LFS pointers; the files they stand for come from the remote. */
  readonly lfs: boolean;
  /** The other checkouts asked for, in order: what the bundle holds of each. */
  readonly extras: ReadonlyArray<HandoffExtra>;
}

/**
 * Another checkout's work in the same bundle. `commit` is its branch tip, or a commit on top
 * holding its uncommitted work; null when it has nothing the remote or the thread lacks, or
 * `left` says why it stays behind.
 */
export interface HandoffExtra {
  readonly branch: string;
  readonly cwd?: string;
  readonly commit: string | null;
  readonly uncommitted: boolean;
  /** Work outside the main thread's history that the peer can fetch from the remote. */
  readonly pushedCommit?: string;
  readonly separateIndex?: boolean;
  readonly lfs?: boolean;
  readonly left?: string;
}

/** Branches a move makes there for work that came from a subagent's own checkout. */
export const MOVED_BRANCH_PREFIX = "t3code/moved/";

/** `cwd` has no commit to hand off. */
export class HandoffNotARepositoryError extends Schema.TaggedError<HandoffNotARepositoryError>()(
  "HandoffNotARepositoryError",
  { cwd: Schema.String },
) {
  override get message(): string {
    return `${this.cwd} is not a git checkout with a commit.`;
  }
}

/** The unpushed work is more than one upload carries. */
export class HandoffTooLargeError extends Schema.TaggedError<HandoffTooLargeError>()(
  "HandoffTooLargeError",
  { bundleBytes: Schema.Number },
) {
  override get message(): string {
    return `The unpushed work is ${Math.ceil(this.bundleBytes / 1024 / 1024)} MiB, over the ${MAX_HANDOFF_BUNDLE_BYTES / 1024 / 1024} MiB a handoff carries. Push the branch, then hand off again.`;
  }
}

/** The checkout here lacks the commits the bundle builds on, even after fetching. */
export class HandoffMissingBaseError extends Schema.TaggedError<HandoffMissingBaseError>()(
  "HandoffMissingBaseError",
  {},
) {
  override get message(): string {
    return "This checkout lacks the commits the handoff builds on, even after fetching. Push the branch where it came from, then hand off again.";
  }
}

/** A carried subagent branch is checked out in another worktree here, at another commit. */
export class HandoffBranchCheckedOutError extends Schema.TaggedError<HandoffBranchCheckedOutError>()(
  "HandoffBranchCheckedOutError",
  { branch: Schema.String },
) {
  override get message(): string {
    return `${this.branch} is checked out in another worktree here and differs. Switch that checkout off it, then hand off again.`;
  }
}

/** The branch here has commits the handed-off work lacks. */
export class HandoffBranchDivergedError extends Schema.TaggedError<HandoffBranchDivergedError>()(
  "HandoffBranchDivergedError",
  { branch: Schema.String },
) {
  override get message(): string {
    return `${this.branch} here has commits the handed-off work lacks. Reconcile the branches, then hand off again.`;
  }
}

/**
 * A git step failed, or left something other than what the handoff needs.
 * `step` says which; the git failure, when there is one, is the cause.
 */
export class HandoffGitStepError extends Schema.TaggedError<HandoffGitStepError>()(
  "HandoffGitStepError",
  {
    step: Schema.String,
    detail: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail ?? `git ${this.step} failed.`;
  }
}

export type HandoffGitError =
  | HandoffNotARepositoryError
  | HandoffTooLargeError
  | HandoffMissingBaseError
  | HandoffBranchCheckedOutError
  | HandoffBranchDivergedError
  | HandoffGitStepError;

/**
 * Moves a thread's git work as one bundle: commits no remote has, plus a snapshot commit of
 * the working tree. Applying it touches only the checkout it creates, moves an existing
 * branch only forward, and undoes what it did when a step fails.
 */
export class HandoffGit extends Context.Service<
  HandoffGit,
  {
    /** Whether `cwd` is a git checkout with a commit, which `pack` needs. */
    readonly canPack: (cwd: string) => Effect.Effect<boolean>;
    /**
     * Packages `cwd`'s branch and working tree into a bundle in `outDir`. Refuses when a
     * separate repository among `trackedFolders` has uncommitted changes the bundle leaves behind.
     */
    readonly pack: (input: {
      readonly cwd: string;
      readonly handoffId: string;
      readonly outDir: string;
      readonly computeResult?: { readonly previousSnapshot?: string | undefined };
      readonly trackedFolders?: ReadonlyArray<{ readonly path: string; readonly name: string }>;
      /** A new subagent checkout, or a branch carried by a previous move. */
      readonly extras?: ReadonlyArray<Pick<HandoffExtra, "branch" | "cwd">>;
    }) => Effect.Effect<HandoffPackage, HandoffGitError>;
    /**
     * Applies a package in `repoRoot`: a new worktree at `worktreePath` on its
     * branch, with the working tree as it was. Nothing is left behind on failure.
     */
    readonly apply: (input: {
      readonly repoRoot: string;
      readonly worktreePath: string;
      readonly handoffId: string;
      readonly bundlePath: string;
      readonly branch: string | null;
      readonly tip: string;
      readonly snapshot: string;
      /** Project's saved worktreeSubmodules setting; null falls back to repoRoot's HEAD:t3.json. */
      readonly submodules?: WorktreeSubmodules | null | undefined;
      /** True when the move arrived over a non-full-access peer link. */
      readonly fenced?: boolean | undefined;
      /** Commits the bundle also holds, each to become a new branch here. */
      readonly extras?:
        | ReadonlyArray<{ readonly branch: string; readonly commit: string }>
        | undefined;
    }) => Effect.Effect<
      /** `undo` takes the checkout and the branch change back out, for a caller that fails later. */
      { readonly branch: string | null; readonly undo: Effect.Effect<void> },
      HandoffGitError
    >;
    /**
     * Packages exactly one commit (no working-tree snapshot): the commit a
     * compute task forks from. A tip known to origin is a prerequisite so
     * the receiving checkout can reuse it or fetch it before applying.
     */
    readonly packCommit: (input: {
      readonly cwd: string;
      readonly name: string;
      readonly outDir: string;
    }) => Effect.Effect<
      {
        readonly bundlePath: string;
        readonly bundleBytes: number;
        readonly branch: string | null;
        readonly tip: string;
        /** Origin's URL, so a worker with no clone yet can clone it once. */
        readonly baseRemoteUrl: string | null;
      },
      HandoffGitError
    >;
    /**
     * Applies a packCommit bundle in `repoRoot`: a new worktree at
     * `worktreePath` on a new `branch` at `tip`. Nothing is left on failure.
     */
    readonly applyCommit: (input: {
      readonly repoRoot: string;
      readonly worktreePath: string;
      readonly branch: string;
      readonly bundlePath: string;
      readonly tip: string;
      /** Clone source when `repoRoot` has no checkout yet; cloned once, reused after. */
      readonly baseRemoteUrl?: string | null | undefined;
    }) => Effect.Effect<
      { readonly branch: string; readonly undo: Effect.Effect<void> },
      HandoffGitError
    >;
    /**
     * Lands a result bundle on `branch` at `snapshot`: fetches the snapshot
     * (a child of `tip`) and moves the branch only forward to it. Landing
     * the same result again reports `alreadyLanded` and moves nothing.
     */
    readonly landBundle: (input: {
      readonly repoRoot: string;
      readonly bundlePath: string;
      readonly branch: string;
      readonly tip: string;
      readonly snapshot: string;
    }) => Effect.Effect<
      { readonly branch: string; readonly alreadyLanded: boolean; readonly superseded?: boolean },
      HandoffGitError
    >;
    /** `compute/…` branches in `repoRoot` with their creation times (epoch ms). */
    readonly listComputeBranches: (
      repoRoot: string,
    ) => Effect.Effect<
      ReadonlyArray<{ readonly branch: string; readonly createdAtMs: number }>,
      HandoffGitError
    >;
    /**
     * Removes a compute worktree and branch only after re-verifying branch,
     * expected tip/marker, and cleanliness; the ref deletes compare-and-swap.
     * Any doubt fails and deletes nothing. Missing pieces are fine.
     */
    readonly removeComputeWorktree: (input: {
      readonly repoRoot: string;
      readonly worktreePath: string;
      readonly branch: string;
      /** The tip the caller verified; the branch must still be exactly here. */
      readonly expectedTip?: string | undefined;
      /** The marker content (compute id) the worktree must still carry. */
      readonly expectedMarker?: string | undefined;
      /** An acknowledged result may settle while the worker keeps its uncommitted files. */
      readonly deliveredSnapshot?: string;
    }) => Effect.Effect<void | "kept", HandoffGitError>;
  }
>()("t3/peer/handoff/HandoffGit") {}

const IDENTITY = {
  GIT_AUTHOR_NAME: "T3 Code",
  GIT_AUTHOR_EMAIL: "t3code@users.noreply.github.com",
  GIT_COMMITTER_NAME: "T3 Code",
  GIT_COMMITTER_EMAIL: "t3code@users.noreply.github.com",
};

interface SubmoduleDeclaration {
  readonly name: string;
  readonly path: string;
  readonly url: string | null;
  readonly invalidReason?: string;
}

interface PlannedSubmodule {
  readonly name: string;
  readonly path: string;
  readonly sha: string;
  readonly url: string;
  readonly trustedParent: boolean;
}

const CONTROL_CHARS = /[\x00-\x1f\x7f]/;

const isGitMetadataSegment = (segment: string): boolean =>
  segment.replace(/[. ]+$/, "").toLowerCase() === ".git";

const normalizeSubmodulePath = (raw: string): string | null => {
  if (raw === "" || raw.startsWith("/") || raw.includes("\\") || CONTROL_CHARS.test(raw)) {
    return null;
  }
  const segments: Array<string> = [];
  for (const segment of raw.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === ".." || isGitMetadataSegment(segment)) return null;
    segments.push(segment);
  }
  return segments.length === 0 ? null : segments.join("/");
};

const isSafeSubmoduleName = (name: string): boolean =>
  name !== "" &&
  !CONTROL_CHARS.test(name) &&
  !name.includes("\\") &&
  !name.startsWith("/") &&
  !name.endsWith("/") &&
  !name
    .split("/")
    .some(
      (segment) =>
        segment === "" || segment === "." || segment === ".." || isGitMetadataSegment(segment),
    );

const pathsOverlapCaseInsensitive = (a: string, b: string): boolean => {
  const la = a.toLowerCase();
  const lb = b.toLowerCase();
  return la === lb || la.startsWith(`${lb}/`) || lb.startsWith(`${la}/`);
};

const escapesDirectory = (relativePath: string, sep: string, isAbsolute: boolean): boolean =>
  relativePath === "" || relativePath === ".." || relativePath.startsWith(`..${sep}`) || isAbsolute;

const findSubmoduleOverlap = (
  submodules: ReadonlyArray<PlannedSubmodule>,
  parentPrefix: string,
): string | null => {
  const display = (subPath: string) =>
    parentPrefix === "" ? subPath : `${parentPrefix}/${subPath}`;
  for (let i = 0; i < submodules.length; i++) {
    const left = submodules[i]!;
    for (let j = i + 1; j < submodules.length; j++) {
      const right = submodules[j]!;
      if (pathsOverlapCaseInsensitive(left.name, right.name)) {
        return `Submodules ${display(left.path)} and ${display(right.path)} have overlapping Git metadata names (${left.name} and ${right.name}).`;
      }
      if (pathsOverlapCaseInsensitive(left.path, right.path)) {
        return `Submodules ${display(left.path)} and ${display(right.path)} have overlapping checkout paths.`;
      }
    }
  }
  return null;
};

const isSafeSubmoduleUrl = (url: string): boolean =>
  url !== "" && !url.startsWith("-") && !CONTROL_CHARS.test(url);

const isRelativeSubmoduleUrl = (rawUrl: string): boolean =>
  rawUrl.startsWith("./") || rawUrl.startsWith("../");

const resolveRelativeSubmoduleUrl = (
  baseUrl: string | null,
  rawUrl: string,
  pathService: Path.Path,
  repoRoot?: string,
): string | null => {
  if (!isRelativeSubmoduleUrl(rawUrl)) {
    return rawUrl;
  }
  if (baseUrl === null) return null;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(baseUrl)) {
    try {
      const base = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
      return new URL(rawUrl, base).toString();
    } catch {
      return null;
    }
  }
  if (/^[^/\\]+:/.test(baseUrl) && !/^[a-zA-Z]:[/\\]/.test(baseUrl)) {
    const colon = baseUrl.indexOf(":");
    const hostPrefix = baseUrl.slice(0, colon + 1);
    const repoPath = baseUrl.slice(colon + 1);
    const absolute = repoPath.startsWith("/");
    const segments = repoPath.split("/").filter((segment) => segment !== "" && segment !== ".");
    for (const segment of rawUrl.split("/")) {
      if (segment === "" || segment === ".") continue;
      if (segment === "..") {
        if (segments.pop() === undefined && !absolute) return null;
      } else {
        segments.push(segment);
      }
    }
    if (absolute) return `${hostPrefix}/${segments.join("/")}`;
    return segments.length === 0 ? null : `${hostPrefix}${segments.join("/")}`;
  }
  const resolvedBase = repoRoot !== undefined ? pathService.resolve(repoRoot, baseUrl) : baseUrl;
  return pathService.resolve(resolvedBase, rawUrl);
};

const gitSubcommand = (args: ReadonlyArray<string>): string => {
  for (let index = 0; index < args.length; index++) {
    if (args[index] === "-c" || args[index] === "--git-dir") {
      index++;
      continue;
    }
    if (args[index] === "--no-optional-locks") continue;
    return args[index] ?? "git";
  }
  return "git";
};

// If an inherited GIT_CONFIG_COUNT is malformed, gitConfigEnv drops entries; NO_HOOKS_ARGS keeps
// core.hooksPath=/dev/null enforced on argv and dropped submodule URLs fail closed.
const withGitConfigs = (
  baseEnv: NodeJS.ProcessEnv,
  entries: ReadonlyArray<readonly [string, string]>,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  for (const [key, value] of entries) {
    Object.assign(env, VcsProcess.gitConfigEnv({ ...process.env, ...env }, key, value, platform));
  }
  return env;
};

const handoffRef = (handoffId: string, name: string) => `refs/t3code/handoff/${handoffId}/${name}`;

/**
 * The checkout holds what another machine sent, and a repository can keep its hooks in the
 * working tree (a relative `core.hooksPath`), so no hook may run on it.
 */
const NO_HOOKS_ARGS = ["-c", "core.hooksPath=/dev/null", "-c", "submodule.recurse=false"];

const SUBMODULE_PROBE_BRANCH = "t3-handoff-init";

/** Git 2.55+ event-level switches that shut off hooks even from unseen conditional includes. */
const HOOK_EVENT_DISABLES: ReadonlyArray<readonly [string, string]> = [
  ["hook.post-checkout.enabled", "false"],
  ["hook.reference-transaction.enabled", "false"],
  ["hook.post-merge.enabled", "false"],
  ["hook.post-rewrite.enabled", "false"],
  ["hook.post-index-change.enabled", "false"],
];

const make = Effect.gen(function* () {
  const processes = yield* VcsProcess.VcsProcess;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const hostPlatform = yield* HostProcess.Platform;
  // Per-repository claim lock: serializes branch updates and worktree creation per repo,
  // while network submodule clones run outside it on the already-claimed worktree. Each
  // repository's `worktree remove` acts only on its own worktrees, so separate repos never race.
  const repoLocks = yield* KeyedLock.make<string>();

  const git = (
    cwd: string,
    args: ReadonlyArray<string>,
    options: {
      readonly env?: NodeJS.ProcessEnv;
      readonly allowNonZeroExit?: boolean;
      readonly stdin?: string;
      readonly onStdoutChunk?: (chunk: Uint8Array) => void;
      readonly timeoutMs?: number;
      readonly outputMode?: "error" | "truncate";
    } = {},
  ) =>
    processes
      .run({
        operation: "HandoffGit",
        command: "git",
        cwd,
        args,
        timeoutMs: options.timeoutMs ?? 120_000,
        ...(options.env === undefined ? {} : { env: options.env }),
        ...(options.stdin === undefined ? {} : { stdin: options.stdin }),
        ...(options.onStdoutChunk === undefined ? {} : { onStdoutChunk: options.onStdoutChunk }),
        ...(options.outputMode === undefined ? {} : { outputMode: options.outputMode }),
        ...(options.allowNonZeroExit === undefined
          ? {}
          : { allowNonZeroExit: options.allowNonZeroExit }),
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new HandoffGitStepError({
              step: gitSubcommand(args),
              cause,
            }),
        ),
        // The caller sees only the step; git's own reason goes to the log.
        Effect.tapError((error) =>
          Effect.logWarning("handoff-git.step-failed", { step: error.step, cause: error.cause }),
        ),
      );

  const out = (cwd: string, args: ReadonlyArray<string>) =>
    git(cwd, args).pipe(Effect.map((result) => result.stdout.trim()));

  const outPath = (cwd: string, args: ReadonlyArray<string>) =>
    git(cwd, args).pipe(Effect.map((result) => result.stdout.replace(/\r?\n$/, "")));

  const ok = (cwd: string, args: ReadonlyArray<string>) =>
    git(cwd, args, { allowNonZeroExit: true }).pipe(Effect.map((result) => result.exitCode === 0));

  const streamRecords = (
    cwd: string,
    args: ReadonlyArray<string>,
    onRecord: (record: string) => void,
    {
      separator = "\0",
      ...options
    }: {
      readonly separator?: "\n" | "\0";
      readonly env?: NodeJS.ProcessEnv;
      readonly stdin?: string;
      readonly timeoutMs?: number;
      readonly allowNonZeroExit?: boolean;
    } = {},
  ) =>
    Effect.suspend(() => {
      const decoder = new TextDecoder("utf-8");
      let partial = "";
      return git(cwd, args, {
        ...options,
        onStdoutChunk: (chunk) => {
          const text = partial + decoder.decode(chunk, { stream: true });
          const parts = text.split(separator);
          partial = parts.pop() ?? "";
          for (const part of parts) {
            if (part !== "") onRecord(part);
          }
        },
      }).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            const tail = partial + decoder.decode();
            if (tail !== "") onRecord(tail);
          }),
        ),
      );
    });

  const listTreeGitlinks = (repoRoot: string, tree: string) =>
    Effect.suspend(() => {
      const gitlinks = new Map<string, string>();
      return streamRecords(repoRoot, ["ls-tree", "-r", "-z", "--full-tree", tree], (entry) => {
        if (!entry.startsWith("160000 ")) return;
        const tab = entry.indexOf("\t");
        if (tab === -1) return;
        const sha = entry.slice(0, tab).split(" ")[2];
        const entryPath = entry.slice(tab + 1);
        if (sha && entryPath) gitlinks.set(entryPath, sha);
      }).pipe(Effect.as(gitlinks));
    });

  const listIndexGitlinks = (repoRoot: string, env: NodeJS.ProcessEnv) =>
    Effect.suspend(() => {
      const staged = new Map<string, string>();
      const unmerged = new Set<string>();
      const unmergedFiles = new Set<string>();
      let flagged = false;
      return streamRecords(
        repoRoot,
        ["ls-files", "-v", "--stage", "-z", "--full-name"],
        (record) => {
          // A copied index must not let assume-unchanged or skip-worktree hide edits.
          if (record[0] !== "H") flagged = true;
          const entry = record.slice(2);
          const tab = entry.indexOf("\t");
          if (tab === -1) return;
          const header = entry.slice(0, tab).split(" ");
          const sha = header[1];
          const stage = header[2];
          const entryPath = entry.slice(tab + 1);
          if (!sha || !entryPath) return;
          if (header[0] !== "160000") {
            if (stage !== "0") unmergedFiles.add(entryPath);
            return;
          }
          if (stage !== "0") unmerged.add(entryPath);
          else staged.set(entryPath, sha);
        },
        { env },
      ).pipe(
        Effect.map(() => ({
          staged,
          unmerged: [...unmerged].sort(),
          unmergedFiles: [...unmergedFiles].sort(),
          flagged,
        })),
      );
    });

  const readGitmodules = Effect.fn("HandoffGit.readGitmodules")(function* (
    repoRoot: string,
    rev: string,
  ) {
    const entry = yield* git(repoRoot, ["ls-tree", "-z", "--full-tree", rev, "--", ".gitmodules"], {
      outputMode: "error",
    });
    if (entry.stdout === "") {
      return new Map<string, SubmoduleDeclaration>();
    }
    // Reject symlinked or non-blob .gitmodules.
    if (!entry.stdout.startsWith("100644 blob ") && !entry.stdout.startsWith("100755 blob ")) {
      return yield* new HandoffGitStepError({
        step: "config",
        detail: ".gitmodules must be a regular file.",
      });
    }
    const listed = yield* git(
      repoRoot,
      [
        "config",
        "--null",
        "--blob",
        `${rev}:.gitmodules`,
        "--get-regexp",
        "^submodule\\..*\\.(path|url)$",
      ],
      { allowNonZeroExit: true, outputMode: "error" },
    );
    if (listed.exitCode === 1 && listed.stdout === "") {
      return new Map<string, SubmoduleDeclaration>();
    }
    if (listed.exitCode !== 0) {
      return yield* new HandoffGitStepError({
        step: "config",
        detail: "Could not read .gitmodules.",
      });
    }
    const byName = new Map<string, { path?: string; url?: string }>();
    for (const record of listed.stdout.split("\0")) {
      if (record === "") continue;
      const newline = record.indexOf("\n");
      if (newline === -1) continue;
      const match = /^submodule\.(.+)\.(path|url)$/.exec(record.slice(0, newline));
      if (match === null) continue;
      const [, name, field] = match;
      if (name === undefined || field === undefined) continue;
      const current = byName.get(name) ?? {};
      const value = record.slice(newline + 1);
      if (field === "path") current.path = value;
      else current.url = value;
      byName.set(name, current);
    }
    const byPath = new Map<string, SubmoduleDeclaration>();
    for (const [name, entryData] of byName) {
      if (entryData.path === undefined) continue;
      const normalized = normalizeSubmodulePath(entryData.path);
      if (normalized === null) {
        return yield* new HandoffGitStepError({
          step: "config",
          detail: `Submodule ${name} has an invalid path in .gitmodules.`,
        });
      }
      if (byPath.has(normalized)) {
        byPath.set(normalized, {
          name,
          path: normalized,
          url: null,
          invalidReason: `Submodule ${normalized} is declared more than once in .gitmodules.`,
        });
        continue;
      }
      if (!isSafeSubmoduleName(name)) {
        byPath.set(normalized, {
          name,
          path: normalized,
          url: null,
          invalidReason: `Submodule ${normalized} has an invalid name in .gitmodules.`,
        });
        continue;
      }
      if (entryData.url === undefined || !isSafeSubmoduleUrl(entryData.url)) {
        byPath.set(normalized, {
          name,
          path: normalized,
          url: null,
          invalidReason: `Submodule ${normalized} in .gitmodules is missing a valid URL.`,
        });
        continue;
      }
      byPath.set(normalized, { name, path: normalized, url: entryData.url });
    }
    return byPath;
  });

  const requireValidDeclaration = (
    decl: SubmoduleDeclaration,
    displayPath: string,
  ): Effect.Effect<{ readonly name: string; readonly url: string }, HandoffGitStepError> =>
    decl.invalidReason !== undefined || decl.url === null
      ? Effect.fail(
          new HandoffGitStepError({
            step: "submodule",
            detail:
              decl.invalidReason ??
              `Submodule ${displayPath} in .gitmodules is missing a valid URL.`,
          }),
        )
      : Effect.succeed({ name: decl.name, url: decl.url });

  const resolveDeclaredUrl = (
    baseUrl: string | null,
    rawUrl: string,
    displayPath: string,
    repoRoot?: string,
  ): Effect.Effect<string, HandoffGitStepError> => {
    if (isRelativeSubmoduleUrl(rawUrl) && baseUrl === null) {
      return Effect.fail(
        new HandoffGitStepError({
          step: "submodule",
          detail: `Submodule ${displayPath} uses a relative URL, but this repository has no remote configured.`,
        }),
      );
    }
    const resolved = resolveRelativeSubmoduleUrl(baseUrl, rawUrl, path, repoRoot);
    if (resolved === null || !isSafeSubmoduleUrl(resolved)) {
      return Effect.fail(
        new HandoffGitStepError({
          step: "submodule",
          detail: `Submodule ${displayPath} has an invalid URL.`,
        }),
      );
    }
    return Effect.succeed(resolved);
  };

  const readConfiguredHookDisables = Effect.fn("HandoffGit.readConfiguredHookDisables")(function* (
    cwd: string,
    options?: {
      readonly gitDir?: string;
      readonly extraConfig?: ReadonlyArray<readonly [string, string]>;
    },
  ) {
    const listed = yield* git(
      cwd,
      [
        ...(options?.gitDir === undefined ? [] : ["--git-dir", options.gitDir]),
        ...(options?.extraConfig ?? []).flatMap(([key, value]) => ["-c", `${key}=${value}`]),
        "config",
        "--null",
        "--get-regexp",
        "^hook\\..+\\.(command|event|enabled)$",
      ],
      { env: { GIT_CONFIG: undefined }, allowNonZeroExit: true, outputMode: "error" },
    );
    if (listed.exitCode === 1 && listed.stdout === "") {
      return [] as ReadonlyArray<readonly [string, string]>;
    }
    if (listed.exitCode !== 0) {
      return yield* new HandoffGitStepError({
        step: "config",
        detail: "Could not read Git hook configuration.",
      });
    }
    const names = new Set<string>();
    for (const record of listed.stdout.split("\0")) {
      if (record === "") continue;
      const newline = record.indexOf("\n");
      const key = newline === -1 ? record : record.slice(0, newline);
      const match = /^hook\.(.+)\.(command|event|enabled)$/.exec(key);
      if (match === null || match[1] === undefined) {
        return yield* new HandoffGitStepError({
          step: "config",
          detail: "Could not read Git hook configuration.",
        });
      }
      names.add(match[1]);
    }
    return [...names].map((name) => [`hook.${name}.enabled`, "false"] as const);
  });

  // Probe the submodule's future gitdir and remote URL before `clone --no-checkout` so
  // gitdir:/hasconfig: includeIf hooks are suppressed during clone; after clone we re-read
  // the real submodule config (including its actual default branch) before checkout.
  const readSubmoduleHookDisables = Effect.fn("HandoffGit.readSubmoduleHookDisables")(function* (
    parentDir: string,
    parentGitDir: string,
    subName: string,
    subUrl: string,
  ) {
    const segments = ["modules", ...subName.split("/")];
    let probePath = parentGitDir;
    let createdRoot: string | null = null;
    for (const segment of segments) {
      probePath = path.join(probePath, segment);
      if (
        createdRoot === null &&
        !(yield* fileSystem.exists(probePath).pipe(Effect.orElseSucceed(() => true)))
      ) {
        createdRoot = probePath;
      }
    }
    const readFromProbe = readConfiguredHookDisables(parentDir, {
      gitDir: probePath,
      extraConfig: [["remote.origin.url", subUrl]],
    });
    if (createdRoot === null) {
      return yield* readFromProbe;
    }
    const cleanupRoot = createdRoot;
    return yield* Effect.gen(function* () {
      yield* fileSystem
        .makeDirectory(path.join(probePath, "objects"), { recursive: true })
        .pipe(Effect.mapError((cause) => new HandoffGitStepError({ step: "config", cause })));
      yield* fileSystem
        .makeDirectory(path.join(probePath, "refs"), { recursive: true })
        .pipe(Effect.mapError((cause) => new HandoffGitStepError({ step: "config", cause })));
      yield* fileSystem
        .writeFileString(
          path.join(probePath, "HEAD"),
          `ref: refs/heads/${SUBMODULE_PROBE_BRANCH}\n`,
        )
        .pipe(Effect.mapError((cause) => new HandoffGitStepError({ step: "config", cause })));
      return yield* readFromProbe;
    }).pipe(
      Effect.ensuring(
        fileSystem.remove(cleanupRoot, { recursive: true, force: true }).pipe(Effect.ignore),
      ),
    );
  });

  /**
   * The blobs in `tree` that are Git LFS pointers. Pointer files are under 1024 bytes (the
   * spec's limit, and git-lfs's own cutoff), so only blobs that small are read: grepping the
   * whole tree costs seconds of CPU and gigabytes of memory on a repository with large binaries.
   */
  const lfsPointerBlobs = Effect.fn("HandoffGit.lfsPointerBlobs")(function* (
    repoRoot: string,
    tree: string,
  ) {
    const candidates = new Set<string>();
    yield* streamRecords(repoRoot, ["ls-tree", "-r", "-l", "-z", "--full-tree", tree], (entry) => {
      const tab = entry.indexOf("\t");
      if (tab === -1) return;
      const [, type, oid, size] = entry.slice(0, tab).split(/ +/);
      if (type === "blob" && oid !== undefined && Number(size) < LFS_POINTER_MAX_BYTES) {
        candidates.add(oid);
      }
    });
    const blobs = [...candidates];
    const pointers = new Set<string>();
    for (let start = 0; start < blobs.length; start += LFS_GREP_BATCH) {
      const lfs = yield* git(
        repoRoot,
        [
          "grep",
          "--name-only",
          "-z",
          "--all-match",
          "--extended-regexp",
          "-e",
          "^version https://(git-lfs[.]github[.]com|hawser[.]github[.]com)/spec/v1\r?$",
          "-e",
          "^oid sha256:[0-9a-f]{64}\r?$",
          "-e",
          "^size [0-9]+\r?$",
          ...blobs.slice(start, start + LFS_GREP_BATCH),
          "--",
        ],
        { allowNonZeroExit: true },
      );
      if (lfs.exitCode > 1 || lfs.stdoutTruncated) {
        return yield* new HandoffGitStepError({
          step: "grep",
          detail: "The checkout could not be checked for Git LFS files.",
        });
      }
      for (const blob of lfs.stdout.split("\0")) {
        if (blob !== "") pointers.add(blob);
      }
    }
    return pointers;
  });

  /** A submodule is cloned there under its own LFS settings, which a move does not vet. */
  const requireNoLfsPointers = (repoRoot: string, tree: string) =>
    lfsPointerBlobs(repoRoot, tree).pipe(
      Effect.flatMap((pointers) =>
        pointers.size === 0
          ? Effect.void
          : Effect.fail(
              new HandoffGitStepError({
                step: "grep",
                detail: "Thread moves do not support Git LFS files inside submodules.",
              }),
            ),
      ),
    );

  const revList = Effect.fn("HandoffGit.revList")(function* (
    cwd: string,
    args: ReadonlyArray<string>,
    take: (oid: string) => void,
  ) {
    let partial = "";
    yield* git(cwd, ["rev-list", ...args], {
      onStdoutChunk: (chunk) => {
        const lines = (partial + Buffer.from(chunk).toString("ascii")).split("\n");
        partial = lines.pop() ?? "";
        for (const line of lines) take(line.trim());
      },
    });
    if (partial !== "") take(partial.trim());
  });

  const requireLfsOnRemote = Effect.fn("HandoffGit.requireLfsOnRemote")(function* (
    topLevel: string,
    tip: string,
    remote: string | null,
    trees: ReadonlyArray<string>,
    checkout?: { readonly index: string; readonly working: string },
  ) {
    const pointers = new Set<string>();
    for (const tree of new Set(trees)) {
      for (const oid of yield* lfsPointerBlobs(topLevel, tree)) pointers.add(oid);
    }
    if (pointers.size === 0) return false;

    // Pull hydrates the index. An unstaged rename would recreate the old path and leave
    // the new one as a pointer. Compare paths as well as blobs, even for a copy.
    let unstaged = false;
    if (checkout && checkout.index !== checkout.working) {
      let header = true;
      yield* streamRecords(
        topLevel,
        [
          "diff-tree",
          "-r",
          "--raw",
          "--no-abbrev",
          "--no-renames",
          "-z",
          checkout.index,
          checkout.working,
        ],
        (record) => {
          if (header) {
            const [, , before = "", after = ""] = record.split(" ");
            if (before !== after && (pointers.has(before) || pointers.has(after))) unstaged = true;
          }
          header = !header;
        },
      );
    }
    if (remote !== null) {
      const bases: string[] = [];
      let pushed = true;
      yield* revList(topLevel, ["--boundary", tip, "--not", `--remotes=${remote}`], (line) => {
        pushed = false;
        if (line.startsWith("-")) bases.push(line.slice(1));
      });
      if (pushed) bases.push(tip);
      for (const base of bases) {
        if (pointers.size === 0) break;
        yield* streamRecords(
          topLevel,
          ["ls-tree", "-r", "-z", "--full-tree", "--format=%(objectname)", base],
          (blob) => pointers.delete(blob),
        );
      }
      // A restored file can be absent from every boundary tree but still in remote history.
      if (pointers.size > 0) {
        yield* revList(topLevel, ["--objects", "--no-object-names", `--remotes=${remote}`], (oid) =>
          pointers.delete(oid),
        );
      }
    }
    if (pointers.size > 0) {
      return yield* new HandoffGitStepError({
        step: "lfs",
        detail:
          "Git LFS files changed here are not on the remote yet. Commit and push them, then move again.",
      });
    }
    if (unstaged) {
      return yield* new HandoffGitStepError({
        step: "lfs",
        detail:
          "Stage the changes to Git LFS files before moving, so git lfs pull preserves the same files there.",
      });
    }
    return true;
  });

  const hasNonEmptyDirectory = (dir: string) =>
    fileSystem.readDirectory(dir).pipe(
      Effect.map((entries) => entries.length > 0),
      Effect.catch((error) =>
        error.reason._tag === "NotFound" ? Effect.succeed(false) : Effect.succeed(true),
      ),
    );

  const verifyTreeGitlinks: (input: {
    readonly dir: string;
    readonly gitlinks: ReadonlyMap<string, string>;
    readonly declaredByPath: ReadonlyMap<string, SubmoduleDeclaration>;
    readonly tipGitlinks: ReadonlyMap<string, string> | null;
    readonly parentPrefix: string;
    readonly depth: number;
  }) => Effect.Effect<void, HandoffGitError> = Effect.fn("HandoffGit.verifyTreeGitlinks")(
    function* ({ dir, gitlinks, declaredByPath, tipGitlinks, parentPrefix, depth }) {
      for (const [subPath, sha] of gitlinks) {
        const subDir = path.join(dir, ...subPath.split("/"));
        const displayPath = parentPrefix === "" ? subPath : `${parentPrefix}/${subPath}`;
        const hasGit = yield* fileSystem
          .exists(path.join(subDir, ".git"))
          .pipe(Effect.orElseSucceed(() => true));
        const decl = declaredByPath.get(subPath);
        if (decl === undefined) {
          if (hasGit || (tipGitlinks !== null && tipGitlinks.get(subPath) !== sha)) {
            return yield* new HandoffGitStepError({
              step: "submodule",
              detail: `${displayPath} is an embedded git repository without a .gitmodules entry. Remove it or add it as a submodule, then move again.`,
            });
          }
        } else {
          yield* requireValidDeclaration(decl, displayPath);
          if (hasGit) {
            yield* verifyCleanSubmodule(
              subDir,
              displayPath,
              parentPrefix === "" ? sha : null,
              depth,
            );
            continue;
          }
        }
        if (yield* hasNonEmptyDirectory(subDir)) {
          return yield* new HandoffGitStepError({
            step: "status",
            detail: `Submodule ${displayPath} is not initialized but contains files that would be left behind. Remove or move them, then move again.`,
          });
        }
      }
    },
  );

  const verifyCleanSubmodule: (
    dir: string,
    displayPath: string,
    expectedSha: string | null,
    depth: number,
  ) => Effect.Effect<void, HandoffGitError> = Effect.fn("HandoffGit.verifyCleanSubmodule")(
    function* (dir, displayPath, expectedSha, depth) {
      if (depth > MAX_SUBMODULE_DEPTH) {
        return yield* new HandoffGitStepError({
          step: "submodule",
          detail: `Submodule nesting at ${displayPath} is too deep to move.`,
        });
      }
      if (expectedSha !== null) {
        const head = yield* git(dir, ["rev-parse", "--verify", "HEAD"], {
          allowNonZeroExit: true,
        });
        if (head.exitCode !== 0 || head.stdout.trim() !== expectedSha) {
          return yield* new HandoffGitStepError({
            step: "status",
            detail: `Submodule ${displayPath} changed while preparing the move. Try moving again.`,
          });
        }
      }
      yield* requireNoLfsPointers(dir, "HEAD");
      const nestedGitlinks = yield* listTreeGitlinks(dir, "HEAD");
      if (nestedGitlinks.size > 0) {
        const nestedDeclared = yield* readGitmodules(dir, "HEAD");
        yield* verifyTreeGitlinks({
          dir,
          gitlinks: nestedGitlinks,
          declaredByPath: nestedDeclared,
          tipGitlinks: null,
          parentPrefix: displayPath,
          depth: depth + 1,
        });
      }
      const status = yield* git(
        dir,
        [
          "--no-optional-locks",
          "-c",
          // A stash header is not a change in the working tree.
          "status.showStash=false",
          "status",
          "--porcelain=v2",
          "-z",
          "--ignore-submodules=none",
          "--untracked-files=normal",
        ],
        { env: { GIT_OPTIONAL_LOCKS: "0" } },
      );
      if (status.stdout !== "" || status.stdoutTruncated) {
        return yield* new HandoffGitStepError({
          step: "status",
          detail: `Submodule ${displayPath} has uncommitted changes. Commit and push them in the submodule, then move again.`,
        });
      }
      // Require remote-tracking evidence for both full and shallow clones (excluding local
      // tags) so Skip/Top-level moves cannot record a source-only submodule commit.
      const unpushed = yield* git(dir, ["rev-list", "-n", "1", "HEAD", "--not", "--remotes"], {
        allowNonZeroExit: true,
      });
      if (unpushed.exitCode !== 0 || unpushed.stdout.trim() !== "") {
        const headSha = expectedSha ?? (yield* out(dir, ["rev-parse", "--verify", "HEAD"]));
        return yield* new HandoffGitStepError({
          step: "submodule",
          detail: `Submodule ${displayPath} is at commit ${headSha.slice(0, 12)}, which is not on any remote tracking branch. Push the submodule commits (or fetch/unshallow its remote branches), then move again.`,
        });
      }
    },
  );

  const requireCleanTrackedRepository = Effect.fn("HandoffGit.requireCleanTrackedRepository")(
    function* (folder: { readonly path: string; readonly name: string }, packedTopLevel: string) {
      const present = yield* fileSystem
        .exists(folder.path)
        .pipe(Effect.mapError((cause) => new HandoffGitStepError({ step: "status", cause })));
      if (!present) return;
      const topLevel = yield* git(folder.path, ["rev-parse", "--show-toplevel"], {
        allowNonZeroExit: true,
      });
      if (topLevel.exitCode !== 0) return;
      if (topLevel.stdout.replace(/\r?\n$/, "") === packedTopLevel) return;
      const status = yield* git(
        folder.path,
        [
          "--no-optional-locks",
          "-c",
          // A stash header is not a change in the working tree.
          "status.showStash=false",
          "status",
          "--porcelain=v2",
          "-z",
          "--ignore-submodules=none",
          "--untracked-files=normal",
        ],
        { env: { GIT_OPTIONAL_LOCKS: "0" }, outputMode: "truncate" },
      );
      if (status.stdout !== "" || status.stdoutTruncated) {
        return yield* new HandoffGitStepError({
          step: "status",
          detail: `Tracked repository ${folder.name} has uncommitted changes that a move would leave behind. Commit and push them there, then move again.`,
        });
      }
    },
  );

  const noHooksEnvFor = (topLevel: string) =>
    readConfiguredHookDisables(topLevel).pipe(
      Effect.map((disables) =>
        withGitConfigs(
          {},
          [["core.hooksPath", "/dev/null"], ...HOOK_EVENT_DISABLES, ...disables],
          hostPlatform,
        ),
      ),
    );

  /**
   * `topLevel`'s working tree as a commit on top of `tip`, in a private index so the user's
   * staging is untouched. Ignored files stay behind unless the index tracks them.
   */
  const snapshotWorkingTree = Effect.fn("HandoffGit.snapshotWorkingTree")(function* (input: {
    readonly topLevel: string;
    readonly tip: string;
    readonly indexPath: string;
    readonly message: string;
    readonly extra?: boolean;
    readonly computeResult?: { readonly previousSnapshot?: string | undefined } | undefined;
    readonly env: NodeJS.ProcessEnv;
  }) {
    const { topLevel, tip, indexPath } = input;
    const forceAddedPathsFile = `${indexPath}-force-added`;
    return yield* Effect.gen(function* () {
      const env = { ...input.env, GIT_INDEX_FILE: indexPath, ...IDENTITY };
      const tipTree = yield* out(topLevel, ["rev-parse", `${tip}^{tree}`]);
      const userIndex = yield* outPath(topLevel, [
        "rev-parse",
        "--path-format=absolute",
        "--git-path",
        "index",
      ]);
      let indexTree = tipTree;
      const stat = yield* fileSystem.stat(userIndex).pipe(
        Effect.catchIf(
          (error) => error.reason._tag === "NotFound",
          () => Effect.undefined,
        ),
        Effect.mapError((cause) => new HandoffGitStepError({ step: "index", cause })),
      );
      yield* (
        stat
          ? fileSystem.copyFile(userIndex, indexPath)
          : fileSystem.remove(indexPath, { force: true })
      ).pipe(Effect.mapError((cause) => new HandoffGitStepError({ step: "index", cause })));
      // Exclude the worker's marker from the saved index and from the working
      // tree after read-tree restores anything committed by a blanket git add.
      const excludeMarker = git(
        topLevel,
        [...NO_HOOKS_ARGS, "update-index", "--force-remove", "--", ".tess-compute-worktree"],
        { env },
      );
      if (input.computeResult && stat) yield* excludeMarker;
      const indexGitlinks = yield* listIndexGitlinks(topLevel, env);
      if (indexGitlinks.unmerged.length > 0) {
        return yield* new HandoffGitStepError({
          step: "status",
          detail: `Submodule ${indexGitlinks.unmerged.join(", ")} has merge conflicts. Resolve them, then move again.`,
        });
      }
      if (indexGitlinks.unmergedFiles.length > 0) {
        return yield* new HandoffGitStepError({
          step: "status",
          detail: `Resolve the merge conflicts in ${indexGitlinks.unmergedFiles.join(", ")}, then move again.`,
        });
      }
      const forceAdded: Array<string> = [];
      yield* streamRecords(
        topLevel,
        ["ls-files", "-z", "--cached", "--ignored", "--exclude-standard", "--full-name"],
        (entry) => forceAdded.push(entry),
        { env },
      );
      if (stat) {
        const written = yield* git(topLevel, [...NO_HOOKS_ARGS, "write-tree"], {
          env,
          allowNonZeroExit: true,
        });
        if (written.exitCode === 0) indexTree = written.stdout.trim();
        else if (input.extra)
          return yield* new HandoffGitStepError({
            step: "write-tree",
            detail: "Its staged changes could not be read.",
          });
      }
      const mtime = stat && Option.getOrUndefined(stat.mtime);
      if (mtime && !indexGitlinks.flagged) {
        // Keep unchanged entries' stat cache so add need not clean every large LFS asset.
        // Preserve Git's racy-file check even if copying or read-tree advanced the timestamp.
        yield* git(topLevel, [...NO_HOOKS_ARGS, "read-tree", "--reset", tip], { env });
        const seconds = (mtime.getTime() - 1) / 1000;
        yield* fileSystem
          .utimes(indexPath, seconds, seconds)
          .pipe(Effect.mapError((cause) => new HandoffGitStepError({ step: "index", cause })));
      } else {
        yield* git(topLevel, [...NO_HOOKS_ARGS, "read-tree", tip], { env });
      }
      // `:/` is the whole working tree, wherever in it the thread's checkout sits.
      yield* git(
        topLevel,
        [
          ...NO_HOOKS_ARGS,
          "add",
          "--all",
          "--",
          ":/",
          ...(input.computeResult ? [":(top,exclude,literal).tess-compute-worktree"] : []),
        ],
        { env },
      );
      // `add --all` skips ignored paths that HEAD lacks, even when the user force-added them.
      // A directory now at a force-added path would pull in every ignored file beneath it.
      const onDisk = yield* Effect.filter(forceAdded, (entry) =>
        fileSystem.stat(path.join(topLevel, entry)).pipe(
          Effect.map((info) => info.type !== "Directory"),
          Effect.orElseSucceed(() => false),
        ),
      );
      if (onDisk.length > 0) {
        yield* fileSystem
          .writeFileString(forceAddedPathsFile, `${onDisk.join("\0")}\0`)
          .pipe(Effect.mapError((cause) => new HandoffGitStepError({ step: "add", cause })));
        yield* git(
          topLevel,
          [
            ...NO_HOOKS_ARGS,
            "add",
            "--force",
            `--pathspec-from-file=${forceAddedPathsFile}`,
            "--pathspec-file-nul",
          ],
          { env: { ...env, GIT_LITERAL_PATHSPECS: "1" } },
        );
      }
      if (input.computeResult) yield* excludeMarker;
      const tree = (yield* git(topLevel, [...NO_HOOKS_ARGS, "write-tree"], { env })).stdout.trim();
      const snapshotGitlinks = yield* listTreeGitlinks(topLevel, tree);
      const tipGitlinks =
        snapshotGitlinks.size > 0 || indexGitlinks.staged.size > 0
          ? yield* listTreeGitlinks(topLevel, tip)
          : new Map<string, string>();
      // Three-way check: reject staged gitlink changes (including removals) that the working-tree
      // snapshot did not capture, while keeping ordinary unstaged pin bumps and deletions allowed.
      const allGitlinkPaths = new Set([
        ...tipGitlinks.keys(),
        ...indexGitlinks.staged.keys(),
        ...snapshotGitlinks.keys(),
      ]);
      for (const subPath of allGitlinkPaths) {
        const tipSha = tipGitlinks.get(subPath);
        const stagedSha = indexGitlinks.staged.get(subPath);
        const snapshotSha = snapshotGitlinks.get(subPath);
        if (stagedSha !== tipSha && stagedSha !== snapshotSha) {
          if (stagedSha === undefined) {
            return yield* new HandoffGitStepError({
              step: "status",
              detail: `Submodule ${subPath} is staged for removal while its directory remains. Remove the directory or commit the removal, then move again.`,
            });
          }
          return yield* new HandoffGitStepError({
            step: "status",
            detail: `Submodule ${subPath} has a staged commit change that differs from its working tree. Commit it or update the submodule checkout, then move again.`,
          });
        }
      }
      if (snapshotGitlinks.size > 0) {
        const declaredByPath = yield* readGitmodules(topLevel, tree);
        yield* verifyTreeGitlinks({
          dir: topLevel,
          gitlinks: snapshotGitlinks,
          declaredByPath,
          tipGitlinks,
          parentPrefix: "",
          depth: 0,
        });
      }
      const commitTree = (treeId: string, parent: string, message: string, previous?: string) =>
        git(
          topLevel,
          [
            ...NO_HOOKS_ARGS,
            "commit-tree",
            treeId,
            "-p",
            parent,
            ...(previous && previous !== parent ? ["-p", previous] : []),
            "-m",
            message,
          ],
          {
            env,
          },
        ).pipe(Effect.map((result) => result.stdout.trim()));
      // The main checkout restores its index separately. On a branch, a distinct staged
      // version lives in the commit immediately before the working tree.
      const staged =
        indexTree === tipTree || (input.extra && indexTree === tree)
          ? null
          : yield* commitTree(indexTree, tip, "Tess handoff index");
      const uncommitted = tree !== tipTree || staged !== null;
      const snapshot =
        input.extra && !uncommitted
          ? tip
          : yield* commitTree(
              tree,
              input.extra ? (staged ?? tip) : tip,
              input.message,
              input.computeResult?.previousSnapshot,
            );
      return { snapshot, staged, uncommitted, tipTree, indexTree, tree };
    }).pipe(
      Effect.ensuring(
        Effect.forEach([indexPath, `${indexPath}.lock`, forceAddedPathsFile], (file) =>
          fileSystem.remove(file, { force: true }).pipe(Effect.ignore),
        ),
      ),
    );
  });

  const commonDirOf = (topLevel: string) =>
    outPath(topLevel, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);

  /** What another checkout adds to the bundle: nothing when the remote or the thread has it. */
  const packExtra = Effect.fn("HandoffGit.packExtra")(function* (
    main: {
      readonly topLevel: string;
      readonly repository: string;
      readonly snapshot: string;
      readonly remote: string | null;
    },
    extra: Pick<HandoffExtra, "branch" | "cwd">,
    indexName: string,
  ) {
    const nothing: HandoffExtra = { ...extra, commit: null, uncommitted: false };
    const { cwd, branch } = extra;
    if (cwd === undefined) {
      const ref = `refs/heads/${branch}`;
      const found = yield* git(main.topLevel, ["rev-parse", "--verify", "--quiet", ref], {
        allowNonZeroExit: true,
      });
      if (found.exitCode !== 0) return { ...nothing, left: "The branch no longer exists here." };
      const commit = found.stdout.trim();
      const lfs = yield* requireLfsOnRemote(main.topLevel, commit, main.remote, [commit]);
      return { ...nothing, commit, lfs };
    }
    if (
      !(yield* fileSystem.exists(cwd).pipe(Effect.orElseSucceed(() => false))) ||
      !(yield* ok(cwd, ["rev-parse", "--verify", "HEAD"]))
    ) {
      return { ...nothing, left: "The checkout is no longer available." };
    }
    const topLevel = yield* outPath(cwd, ["rev-parse", "--show-toplevel"]);
    if (topLevel === main.topLevel) return nothing;
    if ((yield* commonDirOf(topLevel)) !== main.repository) {
      return { ...nothing, left: "It is a checkout of another repository." };
    }
    const tip = yield* out(topLevel, ["rev-parse", "HEAD"]);
    const gitDir = yield* outPath(topLevel, ["rev-parse", "--path-format=absolute", "--git-dir"]);
    const taken = yield* snapshotWorkingTree({
      topLevel,
      tip,
      indexPath: path.join(gitDir, `t3-handoff-index-${indexName}`),
      message: "Uncommitted work when its thread moved",
      extra: true,
      env: yield* noHooksEnvFor(topLevel),
    });
    const commit = taken.snapshot;
    if (!taken.uncommitted) {
      if (yield* ok(main.topLevel, ["merge-base", "--is-ancestor", commit, main.snapshot])) {
        return nothing;
      }
      if (main.remote !== null) {
        const unpushed = yield* out(main.topLevel, [
          "rev-list",
          "-n",
          "1",
          commit,
          "--not",
          `--remotes=${main.remote}`,
        ]);
        if (unpushed === "") return { ...nothing, pushedCommit: commit };
      }
    }
    const lfs = yield* requireLfsOnRemote(topLevel, tip, main.remote, [
      taken.tipTree,
      taken.indexTree,
      taken.tree,
    ]);
    return {
      ...extra,
      commit,
      lfs,
      uncommitted: taken.uncommitted,
      separateIndex: taken.staged !== null,
    };
  });

  const canPack: HandoffGit["Service"]["canPack"] = (cwd) =>
    ok(cwd, ["rev-parse", "--verify", "HEAD"]).pipe(Effect.orElseSucceed(() => false));

  const pack: HandoffGit["Service"]["pack"] = Effect.fn("HandoffGit.pack")(function* (input) {
    if (!(yield* canPack(input.cwd))) {
      return yield* new HandoffNotARepositoryError({ cwd: input.cwd });
    }
    // Resolve the repository root first so every whole-tree check covers sibling directories too.
    const topLevel = yield* outPath(input.cwd, ["rev-parse", "--show-toplevel"]);
    const tip = yield* out(topLevel, ["rev-parse", "HEAD"]);
    for (const folder of input.trackedFolders ?? []) {
      yield* requireCleanTrackedRepository(folder, topLevel);
    }
    const branchName = yield* git(topLevel, ["symbolic-ref", "--quiet", "HEAD"], {
      allowNonZeroExit: true,
    });
    const branch = branchName.exitCode === 0 ? branchNameFromHeadRef(branchName.stdout) : null;
    const gitDir = yield* outPath(topLevel, ["rev-parse", "--path-format=absolute", "--git-dir"]);
    const packNoHooksEnv = yield* noHooksEnvFor(topLevel);
    const indexPath = path.join(gitDir, `t3-handoff-index-${input.handoffId}`);
    const { snapshot, staged, indexTree, tree, tipTree } = yield* snapshotWorkingTree({
      topLevel,
      tip,
      indexPath,
      message: `Tess handoff ${input.handoffId}`,
      env: packNoHooksEnv,
      computeResult: input.computeResult,
    });
    // `origin` first: the peer most likely has it. The branch's own remote covers a clone without one.
    const baseRemote = yield* readFirstRemote(topLevel, [
      "origin",
      yield* readConfiguredRemote(topLevel, branch),
    ]);
    const remote = baseRemote?.name ?? null;
    const lfs = yield* requireLfsOnRemote(topLevel, tip, remote, [tipTree, indexTree, tree], {
      index: indexTree,
      working: tree,
    });
    const repository = yield* commonDirOf(topLevel);
    // One that cannot travel stays behind with its reason; the thread still moves.
    const asked: HandoffExtra[] = [];
    // Leave room for git commit-tree's -p arguments on Windows with SHA-256 repositories.
    const limit =
      hostPlatform === "win32" && tip.length === 64 ? 450 : MAX_HANDOFF_SUBAGENT_BRANCHES;
    let carried = 0;
    for (const extra of input.extras ?? []) {
      if (carried >= limit) {
        asked.push({
          ...extra,
          commit: null,
          uncommitted: false,
          left: `A move carries at most ${limit} subagent branches.`,
        });
        continue;
      }
      const packed = yield* packExtra(
        { topLevel, repository, snapshot, remote },
        extra,
        `${input.handoffId}-${asked.length}`,
      ).pipe(
        Effect.catch((error) =>
          Effect.succeed<HandoffExtra>({
            ...extra,
            commit: null,
            uncommitted: false,
            left: error.message.slice(0, 512),
          }),
        ),
      );
      if (packed.commit !== null) carried++;
      asked.push(packed);
    }
    const bundlePath = path.join(input.outDir, `${input.handoffId}.bundle`);
    const bundle = Effect.fn("HandoffGit.bundle")(function* (extras: ReadonlyArray<HandoffExtra>) {
      const refs = [
        { ref: handoffRef(input.handoffId, "snapshot"), commit: snapshot },
        ...(staged === null ? [] : [{ ref: handoffRef(input.handoffId, "index"), commit: staged }]),
      ];
      // A single temporary commit keeps every branch tip reachable, including tips that
      // git bundle would otherwise omit because they have since been pushed.
      const parents = new Set(extras.flatMap(({ commit }) => (commit === null ? [] : [commit])));
      if (parents.size > 0) {
        const held = yield* git(
          topLevel,
          [
            ...NO_HOOKS_ARGS,
            "commit-tree",
            tree,
            ...[...parents].flatMap((id) => ["-p", id]),
            "-m",
            `Tess handoff branches ${input.handoffId}`,
          ],
          { env: { ...packNoHooksEnv, ...IDENTITY } },
        );
        refs.push({ ref: handoffRef(input.handoffId, "branches"), commit: held.stdout.trim() });
      }
      yield* Effect.forEach(
        refs,
        ({ ref, commit }) =>
          git(topLevel, [...NO_HOOKS_ARGS, "update-ref", ref, commit], { env: packNoHooksEnv }),
        { discard: true },
      ).pipe(
        Effect.andThen(
          // Only what the base remote lacks: the peer fetches the rest from it.
          git(topLevel, [
            "bundle",
            "create",
            bundlePath,
            ...refs.map(({ ref }) => ref),
            ...(remote === null ? [] : ["--not", `--remotes=${remote}`]),
          ]),
        ),
        Effect.ensuring(
          Effect.forEach(
            refs,
            ({ ref }) =>
              git(topLevel, [...NO_HOOKS_ARGS, "update-ref", "-d", ref], {
                env: packNoHooksEnv,
              }).pipe(Effect.ignore),
            { discard: true },
          ),
        ),
      );
      return Number(
        (yield* fileSystem.stat(bundlePath).pipe(
          Effect.mapError(
            (cause) =>
              new HandoffGitStepError({
                step: "bundle",
                detail: "The bundle was not written.",
                cause,
              }),
          ),
        )).size,
      );
    });
    let extras = asked;
    let bundleBytes = yield* bundle(extras);
    // The thread's own work moves even when the subagents' work does not fit beside it.
    if (bundleBytes > MAX_HANDOFF_BUNDLE_BYTES && extras.some((extra) => extra.commit !== null)) {
      extras = extras.map((extra) =>
        extra.commit === null
          ? extra
          : {
              ...extra,
              commit: null,
              uncommitted: false,
              lfs: false,
              left: "It did not fit in the move beside the thread's own work.",
            },
      );
      bundleBytes = yield* bundle(extras);
    }
    if (bundleBytes > MAX_HANDOFF_BUNDLE_BYTES) {
      yield* fileSystem.remove(bundlePath, { force: true }).pipe(Effect.ignore);
      return yield* new HandoffTooLargeError({ bundleBytes });
    }
    return {
      bundlePath,
      bundleBytes,
      branch,
      tip,
      snapshot,
      baseRemoteUrl: baseRemote?.url ?? null,
      lfs,
      extras,
    };
  });

  const readRemoteUrl = Effect.fn("HandoffGit.readRemoteUrl")(function* (
    repoRoot: string,
    name: string,
  ) {
    const remoteUrl = yield* git(repoRoot, ["remote", "get-url", name], {
      allowNonZeroExit: true,
    });
    return remoteUrl.exitCode === 0 && remoteUrl.stdout.trim() !== ""
      ? remoteUrl.stdout.trim()
      : null;
  });

  const readConfiguredRemote = Effect.fn("HandoffGit.readConfiguredRemote")(function* (
    repoRoot: string,
    branch: string | null,
  ) {
    if (branch === null) return null;
    const configured = yield* git(repoRoot, ["config", "--get", `branch.${branch}.remote`], {
      allowNonZeroExit: true,
    });
    const name = configured.exitCode === 0 ? configured.stdout.trim() : "";
    return name === "" ? null : name;
  });

  const readFirstRemote = Effect.fn("HandoffGit.readFirstRemote")(function* (
    repoRoot: string,
    names: ReadonlyArray<string | null>,
  ) {
    for (const name of names) {
      if (name === null) continue;
      const url = yield* readRemoteUrl(repoRoot, name);
      if (url !== null) return { name, url };
    }
    return null;
  });

  /** The branch's upstream remote, else `origin`. */
  const readBaseRemoteUrl = Effect.fn("HandoffGit.readBaseRemoteUrl")(function* (
    repoRoot: string,
    branch: string | null,
  ) {
    const remote = yield* readFirstRemote(repoRoot, [
      yield* readConfiguredRemote(repoRoot, branch),
      "origin",
    ]);
    return remote?.url ?? null;
  });

  const resolveDestinationSubmoduleMode = Effect.fn("HandoffGit.resolveDestinationSubmoduleMode")(
    function* (repoRoot: string, savedSetting: WorktreeSubmodules | null | undefined) {
      const projectFile =
        savedSetting != null
          ? null
          : // Read repoRoot's own HEAD so incoming bundle content cannot override destination policy.
            yield* git(repoRoot, ["show", `HEAD:${T3_PROJECT_FILE_NAME}`], {
              allowNonZeroExit: true,
            }).pipe(
              Effect.map((result) =>
                result.exitCode === 0 && !result.stdoutTruncated
                  ? parseT3ProjectFile(result.stdout)
                  : null,
              ),
              Effect.orElseSucceed(() => null),
            );
      return resolveProjectFileBackedSetting(
        "worktreeSubmodules",
        savedSetting ?? null,
        projectFile,
      ).value;
    },
  );

  const lstatIfExists = (targetPath: string) =>
    fileSystem.lstat(targetPath).pipe(
      Effect.map((info) => info as FileSystem.File.Info | null),
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(null),
      ),
      Effect.mapError((cause) => new HandoffGitStepError({ step: "submodule", cause })),
    );

  // Mirror Git's submodule checkout and metadata path guards before probing or cloning:
  // reject symlinks anywhere in the checkout or metadata paths, non-empty checkout targets,
  // and metadata paths that collide with or sit inside another submodule's Git directory.
  const validateSubmoduleCheckoutPaths = Effect.fn("HandoffGit.validateSubmoduleCheckoutPaths")(
    function* (
      parentDir: string,
      parentGitDir: string,
      sub: PlannedSubmodule,
      displayPath: string,
    ) {
      const parentReal = yield* fileSystem
        .realPath(parentDir)
        .pipe(Effect.mapError((cause) => new HandoffGitStepError({ step: "submodule", cause })));
      let checkoutCursor = parentDir;
      let checkoutExists = true;
      for (const segment of sub.path.split("/")) {
        checkoutCursor = path.join(checkoutCursor, segment);
        const info = yield* lstatIfExists(checkoutCursor);
        if (info === null) {
          checkoutExists = false;
          break;
        }
        if (info.type !== "Directory") {
          return yield* new HandoffGitStepError({
            step: "submodule",
            detail: `Submodule ${displayPath} has an unsafe checkout path.`,
          });
        }
      }
      if (checkoutExists) {
        const subReal = yield* fileSystem
          .realPath(checkoutCursor)
          .pipe(Effect.mapError((cause) => new HandoffGitStepError({ step: "submodule", cause })));
        const relativeSub = path.relative(parentReal, subReal);
        if (escapesDirectory(relativeSub, path.sep, path.isAbsolute(relativeSub))) {
          return yield* new HandoffGitStepError({
            step: "submodule",
            detail: `Submodule ${displayPath} resolves outside the worktree.`,
          });
        }
        const entries = yield* fileSystem
          .readDirectory(checkoutCursor)
          .pipe(Effect.mapError((cause) => new HandoffGitStepError({ step: "submodule", cause })));
        if (entries.length > 0) {
          return yield* new HandoffGitStepError({
            step: "submodule",
            detail: `Submodule ${displayPath} checkout directory is not empty.`,
          });
        }
      }

      const gitDirReal = yield* fileSystem
        .realPath(parentGitDir)
        .pipe(Effect.mapError((cause) => new HandoffGitStepError({ step: "submodule", cause })));
      const metaSegments = ["modules", ...sub.name.split("/")];
      let metaCursor = parentGitDir;
      for (let index = 0; index < metaSegments.length; index++) {
        metaCursor = path.join(metaCursor, metaSegments[index]!);
        const info = yield* lstatIfExists(metaCursor);
        if (info === null) break;
        if (info.type !== "Directory") {
          return yield* new HandoffGitStepError({
            step: "submodule",
            detail: `Submodule ${displayPath} has an unsafe Git metadata path.`,
          });
        }
        if (index === metaSegments.length - 1) {
          return yield* new HandoffGitStepError({
            step: "submodule",
            detail: `Submodule ${displayPath} metadata path overlaps another submodule.`,
          });
        }
        // Reject placing a submodule gitdir inside an existing submodule's metadata directory
        // using Git's gitdir signature (HEAD file plus commondir file or objects+refs dirs) so
        // sibling names like `deps/objects` and `deps/library` are allowed.
        if (index > 0) {
          const headInfo = yield* lstatIfExists(path.join(metaCursor, "HEAD"));
          if (headInfo?.type === "File") {
            const commondirInfo = yield* lstatIfExists(path.join(metaCursor, "commondir"));
            const objectsInfo = yield* lstatIfExists(path.join(metaCursor, "objects"));
            const refsInfo = yield* lstatIfExists(path.join(metaCursor, "refs"));
            if (
              commondirInfo?.type === "File" ||
              (objectsInfo?.type === "Directory" && refsInfo?.type === "Directory")
            ) {
              return yield* new HandoffGitStepError({
                step: "submodule",
                detail: `Submodule ${displayPath} metadata path sits inside another submodule's Git directory.`,
              });
            }
          }
        }
        const metaReal = yield* fileSystem
          .realPath(metaCursor)
          .pipe(Effect.mapError((cause) => new HandoffGitStepError({ step: "submodule", cause })));
        const relativeMeta = path.relative(gitDirReal, metaReal);
        if (escapesDirectory(relativeMeta, path.sep, path.isAbsolute(relativeMeta))) {
          return yield* new HandoffGitStepError({
            step: "submodule",
            detail: `Submodule ${displayPath} metadata path resolves outside the Git directory.`,
          });
        }
      }
    },
  );

  const checkOutAndVerifySubmodules: (
    parentDir: string,
    submodules: ReadonlyArray<PlannedSubmodule>,
    mode: Exclude<WorktreeSubmodules, "none">,
    fenced: boolean,
    deadlineMs: number,
    hookDisables: ReadonlyArray<readonly [string, string]>,
    parentPrefix: string,
    depth: number,
  ) => Effect.Effect<void, HandoffGitError> = Effect.fn("HandoffGit.checkOutAndVerifySubmodules")(
    function* (parentDir, submodules, mode, fenced, deadlineMs, hookDisables, parentPrefix, depth) {
      if (depth > MAX_SUBMODULE_DEPTH) {
        return yield* new HandoffGitStepError({
          step: "submodule",
          detail: `Submodule nesting at ${parentPrefix} is too deep to check out.`,
        });
      }
      const overlap = findSubmoduleOverlap(submodules, parentPrefix);
      if (overlap !== null) {
        return yield* new HandoffGitStepError({ step: "submodule", detail: overlap });
      }
      const parentGitDir = yield* outPath(parentDir, [
        "rev-parse",
        "--path-format=absolute",
        "--git-dir",
      ]);
      for (const sub of submodules) {
        const displayPath = parentPrefix === "" ? sub.path : `${parentPrefix}/${sub.path}`;
        const timeoutFailure = (cause?: unknown) =>
          new HandoffGitStepError({
            step: "submodule",
            detail: `Checking out submodule ${displayPath} took too long. Check network speed or repository access on this machine, then move again.`,
            ...(cause === undefined ? {} : { cause }),
          });
        const remainingTimeout = Effect.gen(function* () {
          const ms = deadlineMs - (yield* Clock.currentTimeMillis);
          if (ms <= 0) return yield* timeoutFailure();
          return ms;
        });
        const failCheckout = (cause?: unknown) =>
          isTimeoutError(cause)
            ? timeoutFailure(cause)
            : new HandoffGitStepError({
                step: "submodule",
                detail: `Submodule ${displayPath} at commit ${sub.sha.slice(0, 12)} could not be checked out here. Push the submodule commits and check repository access on this machine, then move again.`,
                ...(cause === undefined ? {} : { cause }),
              });

        yield* validateSubmoduleCheckoutPaths(parentDir, parentGitDir, sub, displayPath);
        const subDir = path.join(parentDir, ...sub.path.split("/"));
        const modDir = path.join(parentGitDir, "modules", ...sub.name.split("/"));
        // Clone with `--no-checkout` and `--template=` into the worktree's own modules directory
        // so repoRoot/.git/config stays untouched and template hooks/config are skipped, then
        // read the actual submodule config (including its default branch) before checkout.
        const preSubHookDisables = Array.from(
          new Map([
            ...HOOK_EVENT_DISABLES,
            ...hookDisables,
            ...(yield* readSubmoduleHookDisables(parentDir, parentGitDir, sub.name, sub.url)),
          ]).entries(),
        );
        const cloneEnv = withGitConfigs(
          { ...NON_INTERACTIVE_ENV, GIT_PROTOCOL_FROM_USER: "0" },
          [
            ["core.hooksPath", "/dev/null"],
            ...preSubHookDisables,
            ["protocol.ext.allow", "never"],
            ["submodule.recurse", "false"],
            ["init.defaultBranch", SUBMODULE_PROBE_BRANCH],
            ["init.templateDir", ""],
          ],
          hostPlatform,
        );
        yield* fileSystem
          .makeDirectory(path.dirname(modDir), { recursive: true })
          .pipe(Effect.mapError((cause) => failCheckout(cause)));
        yield* git(
          parentDir,
          [
            ...NO_HOOKS_ARGS,
            "-c",
            `init.defaultBranch=${SUBMODULE_PROBE_BRANCH}`,
            "clone",
            "--quiet",
            "--no-checkout",
            "--template=",
            "--separate-git-dir",
            modDir,
            "--",
            sub.url,
            subDir,
          ],
          { env: cloneEnv, timeoutMs: yield* remainingTimeout },
        ).pipe(Effect.mapError((error) => failCheckout(error.cause ?? error)));

        const hasGit = yield* fileSystem
          .exists(path.join(subDir, ".git"))
          .pipe(Effect.orElseSucceed(() => false));
        if (!hasGit) return yield* failCheckout();

        const subHookDisables = Array.from(
          new Map([
            ...preSubHookDisables,
            ...(yield* readConfiguredHookDisables(subDir)),
          ]).entries(),
        );
        const subEnv = withGitConfigs(
          { ...NON_INTERACTIVE_ENV, GIT_PROTOCOL_FROM_USER: "0" },
          [
            ["core.hooksPath", "/dev/null"],
            ...subHookDisables,
            ["protocol.ext.allow", "never"],
            ["submodule.recurse", "false"],
          ],
          hostPlatform,
        );
        if (!(yield* ok(subDir, ["cat-file", "-e", `${sub.sha}^{commit}`]))) {
          yield* git(
            subDir,
            [...NO_HOOKS_ARGS, "fetch", "--quiet", "--no-tags", "origin", sub.sha],
            {
              env: subEnv,
              timeoutMs: yield* remainingTimeout,
            },
          ).pipe(Effect.mapError((error) => failCheckout(error.cause ?? error)));
          if (!(yield* ok(subDir, ["cat-file", "-e", `${sub.sha}^{commit}`]))) {
            return yield* failCheckout();
          }
        }
        // Reject LFS pointers before checkout so Git LFS smudge filters cannot contact an
        // untrusted `.lfsconfig` URL during checkout.
        yield* requireNoLfsPointers(subDir, sub.sha);
        yield* git(
          subDir,
          [...NO_HOOKS_ARGS, "checkout", "--quiet", "--detach", "--force", sub.sha],
          { env: subEnv, timeoutMs: yield* remainingTimeout },
        ).pipe(Effect.mapError((error) => failCheckout(error.cause ?? error)));

        const checkedHead = yield* git(subDir, ["rev-parse", "--verify", "HEAD"], {
          allowNonZeroExit: true,
        });
        if (checkedHead.exitCode !== 0 || checkedHead.stdout.trim() !== sub.sha) {
          return yield* failCheckout();
        }
        const indexRel = yield* git(subDir, ["rev-parse", "--git-path", "index"], {
          allowNonZeroExit: true,
        });
        const indexPathRel = indexRel.stdout.replace(/\r?\n$/, "");
        if (indexRel.exitCode !== 0 || indexPathRel === "") {
          return yield* failCheckout();
        }
        const hasIndex = yield* fileSystem
          .exists(path.resolve(subDir, indexPathRel))
          .pipe(Effect.orElseSucceed(() => false));
        if (!hasIndex) return yield* failCheckout();

        const subStatus = yield* git(
          subDir,
          [
            "--no-optional-locks",
            "-c",
            "status.showStash=false",
            "status",
            "--porcelain=v2",
            "-z",
            "--ignore-submodules=all",
            "--untracked-files=no",
          ],
          { allowNonZeroExit: true, env: { GIT_OPTIONAL_LOCKS: "0" } },
        );
        if (subStatus.exitCode !== 0 || subStatus.stdout !== "" || subStatus.stdoutTruncated) {
          return yield* failCheckout();
        }

        if (mode === "recursive") {
          const nestedGitlinks = yield* listTreeGitlinks(subDir, "HEAD");
          if (nestedGitlinks.size === 0) continue;
          const nestedDeclared = yield* readGitmodules(subDir, "HEAD");
          const nestedPlanned: Array<PlannedSubmodule> = [];
          for (const [nestedPath, nestedSha] of nestedGitlinks) {
            const decl = nestedDeclared.get(nestedPath);
            if (decl === undefined) continue;
            const nestedDisplay = `${displayPath}/${nestedPath}`;
            if (fenced && !sub.trustedParent) {
              return yield* new HandoffGitStepError({
                step: "submodule",
                detail: `Submodule ${nestedDisplay} comes from a changed submodule commit, which requires a full-access link.`,
              });
            }
            const valid = yield* requireValidDeclaration(decl, nestedDisplay);
            const nestedUrl = yield* resolveDeclaredUrl(sub.url, valid.url, nestedDisplay);
            nestedPlanned.push({
              name: valid.name,
              path: nestedPath,
              sha: nestedSha,
              url: nestedUrl,
              trustedParent: sub.trustedParent,
            });
          }
          if (nestedPlanned.length > 0) {
            yield* checkOutAndVerifySubmodules(
              subDir,
              nestedPlanned,
              mode,
              fenced,
              deadlineMs,
              subHookDisables,
              displayPath,
              depth + 1,
            );
          }
        }
      }
    },
  );

  const apply: HandoffGit["Service"]["apply"] = Effect.fn("HandoffGit.apply")(function* (input) {
    const fetched = handoffRef(input.handoffId, "snapshot");
    const fetchedStaged = handoffRef(input.handoffId, "index");
    const fetchedBranches = handoffRef(input.handoffId, "branches");
    const extras = input.extras ?? [];
    const temporaryRefs = [fetched, fetchedStaged, ...(extras.length ? [fetchedBranches] : [])];
    const undo: Array<Effect.Effect<void>> = [];
    let rolledBack = false;
    let commonDir: string | null = null;
    // Read when it runs: the steps are pushed as the apply goes.
    const rollback = Effect.suspend(() => {
      if (rolledBack) return Effect.void;
      rolledBack = true;
      return Effect.forEach(undo.toReversed(), (step) => step, { discard: true });
    });
    return yield* Effect.gen(function* () {
      const repoRoot = yield* outPath(input.repoRoot, ["rev-parse", "--show-toplevel"]);
      const resolvedCommonDir = yield* outPath(repoRoot, [
        "rev-parse",
        "--path-format=absolute",
        "--git-common-dir",
      ]);
      commonDir = resolvedCommonDir;
      const hookDisables = yield* readConfiguredHookDisables(repoRoot);
      const noHooksEnv = withGitConfigs(
        {},
        [
          ["core.hooksPath", "/dev/null"],
          ...HOOK_EVENT_DISABLES,
          ...hookDisables,
          ["submodule.recurse", "false"],
        ],
        hostPlatform,
      );
      // The bundle builds on commits the sender's base remote has; fetch them if missing.
      // This checkout may not track the branch yet, so try its other remotes after that one.
      if (!(yield* ok(repoRoot, ["bundle", "verify", input.bundlePath]))) {
        const remotes = (yield* out(repoRoot, ["remote"]))
          .split(/\r?\n/)
          .filter((name) => name !== "");
        const preferred = [yield* readConfiguredRemote(repoRoot, input.branch), "origin"];
        const candidates = [
          ...new Set([...preferred.filter((name) => name !== null), ...remotes]),
        ].filter((name) => remotes.includes(name));
        let verified = false;
        for (const name of candidates) {
          yield* git(
            repoRoot,
            [...NO_HOOKS_ARGS, "fetch", "--quiet", "--no-recurse-submodules", name],
            { allowNonZeroExit: true, env: noHooksEnv },
          ).pipe(
            // A remote that stops answering should not keep the others from being tried.
            Effect.catchIf(
              (error) => isTimeoutError(error.cause),
              () => Effect.void,
            ),
          );
          verified = yield* ok(repoRoot, ["bundle", "verify", input.bundlePath]);
          if (verified) break;
        }
        if (!verified) {
          return yield* new HandoffMissingBaseError();
        }
      }
      // Older senders bundle no index; their moves reset the index to the tip as before.
      const hasStaged =
        (yield* git(repoRoot, ["bundle", "list-heads", input.bundlePath, fetchedStaged], {
          allowNonZeroExit: true,
        })).stdout.trim() !== "";
      // Registered before fetch: a failing fetch can still leave the refs behind.
      undo.push(
        Effect.forEach(temporaryRefs, (ref) =>
          git(repoRoot, [...NO_HOOKS_ARGS, "update-ref", "-d", ref], {
            env: noHooksEnv,
          }).pipe(Effect.ignore),
        ),
      );
      yield* git(
        repoRoot,
        [
          ...NO_HOOKS_ARGS,
          "fetch",
          "--quiet",
          "--no-tags",
          "--no-recurse-submodules",
          input.bundlePath,
          // Forced: a try cut off mid-apply (a quit or crash) leaves this ref behind, and a
          // retry's new snapshot is not a fast-forward of it.
          `+${handoffRef(input.handoffId, "snapshot")}:${fetched}`,
          ...(hasStaged ? [`+${fetchedStaged}:${fetchedStaged}`] : []),
          ...(extras.length ? [`+${fetchedBranches}:${fetchedBranches}`] : []),
        ],
        { env: noHooksEnv },
      );
      if ((yield* out(repoRoot, ["rev-parse", fetched])) !== input.snapshot) {
        return yield* new HandoffGitStepError({
          step: "fetch",
          detail: "The bundle does not hold the snapshot it was sent with.",
        });
      }
      // The snapshot is the working tree on top of the tip, and of nothing else.
      const lineage = yield* out(repoRoot, ["rev-list", "--parents", "-n", "1", fetched]);
      if (lineage !== `${input.snapshot} ${input.tip}`) {
        return yield* new HandoffGitStepError({
          step: "fetch",
          detail: "The snapshot was not made on the commit it was sent with.",
        });
      }
      const stagedCommit = hasStaged ? yield* out(repoRoot, ["rev-parse", fetchedStaged]) : null;
      if (
        stagedCommit !== null &&
        (yield* out(repoRoot, ["rev-list", "--parents", "-n", "1", stagedCommit])) !==
          `${stagedCommit} ${input.tip}`
      ) {
        return yield* new HandoffGitStepError({
          step: "fetch",
          detail: "The staged changes were not made on the commit they were sent with.",
        });
      }
      if (extras.length > 0) {
        const parents = yield* out(repoRoot, ["rev-list", "--parents", "-n", "1", fetchedBranches]);
        const sent = new Set(parents.split(" ").slice(1));
        for (const extra of extras) {
          if (
            !sent.has(extra.commit) ||
            !extra.branch.startsWith(MOVED_BRANCH_PREFIX) ||
            !(yield* ok(repoRoot, ["check-ref-format", `refs/heads/${extra.branch}`]))
          ) {
            return yield* new HandoffGitStepError({
              step: "fetch",
              detail: "The bundle does not hold the subagent work it was sent with.",
            });
          }
        }
      }

      // Plan and validate submodules before touching any branch or creating the worktree.
      const snapshotGitlinks = yield* listTreeGitlinks(repoRoot, input.snapshot);
      let submoduleMode: WorktreeSubmodules = "none";
      const plannedSubmodules: Array<PlannedSubmodule> = [];
      if (snapshotGitlinks.size > 0) {
        const tipGitlinks = yield* listTreeGitlinks(repoRoot, input.tip);
        const declaredByPath = yield* readGitmodules(repoRoot, input.snapshot);
        submoduleMode = yield* resolveDestinationSubmoduleMode(repoRoot, input.submodules);
        const fenced = input.fenced === true;
        const trustedHeadModules = fenced
          ? yield* readGitmodules(repoRoot, "HEAD")
          : yield* readGitmodules(repoRoot, "HEAD").pipe(
              Effect.orElseSucceed(() => new Map<string, SubmoduleDeclaration>()),
            );
        const trustedHeadGitlinks = fenced
          ? yield* listTreeGitlinks(repoRoot, "HEAD")
          : new Map<string, string>();
        const baseRemoteUrl = yield* readBaseRemoteUrl(repoRoot, input.branch);
        const skippedUncommittedChanges: Array<string> = [];

        for (const [subPath, snapshotSha] of snapshotGitlinks) {
          const decl = declaredByPath.get(subPath);
          if (decl === undefined) {
            if (tipGitlinks.get(subPath) !== snapshotSha) {
              return yield* new HandoffGitStepError({
                step: "submodule",
                detail: `${subPath} is an embedded git repository without a .gitmodules entry and cannot be moved.`,
              });
            }
            continue;
          }
          const valid = yield* requireValidDeclaration(decl, subPath);
          if (submoduleMode === "none") {
            if (tipGitlinks.get(subPath) !== snapshotSha) {
              skippedUncommittedChanges.push(subPath);
            }
            continue;
          }

          const resolvedSnapshotUrl = yield* resolveDeclaredUrl(
            baseRemoteUrl,
            valid.url,
            subPath,
            repoRoot,
          );
          const headDecl = trustedHeadModules.get(subPath);
          const nameMatchesTrustedHead = headDecl !== undefined && headDecl.name === valid.name;
          const resolvedHeadUrl =
            headDecl !== undefined && headDecl.invalidReason === undefined && headDecl.url !== null
              ? resolveRelativeSubmoduleUrl(baseRemoteUrl, headDecl.url, path, repoRoot)
              : null;
          let localConfiguredUrl: string | null = null;
          if (nameMatchesTrustedHead) {
            const localUrlResult = yield* git(
              repoRoot,
              ["config", "--local", "--get", "--", `submodule.${valid.name}.url`],
              { allowNonZeroExit: true },
            );
            if (localUrlResult.exitCode === 0 && localUrlResult.stdout.trim() !== "") {
              localConfiguredUrl = localUrlResult.stdout.trim();
            }
          }

          const urlMatchesTrustedHead =
            resolvedHeadUrl !== null && resolvedHeadUrl === resolvedSnapshotUrl;
          const urlMatchesLocalConfig =
            nameMatchesTrustedHead &&
            localConfiguredUrl !== null &&
            localConfiguredUrl === resolvedSnapshotUrl;
          if (fenced && !urlMatchesTrustedHead && !urlMatchesLocalConfig) {
            return yield* new HandoffGitStepError({
              step: "submodule",
              detail: `Submodule ${subPath} was added or its URL changed, which requires a full-access link.`,
            });
          }

          const effectiveUrl =
            urlMatchesTrustedHead &&
            nameMatchesTrustedHead &&
            localConfiguredUrl !== null &&
            isSafeSubmoduleUrl(localConfiguredUrl)
              ? localConfiguredUrl
              : resolvedSnapshotUrl;
          plannedSubmodules.push({
            name: valid.name,
            path: subPath,
            sha: snapshotSha,
            url: effectiveUrl,
            trustedParent: !fenced || trustedHeadGitlinks.get(subPath) === snapshotSha,
          });
        }

        if (skippedUncommittedChanges.length > 0) {
          return yield* new HandoffGitStepError({
            step: "submodule",
            detail: `This move changes submodule ${skippedUncommittedChanges.join(", ")}, but worktree submodules are set to Skip here. Enable submodules in project settings, then move again.`,
          });
        }
        const plannedOverlap = findSubmoduleOverlap(plannedSubmodules, "");
        if (plannedOverlap !== null) {
          return yield* new HandoffGitStepError({ step: "submodule", detail: plannedOverlap });
        }
      }

      const branch = yield* repoLocks.withLock(
        resolvedCommonDir,
        Effect.gen(function* () {
          // A returning subagent branch follows the same fast-forward and rollback rules
          // as the thread's own branch. The thread's branch stays with a checkout that already
          // has it, whatever its commit there, and the moved work arrives detached.
          let targetBranch = input.branch;
          const branches = [
            ...extras,
            ...(input.branch === null ? [] : [{ branch: input.branch, commit: input.tip }]),
          ];
          for (const { branch: name, commit } of branches) {
            const ref = `refs/heads/${name}`;
            // A checkout can claim the branch without moving its tip. Check again on undo.
            const branchAvailable = Effect.gen(function* () {
              let available = true;
              yield* streamRecords(repoRoot, ["worktree", "list", "--porcelain", "-z"], (field) => {
                if (field === `branch ${ref}`) available = false;
              });
              return available;
            });
            const existing = yield* git(repoRoot, ["rev-parse", "--verify", "--quiet", ref], {
              allowNonZeroExit: true,
            });
            const previous = existing.exitCode === 0 ? existing.stdout.trim() : null;
            if (!(yield* branchAvailable)) {
              if (name === targetBranch) {
                targetBranch = null;
                continue;
              }
              if (previous === commit) continue;
              return yield* new HandoffBranchCheckedOutError({ branch: name });
            }
            if (previous === commit) continue;
            const canAdvance =
              previous === null ||
              (yield* ok(repoRoot, ["merge-base", "--is-ancestor", previous, commit]));
            if (!canAdvance) {
              return yield* new HandoffBranchDivergedError({ branch: name });
            }
            // Register undo only for a successful compare-and-swap. A later change wins.
            const restore = previous === null ? ["-d", ref, commit] : [ref, previous, commit];
            yield* Effect.uninterruptible(
              git(repoRoot, [...NO_HOOKS_ARGS, "update-ref", ref, commit, previous ?? ""], {
                env: noHooksEnv,
              }).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    undo.push(
                      git(repoRoot, [...NO_HOOKS_ARGS, "update-ref", ...restore], {
                        env: noHooksEnv,
                      }).pipe(Effect.when(branchAvailable), Effect.ignore),
                    );
                  }),
                ),
              ),
            );
          }
          // The removal below is forced, so it must never meet a checkout that was already there.
          if (yield* fileSystem.exists(input.worktreePath).pipe(Effect.orElseSucceed(() => true))) {
            return yield* new HandoffGitStepError({
              step: "worktree",
              detail: "A checkout already sits where this one would go.",
            });
          }
          // Registered first: a failing checkout leaves the worktree behind.
          undo.push(
            git(repoRoot, [...NO_HOOKS_ARGS, "worktree", "remove", "--force", input.worktreePath], {
              env: noHooksEnv,
            }).pipe(Effect.ignore),
          );
          // Create without checking out first so worktree-scoped includeIf hooks are read before
          // any checkout runs inside the new worktree.
          yield* git(
            repoRoot,
            [
              ...NO_HOOKS_ARGS,
              ...(targetBranch === null
                ? ["worktree", "add", "--no-checkout", "--detach", input.worktreePath, input.tip]
                : ["worktree", "add", "--no-checkout", input.worktreePath, targetBranch]),
            ],
            { env: noHooksEnv },
          );
          // The branch may have moved between the check above and the checkout.
          if ((yield* out(input.worktreePath, ["rev-parse", "HEAD"])) !== input.tip) {
            return yield* new HandoffGitStepError({
              step: "worktree",
              detail: "The branch moved while the handed-off work was being checked out.",
            });
          }
          return targetBranch;
        }).pipe(Effect.onError(() => rollback)),
      );

      // Re-read hooks in the new worktree before checking out so worktree-scoped includeIf
      // configs (gitdir:/onbranch:) are suppressed prior to the first checkout.
      const worktreeHookDisables = Array.from(
        new Map([
          ...HOOK_EVENT_DISABLES,
          ...hookDisables,
          ...(yield* readConfiguredHookDisables(input.worktreePath)),
        ]).entries(),
      );
      const worktreeNoHooksEnv = withGitConfigs(
        { GIT_LFS_SKIP_SMUDGE: "1" },
        [
          ["core.hooksPath", "/dev/null"],
          ...worktreeHookDisables,
          ["submodule.recurse", "false"],
          // LFS files land as pointers: no filter runs, so nothing is downloaded from an
          // address the sent `.lfsconfig` names, and a machine without git-lfs still checks out.
          ["filter.lfs.smudge", ""],
          ["filter.lfs.process", ""],
          ["filter.lfs.required", "false"],
        ],
        hostPlatform,
      );
      // The working tree as it was, untracked files included, then submodules, then
      // the index as the sender had it staged (or the tip) so the changes show as uncommitted.
      // A sparse checkout would otherwise leave out handed-off files outside its patterns.
      const snapshotHasFiles =
        (yield* git(input.worktreePath, ["ls-tree", "-z", "--name-only", input.snapshot]))
          .stdout !== "";
      if (snapshotHasFiles) {
        yield* git(
          input.worktreePath,
          [
            ...NO_HOOKS_ARGS,
            "checkout",
            "--no-overlay",
            "--ignore-skip-worktree-bits",
            input.snapshot,
            "--",
            ".",
          ],
          { env: worktreeNoHooksEnv },
        );
      }
      if (submoduleMode !== "none" && plannedSubmodules.length > 0) {
        const deadlineMs = (yield* Clock.currentTimeMillis) + SUBMODULE_CHECKOUT_TIMEOUT_MS;
        yield* checkOutAndVerifySubmodules(
          input.worktreePath,
          plannedSubmodules,
          submoduleMode,
          input.fenced === true,
          deadlineMs,
          worktreeHookDisables,
          "",
          0,
        );
      }
      // By path, so the index is reset without writing the branch someone may have moved since.
      yield* git(
        input.worktreePath,
        [
          ...NO_HOOKS_ARGS,
          ...(snapshotHasFiles ? [] : ["-c", "core.sparseCheckout=false"]),
          "reset",
          "--quiet",
          stagedCommit ?? input.tip,
          "--",
          ".",
        ],
        { env: worktreeNoHooksEnv },
      );
      yield* Effect.forEach(temporaryRefs, (ref) =>
        git(repoRoot, [...NO_HOOKS_ARGS, "update-ref", "-d", ref], {
          env: noHooksEnv,
        }).pipe(Effect.ignore),
      );
      return { branch, undo: repoLocks.withLock(resolvedCommonDir, rollback) };
      // An interrupted apply is taken back like a failed one.
    }).pipe(
      Effect.onError(() =>
        rolledBack
          ? Effect.void
          : commonDir === null
            ? rollback
            : repoLocks.withLock(commonDir, rollback),
      ),
    );
  });

  // A tracking ref can point at a deleted branch even when the tip has local commits.
  // Feed all confirmed heads to Git over stdin so merges can exclude both parents and
  // repositories with many branches stay within Windows command line limits.
  const advertisedExclusions = Effect.fn("HandoffGit.advertisedExclusions")(function* (
    cwd: string,
    tip: string,
  ) {
    const advertised = new Set<string>();
    const branchNames = new Set<string>();
    const heads = yield* streamRecords(
      cwd,
      ["ls-remote", "--heads", "origin"],
      (line) => {
        const [oid, ref] = line.split("\t", 2);
        if (
          oid?.length !== tip.length ||
          !/^[0-9a-f]+$/.test(oid) ||
          !ref?.startsWith("refs/heads/")
        )
          return;
        advertised.add(oid);
        branchNames.add(ref.slice("refs/heads/".length));
      },
      {
        separator: "\n",
        env: NON_INTERACTIVE_ENV,
        timeoutMs: 5_000,
        allowNonZeroExit: true,
      },
    ).pipe(Effect.option);
    if (Option.isNone(heads) || heads.value.exitCode !== 0 || advertised.size === 0) return null;
    if (advertised.has(tip)) return `^${tip}\n`;

    const confirmed: string[] = [];
    const local = yield* streamRecords(
      cwd,
      ["cat-file", "--batch-check=%(objectname) %(objecttype)"],
      (line) => {
        const oid = line.slice(0, tip.length);
        if (line.endsWith(" commit") && advertised.has(oid)) confirmed.push(`^${oid}\n`);
      },
      {
        separator: "\n",
        stdin: `${[...advertised].join("\n")}\n`,
        env: { GIT_NO_LAZY_FETCH: "1" },
        allowNonZeroExit: true,
      },
    ).pipe(Effect.option);
    if (Option.isNone(local) || local.value.exitCode !== 0) return null;
    if (confirmed.length > 0) return confirmed.join("");

    // Every advertised tip moved since the last fetch. Limit the offline heuristic to
    // branches still on the remote, without fetching into the user's checkout.
    const tracked: string[] = [];
    const refs = yield* streamRecords(
      cwd,
      ["for-each-ref", "--format=%(objectname)%09%(refname:strip=3)", "refs/remotes/origin/"],
      (line) => {
        const [oid, name] = line.split("\t", 2);
        if (name && branchNames.has(name)) tracked.push(`^${oid}\n`);
      },
      { separator: "\n", allowNonZeroExit: true },
    ).pipe(Effect.option);
    return Option.isSome(refs) && refs.value.exitCode === 0 && tracked.length > 0
      ? tracked.join("")
      : null;
  });

  const packCommit: HandoffGit["Service"]["packCommit"] = Effect.fn("HandoffGit.packCommit")(
    function* (input) {
      if (!(yield* ok(input.cwd, ["rev-parse", "--verify", "HEAD"]))) {
        return yield* new HandoffNotARepositoryError({ cwd: input.cwd });
      }
      const topLevel = yield* outPath(input.cwd, ["rev-parse", "--show-toplevel"]);
      const tip = yield* out(topLevel, ["rev-parse", "HEAD"]);
      const branchName = yield* git(topLevel, ["symbolic-ref", "--quiet", "HEAD"], {
        allowNonZeroExit: true,
      });
      const branch = branchName.exitCode === 0 ? branchNameFromHeadRef(branchName.stdout) : null;
      const bundlePath = path.join(input.outDir, `${input.name}.bundle`);
      const remote = yield* git(topLevel, ["remote", "get-url", "origin"], {
        allowNonZeroExit: true,
      });
      const origin =
        remote.exitCode === 0 && remote.stdout.trim() !== "" ? remote.stdout.trim() : null;
      const confirmed = origin === null ? null : yield* advertisedExclusions(topLevel, tip);
      const exclusions =
        confirmed !== null ? ["--stdin"] : origin !== null ? ["--not", "--remotes=origin"] : [];
      const options = confirmed === null ? {} : { stdin: confirmed };
      const shared =
        origin !== null &&
        (yield* git(topLevel, ["rev-list", "-1", tip, ...exclusions], options)).stdout.trim() ===
          "";
      if (shared) {
        // Git refuses to bundle an empty range. The receiver must already have or fetch the tip.
        const version =
          tip.length === 64 ? "# v3 git bundle\n@object-format=sha256" : "# v2 git bundle";
        const chunks: Uint8Array[] = [
          new TextEncoder().encode(`${version}\n-${tip} base\n${tip} HEAD\n\n`),
        ];
        yield* git(topLevel, ["pack-objects", "--stdout"], {
          stdin: "",
          onStdoutChunk: (chunk) => {
            chunks.push(chunk);
          },
        });
        yield* fileSystem
          .writeFile(bundlePath, Buffer.concat(chunks))
          .pipe(Effect.mapError((cause) => new HandoffGitStepError({ step: "bundle", cause })));
      } else {
        // Git needs a named ref to advertise. A packing error must not widen the range.
        yield* git(topLevel, ["bundle", "create", bundlePath, "HEAD", ...exclusions], options);
        if (
          (yield* out(topLevel, ["bundle", "list-heads", bundlePath, "HEAD"])) !== `${tip} HEAD`
        ) {
          return yield* new HandoffGitStepError({
            step: "bundle",
            detail: "The checked-out commit changed during handoff. Try again.",
          });
        }
      }
      const bundleBytes = Number(
        (yield* fileSystem.stat(bundlePath).pipe(
          Effect.mapError(
            (cause) =>
              new HandoffGitStepError({
                step: "bundle",
                detail: "The bundle was not written.",
                cause,
              }),
          ),
        )).size,
      );
      if (bundleBytes > MAX_HANDOFF_BUNDLE_BYTES) {
        yield* fileSystem.remove(bundlePath, { force: true }).pipe(Effect.ignore);
        return yield* new HandoffTooLargeError({ bundleBytes });
      }
      return {
        bundlePath,
        bundleBytes,
        branch,
        tip,
        baseRemoteUrl: origin,
      };
    },
  );

  const applyCommit: HandoffGit["Service"]["applyCommit"] = Effect.fn("HandoffGit.applyCommit")(
    function* (input) {
      const fetched = `refs/t3code/compute-fetch/${input.tip}`;
      const undo: Array<Effect.Effect<void>> = [];
      let rolledBack = false;
      let commonDir: string | null = null;
      const rollback = Effect.suspend(() => {
        if (rolledBack) return Effect.void;
        rolledBack = true;
        return Effect.forEach(undo.toReversed(), (step) => step, { discard: true });
      });
      return yield* Effect.gen(function* () {
        // Clone once, reuse forever: a missing checkout is cloned from the
        // sender's origin, then every later job forks worktrees from it.
        // The clone is never rolled back with a failed job.
        const hasGitDir = yield* fileSystem
          .exists(path.join(input.repoRoot, ".git"))
          .pipe(Effect.orElseSucceed(() => false));
        if (!hasGitDir) {
          const noHooksEnv = withGitConfigs(
            {},
            [
              ["core.hooksPath", "/dev/null"],
              ["submodule.recurse", "false"],
              ...HOOK_EVENT_DISABLES,
            ],
            hostPlatform,
          );
          const parentDir = path.dirname(input.repoRoot);
          yield* fileSystem
            .makeDirectory(parentDir, { recursive: true })
            .pipe(Effect.mapError((cause) => new HandoffGitStepError({ step: "clone", cause })));
          if (
            input.baseRemoteUrl !== undefined &&
            input.baseRemoteUrl !== null &&
            input.baseRemoteUrl !== ""
          ) {
            yield* git(
              parentDir,
              [...NO_HOOKS_ARGS, "clone", "--quiet", "--", input.baseRemoteUrl, input.repoRoot],
              {
                env: noHooksEnv,
              },
            );
          } else {
            yield* fileSystem
              .makeDirectory(input.repoRoot, { recursive: true })
              .pipe(Effect.mapError((cause) => new HandoffGitStepError({ step: "clone", cause })));
            yield* git(input.repoRoot, [...NO_HOOKS_ARGS, "init", "--quiet"], { env: noHooksEnv });
          }
        }
        const repoRoot = yield* outPath(input.repoRoot, ["rev-parse", "--show-toplevel"]);
        const resolvedCommonDir = yield* outPath(repoRoot, [
          "rev-parse",
          "--path-format=absolute",
          "--git-common-dir",
        ]);
        commonDir = resolvedCommonDir;
        const noHooksEnv = withGitConfigs(
          {},
          [["core.hooksPath", "/dev/null"], ["submodule.recurse", "false"], ...HOOK_EVENT_DISABLES],
          hostPlatform,
        );
        if (!(yield* ok(repoRoot, ["bundle", "verify", input.bundlePath]))) {
          yield* git(
            repoRoot,
            [...NO_HOOKS_ARGS, "fetch", "--quiet", "--no-recurse-submodules", "origin"],
            { allowNonZeroExit: true, env: noHooksEnv },
          );
          if (!(yield* ok(repoRoot, ["bundle", "verify", input.bundlePath]))) {
            return yield* new HandoffMissingBaseError();
          }
        }
        undo.push(
          git(repoRoot, [...NO_HOOKS_ARGS, "update-ref", "-d", fetched], {
            env: noHooksEnv,
          }).pipe(Effect.ignore),
        );
        yield* git(
          repoRoot,
          [
            ...NO_HOOKS_ARGS,
            "fetch",
            "--quiet",
            "--no-tags",
            "--no-recurse-submodules",
            input.bundlePath,
            `${input.tip}:${fetched}`,
          ],
          { env: noHooksEnv },
        );
        if ((yield* out(repoRoot, ["rev-parse", fetched])) !== input.tip) {
          return yield* new HandoffGitStepError({
            step: "fetch",
            detail: "The bundle does not hold the commit it was sent with.",
          });
        }
        const branchRef = `refs/heads/${input.branch}`;
        yield* repoLocks.withLock(
          resolvedCommonDir,
          Effect.gen(function* () {
            const existing = yield* git(repoRoot, ["rev-parse", "--verify", "--quiet", branchRef], {
              allowNonZeroExit: true,
            });
            if (existing.exitCode === 0) {
              if (existing.stdout.trim() !== input.tip) {
                return yield* new HandoffGitStepError({
                  step: "worktree",
                  detail: `Branch ${input.branch} already exists here at another commit.`,
                });
              }
              const worktrees = yield* git(repoRoot, ["worktree", "list", "--porcelain"]);
              if (worktrees.stdout.split("\n").some((line) => line === `branch ${branchRef}`)) {
                return yield* new HandoffGitStepError({
                  step: "worktree",
                  detail: `Branch ${input.branch} is already checked out here.`,
                });
              }
              return false;
            }
            yield* Effect.uninterruptible(
              git(repoRoot, [...NO_HOOKS_ARGS, "update-ref", branchRef, input.tip, ""], {
                env: noHooksEnv,
              }).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    undo.push(
                      git(repoRoot, [...NO_HOOKS_ARGS, "update-ref", "-d", branchRef, input.tip], {
                        env: noHooksEnv,
                      }).pipe(Effect.ignore),
                    );
                  }),
                ),
              ),
            );
            return true;
          }).pipe(Effect.onError(() => rollback)),
        );
        if (yield* fileSystem.exists(input.worktreePath).pipe(Effect.orElseSucceed(() => true))) {
          return yield* new HandoffGitStepError({
            step: "worktree",
            detail: "A checkout already sits where this one would go.",
          });
        }
        undo.push(
          git(repoRoot, [...NO_HOOKS_ARGS, "worktree", "remove", "--force", input.worktreePath], {
            env: noHooksEnv,
          }).pipe(Effect.ignore),
        );
        yield* repoLocks.withLock(
          resolvedCommonDir,
          git(repoRoot, [...NO_HOOKS_ARGS, "worktree", "add", input.worktreePath, input.branch], {
            env: noHooksEnv,
          }),
        );
        yield* git(repoRoot, [...NO_HOOKS_ARGS, "update-ref", "-d", fetched], {
          env: noHooksEnv,
        }).pipe(Effect.ignore);
        return { branch: input.branch, undo: repoLocks.withLock(resolvedCommonDir, rollback) };
      }).pipe(
        Effect.onError(() =>
          rolledBack
            ? Effect.void
            : commonDir === null
              ? rollback
              : repoLocks.withLock(commonDir, rollback),
        ),
      );
    },
  );

  // An earlier result may have landed before its receipt reached the worker.
  // Keep it as a second parent so the host can still insist on fast-forward only.
  const isResultOf = (line: string, snapshot: string, tip: string) => {
    const [head, first, previous, extra] = line.split(" ");
    return (
      head === snapshot &&
      first === tip &&
      extra === undefined &&
      (previous === undefined || (previous.length === tip.length && /^[a-f0-9]+$/.test(previous)))
    );
  };

  const landBundle: HandoffGit["Service"]["landBundle"] = Effect.fn("HandoffGit.landBundle")(
    function* (input) {
      if (!input.branch.startsWith("remote/")) {
        return yield* new HandoffGitStepError({
          step: "land",
          detail: "Compute results land only on remote/… branches.",
        });
      }
      const fetched = `refs/t3code/compute-land/${input.snapshot}`;
      const repoRoot = yield* outPath(input.repoRoot, ["rev-parse", "--show-toplevel"]);
      const resolvedCommonDir = yield* outPath(repoRoot, [
        "rev-parse",
        "--path-format=absolute",
        "--git-common-dir",
      ]);
      const hookDisables = yield* readConfiguredHookDisables(repoRoot);
      const noHooksEnv = withGitConfigs(
        {},
        [
          ["core.hooksPath", "/dev/null"],
          ["submodule.recurse", "false"],
          ...HOOK_EVENT_DISABLES,
          ...hookDisables,
        ],
        hostPlatform,
      );
      if (!(yield* ok(repoRoot, ["bundle", "verify", input.bundlePath]))) {
        yield* git(
          repoRoot,
          [...NO_HOOKS_ARGS, "fetch", "--quiet", "--no-recurse-submodules", "origin"],
          { allowNonZeroExit: true, env: noHooksEnv },
        );
        if (!(yield* ok(repoRoot, ["bundle", "verify", input.bundlePath]))) {
          return yield* new HandoffMissingBaseError();
        }
      }
      return yield* Effect.gen(function* () {
        yield* git(
          repoRoot,
          [
            ...NO_HOOKS_ARGS,
            "fetch",
            "--quiet",
            "--no-tags",
            "--no-recurse-submodules",
            input.bundlePath,
            `${input.snapshot}:${fetched}`,
          ],
          { env: noHooksEnv },
        );
        if ((yield* out(repoRoot, ["rev-parse", fetched])) !== input.snapshot) {
          return yield* new HandoffGitStepError({
            step: "fetch",
            detail: "The bundle does not hold the snapshot it was sent with.",
          });
        }
        const lineage = yield* out(repoRoot, ["rev-list", "--parents", "-n", "1", fetched]);
        if (!isResultOf(lineage, input.snapshot, input.tip)) {
          return yield* new HandoffGitStepError({
            step: "fetch",
            detail: "The snapshot was not made on the commit it was sent with.",
          });
        }
        const branchRef = `refs/heads/${input.branch}`;
        const outcome = yield* repoLocks.withLock(
          resolvedCommonDir,
          Effect.gen(function* () {
            const existing = yield* git(repoRoot, ["rev-parse", "--verify", "--quiet", branchRef], {
              allowNonZeroExit: true,
            });
            if (existing.exitCode === 0) {
              const current = existing.stdout.trim();
              if (current === input.snapshot) return "same" as const;
              if (
                !(yield* ok(repoRoot, ["merge-base", "--is-ancestor", current, input.snapshot]))
              ) {
                if (yield* ok(repoRoot, ["merge-base", "--is-ancestor", input.snapshot, current])) {
                  return "superseded" as const;
                }
                return yield* new HandoffBranchDivergedError({ branch: input.branch });
              }
              yield* git(
                repoRoot,
                [...NO_HOOKS_ARGS, "update-ref", branchRef, input.snapshot, current],
                {
                  env: noHooksEnv,
                },
              );
              return "advanced" as const;
            }
            yield* git(repoRoot, [...NO_HOOKS_ARGS, "update-ref", branchRef, input.snapshot, ""], {
              env: noHooksEnv,
            });
            return "advanced" as const;
          }),
        );
        return {
          branch: input.branch,
          alreadyLanded: outcome !== "advanced",
          ...(outcome === "superseded" ? { superseded: true } : {}),
        };
      }).pipe(
        Effect.ensuring(
          git(repoRoot, [...NO_HOOKS_ARGS, "update-ref", "-d", fetched], {
            env: noHooksEnv,
          }).pipe(Effect.ignore),
        ),
      );
    },
  );

  // A result can contain files that are untracked on the worker. Compare against
  // the delivered tree in a private index. Never reset, stage or force-remove local edits.
  const matchesDeliveredTree = (cwd: string, tip: string, snapshot: string) =>
    Effect.scoped(
      Effect.gen(function* () {
        if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(snapshot)) return false;
        if (
          !isResultOf(
            yield* out(cwd, ["rev-list", "--parents", "-n", "1", snapshot]),
            snapshot,
            tip,
          )
        )
          return false;
        const dir = yield* fileSystem
          .makeTempDirectoryScoped({ prefix: "tess-compute-check-" })
          .pipe(Effect.mapError((cause) => new HandoffGitStepError({ step: "index", cause })));
        const env = { ...(yield* noHooksEnvFor(cwd)), GIT_INDEX_FILE: path.join(dir, "index") };
        yield* git(cwd, [...NO_HOOKS_ARGS, "read-tree", snapshot], { env });
        const diff = yield* git(cwd, ["diff", "--quiet", "--no-ext-diff", snapshot, "--"], {
          env,
          allowNonZeroExit: true,
        });
        if (diff.exitCode !== 0) return false;
        const extras = yield* git(
          cwd,
          [
            "ls-files",
            "-z",
            "--others",
            "--exclude-standard",
            "--",
            ":/",
            ":(top,exclude,literal).tess-compute-worktree",
          ],
          { env },
        );
        return extras.stdout === "";
      }),
    );

  const removeComputeWorktree: HandoffGit["Service"]["removeComputeWorktree"] = Effect.fn(
    "HandoffGit.removeComputeWorktree",
  )(function* (input) {
    const repoRoot = yield* outPath(input.repoRoot, ["rev-parse", "--show-toplevel"]);
    const commonDir = yield* outPath(repoRoot, [
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
    ]);
    // Serialize against worktree/branch creation for this repo (repoLocks),
    // then re-verify everything inside the lock before destroying anything.
    return yield* repoLocks.withLock(
      commonDir,
      Effect.gen(function* () {
        const branchRef = `refs/heads/${input.branch}`;
        const refuse = (detail: string) => new HandoffGitStepError({ step: "worktree", detail });
        const tipMismatch = (actual: string | null) =>
          `Branch ${input.branch} is at ${actual ?? "<missing>"}, not the expected tip; it moved after the caller checked it, refusing to delete it.`;
        const existsOrTrue = (target: string) =>
          fileSystem.exists(target).pipe(Effect.orElseSucceed(() => true));
        const tipNow = () =>
          git(repoRoot, ["rev-parse", "--verify", "--quiet", `${branchRef}^{commit}`], {
            allowNonZeroExit: true,
          }).pipe(Effect.map((result) => (result.exitCode === 0 ? result.stdout.trim() : null)));

        const worktreeExists = yield* existsOrTrue(input.worktreePath);
        if (input.expectedTip !== undefined) {
          const current = yield* tipNow();
          if (current !== input.expectedTip) {
            // Both pieces already gone is an idempotent success; anything
            // else means the ref moved or vanished under the caller.
            if (current === null && !worktreeExists) return;
            return yield* refuse(tipMismatch(current));
          }
        }
        const expectedTip = input.expectedTip ?? (yield* tipNow());

        if (worktreeExists) {
          const wtTop = yield* outPath(input.worktreePath, ["rev-parse", "--show-toplevel"]);
          if (wtTop === repoRoot) {
            return yield* refuse(
              `${input.worktreePath} is the main checkout, refusing to remove it as a compute worktree.`,
            );
          }
          const wtCommon = yield* outPath(wtTop, [
            "rev-parse",
            "--path-format=absolute",
            "--git-common-dir",
          ]);
          if (wtCommon !== commonDir) {
            return yield* refuse(
              `${input.worktreePath} belongs to a different repository, refusing to remove it.`,
            );
          }
          const headRef = yield* git(wtTop, ["symbolic-ref", "--quiet", "HEAD"], {
            allowNonZeroExit: true,
          });
          if (headRef.exitCode !== 0 || headRef.stdout.trim() !== branchRef) {
            return yield* refuse(
              `Compute worktree ${input.worktreePath} is not checked out at ${input.branch} (HEAD is ${headRef.exitCode === 0 ? headRef.stdout.trim() : "detached"}), refusing to remove it.`,
            );
          }
          if (expectedTip === null) {
            return yield* refuse(
              `Branch ${input.branch} no longer exists but ${input.worktreePath} remains, refusing to remove it.`,
            );
          }
          const headSha = yield* out(wtTop, ["rev-parse", "HEAD"]);
          if (headSha !== expectedTip) {
            return yield* refuse(tipMismatch(headSha));
          }
          const markerPath = path.join(wtTop, ".tess-compute-worktree");
          if (input.expectedMarker !== undefined) {
            const marker = yield* fileSystem
              .readFileString(markerPath)
              .pipe(
                Effect.mapError(() =>
                  refuse(
                    `Compute worktree ${input.worktreePath} no longer carries its marker, refusing to remove it.`,
                  ),
                ),
              );
            if (marker.trim() !== input.expectedMarker) {
              return yield* refuse(
                `Compute worktree ${input.worktreePath} carries a different marker, refusing to remove it.`,
              );
            }
          }
          const status = yield* git(wtTop, ["status", "--porcelain"]);
          const dirtyLine = status.stdout
            .split("\n")
            .find(
              (line) => line.trim() !== "" && line.slice(3).trim() !== ".tess-compute-worktree",
            );
          if (dirtyLine !== undefined) {
            if (
              input.expectedMarker &&
              input.deliveredSnapshot &&
              (yield* matchesDeliveredTree(wtTop, expectedTip, input.deliveredSnapshot))
            ) {
              return "kept" as const;
            }
            return yield* refuse(
              `Compute worktree ${input.worktreePath} has uncommitted changes (${dirtyLine.slice(3).trim()}), refusing to remove it.`,
            );
          }
          const tipAfterChecks = yield* tipNow();
          if (tipAfterChecks !== expectedTip) {
            return yield* refuse(tipMismatch(tipAfterChecks));
          }
          // A committed marker must stay in place for Git's unforced removal.
          let markerRemoved = false;
          if (
            input.expectedMarker !== undefined &&
            !(yield* ok(wtTop, ["ls-files", "--error-unmatch", "--", ".tess-compute-worktree"]))
          ) {
            yield* fileSystem
              .remove(markerPath, { force: true })
              .pipe(Effect.mapError(() => refuse(`Could not clear the marker in ${wtTop}.`)));
            markerRemoved = true;
          }
          const removal = yield* git(repoRoot, [
            ...NO_HOOKS_ARGS,
            "worktree",
            "remove",
            input.worktreePath,
          ]).pipe(Effect.result);
          if (Result.isFailure(removal)) {
            if (markerRemoved && input.expectedMarker !== undefined) {
              yield* fileSystem
                .writeFileString(markerPath, `${input.expectedMarker}\n`)
                .pipe(Effect.ignore);
            }
            return yield* removal.failure;
          }
          if (yield* existsOrTrue(input.worktreePath)) {
            return yield* refuse(
              `Compute worktree ${input.worktreePath} is still present after removal, leaving its branch untouched.`,
            );
          }
        }

        if (expectedTip !== null) {
          const finalTip = yield* tipNow();
          if (finalTip !== null && finalTip !== expectedTip) {
            return yield* refuse(tipMismatch(finalTip));
          }
          if (finalTip !== null) {
            yield* git(repoRoot, [...NO_HOOKS_ARGS, "update-ref", "-d", branchRef, expectedTip]);
          }
        }
      }),
    );
  });

  const listComputeBranches: HandoffGit["Service"]["listComputeBranches"] = Effect.fn(
    "HandoffGit.listComputeBranches",
  )(function* (repoRoot) {
    const topLevel = yield* outPath(repoRoot, ["rev-parse", "--show-toplevel"]);
    const listed = yield* git(topLevel, [
      "for-each-ref",
      "--format=%(refname:short)%00%(creatordate:unix)",
      "refs/heads/compute",
    ]);
    return listed.stdout
      .split("\n")
      .map((line) => line.split("\0"))
      .filter((parts) => parts.length === 2 && parts[0] !== "")
      .map(([branch, seconds]) => ({
        branch: branch!,
        createdAtMs: Number(seconds) * 1000,
      }));
  });

  return HandoffGit.of({
    canPack,
    pack,
    apply,
    packCommit,
    applyCommit,
    landBundle,
    listComputeBranches,
    removeComputeWorktree,
  });
});

export const layer = Layer.effect(HandoffGit, make);
