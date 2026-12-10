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
  mkdir -p docs/fork infra/relay .github/workflows
  cp "$tools/../../../docs/fork/FORK-MAP.md" docs/fork/
  printf 'shared ancestor\n' > shared.txt
  printf 'shared ancestor\n' > unresolved.txt
  printf 'upstream relay\n' > infra/relay/settings
  printf 'original CI\n' > .github/workflows/ci.yml
  git add .
  git commit -qm ancestor
  git switch -qc upstream
  printf 'upstream improvement\n' > portable.txt
  printf 'updated CI\n' > .github/workflows/ci.yml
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
finish_fixture
bash "$tools/merge.sh" "$sync_dir" start "$base" "$upstream" sync/fixture
test ! -s "$sync_dir/conflicts"
test ! -e infra/relay/new
test ! -e infra/relay/settings
test ! -e .github/workflows/mobile-cd.yml
test "$(cat .github/workflows/fork-release.yml)" = 'fork deployment'
test "$(cat .github/workflows/ci.yml)" = 'updated CI'
test "$(cat portable.txt)" = 'upstream improvement'
bash "$tools/merge.sh" "$sync_dir" finish "$base" "$upstream" sync/fixture
test "$(git show -s --format=%P HEAD)" = "$base $upstream"
test "$(git rev-parse fork)" = "$base"
git clone --quiet --no-local --single-branch --branch fork . "$test_dir/receiver"
git -C "$test_dir/receiver" fetch "$sync_dir/candidate.bundle" refs/heads/sync/fixture
test "$(git -C "$test_dir/receiver" show -s --format=%P FETCH_HEAD)" = "$base $upstream"
echo "PASS: clean improvements merge while intentional removals stay out"

fixture conflict
printf 'upstream edit\n' > shared.txt
mkdir -p apps/web/src
printf '%s\n' 'import "@clerk/example";' 'export const upstreamFix = true;' > apps/web/src/shared.ts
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
printf 'merged fork and upstream edits\n' > shared.txt
printf 'export const upstreamFix = true;\n' > apps/web/src/shared.ts
printf 'this outside edit must be discarded\n' > portable.txt
printf '{"status":"complete","delete":[],"blocked":[]}\n' > .sync-result.json
printf '{"type":"step_finish"}\n'
MOCK
test "$(cat shared.txt)" = 'merged fork and upstream edits'
test "$(cat apps/web/src/shared.ts)" = 'export const upstreamFix = true;'
test "$(cat portable.txt)" = 'upstream improvement'
bash "$tools/merge.sh" "$sync_dir" finish "$base" "$upstream" sync/fixture
echo "PASS: conflict resolution copies back only the allowlisted file"

fixture shared-restore
mkdir -p apps/web/src
printf '%s\n' 'import "@clerk/example";' > apps/web/src/shared.ts
finish_fixture
bash "$tools/merge.sh" "$sync_dir" start "$base" "$upstream" sync/fixture
if bash "$tools/merge.sh" "$sync_dir" finish "$base" "$upstream" sync/fixture; then
  echo "The candidate reintroduced Clerk in a shared file" >&2
  exit 1
fi
test ! -e "$sync_dir/candidate.bundle"
echo "PASS: known reintroduction in shared source blocks publication"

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
