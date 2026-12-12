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
  [/\b(?:scheduled tasks?|automations?)\b/i, "Scheduled tasks"],
  [/\b(?:right.to.left|high contrast|screen readers?|Arabic and Hebrew)\b/i, "Accessibility"],
  [/\b(?:pending approvals?|pull requests?|diffs?|reviews?)\b/i, "Review"],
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
    .trim();
  const rtl =
    /^A right-to-left ([a-z ]+) reads right to left( in [a-z ]+| when [a-z ]+)?\.?$/i.exec(text);
  if (rtl)
    text = `In Arabic and Hebrew, the ${rtl[1]} now reads in the correct direction${rtl[2] ?? ""}.`;
  const download =
    /^Cancel (?:pending |unfinished )?(image|video) downloads when (the player closes|previews close)\.?$/i.exec(
      text,
    );
  if (download)
    text = `Closing ${download[1] === "image" ? "an image" : "a video"} preview now stops the download.`;
  // Only surface a short user action or observable result. Technical subjects stay in the comparison.
  if (
    !plainText(text) ||
    text.length > 155 ||
    /^(?:Keep|Show|Preserve|Restore|Allow|Offer|Fix|Prevent|Support|Ensure|Add|Remove|Make|Update|Move|Block|Change)\b/.test(
      text,
    ) ||
    /[a-z][A-Z]\w/.test(text.replace(/GitHub|OpenAI|OpenCode|macOS|iOS/g, "")) ||
    /[\\/{}=;:]|\b(?:T3 Connect|Nitro|Clerk|relay|IPC|RPC|API|SDK|ACP|MCP|SSR|SQL|CSS|DOM|CI|CLI|HTTP|JSON|OAuth|hooks?|tokens?|cache|event loop|refactor|renderers?|schemas?|fixtures?|tests?|builds?|workflows?|regression|dependency|refspecs?|dispatcher|paged out|auto-settle|un-settles?|native subagents?)\b/i.test(
      text,
    ) ||
    !/\b(?:can|now|no longer|stays|keeps|shows|opens|remembers|appears|reads|works|stops|starts|returns|saves|offers|matches|supports|preserves)\b|^(?:Use|Choose|Select|Tap|Drag|Press|Open|Click|Turn on|Right-click) /i.test(
      text,
    )
  )
    return;
  const topic = topics.find(([pattern]) => pattern.test(text))?.[1];
  if (!topic) return;
  const title = mobile ? "Mobile" : topic;
  return `**${title}** ${text}${/[.!?]$/.test(text) ? "" : "."}`;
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
  const notes = new Map<string, string>();
  const entries = log.slice(1).split("\0\0");
  for (const record of entries) {
    const [, subject, ...paths] = record.split("\0");
    if (!subject) continue;
    const shipped = paths
      .map((path) => path.trimStart())
      .filter(
        (path) =>
          (!changed || changed.has(path)) &&
          /^(?:apps\/(?:web|desktop|mobile|server)|packages\/[^/]+)\/src\//.test(path) &&
          !/\/(?:i18n|__tests__|fixtures)\/|\.(?:test|spec|stories)\./.test(path),
      );
    if (!shipped.length) continue;
    const item = automaticHighlight(
      subject,
      shipped.every((path) => path.startsWith("apps/mobile/")),
    );
    if (item) {
      const key = item.split("**")[1] ?? item;
      if (!notes.has(key)) notes.set(key, item);
      if (notes.size === MAX_ITEMS) break;
    }
  }
  return [...notes.values()];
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
  const highlights = new Map<string, string>();
  const guides = new Set<string>();
  for (const file of fragments.toReversed()) {
    const [brief = "", ...guide] = git(cwd, "show", `${source}:${file}`).split(/^## /m);
    if (guide.length) guides.add(file);
    for (const line of brief.split("\n")) {
      if (!line || line.startsWith("# ")) continue;
      const item = line.slice(2);
      if (!/^- \*\*[^*]{1,42}\*\* [^*]+[.!?]$/.test(line) || !plainText(item.replaceAll("**", "")))
        throw new Error(
          `${file} needs a short plain-language bullet with a bold title and a sentence.`,
        );
      highlights.set(releaseNoteItemKey(item), item);
    }
  }
  const items = highlights.size
    ? [...highlights.values()]
    : automaticNotes(cwd, revisions, changed);
  if (!items.length) items.push("**Maintenance** There are no new feature notes for this update.");
  const lines = items.slice(0, MAX_ITEMS).map((item) => `- ${item}`);
  const history = base
    ? `${REPOSITORY}/compare/${base}...${source}`
    : `${REPOSITORY}/commits/${source}`;
  const body = [
    "## What's new in Tess",
    "",
    ...lines,
    "",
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
