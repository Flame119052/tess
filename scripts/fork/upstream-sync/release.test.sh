#!/usr/bin/env bash
set -euo pipefail
tools="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
cd "$work"
git init -q -b main
git remote add origin .
git config user.name Fixture
git config user.email fixture@example.invalid
mkdir -p apps/desktop bin
printf '%s\n' '{"version":"0.1.14"}' > apps/desktop/package.json
git add .
git commit -qm base
git switch -qc upstream
echo new > feature.txt
git add .
git commit -qm upstream
git switch -q main
git commit -qm fork --allow-empty
GIT_COMMITTER_DATE="2026-12-12T04:11:00Z" git merge --no-ff -qm sync upstream
export GITHUB_REPOSITORY=Flame119052/tess GITHUB_REF=refs/heads/main GITHUB_EVENT_NAME=schedule
export VERIFY_RESULT=success PREPARE_RESULT=success DRY_RUN="" GITHUB_OUTPUT="$work/result" GITHUB_STEP_SUMMARY="$work/summary"
export GITHUB_SHA CANDIDATE UPSTREAM
GITHUB_SHA="$(git rev-parse HEAD^1)"
UPSTREAM="$(git rev-parse HEAD^2)"
CANDIDATE="$(git rev-parse HEAD)"
export PATH="$work/bin:$PATH"
cat > bin/gh <<'MOCK'
#!/usr/bin/env bash
set -eu
version=0.1.14-nightly.20261212.${SERIAL:-941}
if [[ "$*" == 'api -X POST repos/Flame119052/tess/dispatches --input - --silent' ]]; then
  cat > sent
  jq -e --arg v "$version" --arg commit "$CANDIDATE" --arg base "$GITHUB_SHA" --arg upstream "$UPSTREAM" '
    .event_type=="tess-upstream-release" and .client_payload == {commit:$commit,base:$base,upstream:$upstream,version:$v,rename_guard:$v}
  ' sent >/dev/null || exit 2
  echo "requested" >> requests
  [[ -z "${LOST_REPLY:-}" ]] || exit 1
elif [[ "$*" == "api repos/Flame119052/tess/releases/tags/v$version" ]]; then
  [[ -f requests ]] || exit 1
  jq -n --arg zip "Tess-$version-arm64.zip" --arg tag "v$version" --arg missing "${MISSING:-}" '
    {tag_name:$tag,draft:false,prerelease:true,assets:([$zip,($zip+".sha256"),"nightly-mac.yml"] | map(select(. != $missing) | {name:.,size:1,state:"uploaded"}))}'
elif [[ "$*" == "api repos/Flame119052/tess/git/ref/tags/v$version --jq .object.sha" ]]; then
  echo "${WRONG_TAG:-$CANDIDATE}"
else
  exit 1
fi
MOCK
printf '#!/usr/bin/env bash\nexit 1\n' > bin/sleep
chmod +x bin/gh bin/sleep
run_ship() { env "$@" bash "$tools/release.sh"; }
refuse_ship() {
  if run_ship "$@"; then echo "Unsafe release was accepted." >&2; exit 1; fi
}
refuse_ship GITHUB_EVENT_NAME=workflow_dispatch DRY_RUN=true
refuse_ship VERIFY_RESULT=failure
refuse_ship PREPARE_RESULT=cancelled
refuse_ship GITHUB_REF=refs/heads/other
refuse_ship CANDIDATE="$UPSTREAM"
refuse_ship UPSTREAM="$GITHUB_SHA"
git update-ref refs/heads/main "$GITHUB_SHA"
refuse_ship
git update-ref refs/heads/main "$CANDIDATE"
git tag v0.1.14-nightly.20261212.941 "$UPSTREAM"
refuse_ship
git tag -d v0.1.14-nightly.20261212.941 >/dev/null
test ! -e sent
echo "PASS: dry runs, incomplete verification, a moving main and tag collisions never dispatch"
run_ship LOST_REPLY=1
grep -q 'Published' "$GITHUB_STEP_SUMMARY"
run_ship GITHUB_EVENT_NAME=workflow_dispatch DRY_RUN=false
test "$(wc -l < requests | tr -d ' ')" = 1
echo "PASS: an exact published update survives a lost dispatch reply without a second request"
refuse_ship WRONG_TAG="$UPSTREAM"
refuse_ship MISSING='Tess-0.1.14-nightly.20261212.941-arm64.zip'
refuse_ship MISSING=nightly-mac.yml
echo "PASS: a wrong tag or missing Mac download or update feed cannot pass as shipped"
git tag v0.1.14-nightly.20261212.941 "$GITHUB_SHA"
mv requests first-version
run_ship SERIAL=942
git tag v0.1.14-nightly.20261212.942 "$CANDIDATE"
run_ship SERIAL=942
test "$(wc -l < requests | tr -d ' ')" = 1
echo "PASS: a same-minute Tess release gets its own number and a retry reuses the right version"
