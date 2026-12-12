// oxlint-disable effecttsgo/node-builtin-import -- Test the actual repository and tag selection.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { writeForkReleaseNotes } from "./write-fork-release-notes.ts";

function fixture() {
  const cwd = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fork-release-notes-"));
  onTestFinished(() => NodeFS.rmSync(cwd, { recursive: true, force: true }));
  const output = NodePath.join(cwd, "body.md");
  const git = (...args: string[]) =>
    NodeChildProcess.execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const commit = (path: string, subject: string, text = subject) => {
    const file = NodePath.join(cwd, path);
    NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
    NodeFS.writeFileSync(file, text);
    git("add", path);
    git("commit", "-qm", subject);
    return git("rev-parse", "HEAD");
  };
  git("init", "-qb", "main");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  const base = commit("apps/web/src/chat.ts", "feat(web): chats now open instantly");
  const previousTag = "v0.1.14-nightly.20261210.1510";
  git("tag", previousTag);
  const notes = (sourceCommit = "HEAD", daily = false) => ({
    ...writeForkReleaseNotes({
      cwd,
      output,
      sourceCommit,
      ...(daily ? { base } : { version: "0.1.14-nightly.20261212.1200" }),
    }),
    body: NodeFS.readFileSync(output, "utf8"),
  });
  return { git, commit, notes, previousTag };
}

describe("Tess release notes", () => {
  it("uses only new instructions at the exact release commit and links the complete history", () => {
    const { commit, git, notes, previousTag } = fixture();
    const file = "docs/fork/releases/threads.md";
    const bullet = "- **Threads** Right-click a thread and choose Add to group.";
    commit("apps/web/src/chat.ts", "fix(web): chats now remember their titles");
    const source = commit(
      file,
      "docs: announce groups",
      `# Try groups\n\n${bullet}\n\n## Organize\n\nDetails.\n`,
    );
    git("tag", "v0.1.14-nightly.20261212.1200");
    commit(file, "docs: clarify", "- **Older** This edit belongs to the old guide.");
    const result = notes(source);
    expect(result.previousTag).toBe(previousTag);
    expect(result.lines).toEqual([bullet]);
    expect(result.body).toContain(`/compare/${previousTag}...${source}`);
    expect(result.body).toContain(`/blob/${source}/${file}`);
    expect(result.body).not.toContain("Details.");
    git("tag", "v0.1.14-nightly.20261213.1200");
    expect(notes().body).not.toContain("Older");
  });

  it("summarizes an actual sync once, ignoring omitted code, tests, jargon and reverted changes", () => {
    const { git, commit, notes } = fixture();
    git("switch", "-qc", "upstream");
    commit(
      "apps/web/src/Video.tsx",
      "fix(web): cancel pending video downloads when the player closes (#54191)",
    );
    commit("apps/web/src/Video.test.tsx", "fix(web): previews now open in every tab");
    commit("apps/mobile-nitro/src/Threads.tsx", "feat(mobile): threads can now sing");
    commit(
      "apps/server/src/session.ts",
      "fix(server): project import now uses sessionDir (#54179)",
    );
    commit(
      "apps/server/src/project.ts",
      "fix(server): a partial .git folder no longer turns a multi-repo project into one repository (#54220)",
    );
    commit(
      "apps/mobile-nitro/src/features/settings/ScheduledTasksScreen.tsx",
      "fix(mobile): a new scheduled task can move back after its environment disconnects (#54164)",
    );
    commit(
      "apps/web/src/thread.ts",
      "fix(web): keep Edit from here when only parent history is paged out (#54176)",
    );
    commit(
      "apps/web/src/sidebar.ts",
      "fix(web): a right-to-left thread title reads right to left in the link picker (#54195)",
    );
    commit(
      "apps/web/src/link.ts",
      "fix(web): a right-to-left archived thread title reads right to left (#54202)",
    );
    commit(
      "apps/web/src/secret.ts",
      "fix(web): threads now use [my server](https://example.invalid)",
    );
    commit("apps/web/src/chat.ts", "feat(web): chat now opens on another machine");
    git("switch", "-q", "main");
    commit("scripts/tool.ts", "fix(fork): Nightly builds faster");
    git("merge", "--no-ff", "--no-commit", "upstream");
    git("restore", "--source=HEAD", "--worktree", "--staged", "--", "apps/web/src/chat.ts");
    git("commit", "-qm", "chore(sync): merge upstream T3 Code");
    const release = notes();
    const daily = notes("HEAD", true);
    expect(daily.lines).toEqual(release.lines);
    expect(daily.body).toContain("### T3 upstream updates");
    expect(daily.body).not.toContain("### Tess updates");
    expect(daily.lines).toHaveLength(4);
    expect(daily.body).toContain("**Accessibility**");
    expect(daily.body).toContain(
      "**Projects** Projects with several repositories now keep them separate even if Git setup is incomplete.",
    );
    expect(daily.body).not.toContain("scheduled task");
    expect(daily.body).toContain(
      "**Chat** In a forked chat, you can use Edit from here without loading the original thread’s history.",
    );
    expect(daily.body).toContain("**Previews** Closing a video preview now stops the download.");
    expect(daily.body).not.toMatch(
      /#54|sessionDir|example.invalid|another machine|GitHub|\bsing\b/,
    );
    expect(release.body).toContain("<details><summary>Full changelog</summary>");
  });

  it("explains inline agents without advertising unavailable mobile push settings", () => {
    const { commit, git, notes } = fixture();
    git("switch", "-qc", "upstream");
    commit(
      "apps/mobile/src/persistence/mobile-preferences.ts",
      "feat(mobile): push notifications can skip finished turns and only fire when a thread needs you (#53147)",
    );
    commit(
      "apps/web/src/components/chat/TimelineV2EventRow.tsx",
      "fix(chat): show subagents inline with work on web, desktop and mobile (#54172)",
    );
    git("switch", "-q", "main");
    git("merge", "--no-ff", "-m", "chore(sync): merge upstream T3 Code", "upstream");
    expect(notes().lines).toEqual([
      "- **Agents** Expand the work summary in a chat to see each agent and open its timeline.",
    ]);
  });

  it("accepts a manual upstream label only when it matches the second parent", () => {
    const { commit, git, notes } = fixture();
    git("switch", "-qc", "upstream");
    const tip = commit("apps/web/src/video.ts", "fix(web): videos now start faster");
    git("switch", "-q", "main");
    commit("apps/web/src/voice.ts", "feat(web): dictation now works offline");
    git(
      "merge",
      "--no-ff",
      "-m",
      "Bring in T3 video fixes",
      "-m",
      `T3-Upstream: ${tip}`,
      "upstream",
    );
    const release = notes().body;
    expect(release).toContain("### T3 upstream updates\n\n- **Previews** Videos now start faster.");
    expect(release).toContain("### Tess updates\n\n- **Dictation** Dictation now works offline.");
    git(
      "commit",
      "--amend",
      "-qm",
      "Bring in T3 video fixes",
      "-m",
      `T3-Upstream: ${git("rev-parse", "HEAD^1")}`,
    );
    expect(notes().body).not.toContain("### T3 upstream updates");
  });

  it("leads with things people can try even when a smaller fix landed later", () => {
    const { commit, notes } = fixture();
    commit(
      "apps/web/src/files.ts",
      "feat(files): quote selected lines in the composer and highlight them in chat (#52099)",
    );
    commit("apps/web/src/chat.ts", "fix(web): chat now opens faster");
    commit(
      "apps/mobile/src/camera.ts",
      "feat(mobile): take attachment photos inside the composer (#53997)",
    );
    commit("apps/web/src/queue.ts", "feat(web): reorder queued messages");
    commit("apps/web/src/internal.ts", "feat(web): move chat RPC hooks to the API");
    const release = notes().body;
    expect(release).toContain(
      "**Chat** You can now quote selected lines in the message box and highlight them in chat.",
    );
    expect(release).toContain(
      "**Mobile** You can now take and attach photos from the message box.",
    );
    expect(release).toContain("**Message queue** You can now reorder queued messages.");
    expect(release).not.toMatch(/RPC|#52|composer|opens faster/);
  });

  it("explains dictation and mobile features without naming the implementation", () => {
    const { commit, notes } = fixture();
    commit(
      "apps/server/src/voice.ts",
      "feat(server): dictation cleans English transcripts with the Hex cleanup tagger (#53104)",
    );
    commit(
      "apps/mobile/src/chats.ts",
      "feat(mobile): show machine icons in the Chats environment filter (#54144)",
    );
    const release = notes().body;
    expect(release).toContain("**Dictation** Dictation now cleans up English transcripts.");
    expect(release).toContain(
      "**Mobile** In Chats, icons now help you tell your machines apart when filtering threads.",
    );
    expect(release).not.toMatch(/Hex|tagger|#53|environment filter/);
    commit(
      "apps/web/src/speech.ts",
      "feat(voice): prewarm the speech model on mic intent and send finish with the last frame (#53103)",
    );
    expect(notes().body).toContain(
      "**Dictation** Dictation now gets ready when you hover over or focus the microphone.",
    );
  });

  it("shows new attachment settings and explains undo across chats", () => {
    const { commit, notes } = fixture();
    commit(
      "apps/web/src/settings.ts",
      "feat(clients): add setting to disable image attachment resizing (#52130)",
    );
    commit(
      "apps/web/src/drafts.ts",
      "fix(web): switching chats no longer discards composer undo history (#54197)",
    );
    expect(notes().lines).toEqual([
      "- **Attachments** You can now turn off image attachment resizing in Settings.",
      "- **Chat** You can now undo edits to a draft after switching chats.",
    ]);
  });

  it("shows the keyboard shortcut and keeps engineering instructions out of chat highlights", () => {
    const { commit, notes } = fixture();
    commit(
      "apps/server/src/history.ts",
      "perf(server): skip history reads when recording a new thread (#54238)",
    );
    commit(
      "apps/web/src/lib/workspaceFocus.ts",
      "fix(web): F6 and Shift+F6 keep main chat and side chat areas in order (#54299)",
    );
    expect(notes().lines).toEqual([
      "- **Keyboard** Press F6 to move through the main chat and then the side chat. Shift+F6 goes back.",
    ]);
  });

  it("explains optional device controls and readable sidebar names", () => {
    const { commit, notes } = fixture();
    commit(
      "apps/web/src/dictation.ts",
      "fix(voice): let users turn off dictation on this device (#54148)",
    );
    commit(
      "apps/web/src/sidebar.ts",
      "fix(web): a long right-to-left project name in sidebar rows keeps its start (#54247)",
    );
    expect(notes().body).toContain("**Dictation** You can now turn off dictation on this device.");
    expect(notes().body).toContain(
      "**Accessibility** The sidebar now shows the start of long project names in right-to-left languages.",
    );
  });

  it("does not publish build plumbing or unsanitized Markdown", () => {
    const { commit, notes } = fixture();
    commit("apps/web/src/chat.ts", "fix(web): chat now uses RPC hooks");
    commit("apps/server/src/peer.ts", "fix(server): remove stale peer loopback routes");
    commit("apps/web/src/log.ts", "fix(web): threads now mention @someone");
    expect(notes().lines).toEqual([
      "- **Maintenance** There are no new feature notes for this update.",
    ]);
    commit("docs/fork/releases/guide.md", "docs: add highlights", "- **News** Use <script>.");
    expect(() => notes()).toThrow("plain-language bullet");
  });

  it("caps highlights and keeps a useful first release when there is no earlier tag", () => {
    const { commit, git, notes, previousTag } = fixture();
    git("tag", "-d", previousTag);
    const bullets = Array.from(
      { length: 10 },
      (_, index) => `- **Topic ${index}** Check the sidebar.`,
    );
    commit(
      "docs/fork/releases/guide.md",
      "docs: first release",
      [bullets[0], ...bullets].join("\n"),
    );
    expect(notes().lines).toEqual(bullets.slice(0, 8));
    expect(notes().body).toContain("/commits/");
  });
});

it("keeps upstream and Tess notes separate even when the same developer changes the same area", () => {
  const { git, commit, notes } = fixture();
  git("switch", "-qc", "upstream");
  const tip = commit("apps/web/src/threads.ts", "feat(web): threads can now move between projects");
  git("switch", "-q", "main");
  commit("apps/web/src/effort.ts", "feat(web): chats now remember your chosen effort");
  git(
    "merge",
    "--no-ff",
    "-qm",
    "chore(sync): merge upstream T3 Code",
    "-m",
    `T3-Upstream: ${tip}`,
    "upstream",
  );
  const mixed = notes();
  expect(mixed.body).toMatch(
    /### T3 upstream updates[\s\S]+Threads can now move[\s\S]+### Tess updates[\s\S]+Chats now remember/,
  );
  commit(
    "docs/fork/releases/effort.md",
    "docs: how to use effort",
    "## Tess updates\n\n- **Effort** Use the bars by the model.",
  );
  const curated = notes();
  expect(curated.body).toMatch(
    /### T3 upstream updates[\s\S]+Threads can now move[\s\S]+### Tess updates[\s\S]+Use the bars/,
  );
  expect(curated.body).not.toContain("Chats now remember");
});
