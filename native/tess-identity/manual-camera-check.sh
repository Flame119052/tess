#!/bin/sh
set -eu

# Manual owner check for the real camera path. It uses a temporary enrollment store and deletes it
# when the check ends; it never reads or writes T3 Code's live user database.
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

state_dir="$(mktemp -d "${TMPDIR:-/tmp}/t3-identity-check.XXXXXX")"
trap 'rm -rf "$state_dir"' EXIT HUP INT TERM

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
echo "Using temporary enrollment store: $state_dir"
echo

status_json="$(run_helper status none)"
echo "Status: $status_json"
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
echo "$enroll_json" | python3 -c 'import json,sys; value=json.load(sys.stdin); sys.exit(0 if value.get("ok") and value.get("enrolled") else 1)' || {
  echo "Enrollment did not complete; fix the reported camera/model error and run this script again." >&2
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
echo "$verify_json" | python3 -c 'import json,sys; value=json.load(sys.stdin); sys.exit(0 if value.get("ok") and value.get("verified") else 1)' || {
  echo "Verification did not pass. A mismatch or failure is still useful evidence; keep this output." >&2
  exit 1
}

echo
echo "Manual camera check passed: enrollment and one blink verification succeeded."
