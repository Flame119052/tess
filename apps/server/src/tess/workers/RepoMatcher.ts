// oxlint-disable effecttsgo/global-date -- Use wall time to compare persisted project timestamps when a caller supplies no clock.
import type { T3Project } from "./T3Contracts.ts";

/** What is in front of Krishay when he speaks (Issue #15 fills this). */
export type ScreenContext = {
  appName?: string;
  windowTitle?: string;
  url?: string;
  path?: string;
  selectedText?: string;
};

/** How Tess talks about one repo, and the words that point at it. */
export type RepoProfile = {
  spokenName: string;
  aliases: string[];
  keywords: string[];
};

/** One T3 project on one machine, ready to match. The same repo on the Mac and the Dell shares `repoKey`. */
export type MatchableProject = {
  key: string;
  environmentId: string | null;
  projectId: string;
  title: string;
  spokenName: string;
  workspaceRoot: string;
  repoKey: string;
  repoSlug: string | null;
  aliases: string[];
  keywords: string[];
};

export type EvidenceKind =
  | "explicit_mention"
  | "path_or_url"
  | "screen_brand"
  | "keyword"
  | "recent_thread";

export type Evidence = { kind: EvidenceKind; detail: string; weight: number };

export type RepoCandidate = {
  repoKey: string;
  spokenName: string;
  projects: MatchableProject[];
  confidence: number;
  evidence: Evidence[];
};

export type RepoMatch = {
  candidates: RepoCandidate[];
  best: RepoCandidate | null;
  needsClarification: boolean;
  question: string | null;
};

export type RecentThread = { repoKey: string; updatedAt: number };

export type MatchInput = {
  request: string;
  screen?: ScreenContext | undefined;
  recent?: RecentThread[];
  now?: number;
};

export type MatchOptions = { minConfidence?: number; ambiguityMargin?: number };

const KRISHAY_REPO_PROFILES: Record<string, RepoProfile> = {
  t3code: {
    spokenName: "Tess",
    aliases: ["t3 code", "t3code", "t3"],
    keywords: [
      "t3.codes",
      "apps/server",
      "apps/web",
      "apps/desktop",
      "packages/contracts",
      "voice hud",
    ],
  },
  "tess-music": {
    spokenName: "Tess Music",
    aliases: ["tess music", "tess-music"],
    keywords: ["spotify", "apple music", "playlist", "now playing"],
  },
  "study-command-center": {
    spokenName: "VERITY",
    aliases: ["verity", "study command center", "study app"],
    keywords: ["flashcard", "flashcards", "obsidian", "vault", "study"],
  },
  kstack: {
    spokenName: "kstack",
    aliases: ["kstack", "k stack", "the harness"],
    keywords: ["skill.md", "playbook"],
  },
  tessa: { spokenName: "Tessa", aliases: ["tessa"], keywords: [] },
  "lira-dev": { spokenName: "Lira", aliases: ["lira", "lira dev"], keywords: [] },
  "dell-server": {
    spokenName: "the Dell server repo",
    aliases: ["dell server"],
    keywords: ["runbook"],
  },
};

const WEIGHT = {
  explicit: 0.95,
  slug: 0.9,
  path: 0.9,
  aliasInTitle: 0.6,
  aliasInApp: 0.35,
  screenKeyword: 0.4,
  requestKeyword: 0.45,
  recentHour: 0.25,
  recentDay: 0.1,
};
const UNMENTIONED_PENALTY = 0.4;
const HOUR = 3_600_000;

function normalize(text: string): string {
  return text
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function containsPhrase(normalizedHaystack: string, phrase: string): boolean {
  const p = normalize(phrase);
  if (!p) return false;
  const h = ` ${normalizedHaystack} `;
  return h.includes(` ${p} `) || h.includes(` ${p.replace(/ /g, "")} `);
}

function parseRepoSlug(url: string | undefined | null): string | null {
  const match = url?.match(/github\.com[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?(?=[/#?\s]|$)/i);
  return match ? `${match[1]}/${match[2]}`.toLowerCase() : null;
}

function includesSlug(text: string, slug: string): boolean {
  const escaped = slug.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^\\w.-])${escaped}($|[^\\w.-])`, "i").test(text);
}

function pathForms(workspaceRoot: string): string[] {
  const root = workspaceRoot.replace(/\/+$/, "");
  const home = root.match(/^\/(?:Users|home)\/[^/]+(\/.+)$/);
  return home ? [root, `~${home[1]}`] : [root];
}

function includesPath(text: string, root: string): boolean {
  const index = text.indexOf(root);
  if (index < 0) return false;
  const next = text[index + root.length];
  return next === undefined || /[/\s:'")\]]/.test(next);
}

function basename(path: string): string {
  return path.replace(/\/+$/, "").split("/").pop() ?? path;
}

/** Builds a matchable project from a T3 project plus Krishay's profile for that repo. */
export function toMatchableProject(
  environmentId: string | null,
  project: T3Project,
  profiles: Record<string, RepoProfile> = KRISHAY_REPO_PROFILES,
): MatchableProject {
  const identity = project.repositoryIdentity ?? null;
  const repoSlug =
    parseRepoSlug(identity?.locator?.remoteUrl) ??
    parseRepoSlug(identity?.webUrl) ??
    (identity?.owner && identity?.name ? `${identity.owner}/${identity.name}`.toLowerCase() : null);
  const dirName = basename(project.workspaceRoot);
  const repoName = identity?.name ?? repoSlug?.split("/")[1] ?? dirName;
  const profile = profiles[repoName.toLowerCase()] ?? profiles[dirName.toLowerCase()];
  const aliases = [
    ...new Set(
      [project.title, dirName, repoName, identity?.displayName, ...(profile?.aliases ?? [])].filter(
        (alias): alias is string => typeof alias === "string" && normalize(alias).length > 1,
      ),
    ),
  ];
  return {
    key: `${environmentId ?? "local"}:${project.id}`,
    environmentId,
    projectId: project.id,
    title: project.title,
    spokenName: profile?.spokenName ?? project.title,
    workspaceRoot: project.workspaceRoot,
    repoKey: (identity?.canonicalKey ?? repoSlug ?? dirName).toLowerCase(),
    repoSlug,
    aliases,
    keywords: profile?.keywords ?? [],
  };
}

function evidenceFor(project: MatchableProject, input: MatchInput, now: number): Evidence[] {
  const evidence: Evidence[] = [];
  const request = normalize(input.request);
  const screen = input.screen ?? {};
  const add = (kind: EvidenceKind, weight: number, detail: string) =>
    evidence.push({ kind, weight, detail });

  const spoken = project.aliases.find((alias) => containsPhrase(request, alias));
  if (spoken) add("explicit_mention", WEIGHT.explicit, `you said "${spoken}"`);

  const rawScreen = [screen.url, screen.path, screen.windowTitle, screen.selectedText].filter(
    (value): value is string => typeof value === "string" && value.length > 0,
  );
  if (project.repoSlug && rawScreen.some((text) => includesSlug(text, project.repoSlug!))) {
    add("path_or_url", WEIGHT.slug, `screen shows ${project.repoSlug}`);
  } else {
    const root = pathForms(project.workspaceRoot).find((form) =>
      rawScreen.some((text) => includesPath(text, form)),
    );
    if (root) add("path_or_url", WEIGHT.path, `screen shows a path in ${root}`);
  }

  const title = normalize([screen.windowTitle, screen.selectedText].filter(Boolean).join(" "));
  const app = normalize(screen.appName ?? "");
  const titleAlias = project.aliases.find((alias) => containsPhrase(title, alias));
  const appAlias = titleAlias
    ? undefined
    : project.aliases.find((alias) => containsPhrase(app, alias));
  if (titleAlias) add("screen_brand", WEIGHT.aliasInTitle, `window shows "${titleAlias}"`);
  else if (appAlias) add("screen_brand", WEIGHT.aliasInApp, `${screen.appName} is in front`);

  const screenText = normalize(
    [screen.appName, screen.windowTitle, screen.selectedText, screen.url].filter(Boolean).join(" "),
  );
  const requestKeyword = project.keywords.find((keyword) => containsPhrase(request, keyword));
  const screenKeyword = project.keywords.find((keyword) => containsPhrase(screenText, keyword));
  if (requestKeyword) add("keyword", WEIGHT.requestKeyword, `you mentioned "${requestKeyword}"`);
  else if (screenKeyword)
    add("keyword", WEIGHT.screenKeyword, `screen mentions "${screenKeyword}"`);

  const latest = Math.max(
    -Infinity,
    ...(input.recent ?? []).filter((r) => r.repoKey === project.repoKey).map((r) => r.updatedAt),
  );
  if (now - latest <= HOUR) add("recent_thread", WEIGHT.recentHour, "worked on in the last hour");
  else if (now - latest <= 24 * HOUR) add("recent_thread", WEIGHT.recentDay, "worked on today");

  return evidence;
}

function combine(evidence: Evidence[]): number {
  return 1 - evidence.reduce((miss, item) => miss * (1 - item.weight), 1);
}

function joinNames(names: string[]): string {
  return names.length <= 2
    ? names.join(" or ")
    : `${names.slice(0, -1).join(", ")}, or ${names.at(-1)}`;
}

/**
 * Ranks Krishay's repos for a spoken request. Spoken repo names beat the screen; the screen's
 * repo URL or path beats brand words; recent work only breaks ties. Close calls ask instead.
 */
export function matchRepo(
  projects: MatchableProject[],
  input: MatchInput,
  options: MatchOptions = {},
): RepoMatch {
  const minConfidence = options.minConfidence ?? 0.5;
  const margin = options.ambiguityMargin ?? 0.15;
  const now = input.now ?? Date.now();

  const byRepo = new Map<string, MatchableProject[]>();
  for (const project of projects)
    byRepo.set(project.repoKey, [...(byRepo.get(project.repoKey) ?? []), project]);

  const scored = [...byRepo.values()].map((group) => {
    const strongest = new Map<EvidenceKind, Evidence>();
    for (const item of group.flatMap((project) => evidenceFor(project, input, now))) {
      if ((strongest.get(item.kind)?.weight ?? -1) < item.weight) strongest.set(item.kind, item);
    }
    const evidence = [...strongest.values()];
    return { group, evidence, confidence: combine(evidence) };
  });
  const anyExplicit = scored.some((s) => s.evidence.some((e) => e.kind === "explicit_mention"));
  const candidates: RepoCandidate[] = scored
    .map(({ group, evidence, confidence }) => ({
      repoKey: group[0]!.repoKey,
      spokenName: group[0]!.spokenName,
      projects: group,
      evidence: evidence.sort((a, b) => b.weight - a.weight),
      confidence:
        anyExplicit && !evidence.some((e) => e.kind === "explicit_mention")
          ? confidence * UNMENTIONED_PENALTY
          : confidence,
    }))
    .filter((candidate) => candidate.confidence > 0)
    .sort((a, b) => b.confidence - a.confidence)
    .map((candidate) => ({
      ...candidate,
      confidence: Math.round(candidate.confidence * 1000) / 1000,
    }));

  const [top, second] = candidates;
  if (!top) {
    return {
      candidates,
      best: null,
      needsClarification: true,
      question: "Which project should I do this in?",
    };
  }
  const close = second !== undefined && top.confidence - second.confidence < margin;
  if (close) {
    const tied = candidates.filter((c) => top.confidence - c.confidence < margin).slice(0, 3);
    return {
      candidates,
      best: null,
      needsClarification: true,
      question: `Is this for ${joinNames(tied.map((c) => c.spokenName))}?`,
    };
  }
  if (top.confidence < minConfidence) {
    return {
      candidates,
      best: null,
      needsClarification: true,
      question: `Should I do this in ${top.spokenName}?`,
    };
  }
  return { candidates, best: top, needsClarification: false, question: null };
}
