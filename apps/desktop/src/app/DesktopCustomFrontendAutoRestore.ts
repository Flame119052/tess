import { normalizeFullCommitSha } from "@t3tools/shared/checkoutCommit";

/**
 * Nightly builds are cut from this repository (see scripts/build-desktop-artifact.ts, whose
 * staged package.json names it as the homepage), so its commit graph is the one that can prove
 * a dev commit has landed in the installed build.
 */
export const NIGHTLY_REPOSITORY = "Flame119052/tess";

export type CommitContainment = "contains" | "not-contains" | "unknown";

export interface AutoRestoreInput {
  readonly commitSha: string | undefined;
  readonly pinned: boolean;
  readonly buildCommitSha: string | undefined;
  readonly containment: CommitContainment;
}

export function compareUrl(input: {
  readonly repository: string;
  readonly devCommitSha: string;
  readonly buildCommitSha: string;
}): string {
  return `https://api.github.com/repos/${input.repository}/compare/${input.devCommitSha}...${input.buildCommitSha}`;
}

/** Maps a GitHub compare `status` (dev…build) to containment of the dev commit in the build. */
export function containmentFromCompareStatus(status: unknown): CommitContainment {
  if (status === "identical" || status === "ahead") return "contains";
  if (status === "behind" || status === "diverged") return "not-contains";
  return "unknown";
}

/**
 * Containment of `devCommitSha` in `buildCommitSha`. Equality needs no network. Otherwise only
 * the compare status counts as proof: a missing commit (unpushed local work), an offline
 * failure or an unrecognized status stays "unknown" so the custom frontend is kept.
 */
export function resolveContainment(input: {
  readonly devCommitSha: string | undefined;
  readonly buildCommitSha: string | undefined;
  readonly compareStatus?: unknown;
}): CommitContainment {
  const devCommitSha = input.devCommitSha ? normalizeFullCommitSha(input.devCommitSha) : undefined;
  const buildCommitSha = input.buildCommitSha
    ? normalizeFullCommitSha(input.buildCommitSha)
    : undefined;
  if (!devCommitSha || !buildCommitSha) return "unknown";
  if (devCommitSha === buildCommitSha) return "contains";
  return containmentFromCompareStatus(input.compareStatus);
}

/**
 * Auto-restore fires only on positive proof: a stamped, unpinned selection whose commit the
 * installed build already contains. `pinned` is set when the user explicitly re-chooses a
 * frontend right after an auto-restore, so the notice does not repeat on every launch.
 */
export function shouldAutoRestore(input: AutoRestoreInput): boolean {
  return (
    input.commitSha !== undefined &&
    normalizeFullCommitSha(input.commitSha) !== undefined &&
    !input.pinned &&
    input.buildCommitSha !== undefined &&
    input.containment === "contains"
  );
}
