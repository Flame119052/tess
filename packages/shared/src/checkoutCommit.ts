// oxlint-disable effecttsgo/node-builtin-import -- The synchronous readers run inside Vite's plugin process and in the desktop's background checks, outside an Effect runtime.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { LOCAL_GIT_ENV } from "./localGit.ts";

const FULL_COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/i;
const MAX_PARENT_WALK = 64;

export function normalizeFullCommitSha(value: string): string | undefined {
  const trimmed = value.trim();
  return FULL_COMMIT_SHA_PATTERN.test(trimmed) ? trimmed.toLowerCase() : undefined;
}

export type GitHead =
  | { readonly kind: "commit"; readonly commitSha: string }
  | { readonly kind: "ref"; readonly ref: string };

export function parseGitHead(text: string): GitHead | undefined {
  const trimmed = text.trim();
  if (trimmed.startsWith("ref:")) {
    const ref = trimmed.slice("ref:".length).trim();
    return ref.startsWith("refs/") ? { kind: "ref", ref } : undefined;
  }
  const commitSha = normalizeFullCommitSha(trimmed);
  return commitSha ? { kind: "commit", commitSha } : undefined;
}

export function parseGitDirFile(text: string): string | undefined {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith("gitdir:")) {
      const target = trimmed.slice("gitdir:".length).trim();
      return target.length > 0 ? target : undefined;
    }
  }
  return undefined;
}

export function lookupPackedRef(text: string | undefined, ref: string): string | undefined {
  if (!text) return undefined;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#") || trimmed.startsWith("^")) continue;
    const separator = trimmed.indexOf(" ");
    if (separator < 0) continue;
    if (trimmed.slice(separator + 1).trim() !== ref) continue;
    return normalizeFullCommitSha(trimmed.slice(0, separator));
  }
  return undefined;
}

const readText = (filePath: string): string | undefined => {
  try {
    return NodeFS.readFileSync(filePath, "utf8");
  } catch {
    return undefined;
  }
};

const isDirectory = (filePath: string): boolean => {
  try {
    return NodeFS.statSync(filePath).isDirectory();
  } catch {
    return false;
  }
};

const resolveRefSha = (commonDir: string, gitDir: string, ref: string): string | undefined => {
  for (const directory of [commonDir, gitDir]) {
    const loose = readText(NodePath.join(directory, ref));
    const commitSha = loose ? normalizeFullCommitSha(loose) : undefined;
    if (commitSha) return commitSha;
  }
  for (const directory of [commonDir, gitDir]) {
    const commitSha = lookupPackedRef(readText(NodePath.join(directory, "packed-refs")), ref);
    if (commitSha) return commitSha;
  }
  return undefined;
};

const commitShaAtCheckoutRoot = (checkoutRoot: string, gitEntry: string): string | undefined => {
  let gitDir = gitEntry;
  if (!isDirectory(gitEntry)) {
    const text = readText(gitEntry);
    const target = text ? parseGitDirFile(text) : undefined;
    if (!target) return undefined;
    gitDir = NodePath.resolve(checkoutRoot, target);
  }
  const commonDirText = readText(NodePath.join(gitDir, "commondir"))?.trim();
  const commonDir = commonDirText ? NodePath.resolve(gitDir, commonDirText) : gitDir;
  const headText = readText(NodePath.join(gitDir, "HEAD"));
  const head = headText ? parseGitHead(headText) : undefined;
  if (!head) return undefined;
  return head.kind === "commit" ? head.commitSha : resolveRefSha(commonDir, gitDir, head.ref);
};

export interface CheckoutCommit {
  /** Directory holding `.git`, or the start directory itself when no checkout was found. */
  readonly checkoutRoot: string;
  readonly commitSha: string | undefined;
}

/**
 * Finds the checkout containing `startDirectory` by walking up to a `.git` entry and reads its
 * HEAD commit without running git. Handles linked worktrees (`.git` file plus `commondir`) and
 * packed refs. Returns the start directory with no commit when there is no checkout above it.
 */
export function findCheckoutCommitSha(startDirectory: string): CheckoutCommit {
  let directory = NodePath.resolve(startDirectory);
  for (let depth = 0; depth < MAX_PARENT_WALK; depth++) {
    const gitEntry = NodePath.join(directory, ".git");
    if (NodeFS.existsSync(gitEntry)) {
      return { checkoutRoot: directory, commitSha: commitShaAtCheckoutRoot(directory, gitEntry) };
    }
    const parent = NodePath.dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  return { checkoutRoot: NodePath.resolve(startDirectory), commitSha: undefined };
}

export type CheckoutTreeState = "clean" | "dirty" | "unknown";

function readCheckoutGit(checkoutRoot: string, args: ReadonlyArray<string>) {
  return NodeChildProcess.execFileSync(
    "git",
    ["-C", checkoutRoot, "--no-optional-locks", "-c", "core.fsmonitor=false", ...args],
    {
      encoding: "utf8",
      env: { ...process.env, ...LOCAL_GIT_ENV },
      timeout: 10_000,
      killSignal: "SIGKILL",
    },
  );
}

/**
 * Whether the checkout's working tree matches HEAD (untracked files count as differing).
 * Anything git cannot answer — no git binary, not a repository, timeout — is "unknown", so
 * callers that need proof of cleanliness must treat it as "not clean".
 */
export function checkoutTreeState(checkoutRoot: string): CheckoutTreeState {
  try {
    const output = readCheckoutGit(checkoutRoot, ["status", "--porcelain"]);
    return output.trim().length === 0 ? "clean" : "dirty";
  } catch {
    return "unknown";
  }
}

/** Commit time (seconds since epoch) of HEAD, or undefined when git cannot answer. */
export function checkoutHeadCommitTimeSeconds(checkoutRoot: string): number | undefined {
  try {
    const output = readCheckoutGit(checkoutRoot, ["log", "-1", "--format=%ct", "HEAD"]);
    const parsed = Number.parseInt(output.trim(), 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
  } catch {
    return undefined;
  }
}
