#!/bin/zsh

setopt err_exit pipe_fail no_unset

SELF_TEST=${0:A}
SCRIPT="${0:A:h}/tess-ship"

make_bundle() {
  local target="$1" version="$2" id="${3:-$BUNDLE_ID}" executable="${4:-${APP_NAME:r}}"
  mkdir -p "$target/Contents/MacOS"
  cat >"$target/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key>
  <string>$id</string>
  <key>CFBundleName</key>
  <string>$executable</string>
  <key>CFBundleExecutable</key>
  <string>$executable</string>
  <key>CFBundleShortVersionString</key>
  <string>$version</string>
</dict>
</plist>
PLIST
  print -r -- '#!/bin/zsh' >"$target/Contents/MacOS/$executable"
  chmod 755 "$target/Contents/MacOS/$executable"
}

seed_userdata() {
  mkdir -p "$USERDATA/drafts" "$USERDATA/accounts" "$USERDATA/projects"
  print -r -- 'sqlite-state' >"$USERDATA/statev2.sqlite"
  print -r -- 'sqlite-wal' >"$USERDATA/statev2.sqlite-wal"
  print -r -- 'draft-one' >"$USERDATA/drafts/thread-one.json"
  print -r -- 'account-refs' >"$USERDATA/accounts/accounts.json"
  print -r -- 'local-overrides' >"$USERDATA/projects/overrides.json"
  print -r -- 'pending-work' >"$USERDATA/pending-work.json"
}

setup_case() {
  local root="$1"
  mkdir -p "$root/home" "$root/state" "$root/apps"
  APP="$root/apps/$APP_NAME"
  APP_EXEC="$APP/Contents/MacOS/${APP_NAME:r}"
  USERDATA="$root/home/.t3/userdata"
  seed_userdata
  make_bundle "$APP" "1.0.0"
}

setup_legacy_case() {
  local root="$1"
  mkdir -p "$root/home" "$root/state" "$root/apps"
  APP="$root/apps/$APP_NAME"
  APP_EXEC="$APP/Contents/MacOS/${APP_NAME:r}"
  USERDATA="$root/home/.t3/userdata"
  seed_userdata
  make_bundle "$root/apps/$LEGACY_APP_NAME" "1.0.0" "$LEGACY_BUNDLE_ID" "${LEGACY_APP_NAME:r}"
  print -r -- '{"version":1,"verifiedAt":"2026-12-05T00:00:00.000Z"}' >"$USERDATA/.safe-storage-verified"
}

prepare_staged_update() {
  make_bundle "$STAGED/$APP_NAME" "1.1.0"
  print -r -- "commit=fixture
version=1.1.0
built=2026-12-02 20:00" >"$STAGED/info"
}

install_test_doubles() {
  local root="$1" mode="$2"
  print -r -- "$$" >"$STATE/waiter.pid"
  TESS_SHIP_CONFIRMED_QUIT=1.1.0
  confirm_legacy_install() { die "a confirmed install asked for another decision"; }
  INSTALL_MODE="$mode"
  CASE_ROOT="$root"
  CASE_PIDS="$root/pids"

  sleep() { SECONDS=$((SECONDS + $1)); }
  verify_bundle() { [[ "$INSTALL_MODE" != unverified && -d "$1" ]]; }
  stage_free_kb() { print 104857600; }
  notify() { print -r -- "$1" >>"$CASE_ROOT/notifications"; }
  server_healthy() {
    if [[ "$INSTALL_MODE" == success ]]; then
      HEALTH_REASON=""
      return 0
    fi
    HEALTH_REASON="the test server never answered"
    return 1
  }
  open_app() {
    local opened name executable
    opened=$(installed_app)
    print -r -- "$opened" >>"$CASE_ROOT/opens"
    APP_OPENED=1
    if [[ "$INSTALL_MODE" == success || "$INSTALL_MODE" == running-unhealthy ]]; then
      name=$(bundle_name_for_id "$opened")
      executable="$opened/Contents/MacOS/${name:r}"
      /usr/bin/python3 -c 'import os,sys; os.execv("/bin/sleep", [sys.argv[1], sys.argv[2]])' \
        "$executable" 120 </dev/null >/dev/null 2>&1 &
      print $! >>"$CASE_PIDS"
    fi
    return 0
  }
}

press_update() {
  local selected_version="${1:-1.1.0}" selected_commit=fixture app_pid=12345
  if [[ -f "$STAGED/info" ]]; then
    prepare_staged_copy "$selected_version" || true
  fi
  cmd_wait_and_install "$selected_version" "$selected_commit" "$app_pid"
}

scenario_ordinary_quit() {
  local root="$1"
  setup_case "$root"
  prepare_staged_update
  install_test_doubles "$root" failure
  # A legacy waiter invocation is no longer an install request.
  (main _wait-and-install) >"$root/output" 2>&1 || true
  [[ ! -e "$root/opens" && ! -e "$PENDING" && -f "$STAGED/info" ]]
  [[ "$(plist "$APP" CFBundleShortVersionString)" == 1.0.0 ]]
}

scenario_superseded_selection() {
  local root="$1"
  setup_case "$root"
  prepare_staged_update
  install_test_doubles "$root" failure
  cmd_wait_and_install 1.0.5 older-commit 12345 >"$root/output" 2>&1
  [[ ! -e "$root/opens" && ! -e "$PENDING" && -f "$STAGED/info" ]]
  [[ "$(plist "$APP" CFBundleShortVersionString)" == 1.0.0 ]]
}

scenario_waiter_timeout() {
  local root="$1"
  setup_case "$root"
  prepare_staged_update
  install_test_doubles "$root" failure
  local requesting_app_running=1
  app_running() { (( requesting_app_running )); }
  app_pids() { (( requesting_app_running )) && print 12345 || true; }
  sleep() {
    if [[ "$1" == 1 ]]; then
      SECONDS=$(( SECONDS + 61 ))
    else
      requesting_app_running=0
    fi
  }
  cmd_wait_and_install 1.1.0 fixture 12345 >"$root/output" 2>&1
  grep -Fq 'Nightly did not quit after requesting the update' "$root/output"
  [[ ! -e "$root/opens" && ! -e "$PENDING" && -f "$STAGED/info" ]]
  [[ "$(plist "$APP" CFBundleShortVersionString)" == 1.0.0 ]]
}

scenario_older_app() {
  local root="$1" action="$2"
  setup_case "$root"
  prepare_staged_update
  install_test_doubles "$root" success
  unset TESS_SHIP_CONFIRMED_QUIT
  local waiting=1 decisions=0 reopened=0
  app_pids() { (( waiting )) && print 12345 || true; }
  app_running() { (( ${waiting:-0} || ${reopened:-0} || ${APP_OPENED:-0} )); }
  copy_bundle() {
    print -r -- "$(( ! waiting ))" >"$CASE_ROOT/copy-polls"
    /bin/cp -Rcp "$1" "$2"
  }
  sleep() {
    if (( waiting )); then
      SECONDS=$(( SECONDS + 245 ))
      waiting=0
    else
      SECONDS=$(( SECONDS + $1 ))
    fi
  }
  confirm_legacy_install() {
    [[ "$1" == 1.1.0 && ! -d "$PENDING" ]] || die "unexpected update confirmation"
    (( ! waiting && ! OWN_LOCK )) || die "confirmation blocked the running app or held the lock"
    (( ++decisions ))
    case "$action" in
      cancel) return 1 ;;
      reopen) reopened=1 ;;
      replace) print -r -- 'version=1.1.0
commit=other' >"$STAGED/info" ;;
      retry) print -r -- 12346 >"$STATE/waiter.pid" ;;
    esac
    return 0
  }
  press_update >"$root/output" 2>&1
  (( decisions == 1 )) || die "missed the install decision after the delayed quit"
  if [[ "$action" == install ]]; then
    [[ "$(plist "$APP" CFBundleShortVersionString)" == 1.1.0 && -e "$root/opens" && ! -e "$PENDING" ]]
  else
    [[ ! -e "$root/opens" && ! -e "$PENDING" && -f "$STAGED/info" && "$(plist "$APP" CFBundleShortVersionString)" == 1.0.0 ]]
  fi
}

scenario_failure() {
  local root="$1"
  setup_case "$root"
  prepare_staged_update
  install_test_doubles "$root" failure
  press_update >"$root/output" 2>&1
}

scenario_confirmed_reopen() {
  local root="$1"
  setup_case "$root"
  prepare_staged_update
  install_test_doubles "$root" success
  app_pids() { :; }
  app_running() { return 0; }
  press_update >"$root/output" 2>&1
  grep -Fq 'Nightly is running again' "$root/output"
  [[ ! -e "$root/opens" && ! -e "$PENDING" && -f "$STAGED/info" ]]
  [[ "$(plist "$APP" CFBundleShortVersionString)" == 1.0.0 ]]
}

scenario_confirmed_lingering_child() {
  local root="$1"
  setup_case "$root"
  prepare_staged_update
  install_test_doubles "$root" success
  APP_OPENED=0
  APP_POLLS=0
  app_pids() { :; }
  copy_bundle() {
    print -r -- "$APP_POLLS" >"$CASE_ROOT/copy-polls"
    /bin/cp -Rcp "$1" "$2"
  }
  app_running() {
    (( APP_OPENED )) && return 0
    APP_POLLS=$(( APP_POLLS + 1 ))
    # Simulate one lingering helper poll after the main pid exits before full shutdown.
    (( APP_POLLS == 1 )) && return 0
    return 1
  }
  press_update >"$root/output" 2>&1
}

scenario_success() {
  local root="$1"
  setup_case "$root"
  prepare_staged_update
  install_test_doubles "$root" success
  APP_OPENED=0
  APP_POLLS=0
  copy_bundle() {
    print -r -- "$APP_POLLS" >"$CASE_ROOT/copy-polls"
    /bin/cp -Rcp "$1" "$2"
  }
  app_running() {
    (( APP_OPENED )) && return 0
    APP_POLLS=$(( APP_POLLS + 1 ))
    return 1
  }
  press_update >"$root/output" 2>&1
}

scenario_unverified_logins() {
  local root="$1"
  setup_case "$root"
  prepare_staged_update
  install_test_doubles "$root" success
  /usr/libexec/PlistBuddy -c "Set :CFBundleName Before Rename" "$APP/Contents/Info.plist"
  press_update >"$root/output" 2>&1 && return 1
  [[ "$(plist "$APP" CFBundleShortVersionString)" == 1.0.0 && ! -e "$PENDING" ]]
  [[ ! -e "$root/opens" ]]
  grep -Fq 'Open Tess once on this version so it can move your saved logins, then quit again.'     "$root/notifications"
}

# The same identity change installs once the marker says Tess has moved the saved logins.
scenario_identity_change_with_verified_logins() {
  local root="$1"
  setup_case "$root"
  prepare_staged_update
  install_test_doubles "$root" success
  /usr/libexec/PlistBuddy -c "Set :CFBundleName Before Rename" "$APP/Contents/Info.plist"
  print -r -- '{"version":1,"verifiedAt":"2026-12-05T00:00:00.000Z"}' >"$USERDATA/.safe-storage-verified"
  APP_OPENED=0
  APP_POLLS=0
  copy_bundle() {
    print -r -- "$APP_POLLS" >"$CASE_ROOT/copy-polls"
    /bin/cp -Rcp "$1" "$2"
  }
  app_running() {
    (( APP_OPENED )) && return 0
    APP_POLLS=$(( APP_POLLS + 1 ))
    return 1
  }
  press_update >"$root/output" 2>&1
}

scenario_missing_staged() {
  local root="$1"
  setup_case "$root"
  install_test_doubles "$root" failure
  press_update >"$root/output" 2>&1
}

scenario_refused() {
  local root="$1"
  setup_case "$root"
  prepare_staged_update
  install_test_doubles "$root" failure
  print -r -- "version=1.1.0
attempts=2
last=2026-12-02 20:00" >"$FAILED_ATTEMPTS"
  press_update >"$root/output" 2>&1
}

scenario_unverified() {
  local root="$1"
  setup_case "$root"
  prepare_staged_update
  install_test_doubles "$root" unverified
  press_update >"$root/output" 2>&1
}

scenario_manual_rollback() {
  local root="$1"
  setup_case "$root"
  prepare_staged_update
  install_test_doubles "$root" running-unhealthy
  press_update >"$root/output" 2>&1

  local first_pid
  first_pid=$(head -1 "$root/pids")
  kill "$first_pid" 2>/dev/null || true
  wait "$first_pid" 2>/dev/null || true
  cmd_rollback >>"$root/output" 2>&1
}

scenario_adoption() {
  local root="$1"
  setup_legacy_case "$root"
  prepare_staged_update
  install_test_doubles "$root" success
  APP_OPENED=0
  APP_POLLS=0
  copy_bundle() {
    print -r -- "$APP_POLLS" >"$CASE_ROOT/copy-polls"
    /bin/cp -Rcp "$1" "$2"
  }
  app_running() {
    (( APP_OPENED )) && return 0
    APP_POLLS=$(( APP_POLLS + 1 ))
    return 1
  }
  press_update >"$root/output" 2>&1
}

scenario_rename_rollback() {
  local root="$1"
  setup_legacy_case "$root"
  prepare_staged_update
  install_test_doubles "$root" running-unhealthy
  press_update >"$root/output" 2>&1

  local first_pid
  first_pid=$(head -1 "$root/pids")
  kill "$first_pid" 2>/dev/null || true
  wait "$first_pid" 2>/dev/null || true
  cmd_rollback >>"$root/output" 2>&1
}

scenario_dual_installed_refusal() {
  local root="$1"
  setup_case "$root"
  make_bundle "$root/apps/$LEGACY_APP_NAME" "1.0.0" "$LEGACY_BUNDLE_ID" "${LEGACY_APP_NAME:r}"
  check_for_update >"$root/output" 2>&1
}

scenario_neither_app() {
  local root="$1"
  mkdir -p "$root/home" "$root/state" "$root/apps"
  APP="$root/apps/$APP_NAME"
  APP_EXEC="$APP/Contents/MacOS/${APP_NAME:r}"
  USERDATA="$root/home/.t3/userdata"
  mkdir -p "$USERDATA"
  notify() { print -r -- "$1" >>"$root/notifications"; }
  check_for_update >"$root/output" 2>&1
}

scenario_app_pids_both_names() {
  local root="$1"
  setup_case "$root"
  local legacy_exec="$root/apps/$LEGACY_APP_NAME/Contents/MacOS/${LEGACY_APP_NAME:r}"
  /usr/bin/python3 -c 'import os,sys; pid=os.posix_spawn("/bin/sleep", [sys.argv[1], "30"], os.environ); print(pid, flush=True)' \
    "$APP_EXEC" >"$root/current.pid"
  /usr/bin/python3 -c 'import os,sys; pid=os.posix_spawn("/bin/sleep", [sys.argv[1], "30"], os.environ); print(pid, flush=True)' \
    "$legacy_exec" >"$root/legacy.pid"
  local current_pid legacy_pid
  current_pid=$(<"$root/current.pid")
  legacy_pid=$(<"$root/legacy.pid")
  print -r -- "$current_pid" >"$root/expected"
  print -r -- "$legacy_pid" >>"$root/expected"
  /usr/bin/sort -n "$root/expected" >"$root/expected.sorted"
  mv "$root/expected.sorted" "$root/expected"
  app_pids | /usr/bin/sort -n >"$root/matched"
  kill "$current_pid" "$legacy_pid" 2>/dev/null || true
}

scenario_app_pids_skips_children() {
  local root="$1"
  setup_case "$root"
  # The fake Nightly re-runs its own executable for two children, as Electron does.
  /usr/bin/python3 -c '
import os, sys
exe = sys.argv[1]
main = os.fork()
if main == 0:
    children = [os.posix_spawn("/bin/sleep", [exe, "30"], os.environ) for _ in range(2)]
    with open(sys.argv[2], "w") as f:
        print(*children, file=f)
    os.execv("/bin/sleep", [exe, "30"])
print(main, flush=True)
' "$APP_EXEC" "$root/children" >"$root/main.pid"
  local main_pid; main_pid=$(<"$root/main.pid")
  sleep 1
  print -r -- "$main_pid" >"$root/expected"
  app_pids >"$root/matched"
  local first_child second_child
  read -r first_child second_child <"$root/children"
  kill "$first_child" "$second_child" "$main_pid" 2>/dev/null || true
}

scenario_app_pids_skips_outside_bridge() {
  local root="$1"
  setup_case "$root"
  # The Nightly itself runs with no arguments; an agent's bridge re-runs the executable from outside the app.
  /usr/bin/python3 -c '
import os, sys
exe = sys.argv[1]
r, w = os.pipe()
main = os.fork()
if main == 0:
    os.close(w); os.dup2(r, 0)
    os.execv("/bin/cat", [exe])
holder = os.fork()
if holder == 0:
    os.close(r); os.set_inheritable(w, True); os.execv("/bin/sleep", ["sleep", "30"])
os.close(w)
bridge = os.posix_spawn("/bin/sh", [exe, "-c", "sleep 30; :", "acp-mcp-bridge"], os.environ)
print(main, bridge, holder, flush=True)
' "$APP_EXEC" >"$root/pids"
  local main_pid bridge_pid holder_pid; read -r main_pid bridge_pid holder_pid <"$root/pids"
  sleep 1
  print -r -- "$main_pid" >"$root/expected"
  app_pids >"$root/matched"
  kill "$main_pid" "$bridge_pid" "$holder_pid" 2>/dev/null || true
}

if [[ "${1:-}" == __scenario ]]; then
  scenario_name="$2"
  scenario_root="$3"
  export HOME="$scenario_root/home" T3_SHIP_STATE="$scenario_root/state"
  source "$SCRIPT"
  case "$scenario_name" in
    failure) scenario_failure "$scenario_root" ;;
    ordinary-quit) scenario_ordinary_quit "$scenario_root" ;;
    superseded-selection) scenario_superseded_selection "$scenario_root" ;;
    waiter-timeout) scenario_waiter_timeout "$scenario_root" ;;
    legacy-confirm-*) scenario_older_app "$scenario_root" "${scenario_name#legacy-confirm-}" ;;
    confirmed-reopen) scenario_confirmed_reopen "$scenario_root" ;;
    confirmed-lingering-child) scenario_confirmed_lingering_child "$scenario_root" ;;
    success) scenario_success "$scenario_root" ;;
    missing-staged) scenario_missing_staged "$scenario_root" ;;
    refused) scenario_refused "$scenario_root" ;;
    manual-rollback) scenario_manual_rollback "$scenario_root" ;;
    adoption) scenario_adoption "$scenario_root" ;;
    rename-rollback) scenario_rename_rollback "$scenario_root" ;;
    dual-installed-refusal) scenario_dual_installed_refusal "$scenario_root" ;;
    neither-app) scenario_neither_app "$scenario_root" ;;
    app-pids-both-names) scenario_app_pids_both_names "$scenario_root" ;;
    app-pids-skips-children) scenario_app_pids_skips_children "$scenario_root" ;;
    app-pids-skips-outside-bridge) scenario_app_pids_skips_outside_bridge "$scenario_root" ;;
    unverified) scenario_unverified "$scenario_root" ;;
    unverified-logins) scenario_unverified_logins "$scenario_root" ;;
    identity-change-with-verified-logins) scenario_identity_change_with_verified_logins "$scenario_root" ;;
    *) print -ru2 -- "unknown scenario: $scenario_name"; exit 1 ;;
  esac
  exit 0
fi

TEST_ROOT=$(mktemp -d "${TMPDIR:-/tmp}/tess-ship-test.XXXXXXXX")
trap 'rm -rf "$TEST_ROOT"' EXIT

line_count() {
  if [[ -f "$1" ]]; then
    /usr/bin/wc -l <"$1" | /usr/bin/tr -d ' '
  else
    print 0
  fi
}

plist_value() {
  /usr/libexec/PlistBuddy -c "Print :$2" "$1/Contents/Info.plist" 2>/dev/null || true
}

case_app_running() {
  local executable="$1/apps/Tess (Nightly).app/Contents/MacOS/Tess (Nightly)"
  [[ -n "$(/bin/ps -Ao pid=,command= | /usr/bin/awk -v e="$executable" '{
    pid = $1; sub(/^ *[0-9]+ /, "")
    if (index($0, e) == 1 && (length($0) == length(e) || substr($0, length(e) + 1, 1) == " ")) print pid
  }')" ]]
}

print_case_output() {
  if [[ -f "$1/output" ]]; then
    print -ru2 -- "--- output"
    cat "$1/output" >&2
  fi
}

case_failed() {
  local root="$1" name="$2"; shift 2
  print -ru2 -- "not ok - $name: $*"
  print_case_output "$root"
  return 1
}

kv() { [[ -f "$1" ]] && /usr/bin/sed -n "s/^$2=//p" "$1" | head -1 || true; }

validate_userdata_preserved() {
  local root="$1" name="$2" USERDATA="$1/home/.t3/userdata"
  local expected=(sqlite-state sqlite-wal draft-one account-refs local-overrides pending-work)
  local actual=(
    "$(cat "$USERDATA/statev2.sqlite" 2>/dev/null)"
    "$(cat "$USERDATA/statev2.sqlite-wal" 2>/dev/null)"
    "$(cat "$USERDATA/drafts/thread-one.json" 2>/dev/null)"
    "$(cat "$USERDATA/accounts/accounts.json" 2>/dev/null)"
    "$(cat "$USERDATA/projects/overrides.json" 2>/dev/null)"
    "$(cat "$USERDATA/pending-work.json" 2>/dev/null)"
  )
  local i
  for (( i = 1; i <= ${#expected[@]}; i++ )); do
    [[ "${actual[$i]}" == "${expected[$i]}" ]] ||
      { case_failed "$root" "$name" "user data fixture $i changed during the update"; return 1; }
  done
  return 0
}

validate_failure_case() {
  local root="$1" name="$2" case_status="$3"
  (( case_status == 0 )) || { case_failed "$root" "$name" "the waiter exited with status $case_status"; return 1; }

  local output_text notifications_text open_count
  output_text=$(cat "$root/output")
  notifications_text=$(cat "$root/notifications" 2>/dev/null || true)
  open_count=$(line_count "$root/opens")
  [[ "$output_text" == *"did not pass its launch check"* ]] ||
    { case_failed "$root" "$name" "the failed launch was not recorded"; return 1; }
  [[ "$output_text" == *"restored 1.0.0"* ]] ||
    { case_failed "$root" "$name" "the previous app was not restored"; return 1; }
  [[ "$notifications_text" == *"did not pass its launch check"* ]] ||
    { case_failed "$root" "$name" "the failure notification was not shown"; return 1; }
  [[ "$open_count" == 1 ]] ||
    { case_failed "$root" "$name" "a rolled-back install opened the app $(( open_count - 1 )) extra times"; return 1; }
  if case_app_running "$root"; then
    case_failed "$root" "$name" "a rolled-back install left the app running"
    return 1
  fi
  validate_userdata_preserved "$root" "$name" || return 1
  local -a archived
  archived=( "$root/state/failed."*/bundle(N) )
  [[ ${#archived[@]} -eq 1 ]] ||
    { case_failed "$root" "$name" "the failed install was not archived exactly once"; return 1; }
  [[ "$(kv "${archived[1]}/info" version)" == 1.1.0 ]] ||
    { case_failed "$root" "$name" "the failed install archive does not name the failed version"; return 1; }
  [[ "$(cat "${archived[1]}/db-before/statev2.sqlite" 2>/dev/null)" == sqlite-state ]] ||
    { case_failed "$root" "$name" "the pre-update database backup did not survive rollback"; return 1; }
  [[ ! -e "$root/state/staged" ]] ||
    { case_failed "$root" "$name" "the failed version was left staged"; return 1; }
  [[ "$(kv "$root/state/failed-attempts" attempts)" == 1 ]] ||
    { case_failed "$root" "$name" "the failed launch was not recorded once"; return 1; }
  return 0
}

validate_success_case() {
  local root="$1" name="$2" case_status="$3"
  (( case_status == 0 )) || { case_failed "$root" "$name" "the waiter exited with status $case_status"; return 1; }

  local output_text notifications_text open_count
  output_text=$(cat "$root/output")
  notifications_text=$(cat "$root/notifications" 2>/dev/null || true)
  open_count=$(line_count "$root/opens")
  [[ "$output_text" == *"installed 1.1.0"* ]] ||
    { case_failed "$root" "$name" "the install did not finish"; return 1; }
  [[ "$(head -1 "$root/notifications" 2>/dev/null)" == "Updating Tess to 1.1.0…" ]] ||
    { case_failed "$root" "$name" "the quit did not announce the update before installing"; return 1; }
  [[ "$notifications_text" == *"Updated to 1.1.0"* ]] ||
    { case_failed "$root" "$name" "the success notification was not shown"; return 1; }
  [[ "$(cat "$root/copy-polls" 2>/dev/null)" == 0 ]] ||
    { case_failed "$root" "$name" "the app bundle was copied after the quit instead of while Nightly was running"; return 1; }
  # setup_case leaves no login marker: a same-identity update never asks for one.
  [[ "$output_text$notifications_text" != *"move your saved logins"* ]] ||
    { case_failed "$root" "$name" "an update that keeps the app's identity asked for its saved logins to be moved"; return 1; }
  [[ "$open_count" == 1 ]] ||
    { case_failed "$root" "$name" "a successful install opened the app $open_count times instead of once"; return 1; }
  if ! case_app_running "$root"; then
    case_failed "$root" "$name" "a successful install did not leave the app running"
    return 1
  fi
  validate_userdata_preserved "$root" "$name" || return 1
  [[ "$(plist_value "$root/apps/Tess (Nightly).app" CFBundleShortVersionString)" == 1.1.0 ]] ||
    { case_failed "$root" "$name" "the healthy upgrade did not leave 1.1.0 installed"; return 1; }
  [[ "$(kv "$root/state/installed" version)" == 1.1.0 &&
     "$(kv "$root/state/installed" commit)" == fixture ]] ||
    { case_failed "$root" "$name" "the healthy upgrade did not record the installed version and commit"; return 1; }
  [[ ! -e "$root/state/pending" && ! -e "$root/state/staged" && ! -e "$root/state/failed-attempts" ]] ||
    { case_failed "$root" "$name" "the healthy upgrade left pending, staged or failed state behind"; return 1; }
  [[ -d "$root/state/previous/Tess (Nightly).app" &&
     "$(plist_value "$root/state/previous/Tess (Nightly).app" CFBundleShortVersionString)" == 1.0.0 ]] ||
    { case_failed "$root" "$name" "the healthy upgrade did not keep the rollback bundle"; return 1; }
  return 0
}

validate_missing_staged_case() {
  local root="$1" name="$2" case_status="$3"
  (( case_status == 0 )) || { case_failed "$root" "$name" "the waiter exited with status $case_status"; return 1; }

  local open_count
  open_count=$(line_count "$root/opens")
  [[ "$open_count" == 0 ]] ||
    { case_failed "$root" "$name" "an aborted install opened the app"; return 1; }
  return 0
}

validate_refused_case() {
  local root="$1" name="$2" case_status="$3"
  (( case_status == 0 )) || { case_failed "$root" "$name" "the waiter exited with status $case_status"; return 1; }

  local output_text notifications_text open_count
  output_text=$(cat "$root/output")
  notifications_text=$(cat "$root/notifications" 2>/dev/null || true)
  open_count=$(line_count "$root/opens")
  [[ "$output_text" == *"leaving the staged copy alone"* ]] ||
    { case_failed "$root" "$name" "the refused version was not left staged"; return 1; }
  [[ "$notifications_text" == *"update is paused"* ]] ||
    { case_failed "$root" "$name" "the refusal notification was not shown"; return 1; }
  [[ "$open_count" == 0 ]] ||
    { case_failed "$root" "$name" "a refused install opened the app"; return 1; }
  return 0
}

validate_unverified_case() {
  local root="$1" name="$2" case_status="$3"
  (( case_status != 0 )) || { case_failed "$root" "$name" "the waiter did not report its failure"; return 1; }

  local notifications_text open_count
  notifications_text=$(cat "$root/notifications" 2>/dev/null || true)
  open_count=$(line_count "$root/opens")
  [[ "$notifications_text" == *"did not install"* ]] ||
    { case_failed "$root" "$name" "a failed install was not announced"; return 1; }
  [[ "$open_count" == 0 ]] ||
    { case_failed "$root" "$name" "a failed install opened the app"; return 1; }
  return 0
}

validate_manual_rollback_case() {
  local root="$1" name="$2" case_status="$3"
  (( case_status == 0 )) || { case_failed "$root" "$name" "the scenario exited with status $case_status"; return 1; }

  local output_text open_count
  output_text=$(cat "$root/output")
  open_count=$(line_count "$root/opens")
  [[ "$output_text" == *"did not pass its launch check"* ]] ||
    { case_failed "$root" "$name" "the failed launch was not recorded"; return 1; }
  [[ "$output_text" == *"restored 1.0.0"* ]] ||
    { case_failed "$root" "$name" "the previous app was not restored"; return 1; }
  [[ "$open_count" == 2 ]] ||
    { case_failed "$root" "$name" "manual rollback opened the app $(( open_count - 1 )) times instead of once"; return 1; }
  if ! case_app_running "$root"; then
    case_failed "$root" "$name" "manual rollback did not reopen the app"
    return 1
  fi
  validate_userdata_preserved "$root" "$name" || return 1
  return 0
}

validate_adoption_case() {
  local root="$1" name="$2" case_status="$3"
  validate_success_case "$root" "$name" "$case_status" || return 1
  [[ -d "$root/apps/Tess (Nightly).app" && ! -e "$root/apps/T3 Code (Nightly).app" ]] ||
    { case_failed "$root" "$name" "the new bundle did not replace the legacy path"; return 1; }
  local -a archived
  archived=( "$root/state/previous/"*.app(N) )
  [[ ${#archived[@]} -eq 1 ]] ||
    { case_failed "$root" "$name" "the legacy bundle was not archived in previous"; return 1; }
  [[ "$(plist_value "${archived[1]}" CFBundleIdentifier)" == com.t3tools.t3code &&
     "$(plist_value "${archived[1]}" CFBundleShortVersionString)" == 1.0.0 ]] ||
    { case_failed "$root" "$name" "the archived bundle is not the legacy app"; return 1; }
  return 0
}

validate_rename_rollback_case() {
  local root="$1" name="$2" case_status="$3"
  (( case_status == 0 )) || { case_failed "$root" "$name" "the scenario exited with status $case_status"; return 1; }
  local output_text
  output_text=$(cat "$root/output")
  [[ "$output_text" == *"restored 1.0.0"* ]] ||
    { case_failed "$root" "$name" "the legacy app was not restored"; return 1; }
  [[ -d "$root/apps/T3 Code (Nightly).app" && ! -e "$root/apps/Tess (Nightly).app" ]] ||
    { case_failed "$root" "$name" "rollback did not restore the legacy bundle path"; return 1; }
  [[ "$(plist_value "$root/apps/T3 Code (Nightly).app" CFBundleIdentifier)" == com.t3tools.t3code ]] ||
    { case_failed "$root" "$name" "rollback did not restore the legacy bundle id"; return 1; }
  return 0
}

validate_dual_installed_refusal_case() {
  local root="$1" name="$2" case_status="$3"
  (( case_status != 0 )) || { case_failed "$root" "$name" "two installed identities were accepted"; return 1; }
  [[ "$(cat "$root/output")" == *"both Tess and T3 Code are installed"* ]] ||
    { case_failed "$root" "$name" "the refusal did not name both identities"; return 1; }
  return 0
}

validate_neither_app_case() {
  local root="$1" name="$2" case_status="$3"
  (( case_status != 0 )) || { case_failed "$root" "$name" "a missing app was accepted"; return 1; }
  [[ "$(cat "$root/output")" == *"neither Tess nor T3 Code was found"* ]] ||
    { case_failed "$root" "$name" "the missing app error is not loud"; return 1; }
  [[ "$(cat "$root/notifications" 2>/dev/null)" == *"could not find the installed app"* ]] ||
    { case_failed "$root" "$name" "the missing app did not notify"; return 1; }
  return 0
}

validate_app_pids_both_names_case() {
  local root="$1" name="$2" case_status="$3"
  (( case_status == 0 )) || { case_failed "$root" "$name" "the scenario exited with status $case_status"; return 1; }
  /usr/bin/cmp -s "$root/expected" "$root/matched" ||
    { case_failed "$root" "$name" "app_pids did not match both the Tess and T3 Code executables"; return 1; }
  return 0
}

validate_app_pids_skips_children_case() {
  local root="$1" name="$2" case_status="$3"
  (( case_status == 0 )) || { case_failed "$root" "$name" "the scenario exited with status $case_status"; return 1; }
  /usr/bin/cmp -s "$root/expected" "$root/matched" ||
    { case_failed "$root" "$name" "app_pids returned the app's own child processes"; return 1; }
  return 0
}

run_case() {
  local name="$1" scenario="$2" validate="$3"
  local root="$TEST_ROOT/$name" case_status result=0
  mkdir -p "$root"
  if /bin/zsh "$SELF_TEST" __scenario "$scenario" "$root"; then
    case_status=0
  else
    case_status=$?
  fi
  if "$validate" "$root" "$name" "$case_status"; then
    print -r -- "ok - $name"
  else
    result=1
  fi
  if [[ -f "$root/pids" ]]; then
    local pid
    while read -r pid; do
      kill "$pid" 2>/dev/null || true
    done <"$root/pids"
  fi
  return "$result"
}


run_state_move_case() {
  local name="state-move-is-once-and-keeps-a-legacy-link"
  local root="$TEST_ROOT/$name"
  mkdir -p "$root/home/.t3-ship/signing"
  print -r -- "kept" >"$root/home/.t3-ship/signing/marker"

  if ! HOME="$root/home" /bin/zsh "$SCRIPT" hold >"$root/first-output" 2>&1; then
    case_failed "$root" "$name" "the first tess-ship run failed"
    return 1
  fi
  [[ -f "$root/home/.tess-ship/signing/marker" ]] ||
    { case_failed "$root" "$name" "the signing marker did not move"; return 1; }
  [[ -L "$root/home/.t3-ship" ]] ||
    { case_failed "$root" "$name" "the legacy path is not a symlink"; return 1; }
  [[ "$(readlink "$root/home/.t3-ship")" == "$root/home/.tess-ship" ]] ||
    { case_failed "$root" "$name" "the legacy symlink points somewhere else"; return 1; }

  local before after
  before=$(/usr/bin/stat -f %i "$root/home/.tess-ship")
  if ! HOME="$root/home" /bin/zsh "$SCRIPT" hold >"$root/second-output" 2>&1; then
    case_failed "$root" "$name" "the second tess-ship run failed"
    return 1
  fi
  after=$(/usr/bin/stat -f %i "$root/home/.tess-ship")
  [[ "$before" == "$after" ]] ||
    { case_failed "$root" "$name" "the second run replaced the state directory"; return 1; }
  [[ "$(cat "$root/second-output")" != *"moved the ship state"* ]] ||
    { case_failed "$root" "$name" "the second run repeated the move"; return 1; }
  print -r -- "ok - $name"
  return 0
}

run_both_state_dirs_case() {
  local name="both-state-directories-are-left-alone"
  local root="$TEST_ROOT/$name"
  mkdir -p "$root/home/.t3-ship/signing" "$root/home/.tess-ship/signing"
  print -r -- "legacy" >"$root/home/.t3-ship/signing/marker"
  print -r -- "current" >"$root/home/.tess-ship/signing/marker"

  if ! HOME="$root/home" /bin/zsh "$SCRIPT" hold >"$root/output" 2>&1; then
    case_failed "$root" "$name" "the tess-ship run failed"
    return 1
  fi
  [[ ! -L "$root/home/.t3-ship" && ! -L "$root/home/.tess-ship" ]] ||
    { case_failed "$root" "$name" "one directory was replaced by a symlink"; return 1; }
  [[ "$(cat "$root/home/.t3-ship/signing/marker")" == legacy &&
     "$(cat "$root/home/.tess-ship/signing/marker")" == current ]] ||
    { case_failed "$root" "$name" "one state directory was overwritten"; return 1; }
  [[ -f "$root/home/.tess-ship/hold" && ! -e "$root/home/.t3-ship/hold" ]] ||
    { case_failed "$root" "$name" "the run did not use the tess-ship state directory"; return 1; }
  [[ "$(cat "$root/output")" == *"both "*" are real directories"* ]] ||
    { case_failed "$root" "$name" "the warning was not logged"; return 1; }
  print -r -- "ok - $name"
  return 0
}

run_shim_case() {
  local name="legacy-shim-installs-and-execs-tess-ship"
  local root="$TEST_ROOT/$name"
  local repo="$root/repo" shim="${SELF_TEST:h}/t3-ship"
  mkdir -p "$repo/scripts/fork" "$root/home"
  cat >"$repo/scripts/fork/tess-ship" <<PAYLOAD
#!/bin/zsh
print -r -- "\$*" >"$root/executed"
PAYLOAD
  chmod 755 "$repo/scripts/fork/tess-ship"
  git -C "$repo" init -q -b main
  git -C "$repo" add scripts/fork/tess-ship
  git -C "$repo" -c user.name=Tess -c user.email=tess@example.com commit -qm init

  if ! HOME="$root/home" TESS_SHIP_REPO_DIR="$repo" /bin/zsh "$shim" check now >"$root/output" 2>&1; then
    case_failed "$root" "$name" "the shim run failed"
    return 1
  fi
  [[ -x "$root/home/.local/bin/tess-ship" ]] ||
    { case_failed "$root" "$name" "tess-ship was not installed executable"; return 1; }
  /usr/bin/cmp -s "$root/home/.local/bin/tess-ship" "$repo/scripts/fork/tess-ship" ||
    { case_failed "$root" "$name" "the installed tess-ship does not match main"; return 1; }
  [[ "$(cat "$root/executed" 2>/dev/null)" == "check now" ]] ||
    { case_failed "$root" "$name" "the shim did not exec tess-ship with its arguments"; return 1; }
  print -r -- "ok - $name"
  return 0
}


run_install_self_case() {
  local name="install-self-installs-tess-ship-and-the-legacy-shim"
  local root="$TEST_ROOT/$name"
  local repo="$root/repo"
  mkdir -p "$repo/scripts/fork" "$root/home"
  print -r -- 'new tool' >"$repo/scripts/fork/tess-ship"
  print -r -- 'forwarding shim' >"$repo/scripts/fork/t3-ship"
  print -r -- 'instabox planter' >"$repo/scripts/fork/instabox-setup.sh"
  git -C "$repo" init -q -b main
  git -C "$repo" add scripts/fork/tess-ship scripts/fork/t3-ship scripts/fork/instabox-setup.sh
  git -C "$repo" -c user.name=Tess -c user.email=tess@example.com commit -qm init

  if ! HOME="$root/home" /bin/zsh -c 'source "$1"; REPO_DIR="$2"; install_self' \
      zsh "$SCRIPT" "$repo" >"$root/output" 2>&1; then
    case_failed "$root" "$name" "install_self failed"
    return 1
  fi
  # 'merge' runs install_self before 'release'; an up-to-date install must not stop it.
  if ! HOME="$root/home" /bin/zsh -c 'source "$1"; REPO_DIR="$2"; install_self' \
      zsh "$SCRIPT" "$repo" >>"$root/output" 2>&1; then
    case_failed "$root" "$name" "install_self failed when the tools were already current"
    return 1
  fi
  local changed_flags
  changed_flags=$(HOME="$root/home" /bin/zsh -c 'source "$1"; REPO_DIR="$2"; install_self >/dev/null; print -n $INSTALLED_CHANGED' \
      zsh "$SCRIPT" "$repo" 2>>"$root/output")
  [[ "$changed_flags" == 0 ]] ||
    { case_failed "$root" "$name" "an unchanged install must not ask merge to re-exec"; return 1; }
  print -r -- 'newer tool' >"$repo/scripts/fork/tess-ship"
  git -C "$repo" -c user.name=Tess -c user.email=tess@example.com commit -qam newer
  changed_flags=$(HOME="$root/home" /bin/zsh -c 'source "$1"; REPO_DIR="$2"; install_self >/dev/null; print -n $INSTALLED_CHANGED' \
      zsh "$SCRIPT" "$repo" 2>>"$root/output")
  [[ "$changed_flags" == 1 ]] ||
    { case_failed "$root" "$name" "a changed install must ask merge to re-exec"; return 1; }
  print -r -- 'new tool' >"$repo/scripts/fork/tess-ship"
  git -C "$repo" -c user.name=Tess -c user.email=tess@example.com commit -qam back
  HOME="$root/home" /bin/zsh -c 'source "$1"; REPO_DIR="$2"; install_self' zsh "$SCRIPT" "$repo" >>"$root/output" 2>&1
  [[ -x "$root/home/.local/bin/tess-ship" && -x "$root/home/.local/bin/t3-ship" &&
     -x "$root/home/.local/bin/instabox-setup.sh" ]] ||
    { case_failed "$root" "$name" "all tools were not installed executable"; return 1; }
  [[ "$(cat "$root/home/.local/bin/tess-ship")" == "new tool" &&
     "$(cat "$root/home/.local/bin/t3-ship")" == "forwarding shim" &&
     "$(cat "$root/home/.local/bin/instabox-setup.sh")" == "instabox planter" ]] ||
    { case_failed "$root" "$name" "the installed contents do not match main"; return 1; }
  print -r -- "ok - $name"
  return 0
}


run_lock_same_pid_case() {
  local name="take-lock-adopts-a-lock-held-by-its-own-pid"
  local root="$TEST_ROOT/$name"
  mkdir -p "$root/home" "$root/state/lock"
  # After exec the new tess-ship has the old one's pid, so a lock naming $$ is its own.
  if ! HOME="$root/home" TESS_SHIP_STATE="$root/state" /bin/zsh -c \
      'source "$1"; print $$ >"$STATE/lock/pid"; take_lock && (( OWN_LOCK ))' \
      zsh "$SCRIPT" >"$root/output" 2>&1; then
    case_failed "$root" "$name" "take_lock refused a lock its own pid holds"
    return 1
  fi
  print -r -- "ok - $name"
  return 0
}

run_state_env_case() {
  local name="tess-ship-state-env-wins-over-the-legacy-fallback"
  local root="$TEST_ROOT/$name"
  mkdir -p "$root/home"

  if ! HOME="$root/home" TESS_SHIP_STATE="$root/tess-state" T3_SHIP_STATE="$root/legacy-state" \
      /bin/zsh "$SCRIPT" hold >"$root/output" 2>&1; then
    case_failed "$root" "$name" "the tess-ship run failed"
    return 1
  fi
  [[ -f "$root/tess-state/hold" && ! -e "$root/legacy-state/hold" ]] ||
    { case_failed "$root" "$name" "TESS_SHIP_STATE did not choose the state directory"; return 1; }
  print -r -- "ok - $name"
  return 0
}


run_newest_release_assets_case() {
  local name="newest-release-accepts-tess-or-legacy-assets-only"
  local root="$TEST_ROOT/$name"
  local version="0.1.12-nightly.20261205.1"
  mkdir -p "$root"
  /usr/bin/python3 - "$root" "$version" <<'PYASSETS'
import json
import pathlib
import sys

root = pathlib.Path(sys.argv[1])
version = sys.argv[2]
tess = f"Tess-{version}-arm64.zip"
legacy = f"T3-Code-{version}-arm64.zip"

def release(names):
    return [{
        "draft": False,
        "tag_name": f"v{version}",
        "assets": [{"name": name} for name in names],
    }]

cases = {
    "both": [tess, f"{tess}.sha256", legacy, f"{legacy}.sha256"],
    "tess-only": [tess, f"{tess}.sha256"],
    "legacy-only": [legacy, f"{legacy}.sha256"],
    "neither": ["unrelated.zip", "unrelated.zip.sha256"],
}
for name, assets in cases.items():
    (root / f"{name}.json").write_text(json.dumps(release(assets)))
PYASSETS

  local case output
  for case in both tess-only legacy-only neither; do
    output=$(/bin/zsh -c 'source "$1"; cat "$2" | newest_release' zsh "$SCRIPT" "$root/$case.json" 2>/dev/null)
    case "$case" in
      both|tess-only|legacy-only)
        [[ "$output" == "$version" ]] ||
          { case_failed "$root" "$name" "$case assets did not select $version"; return 1; }
        ;;
      neither)
        [[ -z "$output" ]] ||
          { case_failed "$root" "$name" "a release with neither asset name was selected"; return 1; }
        ;;
    esac
  done
  print -r -- "ok - $name"
  return 0
}

run_download_release_asset_case() {
  local name="download-release-prefers-tess-and-falls-back-to-t3-code"
  local root="$TEST_ROOT/$name"
  mkdir -p "$root/preferred" "$root/fallback"

  if ! CALLS="$root/preferred-calls" DOWNLOAD_DIR="$root/preferred" /bin/zsh -c '
    source "$1"
    download_asset_pair() {
      print -r -- "$1" >>"$CALLS"
      [[ "$1" == Tess-* ]] || return 1
      : >"$3/$1"
      : >"$3/$1.sha256"
    }
    download_release "1.2.3" "$DOWNLOAD_DIR"
  ' zsh "$SCRIPT" >"$root/preferred-output" 2>&1; then
    case_failed "$root" "$name" "the Tess download failed"
    return 1
  fi
  [[ "$(cat "$root/preferred-calls")" == "Tess-1.2.3-arm64.zip" &&
     -f "$root/preferred/Tess-1.2.3-arm64.zip" &&
     ! -e "$root/preferred/T3-Code-1.2.3-arm64.zip" ]] ||
    { case_failed "$root" "$name" "the Tess asset was not preferred"; return 1; }

  if ! CALLS="$root/fallback-calls" DOWNLOAD_DIR="$root/fallback" /bin/zsh -c '
    source "$1"
    download_asset_pair() {
      print -r -- "$1" >>"$CALLS"
      if [[ "$1" == Tess-* ]]; then
        : >"$3/$1"
        return 1
      fi
      : >"$3/$1"
      : >"$3/$1.sha256"
    }
    download_release "1.2.3" "$DOWNLOAD_DIR"
  ' zsh "$SCRIPT" >"$root/fallback-output" 2>&1; then
    case_failed "$root" "$name" "the legacy fallback download failed"
    return 1
  fi
  [[ "$(cat "$root/fallback-calls")" == $'Tess-1.2.3-arm64.zip\nT3-Code-1.2.3-arm64.zip' &&
     ! -e "$root/fallback/Tess-1.2.3-arm64.zip" &&
     -f "$root/fallback/T3-Code-1.2.3-arm64.zip" ]] ||
    { case_failed "$root" "$name" "the legacy asset was not used after the Tess asset failed"; return 1; }
  print -r -- "ok - $name"
  return 0
}


run_failed_download_case() {
  local name="a-failed-download-stages-nothing-and-says-so"
  local root="$TEST_ROOT/$name"
  mkdir -p "$root/home" "$root/state" "$root/apps"
  make_bundle "$root/apps/Tess (Nightly).app" "1.0.0-nightly.20261201.1" "codes.tess.app" "Tess (Nightly)"
  local release='[{"tag_name":"v1.2.3-nightly.20261209.1","draft":false,"assets":[{"name":"Tess-1.2.3-nightly.20261209.1-arm64.zip","size":1024},{"name":"Tess-1.2.3-nightly.20261209.1-arm64.zip.sha256","size":100}]}]'
  if HOME="$root/home" TESS_SHIP_STATE="$root/state" TESS_SHIP_STAGE_ROOT="$root/state" \
      /bin/zsh -c '
    source "$1"
    APP="$2"
    RELEASE_JSON="$3"
    CASE_ROOT="$4"
    api_releases() { print -r -- "$RELEASE_JSON"; }
    download_asset_pair() { return 1; }
    stage_free_kb() { print 10485760; }
    notify() { print -r -- "$1" >>"$CASE_ROOT/notifications"; }
    check_for_update
  ' zsh "$SCRIPT" "$root/apps/Tess (Nightly).app" "$release" "$root" >"$root/output" 2>&1; then
    case_failed "$root" "$name" "a failed download was reported as success"
    return 1
  fi
  [[ "$(cat "$root/output")" == *"could not download 1.2.3-nightly.20261209.1; nothing was staged."* ]] ||
    { case_failed "$root" "$name" "the failed download error was not loud or specific"; return 1; }
  [[ ! -e "$root/state/staged" && ! -e "$root/state/staged.new" ]] ||
    { case_failed "$root" "$name" "a failed download left a staged build"; return 1; }
  [[ -z "$(print -rl -- "$root/state"/download.*(N))" ]] ||
    { case_failed "$root" "$name" "a failed download left a download directory"; return 1; }
  [[ "$(cat "$root/notifications" 2>/dev/null)" != *"Updated"* && "$(cat "$root/notifications" 2>/dev/null)" != *"ready"* ]] ||
    { case_failed "$root" "$name" "a failed download sent a success notification"; return 1; }
  print -r -- "ok - $name"
  return 0
}

run_dellssd_at_risk_case() {
  local name="dellssd-at-risk-blocks-remote-backed-work-before-git"
  local root="$TEST_ROOT/$name"
  mkdir -p "$root/home/.dellssd"
  : >"$root/home/.dellssd/da-wedged"
  make_bundle "$root/apps/Tess (Nightly).app" "1.0.0" "codes.tess.app" "Tess (Nightly)"

  # git_main is stubbed to record calls: a wedged DellSSD must refuse before any of them run,
  # and the installed bundle (the running session's app) must be left exactly as it was.
  if HOME="$root/home" GIT_CALLS="$root/git-calls" /bin/zsh -c '
    source "$1"
    APP="$2"
    git_main() { print -r -- "$*" >>"$GIT_CALLS"; return 1; }
    main merge feat/nothing
  ' zsh "$SCRIPT" "$root/apps/Tess (Nightly).app" >"$root/output" 2>&1; then
    case_failed "$root" "$name" "merge started work while DellSSD was at risk"
    return 1
  fi
  [[ "$(cat "$root/output")" == *"DellSSD is at risk"* ]] ||
    { case_failed "$root" "$name" "merge did not name the DellSSD risk"; return 1; }
  [[ ! -e "$root/git-calls" ]] ||
    { case_failed "$root" "$name" "git ran on the checkout before the guard refused: $(cat "$root/git-calls")"; return 1; }
  [[ "$(plist_value "$root/apps/Tess (Nightly).app" CFBundleShortVersionString)" == 1.0.0 ]] ||
    { case_failed "$root" "$name" "the installed bundle changed while DellSSD was at risk"; return 1; }

  # The launchd check waits the wedge out quietly instead of failing every five minutes.
  if ! HOME="$root/home" GIT_CALLS="$root/git-calls-check" /bin/zsh -c '
    source "$1"
    git_main() { print -r -- "$*" >>"$GIT_CALLS"; return 1; }
    main check
  ' zsh "$SCRIPT" >"$root/output-check" 2>&1; then
    case_failed "$root" "$name" "check failed instead of waiting out the wedge"
    return 1
  fi
  [[ "$(cat "$root/output-check")" == *"skipping this check"* ]] ||
    { case_failed "$root" "$name" "check did not say it was skipping"; return 1; }
  [[ ! -e "$root/git-calls-check" ]] ||
    { case_failed "$root" "$name" "check ran git while DellSSD was at risk"; return 1; }

  # The legacy shim installs tess-ship by reading the checkout; it must refuse that read too.
  local shim="${SELF_TEST:h}/t3-ship"
  if HOME="$root/home" TESS_SHIP_REPO_DIR="$root/no-repo" /bin/zsh "$shim" hold >"$root/output-shim" 2>&1; then
    case_failed "$root" "$name" "the shim installed tess-ship from the checkout while DellSSD was at risk"
    return 1
  fi
  [[ "$(cat "$root/output-shim")" == *"DellSSD is at risk"* ]] ||
    { case_failed "$root" "$name" "the shim refusal did not name the DellSSD risk"; return 1; }
  [[ ! -e "$root/home/.local/bin/tess-ship" ]] ||
    { case_failed "$root" "$name" "the shim installed tess-ship while DellSSD was at risk"; return 1; }
  print -r -- "ok - $name"
  return 0
}

run_local_stage_case() {
  local name="local-stage-root-survives-simulated-dellssd-loss"
  local root="$TEST_ROOT/$name"
  mkdir -p "$root/home/.dellssd" "$root/apps"
  : >"$root/home/.dellssd/da-wedged"
  make_bundle "$root/apps/Tess (Nightly).app" "1.1.0" "codes.tess.app" "Tess (Nightly)"
  make_bundle "$root/stage/previous/Tess (Nightly).app" "1.0.0" "codes.tess.app" "Tess (Nightly)"

  # A stage root on DellSSD is refused by name; nothing on the volume is touched to decide that.
  if HOME="$root/home" TESS_SHIP_STAGE_ROOT=/Volumes/DellSSD/stage /bin/zsh -c '
    source "$1"
    require_local_stage_root
  ' zsh "$SCRIPT" >"$root/output-refused" 2>&1; then
    case_failed "$root" "$name" "a DellSSD stage root was accepted"
    return 1
  fi
  [[ "$(cat "$root/output-refused")" == *"on DellSSD"* ]] ||
    { case_failed "$root" "$name" "the DellSSD stage-root refusal did not say why"; return 1; }

  # Staging capacity scales to the artifact: an unknown-size zip needs the 1 GiB margin floor.
  if HOME="$root/home" TESS_SHIP_STAGE_ROOT="$root/stage" /bin/zsh -c '
    source "$1"
    stage_free_kb() { print 524288; }
    stage_zip "$2/nope.zip" 9.9.9 fixture
  ' zsh "$SCRIPT" "$root" >"$root/output-capacity" 2>&1; then
    case_failed "$root" "$name" "stage_zip staged onto a nearly full stage disk"
    return 1
  fi
  [[ "$(cat "$root/output-capacity")" == *"needs about 1 GiB"* ]] ||
    { case_failed "$root" "$name" "the scaled capacity refusal did not say why"; return 1; }
  [[ ! -e "$root/stage/staged.new" ]] ||
    { case_failed "$root" "$name" "stage_zip created the staging dir before the capacity check"; return 1; }

  # Simulated DellSSD loss (wedged marker present): rollback still restores the previous app from
  # the local stage root, and the default ship state dir gains no staged or previous bundle.
  if ! HOME="$root/home" TESS_SHIP_STAGE_ROOT="$root/stage" /bin/zsh -c '
    source "$1"
    APP="$2"
    CASE_ROOT="$3"
    app_running() { return 1; }
    verify_bundle() { [[ -d "$1" ]]; }
    notify() { print -r -- "$1" >>"$CASE_ROOT/notifications"; }
    open_app() { print -r -- opened >>"$CASE_ROOT/opens"; }
    main rollback
  ' zsh "$SCRIPT" "$root/apps/Tess (Nightly).app" "$root" >"$root/output-rollback" 2>&1; then
    case_failed "$root" "$name" "rollback failed during simulated DellSSD loss"
    return 1
  fi
  [[ "$(plist_value "$root/apps/Tess (Nightly).app" CFBundleShortVersionString)" == 1.0.0 ]] ||
    { case_failed "$root" "$name" "rollback did not restore the previous bundle from the local stage"; return 1; }
  [[ ! -e "$root/home/.tess-ship/previous" && ! -e "$root/home/.tess-ship/staged" ]] ||
    { case_failed "$root" "$name" "the default state dir gained stage bundles during the local-stage rollback"; return 1; }
  print -r -- "ok - $name"
  return 0
}

run_stage_root_case() {
  local name="stage-root-pointer-plist-and-scaled-capacity"
  local root="$TEST_ROOT/$name"
  mkdir -p "$root/home/.tess-ship" "$root/stage" "$root/other-stage"
  print -r -- "$root/stage" >"$root/home/.tess-ship/stage-root"

  # The pointer file resolves the stage root when no env is set; env wins over the pointer.
  local resolved
  resolved=$(HOME="$root/home" /bin/zsh -c 'source "$1"; print -r -- "$STAGE_ROOT"' zsh "$SCRIPT") ||
    { case_failed "$root" "$name" "sourcing with a pointer file failed"; return 1; }
  [[ "$resolved" == "$root/stage" ]] ||
    { case_failed "$root" "$name" "pointer file did not resolve the stage root: $resolved"; return 1; }
  resolved=$(HOME="$root/home" TESS_SHIP_STAGE_ROOT="$root/other-stage" /bin/zsh -c 'source "$1"; print -r -- "$STAGE_ROOT"' zsh "$SCRIPT") ||
    { case_failed "$root" "$name" "sourcing with env failed"; return 1; }
  [[ "$resolved" == "$root/other-stage" ]] ||
    { case_failed "$root" "$name" "env did not win over the pointer file: $resolved"; return 1; }

  # The launchd plist carries the stage root; the default layout carries no env entry.
  if ! HOME="$root/home" /bin/zsh -c 'source "$1"; render_plist "$2"' zsh "$SCRIPT" "$root/with-plist" >"$root/output-plist" 2>&1; then
    case_failed "$root" "$name" "render_plist with a stage root failed"
    return 1
  fi
  grep -Fq "TESS_SHIP_STAGE_ROOT" "$root/with-plist" &&
    grep -Fq "$root/stage" "$root/with-plist" ||
    { case_failed "$root" "$name" "the plist does not carry the stage root"; return 1; }
  if ! HOME="$root/home" /bin/zsh -c '
    source "$1"
    STAGE_ROOT="$STATE"
    render_plist "$2"
  ' zsh "$SCRIPT" "$root/plain-plist" >"$root/output-plist-plain" 2>&1; then
    case_failed "$root" "$name" "render_plist with the default stage failed"
    return 1
  fi
  [[ "$(cat "$root/plain-plist")" != *"TESS_SHIP_STAGE_ROOT"* ]] ||
    { case_failed "$root" "$name" "the default plist unexpectedly carries a stage root"; return 1; }

  # Capacity is decided before any download, scaled to the artifact: a 1 GiB zip needs about
  # 4 GiB, so 2 GiB free refuses with no download, while 18 GiB free proceeds to the download.
  local releases_json='[{"tag_name":"v9.9.9-nightly.20261209.1","draft":false,"assets":[{"name":"Tess-9.9.9-nightly.20261209.1-arm64.zip","size":1073741824},{"name":"Tess-9.9.9-nightly.20261209.1-arm64.zip.sha256","size":100}]}]'
  local check_child='
    source "$1"
    RELEASES_JSON="$2"
    CASE_ROOT="$3"
    FREE_KB="$4"
    installed_app() { print "fake-app"; }
    plist() { [[ "$2" == CFBundleShortVersionString ]] && print 1.0.0-nightly.20261201.1; }
    notify() { :; }
    api_releases() { print "$RELEASES_JSON"; }
    download_asset_pair() { print -r -- "$1" >>"$CASE_ROOT/calls"; return 1; }
    stage_free_kb() { print "$FREE_KB"; }
    check_for_update
  '
  if ! HOME="$root/home" /bin/zsh -c "$check_child" zsh "$SCRIPT" "$releases_json" "$root" 2097152 >"$root/output-low" 2>&1; then
    case_failed "$root" "$name" "check_for_update failed instead of refusing before the download"
    return 1
  fi
  [[ "$(cat "$root/output-low")" == *"needs about 4 GiB"* ]] ||
    { case_failed "$root" "$name" "the pre-download refusal did not scale to the artifact"; return 1; }
  [[ ! -e "$root/calls" ]] ||
    { case_failed "$root" "$name" "an asset downloaded before the capacity check passed"; return 1; }

  if HOME="$root/home" /bin/zsh -c "$check_child" zsh "$SCRIPT" "$releases_json" "$root" 18874368 >"$root/output-ok" 2>&1; then
    case_failed "$root" "$name" "check_for_update succeeded with a failing download stub"
    return 1
  fi
  [[ -e "$root/calls" ]] ||
    { case_failed "$root" "$name" "18 GiB free did not reach the download for a 1 GiB artifact"; return 1; }

  # The narrow band: 4.2 GiB free passes the pre-check for a 1 GiB zip (needs 4), leaving 3.2 GiB
  # after the download. The post-download check asks only for what is left (3 GiB), so staging
  # proceeds instead of refusing, deleting the download, and looping every 5 minutes.
  /usr/bin/truncate -s 1073741824 "$root/big.zip"
  if HOME="$root/home" /bin/zsh -c '
    source "$1"
    stage_free_kb() { print 3355443; }
    stage_zip "$2/big.zip" 9.9.9 fixture
  ' zsh "$SCRIPT" "$root" >"$root/output-band" 2>&1; then
    case_failed "$root" "$name" "stage_zip accepted a sparse non-zip file"
    return 1
  fi
  [[ "$(cat "$root/output-band")" == *"could not be unpacked"* ]] ||
    { case_failed "$root" "$name" "the downloaded zip was refused on capacity in the 3.2 GiB band"; return 1; }
  [[ "$(cat "$root/output-band")" != *"GiB more"* ]] ||
    { case_failed "$root" "$name" "the post-download check double-counted the downloaded zip"; return 1; }

  # A stage-root change carries the rollback bundle over instead of stranding it in the old root.
  make_bundle "$root/stage/previous/Tess (Nightly).app" "1.0.0" "codes.tess.app" "Tess (Nightly)"
  if ! HOME="$root/home" TESS_SHIP_STAGE_ROOT="$root/other-stage" /bin/zsh -c '
    source "$1"
    require_local_stage_root
  ' zsh "$SCRIPT" >"$root/output-carry" 2>&1; then
    case_failed "$root" "$name" "the stage-root change failed"
    return 1
  fi
  [[ "$(cat "$root/output-carry")" == *"carried the previous rollback bundle"* ]] ||
    { case_failed "$root" "$name" "the rollback bundle carry-over was not reported"; return 1; }
  [[ -d "$root/other-stage/previous/Tess (Nightly).app" && ! -e "$root/stage/previous" ]] ||
    { case_failed "$root" "$name" "the rollback bundle did not move to the new stage root"; return 1; }

  # Install refuses a DellSSD stage root before doing any install work.
  if HOME="$root/home" TESS_SHIP_STAGE_ROOT=/Volumes/DellSSD/stage /bin/zsh -c '
    source "$1"
    main install --from-app 1.0.0
  ' zsh "$SCRIPT" >"$root/output-install" 2>&1; then
    case_failed "$root" "$name" "install accepted a DellSSD stage root"
    return 1
  fi
  [[ "$(cat "$root/output-install")" == *"on DellSSD"* ]] ||
    { case_failed "$root" "$name" "the install refusal did not name the DellSSD root"; return 1; }
  print -r -- "ok - $name"
  return 0
}

run_userdata_resolution_case() {
  local name="tess-ship-userdata-resolves-either-home"
  local root="$TEST_ROOT/$name"
  mkdir -p "$root/legacy-only/home/.t3/userdata" "$root/both/home/.tess/userdata" "$root/fresh/home"
  ln -s .tess "$root/both/home/.t3"

  local legacy both fresh
  legacy=$(HOME="$root/legacy-only/home" /bin/zsh -c 'source "$1"; print -r -- "$USERDATA"' zsh "$SCRIPT") || return 1
  both=$(HOME="$root/both/home" /bin/zsh -c 'source "$1"; print -r -- "$USERDATA"' zsh "$SCRIPT") || return 1
  fresh=$(HOME="$root/fresh/home" /bin/zsh -c 'source "$1"; print -r -- "$USERDATA"' zsh "$SCRIPT") || return 1
  [[ "$legacy" == "$root/legacy-only/home/.t3/userdata" ]] ||
    { case_failed "$root" "$name" "a legacy-only home did not resolve to .t3: $legacy"; return 1; }
  [[ "$both" == "$root/both/home/.tess/userdata" ]] ||
    { case_failed "$root" "$name" "a migrated home did not prefer .tess: $both"; return 1; }
  [[ "$fresh" == "$root/fresh/home/.tess/userdata" ]] ||
    { case_failed "$root" "$name" "a fresh home did not default to .tess: $fresh"; return 1; }
  print -r -- "ok - $name"
  return 0
}

# --- InstaADE / instabox plant cases -------------------------------------------
# A fake instabox CLI (registry JSON + per-sandbox roots; exec runs the command
# locally with sandbox paths translated under the fake root and stub
# sudo/uname/systemctl/curl binaries first in PATH) plus a fake release server
# (a local HTTP server over a fixture release tree). These cases avoid macOS-only
# tools so they run on the Mac and on Linux alike.

INSTABOX_TEST_VERSION="0.1.15-nightly.20261210.905"
INSTABOX_TEST_OLD="0.1.14-nightly.20261207.1732"

file_sha256() { # $1=file
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

make_fake_instabox() { # $1=root; creates $1/fake-bin/{instabox,sudo,uname,curl,systemctl,scp}
  local root="$1"
  mkdir -p "$root/fake-bin" "$root/sandboxes"
  cat >"$root/fake-bin/instabox" <<'FAKEBOXEOF'
#!/usr/bin/env python3
import io
import json
import os
import subprocess
import sys
import tarfile

ROOT = os.environ["FAKE_INSTABOX_ROOT"]

def load_registry():
    with open(os.path.join(ROOT, "registry.json")) as f:
        return json.load(f)

def save_registry(reg):
    with open(os.path.join(ROOT, "registry.json"), "w") as f:
        json.dump(reg, f)

def find(name):
    for entry in load_registry():
        if entry.get("name") == name or entry.get("id") == name:
            return entry
    return None

def sandbox_root(name):
    return os.path.join(ROOT, "sandboxes", name)

def translate(command, root):
    for src, dst in (
        ("/opt/t3/", root + "/opt/t3/"),
        ("/data/home/", root + "/data/home/"),
        ("/data/workspace", root + "/data/workspace"),
    ):
        command = command.replace(src, dst)
    return command

def fake_inner_build(root):
    version = os.environ.get("FAKE_INSTABOX_VERSION", "")
    home = os.path.join(root, "data", "home")
    release = os.path.join(home, "tess-src", "release-cli")
    os.makedirs(release, exist_ok=True)
    script = '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "t3 v%s"; exit 0; fi\n' % version
    stage = "t3-%s-linux-x64" % version
    archive = os.path.join(release, "t3-%s-linux-x64.tar.gz" % version)
    with tarfile.open(archive, "w:gz") as tar:
        info = tarfile.TarInfo(stage + "/t3")
        data = script.encode()
        info.size = len(data)
        info.mode = 0o755
        tar.addfile(info, io.BytesIO(data))
    with open(os.path.join(home, "instabox-build.log"), "w") as f:
        f.write("=== STEP: done ===\n")
    with open(os.path.join(home, "instabox-build.pid"), "w") as f:
        f.write(str(os.getpid()))

def main(argv):
    if not argv:
        print("usage: instabox <ls|get|exec|...>", file=sys.stderr)
        return 1
    cmd = argv[0]
    if cmd == "ls":
        print(json.dumps(load_registry()))
        return 0
    if cmd == "get":
        entry = find(argv[1]) if len(argv) > 1 else None
        if entry is None:
            print("no such sandbox", file=sys.stderr)
            return 1
        print(json.dumps(entry))
        return 0
    if cmd == "usage":
        print("fake instabox usage")
        return 0
    if cmd == "resume":
        reg = load_registry()
        for entry in reg:
            if entry.get("name") == argv[1] or entry.get("id") == argv[1]:
                entry["state"] = "running"
        save_registry(reg)
        return 0
    if cmd == "ssh-cert":
        return 0
    if cmd == "ssh-config":
        print("Host fakebox\n  HostName 127.0.0.1\n  User fake")
        return 0
    if cmd == "exec":
        name = argv[1]
        entry = find(name)
        if entry is None:
            return 1
        if entry.get("state") != "running":
            print("sandbox not running", file=sys.stderr)
            return 1
        rest = argv[2:]
        if rest and rest[0] == "--timeout":
            rest = rest[2:]
        if rest and rest[0] == "--stdin":
            assert rest[1:5] == ["--", "python3", "-I", "-"]
            return subprocess.run([sys.executable, os.path.join(ROOT, "native.py"), *rest[5:]]).returncode
        if rest and rest[0] == "--":
            rest = rest[1:]
        command = " ".join(rest)
        root = sandbox_root(name)
        for d in ("opt/t3", "data/home", "data/workspace"):
            os.makedirs(os.path.join(root, d), exist_ok=True)
        if "instabox-inner-build.sh" in command:
            fake_inner_build(root)
            return 0
        env = dict(os.environ)
        env["PATH"] = os.path.join(ROOT, "fake-bin") + os.pathsep + env.get("PATH", "")
        env["FAKE_SANDBOX_ROOT"] = root
        env["HOME"] = root + "/data/home"
        command = command.replace("/etc/machine-id", root + "/machine-id")
        proc = subprocess.run(["bash", "-c", translate(command, root)], env=env)
        return proc.returncode
    print("fake instabox: unhandled command " + cmd, file=sys.stderr)
    return 1

sys.exit(main(sys.argv[1:]))
FAKEBOXEOF
  chmod 755 "$root/fake-bin/instabox"

  cat >"$root/fake-bin/sudo" <<'STUBEOF'
#!/bin/sh
exec "$@"
STUBEOF

  local real_uname real_curl
  real_uname=$(command -v uname)
  real_curl=$(command -v curl)
  cat >"$root/fake-bin/uname" <<STUBEOF
#!/bin/sh
if [ "\$1" = "-m" ]; then echo x86_64; exit 0; fi
exec $real_uname "\$@"
STUBEOF

  cat >"$root/fake-bin/curl" <<STUBEOF
#!/bin/sh
for a in "\$@"; do
  case "\$a" in
    *".well-known/t3/environment"*)
      v=\$(sed -n 's/^version=//p' "\${FAKE_SANDBOX_ROOT:?}/service-state" | head -n 1)
      printf '{"serverVersion":"%s"}\n' "\$v"
      exit 0 ;;
  esac
done
exec $real_curl "\$@"
STUBEOF

  cat >"$root/fake-bin/systemctl" <<'STUBEOF'
#!/bin/sh
state_file="${FAKE_SANDBOX_ROOT:?}/service-state"
cmd="${1:-}"
if [ ! -f "$state_file" ]; then exit 1; fi
getv() { sed -n "s/^$1=//p" "$state_file" | head -n 1; }
case "$cmd" in
  cat) [ -n "$(getv exe)" ] ;;
  show)
    prop=""
    for a in "$@"; do
      case "$a" in ExecStart|FragmentPath) prop="$a" ;; esac
    done
    if [ "$prop" = ExecStart ]; then
      exe=$(getv exe)
      printf 'path=%s ; argv[]=%s serve --port 3774\n' "$exe" "$exe"
    elif [ "$prop" = FragmentPath ]; then
      printf '%s/etc/systemd/system/t3-instabox.service\n' "$FAKE_SANDBOX_ROOT"
    else
      exit 1
    fi ;;
  is-active) [ "$(getv active)" = 1 ] ;;
  restart)
    printf 'restart\n' >>"$FAKE_SANDBOX_ROOT/systemctl-calls"
    sed -i.bak "s/^version=.*/version=$(getv target)/" "$state_file"
    rm -f "$state_file.bak" ;;
  daemon-reload) printf 'daemon-reload\n' >>"$FAKE_SANDBOX_ROOT/systemctl-calls" ;;
  *) exit 1 ;;
esac
STUBEOF

  cat >"$root/fake-bin/scp" <<'STUBEOF'
#!/usr/bin/env python3
import json
import os
import shutil
import sys

args = sys.argv[1:]
dest = args[-1]
target_dir = dest.split(":", 1)[1] if ":" in dest else dest
root = os.environ.get("FAKE_SANDBOX_DIR")
if not root:
    with open(os.path.join(os.environ["FAKE_INSTABOX_ROOT"], "registry.json")) as f:
        reg = json.load(f)
    root = os.path.join(os.environ["FAKE_INSTABOX_ROOT"], "sandboxes", reg[0]["name"])
target = root + target_dir
os.makedirs(target, exist_ok=True)
skip_next = False
for src in args[:-1]:
    if skip_next:
        skip_next = False
        continue
    if src == "-F":
        skip_next = True
        continue
    if src.startswith("-"):
        continue
    shutil.copy(src, os.path.join(target, os.path.basename(src)))
STUBEOF
  chmod 755 "$root/fake-bin/sudo" "$root/fake-bin/uname" "$root/fake-bin/curl" \
    "$root/fake-bin/systemctl" "$root/fake-bin/scp"
}

make_fake_tess_cli() { # $1=path $2=version
  mkdir -p "${1:h}"
  cat >"$1" <<EOF
#!/bin/sh
echo "tess v$2"
EOF
  chmod 755 "$1"
}

make_fake_release() { # $1=serve-root $2=version $3=arch $4=ok|badsum|missing
  local dir="$1/v$2"
  if [[ "$4" == missing ]]; then
    mkdir -p "$1"
    return 0
  fi
  mkdir -p "$dir/tess-$2-linux-$3/client"
  cat >"$dir/tess-$2-linux-$3/tess" <<EOF
#!/bin/sh
if [ "\$1" = "--version" ]; then echo "t3 v$2"; exit 0; fi
echo "fake tess"
EOF
  chmod 755 "$dir/tess-$2-linux-$3/tess"
  : >"$dir/tess-$2-linux-$3/client/index.html"
  (cd "$dir" && tar -czf "tess-$2-linux-$3.tar.gz" "tess-$2-linux-$3")
  rm -rf "$dir/tess-$2-linux-$3"
  local hash
  hash=$(file_sha256 "$dir/tess-$2-linux-$3.tar.gz")
  [[ "$4" == badsum ]] && hash="0000000000000000000000000000000000000000000000000000000000000000"
  print -r -- "$hash  tess-$2-linux-$3.tar.gz" >"$dir/SHA256SUMS"
}

make_fake_repo() { # $1=path; a one-file git repo on branch main, for the fallback build
  local repo="$1"
  mkdir -p "$repo"
  print -r -- "fake tess source" >"$repo/README.md"
  git -C "$repo" init -q -b main
  git -C "$repo" add README.md
  git -C "$repo" -c user.name=Tess -c user.email=tess@example.com commit -qm init >/dev/null
}

FAKE_RELEASE_PID=""
FAKE_RELEASE_PORT=""
start_fake_release_server() { # $1=serve-dir $2=root (port file written there); pid in FAKE_RELEASE_PID
  cat >"$2/release-server.py" <<'SERVEREOF'
import http.server
import os
import sys

os.chdir(sys.argv[1])

class Handler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass

server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
with open(os.path.join(sys.argv[2], "release-port"), "w") as f:
    f.write(str(server.server_address[1]))
server.serve_forever()
SERVEREOF
  python3 "$2/release-server.py" "$1" "$2" >/dev/null 2>&1 &
  FAKE_RELEASE_PID=$!
  local tries=0
  while (( tries < 200 )); do
    [[ -s "$2/release-port" ]] && break
    sleep 0.1
    tries=$(( tries + 1 ))
  done
  [[ -f "$2/release-port" ]] || return 1
  FAKE_RELEASE_PORT=$(<"$2/release-port")
}

stop_fake_release_server() {
  [[ -n "$FAKE_RELEASE_PID" ]] || return 0
  kill "$FAKE_RELEASE_PID" 2>/dev/null || true
  wait "$FAKE_RELEASE_PID" 2>/dev/null || true
  FAKE_RELEASE_PID=""
}

make_recorder_setup() { # $1=path; appends its sandbox arg to $INSTABOX_SETUP_CALLS, exits $INSTABOX_SETUP_EXIT
  cat >"$1" <<'RECEOF'
#!/bin/sh
printf '%s\n' "$1" >>"$INSTABOX_SETUP_CALLS"
exit "${INSTABOX_SETUP_EXIT:-0}"
RECEOF
  chmod 755 "$1"
}

# Runs the real scripts/fork/instabox-setup.sh against a fake instabox + fake
# release server. $1=root $2=sandbox $3=output-file $4=release-base-url.
# The genuine repo script path sits beside this test file.
run_real_plant() {
  local root="$1" sandbox="$2" output="$3" base_url="$4"
  HOME="$root/home" \
  INSTABOX_BIN="$root/fake-bin/instabox" \
  FAKE_INSTABOX_ROOT="$root" \
  FAKE_INSTABOX_VERSION="$INSTABOX_TEST_VERSION" \
  FAKE_SANDBOX_DIR="$root/sandboxes/$sandbox" \
  TESS_CLI="$root/tess-cli" \
  TESS_REPO="${FAKE_PLANT_REPO:-$root/no-repo}" \
  TESS_RELEASE_BASE_URL="$base_url" \
  INSTABOX_SKIP_PROBE=1 \
  INSTABOX_BIN_DIR="$root/sandboxes/$sandbox/usr/local/bin" \
  INSTABOX_POLL_SLEEP=0 \
  PATH="$root/fake-bin:$PATH" \
    /bin/bash "${SELF_TEST:h}/instabox-setup.sh" "$sandbox" >"$output" 2>&1
}

run_instabox_download_case() {
  local name="instabox-download-verifies-and-plants-release"
  local root="$TEST_ROOT/$name"
  mkdir -p "$root/home"
  make_fake_instabox "$root"
  print -r -- '[{"name":"box-a","state":"running"}]' >"$root/registry.json"
  make_fake_tess_cli "$root/tess-cli" "$INSTABOX_TEST_VERSION"
  make_fake_release "$root/releases" "$INSTABOX_TEST_VERSION" x64 ok
  start_fake_release_server "$root/releases" "$root" ||
    { case_failed "$root" "$name" "fake release server did not start"; return 1; }

  local rc=0
  run_real_plant "$root" box-a "$root/output" "http://127.0.0.1:$FAKE_RELEASE_PORT" || rc=$?
  stop_fake_release_server

  (( rc == 0 )) || { case_failed "$root" "$name" "plant exited $rc"; return 1; }
  grep -Fq "verified tess-$INSTABOX_TEST_VERSION-linux-x64.tar.gz against SHA256SUMS" "$root/output" ||
    { case_failed "$root" "$name" "download was not verified against SHA256SUMS"; return 1; }
  [[ "$(cat "$root/output")" != *"falling back to building"* ]] ||
    { case_failed "$root" "$name" "the source build ran even though the release asset existed"; return 1; }
  local planted="$root/sandboxes/box-a/opt/t3/$INSTABOX_TEST_VERSION"
  [[ -x "$planted/t3" && -x "$planted/tess" ]] ||
    { case_failed "$root" "$name" "neither t3 nor tess was planted under /opt/t3/$INSTABOX_TEST_VERSION"; return 1; }
  [[ "$("$planted/t3" --version)" == "t3 v$INSTABOX_TEST_VERSION" &&
     "$("$planted/tess" --version)" == "t3 v$INSTABOX_TEST_VERSION" ]] ||
    { case_failed "$root" "$name" "planted binaries do not report $INSTABOX_TEST_VERSION"; return 1; }
  print -r -- "ok - $name"
  return 0
}

run_instabox_checksum_case() {
  local name="instabox-checksum-mismatch-is-refused"
  local root="$TEST_ROOT/$name"
  mkdir -p "$root/home"
  make_fake_instabox "$root"
  print -r -- '[{"name":"box-a","state":"running"}]' >"$root/registry.json"
  make_fake_tess_cli "$root/tess-cli" "$INSTABOX_TEST_VERSION"
  make_fake_release "$root/releases" "$INSTABOX_TEST_VERSION" x64 badsum
  start_fake_release_server "$root/releases" "$root" ||
    { case_failed "$root" "$name" "fake release server did not start"; return 1; }

  local rc=0
  run_real_plant "$root" box-a "$root/output" "http://127.0.0.1:$FAKE_RELEASE_PORT" || rc=$?
  stop_fake_release_server

  (( rc != 0 )) || { case_failed "$root" "$name" "a checksum mismatch was planted anyway"; return 1; }
  grep -Fq "checksum mismatch" "$root/output" ||
    { case_failed "$root" "$name" "the refusal did not name the checksum mismatch"; return 1; }
  [[ "$(cat "$root/output")" != *"falling back to building"* ]] ||
    { case_failed "$root" "$name" "a failed verification fell back to a source build"; return 1; }
  [[ ! -e "$root/sandboxes/box-a/opt/t3/$INSTABOX_TEST_VERSION/t3" ]] ||
    { case_failed "$root" "$name" "a binary was installed after the checksum refusal"; return 1; }
  print -r -- "ok - $name"
  return 0
}

run_instabox_already_planted_case() {
  local name="instabox-already-planted-version-is-skipped"
  local root="$TEST_ROOT/$name"
  mkdir -p "$root/home" "$root/sandboxes/box-a/opt/t3/$INSTABOX_TEST_VERSION"
  make_fake_instabox "$root"
  print -r -- '[{"name":"box-a","state":"running"}]' >"$root/registry.json"
  make_fake_tess_cli "$root/tess-cli" "$INSTABOX_TEST_VERSION"
  cat >"$root/sandboxes/box-a/opt/t3/$INSTABOX_TEST_VERSION/t3" <<EOF
#!/bin/sh
# planted marker
if [ "\$1" = "--version" ]; then echo "t3 v$INSTABOX_TEST_VERSION"; exit 0; fi
EOF
  chmod 755 "$root/sandboxes/box-a/opt/t3/$INSTABOX_TEST_VERSION/t3"

  # The release base is intentionally unreachable: a skip must not download.
  local rc=0
  run_real_plant "$root" box-a "$root/output" "http://127.0.0.1:9" || rc=$?

  (( rc == 0 )) || { case_failed "$root" "$name" "plant exited $rc (it must skip, not download)"; return 1; }
  grep -Fq "already reports t3 v$INSTABOX_TEST_VERSION; nothing to download" "$root/output" ||
    { case_failed "$root" "$name" "the already-planted skip was not reported"; return 1; }
  grep -Fq "planted marker" "$root/sandboxes/box-a/opt/t3/$INSTABOX_TEST_VERSION/t3" ||
    { case_failed "$root" "$name" "the planted binary was replaced"; return 1; }
  [[ -x "$root/sandboxes/box-a/opt/t3/$INSTABOX_TEST_VERSION/tess" ]] ||
    { case_failed "$root" "$name" "the tess name was not filled in next to t3"; return 1; }
  print -r -- "ok - $name"
  return 0
}

run_instabox_fallback_case() {
  local name="instabox-missing-asset-falls-back-to-source-build"
  local root="$TEST_ROOT/$name"
  mkdir -p "$root/home"
  make_fake_instabox "$root"
  print -r -- '[{"name":"box-a","state":"running"}]' >"$root/registry.json"
  make_fake_tess_cli "$root/tess-cli" "$INSTABOX_TEST_VERSION"
  make_fake_release "$root/releases" "$INSTABOX_TEST_VERSION" x64 missing
  make_fake_repo "$root/fake-repo"
  start_fake_release_server "$root/releases" "$root" ||
    { case_failed "$root" "$name" "fake release server did not start"; return 1; }

  local FAKE_PLANT_REPO="$root/fake-repo"
  local rc=0
  run_real_plant "$root" box-a "$root/output" "http://127.0.0.1:$FAKE_RELEASE_PORT" || rc=$?
  stop_fake_release_server

  (( rc == 0 )) || { case_failed "$root" "$name" "fallback plant exited $rc"; return 1; }
  grep -Fq "no published release asset tess-$INSTABOX_TEST_VERSION-linux-x64.tar.gz could be downloaded" "$root/output" ||
    { case_failed "$root" "$name" "the missing asset was not reported as a download miss"; return 1; }
  grep -Fq "falling back to building Tess from source" "$root/output" ||
    { case_failed "$root" "$name" "the source-build fallback was not announced"; return 1; }
  local planted="$root/sandboxes/box-a/opt/t3/$INSTABOX_TEST_VERSION"
  [[ "$("$planted/t3" --version 2>/dev/null)" == "t3 v$INSTABOX_TEST_VERSION" &&
     "$("$planted/tess" --version 2>/dev/null)" == "t3 v$INSTABOX_TEST_VERSION" ]] ||
    { case_failed "$root" "$name" "the fallback build did not plant $INSTABOX_TEST_VERSION under both names"; return 1; }
  print -r -- "ok - $name"
  return 0
}

run_instabox_service_restart_case() {
  local name="instabox-running-service-is-restarted-onto-new-version"
  local root="$TEST_ROOT/$name"
  mkdir -p "$root/home" "$root/sandboxes/box-a/opt/t3/$INSTABOX_TEST_OLD"
  make_fake_instabox "$root"
  print -r -- '[{"name":"box-a","state":"running"}]' >"$root/registry.json"
  make_fake_tess_cli "$root/tess-cli" "$INSTABOX_TEST_VERSION"
  make_fake_release "$root/releases" "$INSTABOX_TEST_VERSION" x64 ok
  cat >"$root/sandboxes/box-a/opt/t3/$INSTABOX_TEST_OLD/t3" <<EOF
#!/bin/sh
if [ "\$1" = "--version" ]; then echo "t3 v$INSTABOX_TEST_OLD"; exit 0; fi
EOF
  chmod 755 "$root/sandboxes/box-a/opt/t3/$INSTABOX_TEST_OLD/t3"
  ln -s "$root/sandboxes/box-a/opt/t3/$INSTABOX_TEST_OLD/t3" "$root/sandboxes/box-a/opt/t3/current-t3"
  cat >"$root/sandboxes/box-a/service-state" <<EOF
exe=$root/sandboxes/box-a/opt/t3/current-t3
active=1
version=$INSTABOX_TEST_OLD
target=$INSTABOX_TEST_VERSION
EOF
  start_fake_release_server "$root/releases" "$root" ||
    { case_failed "$root" "$name" "fake release server did not start"; return 1; }

  local rc=0
  run_real_plant "$root" box-a "$root/output" "http://127.0.0.1:$FAKE_RELEASE_PORT" || rc=$?
  stop_fake_release_server

  (( rc == 0 )) || { case_failed "$root" "$name" "plant exited $rc"; return 1; }
  grep -Fq "t3-instabox is not on $INSTABOX_TEST_VERSION (running: $INSTABOX_TEST_OLD); restarting it" "$root/output" ||
    { case_failed "$root" "$name" "the stale service was not detected"; return 1; }
  grep -Fq "t3-instabox restarted onto $INSTABOX_TEST_VERSION" "$root/output" ||
    { case_failed "$root" "$name" "the service did not restart onto the new version"; return 1; }
  grep -Fxq "restart" "$root/sandboxes/box-a/systemctl-calls" ||
    { case_failed "$root" "$name" "systemctl restart was never called"; return 1; }
  local target_link
  target_link=$(readlink "$root/sandboxes/box-a/opt/t3/current-t3")
  [[ "$target_link" == */opt/t3/$INSTABOX_TEST_VERSION/t3 ]] ||
    { case_failed "$root" "$name" "the service symlink now points at $target_link"; return 1; }
  grep -Fxq "version=$INSTABOX_TEST_VERSION" "$root/sandboxes/box-a/service-state" ||
    { case_failed "$root" "$name" "the running service is not on the new version afterwards"; return 1; }
  print -r -- "ok - $name"
  return 0
}

run_instabox_wrapper_service_case() {
  local name="instabox-wrapper-service-moves-path-t3-onto-new-version"
  local root="$TEST_ROOT/$name"
  local box="$root/sandboxes/box-a"
  mkdir -p "$root/home" "$box/usr/local/bin" "$box/data/home/.local/share/t3-instabox"
  make_fake_instabox "$root"
  print -r -- '[{"name":"box-a","state":"running"}]' >"$root/registry.json"
  make_fake_tess_cli "$root/tess-cli" "$INSTABOX_TEST_VERSION"
  make_fake_release "$root/releases" "$INSTABOX_TEST_VERSION" x64 ok
  print -r -- '#!/bin/sh
exec t3 serve --port 3774' >"$box/data/home/.local/share/t3-instabox/start"
  ln -s "$box/opt/t3/$INSTABOX_TEST_OLD/t3" "$box/usr/local/bin/t3"
  ln -s "$box/opt/t3/$INSTABOX_TEST_OLD/tess" "$box/usr/local/bin/tess"
  print -l -- "exe=$box/data/home/.local/share/t3-instabox/start" active=1 \
    "version=$INSTABOX_TEST_OLD" "target=$INSTABOX_TEST_VERSION" >"$box/service-state"
  start_fake_release_server "$root/releases" "$root" ||
    { case_failed "$root" "$name" "fake release server did not start"; return 1; }

  local rc=0
  run_real_plant "$root" box-a "$root/output" "http://127.0.0.1:$FAKE_RELEASE_PORT" || rc=$?
  stop_fake_release_server

  (( rc == 0 )) || { case_failed "$root" "$name" "plant exited $rc"; return 1; }
  [[ "$(readlink "$box/usr/local/bin/t3")" == "$box/opt/t3/$INSTABOX_TEST_VERSION/t3" &&
     "$(readlink "$box/usr/local/bin/tess")" == "$box/opt/t3/$INSTABOX_TEST_VERSION/tess" ]] ||
    { case_failed "$root" "$name" "the PATH t3/tess links were not moved to the new version"; return 1; }
  grep -Fq "t3-instabox restarted onto $INSTABOX_TEST_VERSION" "$root/output" ||
    { case_failed "$root" "$name" "the service did not restart onto the new version"; return 1; }
  print -r -- "ok - $name"
  return 0
}

run_instabox_native_case() {
  local name="instabox-native-update-preserves-identity"
  local root="$TEST_ROOT/$name" box="$TEST_ROOT/$name/sandboxes/native"
  local id="123456789abcdef0123456789abcdef0"
  mkdir -p "$root/home" "$box/data/home/.local/share/tess-sandbox" "$box/data/home/.t3-instabox/$id/userdata"
  print -r -- "$id" >"$box/machine-id"
  make_fake_instabox "$root"
  make_fake_tess_cli "$root/tess-cli" "$INSTABOX_TEST_VERSION"
  make_fake_release "$root/releases" "$INSTABOX_TEST_VERSION" x64 ok
  print -r -- '[{"name":"native","id":"native","state":"running"}]' >"$root/registry.json"
  make_recorder_setup "$root/recorder.sh"
  env HOME="$root/home" TESS_SHIP_STATE="$root/state" INSTABOX_BIN="$root/fake-bin/instabox" \
    TESS_SHIP_INSTABOX_SETUP="$root/recorder.sh" INSTABOX_SETUP_CALLS="$root/calls" \
    FAKE_INSTABOX_ROOT="$root" /bin/zsh -c 'source "$1"; plant_all_running_instaboxes "$2"' \
    zsh "$SCRIPT" "$INSTABOX_TEST_VERSION" >"$root/output-hook" 2>&1 || return 1
  [[ "$(cat "$root/calls")" == native ]] || { case_failed "$root" "$name" "native box skipped"; return 1; }
  cat >"$root/native.py" <<'FAKE_NATIVE'
import hashlib, json, os, select, shutil, signal, sqlite3, subprocess, sys, types
from pathlib import Path
from unittest.mock import Mock
box = Path(os.environ["FAKE_SANDBOX_DIR"])
os.environ["HOME"] = str(box/"data/home")
mode = os.environ["FAKE_NATIVE_MODE"]
stage = Path.home()/".local/share/tess-sandbox"
v = "0.1.14-nightly.20261207.1732" if mode != "newer" else "9.0.0-nightly.20301210.905"
pid = 7777
uid = (box/"machine-id").read_text().strip()
data = Path.home()/".t3-instabox"/uid
proc = box/"proc"/str(pid)
proc.mkdir(exist_ok=True, parents=True)
for n, value in [("cwd", "/wrong" if mode == "foreign" else "/data/workspace"), ("exe", stage/v/"tess")]:
    (proc/n).unlink(missing_ok=True)
    (proc/n).symlink_to(value)
(proc/"cmdline").write_bytes(b"\0".join(os.fsencode(x) for x in [stage/v/"tess","serve","--host","0.0.0.0","--port","3774","--base-dir",data if mode!="wrongbase" else stage,"/data/workspace",""]))
(proc/"environ").write_bytes(b"T3CODE_SANDBOX_PUBLIC_ORIGIN=https://3774-native.instabox.tech\0HOME="+os.fsencode(Path.home())+b"\0MINIMAX_PROFILE=isolated\0LISTEN_FDS=9\0")
if mode == "wrongorigin":
    (proc/"environ").write_bytes((proc/"environ").read_bytes().replace(b"3774-native",b"3774-foreign"))
with sqlite3.connect(data/"userdata/statev2.sqlite") as conn:
    conn.execute("CREATE TABLE IF NOT EXISTS orchestration_v2_projection_runs(status TEXT)")
    conn.execute("DELETE FROM orchestration_v2_projection_runs")
    conn.execute("INSERT INTO orchestration_v2_projection_runs VALUES (?)", ("running" if mode=="busy" else "completed",))
os.pidfd_open = lambda p: 111
def stop(fd, sig):
    assert fd == 111 and sig == signal.SIGTERM
    (box/"stopped").touch()
stopped = Mock(side_effect=stop)
signal.pidfd_send_signal = stopped
watch = Mock()
watch.poll.side_effect = ([[], []] if mode == "slow" else []) + [[(111, select.POLLIN)]]
select.poll = Mock(return_value=watch)
release = Path(os.environ["FAKE_INSTABOX_ROOT"])/"releases"/("v"+sys.argv[1])
def read(cmd, **kwargs):
    if cmd[0] == "ss":
        if stopped.called and mode == "taken":
            return "LISTEN 0 511 0.0.0.0:3774 0.0.0.0:* users:((other,pid=1001,fd=27))"
        if stopped.called and (pid == 7777 or (mode == "rollback" and pid == 7778)):
            return ""
        return "LISTEN 0 511 0.0.0.0:3774 0.0.0.0:* users:((\"t3\",pid=%d,fd=25))\n" % pid
    if cmd[-1].endswith("SHA256SUMS"):
        return "" if mode=="badsum" else (release/"SHA256SUMS").read_text()
    return json.dumps({"serverVersion":v,"environmentId":"e"})
def run(cmd, **kwargs):
    if cmd[0] == "curl":
        shutil.copyfile(release/Path(cmd[-1]).name, cmd[-2])
    elif cmd[0] == "tar":
        (cmd[-1]/"tess").touch(mode=0o700)
    else:
        assert cmd[0] == "cmp"
    return types.SimpleNamespace(returncode=0)
def start(command, **opts):
    global pid, v
    watch.register.assert_called_once_with(111, select.POLLIN)
    stopped.assert_called_once_with(111, signal.SIGTERM)
    assert watch.poll.call_count == (3 if mode == "slow" else 1)
    assert opts["env"]["T3CODE_SANDBOX_PUBLIC_ORIGIN"] == "https://3774-native.instabox.tech"
    assert command[-2] == str(data)
    assert opts["env"]["MINIMAX_PROFILE"] == "isolated" and "LISTEN_FDS" not in opts["env"]
    v = command[0].parent.name
    pid += 1
    with (box/"started").open("a") as f: print(v, file=f)
    return types.SimpleNamespace(pid=pid,poll=lambda: 1 if mode == "rollback" and v == sys.argv[1] else None)
subprocess.check_output, subprocess.run, subprocess.Popen = read, run, start
os.uname = lambda: types.SimpleNamespace(machine="x86_64")
if not hasattr(hashlib, "file_digest"):
    hashlib.file_digest = lambda f, algo: hashlib.sha256(f.read())
program = sys.stdin.read().replace('"/etc/machine-id"',repr(str(box/"machine-id"))).replace('"/proc"',repr(str(box/"proc")))
exec(compile(program,"native","exec"), {})
FAKE_NATIVE
  local mode
  for mode in foreign wrongbase wrongorigin busy newer badsum taken slow rollback ok; do
    local result=0
    FAKE_NATIVE_MODE="$mode" run_real_plant "$root" native "$root/output-$mode" unused || result=$?
    if [[ "$mode" == busy && "$result" != 75 ]]; then
      case_failed "$root" "$name" "busy box did not request deferral"; return 1
    fi
    if [[ "$mode" == taken ]]; then
      (( result != 0 )) && [[ -f "$box/stopped" && ! -f "$box/started" ]] &&
        grep -Fq "claimed during shutdown" "$root/output-$mode" ||
        { case_failed "$root" "$name" "should refuse a new port owner"; return 1; }
    elif [[ "$mode" == slow ]]; then
      (( result == 0 )) && [[ "$(cat "$box/started")" == "$INSTABOX_TEST_VERSION" ]] ||
        { case_failed "$root" "$name" "slow shutdown failed to relaunch once"; return 1; }
    elif [[ "$mode" == ok ]]; then
      (( result == 0 )) && [[ "$(tail -1 "$box/started")" == "$INSTABOX_TEST_VERSION" ]] ||
        { case_failed "$root" "$name" "native restart failed"; return 1; }
    elif [[ "$mode" == rollback ]]; then
      (( result != 0 )) && [[ "$(tail -1 "$box/started")" == "$INSTABOX_TEST_OLD" ]] ||
        { case_failed "$root" "$name" "previous server was not relaunched"; return 1; }
    else
      (( result != 0 )) && [[ ! -f "$box/stopped" ]] ||
        { case_failed "$root" "$name" "should refuse $mode before stop"; return 1; }
    fi
  done
  print -r -- "ok - $name"
}

run_instabox_hook_case() {
  local name="instabox-after-update-hook-plants-running-skips-stopped"
  local root="$TEST_ROOT/$name"
  mkdir -p "$root/home" "$root/sandboxes/box-a" "$root/sandboxes/box-c"
  make_fake_instabox "$root"
  print -r -- '[{"name":"box-a","state":"running"},{"name":"box-b","state":"stopped"},{"name":"box-c","state":"running"}]' \
    >"$root/registry.json"
  print -r -- "exe=$root/sandboxes/box-a/opt/t3/current-t3" "active=1" "version=$INSTABOX_TEST_OLD" "target=$INSTABOX_TEST_VERSION" \
    >"$root/sandboxes/box-a/service-state"
  make_recorder_setup "$root/recorder.sh"

  local hook_env=(
    HOME="$root/home"
    TESS_SHIP_STATE="$root/state"
    INSTABOX_BIN="$root/fake-bin/instabox"
    TESS_SHIP_INSTABOX_SETUP="$root/recorder.sh"
    TESS_SHIP_INSTABOX_SYNC=1
    INSTABOX_SETUP_CALLS="$root/calls"
    FAKE_INSTABOX_ROOT="$root"
  )
  if ! env "${hook_env[@]}" /bin/zsh -c 'source "$1"; schedule_instabox_plants_after_update "$2"' \
      zsh "$SCRIPT" "$INSTABOX_TEST_VERSION" >"$root/output-hook" 2>&1; then
    case_failed "$root" "$name" "the after-update hook failed"
    return 1
  fi
  [[ "$(cat "$root/calls" 2>/dev/null)" == "box-a" ]] ||
    { case_failed "$root" "$name" "hook planted $(cat "$root/calls" 2>/dev/null), expected only the running sandbox with the service"; return 1; }
  grep -Fq "skipping sandbox box-b (stopped); not running" "$root/output-hook" ||
    { case_failed "$root" "$name" "the stopped sandbox was not skipped by name"; return 1; }
  grep -Fq "skipping sandbox box-c (no t3-instabox service)" "$root/output-hook" ||
    { case_failed "$root" "$name" "the sandbox without the service was not skipped by name"; return 1; }
  [[ "$(<"$root/state/instabox-planted-version")" == "$INSTABOX_TEST_VERSION" ]] ||
    { case_failed "$root" "$name" "the scheduled version was not marked"; return 1; }
  grep -Fq "scheduling instabox plants for $INSTABOX_TEST_VERSION" "$root/state/instabox.log" ||
    { case_failed "$root" "$name" "the hook did not log to instabox.log"; return 1; }

  # A second schedule for the same version is a no-op.
  if ! env "${hook_env[@]}" /bin/zsh -c 'source "$1"; schedule_instabox_plants_after_update "$2"' \
      zsh "$SCRIPT" "$INSTABOX_TEST_VERSION" >"$root/output-hook-again" 2>&1; then
    case_failed "$root" "$name" "the duplicate schedule failed"
    return 1
  fi
  [[ "$(cat "$root/calls")" == "box-a" ]] ||
    { case_failed "$root" "$name" "a duplicate schedule planted again"; return 1; }
  grep -Fq "already scheduled; skipping duplicate" "$root/state/instabox.log" ||
    { case_failed "$root" "$name" "the duplicate was not logged as skipped"; return 1; }

  # The next 'check' that sees the installed version change schedules too.
  print -r -- "$INSTABOX_TEST_OLD" >"$root/state/instabox-planted-version"
  rm -f "$root/calls"
  if ! env "${hook_env[@]}" TEST_INSTALLED_VERSION="$INSTABOX_TEST_VERSION" /bin/zsh -c '
    source "$1"
    installed_app() { print "fake-bundle"; }
    plist() { print -r -- "$TEST_INSTALLED_VERSION"; }
    check_for_update() { return 0; }
    main check
  ' zsh "$SCRIPT" >"$root/output-check" 2>&1; then
    case_failed "$root" "$name" "'tess-ship check' failed after the version-change hook"
    return 1
  fi
  [[ "$(cat "$root/calls" 2>/dev/null)" == "box-a" ]] ||
    { case_failed "$root" "$name" "'check' did not plant the running sandbox after seeing the version change"; return 1; }
  print -r -- "ok - $name"
  return 0
}

run_instabox_hook_failure_case() {
  local name="instabox-plant-failure-never-fails-the-update"
  local root="$TEST_ROOT/$name"
  mkdir -p "$root/home" "$root/sandboxes/box-a"
  make_fake_instabox "$root"
  print -r -- '[{"name":"box-a","state":"running"}]' >"$root/registry.json"
  print -r -- "exe=$root/sandboxes/box-a/opt/t3/current-t3" "active=1" "version=$INSTABOX_TEST_OLD" "target=$INSTABOX_TEST_VERSION" \
    >"$root/sandboxes/box-a/service-state"
  make_recorder_setup "$root/failing-recorder.sh"

  if ! HOME="$root/home" TESS_SHIP_STATE="$root/state" \
      INSTABOX_BIN="$root/fake-bin/instabox" \
      TESS_SHIP_INSTABOX_SETUP="$root/failing-recorder.sh" \
      TESS_SHIP_INSTABOX_SYNC=1 INSTABOX_SETUP_EXIT=1 \
      INSTABOX_SETUP_CALLS="$root/calls" FAKE_INSTABOX_ROOT="$root" \
      /bin/zsh -c 'source "$1"; schedule_instabox_plants_after_update "$2"' \
      zsh "$SCRIPT" "$INSTABOX_TEST_VERSION" >"$root/output-hook" 2>&1; then
    case_failed "$root" "$name" "the hook returned failure when a plant failed"
    return 1
  fi
  [[ "$(cat "$root/calls" 2>/dev/null)" == "box-a" ]] ||
    { case_failed "$root" "$name" "the failing plant was not attempted"; return 1; }
  grep -Fq "plant in box-a failed" "$root/state/instabox.log" ||
    { case_failed "$root" "$name" "the plant failure was not logged with the sandbox name"; return 1; }

  local busy_env=(
    HOME="$root/home" TESS_SHIP_STATE="$root/state-busy" INSTABOX_BIN="$root/fake-bin/instabox"
    TESS_SHIP_INSTABOX_SETUP="$root/failing-recorder.sh" TESS_SHIP_INSTABOX_SYNC=1
    INSTABOX_SETUP_CALLS="$root/calls-busy" FAKE_INSTABOX_ROOT="$root"
  )
  for rc in 75 0 0; do
    env "${busy_env[@]}" INSTABOX_SETUP_EXIT="$rc" \
      /bin/zsh -c 'source "$1"; schedule_instabox_plants_after_update "$2"' \
      zsh "$SCRIPT" "$INSTABOX_TEST_VERSION" >>"$root/output-busy" 2>&1 || return 1
  done
  [[ "$(line_count "$root/calls-busy")" == 2 ]] ||
    { case_failed "$root" "$name" "a busy sandbox should retry once, then deduplicate"; return 1; }

  # finish_install (the path the waiter and 'recover' share) still records the
  # install when every plant fails.
  mkdir -p "$root/pending" "$root/staged"
  print -r -- "version=$INSTABOX_TEST_VERSION" >"$root/staged/info"
  if ! HOME="$root/home" TESS_SHIP_STATE="$root/state2" \
      INSTABOX_BIN="$root/fake-bin/instabox" \
      TESS_SHIP_INSTABOX_SETUP="$root/failing-recorder.sh" \
      TESS_SHIP_INSTABOX_SYNC=1 INSTABOX_SETUP_EXIT=1 \
      INSTABOX_SETUP_CALLS="$root/calls2" FAKE_INSTABOX_ROOT="$root" \
      /bin/zsh -c '
        source "$1"
        PENDING="$2"; STAGED="$3"
        mkdir -p "$STATE"
        notify() { :; }
        finish_install "$4" fixturecommit
        print -r -- ok >"$5/finish-ok"
      ' zsh "$SCRIPT" "$root/pending" "$root/staged" "$INSTABOX_TEST_VERSION" "$root" \
      >"$root/output-finish" 2>&1; then
    case_failed "$root" "$name" "finish_install failed because a plant failed"
    return 1
  fi
  [[ -f "$root/finish-ok" ]] ||
    { case_failed "$root" "$name" "finish_install did not run to completion"; return 1; }
  grep -Fxq "version=$INSTABOX_TEST_VERSION" "$root/state2/installed" ||
    { case_failed "$root" "$name" "the install was not recorded"; return 1; }
  [[ "$(cat "$root/calls2" 2>/dev/null)" == "box-a" ]] ||
    { case_failed "$root" "$name" "finish_install did not attempt the plant"; return 1; }
  print -r -- "ok - $name"
  return 0
}

run_instabox_subcommand_case() {
  local name="tess-ship-instabox-subcommand-plants-now"
  local root="$TEST_ROOT/$name"
  mkdir -p "$root/home" "$root/sandboxes/box-a"
  make_fake_instabox "$root"
  print -r -- '[{"name":"box-a","state":"running"},{"name":"box-b","state":"stopped"}]' >"$root/registry.json"
  print -r -- "exe=$root/sandboxes/box-a/opt/t3/current-t3" "active=1" "version=$INSTABOX_TEST_OLD" "target=$INSTABOX_TEST_VERSION" \
    >"$root/sandboxes/box-a/service-state"
  make_recorder_setup "$root/recorder.sh"

  # An explicitly named sandbox is planted now, even while stopped (the
  # planter resumes it); a failing plant makes the command fail.
  if ! HOME="$root/home" TESS_SHIP_STATE="$root/state" \
      INSTABOX_BIN="$root/fake-bin/instabox" \
      TESS_SHIP_INSTABOX_SETUP="$root/recorder.sh" \
      INSTABOX_SETUP_CALLS="$root/calls" FAKE_INSTABOX_ROOT="$root" \
      /bin/zsh "$SCRIPT" instabox box-b >"$root/output-one" 2>&1; then
    case_failed "$root" "$name" "'tess-ship instabox box-b' failed"
    return 1
  fi
  [[ "$(cat "$root/calls")" == "box-b" ]] ||
    { case_failed "$root" "$name" "the named sandbox was not planted"; return 1; }
  rm -f "$root/calls"
  if HOME="$root/home" TESS_SHIP_STATE="$root/state" \
      INSTABOX_BIN="$root/fake-bin/instabox" \
      TESS_SHIP_INSTABOX_SETUP="$root/recorder.sh" INSTABOX_SETUP_EXIT=1 \
      INSTABOX_SETUP_CALLS="$root/calls" FAKE_INSTABOX_ROOT="$root" \
      /bin/zsh "$SCRIPT" instabox box-a >"$root/output-fail" 2>&1; then
    case_failed "$root" "$name" "a failed explicit plant was reported as success"
    return 1
  fi

  # With no sandbox named, every running sandbox with the service is planted
  # in the foreground and the stopped one is skipped.
  rm -f "$root/calls"
  if ! HOME="$root/home" TESS_SHIP_STATE="$root/state" \
      INSTABOX_BIN="$root/fake-bin/instabox" \
      TESS_SHIP_INSTABOX_SETUP="$root/recorder.sh" \
      INSTABOX_SETUP_CALLS="$root/calls" FAKE_INSTABOX_ROOT="$root" \
      /bin/zsh "$SCRIPT" instabox >"$root/output-all" 2>&1; then
    case_failed "$root" "$name" "'tess-ship instabox' (all) failed"
    return 1
  fi
  [[ "$(cat "$root/calls" 2>/dev/null)" == "box-a" ]] ||
    { case_failed "$root" "$name" "'tess-ship instabox' planted $(cat "$root/calls" 2>/dev/null), expected only the running sandbox"; return 1; }
  grep -Fq "skipping sandbox box-b (stopped)" "$root/output-all" ||
    { case_failed "$root" "$name" "the stopped sandbox was not skipped by name"; return 1; }
  print -r -- "ok - $name"
  return 0
}

run_unshipped_case() {
  local name="tess-ship-unshipped-lists-only-stale-plus-branches"
  local root="$TEST_ROOT/$name"
  local repo="$root/repo"
  mkdir -p "$repo" "$root/home"
  git -C "$repo" init -b main --quiet
  git -C "$repo" config user.email test@example.com
  git -C "$repo" config user.name Test
  print -r -- base >"$repo/file.txt"
  git -C "$repo" add .
  git -C "$repo" commit -q -m "base"

  local old_date; old_date=$(date -r $(( $(date +%s) - 259200 )) '+%Y-%m-%d %H:%M:%S +0000')
  # Old branch: one commit main has never seen, dated 3 days ago. Must be listed.
  git -C "$repo" checkout -q -b old-wip
  print -r -- old >"$repo/old.txt"
  git -C "$repo" add .
  GIT_AUTHOR_DATE="$old_date" GIT_COMMITTER_DATE="$old_date" git -C "$repo" commit -q -m "old fix subject"
  # Fresh branch: same shape, dated now. Must not be listed.
  git -C "$repo" checkout -q -b fresh-wip main
  print -r -- fresh >"$repo/fresh.txt"
  git -C "$repo" add .
  git -C "$repo" commit -q -m "fresh fix subject"
  # Applied branch: commit cherry-picked onto main, so cherry reports '-'. Must not be listed.
  git -C "$repo" checkout -q -b applied-wip main
  print -r -- applied >"$repo/applied.txt"
  git -C "$repo" add .
  GIT_AUTHOR_DATE="$old_date" GIT_COMMITTER_DATE="$old_date" git -C "$repo" commit -q -m "applied fix subject"
  git -C "$repo" checkout -q main
  git -C "$repo" cherry-pick applied-wip >/dev/null

  local output
  output=$(HOME="$root/home" /bin/zsh -c '
    source "$1"
    REPO_DIR="$2"
    cmd_unshipped
  ' zsh "$SCRIPT" "$repo" 2>&1) || { case_failed "$root" "$name" "unshipped command failed"; return 1; }
  print -r -- "$output" >"$root/output"
  [[ "$output" == *"old-wip"*"old fix subject"* ]] ||
    { case_failed "$root" "$name" "the 3-day-old plus branch was not listed with its subject"; return 1; }
  [[ "$output" != *"fresh-wip"* ]] ||
    { case_failed "$root" "$name" "a fresh branch was listed"; return 1; }
  [[ "$output" != *"applied-wip"* ]] ||
    { case_failed "$root" "$name" "a branch main already carries (cherry-picked) was listed"; return 1; }
  print -r -- "ok - $name"
  return 0
}

failed=0
run_case "ordinary-quit-leaves-the-update-staged" ordinary-quit validate_missing_staged_case || failed=1
run_case "superseded-selection-cannot-install-another-build" superseded-selection validate_missing_staged_case || failed=1
run_case "a-confirmed-update-expires-if-quit-stalls" waiter-timeout validate_missing_staged_case || failed=1
run_case "an-older-app-can-wait-four-minutes-and-decline" legacy-confirm-cancel validate_missing_staged_case || failed=1
run_case "reopening-an-older-app-prevents-the-swap" legacy-confirm-reopen validate_missing_staged_case || failed=1
run_case "replacing-the-stage-during-the-prompt-prevents-the-swap" legacy-confirm-replace validate_missing_staged_case || failed=1
run_case "an-older-app-can-wait-four-minutes-and-update" legacy-confirm-install validate_success_case || failed=1
run_case "a-new-request-supersedes-the-older-dialog" legacy-confirm-retry validate_missing_staged_case || failed=1
run_case "confirmed-quit-aborts-if-app-reopens" confirmed-reopen validate_missing_staged_case || failed=1
run_case "confirmed-quit-waits-briefly-for-lingering-child" confirmed-lingering-child validate_success_case || failed=1
run_case "rolled-back-install-stays-closed" failure validate_failure_case || failed=1
run_case "successful-install-reopens" success validate_success_case || failed=1
run_case "aborted-install-stays-closed" missing-staged validate_missing_staged_case || failed=1
run_case "refused-install-stays-closed" refused validate_refused_case || failed=1
run_case "failed-install-says-so" unverified validate_unverified_case || failed=1
run_case "manual-rollback-still-reopens" manual-rollback validate_manual_rollback_case || failed=1
run_case "legacy-install-adopts-the-tess-name" adoption validate_adoption_case || failed=1
run_case "rollback-across-the-rename-restores-t3-code" rename-rollback validate_rename_rollback_case || failed=1
run_case "two-installed-app-identities-are-refused" dual-installed-refusal validate_dual_installed_refusal_case || failed=1
run_case "neither-installed-app-name-is-a-loud-error" neither-app validate_neither_app_case || failed=1
run_case "app-pids-matches-both-bundle-executables" app-pids-both-names validate_app_pids_both_names_case || failed=1
run_case "app-pids-ignores-the-apps-own-children" app-pids-skips-children validate_app_pids_skips_children_case || failed=1
run_case "app-pids-ignores-a-bridge-started-outside-the-app" app-pids-skips-outside-bridge validate_app_pids_skips_children_case || failed=1
test_root=$(mktemp -d)
if /bin/zsh "$SELF_TEST" __scenario unverified-logins "$test_root"; then
  print 'PASS a prepared identity change is refused without verified logins'
else
  print -ru2 'FAIL a prepared identity change was not refused'
  failed=1
fi
rm -rf "$test_root"
run_case "identity-change-installs-with-verified-logins" identity-change-with-verified-logins validate_success_case || failed=1
run_state_move_case || failed=1
run_both_state_dirs_case || failed=1
run_shim_case || failed=1
run_install_self_case || failed=1
run_lock_same_pid_case || failed=1
run_state_env_case || failed=1
run_newest_release_assets_case || failed=1
run_download_release_asset_case || failed=1
run_userdata_resolution_case || failed=1
run_failed_download_case || failed=1
run_dellssd_at_risk_case || failed=1
run_local_stage_case || failed=1
run_stage_root_case || failed=1
run_instabox_download_case || failed=1
run_instabox_checksum_case || failed=1
run_instabox_already_planted_case || failed=1
run_instabox_fallback_case || failed=1
run_instabox_service_restart_case || failed=1
run_instabox_wrapper_service_case || failed=1
run_instabox_native_case || failed=1
run_instabox_hook_case || failed=1
run_instabox_hook_failure_case || failed=1
run_instabox_subcommand_case || failed=1
run_unshipped_case || failed=1

exit "$failed"
