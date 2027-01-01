use serde::{Deserialize, Serialize};
use specta_typescript::semantic::{Configuration, Transform};
use tauri::Runtime;

use crate::state::Ending;
use crate::{clipboard, keyboard_layout, notes, pdf, shortcuts, watcher, windows};
use notras_core::{MutationWarning, UnixMillis};

/// The main and capture windows flush their unsaved buffers and answer
/// `quit_app`, or call the quit off with `cancel_quit`.
#[derive(Serialize, specta::Type, tauri_specta::Event)]
pub struct AppQuit {
    pub ending: Ending,
}

/// Relative paths whose saved content or index rows changed; empty means the library.
/// A folder named like a note ends in a slash.
#[derive(Deserialize, Serialize, specta::Type, tauri_specta::Event)]
pub struct NotesChanged {
    pub paths: Vec<String>,
}

#[derive(serde::Serialize, specta::Type, tauri_specta::Event)]
pub struct MutationWarnings {
    pub warnings: Vec<MutationWarning>,
}

/// The saved jot's host path and caret offset into its Markdown.
#[derive(Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct JotContinued {
    pub caret: u32,
    pub host_path: String,
}

#[derive(Serialize, specta::Type, tauri_specta::Event)]
pub struct JotQueued;

#[derive(Serialize, specta::Type, tauri_specta::Event)]
pub struct SearchResultQueued;

/// The system's active keyboard layout changed.
#[derive(Serialize, specta::Type, tauri_specta::Event)]
pub struct KeyboardLayoutChanged;

#[derive(Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub enum SettingKey {
    #[cfg_attr(
        not(target_os = "macos"),
        expect(dead_code, reason = "only macOS can change the appearance")
    )]
    Appearance,
    Shortcuts,
    Theme,
}

/// A setting saved and painted, for every window showing it to read again.
#[derive(Serialize, specta::Type, tauri_specta::Event)]
pub struct SettingChanged {
    pub key: SettingKey,
}

/// The settings window asks the main window to switch to a folder, since the
/// main window holds the open notes that have to land first.
#[derive(Deserialize, Serialize, specta::Type, tauri_specta::Event)]
pub struct NotesDirChosen {
    pub path: String,
    /// Names this request, so its answers cannot settle a later one.
    pub request: String,
}

/// The main window's answers to `NotesDirChosen`, each naming its request:
/// `Started` as soon as it takes the request, then `Done` or `Failed`.
#[derive(Deserialize, Serialize, specta::Type, tauri_specta::Event)]
#[serde(tag = "outcome", rename_all = "kebab-case")]
pub enum NotesDirSwitch {
    Started {
        request: String,
    },
    Done {
        request: String,
    },
    Failed {
        request: String,
        reason: Option<String>,
    },
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize, specta::Type, tauri_specta::Event)]
#[serde(tag = "state", rename_all = "kebab-case")]
pub enum IndexStatus {
    Scanning,
    Ready,
    Failed { reason: String },
}

/// The notes folder is not fully watched, and `take_watch_failure` says why.
#[derive(Serialize, specta::Type, tauri_specta::Event)]
pub struct WatchFailed;

pub fn builder<R: Runtime>() -> tauri_specta::Builder<R> {
    tauri_specta::Builder::new()
        .error_handling(tauri_specta::ErrorHandlingMode::Throw)
        .semantic_types(Configuration::empty().define::<UnixMillis>(
            |_| specta_typescript::define("Date").into(),
            Some(Transform::new(|value| format!("{value}.getTime()"))),
            Some(Transform::new(|value| format!("new Date({value})"))),
        ))
        // Exported integers are line numbers, counts and millisecond
        // timestamps, all far below 2^53.
        .dangerously_cast_bigints_to_number()
        .commands(tauri_specta::collect_commands![
            clipboard::read_clipboard_source,
            clipboard::read_clipboard_text,
            keyboard_layout::keyboard_layout,
            notes::attach_file::<R>,
            notes::attach_image::<R>,
            notes::cancel_quit::<R>,
            notes::classify_open_paths::<R>,
            notes::clear_conflict::<R>,
            notes::delete_note::<R>,
            notes::get_notes_dir::<R>,
            notes::index_status::<R>,
            notes::list_folders::<R>,
            notes::list_images::<R>,
            notes::list_notes::<R>,
            notes::list_tags::<R>,
            notes::read_connections::<R>,
            notes::search_notes::<R>,
            notes::pending_open_files::<R>,
            notes::quit_app::<R>,
            notes::read_conflict::<R>,
            notes::read_code_if_moved,
            notes::read_csv_if_moved,
            notes::read_csv_rows,
            notes::read_external,
            notes::read_note::<R>,
            notes::reindex_all::<R>,
            notes::restart_app::<R>,
            notes::create_note::<R>,
            notes::move_note::<R>,
            notes::open_code::<R>,
            notes::open_csv::<R>,
            notes::open_external_file::<R>,
            notes::open_linked_file::<R>,
            notes::resolve_external_link::<R>,
            notes::resolve_linked_file::<R>,
            notes::set_notes_dir::<R>,
            notes::stash_conflict::<R>,
            notes::write_external::<R>,
            notes::save_note::<R>,
            pdf::export_pdf::<R>,
            pdf::pdf_layout_width,
            shortcuts::get_shortcuts::<R>,
            shortcuts::set_shortcuts::<R>,
            watcher::take_watch_failure::<R>,
            windows::continue_jot::<R>,
            windows::dismiss_search::<R>,
            windows::get_appearance::<R>,
            windows::get_theme::<R>,
            windows::open_search_result::<R>,
            windows::take_pending_jots::<R>,
            windows::pending_search_results::<R>,
            windows::set_appearance::<R>,
            windows::set_theme::<R>,
            windows::show_capture::<R>,
            windows::show_settings::<R>,
        ])
        .events(tauri_specta::collect_events![
            AppQuit,
            NotesChanged,
            MutationWarnings,
            IndexStatus,
            JotQueued,
            KeyboardLayoutChanged,
            SearchResultQueued,
            SettingChanged,
            NotesDirChosen,
            NotesDirSwitch,
            WatchFailed
        ])
        .constant(
            "SHORTCUTS_ANYWHERE",
            shortcuts::ANYWHERE
                .into_iter()
                .collect::<std::collections::BTreeMap<_, _>>(),
        )
}

#[cfg(test)]
pub(crate) mod tests {
    use std::fs;
    use std::sync::{mpsc, Mutex};

    use serde_json::{json, Value};
    use tauri::{Listener, Manager};

    use crate::state::{AppState, QuitHandshake};
    use notras_core::Library;

    use super::*;

    fn invoke(
        window: &tauri::WebviewWindow<tauri::test::MockRuntime>,
        command: &str,
        args: Value,
    ) -> Result<Value, Value> {
        tauri::test::get_ipc_response(
            window,
            tauri::webview::InvokeRequest {
                cmd: command.into(),
                callback: tauri::ipc::CallbackFn(0),
                error: tauri::ipc::CallbackFn(1),
                url: if cfg!(windows) {
                    "http://tauri.localhost"
                } else {
                    "tauri://localhost"
                }
                .parse()
                .unwrap(),
                body: tauri::ipc::InvokeBody::Json(args),
                headers: Default::default(),
                invoke_key: tauri::test::INVOKE_KEY.into(),
            },
        )
        .map(|body| body.deserialize().unwrap())
    }

    /// Linux calls this from the one test that can use GDK, which needs a
    /// display and stays on the thread that opened it.
    pub(crate) fn assert_every_window_reads_the_keyboard_layout() {
        let contract = builder::<tauri::test::MockRuntime>();
        let app = tauri::test::mock_builder()
            .invoke_handler(contract.invoke_handler())
            .build(tauri::generate_context!(test = true))
            .unwrap();

        for label in ["main", "capture", "search", "settings"] {
            let window = tauri::WebviewWindowBuilder::new(&app, label, Default::default())
                .build()
                .unwrap();
            let read = invoke(&window, "keyboard_layout", json!({}));
            assert!(
                read.as_ref()
                    .is_ok_and(|typed| typed["Backslash"].is_string()),
                "{label}: {read:?}"
            );
        }
    }

    #[cfg(any(target_os = "macos", target_os = "windows"))]
    #[test]
    fn should_let_every_window_read_the_keyboard_layout() {
        assert_every_window_reads_the_keyboard_layout();
    }

    #[test]
    fn should_resolve_links_from_an_external_document_on_the_wire() {
        let directory = tempfile::tempdir().unwrap();
        let library_dir = directory.path().join("library");
        let outside = directory.path().join("outside");
        fs::create_dir_all(&library_dir).unwrap();
        fs::create_dir_all(&outside).unwrap();
        fs::write(library_dir.join("b.md"), "# B").unwrap();
        fs::write(outside.join("doc.md"), "# Doc").unwrap();
        fs::write(outside.join("other.md"), "# Other").unwrap();
        let contract = builder::<tauri::test::MockRuntime>();
        let app = tauri::test::mock_builder()
            .manage(AppState {
                library: crate::library::LibraryOwner::new(
                    Library::open(&library_dir, &directory.path().join(".index")).unwrap(),
                    |_| {},
                ),
                watcher: Mutex::new(None),
                quit: QuitHandshake::default(),
            })
            .invoke_handler(contract.invoke_handler())
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        let window = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap();
        let document = outside.join("doc.md").to_string_lossy().into_owned();

        assert_eq!(
            invoke(
                &window,
                "resolve_external_link",
                json!({"document": document, "destination": "../library/b.md"}),
            )
            .unwrap(),
            json!({"to": "tab", "open": {"kind": "note", "path": "b.md"}})
        );
        assert_eq!(
            invoke(
                &window,
                "resolve_external_link",
                json!({"document": document, "destination": "other.md"}),
            )
            .unwrap(),
            json!({
                "to": "tab",
                "open": {
                    "kind": "external",
                    "path": notras_core::canonicalize(outside.join("other.md")).unwrap().to_string_lossy()
                }
            })
        );
        assert_eq!(
            invoke(
                &window,
                "open_external_file",
                json!({"document": document, "destination": "other.md"}),
            )
            .unwrap_err(),
            json!({"kind": "failed", "message": "Markdown files open in notras"})
        );
        assert_eq!(
            invoke(
                &window,
                "open_external_file",
                json!({"document": document, "destination": "gone.pdf"}),
            )
            .unwrap_err(),
            json!({"kind": "not-found", "message": "No such file"})
        );
    }

    #[test]
    fn should_refuse_linked_files_the_library_cannot_hand_to_the_system() {
        let directory = tempfile::tempdir().unwrap();
        fs::create_dir(directory.path().join("projects")).unwrap();
        fs::write(directory.path().join("projects/a.md"), "# A").unwrap();
        fs::write(directory.path().join("b.md"), "# B").unwrap();
        let contract = builder::<tauri::test::MockRuntime>();
        let app = tauri::test::mock_builder()
            .manage(AppState {
                library: crate::library::LibraryOwner::new(
                    Library::open(directory.path(), &directory.path().join(".index")).unwrap(),
                    |_| {},
                ),
                watcher: Mutex::new(None),
                quit: QuitHandshake::default(),
            })
            .invoke_handler(contract.invoke_handler())
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        let window = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap();

        for (destination, failure) in [
            (
                "../../outside.pdf",
                json!({"kind": "failed", "message": "The link climbs out of the notes folder"}),
            ),
            (
                "../b.md",
                json!({"kind": "failed", "message": "Notes open in notras"}),
            ),
            (
                "../missing.pdf",
                json!({"kind": "not-found", "message": "No such file"}),
            ),
        ] {
            assert_eq!(
                invoke(
                    &window,
                    "open_linked_file",
                    json!({"from": "projects/a.md", "destination": destination}),
                )
                .unwrap_err(),
                failure,
                "{destination}"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn should_refuse_to_open_a_code_file_the_system_would_run() {
        use std::os::unix::fs::PermissionsExt as _;

        let directory = tempfile::tempdir().unwrap();
        let script = notras_core::canonicalize(directory.path())
            .unwrap()
            .join("setup.sh");
        fs::write(&script, "#!/bin/sh\n").unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();
        let contract = builder::<tauri::test::MockRuntime>();
        let app = tauri::test::mock_builder()
            .manage(AppState {
                library: crate::library::LibraryOwner::new(
                    Library::open(directory.path(), &directory.path().join(".index")).unwrap(),
                    |_| {},
                ),
                watcher: Mutex::new(None),
                quit: QuitHandshake::default(),
            })
            .invoke_handler(contract.invoke_handler())
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        let window = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap();

        assert_eq!(
            invoke(&window, "open_code", json!({"path": script})).unwrap_err(),
            json!({"kind": "failed", "message": "That file is a program"})
        );
    }

    #[test]
    fn should_list_images_on_the_wire() {
        let directory = tempfile::tempdir().unwrap();
        fs::create_dir(directory.path().join("attachments")).unwrap();
        fs::write(directory.path().join("attachments/shot.png"), [0]).unwrap();
        fs::write(directory.path().join("a.md"), "![[shot.png]]").unwrap();
        let contract = builder::<tauri::test::MockRuntime>();
        let app = tauri::test::mock_builder()
            .manage(AppState {
                library: crate::library::LibraryOwner::new(
                    Library::open(directory.path(), &directory.path().join(".index")).unwrap(),
                    |_| {},
                ),
                watcher: Mutex::new(None),
                quit: QuitHandshake::default(),
            })
            .invoke_handler(contract.invoke_handler())
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        let window = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap();

        assert_eq!(
            invoke(&window, "list_images", json!({})).unwrap(),
            json!({"paths": ["attachments/shot.png"], "unreadable": []})
        );
    }

    #[test]
    fn should_announce_a_reindex_as_a_change_to_the_whole_library() {
        let directory = tempfile::tempdir().unwrap();
        fs::write(directory.path().join("a.md"), "# A").unwrap();
        let contract = builder::<tauri::test::MockRuntime>();
        let app = tauri::test::mock_builder()
            .manage(AppState {
                library: crate::library::LibraryOwner::new(
                    Library::open(directory.path(), &directory.path().join(".index")).unwrap(),
                    |_| {},
                ),
                watcher: Mutex::new(None),
                quit: QuitHandshake::default(),
            })
            .invoke_handler(contract.invoke_handler())
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        contract.mount_events(&app).unwrap();
        let window = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap();
        let (sender, changes) = mpsc::channel();
        let listener = app.listen("notes-changed", move |event| {
            sender
                .send(serde_json::from_str::<Value>(event.payload()).unwrap())
                .unwrap();
        });

        assert_eq!(
            invoke(&window, "reindex_all", json!({})).unwrap(),
            json!(["a.md"])
        );
        assert_eq!(
            changes
                .recv_timeout(std::time::Duration::from_secs(5))
                .unwrap(),
            json!({"paths": []})
        );
        app.unlisten(listener);
    }

    #[test]
    fn should_commit_notes_and_emit_serialized_changes_after_releasing_the_lock() {
        let directory = tempfile::tempdir().unwrap();
        let contract = builder::<tauri::test::MockRuntime>();
        let app = tauri::test::mock_builder()
            .manage(AppState {
                library: crate::library::LibraryOwner::new(
                    Library::open(directory.path(), &directory.path().join(".index")).unwrap(),
                    |_| {},
                ),
                watcher: Mutex::new(None),
                quit: QuitHandshake::default(),
            })
            .invoke_handler(contract.invoke_handler())
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        contract.mount_events(&app).unwrap();
        let window = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap();
        let (sender, changes) = mpsc::channel();
        let handle = app.handle().clone();
        let listener = app.listen("notes-changed", move |event| {
            let available = handle.state::<AppState>().library.try_read().is_some();
            sender
                .send((
                    serde_json::from_str::<Value>(event.payload()).unwrap(),
                    available,
                ))
                .unwrap();
        });

        let receipt = invoke(
            &window,
            "create_note",
            json!({"options": {"name": {"kind": "filename", "value": "a"}, "content": "# first\nbody"}}),
        )
        .unwrap();
        assert_eq!(receipt["path"], "a.md");
        assert!(receipt["updatedAt"].as_i64().unwrap() > 0);
        let revision = receipt["revision"].as_str().unwrap();
        assert_eq!(revision.len(), 64);
        assert!(revision
            .chars()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()));
        assert_eq!(
            fs::read_to_string(directory.path().join("a.md")).unwrap(),
            "# first\nbody"
        );
        assert_eq!(
            invoke(&window, "read_note", json!({"path": "a.md"})).unwrap(),
            json!({
                "content": "# first\nbody", "updatedAt": receipt["updatedAt"],
                "revision": revision
            })
        );
        assert_eq!(changes.recv().unwrap(), (json!({"paths": ["a.md"]}), true));
        let notes = invoke(&window, "list_notes", json!({"filters": {}})).unwrap();
        assert_eq!(notes.as_array().unwrap().len(), 1);
        assert_eq!(notes[0]["path"], "a.md");
        assert_eq!(notes[0]["title"], "first");

        let outcome = invoke(
            &window,
            "save_note",
            json!({"path": "a.md", "content": "# second", "expected": revision}),
        )
        .unwrap();
        assert_eq!(outcome["kind"], "committed");
        let saved = &outcome["receipt"];
        assert_eq!(saved["path"], "a.md");
        assert_ne!(saved["revision"], receipt["revision"]);
        assert_eq!(changes.recv().unwrap(), (json!({"paths": ["a.md"]}), true));
        let moved = invoke(
            &window,
            "move_note",
            json!({"path": "a.md", "folder": "ideas"}),
        )
        .unwrap();
        assert_eq!(moved["path"], "ideas/a.md");
        assert_eq!(moved["file"]["revision"], saved["revision"]);
        assert_eq!(
            changes.recv().unwrap(),
            (json!({"paths": ["a.md", "ideas/a.md"]}), true)
        );
        assert!(!directory.path().join("a.md").exists());
        assert_eq!(
            fs::read_to_string(directory.path().join("ideas/a.md")).unwrap(),
            "# second"
        );
        let moved_notes = invoke(&window, "list_notes", json!({"filters": {}})).unwrap();
        assert_eq!(moved_notes.as_array().unwrap().len(), 1);
        assert_eq!(moved_notes[0]["path"], "ideas/a.md");
        assert_eq!(moved_notes[0]["title"], "second");
        assert_eq!(
            invoke(&window, "delete_note", json!({"path": "ideas/a.md"})).unwrap(),
            json!({"path": "ideas/a.md", "warnings": []})
        );
        assert_eq!(
            changes.recv().unwrap(),
            (json!({"paths": ["ideas/a.md"]}), true)
        );
        assert!(!directory.path().join("ideas/a.md").exists());
        assert_eq!(
            invoke(&window, "list_notes", json!({"filters": {}})).unwrap(),
            json!([])
        );
        app.unlisten(listener);

        let capture = invoke(
            &window,
            "create_note",
            json!({"options": {
                "content": "- [ ] buy **milk**"
            }}),
        )
        .unwrap();
        assert_eq!(capture["path"], "buy-milk.md");
        assert_eq!(
            capture["hostPath"],
            json!(notras_core::canonicalize(directory.path())
                .unwrap()
                .join("buy-milk.md"))
        );
        let collision = invoke(
            &window,
            "create_note",
            json!({"options": {
                "content": "buy milk"
            }}),
        )
        .unwrap();
        assert_eq!(collision["path"], "buy-milk-2.md");
        let renamed = invoke(
            &window,
            "save_note",
            json!({
                "path": capture["path"], "content": "buy oat milk", "expected": capture["revision"],
                "name": {"kind": "content"}
            }),
        )
        .unwrap();
        assert_eq!(renamed["receipt"]["path"], "buy-oat-milk.md");
        assert_eq!(
            fs::read_to_string(directory.path().join("buy-oat-milk.md")).unwrap(),
            "buy oat milk"
        );
    }

    #[test]
    fn should_report_committed_capture_warnings_after_unlocking_and_recover_reads() {
        let directory = tempfile::tempdir().unwrap();
        let library = Library::open(directory.path(), &directory.path().join(".index")).unwrap();
        let conn = rusqlite::Connection::open(library.index_path()).unwrap();
        conn.execute_batch("CREATE TRIGGER refuse_insert BEFORE INSERT ON note BEGIN SELECT RAISE(FAIL, 'index unavailable'); END;").unwrap();
        let contract = builder::<tauri::test::MockRuntime>();
        let app = tauri::test::mock_builder()
            .manage(AppState {
                library: crate::library::LibraryOwner::new(library, |_| {}),
                watcher: Mutex::new(None),
                quit: QuitHandshake::default(),
            })
            .invoke_handler(contract.invoke_handler())
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        contract.mount_events(&app).unwrap();
        let capture = tauri::WebviewWindowBuilder::new(&app, "capture", Default::default())
            .build()
            .unwrap();
        let (sender, warnings) = mpsc::channel();
        let handle = app.handle().clone();
        app.listen("mutation-warnings", move |event| {
            sender
                .send((
                    serde_json::from_str::<Value>(event.payload()).unwrap(),
                    handle.state::<AppState>().library.try_read().is_some(),
                ))
                .unwrap();
        });
        let receipt = invoke(
            &capture,
            "create_note",
            json!({"options": {"content": "a captured thought"}}),
        )
        .unwrap();
        let (event, unlocked) = warnings.recv().unwrap();
        assert!(unlocked);
        assert_eq!(event["warnings"], receipt["warnings"]);
        assert_eq!(receipt["warnings"][0]["kind"], "index");
        assert_eq!(receipt["path"], "a-captured-thought.md");
        assert_eq!(
            invoke(&capture, "read_note", json!({"path": receipt["path"]})).unwrap()["content"],
            "a captured thought"
        );
        assert!(invoke(&capture, "list_notes", json!({"filters": {}})).is_err());
        conn.execute_batch("DROP TRIGGER refuse_insert").unwrap();
        let notes = invoke(&capture, "list_notes", json!({"filters": {}})).unwrap();
        assert_eq!(notes.as_array().unwrap().len(), 1);
        assert_eq!(notes[0]["path"], "a-captured-thought.md");
    }

    #[test]
    fn should_reject_invalid_arguments_and_preserve_existing_files_on_expected_failures() {
        let directory = tempfile::tempdir().unwrap();
        fs::write(directory.path().join("kept.md"), "original").unwrap();
        let contract = builder::<tauri::test::MockRuntime>();
        let app = tauri::test::mock_builder()
            .manage(AppState {
                library: crate::library::LibraryOwner::new(
                    Library::open(directory.path(), &directory.path().join(".index")).unwrap(),
                    |_| {},
                ),
                watcher: Mutex::new(None),
                quit: QuitHandshake::default(),
            })
            .invoke_handler(contract.invoke_handler())
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        contract.mount_events(&app).unwrap();
        let window = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap();
        let (sender, changes) = mpsc::channel();
        app.listen("notes-changed", move |event| {
            sender.send(event.payload().to_owned()).unwrap();
        });

        assert_eq!(
            invoke(&window, "read_note", json!({"path": "missing.md"})).unwrap_err(),
            json!({
                "kind": "not-found", "message": "No such file"
            })
        );
        assert_eq!(
            invoke(&window, "read_note", json!({"path": "../outside.md"})).unwrap_err(),
            json!({
                "kind": "failed", "message": "Invalid note path: ../outside.md"
            })
        );
        let failure = invoke(
            &window,
            "save_note",
            json!({"path": "new.md", "create": true, "expected": ""}),
        )
        .unwrap_err();
        assert!(failure.as_str().unwrap().contains("content"));
        assert!(!directory.path().join("new.md").exists());
        assert_eq!(
            fs::read_to_string(directory.path().join("kept.md")).unwrap(),
            "original"
        );
        assert!(changes.try_recv().is_err());
    }

    #[test]
    fn should_decode_camel_case_attachment_arguments() {
        let directory = tempfile::tempdir().unwrap();
        let contract = builder::<tauri::test::MockRuntime>();
        let app = tauri::test::mock_builder()
            .manage(AppState {
                library: crate::library::LibraryOwner::new(
                    Library::open(directory.path(), &directory.path().join(".index")).unwrap(),
                    |_| {},
                ),
                watcher: Mutex::new(None),
                quit: QuitHandshake::default(),
            })
            .invoke_handler(contract.invoke_handler())
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        contract.mount_events(&app).unwrap();
        let window = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap();

        let attachment = invoke(
            &window,
            "attach_image",
            json!({"base64Data": "iVBORw0KGgo="}),
        )
        .unwrap();
        assert_eq!(
            fs::read(directory.path().join(attachment.as_str().unwrap())).unwrap(),
            b"\x89PNG\r\n\x1a\n"
        );
    }

    #[test]
    fn should_keep_concurrent_library_switches_and_the_watcher_on_the_same_directory() {
        let directory = tempfile::tempdir().unwrap();
        // The store keeps the selected string while get_notes_dir returns the
        // resolved root, so the equality below needs a root that resolves to itself.
        let root = notras_core::canonicalize(directory.path()).unwrap();
        let initial = root.join("initial");
        let first = root.join("first");
        let second = root.join("second");
        fs::create_dir_all(&initial).unwrap();
        let contract = builder::<tauri::test::MockRuntime>();
        let mut context = tauri::test::mock_context(tauri::test::noop_assets());
        // The absolute identifier keeps the mock app cache inside the test directory.
        context.config_mut().identifier =
            directory.path().join("settings").to_string_lossy().into();
        let app = tauri::test::mock_builder()
            .manage(
                crate::settings::Settings::load(directory.path().join("settings/settings.json"))
                    .unwrap(),
            )
            .manage(AppState {
                library: crate::library::LibraryOwner::new(
                    Library::open(&initial, &directory.path().join(".index")).unwrap(),
                    |_| {},
                ),
                watcher: Mutex::new(None),
                quit: QuitHandshake::default(),
            })
            .manage(watcher::WatchFailure::default())
            .invoke_handler(contract.invoke_handler())
            .build(context)
            .unwrap();
        contract.mount_events(&app).unwrap();
        let window = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap();
        let other_window = window.clone();
        let other_path = second.clone();
        let pending = std::thread::spawn(move || {
            invoke(&other_window, "set_notes_dir", json!({"path": other_path})).unwrap();
        });
        invoke(&window, "set_notes_dir", json!({"path": first})).unwrap();
        pending.join().unwrap();

        let active = invoke(&window, "get_notes_dir", json!({})).unwrap();
        let settings: Value = serde_json::from_slice(
            &fs::read(directory.path().join("settings/settings.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(settings["notesDir"], active);
        assert!(active == json!(first) || active == json!(second));
        let (sender, changes) = mpsc::channel();
        app.listen("notes-changed", move |event| {
            sender
                .send(serde_json::from_str::<Value>(event.payload()).unwrap())
                .unwrap();
        });
        fs::write(
            std::path::Path::new(active.as_str().unwrap()).join("external.md"),
            "# watched",
        )
        .unwrap();
        assert_eq!(
            changes
                .recv_timeout(std::time::Duration::from_secs(5))
                .unwrap(),
            json!({"paths": ["external.md"]})
        );
        let notes = invoke(&window, "list_notes", json!({"filters": {}})).unwrap();
        assert_eq!(notes.as_array().unwrap().len(), 1);
        assert_eq!(notes[0]["path"], "external.md");
        assert_eq!(notes[0]["title"], "watched");
        let same_directory = std::path::Path::new(active.as_str().unwrap()).join(".");
        let change = invoke(
            &window,
            "set_notes_dir",
            json!({"path": same_directory, "openPaths": [same_directory.join("external.md")]}),
        )
        .unwrap();
        assert_eq!(
            change,
            json!({
                "directory": active,
                "files": [{"kind": "note", "path": "external.md"}],
            })
        );
        assert_eq!(changes.try_recv().unwrap(), json!({"paths": []}));
        fs::write(
            std::path::Path::new(active.as_str().unwrap()).join("after.md"),
            "# still watched",
        )
        .unwrap();
        assert_eq!(
            changes
                .recv_timeout(std::time::Duration::from_secs(5))
                .unwrap(),
            json!({"paths": ["after.md"]})
        );
        *app.state::<AppState>().watcher() = None;
    }

    #[test]
    fn should_keep_the_active_library_when_its_new_folder_cannot_be_saved() {
        let directory = tempfile::tempdir().unwrap();
        let initial = directory.path().join("initial");
        let fresh = directory.path().join("fresh");
        let settings_path = directory.path().join("settings/settings.json");
        let settings = crate::settings::Settings::load(settings_path.clone()).unwrap();
        settings.save_notes_dir(initial.to_str().unwrap()).unwrap();
        let original = fs::read(&settings_path).unwrap();
        let contract = builder::<tauri::test::MockRuntime>();
        let mut context = tauri::test::mock_context(tauri::test::noop_assets());
        context.config_mut().identifier = directory.path().join("cache").to_string_lossy().into();
        let app = tauri::test::mock_builder()
            .manage(settings)
            .manage(AppState {
                library: crate::library::LibraryOwner::new(
                    Library::open(&initial, &directory.path().join(".index")).unwrap(),
                    |_| {},
                ),
                watcher: Mutex::new(None),
                quit: QuitHandshake::default(),
            })
            .invoke_handler(contract.invoke_handler())
            .build(context)
            .unwrap();
        contract.mount_events(&app).unwrap();
        let window = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap();
        let active = invoke(&window, "get_notes_dir", json!({})).unwrap();
        fs::remove_file(&settings_path).unwrap();
        fs::create_dir(&settings_path).unwrap();

        assert_eq!(
            invoke(&window, "set_notes_dir", json!({"path": fresh})),
            Err(json!({
                "kind": "failed", "message": if cfg!(windows) { "Permission denied" } else { "That path is a folder" }
            }))
        );
        assert_eq!(invoke(&window, "get_notes_dir", json!({})).unwrap(), active);
        fs::remove_dir(&settings_path).unwrap();
        fs::write(&settings_path, original).unwrap();
        app.state::<crate::settings::Settings>()
            .save_appearance(crate::windows::Appearance::Dark)
            .unwrap();
        assert_eq!(invoke(&window, "get_notes_dir", json!({})).unwrap(), active);
        let reloaded = crate::settings::Settings::load(settings_path).unwrap();
        let reopened = Library::open(
            &reloaded.notes_dir().unwrap().unwrap(),
            &directory.path().join("restart-index"),
        )
        .unwrap();
        assert_eq!(json!(reopened.directory().as_str()), active);
    }

    #[cfg(unix)]
    #[test]
    fn should_watch_the_resolved_root_when_the_selected_library_is_a_symlink() {
        let directory = tempfile::tempdir().unwrap();
        let real = directory.path().join("real");
        let alias = directory.path().join("alias");
        fs::create_dir(&real).unwrap();
        std::os::unix::fs::symlink(&real, &alias).unwrap();
        let library = Library::open(&alias, &directory.path().join(".index")).unwrap();
        let notes_dir = library.directory().as_std_path().to_owned();
        assert_eq!(notes_dir, notras_core::canonicalize(&real).unwrap());
        assert_ne!(notes_dir, alias);
        let contract = builder::<tauri::test::MockRuntime>();
        let app = tauri::test::mock_builder()
            .manage(AppState {
                library: crate::library::LibraryOwner::new(library, |_| {}),
                watcher: Mutex::new(None),
                quit: QuitHandshake::default(),
            })
            .invoke_handler(contract.invoke_handler())
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        contract.mount_events(&app).unwrap();
        let window = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap();
        let (sender, changes) = mpsc::channel();
        app.listen("notes-changed", move |event| {
            sender
                .send(serde_json::from_str::<Value>(event.payload()).unwrap())
                .unwrap();
        });
        *app.state::<AppState>().watcher() =
            Some(crate::watcher::start(app.handle().clone(), notes_dir.clone(), 0).unwrap());

        fs::write(alias.join("external.md"), "# through the alias").unwrap();
        assert_eq!(
            changes
                .recv_timeout(std::time::Duration::from_secs(5))
                .unwrap(),
            json!({"paths": ["external.md"]})
        );
        let notes = invoke(&window, "list_notes", json!({"filters": {}})).unwrap();
        assert_eq!(notes.as_array().unwrap().len(), 1);
        assert_eq!(notes[0]["path"], "external.md");
        assert_eq!(notes[0]["title"], "through the alias");
        let note = invoke(&window, "read_note", json!({"path": "external.md"})).unwrap();
        assert_eq!(note["content"], "# through the alias");
        assert_eq!(
            invoke(&window, "get_notes_dir", json!({})).unwrap(),
            json!(notes_dir)
        );
        assert!(changes.try_recv().is_err());
        *app.state::<AppState>().watcher() = None;
    }

    #[cfg(unix)]
    #[test]
    fn should_follow_a_switch_to_a_symlinked_library_with_the_watcher() {
        let directory = tempfile::tempdir().unwrap();
        let initial = directory.path().join("initial");
        let real = directory.path().join("real");
        let alias = directory.path().join("alias");
        fs::create_dir(&initial).unwrap();
        fs::create_dir(&real).unwrap();
        std::os::unix::fs::symlink(&real, &alias).unwrap();
        let contract = builder::<tauri::test::MockRuntime>();
        let mut context = tauri::test::mock_context(tauri::test::noop_assets());
        context.config_mut().identifier =
            directory.path().join("settings").to_string_lossy().into();
        let app = tauri::test::mock_builder()
            .manage(
                crate::settings::Settings::load(directory.path().join("settings/settings.json"))
                    .unwrap(),
            )
            .manage(AppState {
                library: crate::library::LibraryOwner::new(
                    Library::open(&initial, &directory.path().join(".index")).unwrap(),
                    |_| {},
                ),
                watcher: Mutex::new(None),
                quit: QuitHandshake::default(),
            })
            .manage(watcher::WatchFailure::default())
            .invoke_handler(contract.invoke_handler())
            .build(context)
            .unwrap();
        contract.mount_events(&app).unwrap();
        let window = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap();
        let (sender, changes) = mpsc::channel();
        app.listen("notes-changed", move |event| {
            sender
                .send(serde_json::from_str::<Value>(event.payload()).unwrap())
                .unwrap();
        });
        let initial_dir = app
            .state::<AppState>()
            .library()
            .directory()
            .as_std_path()
            .to_owned();
        *app.state::<AppState>().watcher() =
            Some(crate::watcher::start(app.handle().clone(), initial_dir, 0).unwrap());

        invoke(&window, "set_notes_dir", json!({"path": alias})).unwrap();
        assert_eq!(
            changes
                .recv_timeout(std::time::Duration::from_secs(5))
                .unwrap(),
            json!({"paths": []})
        );
        assert_eq!(
            invoke(&window, "get_notes_dir", json!({})).unwrap(),
            json!(notras_core::canonicalize(&real).unwrap())
        );
        let settings: Value = serde_json::from_slice(
            &fs::read(directory.path().join("settings/settings.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(settings["notesDir"], json!(alias));

        fs::write(initial.join("stale.md"), "# left behind").unwrap();
        fs::write(alias.join("external.md"), "# through the alias").unwrap();
        assert_eq!(
            changes
                .recv_timeout(std::time::Duration::from_secs(5))
                .unwrap(),
            json!({"paths": ["external.md"]})
        );
        assert!(changes
            .recv_timeout(std::time::Duration::from_millis(500))
            .is_err());
        let notes = invoke(&window, "list_notes", json!({"filters": {}})).unwrap();
        assert_eq!(notes.as_array().unwrap().len(), 1);
        assert_eq!(notes[0]["path"], "external.md");
        let note = invoke(&window, "read_note", json!({"path": "external.md"})).unwrap();
        assert_eq!(note["content"], "# through the alias");
        *app.state::<AppState>().watcher() = None;
    }

    #[cfg(unix)]
    #[test]
    fn should_count_paths_from_the_new_spelling_of_the_folder_already_open() {
        let directory = tempfile::tempdir().unwrap();
        let root = notras_core::canonicalize(directory.path()).unwrap();
        let real = root.join("real");
        let alias = root.join("alias");
        fs::create_dir(&real).unwrap();
        std::os::unix::fs::symlink(&real, &alias).unwrap();
        fs::write(real.join("a.md"), "# Alpha").unwrap();
        for (name, folder) in [("viareal.md", &real), ("viaalias.md", &alias)] {
            let content = format!("# Via\n`{}/a.md`", folder.display());
            fs::write(real.join(name), content).unwrap();
        }
        let contract = builder::<tauri::test::MockRuntime>();
        let mut context = tauri::test::mock_context(tauri::test::noop_assets());
        context.config_mut().identifier = root.join("settings").to_string_lossy().into();
        let app = tauri::test::mock_builder()
            .manage(crate::settings::Settings::load(root.join("settings/settings.json")).unwrap())
            .manage(AppState {
                library: crate::library::LibraryOwner::new(
                    Library::open(&real, &root.join(".index")).unwrap(),
                    |_| {},
                ),
                watcher: Mutex::new(None),
                quit: QuitHandshake::default(),
            })
            .manage(watcher::WatchFailure::default())
            .invoke_handler(contract.invoke_handler())
            .build(context)
            .unwrap();
        contract.mount_events(&app).unwrap();
        let window = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap();
        let naming = || {
            let read = invoke(&window, "read_connections", json!({"path": "a.md"})).unwrap();
            ["viaalias.md", "viareal.md"].map(|name| read.to_string().contains(name))
        };

        assert_eq!(naming(), [false, true]);
        invoke(&window, "set_notes_dir", json!({"path": alias})).unwrap();
        assert_eq!(naming(), [true, true]);
        invoke(&window, "set_notes_dir", json!({"path": real})).unwrap();
        assert_eq!(naming(), [false, true]);
        *app.state::<AppState>().watcher() = None;
    }

    #[test]
    fn should_watch_the_folder_already_open_when_it_is_chosen_again() {
        let directory = tempfile::tempdir().unwrap();
        let notes = directory.path().join("notes");
        fs::create_dir(&notes).unwrap();
        let contract = builder::<tauri::test::MockRuntime>();
        let mut context = tauri::test::mock_context(tauri::test::noop_assets());
        let settings = directory.path().join("settings");
        context.config_mut().identifier = settings.to_string_lossy().into();
        let app = tauri::test::mock_builder()
            .manage(crate::settings::Settings::load(settings.join("settings.json")).unwrap())
            .manage(AppState {
                library: crate::library::LibraryOwner::new(
                    Library::open(&notes, &directory.path().join(".index")).unwrap(),
                    |_| {},
                ),
                watcher: Mutex::new(None),
                quit: QuitHandshake::default(),
            })
            .manage(watcher::WatchFailure::default())
            .invoke_handler(contract.invoke_handler())
            .build(context)
            .unwrap();
        contract.mount_events(&app).unwrap();
        let window = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap();
        app.state::<AppState>().library.scan().unwrap();
        let (sender, changes) = mpsc::channel();
        app.listen("notes-changed", move |event| {
            sender
                .send(serde_json::from_str::<Value>(event.payload()).unwrap())
                .unwrap();
        });
        fs::write(notes.join("missed.md"), "# Missed").unwrap();
        watcher::report_failure(app.handle(), notify::Error::generic("stopped"));

        invoke(&window, "set_notes_dir", json!({"path": notes})).unwrap();

        assert_eq!(
            invoke(&window, "take_watch_failure", json!({})).unwrap(),
            Value::Null
        );

        let wait = std::time::Duration::from_secs(5);
        assert_eq!(changes.recv_timeout(wait).unwrap(), json!({"paths": []}));
        let listed = invoke(&window, "list_notes", json!({"filters": {}})).unwrap();
        assert_eq!(listed[0]["path"], "missed.md");

        fs::write(notes.join("later.md"), "# Later").unwrap();
        assert_eq!(
            changes.recv_timeout(wait).unwrap(),
            json!({"paths": ["later.md"]})
        );
        *app.state::<AppState>().watcher() = None;
    }

    #[test]
    fn should_deliver_a_search_result_once_and_reject_a_stale_library() {
        let directory = tempfile::tempdir().unwrap();
        let notes = directory.path().join("notes");
        fs::create_dir(&notes).unwrap();
        fs::write(notes.join("plan.md"), "# Plan\nThe itinerary").unwrap();
        let contract = builder();
        let mut context = tauri::generate_context!(test = true);
        let settings = directory.path().join("settings");
        context.config_mut().identifier = settings.to_string_lossy().into();
        let app = tauri::test::mock_builder()
            .manage(crate::settings::Settings::load(settings.join("settings.json")).unwrap())
            .manage(AppState {
                library: crate::library::LibraryOwner::new(
                    Library::open(&notes, &directory.path().join("index")).unwrap(),
                    |_| {},
                ),
                watcher: Mutex::new(None),
                quit: QuitHandshake::default(),
            })
            .manage(windows::PendingSearchResults::default())
            .manage(watcher::WatchFailure::default())
            .invoke_handler(contract.invoke_handler())
            .build(context)
            .unwrap();
        let main = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap();
        let search = tauri::WebviewWindowBuilder::new(&app, "search", Default::default())
            .build()
            .unwrap();
        contract.mount_events(&app).unwrap();
        assert_eq!(
            invoke(&search, "get_notes_dir", json!({})).unwrap(),
            json!(notras_core::canonicalize(&notes).unwrap())
        );
        invoke(&main, "get_appearance", json!({})).unwrap();
        assert!(invoke(&search, "get_appearance", json!({})).is_err());

        let selection = json!({
            "notes_dir": notras_core::canonicalize(&notes).unwrap(),
            "path": "plan.md",
            "snippet": "The itinerary",
            "title": "Plan"
        });

        invoke(
            &search,
            "open_search_result",
            json!({"selection": selection}),
        )
        .unwrap();
        assert_eq!(
            invoke(&main, "pending_search_results", json!({})).unwrap(),
            json!([selection])
        );
        assert_eq!(
            invoke(&main, "pending_search_results", json!({})).unwrap(),
            json!([])
        );

        invoke(
            &search,
            "open_search_result",
            json!({"selection": selection}),
        )
        .unwrap();

        let replacement = directory.path().join("replacement");
        fs::create_dir(&replacement).unwrap();
        fs::write(replacement.join("plan.md"), "# Another plan").unwrap();
        let change = invoke(
            &main,
            "set_notes_dir",
            json!({
                "path": replacement,
                "openPaths": [notes.join("plan.md"), replacement.join("plan.md")],
            }),
        )
        .unwrap();
        assert_eq!(
            change["directory"],
            json!(notras_core::canonicalize(&replacement).unwrap())
        );
        assert_eq!(
            change["files"],
            json!([
                {"kind": "external", "path": notes.join("plan.md")},
                {"kind": "note", "path": "plan.md"},
            ])
        );

        assert_eq!(
            invoke(&main, "pending_search_results", json!({})).unwrap(),
            json!([selection])
        );

        let mut stale = selection;
        stale["notes_dir"] = json!(directory.path());
        assert!(invoke(&search, "open_search_result", json!({"selection": stale})).is_err());
        assert_eq!(
            invoke(&main, "pending_search_results", json!({})).unwrap(),
            json!([])
        );
        *app.state::<AppState>().watcher() = None;
    }

    #[test]
    fn should_read_the_opening_note_only_in_its_selected_library() {
        let directory = tempfile::tempdir().unwrap();
        let old = directory.path().join("old");
        let current = directory.path().join("current");
        fs::create_dir(&old).unwrap();
        fs::create_dir(&current).unwrap();
        fs::write(old.join("plan.md"), "Old library note").unwrap();
        fs::write(current.join("plan.md"), "New library note").unwrap();

        let contract = builder::<tauri::test::MockRuntime>();
        let app = tauri::test::mock_builder()
            .manage(AppState {
                library: crate::library::LibraryOwner::new(
                    Library::open(&current, &directory.path().join("index")).unwrap(),
                    |_| {},
                ),
                watcher: Mutex::new(None),
                quit: QuitHandshake::default(),
            })
            .invoke_handler(contract.invoke_handler())
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        let main = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap();

        let rejected = invoke(
            &main,
            "read_note",
            json!({
                "path": "plan.md",
                "expectedNotesDir": notras_core::canonicalize(&old).unwrap(),
            }),
        )
        .unwrap_err();
        assert_eq!(rejected["message"], "The notes folder changed.");
        let note = invoke(
            &main,
            "read_note",
            json!({
                "path": "plan.md",
                "expectedNotesDir": notras_core::canonicalize(&current).unwrap(),
            }),
        )
        .unwrap();
        assert_eq!(note["content"], "New library note");
    }

    #[test]
    fn should_finish_quitting_when_search_has_no_buffers_to_flush() {
        let directory = tempfile::tempdir().unwrap();
        let contract = builder::<tauri::test::MockRuntime>();
        let app = tauri::test::mock_builder()
            .manage(AppState {
                library: crate::library::LibraryOwner::new(
                    Library::open(directory.path(), &directory.path().join("index")).unwrap(),
                    |_| {},
                ),
                watcher: Mutex::new(None),
                quit: QuitHandshake::default(),
            })
            .invoke_handler(contract.invoke_handler())
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        contract.mount_events(&app).unwrap();
        for label in ["main", "capture", "search"] {
            tauri::WebviewWindowBuilder::new(&app, label, Default::default())
                .build()
                .unwrap();
        }

        crate::begin_quit(app.handle(), Ending::Exit);

        let state = app.state::<AppState>();
        assert_eq!(state.quit.answer("main"), None);
        assert_eq!(state.quit.answer("capture"), Some(Ending::Exit));
    }

    #[test]
    fn should_deliver_saved_jots_once_after_the_main_window_starts() {
        let contract = builder::<tauri::test::MockRuntime>();
        let app = tauri::test::mock_builder()
            .manage(windows::PendingJots::default())
            .invoke_handler(contract.invoke_handler())
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        contract.mount_events(&app).unwrap();
        let capture = tauri::WebviewWindowBuilder::new(&app, "capture", Default::default())
            .build()
            .unwrap();
        let first = json!({"caret": 7, "hostPath": "/notes/first.md"});
        let second = json!({"caret": 3, "hostPath": "/elsewhere/second.md"});

        invoke(&capture, "continue_jot", json!({"jot": first})).unwrap();
        invoke(&capture, "continue_jot", json!({"jot": null})).unwrap();
        invoke(&capture, "continue_jot", json!({"jot": second})).unwrap();
        assert!(invoke(&capture, "take_pending_jots", json!({})).is_err());

        let main = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap();
        assert_eq!(
            invoke(&main, "take_pending_jots", json!({})).unwrap(),
            json!([first, second])
        );
        assert_eq!(
            invoke(&main, "take_pending_jots", json!({})).unwrap(),
            json!([])
        );

        let (sender, signal) = mpsc::channel();
        main.as_ref()
            .window()
            .listen("jot-queued", move |_| sender.send(()).unwrap());
        invoke(&capture, "continue_jot", json!({"jot": null})).unwrap();
        assert!(signal.try_recv().is_err());

        let live = json!({"caret": 1, "hostPath": "/notes/live.md"});
        invoke(&capture, "continue_jot", json!({"jot": live})).unwrap();

        assert_eq!(signal.try_iter().count(), 1);
        assert_eq!(
            invoke(&main, "take_pending_jots", json!({})).unwrap(),
            json!([live])
        );
    }

    #[test]
    fn should_give_a_watch_failure_once_and_only_to_the_main_window() {
        let directory = tempfile::tempdir().unwrap();
        let contract = builder::<tauri::test::MockRuntime>();
        let mut context = tauri::generate_context!(test = true);
        context.config_mut().identifier =
            directory.path().join("settings").to_string_lossy().into();
        let app = tauri::test::mock_builder()
            .manage(watcher::WatchFailure::default())
            .invoke_handler(contract.invoke_handler())
            .build(context)
            .unwrap();
        contract.mount_events(&app).unwrap();
        let [main, capture] = ["main", "capture"].map(|label| {
            tauri::WebviewWindowBuilder::new(&app, label, Default::default())
                .build()
                .unwrap()
        });
        watcher::report_failure(app.handle(), notify::Error::path_not_found());

        assert!(invoke(&capture, "take_watch_failure", json!({})).is_err());
        assert_eq!(
            invoke(&main, "take_watch_failure", json!({})).unwrap(),
            json!("The folder no longer exists")
        );
        assert_eq!(
            invoke(&main, "take_watch_failure", json!({})).unwrap(),
            json!(null)
        );
    }

    #[test]
    fn should_serve_index_status_through_the_production_registry() {
        let directory = tempfile::tempdir().unwrap();
        fs::write(directory.path().join("note.md"), "# Note").unwrap();
        let contract = builder::<tauri::test::MockRuntime>();
        let app = tauri::test::mock_builder()
            .invoke_handler(contract.invoke_handler())
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        contract.mount_events(&app).unwrap();
        let status_app = app.handle().clone();
        app.manage(AppState {
            library: crate::library::LibraryOwner::new(
                Library::open(directory.path(), &directory.path().join(".index")).unwrap(),
                move |event| notes::announce(&status_app, event),
            ),
            watcher: Mutex::new(None),
            quit: QuitHandshake::default(),
        });
        let window = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap();
        let (sender, statuses) = mpsc::channel();
        app.listen("index-status", move |event| {
            sender
                .send(serde_json::from_str::<Value>(event.payload()).unwrap())
                .unwrap();
        });

        assert_eq!(
            invoke(&window, "index_status", json!({})).unwrap(),
            json!({"state": "scanning"})
        );
        let notes = invoke(&window, "list_notes", json!({"filters": {}})).unwrap();
        assert_eq!(notes.as_array().unwrap().len(), 1);
        assert_eq!(
            invoke(&window, "index_status", json!({})).unwrap(),
            json!({"state": "ready"})
        );
        assert_eq!(
            statuses.try_iter().collect::<Vec<_>>(),
            [json!({"state": "ready"})]
        );
    }

    #[test]
    fn should_report_a_conflict_without_writing_or_emitting_a_change() {
        let directory = tempfile::tempdir().unwrap();
        fs::write(directory.path().join("note.md"), "# on disk").unwrap();
        let contract = builder::<tauri::test::MockRuntime>();
        let app = tauri::test::mock_builder()
            .manage(AppState {
                library: crate::library::LibraryOwner::new(
                    Library::open(directory.path(), &directory.path().join(".index")).unwrap(),
                    |_| {},
                ),
                watcher: Mutex::new(None),
                quit: QuitHandshake::default(),
            })
            .invoke_handler(contract.invoke_handler())
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        contract.mount_events(&app).unwrap();
        let window = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap();
        let (sender, changes) = mpsc::channel();
        let _listener = app.listen("notes-changed", move |event| {
            sender.send(event.payload().to_owned()).unwrap();
        });

        let outcome = invoke(
            &window,
            "save_note",
            json!({"path": "note.md", "content": "# mine", "expected": "stale"}),
        )
        .unwrap();

        assert_eq!(outcome["kind"], "conflict");
        assert_eq!(outcome["file"]["content"], "# on disk");
        assert_eq!(outcome["file"]["revision"].as_str().unwrap().len(), 64);
        assert!(outcome["file"]["updatedAt"].as_i64().unwrap() > 0);
        assert_eq!(
            fs::read_to_string(directory.path().join("note.md")).unwrap(),
            "# on disk"
        );
        assert!(changes.try_recv().is_err());

        let outside = tempfile::tempdir().unwrap();
        fs::write(outside.path().join("ext.md"), "# outside").unwrap();
        let external_outcome = invoke(
            &window,
            "write_external",
            json!({"path": outside.path().join("ext.md"), "content": "# mine", "expected": "stale"}),
        )
        .unwrap();
        assert_eq!(external_outcome["kind"], "conflict");
        assert_eq!(external_outcome["file"]["content"], "# outside");
        assert_eq!(
            fs::read_to_string(outside.path().join("ext.md")).unwrap(),
            "# outside"
        );
    }

    #[test]
    fn should_round_trip_a_conflict_stash_under_the_app_data_dir() {
        let directory = tempfile::tempdir().unwrap();
        let contract = builder::<tauri::test::MockRuntime>();
        let mut context = tauri::test::mock_context(tauri::test::noop_assets());
        context.config_mut().identifier = directory.path().join("data").to_string_lossy().into();
        let app = tauri::test::mock_builder()
            .manage(AppState {
                library: crate::library::LibraryOwner::new(
                    Library::open(directory.path(), &directory.path().join(".index")).unwrap(),
                    |_| {},
                ),
                watcher: Mutex::new(None),
                quit: QuitHandshake::default(),
            })
            .invoke_handler(contract.invoke_handler())
            .build(context)
            .unwrap();
        contract.mount_events(&app).unwrap();
        let window = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap();
        let stash = json!({
            "base": {"content": "# Base", "revision": "abc", "updatedAt": 5},
            "ours": "# Ours"
        });

        assert_eq!(
            invoke(
                &window,
                "read_conflict",
                json!({"kind": "note", "path": "a.md"})
            )
            .unwrap(),
            Value::Null
        );
        invoke(
            &window,
            "stash_conflict",
            json!({"kind": "note", "path": "a.md", "stash": stash}),
        )
        .unwrap();
        assert_eq!(
            invoke(
                &window,
                "read_conflict",
                json!({"kind": "note", "path": "a.md"})
            )
            .unwrap(),
            stash
        );
        assert_eq!(
            invoke(
                &window,
                "read_conflict",
                json!({"kind": "external", "path": "a.md"})
            )
            .unwrap(),
            Value::Null
        );
        assert!(directory.path().join("data/conflicts").is_dir());
        invoke(
            &window,
            "clear_conflict",
            json!({"kind": "note", "path": "a.md"}),
        )
        .unwrap();
        assert_eq!(
            invoke(
                &window,
                "read_conflict",
                json!({"kind": "note", "path": "a.md"})
            )
            .unwrap(),
            Value::Null
        );
    }

    #[test]
    fn should_serve_typed_saved_queries_through_the_production_registry() {
        let directory = tempfile::tempdir().unwrap();
        fs::write(directory.path().join("atlas.md"), "# Atlas\n[[Source]]").unwrap();
        fs::create_dir(directory.path().join("inbox")).unwrap();
        fs::write(
            directory.path().join("source.md"),
            "---\ntags: [work]\n---\n# Source\nAtlas in prose",
        )
        .unwrap();
        let library = Library::open(directory.path(), &directory.path().join(".index")).unwrap();
        let mut scan = library.begin_scan(false);
        while !library.advance_scan(&mut scan).unwrap() {}
        library.finish_scan(scan).unwrap();
        let contract = builder::<tauri::test::MockRuntime>();
        let app = tauri::test::mock_builder()
            .manage(AppState {
                library: crate::library::LibraryOwner::new(library, |_| {}),
                watcher: Mutex::new(None),
                quit: QuitHandshake::default(),
            })
            .invoke_handler(contract.invoke_handler())
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        let window = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap();
        let listed = invoke(&window, "list_notes", json!({"filters":{"tag":"work"}})).unwrap();
        assert_eq!(listed[0]["path"], "source.md");
        assert!(listed[0]["updatedAt"].as_i64().unwrap() > 0);
        assert_eq!(
            invoke(&window, "list_tags", json!({})).unwrap(),
            json!([{"tag":"work","count":1}])
        );
        assert_eq!(
            invoke(&window, "list_folders", json!({})).unwrap(),
            json!(["inbox"])
        );
        let result = invoke(&window, "search_notes", json!({"search":{"query":"", "incomplete":false,"filters":[{"kind":"to","value":"atlas.md"}]}})).unwrap();
        assert_eq!(result[0]["path"], "source.md");
        let graph = invoke(&window, "read_connections", json!({"path":"atlas.md"})).unwrap();
        assert_eq!(
            graph["connections"],
            json!([
                {
                    "from": "atlas.md",
                    "kind": "link",
                    "lines": [{"at":0,"context":"Source","line":2}],
                    "to": "source.md"
                },
                {
                    "from": "source.md",
                    "kind": "mention",
                    "lines": [{"at":0,"context":"Atlas in prose","line":5}],
                    "to": "atlas.md"
                }
            ])
        );
        assert_eq!(graph["notes"].as_array().unwrap().len(), 2);
        assert_eq!(graph["missing"], json!([]));
        assert!(invoke(&window, "list_notes", json!({"filters":{"limit":-1}})).is_err());
        assert_eq!(
            fs::read_to_string(directory.path().join("atlas.md")).unwrap(),
            "# Atlas\n[[Source]]"
        );
    }

    #[test]
    fn should_save_the_appearance_and_refuse_one_it_does_not_know() {
        let directory = tempfile::tempdir().unwrap();
        let contract = builder::<tauri::test::MockRuntime>();
        let mut context = tauri::test::mock_context(tauri::test::noop_assets());
        context.config_mut().identifier =
            directory.path().join("settings").to_string_lossy().into();
        let app = tauri::test::mock_builder()
            .manage(
                crate::settings::Settings::load(directory.path().join("settings/settings.json"))
                    .unwrap(),
            )
            .invoke_handler(contract.invoke_handler())
            .build(context)
            .unwrap();
        let window = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap();
        let settings = directory.path().join("settings/settings.json");

        let store = app.state::<crate::settings::Settings>();

        assert_eq!(
            invoke(&window, "get_appearance", json!({})),
            Ok(json!("auto"))
        );
        // The mock runtime cannot paint a theme, so the save is driven below the command.
        store
            .save_appearance(crate::windows::Appearance::Light)
            .unwrap();
        let saved: Value = serde_json::from_slice(&fs::read(&settings).unwrap()).unwrap();
        assert_eq!(saved["appearance"], "light");
        assert_eq!(
            invoke(&window, "get_appearance", json!({})),
            Ok(json!("light"))
        );

        assert!(invoke(&window, "set_appearance", json!({"appearance": "sepia"})).is_err());
        let unchanged: Value = serde_json::from_slice(&fs::read(&settings).unwrap()).unwrap();
        assert_eq!(unchanged["appearance"], "light");

        fs::write(&settings, br#"{"appearance":"sepia"}"#).unwrap();
        let error = crate::settings::Settings::load(settings).err().unwrap();
        assert_eq!(
            serde_json::to_value(error).unwrap(),
            json!({
                "kind": "failed",
                "message": "The saved appearance \"sepia\" is not auto, light or dark"
            })
        );
    }

    #[test]
    fn should_save_changed_shortcuts_and_refuse_ones_that_could_not_fire_alone() {
        let directory = tempfile::tempdir().unwrap();
        let contract = builder::<tauri::test::MockRuntime>();
        let mut context = tauri::test::mock_context(tauri::test::noop_assets());
        context.config_mut().identifier =
            directory.path().join("settings").to_string_lossy().into();
        let app = tauri::test::mock_builder()
            .manage(
                crate::settings::Settings::load(directory.path().join("settings/settings.json"))
                    .unwrap(),
            )
            .invoke_handler(contract.invoke_handler())
            .build(context)
            .unwrap();
        contract.mount_events(&app).unwrap();
        let window = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap();
        let settings = directory.path().join("settings/settings.json");
        let (sender, announced) = mpsc::channel();
        app.listen("setting-changed", move |event| {
            sender
                .send(serde_json::from_str::<Value>(event.payload()).unwrap())
                .unwrap();
        });

        assert_eq!(invoke(&window, "get_shortcuts", json!({})), Ok(json!({})));

        let changed = json!({"close tab": "Mod+Shift+K", "new note": "Mod+Alt+N"});
        assert_eq!(
            invoke(&window, "set_shortcuts", json!({ "shortcuts": changed })),
            Ok(Value::Null)
        );
        assert_eq!(
            announced
                .recv_timeout(std::time::Duration::from_secs(5))
                .unwrap(),
            json!({"key": "shortcuts"})
        );
        let saved: Value = serde_json::from_slice(&fs::read(&settings).unwrap()).unwrap();
        assert_eq!(saved["shortcuts"], changed);
        assert_eq!(
            invoke(&window, "get_shortcuts", json!({})),
            Ok(changed.clone())
        );

        for refused in [
            json!({"close tab": "K"}),
            json!({"close tab": "Shift+K"}),
            json!({"close everything": "Mod+K"}),
            json!({"close tab": "Mod+K", "new note": "Mod+K"}),
        ] {
            assert!(
                invoke(&window, "set_shortcuts", json!({ "shortcuts": refused })).is_err(),
                "{refused}"
            );
        }
        assert_eq!(
            invoke(
                &window,
                "set_shortcuts",
                json!({ "shortcuts": {"quick capture": "Mod+é"} })
            ),
            Err(json!({"kind": "failed", "message": "é cannot work from other apps"}))
        );
        assert_eq!(
            invoke(
                &window,
                "set_shortcuts",
                json!({ "shortcuts": {"quick capture": "Mod+K", "close tab": "Mod+K"} })
            ),
            Err(json!({"kind": "failed", "message": "The shortcuts give Mod+K to two actions"}))
        );
        #[cfg(target_os = "macos")]
        assert_eq!(
            invoke(
                &window,
                "set_shortcuts",
                json!({ "shortcuts": {"quick capture": "Alt+K"} })
            ),
            Err(json!({"kind": "failed", "message": "Alt+K needs ⌘ or Control"}))
        );
        let unchanged: Value = serde_json::from_slice(&fs::read(&settings).unwrap()).unwrap();
        assert_eq!(unchanged["shortcuts"], changed);

        fs::write(&settings, br#"{"shortcuts":{"close tab":"K"}}"#).unwrap();
        let unparsed = crate::settings::Settings::load(settings.clone())
            .err()
            .unwrap();
        assert_eq!(
            serde_json::to_value(unparsed).unwrap(),
            json!({"kind": "failed", "message": "The saved shortcuts are invalid"})
        );

        fs::write(
            &settings,
            br#"{"shortcuts":{"close tab":"Mod+K","new note":"Mod+K"}}"#,
        )
        .unwrap();
        let shared = crate::settings::Settings::load(settings).err().unwrap();
        assert_eq!(
            serde_json::to_value(shared).unwrap(),
            json!({"kind": "failed", "message": "The shortcuts give Mod+K to two actions"})
        );
    }

    #[test]
    fn should_save_the_theme_and_refuse_one_it_does_not_know() {
        let directory = tempfile::tempdir().unwrap();
        let contract = builder::<tauri::test::MockRuntime>();
        let mut context = tauri::test::mock_context(tauri::test::noop_assets());
        context.config_mut().identifier =
            directory.path().join("settings").to_string_lossy().into();
        let app = tauri::test::mock_builder()
            .manage(
                crate::settings::Settings::load(directory.path().join("settings/settings.json"))
                    .unwrap(),
            )
            .invoke_handler(contract.invoke_handler())
            .build(context)
            .unwrap();
        let window = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap();
        let settings = directory.path().join("settings/settings.json");

        let store = app.state::<crate::settings::Settings>();

        assert_eq!(
            invoke(&window, "get_theme", json!({})),
            Ok(json!("default"))
        );
        // The mock runtime cannot paint a theme, so the save is driven below the command.
        store.save_theme(crate::windows::Theme::Catppuccin).unwrap();
        let saved: Value = serde_json::from_slice(&fs::read(&settings).unwrap()).unwrap();
        assert_eq!(saved["theme"], "catppuccin");
        assert_eq!(
            invoke(&window, "get_theme", json!({})),
            Ok(json!("catppuccin"))
        );

        assert!(invoke(&window, "set_theme", json!({"theme": "monokai"})).is_err());
        let unchanged: Value = serde_json::from_slice(&fs::read(&settings).unwrap()).unwrap();
        assert_eq!(unchanged["theme"], "catppuccin");

        fs::write(&settings, br#"{"theme":"monokai"}"#).unwrap();
        let error = crate::settings::Settings::load(settings).err().unwrap();
        assert_eq!(
            serde_json::to_value(error).unwrap(),
            json!({
                "kind": "failed",
                "message": "The saved theme \"monokai\" is not a theme notras has"
            })
        );
    }

    #[test]
    fn should_keep_the_saved_theme_when_a_change_cannot_be_written() {
        let directory = tempfile::tempdir().unwrap();
        let contract = builder::<tauri::test::MockRuntime>();
        let mut context = tauri::test::mock_context(tauri::test::noop_assets());
        context.config_mut().identifier =
            directory.path().join("settings").to_string_lossy().into();
        let app = tauri::test::mock_builder()
            .manage(
                crate::settings::Settings::load(directory.path().join("settings/settings.json"))
                    .unwrap(),
            )
            .invoke_handler(contract.invoke_handler())
            .build(context)
            .unwrap();
        let window = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap();
        let store = app.state::<crate::settings::Settings>();
        let settings = directory.path().join("settings/settings.json");
        store.save_theme(crate::windows::Theme::Catppuccin).unwrap();
        fs::remove_file(&settings).unwrap();
        fs::create_dir(&settings).unwrap();

        assert_eq!(
            invoke(&window, "set_theme", json!({"theme": "default"})),
            Err(json!({
                "kind": "failed", "message": if cfg!(windows) { "Permission denied" } else { "That path is a folder" }
            }))
        );
        assert_eq!(
            invoke(&window, "get_theme", json!({})),
            Ok(json!("catppuccin"))
        );

        fs::remove_dir(&settings).unwrap();
        store.save_notes_dir("/notes").unwrap();
        let saved: Value = serde_json::from_slice(&fs::read(&settings).unwrap()).unwrap();
        assert_eq!(saved["theme"], "catppuccin");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn should_keep_the_saved_appearance_when_a_change_cannot_be_written() {
        let directory = tempfile::tempdir().unwrap();
        let contract = builder::<tauri::test::MockRuntime>();
        let mut context = tauri::test::mock_context(tauri::test::noop_assets());
        context.config_mut().identifier =
            directory.path().join("settings").to_string_lossy().into();
        let app = tauri::test::mock_builder()
            .manage(
                crate::settings::Settings::load(directory.path().join("settings/settings.json"))
                    .unwrap(),
            )
            .invoke_handler(contract.invoke_handler())
            .build(context)
            .unwrap();
        let window = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap();
        let store = app.state::<crate::settings::Settings>();
        let settings = directory.path().join("settings/settings.json");
        store
            .save_appearance(crate::windows::Appearance::Light)
            .unwrap();
        fs::remove_file(&settings).unwrap();
        fs::create_dir(&settings).unwrap();

        assert_eq!(
            invoke(&window, "set_appearance", json!({"appearance": "dark"})),
            Err(json!({"kind": "failed", "message": "That path is a folder"}))
        );
        assert_eq!(
            invoke(&window, "get_appearance", json!({})),
            Ok(json!("light"))
        );

        fs::remove_dir(&settings).unwrap();
        store.save_notes_dir("/notes").unwrap();
        let saved: Value = serde_json::from_slice(&fs::read(&settings).unwrap()).unwrap();
        assert_eq!(saved["appearance"], "light");
    }

    #[cfg(not(target_os = "macos"))]
    #[test]
    fn should_refuse_to_change_the_appearance_away_from_macos() {
        let directory = tempfile::tempdir().unwrap();
        let contract = builder::<tauri::test::MockRuntime>();
        let mut context = tauri::test::mock_context(tauri::test::noop_assets());
        context.config_mut().identifier =
            directory.path().join("settings").to_string_lossy().into();
        let app = tauri::test::mock_builder()
            .manage(
                crate::settings::Settings::load(directory.path().join("settings/settings.json"))
                    .unwrap(),
            )
            .invoke_handler(contract.invoke_handler())
            .build(context)
            .unwrap();
        let window = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap();

        assert_eq!(
            invoke(&window, "set_appearance", json!({"appearance": "dark"})),
            Err(json!({
                "kind": "failed",
                "message": "Changing the appearance is only available on macOS"
            }))
        );
        assert_eq!(
            invoke(&window, "get_appearance", json!({})),
            Ok(json!("auto"))
        );
    }

    #[test]
    fn should_export_the_native_contract() {
        let directory = tempfile::tempdir().unwrap();
        let path = std::env::var_os("NOTRAS_BINDINGS_PATH")
            .map(std::path::PathBuf::from)
            .unwrap_or_else(|| directory.path().join("bindings.ts"));
        let contract = builder::<tauri::test::MockRuntime>();
        contract
            .export(specta_typescript::Typescript::default(), &path)
            .unwrap();
        assert!(!std::fs::read_to_string(path).unwrap().is_empty());
    }
}
