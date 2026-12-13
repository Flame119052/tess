#!/usr/bin/env bash
set -euo pipefail

sync_dir=$1
operation=$2
base=$3
upstream=$4
branch=$5
budget=apps/server/src/provider/agentContextBudget.json
budget_test=apps/server/src/provider/AgentContextBudget.test.ts

fail() {
  printf '%s\n' "$1" | tee "$sync_dir/reason" >&2
  exit 1
}

removed_packages='@clerk[/+]|@t3tools/(contracts|client-runtime|shared)/relay|@t3tools/shared/(connectAuth|hostRequest)'
removed_imports='(\.\.?/)+((cli/)?connect(Request)?|cloud/(CliTokenManager|config|environmentKeys|publicConfig|HostEnrollment)|relay(HostRequests|Auth|Client|Jwt|Signing|Tracing|Url)|hostRequest)(\.([cm]?[jt]s|tsx|jsx))?([^[:alnum:]_/.-]|$)'
removed_config='__T3CODE_BUILD_CONNECT_CONFIG__|clerkPublishableKey|clerkJwtTemplate|T3CODE_RELAY_URL|T3CODE_RELAY_CLIENT_OTLP_TRACES_TOKEN'
removed_wiring="$removed_packages|$removed_imports|$removed_config|src/welcomeMotion[.]ts|@t3tools/client-runtime/welcome-motion"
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
    if [[ "$path" == .github/workflows/* ]] &&
      ! GIT_LITERAL_PATHSPECS=1 git diff --cached --quiet --no-ext-diff \
        -G "(^|[[:space:]{,])[\"']?permissions[\"']?[[:space:]]*:|:[[:space:]]*[\"']?(read|write|none)([^[:alnum:]_-]|$)" "$base" -- "$path"; then
      printf '%s\0' "$path"
    elif ! GIT_LITERAL_PATHSPECS=1 git diff --cached --quiet --no-ext-diff --ignore-submodules=none "$upstream" -- "$path"; then
      printf '%s\0' "$path"
    fi
  done < "$sync_dir/github-review"
}

load_rules() {
  git show "$base:docs/fork/FORK-MAP.md" > "$sync_dir/FORK-MAP.md"
  rules=()
  while IFS= read -r rule; do
    rules+=("$rule")
  done < <(sed -n '/^<!-- sync-paths:start -->$/,/^<!-- sync-paths:end -->$/{ /^<!--/d; /^```/d; /^$/d; p; }' "$sync_dir/FORK-MAP.md")
  [[ ${#rules[@]} -gt 0 ]] || fail "The fork map has no path rules."
}

protected_paths() {
  git diff --cached --no-renames --name-only -z "$base" -- "${rules[@]}"
}

# Removing Clerk changed enough of these files that Git can miss the rename.
# Give the resolver the same three stages it gets for a detected rename.
merge_app_links() {
  local suffix old new common
  common="$(git merge-base "$base" "$upstream")"
  for suffix in ts test.ts; do
    old="apps/desktop/src/app/DesktopClerk.$suffix"
    new="apps/desktop/src/app/DesktopAppLinks.$suffix"
    git diff --quiet "$common" "$upstream" -- "$old" && continue
    git diff --cached --quiet "$base" -- "$new" || continue
    [[ "$(git ls-tree "$common" -- "$old")" == "100644 blob "* &&
       "$(git ls-tree "$upstream" -- "$old")" == "100644 blob "* &&
       "$(git ls-tree "$base" -- "$new")" == "100644 blob "* &&
       -f "$new" && ! -L "$new" ]] || fail "Review the desktop link file layout."
    git update-index --force-remove -- "$new"
    printf '100644 %s 1\t%s\n100644 %s 2\t%s\n100644 %s 3\t%s\n' \
      "$(git rev-parse "$common:$old")" "$new" "$(git rev-parse "$base:$new")" "$new" \
      "$(git rev-parse "$upstream:$old")" "$new" | git update-index --index-info
    git checkout --conflict=diff3 -- "$new"
  done
}

# A clean lockfile can still refer to an upstream-only workspace. Preserve clean
# upgrades, but seed a conflicted or removed-feature lockfile from the fork.
prepare_lockfile() {
  git cat-file -e "$base:pnpm-lock.yaml" 2>/dev/null || return 0
  if [[ -n "$(git ls-files -u -- pnpm-lock.yaml)" ]] ||
    git diff --cached --no-color -U0 "$base" -- pnpm-lock.yaml | grep -E "^\+.*($removed_wiring)" >/dev/null; then
    git restore --source="$base" --staged --worktree -- pnpm-lock.yaml
    touch "$sync_dir/refresh-lockfile"
  elif ! git diff --cached --quiet "$base" -- pnpm-lock.yaml pnpm-workspace.yaml package.json ':(glob)**/package.json' patches; then
    touch "$sync_dir/refresh-lockfile"
  fi
}

load_rules
if [[ "$operation" == start ]]; then
  git switch -c "$branch" "$base"
  if ! git -c merge.conflictStyle=diff3 -c merge.renameLimit=9000 merge --no-commit --no-ff "$upstream"; then
    [[ "$(git rev-parse --verify MERGE_HEAD)" == "$upstream" ]] ||
      fail "Git could not start the upstream merge."
  fi

  # Include unmerged and staged paths, including upstream additions.
  protected_paths > "$sync_dir/kept"
  while IFS= read -r -d '' path; do
    if git cat-file -e "$base:$path" 2>/dev/null; then
      GIT_LITERAL_PATHSPECS=1 git restore --source="$base" --staged --worktree -- "$path"
    else
      GIT_LITERAL_PATHSPECS=1 git rm -f -- "$path"
    fi
  done < "$sync_dir/kept"

  merge_app_links
  if ! git diff --quiet "$base...$upstream" -- apps/server/src/persistence/Migrations.ts; then
    node "$(dirname "${BASH_SOURCE[0]}")/account.mjs" "$sync_dir" "$base" "$upstream" --stage-migrations ||
      fail "Review the upstream database changes against the shipped Tess migrations."
  fi
  node "$(dirname "${BASH_SOURCE[0]}")/merge-catalogs.mjs"
  prepare_lockfile
  # The two sets of byte counts describe different prompts. Only the merged sources can supply them.
  if ! git diff --quiet "$base...$upstream" -- "$budget"; then
    for parent in "$base" "$upstream"; do
      [[ "$(git ls-tree "$parent" -- "$budget")" == "100644 blob "* ]] &&
        git show "$parent:$budget" | jq -e '
          keys == ["claudeSystemAppendBytes", "codexAdditionalContextBytes", "mcpToolListJsonBytes"] and
          all(.[]; type == "number" and . >= 0 and floor == .)' >/dev/null ||
        fail "Review the changed agent context budget format."
    done
    git restore --source="$base" --staged --worktree -- "$budget"
    touch "$sync_dir/refresh-budget"
  fi
  for app in apps/web apps/mobile apps/desktop; do
    if ! git diff --cached --quiet "$base" -- "$app/src/i18n/translations"; then
      echo "$app" >> "$sync_dir/refresh-catalogs"
    fi
  done
  git diff --name-only --diff-filter=U -z > "$sync_dir/conflicts"
  policy_paths > "$sync_dir/policy-paths"
  exit 0
fi

[[ "$operation" == finish ]] || fail "Unknown sync operation."
[[ "$(git rev-parse HEAD)" == "$base" && "$(git rev-parse MERGE_HEAD)" == "$upstream" ]] ||
  fail "The pending merge parents changed."
[[ "$(git branch --show-current)" == "$branch" ]] || fail "The candidate branch changed."
git diff --name-only --diff-filter=U -z > "$sync_dir/blocked"
[[ ! -s "$sync_dir/blocked" ]] || fail "Some merge conflicts are unresolved."
if [[ -f "$sync_dir/refresh-lockfile" ]]; then
  [[ -f pnpm-lock.yaml && ! -L pnpm-lock.yaml ]] || fail "The dependency lockfile is missing or unsafe."
  vp install --lockfile-only --ignore-scripts --no-frozen-lockfile ||
    fail "Could not regenerate pnpm-lock.yaml from the merged workspace."
  git add -- pnpm-lock.yaml
fi
if [[ -s "$sync_dir/refresh-catalogs" || -f "$sync_dir/refresh-budget" ]]; then
  vp install --frozen-lockfile --ignore-scripts ||
    fail "Could not install the tools for measuring agent context or regenerating translations."
fi
if [[ -s "$sync_dir/refresh-catalogs" ]]; then
  while IFS= read -r app; do
    node "$(dirname "${BASH_SOURCE[0]}")/refresh-catalogs.mjs" "$app" "$upstream" ||
      fail "Regenerating $app translations failed. Check for missing or changed text."
  done < "$sync_dir/refresh-catalogs"
fi
if [[ -f "$sync_dir/refresh-budget" ]]; then
  [[ -f "$budget" && ! -L "$budget" && -f "$budget_test" && ! -L "$budget_test" ]] ||
    fail "The agent context measurement files are missing or unsafe."
  vp test run "$budget_test" --update=all -t 'agent context matches the committed budget' ||
    fail "Could not measure the merged agent instructions."
  vp test run "$budget_test" --update=none ||
    fail "The measured agent context failed verification."
  git add -- "$budget"
fi
protected_paths > "$sync_dir/blocked"
[[ ! -s "$sync_dir/blocked" ]] || fail "The candidate changed a path reserved for Tess."
# Reject markers even in a clean addition or a conflict staged by mistake.
LC_ALL=C git diff --cached --no-ext-diff --check --no-color "$base" > "$sync_dir/diff-check" || {
  [[ "$?" == 2 ]] || fail "Could not inspect the staged changes."
  if grep -q 'leftover conflict marker' "$sync_dir/diff-check"; then
    fail "The candidate contains a leftover conflict marker."
  fi
}
github_paths > "$sync_dir/blocked"
[[ ! -s "$sync_dir/blocked" ]] || fail "Check for changed workflow permissions or a .github file that matches neither parent."
policy_paths > "$sync_dir/blocked"
if [[ -s "$sync_dir/blocked" ]]; then
  fail "The diff reintroduces removed Connect, Clerk, or relay wiring."
fi
git diff --quiet || fail "The merge left unstaged changes."
node "$(dirname "${BASH_SOURCE[0]}")/account.mjs" "$sync_dir" "$base" "$upstream" ||
  fail "Check the upstream report for missing changes, unrelated edits or unsafe database migrations."
git commit -m "chore(sync): merge upstream T3 Code" -m "T3-Upstream: $upstream"
[[ "$(git show -s --format=%P HEAD)" == "$base $upstream" ]] ||
  fail "The candidate does not have the expected merge parents."
git bundle create "$sync_dir/candidate.bundle" "refs/heads/$branch" "^$base"
