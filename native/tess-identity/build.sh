#!/bin/sh
set -eu
cd "$(dirname "$0")"
configuration="${1:-release}"
scratch_path="${T3_IDENTITY_SCRATCH_PATH:-.build}"
xcrun swift build -c "$configuration" --scratch-path "$scratch_path" --build-system native
binary="$scratch_path/$(uname -m)-apple-macosx/$configuration/t3-identity"
if [ ! -x "$binary" ]; then
  binary="$(find "$scratch_path" -type f -name t3-identity -perm +111 | head -n 1)"
fi
arch="$(uname -m)"
mkdir -p "build/$arch"
cp "$binary" "build/$arch/t3-identity"
chmod 755 "build/$arch/t3-identity"
printf '%s
' "built $(pwd)/build/$arch/t3-identity"
