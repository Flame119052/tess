#!/usr/bin/env bash
set -euo pipefail

sync_dir=$1
operation=$2
base=$3
upstream=$4
branch=$5

fail() {
  printf '%s\n' "$1" | tee "$sync_dir/reason" >&2
  exit 1
}

if [[ "$operation" == start ]]; then
  git switch -c "$branch" "$base"
  if ! git -c merge.conflictStyle=diff3 merge --no-commit --no-ff "$upstream"; then
    [[ "$(git rev-parse --verify MERGE_HEAD)" == "$upstream" ]] ||
      fail "Git could not start the upstream merge."
  fi

  git show "$base:docs/fork/FORK-MAP.md" > "$sync_dir/FORK-MAP.md"
  rules=()
  while IFS= read -r rule; do
    rules+=("$rule")
  done < <(sed -n '/^<!-- sync-paths:start -->$/,/^<!-- sync-paths:end -->$/{ /^<!--/d; /^```/d; /^$/d; p; }' "$sync_dir/FORK-MAP.md")
  [[ ${#rules[@]} -gt 0 ]] || fail "The fork map has no path rules."

  # Include unmerged and staged paths, including upstream additions.
  git diff --cached --no-renames --name-only -z "$base" -- "${rules[@]}" > "$sync_dir/kept"
  while IFS= read -r -d '' path; do
    if git cat-file -e "$base:$path" 2>/dev/null; then
      GIT_LITERAL_PATHSPECS=1 git restore --source="$base" --staged --worktree -- "$path"
    else
      GIT_LITERAL_PATHSPECS=1 git rm -f -- "$path"
    fi
  done < "$sync_dir/kept"

  git diff --name-only --diff-filter=U -z > "$sync_dir/conflicts"
  exit 0
fi

[[ "$operation" == finish ]] || fail "Unknown sync operation."
[[ "$(git rev-parse HEAD)" == "$base" && "$(git rev-parse MERGE_HEAD)" == "$upstream" ]] ||
  fail "The pending merge parents changed."
[[ -z "$(git ls-files -u)" ]] || fail "Some merge conflicts are unresolved."
git diff --cached --no-color --no-ext-diff -U0 "$base" -- apps packages .github pnpm-workspace.yaml > "$sync_dir/runtime.patch"
if grep -Eq '^\+.*(@clerk/|@t3tools/(contracts|client-runtime)/relay|T3CODE_RELAY_URL|T3CODE_RELAY_CLIENT_OTLP_TRACES_TOKEN)' "$sync_dir/runtime.patch"; then
  fail "The diff reintroduces a removed Clerk dependency or relay setting in a shared file."
fi
git commit -m "chore(sync): merge upstream T3 Code"
[[ "$(git show -s --format=%P HEAD)" == "$base $upstream" ]] ||
  fail "The candidate does not have the expected merge parents."
git bundle create "$sync_dir/candidate.bundle" "refs/heads/$branch" "^$base"
