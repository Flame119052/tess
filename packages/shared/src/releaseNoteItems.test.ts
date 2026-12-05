import { describe, expect, it } from "vite-plus/test";

import {
  isUserFacingReleaseNoteItem,
  releaseNoteItemKey,
  releaseNoteItemText,
} from "./releaseNoteItems.ts";

describe("isUserFacingReleaseNoteItem", () => {
  it.each([
    "test(server): reproduce stale peer loopback routes",
    "docs(fork): shipping rules for agents",
    "chore(ci): pin the release runner",
    "fix(fork): release typecheck runs one package at a time",
    "fix(desktop): tess-ship handoff tests typecheck again",
    "fix(providers): keep periodic provider checks as before; fix sync, scan and peer-route review findings",
  ])("drops internal work: %s", (item) => {
    expect(isUserFacingReleaseNoteItem(item)).toBe(false);
  });

  it.each([
    "feat(web): a provider switched on in one machine is switched on in the others",
    "fix(server): remove stale peer loopback routes",
    "perf(server): read less history",
    "Synced 42 changes from upstream T3 Code",
    "Link machines (beta).",
  ])("keeps user-facing work: %s", (item) => {
    expect(isUserFacingReleaseNoteItem(item)).toBe(true);
  });

  it("keeps a product change with a mixed fork and product scope", () => {
    expect(
      isUserFacingReleaseNoteItem("fix(fork,desktop): the update button names the staged build"),
    ).toBe(true);
  });
});

describe("releaseNoteItemKey", () => {
  it("ignores formatting, case, whitespace, and final punctuation", () => {
    expect(releaseNoteItemKey("**Fix:**  update stalls.")).toBe(
      releaseNoteItemKey("fix: update stalls"),
    );
  });
});

describe("releaseNoteItemText", () => {
  it("drops the commit type and scope and starts with a capital", () => {
    expect(releaseNoteItemText("fix(server): remove stale peer loopback routes")).toBe(
      "Remove stale peer loopback routes",
    );
    expect(releaseNoteItemText("feat!: voice mode")).toBe("Voice mode");
    expect(releaseNoteItemText("Synced 10 changes from upstream T3 Code")).toBe(
      "Synced 10 changes from upstream T3 Code",
    );
  });

  it("treats a prefixed and a plain subject as the same item", () => {
    expect(releaseNoteItemKey("fix(server): update stalls")).toBe(
      releaseNoteItemKey("Update stalls"),
    );
  });
});
