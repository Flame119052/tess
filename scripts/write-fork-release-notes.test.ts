// @effect-diagnostics nodeBuiltinImport:off - builds a real git fixture.

import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

import {
  formatForkReleaseNoteEntries,
  writeForkReleaseNotes,
  type ForkReleaseNoteEntry,
} from "./write-fork-release-notes.ts";

const commitEntries = (subjects: ReadonlyArray<string>): ReadonlyArray<ForkReleaseNoteEntry> =>
  subjects.map((subject) => ({ kind: "commit", subject }));

describe("formatForkReleaseNoteEntries", () => {
  it("drops internal fork noise from the real 20261202.1834 range", () => {
    const lines = formatForkReleaseNoteEntries(
      commitEntries([
        "fix(fork): fork releases carry T3 Connect's public sign-in config",
        "fix(fork): t3-ship remembers launch checks that failed",
        "fix(fork): a failed release typecheck names its failing tasks",
        "fix(desktop): t3-ship handoff tests typecheck again",
        "fix(fork): release typecheck runs one package at a time so it stops running out of memory",
        "test(server): reproduce stale peer loopback routes",
        "fix(server): remove stale peer loopback routes",
        "fix(client-runtime): provider sync keeps which ACP agent a provider runs and skips machine-only agents",
        "fix(server): a malformed saved peer route cannot break route filtering",
        "test(providers): reproduce passive probe regressions",
        "fix(providers): keep ACP health checks passive and diagnosable",
        "fix(provider-devin): move usage scans off the event loop",
        "fix(providers): keep periodic provider checks as before; fix sync, scan and peer-route review findings",
      ]),
    );

    expect(lines).toEqual([
      "- fix(server): remove stale peer loopback routes",
      "- fix(client-runtime): provider sync keeps which ACP agent a provider runs and skips machine-only agents",
      "- fix(server): a malformed saved peer route cannot break route filtering",
      "- fix(providers): keep ACP health checks passive and diagnosable",
      "- fix(provider-devin): move usage scans off the event loop",
    ]);
  });

  it("keeps only the newest position of a repeated subject", () => {
    expect(
      formatForkReleaseNoteEntries(
        commitEntries(["fix: shared change", "fix: other change", "fix: shared change"]),
      ),
    ).toEqual(["- fix: other change", "- fix: shared change"]);
  });
});

describe("writeForkReleaseNotes", () => {
  it("folds a large upstream merge into one summary line", () => {
    const cwd = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fork-release-notes-"));
    const git = (args: ReadonlyArray<string>) =>
      NodeChildProcess.execFileSync("git", [...args], { cwd });
    const commitFile = (path: string, contents: string, subject: string) => {
      NodeFS.writeFileSync(NodePath.join(cwd, path), contents);
      git(["add", path]);
      git(["commit", "-m", subject]);
    };

    try {
      git(["init", "-b", "main"]);
      git(["config", "user.name", "Fixture"]);
      git(["config", "user.email", "fixture@example.com"]);
      commitFile("base.txt", "base\n", "fix(server): base change");
      git(["tag", "v0.1.12-nightly.20261201.1"]);

      git(["checkout", "-b", "upstream-main"]);
      for (let index = 1; index <= 10; index += 1) {
        commitFile("upstream.txt", `${index}\n`, `fix(web): upstream change ${index}`);
      }
      git(["checkout", "main"]);
      git([
        "merge",
        "--no-ff",
        "upstream-main",
        "-m",
        "Merge remote-tracking branch 'upstream/main'",
      ]);
      commitFile("fork.txt", "fork\n", "fix(server): fork change");

      const output = NodePath.join(cwd, "notes.md");
      const result = writeForkReleaseNotes({
        version: "0.1.12-nightly.20261202.1",
        sourceCommit: "HEAD",
        output,
        cwd,
      });

      expect(result.previousTag).toBe("v0.1.12-nightly.20261201.1");
      expect(result.lines).toEqual([
        "- Synced 10 changes from upstream T3 Code",
        "- fix(server): fork change",
      ]);
      expect(NodeFS.readFileSync(output, "utf8")).toBe(`${result.lines.join("\n")}\n`);
    } finally {
      NodeFS.rmSync(cwd, { recursive: true, force: true });
    }
  });
});
