# Contributing

You need:

- Node, which `.nvmrc` pins to v24.19.0
- [pnpm](https://pnpm.io), whose version corepack reads out of `package.json`
- a [Rust toolchain](https://www.rust-lang.org/tools/install)

Then:

```bash
corepack enable
pnpm install
pnpm dev
```

On first launch notras creates `~/notras` and builds the index. Change the folder in settings (`⌘,`).

| Script                | Description                                       |
| --------------------- | ------------------------------------------------- |
| `pnpm dev`            | run the desktop app (`tauri dev`)                 |
| `pnpm build`          | build the desktop bundle                          |
| `pnpm dev:web`        | run only the web shell (Vite)                     |
| `pnpm build:web`      | build only the web shell                          |
| `pnpm bindings`       | regenerate the Rust command and event client      |
| `pnpm bindings:check` | fail if a temporary native binding export differs |
| `pnpm check`          | type-aware lint, type check and format check      |
| `pnpm fix`            | lint and format, auto-fixing                      |
| `pnpm test`           | run tests (Vitest, watches)                       |
| `pnpm coverage`       | tests with coverage                               |
| `pnpm smoke`          | editing, relaunch, theme, and quit (macOS)        |
| `pnpm screenshots`    | regenerate the README screenshots (macOS)         |
| `pnpm knip`           | unused code/deps, test-only exports               |
| `pnpm icons`          | generate the icon family and README hero          |
| `pnpm clean`          | remove build output                               |
| `pnpm prepare`        | install the git hooks (lefthook)                  |
| `pnpm tauri`          | run the tauri cli directly                        |

A test named `*.browser.spec.tsx` runs in headless Chromium instead of happy-dom, for behavior that needs real layout. Install the browser once with `pnpm exec playwright install --only-shell chromium`.

To regenerate the icon family and README hero, edit `assets/icon.svg`, then run `pnpm icons`. The command needs macOS for `iconutil`, ImageMagick from `brew install imagemagick`, and project dependencies installed with `pnpm install`.

Edit the sources rather than the generated files in `src-tauri/icons/`, the icons in `public/`, or `assets/hero.png`. The welcome mark in `src/components/mark.tsx` repeats the master's geometry by hand, and `src/components/mark.spec.tsx` fails when the two drift.

The README screenshots are generated too. `pnpm screenshots` builds the smoke binary, seeds it with the notes in `smoke/library/`, drives it through the smoke harness and captures the main window and the quick capture window into `assets/`, dark whatever the system scheme is. It needs macOS, and the terminal needs Screen Recording before the first run, since without it the window server reports no window titles and `screencapture` returns the wallpaper. The app comes to the front for the run and stays there after it. Edit the notes in `smoke/library/` or the states in `smoke/screenshots.spec.ts` rather than the PNGs.

Rust commands run from the repository root. The workspace holds the `notras-core` engine and the Tauri shell in `src-tauri`. Install the extra tools once:

```bash
cargo install cargo-machete --locked --version 0.9.2
cargo install cargo-llvm-cov --locked --version 0.9.1
```

| Command | Description |
| --- | --- |
| `cargo machete` | unused Rust dependencies |
| `cargo fmt --all -- --check` | Rust formatting check |
| `cargo fmt --all` | format Rust sources |
| `cargo clippy --workspace --locked --all-targets -- -D warnings` | Clippy, with warnings treated as errors |
| `cargo test -p notras-core --locked` | engine tests without Tauri or binding metadata |
| `cargo test --workspace --locked` | engine and shell tests, including doctests |
| `scripts/check-rust-coverage.sh` | tests with Rust coverage reports in `target/coverage/`, without a threshold |

## Native smoke test

`pnpm smoke` builds and launches an isolated native application on macOS. One test opens a seeded note from home, edits it, reads the saved Markdown file, restarts the process, and checks the text in the restored tab. Another chooses a theme and checks it after a reload, after a restart and in quick capture. A settings test opens the settings window with `⌘,`, picks a theme there, and checks that the main window repaints and its palette checks that theme. A shortcuts test records a chord in the settings window and runs it in the main window, and records one for quick capture and checks that the system holds it in place of the default, before and after a restart. Quit tests send ⌘Q or the Apple event the Dock sends, and check that an edit and a jot reach disk, that a quit which cannot save leaves the app open and shows the window, that a held quit ends a waiting restart, and that the backstop ends a quit a frozen window never answers. Run it from a desktop session with the normal development prerequisites installed. Its build output and diagnostics live under `target/smoke/`. The required macOS Rust CI job runs the same command and retains failure artifacts for seven days.

The smoke test covers the combined webview, IPC and file persistence path. It does not establish keyboard fidelity, IME behavior, tab navigation, caret or undo restoration, a physical ⌘Q or logout, tray interactions, global shortcuts, or OS dialogs. Those native interactions still need the manual checks in `AGENTS.md`. Test instrumentation requires the explicit `smoke` Cargo feature and frontend build mode; normal builds exclude it.

## Tiptap patches

The rich editor is created without a view, and a `@tiptap/react` patch lets `EditorContent` mount the view in its own element. Upstream builds the view in a detached element during render and rebuilds the whole document when it attaches. The patch also removes the node-view reset that rebuilds the document during teardown. `useEditor` retains delayed destruction so StrictMode replay can reattach the editor.

A `@tiptap/markdown` patch keeps bold, italic, strike and link marks on inline nodes. Upstream puts a mark on the text inside a node with content and drops it on a leaf, and its serializer closes every mark around a node. The patch carries ueberdosis/tiptap#8315 with four changes:

- A `code` node such as inline HTML takes the mark itself, since its text cannot hold one.
- A mark that ends after a node also closes every mark opened inside it, so the next node can reopen them in order.
- A space beside a marked inline node keeps the mark, since upstream drops a mark from a space unless it continues on both sides and reads a node as unmarked.
- The patch leaves out #8315's check that drops emphasis whose delimiter could not parse. The editor's file serializer reads each block back instead and writes a node without the marks that did not survive, which matches marked's flanking rules without restating them.

A `@tiptap/core` patch makes `getExtensionField` skip a field a child inherited unchanged. `extend` copies the parent's config into the child. Upstream then binds the inherited function with the parent's binding of the same function as `this.parent`, so a function that calls `this.parent` runs once more for each level that inherits it. The note editor's `CodeBlockShiki.extend` would run `parseMarkdown` twice and drop a code block's trailing blank line on every save. The code block cases in `markdown-roundtrip.spec.ts` cover it.

When upgrading Tiptap, check whether upstream has fixed what each patch covers. If it has, remove that patch and verify its regressions pass. Otherwise, regenerate it with `pnpm patch` and `pnpm patch-commit`, updating the source and both ESM and CommonJS distributions. `pnpm patch-commit` keys the patch to the installed version in `pnpm-workspace.yaml`; key it by package name instead, so a version bump does not leave the patch unused and fail the install.

Run `pnpm exec vitest run src/components/editor/editor.spec.tsx src/components/workspace/note-session.spec.tsx src/components/editor/markdown-roundtrip.spec.ts`. Repeat the large-note open and teardown measurements from [#305](https://github.com/jimmy-guzman/notras/issues/305) in `pnpm dev`, including replacement through the palette after focus has left the editor.

`AGENTS.md` maps the project docs and the rules for changing them.
