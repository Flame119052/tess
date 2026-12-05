const COMMIT_PREFIX = /^([a-z]+)(?:\(([^)]*)\))?!?:/i;

const INTERNAL_COMMIT_TYPES = new Set([
  "build",
  "chore",
  "ci",
  "docs",
  "refactor",
  "style",
  "test",
]);
const INTERNAL_COMMIT_SCOPES = new Set(["ci", "fork", "release", "releases"]);
const INTERNAL_CHANGE_TEXT = [
  /\breview findings?\b/i,
  /\bt(?:ess|3)-ship handoff\b/i,
  /\brelease workflow\b/i,
];

export function isUserFacingReleaseNoteItem(item: string): boolean {
  const trimmed = item.trim();
  if (trimmed === "") return false;
  const commit = COMMIT_PREFIX.exec(trimmed);
  if (commit) {
    const type = commit[1]?.toLowerCase();
    if (type !== undefined && INTERNAL_COMMIT_TYPES.has(type)) return false;
    const scopes = commit[2]
      ?.split(",")
      .map((scope) => scope.trim().toLowerCase())
      .filter((scope) => scope !== "");
    if (
      scopes !== undefined &&
      scopes.length > 0 &&
      scopes.every((scope) => INTERNAL_COMMIT_SCOPES.has(scope))
    ) {
      return false;
    }
  }
  return !INTERNAL_CHANGE_TEXT.some((pattern) => pattern.test(trimmed));
}

export function releaseNoteItemText(item: string): string {
  const trimmed = item.trim();
  const text = trimmed.replace(COMMIT_PREFIX, "").trim();
  return text === trimmed ? text : text.charAt(0).toUpperCase() + text.slice(1);
}

export function releaseNoteItemKey(item: string): string {
  return releaseNoteItemText(item.replace(/[*_`#]/g, ""))
    .toLowerCase()
    .replace(/[*_`#]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[.!\s]+$/g, "");
}
