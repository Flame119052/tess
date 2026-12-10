import { formatModelSlugName } from "@t3tools/shared/model";
import type { TessEntityHost, TessEntityTailscaleNode } from "@t3tools/contracts";
import type { useGT } from "gt-react";

import { getFormattingLocale } from "../../i18n/runtime";
import { formatRelativeTimeLabel } from "../../timestampFormat";

/** `snake_case`, `kebab-case` and `camelCase` keys read as a sentence: "rolled_back" -> "Rolled back". */
export function humanizeKey(value: string): string {
  const words = value
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_\-.]+/g, " ")
    .trim()
    .toLowerCase();
  return words.length === 0 ? value : words.charAt(0).toUpperCase() + words.slice(1);
}

const TITLE_WORD = /^[a-z][a-z0-9]*$/;
const BUILD_STAMP = /(?:[-@])(?:20\d{6}|20\d{2}-\d{2}-\d{2}(?:-v\d+)?)$/;
const LOOKS_LIKE_CODE = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;

/** "llama3.2" -> "Llama 3.2", so a family name reads the way it sounds. */
function familyWords(value: string): string {
  return value
    .replace(/([a-z])(\d)/gi, "$1 $2")
    .split(/[-_\s]+/)
    .filter((part) => part.length > 0)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

/** "7b-instruct" -> "7B Instruct": a size keeps its short form, the rest reads as words. */
function tagWords(value: string): string {
  return value
    .split(/[-_]+/)
    .filter((part) => part.length > 0)
    .map((part) =>
      /^\d+[a-z]$/.test(part)
        ? part.slice(0, -1) + part.slice(-1).toUpperCase()
        : part.charAt(0).toUpperCase() + part.slice(1),
    )
    .join(" ");
}

/** `7b-instruct` or `swe-2-1` as words a person would say. */
function idWords(value: string): string {
  const colon = value.indexOf(":");
  if (colon > 0 && !value.slice(0, colon).includes("/")) {
    const tag = value.slice(colon + 1);
    const family = familyWords(value.slice(0, colon));
    return tag.length === 0 || tag === "latest" ? family : `${family} ${tagWords(tag)}`;
  }
  if (!/^[a-z0-9][a-z0-9.\-_]*$/i.test(value) || !/[-_]/.test(value)) return value;
  const parts = value.split(/[-_]/).filter((part) => part.length > 0);
  const words: string[] = [];
  for (const part of parts) {
    const previous = words.at(-1);
    if (/^\d+$/.test(part) && previous !== undefined && /^\d+(\.\d+)*$/.test(previous)) {
      words[words.length - 1] = `${previous}.${part}`;
    } else words.push(part);
  }
  return words
    .map((word) => (TITLE_WORD.test(word) ? word.charAt(0).toUpperCase() + word.slice(1) : word))
    .join(" ");
}

/**
 * A model id as a person would say it. A name the server sent wins; known families are formatted
 * by the shared helper; download namespaces and version tags belong to the artifact, not the
 * name; anything else keeps its own words with the dashes taken out.
 */
export function friendlyModelName(
  id: string,
  known: ReadonlyArray<{ readonly id: string; readonly name: string }> = [],
): string {
  const named = known.find((model) => model.id === id)?.name.trim();
  if (named && named !== id) return named;
  // Download stamps (`-20250929`, `-2025-09-29`) belong to the artifact, not the model's name.
  const base = id.replace(BUILD_STAMP, "") || id;
  const formatted = formatModelSlugName(base);
  if (formatted !== base) {
    // `openai/gpt-6` and `claude-haiku-5-5`: the provider is picked separately, so drop its prefix.
    return formatted.slice(formatted.lastIndexOf("/") + 1).replace(/-([A-Z][a-z])/g, " $1");
  }
  const slash = base.lastIndexOf("/");
  if (slash > 0) {
    // A download namespace (`mlx-community/Qwen3-4B`) is not part of the name a person says.
    const tail = base.slice(slash + 1);
    if (tail.length > 0 && !tail.includes(".") && !/\s/.test(tail)) return idWords(tail);
    return base;
  }
  return idWords(base);
}

export function friendlyProviderName(instanceId: string, displayName?: string | null): string {
  const named = displayName?.trim();
  if (named && named !== instanceId) return named;
  const unprefixed = instanceId.replace(/^acpRegistry[-_]?/i, "");
  return humanizeKey(unprefixed || instanceId);
}

export function friendlySpeechModelName(name: string): string {
  return name
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/[-_]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const GENERATED_NAME_PATTERNS: ReadonlyArray<RegExp> = [
  /\d{5,}/,
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  /^[0-9a-f]{16,}$/i,
  /(^|[-_])(environment|env)$/i,
];

/** True for labels made by software (ids, long digit runs); real hostnames stay as the owner named them. */
export function looksGeneratedMachineName(label: string, hostId: string): boolean {
  const trimmed = label.trim();
  return trimmed === hostId || GENERATED_NAME_PATTERNS.some((pattern) => pattern.test(trimmed));
}

export type MachineNameLabels = {
  readonly mac: string;
  readonly windows: string;
  readonly linux: string;
  readonly server: string;
  readonly box: string;
  readonly phone: string;
  readonly fallback: string;
};

/** The label, the matching Tailscale name, or a plain "Linux machine" when the label is an id. */
export function friendlyMachineName(
  host: Pick<TessEntityHost, "hostId" | "label" | "kind" | "platform" | "tailscaleNodeId">,
  nodes: ReadonlyArray<Pick<TessEntityTailscaleNode, "nodeId" | "hostName">>,
  labels: MachineNameLabels,
): string {
  if (!looksGeneratedMachineName(host.label, host.hostId)) return host.label;
  const node =
    host.tailscaleNodeId == null
      ? undefined
      : nodes.find((candidate) => candidate.nodeId === host.tailscaleNodeId);
  if (node && !looksGeneratedMachineName(node.hostName, host.hostId)) return node.hostName;
  const kind =
    host.platform !== undefined && host.platform !== "unknown" ? host.platform : host.kind;
  switch (kind) {
    case "macos":
    case "mac":
    case "imac":
      return labels.mac;
    case "windows":
      return labels.windows;
    case "linux":
    case "dell":
      return labels.linux;
    case "server":
    case "vps":
      return labels.server;
    case "box":
      return labels.box;
    case "phone_or_tablet":
      return labels.phone;
    default:
      return labels.fallback;
  }
}

const SNAKE_WORD = /\b[a-z0-9]+(?:_[a-z0-9]+)+\b/g;
const REASON_PREFIX = /^[a-z0-9]+(?:_[a-z0-9]+)+:\s*/;
const BOOLEAN_TAIL = /:\s*(?:true|false)\b/g;
const URL_IN_PARENS = /\s*\((?:[a-z][a-z0-9+.-]*:\/\/)[^)]*\)/gi;
const ACCESS_LEVEL = /\b(full-access|read-only)\b/g;

/**
 * A server-written line in plain words: no `snake_case`, no `: true`, no URLs or reason codes.
 */
export function plainAuditDetail(detail: string): string {
  return detail
    .replace(REASON_PREFIX, "")
    .replace(URL_IN_PARENS, "")
    .replace(SNAKE_WORD, (word) => humanizeKey(word).toLowerCase())
    .replace(ACCESS_LEVEL, (word) => word.replace("-", " "))
    .replace(BOOLEAN_TAIL, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

/** A server refusal worth showing a person; a bare code says nothing they can act on. */
export function plainErrorMessage(message: string): string | null {
  const trimmed = message.trim();
  return trimmed.length === 0 || LOOKS_LIKE_CODE.test(trimmed) ? null : trimmed;
}

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/** "5m ago" for the last week, then a short date ("Mar 3", with the year once it is not this one). */
export function formatWhen(value: number | string, nowMs: number = Date.now()): string {
  const date = new Date(value);
  const time = date.getTime();
  if (!Number.isFinite(time)) return "";
  if (nowMs - time < WEEK_MS) return formatRelativeTimeLabel(date.toISOString(), nowMs);
  const sameYear = date.getFullYear() === new Date(nowMs).getFullYear();
  return date.toLocaleDateString(getFormattingLocale(), {
    month: "short",
    day: "numeric",
    ...(sameYear ? {} : { year: "numeric" }),
  });
}

/** The last path segment, so a file reads as "notes.md" and not as where it lives. */
export function baseName(path: string): string {
  const segments = path.split("/").filter((segment) => segment.length > 0);
  return segments.at(-1) ?? path;
}

/** Plain names for a machine whose own label is only an id. */
export function machineNameLabels(gt: ReturnType<typeof useGT>): MachineNameLabels {
  return {
    mac: gt`Mac`,
    windows: gt`Windows computer`,
    linux: gt`Linux machine`,
    server: gt`Server`,
    box: gt`Cloud box`,
    phone: gt`Phone or tablet`,
    fallback: gt`Computer`,
  };
}
