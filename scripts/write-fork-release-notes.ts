#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- runs in the publish job before dependencies install.

import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeUtil from "node:util";

// The publish job runs before dependencies install, so this imports the shared source by path.
import {
  isUserFacingReleaseNoteItem,
  releaseNoteItemKey,
  releaseNoteItemText,
} from "../packages/shared/src/releaseNoteItems.ts";

const MAX_RELEASE_NOTE_LINES = 50;
const FALLBACK_COMMIT_COUNT = 20;
const UPSTREAM_SYNC_MERGE_MIN_CHANGES = 10;
const UPSTREAM_SYNC_MERGE_SUBJECT = /^merge\b.*(?:upstream|pingdotgg\/t3code)/i;

interface GitCommit {
  readonly hash: string;
  readonly parents: ReadonlyArray<string>;
  readonly subject: string;
}

export type ForkReleaseNoteEntry =
  | { readonly kind: "commit"; readonly subject: string }
  | {
      readonly kind: "upstreamSync";
      readonly mergeCommit: string;
      readonly changeCount: number;
    };

export interface ForkReleaseNotesResult {
  readonly lines: ReadonlyArray<string>;
  readonly previousTag: string | undefined;
}

function git(args: ReadonlyArray<string>, cwd: string): string {
  return NodeChildProcess.execFileSync("git", [...args], { cwd, encoding: "utf8" });
}

function gitSucceeds(args: ReadonlyArray<string>, cwd: string): boolean {
  return NodeChildProcess.spawnSync("git", [...args], { cwd, stdio: "ignore" }).status === 0;
}

function previousNightlyTag(
  version: string,
  sourceCommit: string,
  cwd: string,
): string | undefined {
  const tag = `v${version}`;
  const tags = git(["tag", "--list", "v*-nightly.*", "--sort=-v:refname"], cwd)
    .split("\n")
    .filter((candidate) => candidate !== "" && candidate !== tag);
  return tags.find((candidate) =>
    gitSucceeds(["merge-base", "--is-ancestor", `${candidate}^{commit}`, sourceCommit], cwd),
  );
}

function readCommits(revisionArgs: ReadonlyArray<string>, cwd: string): ReadonlyArray<GitCommit> {
  return git(["log", "--reverse", "--format=%H%x1f%P%x1f%s", ...revisionArgs], cwd)
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => {
      const [hash = "", parentList = "", subject = ""] = line.split("\x1f");
      return {
        hash,
        parents: parentList.split(" ").filter((parent) => parent !== ""),
        subject,
      };
    });
}

function upstreamSyncChangeCount(commit: GitCommit, cwd: string): number {
  const [firstParent, secondParent] = commit.parents;
  if (
    firstParent === undefined ||
    secondParent === undefined ||
    !UPSTREAM_SYNC_MERGE_SUBJECT.test(commit.subject)
  ) {
    return 0;
  }
  const count = Number(
    git(["rev-list", "--no-merges", "--count", `${firstParent}..${secondParent}`], cwd).trim(),
  );
  return count >= UPSTREAM_SYNC_MERGE_MIN_CHANGES ? count : 0;
}

function formatEntries(entries: ReadonlyArray<ForkReleaseNoteEntry>): ReadonlyArray<string> {
  const linesByKey = new Map<string, string>();
  for (const entry of entries) {
    if (entry.kind === "commit" && !isUserFacingReleaseNoteItem(entry.subject)) continue;
    const key =
      entry.kind === "commit"
        ? `commit:${releaseNoteItemKey(entry.subject)}`
        : `upstream-sync:${entry.mergeCommit}`;
    const line =
      entry.kind === "commit"
        ? `- ${releaseNoteItemText(entry.subject)}`
        : `- Synced ${entry.changeCount} change${entry.changeCount === 1 ? "" : "s"} from upstream T3 Code`;
    linesByKey.delete(key);
    linesByKey.set(key, line);
  }
  return [...linesByKey.values()].slice(-MAX_RELEASE_NOTE_LINES);
}

export function formatForkReleaseNoteEntries(
  entries: ReadonlyArray<ForkReleaseNoteEntry>,
): ReadonlyArray<string> {
  return formatEntries(entries);
}

export function writeForkReleaseNotes(options: {
  readonly version: string;
  readonly sourceCommit: string;
  readonly output: string;
  readonly cwd?: string | undefined;
}): ForkReleaseNotesResult {
  const cwd = options.cwd ?? process.cwd();
  const previousTag = previousNightlyTag(options.version, options.sourceCommit, cwd);
  const revisionArgs = previousTag
    ? [`${previousTag}..${options.sourceCommit}`]
    : ["-n", String(FALLBACK_COMMIT_COUNT), options.sourceCommit];
  const commits = readCommits(revisionArgs, cwd);

  const collapsedMerges = new Map<
    string,
    { readonly changeCount: number; readonly range: string }
  >();
  for (const commit of commits) {
    const changeCount = upstreamSyncChangeCount(commit, cwd);
    const [firstParent, secondParent] = commit.parents;
    if (changeCount > 0 && firstParent !== undefined && secondParent !== undefined) {
      collapsedMerges.set(commit.hash, {
        changeCount,
        range: `${firstParent}..${secondParent}`,
      });
    }
  }

  const upstreamCommits = new Set<string>();
  for (const merge of collapsedMerges.values()) {
    for (const hash of git(["rev-list", "--no-merges", merge.range], cwd).split("\n")) {
      if (hash !== "") upstreamCommits.add(hash);
    }
  }

  const entries: ForkReleaseNoteEntry[] = [];
  let nonMergeCommitCount = 0;
  for (const commit of commits) {
    const merge = collapsedMerges.get(commit.hash);
    if (merge) {
      entries.push({
        kind: "upstreamSync",
        mergeCommit: commit.hash,
        changeCount: merge.changeCount,
      });
      continue;
    }
    if (commit.parents.length > 1 || upstreamCommits.has(commit.hash)) continue;
    nonMergeCommitCount += 1;
    if (isUserFacingReleaseNoteItem(commit.subject)) {
      entries.push({ kind: "commit", subject: commit.subject });
    }
  }

  let lines = formatForkReleaseNoteEntries(entries);
  if (lines.length === 0) {
    lines = [
      nonMergeCommitCount === 0
        ? `- Built from ${options.sourceCommit}.`
        : "- No user-facing changes in this build.",
    ];
  }
  NodeFS.writeFileSync(options.output, `${lines.join("\n")}\n`);
  return { lines, previousTag };
}

if (import.meta.main) {
  const { values } = NodeUtil.parseArgs({
    options: {
      version: { type: "string" },
      commit: { type: "string" },
      output: { type: "string" },
    },
  });
  if (!values.version || !values.commit || !values.output) {
    throw new Error(
      "Usage: node scripts/write-fork-release-notes.ts --version VERSION --commit COMMIT --output FILE",
    );
  }
  const result = writeForkReleaseNotes({
    version: values.version,
    sourceCommit: values.commit,
    output: values.output,
  });
  console.log(
    result.previousTag
      ? `Notes cover ${result.previousTag}..${values.commit}.`
      : `No earlier Nightly tag; notes cover the last ${FALLBACK_COMMIT_COUNT} commits.`,
  );
}
