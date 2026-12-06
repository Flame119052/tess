#!/bin/sh
set -eu

# Manual owner check for the real camera path. Each run keeps its results in
# ~/Library/Logs/tess-identity-check/<time>/ so they can be checked afterwards. Enrollment is saved
# to the real owner profile in this Mac's Keychain (service com.t3code.tess.identity); the helper
# has no separate test store. It never reads or writes T3 Code's live user database.
cd "$(dirname "$0")"

if [ "$(uname -s)" != "Darwin" ]; then
  echo "This manual check must run on macOS." >&2
  exit 1
fi

arch="$(uname -m)"
binary="build/$arch/t3-identity"
if [ ! -x "$binary" ]; then
  echo "Building t3-identity..."
  ./build.sh release >/dev/null
fi
binary="$(pwd)/$binary"

model_path="${T3CODE_IDENTITY_MODEL_PATH:-/Applications/Glance.app/Contents/Resources/ArcFace.mlmodelc}"
if [ ! -e "$model_path" ]; then
  cat >&2 <<EOF
No compiled ArcFace model was found at:
  $model_path

Install Glance, or run again with:
  T3CODE_IDENTITY_MODEL_PATH=/path/to/ArcFace.mlmodelc $0
EOF
  exit 1
fi

run_dir="$HOME/Library/Logs/tess-identity-check/$(date +%Y%m%d-%H%M%S)"
state_dir="$run_dir"
mkdir -p "$run_dir"
result() {
  echo "$1" > "$run_dir/result.txt"
}
result "INCOMPLETE: the check stopped before finishing"

json_input() {
  command_name="$1"
  challenge_name="$2"
  COMMAND_NAME="$command_name" CHALLENGE_NAME="$challenge_name" STATE_DIR="$state_dir" MODEL_PATH="$model_path" python3 - <<'PY'
import json
import os

payload = {
    "stateDir": os.environ["STATE_DIR"],
    "modelPath": os.environ["MODEL_PATH"],
    "timeoutMs": 20000,
}
if os.environ["COMMAND_NAME"] == "verify":
    payload.update({
        "challenge": os.environ["CHALLENGE_NAME"],
        "action": "manual camera check",
        "reason": "Verify Tess owner-presence enrollment with the real camera",
    })
print(json.dumps(payload))
PY
}

run_helper() {
  command_name="$1"
  challenge_name="$2"
  json_input "$command_name" "$challenge_name" | "$binary" "$command_name"
}

echo "Using helper: $binary"
echo "Using model:  $model_path"
echo "Saving results to: $run_dir"
echo "Enrollment is saved to the owner face profile in this Mac's Keychain."
echo

status_json="$(run_helper status none)"
echo "Status: $status_json"
echo "$status_json" > "$run_dir/status.json"
echo

cat <<'EOF'
Step 1 of 2: enrollment.
When you press Return, the camera opens. Look at it until the helper answers.
If macOS asks for camera permission, approve it for the terminal app you are using.
EOF
printf 'Press Return to enroll, or Ctrl-C to stop: '
read -r _
enroll_json="$(run_helper enroll none)"
echo "Enrollment: $enroll_json"
echo "$enroll_json" > "$run_dir/enroll.json"
echo "$enroll_json" | python3 -c 'import json,sys; value=json.load(sys.stdin); sys.exit(0 if value.get("ok") and value.get("enrolled") else 1)' || {
  echo "Enrollment did not complete; fix the reported camera/model error and run this script again." >&2
  result "FAIL: enrollment did not complete"
  exit 1
}
echo

cat <<'EOF'
Step 2 of 2: verification with the blink challenge.
When you press Return, look at the camera and blink when ready.
EOF
printf 'Press Return to verify, or Ctrl-C to stop: '
read -r _
verify_json="$(run_helper verify blink)"
echo "Verification: $verify_json"
echo "$verify_json" > "$run_dir/verify.json"
echo "$verify_json" | python3 -c 'import json,sys; value=json.load(sys.stdin); sys.exit(0 if value.get("ok") and value.get("verified") else 1)' || {
  echo "Verification did not pass. A mismatch or failure is still useful evidence; keep this output." >&2
  result "FAIL: verification did not pass"
  exit 1
}

echo
result "PASS: enrollment and one blink verification succeeded"
echo "Manual camera check passed: enrollment and one blink verification succeeded."
echo "Results saved in $run_dir"
