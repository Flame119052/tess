#!/usr/bin/env bash
set -euo pipefail

tools="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
test_dir="$(mktemp -d)"
trap 'rm -rf -- "$test_dir"' EXIT

fixture() {
  mkdir -p "$test_dir/$1" "$test_dir/$1-sync"
  cd "$test_dir/$1"
  sync_dir="$test_dir/$1-sync"
  git init -q -b fork
  git config user.name Fixture
  git config user.email fixture@example.invalid
  mkdir -p docs/fork infra/relay .github/workflows .github/actions/setup-ci-deps
  cp "$tools/../../../docs/fork/FORK-MAP.md" docs/fork/
  printf 'shared ancestor\n' > shared.txt
  printf 'shared ancestor\n' > unresolved.txt
  printf 'upstream relay\n' > infra/relay/settings
  printf 'original CI\n' > .github/workflows/ci.yml
  printf 'original Windows CI\n' > .github/workflows/windows-tests.yml
  printf 'original CI setup\n' > .github/actions/setup-ci-deps/action.yml
  if [[ "$1" == links ]]; then
    mkdir -p apps/desktop/src/app
    printf 'Clerk and single-instance handling\n' > apps/desktop/src/app/DesktopClerk.test.ts
  fi
  if [[ "$1" == version ]]; then
    mkdir -p apps/server
    printf '%s\n' '{"name":"t3","version":"0.1.15","bin":{"t3":"./dist/bin.mjs"}}' > apps/server/package.json
  fi
  git add .
  git commit -qm ancestor
  git switch -qc upstream
  printf 'upstream improvement\n' > portable.txt
  printf 'updated CI\n' > .github/workflows/ci.yml
  printf 'updated Windows CI\n' > .github/workflows/windows-tests.yml
  printf 'updated CI setup\n' > .github/actions/setup-ci-deps/action.yml
  printf 'upstream deployment\n' > .github/workflows/mobile-cd.yml
  printf 'new relay feature\n' > infra/relay/new
  printf 'updated relay\n' > infra/relay/settings
}

resolve_fixture() {
  mkdir -p "$sync_dir/tools" "$sync_dir/bin"
  cp "$tools/budget-proxy.mjs" "$sync_dir/tools/"
  cat > "$sync_dir/bin/opencode"
  chmod +x "$sync_dir/bin/opencode"
  PATH="$sync_dir/bin:$PATH" SYNC_PROVIDER=openai SYNC_MODEL=gpt-6.2-sol SYNC_API_KEY=fixture GH_TOKEN=fixture \
    bash "$tools/resolve.sh" "$sync_dir"
}

finish_fixture() {
  git add .
  git commit -qm upstream
  upstream="$(git rev-parse HEAD)"
  git switch -q fork
  git rm -qr infra/relay
  printf 'fork deployment\n' > .github/workflows/fork-release.yml
  git add .github/workflows/fork-release.yml
  git commit -qm fork
  base="$(git rev-parse HEAD)"
}

fixture clean
removed_paths=(
  apps/mobile/src/components/ui/WelcomeIntro.tsx
  apps/mobile/src/features/agent-awareness/registrationPayload.ts
  apps/mobile/src/features/settings/SettingsNotificationsRouteScreen.tsx
  apps/mobile/src/features/settings/components/SettingsLegalDocumentRouteScreen.tsx
  packages/client-runtime/src/welcomeMotion.ts
  scripts/write-fork-release-notes.ts
  apps/server/src/cli/connectRequest.ts
  apps/server/src/cli/up.connect.test.ts
  apps/server/src/cli/triage.test.ts
  apps/server/src/cloud/CliTokenManager.ts
  apps/server/src/mcp/ToolFailures.ts
  apps/server/src/triage/triagePrompt.test.ts
  apps/web/src/components/chat/FeedbackRequestCard.tsx
  apps/web/src/components/mcp/useInAnotherAppDialogStore.ts
  apps/web/src/components/onboarding/DesktopSignInStep.tsx
  docs/operations/03_release.md
  docs/operations/05_relay-observability.md
  apps/server/src/cloud/HostEnrollment.ts
  apps/server/src/cloud/environmentKeys.ts
  apps/server/src/cloud/publicConfig.test.ts
  packages/contracts/src/relayHostRequests.ts
  packages/shared/src/hostRequest.ts
  apps/server/scripts/acp-thread-spawn-helper.c
)
for path in "${removed_paths[@]}"; do
  mkdir -p "$(dirname "$path")"
  printf 'removed upstream component\n' > "$path"
done
printf 'portable fix\n' > apps/mobile/src/features/agent-awareness/notificationPayload.ts
finish_fixture
bash "$tools/merge.sh" "$sync_dir" start "$base" "$upstream" sync/fixture
test ! -s "$sync_dir/conflicts"
test ! -e infra/relay/new
test ! -e infra/relay/settings
test ! -e .github/workflows/mobile-cd.yml
for path in "${removed_paths[@]}"; do test ! -e "$path"; done
test "$(cat apps/mobile/src/features/agent-awareness/notificationPayload.ts)" = 'portable fix'
test "$(cat .github/workflows/fork-release.yml)" = 'fork deployment'
test "$(cat .github/workflows/ci.yml)" = 'updated CI'
test "$(cat .github/workflows/windows-tests.yml)" = 'updated Windows CI'
test "$(cat .github/actions/setup-ci-deps/action.yml)" = 'updated CI setup'
test "$(cat portable.txt)" = 'upstream improvement'
bash "$tools/merge.sh" "$sync_dir" finish "$base" "$upstream" sync/fixture
test "$(git show -s --format=%P HEAD)" = "$base $upstream"
test "$(git rev-parse fork)" = "$base"
git clone --quiet --no-local --single-branch --branch fork . "$test_dir/receiver"
git -C "$test_dir/receiver" fetch "$sync_dir/candidate.bundle" refs/heads/sync/fixture
test "$(git -C "$test_dir/receiver" show -s --format=%P FETCH_HEAD)" = "$base $upstream"
jq -e '.files["portable.txt"] == "included" and .files["infra/relay/new"] == "excluded by fork map" and (.commits | length) == 1' "$sync_dir/upstream-report.json" >/dev/null
echo "PASS: clean improvements merge while intentional removals stay out"

# The receiver has the real candidate DAG, but every remote operation is a
# local ref in this disposable clone. No push command reaches a network remote.
(
  cd "$test_dir/receiver"
  export GITHUB_SHA="$base" UPSTREAM="$upstream" CANDIDATE
  CANDIDATE="$(git rev-parse FETCH_HEAD)"
  export GITHUB_REF=refs/heads/main GITHUB_REPOSITORY=Flame119052/tess GITHUB_EVENT_NAME=schedule
  export VERIFY_RESULT=success PREPARE_RESULT=success DRY_RUN="" SYNC_BRANCH=sync/fixture
  export RUNNER_TEMP="$test_dir" GITHUB_STEP_SUMMARY="$test_dir/summary" REAL_GIT
  REAL_GIT="$(command -v git)"
  mkdir -p "$test_dir/bin" "$RUNNER_TEMP/upstream-sync"
  cp "$sync_dir/candidate.bundle" "$RUNNER_TEMP/upstream-sync/"
  git update-ref refs/heads/main "$base"
  cat > "$test_dir/bin/git" <<'MOCK'
#!/usr/bin/env bash
set -eu
if [[ "$1" == fetch && "$2" == origin ]]; then
  "$REAL_GIT" rev-parse refs/heads/main > .git/FETCH_HEAD
elif [[ "$1" == push ]]; then
  [[ "$*" == "push --force-with-lease=refs/heads/main:$GITHUB_SHA origin $CANDIDATE:refs/heads/main" ]]
  echo attempt >> "$RUNNER_TEMP/attempts"
  if [[ "${REJECT:-}" == true ]]; then exit 1; fi
  "$REAL_GIT" update-ref refs/heads/main "$CANDIDATE" "$GITHUB_SHA"
  exit 1 # The write succeeded, but the acknowledgement was lost.
else
  exec "$REAL_GIT" "$@"
fi
MOCK
  cat > "$test_dir/bin/curl" <<'MOCK'
#!/usr/bin/env bash
# Reproduce an anonymous API rejection on a shared GitHub runner.
exit 22
MOCK
  cat > "$test_dir/bin/gh" <<'MOCK'
#!/usr/bin/env bash
set -eu
[[ "$*" == "api repos/Flame119052/tess/actions/workflows/fork-release.yml --jq .state" ]]
[[ "$GH_TOKEN" == fixture ]]
if [[ "${UNREACHABLE:-}" == true ]]; then exit 22; fi
printf '%s\n' "${WORKFLOW_STATE:-active}"
MOCK
  export GITHUB_OUTPUT="$test_dir/output"
  chmod +x "$test_dir/bin/git" "$test_dir/bin/curl" "$test_dir/bin/gh"
  run_publish() { env PATH="$test_dir/bin:$PATH" GH_TOKEN=fixture "$@" bash "$tools/publish.sh"; }
  refuse() {
    if run_publish "$@"; then
      echo "Unsafe publication accepted" >&2
      exit 1
    fi
  }
  refuse DRY_RUN=true GITHUB_EVENT_NAME=workflow_dispatch
  refuse VERIFY_RESULT=failure
  refuse PREPARE_RESULT=cancelled
  refuse GITHUB_REF=refs/heads/other
  refuse CANDIDATE="$base"
  refuse UPSTREAM="$base"
  git update-ref refs/heads/main "$upstream"
  refuse
  test ! -e "$RUNNER_TEMP/attempts"
  git update-ref refs/heads/main "$base"
  refuse WORKFLOW_STATE=disabled_manually
  refuse UNREACHABLE=true
  grep -q 'Fork Release is active' "$GITHUB_OUTPUT"
  test ! -e "$RUNNER_TEMP/attempts"
  echo "PASS: disabled or unreachable release workflows leave main unchanged"
  refuse REJECT=true
  test "$(git rev-parse main)" = "$base"
  run_publish
  test "$(git rev-parse main)" = "$CANDIDATE"
  run_publish
  test "$(wc -l < "$RUNNER_TEMP/attempts")" -eq 2
  echo "PASS: failed checks, stale base, wrong parents, lease rejection and lost replies are safe"
)

fixture catalogs
catalogs=apps/mobile/src/i18n/translations
mkdir -p "$catalogs"
cat > "$catalogs/en.json" <<'JSON'
{
  "0000000000000001": "Shared",
  "0000000000000002": "Removed from Tess",
  "0000000000000003": "Removed upstream"
}
JSON
cp "$catalogs/en.json" "$catalogs/de.json"
git add "$catalogs"
git commit -qm catalogs -- "$catalogs"
git branch -f fork HEAD
cat > "$catalogs/en.json" <<'JSON'
{
  "0000000000000001": "Shared",
  "0000000000000002": "Removed from Tess",
  "0000000000000004": ["Upstream ", ["label"]]
}
JSON
printf '{\n  "0000000000000001": "Upstream"\n}\n' > "$catalogs/de.json"
finish_fixture
cat > "$catalogs/en.json" <<'JSON'
{
  "0000000000000001": "Shared",
  "0000000000000003": "Removed upstream",
  "0000000000000005": "Tess"
}
JSON
printf '{\n  "0000000000000001": "Tess"\n}\n' > "$catalogs/de.json"
git commit -qam 'adapt Tess catalogs'
base="$(git rev-parse HEAD)"
bash "$tools/merge.sh" "$sync_dir" start "$base" "$upstream" sync/fixture
test "$(tr '\0' '\n' < "$sync_dir/conflicts")" = "$catalogs/de.json"
git show ":$catalogs/en.json" > "$sync_dir/staged"
diff -u "$sync_dir/staged" - <<'JSON'
{
  "0000000000000001": "Shared",
  "0000000000000005": "Tess",
  "0000000000000004": ["Upstream ", ["label"]]
}
JSON
echo "PASS: catalog keys merge independently, keeping removals and handing off competing edits"

fixture conflict
printf 'upstream edit\n' > shared.txt
mkdir -p apps/web/src apps/desktop/src
printf '%s\n' 'export const bridge = { connectConfig: __T3CODE_BUILD_CONNECT_CONFIG__, local: true };' > apps/desktop/src/preload.ts
printf '%s\n' 'import "@clerk/example";' 'export const upstreamFix = true;' > apps/web/src/shared.ts
printf '%s\n' 'import "@t3tools/shared/relayJwt";' > apps/web/src/relayOnly.ts
finish_fixture
printf 'fork edit\n' > shared.txt
git commit -qam 'fork content change'
base="$(git rev-parse HEAD)"
bash "$tools/merge.sh" "$sync_dir" start "$base" "$upstream" sync/fixture
test -s "$sync_dir/conflicts"
test -s "$sync_dir/policy-paths"
if bash "$tools/merge.sh" "$sync_dir" finish "$base" "$upstream" sync/fixture; then
  echo "An unresolved merge was accepted" >&2
  exit 1
fi

resolve_fixture <<'MOCK'
#!/usr/bin/env bash
set -eu
[[ -z "${SYNC_API_KEY:-}" && -z "${GH_TOKEN:-}" && ! -e .git ]]
grep -Fxq apps/web/src/shared.ts .sync-policy.txt
grep -Fxq apps/desktop/src/preload.ts .sync-policy.txt
printf 'export const bridge = { local: true };\n' > apps/desktop/src/preload.ts
printf 'merged fork and upstream edits\n' > shared.txt
printf 'export const upstreamFix = true;\n' > apps/web/src/shared.ts
printf 'this outside edit must be discarded\n' > portable.txt
printf '{"status":"complete","delete":["apps/web/src/relayOnly.ts"],"blocked":[],"omissions":[{"path":"apps/web/src/relayOnly.ts","reason":"hosted-connect"}]}\n' > .sync-result.json
printf '{"type":"step_finish"}\n'
MOCK
test "$(cat shared.txt)" = 'merged fork and upstream edits'
test "$(cat apps/desktop/src/preload.ts)" = 'export const bridge = { local: true };'
test "$(cat apps/web/src/shared.ts)" = 'export const upstreamFix = true;'
test ! -e apps/web/src/relayOnly.ts
test "$(cat portable.txt)" = 'upstream improvement'
bash "$tools/merge.sh" "$sync_dir" finish "$base" "$upstream" sync/fixture
jq -e '.files["apps/web/src/shared.ts"] == "adapted" and .files["apps/web/src/relayOnly.ts"] == "hosted-connect"' "$sync_dir/upstream-report.json" >/dev/null
echo "PASS: conflict resolution copies back only the allowlisted file"

fixture shared-restore
mkdir -p apps/web/src
printf '%s\n' 'import "./connect.ts";' > apps/web/src/cli.ts
printf '%s\n' 'import "../cloud/config";' > apps/web/src/config.ts
printf '%s\n' '{"dependencies":{"@clerk/example":"1"}}' > package.json
printf '%s\n' '@clerk+example: 1' > pnpm-lock.yaml
finish_fixture
bash "$tools/merge.sh" "$sync_dir" start "$base" "$upstream" sync/fixture
if bash "$tools/merge.sh" "$sync_dir" finish "$base" "$upstream" sync/fixture; then
  echo "The candidate reintroduced Clerk in a shared file" >&2
  exit 1
fi
test ! -e "$sync_dir/candidate.bundle"
test "$(tr '\000' '\n' < "$sync_dir/blocked")" = "$(printf '%s\n' apps/web/src/{cli,config}.ts package.json pnpm-lock.yaml)"
echo "PASS: relative imports and root dependencies trigger the wiring guard"

fixture partial
printf 'upstream incompatible\n' > unresolved.txt
git add unresolved.txt
git commit -qm 'upstream incompatible commit'
incompatible="$(git rev-parse HEAD)"
printf 'upstream resolvable\n' > shared.txt
finish_fixture
printf 'fork edit\n' > shared.txt
printf 'fork incompatible\n' > unresolved.txt
git commit -qam 'fork content changes'
base="$(git rev-parse HEAD)"
bash "$tools/merge.sh" "$sync_dir" start "$base" "$upstream" sync/fixture
if resolve_fixture <<'MOCK'
#!/usr/bin/env bash
printf 'merged edits\n' > shared.txt
printf '{"status":"complete","delete":[],"blocked":["unresolved.txt"]}\n' > .sync-result.json
printf '{"type":"step_finish"}\n'
MOCK
then
  echo "A partial resolution was accepted for publication" >&2
  exit 1
fi
test "$(git diff --name-only --diff-filter=U)" = unresolved.txt
blocked_path="$(tr -d '\000' < "$sync_dir/blocked")"
test "$blocked_path" = unresolved.txt
test "$(git log --full-history --format=%H "$base..$upstream" -- "$blocked_path")" = "$incompatible"
test "$(git rev-parse fork)" = "$base"
echo "PASS: only the unresolved path's upstream commit is reported"

fixture github
finish_fixture
bash "$tools/merge.sh" "$sync_dir" start "$base" "$upstream" sync/fixture
printf 'generated CI\n' > .github/workflows/ci.yml
git add .github/workflows/ci.yml
git rm -fq .github/workflows/windows-tests.yml
git update-index --chmod=+x .github/actions/setup-ci-deps/action.yml
if bash "$tools/merge.sh" "$sync_dir" finish "$base" "$upstream" sync/fixture; then
  echo "A GitHub file with no matching parent was accepted" >&2
  exit 1
fi
test "$(tr '\000' '\n' < "$sync_dir/blocked")" = \
  "$(printf '%s\n' .github/actions/setup-ci-deps/action.yml .github/workflows/{ci,windows-tests}.yml)"
test ! -e "$sync_dir/candidate.bundle"
echo "PASS: the GitHub guard rejects new content, deletions, and file modes"

fixture final-guard
finish_fixture
bash "$tools/merge.sh" "$sync_dir" start "$base" "$upstream" sync/fixture
mkdir -p infra/relay
printf "resurrected\n" > infra/relay/removed
git add infra/relay/removed
if bash "$tools/merge.sh" "$sync_dir" finish "$base" "$upstream" sync/fixture; then exit 1; fi
test "$(tr '\000' '\n' < "$sync_dir/blocked")" = infra/relay/removed
git rm -qf infra/relay/removed
printf '%s\n' '<<<<<<< HEAD' 'ours' '=======' 'theirs' '>>>>>>> upstream' > portable.txt
git add portable.txt
if bash "$tools/merge.sh" "$sync_dir" finish "$base" "$upstream" sync/fixture; then exit 1; fi
grep -q 'conflict marker' "$sync_dir/reason"
test ! -e "$sync_dir/candidate.bundle"
echo "PASS: final validation rejects protected files and staged conflict markers"

fixture lock
printf 'upstream lock\n' > pnpm-lock.yaml
finish_fixture
printf 'fork lock\n' > pnpm-lock.yaml
git add pnpm-lock.yaml
git commit -qm 'fork dependencies'
base="$(git rev-parse HEAD)"
bash "$tools/merge.sh" "$sync_dir" start "$base" "$upstream" sync/fixture
test -f "$sync_dir/refresh-lockfile"
test ! -s "$sync_dir/conflicts"
test ! -s "$sync_dir/policy-paths"
test "$(cat pnpm-lock.yaml)" = 'fork lock'
mkdir -p "$sync_dir/bin"
cat > "$sync_dir/bin/vp" <<'MOCK'
#!/usr/bin/env bash
set -eu
[[ "$*" == 'install --lockfile-only --ignore-scripts --no-frozen-lockfile' ]]
if [[ "${FAIL_INSTALL:-}" == true ]]; then exit 1; fi
printf 'reconciled lock\n' > pnpm-lock.yaml
MOCK
chmod +x "$sync_dir/bin/vp"
if PATH="$sync_dir/bin:$PATH" FAIL_INSTALL=true bash "$tools/merge.sh" "$sync_dir" finish "$base" "$upstream" sync/fixture; then exit 1; fi
test ! -e "$sync_dir/candidate.bundle"
PATH="$sync_dir/bin:$PATH" bash "$tools/merge.sh" "$sync_dir" finish "$base" "$upstream" sync/fixture
test "$(git show HEAD:pnpm-lock.yaml)" = 'reconciled lock'
echo "PASS: pnpm resolves the lock from the fork, and a failed install cannot be published"

fixture context-budget
budget=apps/server/src/provider/agentContextBudget.json
mkdir -p "$(dirname "$budget")"
printf '// measurement fixture\n' > apps/server/src/provider/AgentContextBudget.test.ts
printf '%s\n' '{"claudeSystemAppendBytes":60,"codexAdditionalContextBytes":80,"mcpToolListJsonBytes":100}' > "$budget"
finish_fixture
mkdir -p "$(dirname "$budget")"
printf '%s\n' '{"claudeSystemAppendBytes":65,"codexAdditionalContextBytes":85,"mcpToolListJsonBytes":100}' > "$budget"
git add "$budget"
git commit -qm 'fork instructions'
base="$(git rev-parse HEAD)"
bash "$tools/merge.sh" "$sync_dir" start "$base" "$upstream" sync/fixture
test ! -s "$sync_dir/conflicts"
test -f "$sync_dir/refresh-budget"
git diff --quiet "$base" -- "$budget"
mkdir -p "$sync_dir/bin"
cat > "$sync_dir/bin/vp" <<'MOCK'
#!/usr/bin/env bash
set -eu
case "$*" in
  "install --frozen-lockfile --ignore-scripts") exit 0 ;;
  "test run apps/server/src/provider/AgentContextBudget.test.ts --update=all -t agent context matches the committed budget")
    printf '%s\n' '{"claudeSystemAppendBytes":63,"codexAdditionalContextBytes":83,"mcpToolListJsonBytes":100}' > apps/server/src/provider/agentContextBudget.json ;;
  "test run apps/server/src/provider/AgentContextBudget.test.ts --update=none") [[ "${FAIL_CHECK:-}" != true ]] ;;
  *) exit 1 ;;
esac
MOCK
chmod +x "$sync_dir/bin/vp"
if PATH="$sync_dir/bin:$PATH" FAIL_CHECK=true bash "$tools/merge.sh" "$sync_dir" finish "$base" "$upstream" sync/fixture; then exit 1; fi
test ! -e "$sync_dir/candidate.bundle"
PATH="$sync_dir/bin:$PATH" bash "$tools/merge.sh" "$sync_dir" finish "$base" "$upstream" sync/fixture
test "$(git show "HEAD:$budget" | jq .codexAdditionalContextBytes)" = 83
jq -e --arg budget "$budget" '.files[$budget] == "regenerated"' "$sync_dir/upstream-report.json" >/dev/null
echo "PASS: conflicting agent context counts are measured after merging and checked again before publication"

fixture dropped
finish_fixture
bash "$tools/merge.sh" "$sync_dir" start "$base" "$upstream" sync/fixture
git restore --staged --worktree --source="$base" -- portable.txt
if bash "$tools/merge.sh" "$sync_dir" finish "$base" "$upstream" sync/fixture; then exit 1; fi
test ! -e "$sync_dir/candidate.bundle"
test "$(tr '\0' '\n' < "$sync_dir/blocked")" = portable.txt
echo "PASS: silently dropping an upstream fix blocks publication"

fixture version
manifest=apps/server/package.json
printf '%s\n' '{"name":"t3","version":"0.1.16","bin":{"t3":"./dist/bin.mjs"}}' > "$manifest"
finish_fixture
printf '%s\n' '{"name":"t3","version":"0.1.15","private":true,"bin":{"tess":"./dist/bin.mjs"}}' > "$manifest"
git commit -qam 'keep the Tess CLI private'
base=$(git rev-parse HEAD)
bash "$tools/merge.sh" "$sync_dir" start "$base" "$upstream" sync/fixture
test ! -s "$sync_dir/conflicts"
jq -e '.version=="0.1.16" and .private and .bin.tess=="./dist/bin.mjs"' "$manifest" >/dev/null
cp "$manifest" "$sync_dir/resolved"
git restore --staged --worktree --source="$upstream" -- "$manifest"
if bash "$tools/merge.sh" "$sync_dir" finish "$base" "$upstream" sync/fixture; then exit 1; fi
test ! -e "$sync_dir/candidate.bundle"
cp "$sync_dir/resolved" "$manifest"
git add "$manifest"
bash "$tools/merge.sh" "$sync_dir" finish "$base" "$upstream" sync/fixture
echo "PASS: a server version bump keeps the private Tess CLI and a discarded identity blocks publication"

fixture refresh
catalogs=apps/mobile/src/i18n/translations
mkdir -p "$catalogs"
printf '{"one":"Keep","two":"Stale","shared":"Questions","old":["Remove ",["server"]," from T3 Code"]}\n' > "$catalogs/en.json"
printf '{"one":"Behalten","two":"Alt","shared":"Fragen","old":[["server"]," aus T3 Code entfernen"]}\n' > "$catalogs/de.json"
finish_fixture
bash "$tools/merge.sh" "$sync_dir" start "$base" "$upstream" sync/fixture
test "$(cat "$sync_dir/refresh-catalogs")" = apps/mobile
# Tess removed the only screen using this key. A new upstream screen now needs it.
for catalog in "$catalogs"/*.json; do
  jq 'del(.shared)' "$catalog" > "$sync_dir/partial"
  cp "$sync_dir/partial" "$catalog"
done
git add "$catalogs"
mkdir -p "$sync_dir/bin" apps/mobile/node_modules/gt/bin
cat > "$sync_dir/bin/vp" <<'MOCK'
#!/usr/bin/env bash
set -eu
[[ "$*" == 'install --frozen-lockfile --ignore-scripts' || "$*" == 'fmt apps/mobile/src/i18n/translations/de.json apps/mobile/src/i18n/translations/en.json' ]]
MOCK
chmod +x "$sync_dir/bin/vp"
cat > apps/mobile/node_modules/gt/bin/main.js <<'MOCK'
const fs = require("node:fs");
const file = "src/i18n/translations/en.json";
if (!process.argv.includes("--check")) {
  const brand = ["Remove ", ["server"], process.env.REWORD ? " from Tess permanently" : " from Tess"];
  const shared = process.env.MISMATCH ? "Answers" : "Questions";
  fs.writeFileSync(file, JSON.stringify({one: process.env.CHANGE ? "Changed" : "Keep", shared, brand}) + "\n");
  fs.writeFileSync("src/i18n/translations/de.json", JSON.stringify({one: "Behalten", shared, brand}) + "\n");
}
MOCK
if PATH="$sync_dir/bin:$PATH" REWORD=yes bash "$tools/merge.sh" "$sync_dir" finish "$base" "$upstream" sync/fixture; then exit 1; fi
test ! -e "$sync_dir/candidate.bundle"
git restore --worktree -- "$catalogs"
if PATH="$sync_dir/bin:$PATH" CHANGE=yes bash "$tools/merge.sh" "$sync_dir" finish "$base" "$upstream" sync/fixture; then exit 1; fi
test ! -e "$sync_dir/candidate.bundle"
git restore --worktree -- "$catalogs"
if PATH="$sync_dir/bin:$PATH" MISMATCH=yes bash "$tools/merge.sh" "$sync_dir" finish "$base" "$upstream" sync/fixture; then exit 1; fi
test ! -e "$sync_dir/candidate.bundle"
git restore --worktree -- "$catalogs"
PATH="$sync_dir/bin:$PATH" bash "$tools/merge.sh" "$sync_dir" finish "$base" "$upstream" sync/fixture
git show "HEAD:$catalogs/en.json" | jq -e '. == {"one":"Keep","shared":"Questions","brand":["Remove ",["server"]," from Tess"]}' >/dev/null
git show "HEAD:$catalogs/de.json" | jq -e '. == {"one":"Behalten","shared":"Fragen","brand":[["server"]," aus Tess entfernen"]}' >/dev/null
echo "PASS: refresh keeps matching translations and handles exact brand changes without guessing wording"

fixture history
echo first > once.txt
git add .
git commit -qm first
git commit -qm empty --allow-empty
git switch -qc side
echo side > side.txt
git add side.txt
git commit -qm side
git switch -q upstream
git merge --no-ff -qm join side
rm once.txt
finish_fixture
bash "$tools/merge.sh" "$sync_dir" start "$base" "$upstream" sync/fixture
bash "$tools/merge.sh" "$sync_dir" finish "$base" "$upstream" sync/fixture
jq -e '(.commits | length) == 5 and any(.commits[].paths[]; .path == "once.txt" and .result == "superseded upstream")' "$sync_dir/upstream-report.json" >/dev/null
echo "PASS: the report accounts for every commit including merges, reversals and empty commits"

fixture missing-file
printf 'upstream keeps the mixed file\n' > shared.txt
finish_fixture
bash "$tools/merge.sh" "$sync_dir" start "$base" "$upstream" sync/fixture
git rm -fq shared.txt
if bash "$tools/merge.sh" "$sync_dir" finish "$base" "$upstream" sync/fixture; then
  echo "FAIL: deleting a mixed file counted as an adaptation" >&2
  exit 1
fi
test ! -e "$sync_dir/candidate.bundle"
test "$(tr '\0' '\n' < "$sync_dir/blocked")" = shared.txt
echo "PASS: a mixed file cannot be deleted to resolve a conflict"

fixture ci-privilege
printf 'permissions:\n  contents: write\n' >> .github/workflows/ci.yml
finish_fixture
bash "$tools/merge.sh" "$sync_dir" start "$base" "$upstream" sync/fixture
if bash "$tools/merge.sh" "$sync_dir" finish "$base" "$upstream" sync/fixture; then
  echo "FAIL: a clean merge changed workflow privileges" >&2
  exit 1
fi
test ! -e "$sync_dir/candidate.bundle"
test "$(tr '\0' '\n' < "$sync_dir/blocked")" = .github/workflows/ci.yml
echo "PASS: even a clean upstream change cannot grant new workflow permissions"

fixture migration-collision
registry=apps/server/src/persistence/Migrations.ts
incoming=apps/server/src/persistence/Migrations/001_Upstream.ts
moved=apps/server/src/persistence/Migrations/002_Upstream.ts
mkdir -p "$(dirname "$incoming")"
printf 'upstream migration\n' > "$incoming"
printf 'const migrationEntries = [\n  [1, "Upstream", Migration0001],\n] as const;\n' > "$registry"
finish_fixture
mkdir -p "$(dirname "$registry")"
printf 'const migrationEntries = [\n  [1, "Tess", Migration0001],\n] as const;\n' > "$registry"
git add "$registry"
git commit -qm 'existing migration'
base="$(git rev-parse HEAD)"
bash "$tools/merge.sh" "$sync_dir" start "$base" "$upstream" sync/fixture
test ! -e "$incoming"
test "$(cat "$moved")" = "upstream migration"
git restore --source="$upstream" --staged --worktree -- "$registry"
if bash "$tools/merge.sh" "$sync_dir" finish "$base" "$upstream" sync/fixture; then
  echo "FAIL: a migration number was reused" >&2
  exit 1
fi
test ! -e "$sync_dir/candidate.bundle"
tr '\0' '\n' < "$sync_dir/blocked" | grep -Fxq "$registry"
printf 'const migrationEntries = [\n  [1, "Tess", Migration0001],\n  [2, "WrongName", Migration0002],\n] as const;\n' > "$registry"
git add "$registry"
if bash "$tools/merge.sh" "$sync_dir" finish "$base" "$upstream" sync/fixture; then
  echo "FAIL: the new migration got lost" >&2
  exit 1
fi
printf 'import Migration0002 from "./Migrations/002_Upstream.ts";\nconst migrationEntries = [\n  [1, "Tess", Migration0001],\n  [2, "Upstream", Migration0002],\n] as const;\n' > "$registry"
printf 'wrong migration\n' > "$moved"
git add "$registry" "$moved"
if bash "$tools/merge.sh" "$sync_dir" finish "$base" "$upstream" sync/fixture; then
  echo "FAIL: renumbering changed a migration's content" >&2
  exit 1
fi
git show "$upstream:$incoming" > "$moved"
git add "$moved"
bash "$tools/merge.sh" "$sync_dir" finish "$base" "$upstream" sync/fixture
test -s "$sync_dir/candidate.bundle"
jq -e --arg from "$incoming" --arg to "$moved" '.files[$from] == ("adapted in " + $to)' "$sync_dir/upstream-report.json" >/dev/null
echo "PASS: migrations keep the original history and append new upstream entries"

fixture links
source_test=apps/desktop/src/app/DesktopClerk.test.ts
target_test=apps/desktop/src/app/DesktopAppLinks.test.ts
printf 'Clerk and updated single-instance handling\n' > "$source_test"
finish_fixture
git rm -q "$source_test"
mkdir -p apps/desktop/src/app
printf 'Tess single-instance handling\n' > "$target_test"
git add "$target_test"
git commit -qm 'move app links out of Clerk'
base="$(git rev-parse HEAD)"
bash "$tools/merge.sh" "$sync_dir" start "$base" "$upstream" sync/fixture
test ! -e "$source_test"
test "$(tr '\0' '\n' < "$sync_dir/conflicts")" = "$target_test"
grep -q 'Clerk and updated single-instance handling' "$target_test"
printf 'Tess updated single-instance handling\n' > "$target_test"
git add "$target_test"
bash "$tools/merge.sh" "$sync_dir" finish "$base" "$upstream" sync/fixture
jq -e --arg from "$source_test" --arg to "$target_test" \
  '.files[$from] == ("adapted in " + $to) and .files[$to] == "adapted"' "$sync_dir/upstream-report.json" >/dev/null
echo "PASS: fixes for renamed desktop links reach Tess even when Git missed the rename"
