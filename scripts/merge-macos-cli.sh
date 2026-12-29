#!/usr/bin/env bash
# For a universal build Tauri merges only the app's own program, then bundles
# every program, so the `notras` command has to be merged in between.
set -euo pipefail

if [[ "${TAURI_ENV_TARGET_TRIPLE:-}" != "universal-apple-darwin" ]]; then
  exit 0
fi

# Where Tauri runs Cargo, since a relative target folder starts there.
cd "$(dirname "$0")/../src-tauri"

profile=release
if [[ "${TAURI_ENV_DEBUG:-}" == "true" ]]; then
  profile=debug
fi
built=$(cargo metadata --no-deps --format-version 1 \
  | node -p 'JSON.parse(require("node:fs").readFileSync(0, "utf8")).target_directory')

lipo -create \
  -output "$built/universal-apple-darwin/$profile/notras" \
  "$built/aarch64-apple-darwin/$profile/notras" \
  "$built/x86_64-apple-darwin/$profile/notras"
