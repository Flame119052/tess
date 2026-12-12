#!/usr/bin/env bash
set -euo pipefail

[[ "$GITHUB_REPOSITORY" == "Flame119052/tess" && "$GITHUB_REF" == refs/heads/main &&
   "$VERIFY_RESULT" == success && "$PREPARE_RESULT" == success ]] || exit 1
[[ "$GITHUB_EVENT_NAME" == schedule && ( -z "$DRY_RUN" || "$DRY_RUN" == false ) ||
   "$GITHUB_EVENT_NAME" == workflow_dispatch && "$DRY_RUN" == false ]] || exit 1
git fetch "$RUNNER_TEMP/upstream-sync/candidate.bundle" "refs/heads/$SYNC_BRANCH"
test "$(git rev-parse FETCH_HEAD)" = "$CANDIDATE"
test "$(git show -s --format=%P "$CANDIDATE")" = "$GITHUB_SHA $UPSTREAM"
git fetch origin refs/heads/main
if git merge-base --is-ancestor "$CANDIDATE" FETCH_HEAD; then
  echo "The verified merge is already on main." >> "$GITHUB_STEP_SUMMARY"
  exit 0
fi
if [[ "$(git rev-parse FETCH_HEAD)" != "$GITHUB_SHA" ]]; then
  echo "Fork main advanced while checks were running. Run sync again." >&2
  exit 1
fi
# This is public workflow metadata. The job has no actions:read grant.
if ! git diff --quiet "$GITHUB_SHA" "$CANDIDATE"; then
  workflow="https://api.github.com/repos/$GITHUB_REPOSITORY/actions/workflows/fork-release.yml"
  if ! state=$(curl --fail --silent --show-error --retry 2 --max-time 15 "$workflow" | jq -er .state) || [[ "$state" != active ]]; then
    reason="GitHub could not confirm that Fork Release is active. Check the workflow before retrying the sync. Main is unchanged."
    echo "$reason" >&2
    echo "reason=$reason" >> "$GITHUB_OUTPUT"
    exit 1
  fi
fi
# The verified first parent is the lease value, so a successful update is a fast-forward.
if ! git push --force-with-lease="refs/heads/main:$GITHUB_SHA" origin "$CANDIDATE:refs/heads/main"; then
  git fetch origin refs/heads/main
  git merge-base --is-ancestor "$CANDIDATE" FETCH_HEAD
fi
echo "Merged upstream $UPSTREAM into main at $CANDIDATE." >> "$GITHUB_STEP_SUMMARY"
