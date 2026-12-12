import { describe, expect, it } from "vite-plus/test";

import {
  normalizeDesktopUpdateReleaseNotes,
  stagedDesktopUpdateReleaseNotes,
} from "./releaseNotes.ts";

describe("normalizeDesktopUpdateReleaseNotes", () => {
  it("shows the newest changes and counts all real changes", () => {
    const result = normalizeDesktopUpdateReleaseNotes(
      [
        "- feat: first change",
        "- fix: second change",
        "- fix: third change",
        "- fix: fourth change",
        "- fix: fifth change",
        "- fix: sixth change",
        "- fix: seventh change",
        "- fix: eighth change",
        "- fix(web): keep long task drawers usable on small screens by @human in #8313",
        "- fix(opencode): handle child approvals, stops, and model catalogs by @human in #8480",
        "## New Contributors",
        "- @human made their first contribution in #8435",
        "**Full Changelog**: https://github.com/pingdotgg/t3code/compare/old...new",
      ].join("\n"),
      "0.0.36-nightly.20260828.1213",
      "nightly",
    );

    expect(result).toEqual({
      releaseNotes: [
        {
          version: "0.0.36-nightly.20260828.1213",
          releasedAt: "2026-08-28",
          items: [
            "Handle child approvals, stops, and model catalogs by @human in #8480",
            "Keep long task drawers usable on small screens by @human in #8313",
            "Eighth change",
            "Seventh change",
            "Sixth change",
            "Fifth change",
            "Fourth change",
            "Third change",
          ],
          totalItems: 10,
        },
      ],
      omittedReleaseCount: 0,
    });
  });

  it("filters internal fork noise from the real 20261202.1834 notes", () => {
    const result = normalizeDesktopUpdateReleaseNotes(
      `<ul>
<li>fix(fork): fork releases carry public build config</li>
<li>fix(fork): tess-ship remembers launch checks that failed</li>
<li>fix(fork): a failed release typecheck names its failing tasks</li>
<li>fix(desktop): tess-ship handoff tests typecheck again</li>
<li>fix(fork): release typecheck runs one package at a time so it stops running out of memory</li>
<li>test(server): reproduce stale peer loopback routes</li>
<li>fix(server): remove stale peer loopback routes</li>
<li>fix(client-runtime): provider sync keeps which ACP agent a provider runs and skips machine-only agents</li>
<li>fix(server): a malformed saved peer route cannot break route filtering</li>
<li>test(providers): reproduce passive probe regressions</li>
<li>fix(providers): keep ACP health checks passive and diagnosable</li>
<li>fix(provider-devin): move usage scans off the event loop</li>
<li>fix(providers): keep periodic provider checks as before; fix sync, scan and peer-route review findings</li>
</ul>`,
      "0.1.12-nightly.20261202.1834",
      "nightly",
    );

    expect(result).toEqual({
      releaseNotes: [
        {
          version: "0.1.12-nightly.20261202.1834",
          releasedAt: "2026-12-02",
          items: [
            "Move usage scans off the event loop",
            "Keep ACP health checks passive and diagnosable",
            "A malformed saved peer route cannot break route filtering",
            "Provider sync keeps which ACP agent a provider runs and skips machine-only agents",
            "Remove stale peer loopback routes",
          ],
          totalItems: 5,
        },
      ],
      omittedReleaseCount: 0,
    });
  });

  it("excludes a GitHub HTML contributor section", () => {
    const result = normalizeDesktopUpdateReleaseNotes(
      "<h2>What's Changed</h2><ul><li>Older fix</li><li>Newer fix</li></ul>" +
        "<h2>New Contributors</h2><ul><li>@human made their first contribution</li></ul>" +
        "<h2>Full Changelog</h2>",
      "1.2.3",
      "latest",
    );

    expect(result).toEqual({
      releaseNotes: [{ version: "1.2.3", items: ["Newer fix", "Older fix"], totalItems: 2 }],
      omittedReleaseCount: 0,
    });
  });

  it("reads a generated summary as a note and skips the folded full list", () => {
    const fixes = Array.from({ length: 9 }, (_, index) => `- Fix ${index + 1} (#${index + 1})`);
    const result = normalizeDesktopUpdateReleaseNotes(
      [
        "**v1.2.4** · 12 changes from 3 contributors",
        "## Highlights",
        "Link machines (beta).",
        "## Fixes",
        ...fixes,
        "- test(server): reproduce an internal regression (#99)",
        "<details>",
        "<summary>Full changelog</summary>",
        "* fix: raw entry by @human in https://github.com/pingdotgg/t3code/pull/1",
        "</details>",
      ].join("\n"),
      "1.2.4",
      "latest",
      "2026-10-29T10:00:00.000Z",
    );

    expect(result.releaseNotes).toEqual([
      {
        version: "1.2.4",
        releasedAt: "2026-10-29T10:00:00.000Z",
        stats: "12 changes from 3 contributors",
        intro: "Link machines (beta).",
        items: fixes.map((_, index) => `Fix ${index + 1}`),
        totalItems: 10,
      },
    ]);
  });

  it.each([
    "**v1.2.4** · 3 changes from 2 contributors\n- **One-time tasks.** Pick a date.\n\n### Plus 2 more bug fixes and performance improvements.",
    "<p><strong>v1.2.4</strong> · 3 changes from 2 contributors</p><ul><li><strong>One-time tasks.</strong> Pick a date.</li></ul><h3>Plus 2 more bug fixes and performance improvements.</h3>",
  ])("keeps highlight labels and the remaining change count from the feed", (summary) => {
    const { releaseNotes } = normalizeDesktopUpdateReleaseNotes(
      summary + "\n<details><summary>Full changelog</summary>raw list</details>",
      "1.2.4",
      "latest",
    );
    expect(releaseNotes).toEqual([
      {
        version: "1.2.4",
        stats: "3 changes from 2 contributors",
        items: ["**One-time tasks.** Pick a date."],
        totalItems: 1,
        footer: "Plus 2 more bug fixes and performance improvements.",
      },
    ]);
  });

  it("does not count Markdown or HTML section headings as changes", () => {
    const newChanges = Array.from({ length: 8 }, (_, index) => `New change ${index + 1}`);
    const oldChanges = Array.from({ length: 8 }, (_, index) => `Old change ${index + 1}`);
    const result = normalizeDesktopUpdateReleaseNotes(
      [
        { version: "1.2.4", note: ["### Features", ...newChanges].join("\n- ") },
        {
          version: "1.2.3",
          note: `<h3>Fixes</h3><ul>${oldChanges.map((change) => `<li>${change}</li>`).join("")}</ul>`,
        },
      ],
      "1.2.4",
      "latest",
    );

    expect(result.releaseNotes).toEqual([
      { version: "1.2.4", items: newChanges.toReversed(), totalItems: 8 },
      { version: "1.2.3", items: oldChanges.toReversed(), totalItems: 8 },
    ]);
  });

  it("drops repeated items from older skipped releases", () => {
    const result = normalizeDesktopUpdateReleaseNotes(
      [
        { version: "1.2.4", note: "- fix: shared change\n- fix: newest change" },
        { version: "1.2.3", note: "- fix: shared change\n- fix: older change" },
        { version: "1.2.2", note: "- fix: shared change" },
      ],
      "1.2.4",
      "latest",
    );

    expect(result.releaseNotes).toEqual([
      {
        version: "1.2.4",
        items: ["Newest change", "Shared change"],
        totalItems: 2,
      },
      { version: "1.2.3", items: ["Older change"], totalItems: 1 },
    ]);
  });

  it("reads handwritten notes with their own <details> as a list", () => {
    const result = normalizeDesktopUpdateReleaseNotes(
      "- Older fix\n- Newer fix\n<details><summary>Logs</summary>\n- hidden\n</details>",
      "1.2.3",
      "latest",
    );

    expect(result.releaseNotes).toEqual([
      { version: "1.2.3", items: ["hidden", "Logs", "Newer fix", "Older fix"], totalItems: 4 },
    ]);
  });

  it("dates the offered release from the feed and older nightlies by their build day", () => {
    const result = normalizeDesktopUpdateReleaseNotes(
      [
        { version: "0.0.41-nightly.20260914.1707", note: "- Nightly change 2" },
        { version: "0.0.41-nightly.20260913.1700", note: "- Nightly change 1" },
      ],
      "0.0.41-nightly.20260914.1707",
      "nightly",
      "2026-09-14T18:30:00.000Z",
    );

    expect(result.releaseNotes.map(({ releasedAt }) => releasedAt)).toEqual([
      "2026-09-14T18:30:00.000Z",
      "2026-09-13",
    ]);
  });

  it("drops releases from other trains before grouping on nightly", () => {
    const releaseNotes = [
      { version: "0.0.41-preview.20260914.1683", note: "- Maintainer test build" },
      { version: "0.0.41-preview.20260913.1669", note: "- Maintainer test build" },
      { version: "0.0.41-nightly.20260914.1707", note: "- Nightly change 2" },
      { version: "0.0.41-nightly.20260914.1700", note: "- Nightly change 1" },
    ];

    const result = normalizeDesktopUpdateReleaseNotes(
      releaseNotes,
      "0.0.41-nightly.20260914.1707",
      "nightly",
    );

    expect(result.releaseNotes.map(({ version }) => version)).toEqual([
      "0.0.41-nightly.20260914.1707",
      "0.0.41-nightly.20260914.1700",
    ]);
    expect(result.omittedReleaseCount).toBe(0);
  });

  // regression: #11753 prerelease entries leaked into a channel's update changelog
  it("keeps only stable releases on the latest channel", () => {
    const result = normalizeDesktopUpdateReleaseNotes(
      [
        { version: "0.0.42", note: "- Stable change" },
        { version: "0.0.42-nightly.20260915.1710", note: "- Nightly change" },
      ],
      "0.0.42",
      "latest",
    );

    expect(result.releaseNotes.map(({ version }) => version)).toEqual(["0.0.42"]);
  });

  it("counts valid groups before applying the six-release limit", () => {
    const releaseNotes = [
      { version: "1.3.9", note: "- Change 9" },
      { version: "1.3.8", note: "Full changelog: https://example.com/compare/x...y" },
      { version: "1.3.7", note: "- Change 7" },
      { version: "1.3.6", note: "- Change 6" },
      { version: "1.3.5", note: "- Change 5" },
      { version: "1.3.4", note: "- Change 4" },
      { version: "1.3.3", note: "- Change 3" },
      { version: "1.3.2", note: "- Change 2" },
    ];

    const result = normalizeDesktopUpdateReleaseNotes(releaseNotes, "1.3.9", "latest");

    expect(result.releaseNotes.map(({ version }) => version)).toEqual([
      "1.3.9",
      "1.3.7",
      "1.3.6",
      "1.3.5",
      "1.3.4",
      "1.3.3",
    ]);
    expect(result.omittedReleaseCount).toBe(1);
  });

  it("ignores malformed and empty entries instead of throwing", () => {
    const result = normalizeDesktopUpdateReleaseNotes(
      [
        { version: "1.2.3", note: "- Valid change" },
        { version: "1.2.2", note: "" },
        { version: 42, note: "- Bad version type" },
        { version: "1.2.1", note: { html: "<p>object note</p>" } },
        "not an object",
        null,
      ],
      "1.2.3",
      "latest",
    );

    expect(result).toEqual({
      releaseNotes: [{ version: "1.2.3", items: ["Valid change"], totalItems: 1 }],
      omittedReleaseCount: 0,
    });
  });

  it("keeps unsupported entities literal, including out-of-range and Object.prototype names", () => {
    const result = normalizeDesktopUpdateReleaseNotes(
      "- Broken entity &#9999999999;\n- Mentions &constructor; and &toString;",
      "1.0.0",
      "latest",
    );
    expect(result).toEqual({
      releaseNotes: [
        {
          version: "1.0.0",
          items: ["Mentions &constructor; and &toString;", "Broken entity &#9999999999;"],
          totalItems: 2,
        },
      ],
      omittedReleaseCount: 0,
    });
  });

  it("ignores the Full Changelog paragraph that ends GitHub's generated notes", () => {
    const fullChangelog = (from: string, to: string) =>
      `<p><strong>Full Changelog</strong>: <a class="commit-link" href="https://github.com/pingdotgg/t3code/compare/v${from}...v${to}"><tt>v${from}...v${to}</tt></a></p>`;
    const result = normalizeDesktopUpdateReleaseNotes(
      [
        {
          version: "0.1.3-nightly.20261024.3604",
          note: fullChangelog("0.1.3-nightly.20261023.3592", "0.1.3-nightly.20261024.3604"),
        },
        {
          version: "0.1.3-nightly.20261023.3592",
          note:
            "<h2>What's Changed</h2>\n<ul>\n" +
            '<li>fix(web): A by <a href="https://github.com/a">@a</a> in <a href="https://github.com/pingdotgg/t3code/pull/1">#1</a></li>\n' +
            '<li>fix(web): B by <a href="https://github.com/b">@b</a> in <a href="https://github.com/pingdotgg/t3code/pull/2">#2</a></li>\n' +
            "<li>Full Changelog: links open in the browser in #3</li>\n" +
            "</ul>\n" +
            fullChangelog("0.1.3-nightly.20261023.3579", "0.1.3-nightly.20261023.3592"),
        },
      ],
      "0.1.3-nightly.20261024.3604",
      "nightly",
    );

    expect(result).toEqual({
      releaseNotes: [
        {
          version: "0.1.3-nightly.20261023.3592",
          items: [
            "Full Changelog: links open in the browser in #3",
            "B by @b in #2",
            "A by @a in #1",
          ],
          releasedAt: "2026-10-23",
          totalItems: 3,
        },
      ],
      omittedReleaseCount: 0,
    });
  });

  it("does not split a surrogate pair when truncating a long item", () => {
    const result = normalizeDesktopUpdateReleaseNotes(
      `- ${"a".repeat(215)} 🚀 trailing text`,
      "1.2.3",
      "latest",
    );

    const item = result.releaseNotes[0]?.items[0];
    expect(item).toBe(`${"a".repeat(215)}...`);
    expect(item?.isWellFormed()).toBe(true);
  });
});

describe("Nightly highlights", () => {
  it("keeps the same instructions and order from the feed and the staged Mac update", () => {
    const version = "0.1.14-nightly.20261212.1300";
    const items = [
      "**Thread groups** Turn on Settings → Labs → Thread groups for each machine.",
      "**Reasoning effort** Choose Persistent next to the model.",
    ] as const;
    const body = [
      "## What's new in Tess",
      "",
      "### T3 upstream updates",
      `- ${items[0]}`,
      "### Tess updates",
      `- ${items[1]}`,
      "",
      "<details><summary>Full changelog</summary>",
      "- internal change",
      "</details>",
      "[How to use these features](https://example.invalid)",
    ].join("\n");
    const feed = normalizeDesktopUpdateReleaseNotes(body, version, "nightly");
    const staged = stagedDesktopUpdateReleaseNotes([
      { version, subjects: ["T3 upstream updates", items[0], "Tess updates", items[1]] },
    ]);
    expect(staged.releaseNotes[0]?.upstreamItemCount).toBe(1);
    expect(feed.releaseNotes[0]?.upstreamItemCount).toBe(1);
    expect(feed.releaseNotes[0]?.totalItems).toBe(2);
    expect(staged.releaseNotes[0]?.items).toEqual(items);
    expect(feed.releaseNotes[0]?.items).toEqual(items);
  });

  it("keeps a single-source release in its own section after deduplication", () => {
    const groups = stagedDesktopUpdateReleaseNotes([
      { version: "1.0.3", subjects: ["T3 upstream updates", "New chat menu"] },
      {
        version: "1.0.2",
        subjects: ["T3 upstream updates", "New chat menu", "Tess updates", "New voice setting"],
      },
      { version: "1.0.1", subjects: ["Original build"] },
    ]);
    expect(groups.releaseNotes.map((note) => note.upstreamItemCount)).toEqual([1, 0, undefined]);
  });

  it("hides commit titles from old stages and bounds repeated history", () => {
    const subjects = Array.from({ length: 20 }, (_, index) => `**Feature ${index}** Try this.`);
    const staged = stagedDesktopUpdateReleaseNotes([
      {
        version: "1.0.9",
        subjects: [
          "fix(server): sync provider state",
          "chore: bump version",
          ...subjects,
          ...subjects,
        ],
      },
      { version: "1.0.8", subjects: ["Merge branch 'fix'", ...subjects] },
      ...Array.from({ length: 7 }, (_, index) => ({
        version: `1.0.${7 - index}`,
        subjects: [`Change ${index}`],
      })),
    ]);
    expect(staged.releaseNotes).toHaveLength(6);
    expect(staged.releaseNotes[0]?.items).toEqual(subjects.slice(0, 8));
    expect(staged.releaseNotes[0]?.totalItems).toBe(20);
    expect(staged.omittedReleaseCount).toBe(2);
  });
});
