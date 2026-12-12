#!/usr/bin/env bash
set -euo pipefail

[[ "$GITHUB_REPOSITORY" == Flame119052/tess && "$GITHUB_REF" == refs/heads/main &&
   "$VERIFY_RESULT" == success && "$PREPARE_RESULT" == success ]] || exit 1
[[ "$GITHUB_EVENT_NAME" == schedule && ( -z "$DRY_RUN" || "$DRY_RUN" == false ) ||
   "$GITHUB_EVENT_NAME" == workflow_dispatch && "$DRY_RUN" == false ]] || exit 1
[[ "$CANDIDATE" =~ ^[a-f0-9]{40}$ && "$(git show -s --format=%P "$CANDIDATE")" == "$GITHUB_SHA $UPSTREAM" ]]
[[ "$(git ls-remote --refs origin refs/heads/main | cut -f1)" == "$CANDIDATE" ]] || {
  echo "Main moved after the merge. Refusing to publish an older build." >&2
  exit 1
}
if git diff --quiet "$GITHUB_SHA" "$CANDIDATE"; then
  echo "All incoming changes were already present or excluded by the fork map. No update needed." >> "$GITHUB_STEP_SUMMARY"
  exit 0
fi

# Match tess-ship's local date and numeric time. The same candidate always gets the same version.
base=$(git show "$CANDIDATE:apps/desktop/package.json" | jq -er .version)
[[ "$base" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
stamp=$(TZ=Asia/Kolkata git show -s --date=format-local:%Y%m%d.%H%M --format=%cd "$CANDIDATE")
prefix="$base-nightly.${stamp%.*}"
serial=$((10#${stamp#*.}))
# Only the checked first parent's tags count. Retrying the same merge keeps its version.
previous=$(git tag --merged "$GITHUB_SHA" --list "v$prefix.*" --sort=-v:refname | sed -n '1p')
if [[ -n "$previous" ]]; then
  last=${previous##*.}
  [[ "$last" =~ ^[0-9]{1,8}$ ]]
  if (( serial <= 10#$last )); then serial=$((10#$last + 1)); fi
fi
version="$prefix.$serial"
tag="v$version"
repo="repos/$GITHUB_REPOSITORY"
echo "version=$version" >> "$GITHUB_OUTPUT"

published() {
  local release target
  release=$(gh api "$repo/releases/tags/$tag" 2>/dev/null) || return 1
  target=$(gh api "$repo/git/ref/tags/$tag" --jq '.object.sha') || return 1
  [[ "$target" == "$CANDIDATE" ]] || { echo "Nightly tag points at a different commit." >&2; exit 1; }
  jq -e --arg tag "$tag" --arg zip "Tess-$version-arm64.zip" '
    .tag_name == $tag and .draft == false and .prerelease == true and
    ([.assets[] | select(.state == "uploaded" and .size > 0) | .name] |
      index($zip) != null and index($zip + ".sha256") != null and index("nightly-mac.yml") != null)' <<< "$release" >/dev/null
}

if ! published; then
  existing=$(git ls-remote --refs origin "refs/tags/$tag" | cut -f1)
  [[ -z "$existing" || "$existing" == "$CANDIDATE" ]] || { echo "Nightly version already used." >&2; exit 1; }
  jq -n --arg version "$version" --arg commit "$CANDIDATE" --arg base "$GITHUB_SHA" --arg upstream "$UPSTREAM" \
    '{event_type:"tess-upstream-release", client_payload:{version:$version,commit:$commit,base:$base,upstream:$upstream,rename_guard:$version}}' |
    gh api -X POST "$repo/dispatches" --input - --silent ||
    echo "Dispatch acknowledgement unavailable. Checking publication without sending another request." >&2
  echo "Waiting for the [Nightly build](https://github.com/$GITHUB_REPOSITORY/actions/workflows/fork-release.yml) of $CANDIDATE." >> "$GITHUB_STEP_SUMMARY"
  for ((attempt=0; attempt<70; attempt++)); do
    if published; then break; fi
    sleep 60
  done
  if (( attempt == 70 )); then published || { echo "A complete Nightly was not confirmed." >&2; exit 1; }; fi
fi
echo "Published [Tess $version](https://github.com/$GITHUB_REPOSITORY/releases/tag/$tag) from $CANDIDATE." >> "$GITHUB_STEP_SUMMARY"
