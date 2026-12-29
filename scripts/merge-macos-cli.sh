#!/usr/bin/env bash
# For a universal build Tauri merges only the app's own program, then bundles
# every program, so `notras-cli` has to be merged in between.
set -euo pipefail

if [[ "${TAURI_ENV_TARGET_TRIPLE:-}" != "universal-apple-darwin" ]]; then
  exit 0
fi

cd "$(dirname "$0")/.."

profile=release
if [[ "${TAURI_ENV_DEBUG:-}" == "true" ]]; then
  profile=debug
fi
built="${CARGO_TARGET_DIR:-target}"

lipo -create \
  -output "$built/universal-apple-darwin/$profile/notras-cli" \
  "$built/aarch64-apple-darwin/$profile/notras-cli" \
  "$built/x86_64-apple-darwin/$profile/notras-cli"
