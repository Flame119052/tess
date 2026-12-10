const BUNDLE_ID = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+$/;

const preferredLabels: Readonly<Record<string, string>> = {
  "1password": "1Password",
};

const titleCase = (value: string) =>
  value
    .split(/\s+/)
    .filter((word) => word.length > 0)
    // Only capitalize words that are entirely lowercase, so `iPhone` and `macOS` keep their shape.
    .map((word) =>
      word === word.toLowerCase() ? `${word.charAt(0).toUpperCase()}${word.slice(1)}` : word,
    )
    .join(" ");

/** The one name a person should see for an app they typed as a name or a bundle identifier. */
export function awarenessAppLabel(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) return trimmed;
  const name = BUNDLE_ID.test(trimmed) ? (trimmed.split(".").at(-1) ?? trimmed) : trimmed;
  const readable = titleCase(name.replace(/[-_]+/g, " "));
  return preferredLabels[readable.toLowerCase()] ?? readable;
}

export function awarenessAppKey(value: string): string {
  return awarenessAppLabel(value).toLowerCase();
}

export interface AwarenessAppGroup {
  readonly key: string;
  readonly label: string;
  readonly values: readonly string[];
}

/** Defaults carry both `1password` and its bundle identifier; one chip should represent both. */
export function groupAwarenessApps(apps: readonly string[]): ReadonlyArray<AwarenessAppGroup> {
  const groups = new Map<string, { key: string; label: string; values: string[] }>();
  for (const raw of apps) {
    const value = raw.trim();
    if (value.length === 0) continue;
    const key = awarenessAppKey(value);
    const existing = groups.get(key);
    if (existing) {
      if (!existing.values.includes(value)) existing.values.push(value);
      continue;
    }
    groups.set(key, { key, label: awarenessAppLabel(value), values: [value] });
  }
  return [...groups.values()];
}

export interface AwarenessAppObservation {
  readonly appName: string;
  readonly bundleId: string | null;
}

/** Recent apps as the names the server compares against, so an exclusion actually matches. */
export function recentAwarenessApps(
  entries: ReadonlyArray<AwarenessAppObservation>,
): ReadonlyArray<string> {
  const seen = new Set<string>();
  const apps: string[] = [];
  for (const entry of entries) {
    const app = entry.appName.trim() || (entry.bundleId ?? "").trim();
    if (app.length === 0) continue;
    const key = awarenessAppKey(app);
    if (seen.has(key)) continue;
    seen.add(key);
    apps.push(app);
  }
  return apps;
}

const AWARENESS_RETENTION_OPTIONS: readonly number[] = [1, 3, 7, 14, 30, 90];

/** The lengths a person can pick, plus the one already saved if it is not one of them. */
export function awarenessRetentionOptions(currentDays: number): readonly number[] {
  if (!Number.isInteger(currentDays) || currentDays < 1) return AWARENESS_RETENTION_OPTIONS;
  return AWARENESS_RETENTION_OPTIONS.includes(currentDays)
    ? AWARENESS_RETENTION_OPTIONS
    : [...AWARENESS_RETENTION_OPTIONS, currentDays].toSorted((a, b) => a - b);
}

/** Recent apps as friendly names, minus anything already excluded. */
export function awarenessAppSuggestions(
  recent: readonly string[],
  excluded: readonly string[],
): ReadonlyArray<string> {
  const excludedKeys = new Set(excluded.map(awarenessAppKey));
  const seen = new Set<string>();
  const suggestions: string[] = [];
  for (const raw of recent) {
    const label = awarenessAppLabel(raw);
    if (label.length === 0) continue;
    const key = label.toLowerCase();
    if (excludedKeys.has(key) || seen.has(key)) continue;
    seen.add(key);
    suggestions.push(label);
  }
  return suggestions;
}
