#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import -- The release job has no dependencies installed.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeUtil from "node:util";
import {
  isUserFacingReleaseNoteItem,
  releaseNoteItemKey,
  releaseNoteItemText,
} from "../packages/shared/src/releaseNoteItems.ts";

const REPOSITORY = "https://github.com/Flame119052/tess";
const NOTES = "docs/fork/releases/";
const MAX_ITEMS = 8;
const FALLBACK_COMMIT_COUNT = 20;

function git(cwd: string, ...args: string[]) {
  return NodeChildProcess.execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
}

function resolveCommit(cwd: string, ref: string) {
  return git(cwd, "rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`).trim();
}

function previousNightly(cwd: string, version: string, source: string) {
  return git(cwd, "tag", "--merged", source, "--list", "v*-nightly.*", "--sort=-v:refname")
    .split("\n")
    .find((tag) => tag !== `v${version}` && /^v\d+\.\d+\.\d+-nightly\.\d{8}\.\d+$/.test(tag));
}

const topics: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(?:queued?|follow-up) (?:messages?|prompts?)\b/i, "Message queue"],
  [/\b(?:dictation|microphone|voice input)\b/i, "Dictation"],
  [/\bread aloud\b/i, "Read Aloud"],
  [/\bthread groups?\b/i, "Thread groups"],
  [/^Press F\d+\b/i, "Keyboard"],
  [/\b(?:subagents?|each agent)\b/i, "Agents"],
  [/\b(?:scheduled tasks?|automations?)\b/i, "Scheduled tasks"],
  [/\b(?:right.to.left|high contrast|screen readers?|Arabic and Hebrew)\b/i, "Accessibility"],
  [/\b(?:pending approvals?|pull requests?|diffs?|reviews?)\b/i, "Review"],
  [/\b(?:attachment|attached)\b/i, "Attachments"],
  [/\b(?:previews?|videos?|images?|attachments?|photos?)\b/i, "Previews"],
  [/\b(?:sidebar|pinned|archived|snoozed)\b/i, "Sidebar"],
  [/\b(?:threads?|chats?|replies|messages?|drafts?|composer)\b/i, "Chat"],
  [/\b(?:terminals?|shortcuts?|keyboard)\b/i, "Keyboard and terminal"],
  [/\b(?:files?|folders?|projects?|branches)\b/i, "Projects"],
  [/\b(?:models?|providers?|usage|limits?|reasoning|effort)\b/i, "Models and usage"],
  [/\bsettings\b/i, "Settings"],
];

function plainText(text: string) {
  return text.length <= 200 && !/[\p{Cc}\p{Cf}<>`*_[\]@#]|https?:|www\./iu.test(text);
}

function automaticHighlight(subject: string, mobile: boolean) {
  if (
    !/^(?:feat|fix|perf)(?:\([^)]+\))?!?: /i.test(subject) ||
    !isUserFacingReleaseNoteItem(subject)
  )
    return;
  let text = releaseNoteItemText(subject)
    .replace(/\s*\(#\d+\)\.?$/, "")
    .trim()
    .replace(/^(?:Let (?:users|people)|Allow (?:users|people) to) ([a-z])/, "You can now $1")
    .replace(
      /^F6 and Shift\+F6 keep main chat and side chat areas in order\.?$/i,
      "Press F6 to move through the main chat and then the side chat. Shift+F6 goes back.",
    )
    .replace(
      /^Show subagents inline with work\b.*$/i,
      "Expand the work summary in a chat to see each agent and open its timeline.",
    )
    .replace(
      /^A long right-to-left ([a-z]+) name in sidebar rows keeps its start\.?$/i,
      "The sidebar now shows the start of long $1 names in right-to-left languages.",
    )
    .replace(
      /^Switching chats no longer discards composer undo history\.?$/i,
      "You can now undo edits to a draft after switching chats.",
    )
    .replace(/\bcomposer\b/g, "message box")
    .replace(
      /^A partial \.git folder no longer turns a multi-repo project into one repository\.?$/,
      "Projects with several repositories now keep them separate even if Git setup is incomplete.",
    )
    .replace(
      /^Keep Edit from here when only parent history is paged out\.?$/,
      "In a forked chat, you can use Edit from here without loading the original thread’s history.",
    );
  const rtl =
    /^A right-to-left ([a-z ]+) reads right to left( in [a-z ]+| when [a-z ]+)?\.?$/i.exec(text);
  if (rtl) text = `A right-to-left ${rtl[1]} now displays correctly${rtl[2] ?? ""}.`;
  const download =
    /^Cancel (?:pending |unfinished )?(image|video) downloads when (the player closes|previews close)\.?$/i.exec(
      text,
    );
  if (download)
    text = `Closing ${download[1] === "image" ? "an image" : "a video"} preview now stops the download.`;
  if (/^feat\b/i.test(subject))
    text = text
      .replace(
        /^Dictation cleans ([A-Z][a-z]+) transcripts with .+$/,
        "Dictation now cleans up $1 transcripts.",
      )
      .replace(
        /^Prewarm the speech model on mic intent\b.*$/i,
        "Dictation now gets ready when you hover over or focus the microphone.",
      )
      .replace(
        /^Show machine icons in the (\w+) environment filter\.?$/i,
        "In $1, icons now help you tell your machines apart when filtering threads.",
      )
      .replace(/^Show (.+) in (the .+)$/, "You can now see $1 in $2")
      .replace(
        /^Add (?:a )?setting to (?:disable|turn off) ([a-z][a-z -]*)\.?$/i,
        "You can now turn off $1 in Settings.",
      )
      .replace(/^Take attachment photos inside /, "Take and attach photos from ")
      .replace(
        /^(Quote|Reorder|Rename|Pin|Unpin|Search|Find|Take|Drag|Drop|Save|Copy|Paste|Filter|Group) /,
        (verb) => `You can now ${verb.toLowerCase()}`,
      );
  // Only surface a short user action or observable result. Technical subjects stay in the comparison.
  if (
    !plainText(text) ||
    text.length > 155 ||
    /(?:^|\s)\.[a-z][\w-]*\b/i.test(text) ||
    /^(?:Keep|Show|Preserve|Restore|Allow|Offer|Fix|Prevent|Support|Ensure|Add|Remove|Make|Update|Move|Block|Change|Skip|Avoid)\b/.test(
      text,
    ) ||
    /[a-z][A-Z]\w/.test(text.replace(/GitHub|OpenAI|OpenCode|macOS|iOS/g, "")) ||
    /[\\/{}=;:]|\b(?:T3 Connect|Nitro|Clerk|relay|PCM16|prewarm|tagger|IPC|RPC|API|SDK|ACP|MCP|SSR|SQL|CSS|DOM|CI|CLI|HTTP|JSON|OAuth|hooks?|tokens?|cache|event loop|refactor|renderers?|schemas?|fixtures?|tests?|builds?|workflows?|regression|dependency|refspecs?|dispatcher|paged out|auto-settle|un-settles?|native subagents?)\b/i.test(
      text,
    ) ||
    !/\b(?:can|now|no longer|stays|keeps|shows|opens|remembers|appears|reads|works|stops|starts|returns|saves|offers|matches|supports|preserves)\b|^(?:Use|Choose|Select|Tap|Drag|Press|Open|Click|Expand|Turn on|Right-click) /i.test(
      text,
    )
  )
    return;
  const topic = topics.find(([pattern]) => pattern.test(text))?.[1];
  if (!topic) return;
  const title = mobile ? "Mobile" : topic;
  return `**${title}** ${text}${/[.!?]$/.test(text) ? "" : "."}`;
}

// The second parent of a sync is the exact upstream tip. A regular Tess merge can
// contain both histories, so commit prefixes and author names cannot establish origin.
function upstreamCommits(cwd: string, revisions: string[]) {
  const ids = new Set<string>();
  const merges = git(
    cwd,
    "log",
    "--merges",
    "--format=%P%x09%s%x09%(trailers:key=T3-Upstream,valueonly)",
    ...revisions,
  );
  for (const line of merges.split("\n")) {
    const [parents = "", subject, marker] = line.split("\t");
    const [base, tip, extra] = parents.split(" ");
    if (
      !base ||
      !tip ||
      extra ||
      (marker ? marker !== tip : subject !== "chore(sync): merge upstream T3 Code")
    )
      continue;
    for (const id of git(cwd, "rev-list", "--no-merges", `${base}..${tip}`).trim().split("\n")) {
      if (id) ids.add(id);
    }
  }
  return ids;
}

function automaticNotes(cwd: string, revisions: string[], changed: Set<string> | undefined) {
  const log = git(
    cwd,
    "log",
    "--no-merges",
    "--no-renames",
    "-z",
    "--format=%x00%H%x00%s",
    "--name-only",
    ...revisions,
    "--",
    "apps",
    "packages",
  );
  const upstream = upstreamCommits(cwd, revisions);
  const bySource = { t3: new Map<string, string>(), tess: new Map<string, string>() };
  const entries = log
    .slice(1)
    .split("\0\0")
    .map((record) => record.split("\0"));
  const isFeature = (entry: string[]) => /^feat\b/i.test(entry[1] ?? "");
  for (const [id, subject, ...paths] of entries.sort(
    (a, b) => Number(isFeature(b)) - Number(isFeature(a)),
  )) {
    if (!id || !subject) continue;
    const notes = upstream.has(id) ? bySource.t3 : bySource.tess;
    if (notes.size >= MAX_ITEMS) continue;
    const shipped = paths
      .map((path) => path.trimStart())
      .filter(
        (path) =>
          (!changed || changed.has(path)) &&
          /^(?:apps\/(?:web|desktop|mobile|server)|packages\/[^/]+)\/src\//.test(path) &&
          !/\/(?:i18n|__tests__|fixtures)\/|\.(?:test|spec|stories)\./.test(path),
      );
    if (!shipped.length) continue;
    // The saved preference survives on Tess even when the relay and its controls are absent.
    if (
      /\bpush notifications?\b/i.test(subject) &&
      shipped.every((path) => path === "apps/mobile/src/persistence/mobile-preferences.ts")
    )
      continue;
    const item = automaticHighlight(
      subject,
      shipped.every((path) => path.startsWith("apps/mobile/")),
    );
    if (item) {
      const key = item.split("**")[1] ?? item;
      if (!notes.has(key)) notes.set(key, item);
    }
  }
  return {
    t3: [...bySource.t3.values()],
    tess: [...bySource.tess.values()],
    hasUpstream: upstream.size > 0,
  };
}

export function writeForkReleaseNotes(options: {
  readonly version?: string;
  readonly base?: string;
  readonly sourceCommit: string;
  readonly output: string;
  readonly cwd?: string;
}) {
  const cwd = options.cwd ?? process.cwd();
  const source = resolveCommit(cwd, options.sourceCommit);
  const previousTag = options.version ? previousNightly(cwd, options.version, source) : undefined;
  const base = options.base ? resolveCommit(cwd, options.base) : previousTag;
  const revisions = base ? [`${base}..${source}`] : ["-n", String(FALLBACK_COMMIT_COUNT), source];
  const changed = base
    ? new Set(git(cwd, "diff", "--no-renames", "--name-only", "-z", base, source).split("\0"))
    : undefined;
  const fragments = (
    base
      ? git(
          cwd,
          "diff",
          "--no-renames",
          "--diff-filter=A",
          "--name-only",
          base,
          source,
          "--",
          NOTES,
        )
      : git(cwd, "ls-tree", "-r", "--name-only", source, "--", NOTES)
  )
    .split("\n")
    .filter((file) => /^docs\/fork\/releases\/[a-z0-9-]+\.md$/.test(file));
  const highlights = { t3: new Map<string, string>(), tess: new Map<string, string>() };
  const guides = new Set<string>();
  for (const file of fragments.toReversed()) {
    const brief = git(cwd, "show", `${source}:${file}`);
    let section = highlights.tess;
    for (const line of brief.split("\n")) {
      if (!line || line.startsWith("# ")) continue;
      if (line === "## T3 upstream updates" || line === "## Tess updates") {
        section = line === "## Tess updates" ? highlights.tess : highlights.t3;
        continue;
      }
      if (line.startsWith("## ")) {
        guides.add(file);
        break;
      }
      const item = line.slice(2);
      if (!/^- \*\*[^*]{1,42}\*\* [^*]+[.!?]$/.test(line) || !plainText(item.replaceAll("**", "")))
        throw new Error(
          `${file} needs a short plain-language bullet with a bold title and a sentence.`,
        );
      section.set(releaseNoteItemKey(item), item);
    }
  }
  const auto =
    highlights.t3.size && highlights.tess.size
      ? { t3: [], tess: [], hasUpstream: true }
      : automaticNotes(cwd, revisions, changed);
  const t3 = highlights.t3.size ? [...highlights.t3.values()] : auto.t3;
  const tess = highlights.tess.size ? [...highlights.tess.values()] : auto.tess;
  if (auto.hasUpstream && !t3.length)
    t3.push("**Maintenance** This T3 update has no new feature notes.");
  if (!t3.length && !tess.length)
    tess.push("**Maintenance** There are no new feature notes for this update.");
  const upstreamLines = t3
    .slice(0, MAX_ITEMS - Math.min(tess.length, MAX_ITEMS / 2))
    .map((item) => `- ${item}`);
  const tessLines = tess.slice(0, MAX_ITEMS - upstreamLines.length).map((item) => `- ${item}`);
  const lines = [...upstreamLines, ...tessLines];
  const history = base
    ? `${REPOSITORY}/compare/${base}...${source}`
    : `${REPOSITORY}/commits/${source}`;
  const body = [
    "## What's new in Tess",
    "",
    ...(upstreamLines.length ? ["### T3 upstream updates", "", ...upstreamLines, ""] : []),
    ...(tessLines.length ? ["### Tess updates", "", ...tessLines, ""] : []),
    ...(!options.base
      ? [
          "<details><summary>Full changelog</summary>",
          "",
          `[View all changes on GitHub](${history})`,
          "",
          "</details>",
          "",
          ...[...guides].map(
            (guide) => `[How to use these features](${REPOSITORY}/blob/${source}/${guide})`,
          ),
        ]
      : []),
  ];
  NodeFS.writeFileSync(options.output, `${body.join("\n").trimEnd()}\n`);
  return { lines, previousTag };
}

if (import.meta.main) {
  const { values } = NodeUtil.parseArgs({
    options: {
      version: { type: "string" },
      base: { type: "string" },
      commit: { type: "string" },
      output: { type: "string" },
    },
  });
  if (Boolean(values.version) === Boolean(values.base) || !values.commit || !values.output) {
    throw new Error(
      "Usage: node scripts/write-fork-release-notes.ts (--version VERSION | --base BASE) --commit COMMIT --output FILE",
    );
  }
  writeForkReleaseNotes({
    ...(values.version ? { version: values.version } : {}),
    ...(values.base ? { base: values.base } : {}),
    sourceCommit: values.commit,
    output: values.output,
  });
}
