#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

out=crates/notras-markdown/pkg

cargo build -p notras-markdown --locked --profile wasm-release --target wasm32-unknown-unknown

wasm-bindgen --target web --remove-name-section --out-name reader --out-dir "$out" \
  target/wasm32-unknown-unknown/wasm-release/notras_markdown.wasm

NOTRAS_SYNTAX_PATH="$PWD/$out/syntax.ts" \
  cargo test -p notras-markdown --locked --features bindings tests::should_export_the_syntax_types -- --exact
