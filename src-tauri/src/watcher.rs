use std::path::PathBuf;
use std::time::Duration;

use notify::{RecommendedWatcher, RecursiveMode};
use notify_debouncer_full::{
    new_debouncer, DebounceEventResult, DebouncedEvent, Debouncer, RecommendedCache,
};
use tauri::{AppHandle, Manager, Runtime};

use crate::notes;
use crate::state::AppState;

pub type NotesWatcher = Debouncer<RecommendedWatcher, RecommendedCache>;

/// Watch the notes directory for external writers (editors, git, AI agents).
/// Our own note writes are indexed synchronously by the commands; the mtime skip
/// in `index_note` keeps those from echoing back out as change events. An image
/// has no row to skip on, so one is reported whoever wrote it.
pub fn start<R: Runtime>(
    app: AppHandle<R>,
    notes_dir: PathBuf,
    generation: u64,
) -> Result<NotesWatcher, notify::Error> {
    let handler_app = app.clone();
    let debouncer = new_debouncer(
        Duration::from_millis(300),
        None,
        move |result: DebounceEventResult| match result {
            Ok(events) => handle(&handler_app, generation, &events),
            Err(errors) => {
                for error in errors {
                    log::error!("watching the notes dir failed: {error}");
                }
            }
        },
    );

    let mut debouncer = debouncer?;
    debouncer.watch(&notes_dir, RecursiveMode::Recursive)?;

    Ok(debouncer)
}

fn handle<R: Runtime>(app: &AppHandle<R>, generation: u64, events: &[DebouncedEvent]) {
    let state = app.state::<AppState>();
    let result = state.library.observe(
        generation,
        events
            .iter()
            .flat_map(|event| event.paths.iter().cloned())
            .collect(),
    );
    let paths = match result {
        Ok(changed) if changed.paths.is_empty() => return,
        Ok(changed) => changed.paths,
        Err(error) => {
            if !state.library.closing() {
                log::error!("could not reconcile observed paths: {error}");
            }
            return;
        }
    };
    notes::emit_changed(app, generation, paths);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bindings::NotesChanged;
    use crate::library::LibraryOwner;
    use crate::state::QuitHandshake;
    use notras_core::Library;
    use std::fs;
    use std::sync::{mpsc, Mutex};
    use std::time::Instant;
    use tauri::Listener;

    #[test]
    fn should_emit_changes_only_after_successful_observations() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("note.md");
        fs::write(&path, [0xff]).unwrap();
        let contract = crate::bindings::builder::<tauri::test::MockRuntime>();
        let app = tauri::test::mock_builder()
            .manage(AppState {
                library: LibraryOwner::new(
                    Library::open(directory.path(), &directory.path().join(".index")).unwrap(),
                    |_| {},
                ),
                watcher: Mutex::new(None),
                pending_open: Mutex::new(Vec::new()),
                quit: QuitHandshake::default(),
            })
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        contract.mount_events(&app).unwrap();
        let (sender, events) = mpsc::channel();
        app.listen("notes-changed", move |event| {
            sender.send(event.payload().to_owned()).unwrap();
        });
        let changed = DebouncedEvent::new(
            notify::Event::new(notify::EventKind::Modify(notify::event::ModifyKind::Any))
                .add_path(path.clone()),
            Instant::now(),
        );

        handle(app.handle(), 0, std::slice::from_ref(&changed));

        assert!(events.try_recv().is_err());

        fs::write(&path, "# Repaired").unwrap();
        handle(app.handle(), 0, std::slice::from_ref(&changed));
        let event: NotesChanged = serde_json::from_str(&events.try_recv().unwrap()).unwrap();
        assert_eq!(event.paths, ["note.md"]);

        handle(app.handle(), 0, &[changed]);
        assert!(events.try_recv().is_err());
    }
}
