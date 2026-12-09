const BUNDLE_ID = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+$/;

const preferredLabels: Readonly<Record<string, string>> = {
  "1password": "1Password",
};

const titleCase = (value: string) =>
  value
    .split(/\s+/)
    .filter((word) => word.length > 0)
    .map((word) => `${word.charAt(0).toUpperCase()}${word.slice(1)}`)
    .join(" ");

/** The one name a person should see for an app they typed as a name or a bundle identifier. */
export function awarenessAppLabel(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) return trimmed;
  const name = BUNDLE_ID.test(trimmed) ? (trimmed.split(".").at(-1) ?? trimmed) : trimmed;
  const readable = titleCase(name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[-_]+/g, " "));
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
