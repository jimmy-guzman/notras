# Architecture

This document holds ownership and cross-module constraints: what must hold and what cannot happen. Behavior sequences, exact messages, and implementation inventories belong in code and tests. Contributor instructions belong in `AGENTS.md` or `CONTRIBUTING.md`.

## System map

- `crates/notras-markdown/src/` owns reading a note's Markdown. The index calls it natively and the editor calls it as WebAssembly.
- `crates/notras-core/src/` owns filesystem operations, what the index takes from a note, and the derived SQLite index.
- `src-tauri/src/` owns Tauri integration, native windows, events, and operating-system services. It also owns the `notras` command. The app's own program is `notras-app`, which its icon starts.
- `src/core/` owns platform-independent frontend logic.
- `src/data/` owns frontend data operations and query definitions over the generated native client.
- `src/components/` and `src/lib/` own the interface, editing sessions, and window state.

## Layer boundaries

`src/core/` must remain isomorphic. It cannot import Tauri, React, React DOM, Node APIs, or higher frontend layers such as data adapters and components.

The `notras-core` crate must remain window-free. Its `Library` owns library IO and index state. The shell can call library operations but cannot manipulate index internals. A library guard cannot cross an `await`; blocking tasks own their decoded inputs for their lifetime.

UI code may access Tauri for events, dialogs, and window control. Note file IO and indexed reads must cross `src/data/`. Native bindings belong in `src/server/adapters/`.

Rust owns validation of persisted inputs, metadata, filters, and relationship resolution. The native command registry is the source of both the invoke handler and the generated TypeScript client. Their signatures cannot be maintained independently.

Expected native failures must retain their reason across IPC; the UI owns the action named in the error. A failure is expected when the code that throws it marks it, when Rust rejects with it, or when the browser refuses an operation. Any other error is a defect: the code that catches it must log it and present generic text. A logging failure cannot prevent the caller from receiving that failure. An error that nothing catches is logged from the window's `error` and `unhandledrejection` events, by a module that loads before the window's own code, and the window shows a toast for it. Each window renders inside an error boundary that shows a screen in its place.

React Compiler owns memoization. Compiler diagnostics cannot be suppressed to hide compilation bailouts.

`src/data/shortcuts.ts` declares every shortcut a user can change, with its default chord. Rust owns the action names, and `settings.json` holds only the chords the user changed, which Rust checks on load and on save. A saved name that is no action is skipped on load. Quick capture and search notes run from any app, so Rust owns their defaults and moves a registration with the system before it saves the change. A chord the system refuses is never saved. A call site registers an action through its declaration and never by a chord, and a surface that shows the chord reads the live registration, so it shows the user's own. Keys that stand for a position, the browser's tab keys, the editor's, find bar's and conflict review's keys, keys local to one dialog and the capture window's keys stay fixed at their call site.

## Document ownership

Markdown files are the source of note content. The index must remain disposable and rebuildable from those files. A library note's identity is its relative path; an editing session's identity must survive a path change.

Each loaded tab owns one document, undo history, and persistence queue. Rich and source editing, rename, pin, and tags must act on that document. Indexed query results cannot acknowledge unsaved edits or replace the live document. Metadata edits must apply to the current document rather than a rendered snapshot.

Saving must carry the content revision it started from. A revision mismatch cannot be acknowledged as a successful save. External observations cannot discard unsaved work, and save completion cannot replace newer typing. Closing and quitting must account for pending writes and report failures.

Every editor node must have a Markdown representation and round-trip coverage. Source preservation cannot retain text that parses to different content. Frontmatter, title, and link interpretation must agree across Rust and TypeScript. The editor and the index must read a note's body through `notras-markdown`, and a rule for what a note shows belongs in that crate, where both get it.

## Filesystem and index integrity

Reads cannot mutate notes. The native layer owns line endings and revisions of disk bytes; frontend documents use line feeds.

Library IO must remain bound to validated directory handles. Replacing a path component cannot redirect an operation outside the library. Explicitly selected external files belong to a separate host-path boundary. A csv or a code file is read through that boundary wherever it sits, since it is never indexed and never written. A csv or code destination in a note folds like an image source, so it cannot climb or name a hidden segment. It can follow a symlink. The webview decides which links can open as code from the highlighter's language table plus a short list of extensions it shows as plain text, less svg, which a link opens as the picture. The native side classifies the file a link resolves to, as Open With does. Code over 1 MB, with a NUL byte, or not UTF-8 goes to the system app by its resolved path, and a code tab refuses the same files with the reason. The webview hands such a file to the system app through a native command, which re-checks the path and refuses a file the system would run.

Publication requires staged, synced content. A rename or move to a new destination cannot overwrite an existing file, and failed destination publication cannot remove the source. Post-publication cleanup failure cannot be reported as though publication never happened.

Save guarantees are platform-dependent. On macOS and Linux, supported filesystems permit an exchange and recheck of the displaced file. Windows and filesystems without exchange retain a race between the revision check and replacement. A frontend revision check alone cannot establish atomic conflict detection.

Indexing failure cannot undo a committed file operation or hide its warning. Indexed reads cannot expose a partial scan or an unrecovered dirty index. Direct file reads must remain independent of index health. The shell's library owner coordinates foreground operations, scans, and event publication; the engine owns index state.

The core answers how notes connect with one graph, and every surface that shows connections reads it. A link is written by a person, and a mention is a note's title, filename or path found in another note's text, so the two stay separate connections. The index saves links as written and the text that mentions are found in. It cannot save a connection, since renaming another note would make it stale.

The `notras` command must work beside a running app and where every write is blocked. It builds its own index in memory on each run. It cannot write a file, create the notes folder, or open the app's index. `notras open` starts the app with a note's path and reads nothing back from it.

Poisoned mutexes cannot expose potentially interrupted state. Blocking-task panics must retain their original payload when propagated; non-panic task failures belong to the command error boundary.

The shell owns settings validation, the settings path, and the cached values in one application state. Loading settings never writes; only an absent file permits defaults. Unknown JSON keys survive updates.

Each update holds the store mutex while staging and synchronizing a sibling temporary file, replacing `settings.json`, and then publishing the cached values. Failed writes or replacements preserve the prior file and cached values. Folder changes persist before replacing the active library; appearance and theme changes persist before painting. This coordinates updates within one process, without promising coordination between processes or durability across arbitrary power loss.

The settings window saves appearance and theme through their commands, and the shell announces each saved change so each window that shows the setting reads it again. A folder change chosen there runs in the main window, which holds the open documents and their pending writes, and the main window answers with the outcome.

## Test boundaries

React component tests use Testing Library and happy-dom; shared setup owns cleanup and DOM matchers. Frontend integration tests fake IPC while retaining the real adapters, query cache, and editor. DOM tests cannot establish native IME behavior, layout, or selection feel.

Engine tests use real SQLite and temporary note directories without a window dependency. Native IPC tests use the production command registry and Tauri's test runtime. Index failure injection belongs at the database boundary, without giving the shell access to the engine's connection.

Tests of the `notras` command run the built program against a temporary notes folder.

A behavior Rust and TypeScript must agree on is asserted by both against one file in `fixtures/`. The editor writes the links it draws for a seeded set of notes to `fixtures/index-parity.jsonl`, and the engine's tests hold the index to that file.

Native smoke instrumentation requires the explicit test feature and frontend build mode. Production builds cannot include it. Smoke coverage and manual verification requirements belong in `CONTRIBUTING.md` and `AGENTS.md`.

## Platform compatibility

The macOS deployment floor must agree across `src-tauri/tauri.conf.json`, `.github/homebrew/notras.rb.tmpl`, `vite.config.ts`, and `tsconfig.json`. WKWebView follows the installed operating system, so JavaScript and CSS support must fit that floor.
