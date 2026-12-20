// oxlint-disable effecttsgo/node-builtin-import -- Tests drive the synchronous reader against real temporary directories.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  checkoutHeadCommitTimeSeconds,
  checkoutTreeState,
  findCheckoutCommitSha,
  lookupPackedRef,
  normalizeFullCommitSha,
  parseGitDirFile,
  parseGitHead,
} from "./checkoutCommit.ts";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const tempDirs: string[] = [];

const makeTempDir = () => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-checkout-commit-"));
  tempDirs.push(directory);
  return directory;
};

const writeFile = (filePath: string, text: string) => {
  NodeFS.mkdirSync(NodePath.dirname(filePath), { recursive: true });
  NodeFS.writeFileSync(filePath, text, "utf8");
};

afterEach(() => {
  for (const directory of tempDirs.splice(0)) {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});

describe("checkoutCommit parsers", () => {
  it("normalizes full commit SHAs and rejects short or non-hex values", () => {
    expect(normalizeFullCommitSha(`  ${"A".repeat(40)} `)).toBe("a".repeat(40));
    expect(normalizeFullCommitSha("abc1234")).toBeUndefined();
    expect(normalizeFullCommitSha("g".repeat(40))).toBeUndefined();
  });

  it("parses HEAD as a ref or a detached commit", () => {
    expect(parseGitHead("ref: refs/heads/main\n")).toEqual({ kind: "ref", ref: "refs/heads/main" });
    expect(parseGitHead(`${SHA_B}\n`)).toEqual({ kind: "commit", commitSha: SHA_B });
    expect(parseGitHead("ref: HEAD")).toBeUndefined();
    expect(parseGitHead("")).toBeUndefined();
  });

  it("parses gitdir files and packed refs", () => {
    expect(parseGitDirFile("gitdir: /elsewhere/.git/worktrees/x\n")).toBe(
      "/elsewhere/.git/worktrees/x",
    );
    expect(parseGitDirFile("nothing here")).toBeUndefined();
    const packed = `# pack-refs\n${SHA_A} refs/heads/main\n^${SHA_B}\n${SHA_B} refs/heads/dev\n`;
    expect(lookupPackedRef(packed, "refs/heads/main")).toBe(SHA_A);
    expect(lookupPackedRef(packed, "refs/heads/dev")).toBe(SHA_B);
    expect(lookupPackedRef(packed, "refs/heads/missing")).toBeUndefined();
    expect(lookupPackedRef(undefined, "refs/heads/main")).toBeUndefined();
  });
});

describe("findCheckoutCommitSha", () => {
  it("walks up from a nested folder to a regular checkout with a loose ref", () => {
    const root = makeTempDir();
    writeFile(NodePath.join(root, ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFile(NodePath.join(root, ".git", "refs", "heads", "main"), `${SHA_A}\n`);
    const nested = NodePath.join(root, "apps", "web", "dist");
    NodeFS.mkdirSync(nested, { recursive: true });

    expect(findCheckoutCommitSha(nested)).toEqual({ checkoutRoot: root, commitSha: SHA_A });
  });

  it("resolves a linked worktree through its gitdir file and commondir packed refs", () => {
    const main = makeTempDir();
    const worktree = makeTempDir();
    const gitDir = NodePath.join(main, ".git", "worktrees", "feature");
    writeFile(NodePath.join(main, ".git", "packed-refs"), `${SHA_B} refs/heads/feature\n`);
    writeFile(NodePath.join(gitDir, "commondir"), "../..\n");
    writeFile(NodePath.join(gitDir, "HEAD"), "ref: refs/heads/feature\n");
    writeFile(NodePath.join(worktree, ".git"), `gitdir: ${gitDir}\n`);

    expect(findCheckoutCommitSha(NodePath.join(worktree, "apps", "web"))).toEqual({
      checkoutRoot: worktree,
      commitSha: SHA_B,
    });
  });

  it("reads a detached HEAD directly", () => {
    const root = makeTempDir();
    writeFile(NodePath.join(root, ".git", "HEAD"), `${SHA_A}\n`);
    expect(findCheckoutCommitSha(root)).toEqual({ checkoutRoot: root, commitSha: SHA_A });
  });

  it("returns the start directory without a commit outside any checkout", () => {
    const root = makeTempDir();
    expect(findCheckoutCommitSha(root)).toEqual({ checkoutRoot: root, commitSha: undefined });
  });
});

describe("checkoutTreeState", () => {
  const git = (root: string, args: string[]) =>
    NodeChildProcess.execFileSync("git", ["-C", root, ...args], { encoding: "utf8" });

  const makeRepo = () => {
    const root = makeTempDir();
    git(root, ["init", "-q", "-b", "main"]);
    git(root, ["config", "user.email", "test@example.com"]);
    git(root, ["config", "user.name", "Test"]);
    writeFile(NodePath.join(root, "README.md"), "hi\n");
    git(root, ["add", "README.md"]);
    git(root, ["commit", "-q", "-m", "initial"]);
    return root;
  };

  it("reports clean after a commit and dirty for edits or untracked files", () => {
    const root = makeRepo();
    expect(checkoutTreeState(root)).toBe("clean");
    expect(checkoutHeadCommitTimeSeconds(root)).toBeGreaterThan(0);

    writeFile(NodePath.join(root, "README.md"), "changed\n");
    expect(checkoutTreeState(root)).toBe("dirty");

    expect(checkoutTreeState(makeTempDir())).toBe("unknown");
    expect(checkoutHeadCommitTimeSeconds(makeTempDir())).toBeUndefined();
  });
});
