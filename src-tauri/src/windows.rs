use std::sync::Mutex;

use notras_core::CommandError;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, Runtime, State, WebviewWindow};
use tauri_specta::Event as _;

use crate::bindings::{JotContinued, JotQueued, SearchResultQueued, SettingChanged, SettingKey};
use crate::settings::Settings;
use crate::state::AppState;

/// The scheme the app paints in. `Auto` follows the system.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum Appearance {
    Auto,
    Light,
    Dark,
}

#[cfg(target_os = "macos")]
impl Appearance {
    /// The theme to force on the app, or `None` to follow the system.
    pub(crate) fn theme(self) -> Option<tauri::Theme> {
        match self {
            Self::Auto => None,
            Self::Light => Some(tauri::Theme::Light),
            Self::Dark => Some(tauri::Theme::Dark),
        }
    }
}

/// The palette the app paints with. Each theme has a dark and a light scheme,
/// and the appearance picks between them.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize, specta::Type)]
#[serde(rename_all = "kebab-case")]
pub enum Theme {
    Default,
    Ayu,
    Catppuccin,
    Dracula,
    Everforest,
    Flexoki,
    Github,
    Gruvbox,
    Nord,
    One,
    RosePine,
    Solarized,
    TokyoNight,
}

impl Theme {
    /// A script that marks the document with this theme. WebView2 can run a
    /// creation script before the parser has made `<html>`, so the script
    /// waits for the element when it is not there yet.
    pub(crate) fn script(self) -> String {
        let name = serde_json::to_string(&self).expect("a theme serializes to its name");
        format!(
            r#"(() => {{
  const apply = () => {{ document.documentElement.dataset.theme = {name}; }};
  if (document.documentElement) {{ apply(); return; }}
  new MutationObserver((_, observer) => {{
    if (document.documentElement) {{ observer.disconnect(); apply(); }}
  }}).observe(document, {{ childList: true }});
}})();"#
        )
    }
}

/// Convert shell failures without giving a missing resource the meaning of a deleted note.
pub(crate) fn tauri_error(error: tauri::Error) -> CommandError {
    let reason = match &error {
        tauri::Error::Io(error) | tauri::Error::CurrentDir(error) => CommandError::io_reason(error),
        tauri::Error::UnknownPath => "The app data folder is unavailable".into(),
        tauri::Error::WindowNotFound => "The window is no longer available".into(),
        tauri::Error::WebviewNotFound => "The webview is no longer available".into(),
        // Dispatching to the runtime fails once its event loop has closed.
        tauri::Error::Runtime(_) => "The app's event loop is unavailable".into(),
        _ => {
            log::error!("unexpected shell failure: {error}");
            "An unexpected error".into()
        }
    };
    CommandError::with_source(reason, error)
}

/// Open quick capture, or focus its existing window.
#[tauri::command]
#[specta::specta]
pub fn show_capture<R: Runtime>(app: AppHandle<R>) {
    crate::open_capture(&app);
}

/// Open the settings window, or focus its existing one.
#[tauri::command]
#[specta::specta]
// Async, since a synchronous command that builds a window deadlocks on Windows.
pub async fn show_settings<R: Runtime>(app: AppHandle<R>) -> Result<(), CommandError> {
    crate::open_settings(&app)
}

pub(crate) fn announce(app: &AppHandle<impl Runtime>, key: SettingKey) {
    if let Err(error) = (SettingChanged { key }).emit(app) {
        log::error!("could not emit setting-changed: {error}");
    }
}

#[derive(Default)]
pub(crate) struct PendingJots(Mutex<Vec<JotContinued>>);

/// Bring up the main window and queue a saved jot for it to open.
#[tauri::command]
#[specta::specta]
pub fn continue_jot<R: Runtime>(
    app: AppHandle<R>,
    pending: State<'_, PendingJots>,
    jot: Option<JotContinued>,
) -> Result<(), CommandError> {
    crate::show_main(&app);
    let Some(jot) = jot else {
        return Ok(());
    };

    let mut jots = pending.0.lock().expect("pending jots poisoned");
    jots.push(jot);
    if let Err(error) = JotQueued.emit_to(&app, tauri::EventTarget::window("main")) {
        jots.pop();
        return Err(tauri_error(error));
    }
    Ok(())
}

/// Drain saved jots even if the main window was still starting at handoff.
#[tauri::command]
#[specta::specta]
pub fn take_pending_jots<R: Runtime>(
    window: WebviewWindow<R>,
    pending: State<'_, PendingJots>,
) -> Result<Vec<JotContinued>, CommandError> {
    if window.label() != "main" {
        return Err("Only the main window can receive saved jots".into());
    }
    Ok(std::mem::take(
        &mut *pending.0.lock().expect("pending jots poisoned"),
    ))
}

#[cfg(target_os = "macos")]
#[derive(Default)]
pub(crate) struct SearchOrigin(std::sync::atomic::AtomicI32);

#[cfg(target_os = "macos")]
impl SearchOrigin {
    pub(crate) fn record(&self) {
        use objc2_app_kit::NSWorkspace;
        use std::sync::atomic::Ordering;

        let pid = NSWorkspace::sharedWorkspace()
            .frontmostApplication()
            .map_or(0, |app| app.processIdentifier());
        self.0.store(pid, Ordering::Relaxed);
    }

    fn restore(&self) {
        use objc2_app_kit::{NSApplicationActivationOptions, NSRunningApplication};
        use std::sync::atomic::Ordering;

        let pid = self.0.swap(0, Ordering::Relaxed);
        if pid > 0 && pid as u32 != std::process::id() {
            if let Some(previous) =
                NSRunningApplication::runningApplicationWithProcessIdentifier(pid)
            {
                previous.activateWithOptions(NSApplicationActivationOptions::empty());
            }
        }
    }
}

#[tauri::command]
#[specta::specta]
pub fn dismiss_search<R: Runtime>(window: WebviewWindow<R>) -> Result<(), CommandError> {
    if window.label() != "search" {
        return Err("Only the search window can dismiss search".into());
    }

    window.close().map_err(tauri_error)?;

    #[cfg(target_os = "macos")]
    window.state::<SearchOrigin>().restore();

    Ok(())
}

/// A hit from the picker, scoped to the library that produced it.
#[derive(Deserialize, Serialize, specta::Type)]
pub struct SearchSelection {
    pub notes_dir: String,
    pub path: String,
    pub snippet: Option<String>,
    pub title: String,
}

#[derive(Default)]
pub(crate) struct PendingSearchResults(Mutex<Vec<SearchSelection>>);

#[tauri::command]
#[specta::specta]
pub fn open_search_result<R: Runtime>(
    window: WebviewWindow<R>,
    state: State<'_, AppState>,
    pending: State<'_, PendingSearchResults>,
    selection: SearchSelection,
) -> Result<(), CommandError> {
    if window.label() != "search" {
        return Err("Only the search window can open this result".into());
    }

    let library = state.library();
    if library.directory().to_string_lossy() != selection.notes_dir {
        return Err("The notes folder changed.".into());
    }

    let main = window
        .get_webview_window("main")
        .ok_or(tauri::Error::WindowNotFound)
        .map_err(tauri_error)?;
    main.unminimize().map_err(tauri_error)?;
    main.show().map_err(tauri_error)?;

    let mut selections = pending.0.lock().expect("pending search results poisoned");
    selections.push(selection);
    if let Err(error) =
        SearchResultQueued.emit_to(window.app_handle(), tauri::EventTarget::window("main"))
    {
        selections.pop();
        return Err(tauri_error(error));
    }
    drop(selections);
    drop(library);

    if let Err(error) = main.set_focus() {
        log::error!("could not focus the search result: {error}");
    }
    if let Err(error) = window.close() {
        log::error!("could not close the search picker: {error}");
    }

    Ok(())
}

/// Drain once even if the main webview was loading when the picker submitted.
#[tauri::command]
#[specta::specta]
pub fn pending_search_results<R: Runtime>(
    window: WebviewWindow<R>,
    pending: State<'_, PendingSearchResults>,
) -> Result<Vec<SearchSelection>, CommandError> {
    if window.label() != "main" {
        return Err("Only the main window can receive search results".into());
    }
    Ok(std::mem::take(
        &mut *pending.0.lock().expect("pending search results poisoned"),
    ))
}

#[tauri::command]
#[specta::specta]
pub fn get_appearance<R: Runtime>(app: AppHandle<R>) -> Result<Appearance, CommandError> {
    app.state::<Settings>().appearance()
}

/// Save the appearance, then paint it. A choice the next launch would forget
/// is not applied. macOS only: on Linux tao rewrites GTK's "prefer dark" for
/// the whole app on every window it creates and every desktop change, so a
/// forced appearance does not hold there.
#[tauri::command]
#[specta::specta]
pub async fn set_appearance<R: Runtime>(
    app: AppHandle<R>,
    appearance: Appearance,
) -> Result<(), CommandError> {
    #[cfg(target_os = "macos")]
    {
        let store_app = app.clone();
        crate::notes::run_blocking(move || {
            store_app.state::<Settings>().save_appearance(appearance)
        })
        .await?;
        // `NSApp.setAppearance` posts no theme change, so `ThemeChanged` never
        // repaints the window layers. On the main thread `set_theme` lands
        // before the windows are read.
        let handle = app.clone();
        app.run_on_main_thread(move || {
            handle.set_theme(appearance.theme());
            let theme = match handle.state::<Settings>().theme() {
                Ok(theme) => theme,
                Err(error) => {
                    log::error!("could not read the theme to paint: {error}");
                    return;
                }
            };
            for window in handle.webview_windows().values() {
                let painted = window.theme().and_then(|scheme| {
                    window.set_background_color(Some(crate::background_for(theme, scheme)))
                });
                if let Err(error) = painted {
                    log::error!("could not paint the {} window: {error}", window.label());
                }
            }
        })
        .map_err(tauri_error)?;
        announce(&app, SettingKey::Appearance);
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, appearance);
        Err("Changing the appearance is only available on macOS".into())
    }
}

#[tauri::command]
#[specta::specta]
pub fn get_theme<R: Runtime>(app: AppHandle<R>) -> Result<Theme, CommandError> {
    app.state::<Settings>().theme()
}

/// Save the theme, then repaint every window with it. A choice the next launch
/// would forget is not applied.
#[tauri::command]
#[specta::specta]
pub async fn set_theme<R: Runtime>(app: AppHandle<R>, theme: Theme) -> Result<(), CommandError> {
    let store_app = app.clone();
    crate::notes::run_blocking(move || store_app.state::<Settings>().save_theme(theme)).await?;
    let handle = app.clone();
    app.run_on_main_thread(move || {
        for window in handle.webview_windows().values() {
            let painted = window.eval(theme.script()).and_then(|()| {
                window.theme().and_then(|scheme| {
                    window.set_background_color(Some(crate::background_for(theme, scheme)))
                })
            });
            if let Err(error) = painted {
                log::error!("could not paint the {} window: {error}", window.label());
            }
        }
    })
    .map_err(tauri_error)?;
    announce(&app, SettingKey::Theme);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::error::Error as _;

    #[test]
    fn should_report_unavailable_native_resources_without_losing_the_cause() {
        for (source, reason) in [
            (
                tauri::Error::WindowNotFound,
                "The window is no longer available",
            ),
            (
                tauri::Error::WebviewNotFound,
                "The webview is no longer available",
            ),
            (
                tauri::Error::UnknownPath,
                "The app data folder is unavailable",
            ),
        ] {
            let error = tauri_error(source);
            assert_eq!(error.kind, notras_core::ErrorKind::Failed);
            assert_eq!(error.message, reason);
            assert!(error.source().unwrap().is::<tauri::Error>());
        }
    }
}
