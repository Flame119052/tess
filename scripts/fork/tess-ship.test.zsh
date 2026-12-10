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

setup_case() {
  local root="$1"
  mkdir -p "$root/home" "$root/state" "$root/apps"
  APP="$root/apps/$APP_NAME"
  APP_EXEC="$APP/Contents/MacOS/${APP_NAME:r}"
  USERDATA="$root/home/.t3/userdata"
  mkdir -p "$USERDATA"
  make_bundle "$APP" "1.0.0"
}

setup_legacy_case() {
  local root="$1"
  mkdir -p "$root/home" "$root/state" "$root/apps"
  APP="$root/apps/$APP_NAME"
  APP_EXEC="$APP/Contents/MacOS/${APP_NAME:r}"
  USERDATA="$root/home/.t3/userdata"
  mkdir -p "$USERDATA"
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

scenario_failure() {
  local root="$1"
  setup_case "$root"
  prepare_staged_update
  install_test_doubles "$root" failure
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
    for extra in ("--require", "snapShot"):
        os.posix_spawn("/bin/sh", [exe, "-c", "sleep 30; :", extra], os.environ)
    os.execv("/bin/sh", [exe, "-c", "sleep 30; :"])
print(main, flush=True)
' "$APP_EXEC" >"$root/main.pid"
  local main_pid; main_pid=$(<"$root/main.pid")
  sleep 1
  print -r -- "$main_pid" >"$root/expected"
  app_pids >"$root/matched"
  /usr/bin/pkill -P "$main_pid" 2>/dev/null; kill "$main_pid" 2>/dev/null || true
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
  git -C "$repo" init -q -b main
  git -C "$repo" add scripts/fork/tess-ship scripts/fork/t3-ship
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
  [[ -x "$root/home/.local/bin/tess-ship" && -x "$root/home/.local/bin/t3-ship" ]] ||
    { case_failed "$root" "$name" "both tools were not installed executable"; return 1; }
  [[ "$(cat "$root/home/.local/bin/tess-ship")" == "new tool" &&
     "$(cat "$root/home/.local/bin/t3-ship")" == "forwarding shim" ]] ||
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

failed=0
run_case "ordinary-quit-leaves-the-update-staged" ordinary-quit validate_missing_staged_case || failed=1
run_case "superseded-selection-cannot-install-another-build" superseded-selection validate_missing_staged_case || failed=1
run_case "a-cancelled-update-expires-before-the-next-quit" waiter-timeout validate_missing_staged_case || failed=1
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
run_dellssd_at_risk_case || failed=1
run_local_stage_case || failed=1
run_stage_root_case || failed=1

exit "$failed"
