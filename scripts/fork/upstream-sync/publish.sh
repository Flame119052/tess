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
# The verified first parent is the lease value, so a successful update is a fast-forward.
if ! git push --force-with-lease="refs/heads/main:$GITHUB_SHA" origin "$CANDIDATE:refs/heads/main"; then
  git fetch origin refs/heads/main
  git merge-base --is-ancestor "$CANDIDATE" FETCH_HEAD
fi
echo "Merged upstream $UPSTREAM into main at $CANDIDATE." >> "$GITHUB_STEP_SUMMARY"
