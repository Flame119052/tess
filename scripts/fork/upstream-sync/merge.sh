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

removed_packages='@clerk[/+]|@t3tools/(contracts|client-runtime|shared)/relay|@t3tools/shared/(connectAuth|hostRequest)'
removed_imports='(\.\.?/)+((cli/)?connect(Request)?|cloud/(config|environmentKeys|publicConfig|HostEnrollment)|relay(HostRequests|Auth|Client|Jwt|Signing|Tracing|Url)|hostRequest)(\.([cm]?[jt]s|tsx|jsx))?([^[:alnum:]_/.-]|$)'
removed_wiring="$removed_packages|$removed_imports|T3CODE_RELAY_URL|T3CODE_RELAY_CLIENT_OTLP_TRACES_TOKEN"
policy_paths() {
  git diff --cached --no-ext-diff --name-only --no-renames --diff-filter=AM -G "$removed_wiring" -z "$base" \
    -- apps packages .github package.json pnpm-lock.yaml pnpm-workspace.yaml > "$sync_dir/policy-review"
  while IFS= read -r -d '' path; do
    if GIT_LITERAL_PATHSPECS=1 git diff --cached --no-color --no-ext-diff -U0 "$base" -- "$path" |
      grep -E "^\+.*($removed_wiring)" > /dev/null; then
      printf '%s\0' "$path"
    fi
  done < "$sync_dir/policy-review"
}

github_paths() {
  git diff --cached --no-ext-diff --ignore-submodules=none --name-only --no-renames -z "$base" \
    -- .github > "$sync_dir/github-review"
  while IFS= read -r -d '' path; do
    if ! GIT_LITERAL_PATHSPECS=1 git diff --cached --quiet --no-ext-diff --ignore-submodules=none "$upstream" -- "$path"; then
      printf '%s\0' "$path"
    fi
  done < "$sync_dir/github-review"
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
  policy_paths > "$sync_dir/policy-paths"
  exit 0
fi

[[ "$operation" == finish ]] || fail "Unknown sync operation."
[[ "$(git rev-parse HEAD)" == "$base" && "$(git rev-parse MERGE_HEAD)" == "$upstream" ]] ||
  fail "The pending merge parents changed."
[[ -z "$(git ls-files -u)" ]] || fail "Some merge conflicts are unresolved."
github_paths > "$sync_dir/blocked"
[[ ! -s "$sync_dir/blocked" ]] || fail "The candidate changes a .github path to a version found in neither merge parent."
policy_paths > "$sync_dir/blocked"
if [[ -s "$sync_dir/blocked" ]]; then
  fail "The diff reintroduces removed Connect, Clerk, or relay wiring."
fi
git commit -m "chore(sync): merge upstream T3 Code"
[[ "$(git show -s --format=%P HEAD)" == "$base $upstream" ]] ||
  fail "The candidate does not have the expected merge parents."
git bundle create "$sync_dir/candidate.bundle" "refs/heads/$branch" "^$base"
