mod bindings;
mod cli;
mod clipboard;
mod external_image;
mod library;
mod notes;
mod pdf;
mod settings;
mod shortcuts;
mod state;
#[cfg(target_os = "macos")]
mod termination;
mod watcher;
mod windows;
#[cfg(target_os = "macos")]
mod writing_tools;

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use tauri::menu::{Menu, MenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::window::Color;
use tauri::{
    AppHandle, Emitter, Env, Manager, RunEvent, Runtime, WebviewUrl, WebviewWindowBuilder,
    WindowEvent,
};
use tauri_plugin_dialog::{DialogExt, MessageDialogKind};

pub use crate::cli::run as run_cli;
use crate::library::LibraryOwner;
use crate::settings::Settings;
use crate::state::{AppState, Ending, PendingOpens, QuitHandshake};
use crate::windows::Theme;
use notras_core::{path_text, Library};
use tauri_specta::Event;

/// `--background` from each theme in `src/themes/`, restated because the window
/// layer is painted by the OS before any stylesheet exists. `src/styles.spec.ts`
/// fails if these drift from the tokens.
const DEFAULT_DARK: Color = Color(0x19, 0x18, 0x19, 255);
const DEFAULT_LIGHT: Color = Color(0xfa, 0xf7, 0xf2, 255);
const AYU_DARK: Color = Color(0x10, 0x14, 0x1c, 255);
const AYU_LIGHT: Color = Color(0xfc, 0xfc, 0xfc, 255);
const CATPPUCCIN_DARK: Color = Color(0x1e, 0x1e, 0x2e, 255);
const CATPPUCCIN_LIGHT: Color = Color(0xef, 0xf1, 0xf5, 255);
const DRACULA_DARK: Color = Color(0x28, 0x2a, 0x36, 255);
const DRACULA_LIGHT: Color = Color(0xff, 0xfb, 0xeb, 255);
const EVERFOREST_DARK: Color = Color(0x2d, 0x35, 0x3b, 255);
const EVERFOREST_LIGHT: Color = Color(0xfd, 0xf6, 0xe3, 255);
const FLEXOKI_DARK: Color = Color(0x10, 0x0f, 0x0f, 255);
const FLEXOKI_LIGHT: Color = Color(0xff, 0xfc, 0xf0, 255);
const GITHUB_DARK: Color = Color(0x0d, 0x11, 0x17, 255);
const GITHUB_LIGHT: Color = Color(0xff, 0xff, 0xff, 255);
const GRUVBOX_DARK: Color = Color(0x28, 0x28, 0x28, 255);
const GRUVBOX_LIGHT: Color = Color(0xfb, 0xf1, 0xc7, 255);
const NORD_DARK: Color = Color(0x2e, 0x34, 0x40, 255);
const NORD_LIGHT: Color = Color(0xec, 0xef, 0xf4, 255);
const ONE_DARK: Color = Color(0x28, 0x2c, 0x34, 255);
const ONE_LIGHT: Color = Color(0xfa, 0xfa, 0xfa, 255);
const ROSE_PINE_DARK: Color = Color(0x19, 0x17, 0x24, 255);
const ROSE_PINE_LIGHT: Color = Color(0xfa, 0xf4, 0xed, 255);
const SOLARIZED_DARK: Color = Color(0x00, 0x2b, 0x36, 255);
const SOLARIZED_LIGHT: Color = Color(0xfd, 0xf6, 0xe3, 255);
const TOKYO_NIGHT_DARK: Color = Color(0x1a, 0x1b, 0x26, 255);
const TOKYO_NIGHT_LIGHT: Color = Color(0xe1, 0xe2, 0xe7, 255);

/// Centres the buttons in the 32px band `Titlebar` draws;
/// `tauri.conf.json` carries the same pair for the `main` window.
#[cfg(target_os = "macos")]
const TRAFFIC_LIGHTS: tauri::LogicalPosition<f64> = tauri::LogicalPosition::new(16.0, 18.0);

pub(crate) fn background_for(theme: Theme, scheme: tauri::Theme) -> Color {
    match (theme, scheme) {
        (Theme::Default, tauri::Theme::Light) => DEFAULT_LIGHT,
        (Theme::Default, _) => DEFAULT_DARK,
        (Theme::Ayu, tauri::Theme::Light) => AYU_LIGHT,
        (Theme::Ayu, _) => AYU_DARK,
        (Theme::Catppuccin, tauri::Theme::Light) => CATPPUCCIN_LIGHT,
        (Theme::Catppuccin, _) => CATPPUCCIN_DARK,
        (Theme::Dracula, tauri::Theme::Light) => DRACULA_LIGHT,
        (Theme::Dracula, _) => DRACULA_DARK,
        (Theme::Everforest, tauri::Theme::Light) => EVERFOREST_LIGHT,
        (Theme::Everforest, _) => EVERFOREST_DARK,
        (Theme::Flexoki, tauri::Theme::Light) => FLEXOKI_LIGHT,
        (Theme::Flexoki, _) => FLEXOKI_DARK,
        (Theme::Github, tauri::Theme::Light) => GITHUB_LIGHT,
        (Theme::Github, _) => GITHUB_DARK,
        (Theme::Gruvbox, tauri::Theme::Light) => GRUVBOX_LIGHT,
        (Theme::Gruvbox, _) => GRUVBOX_DARK,
        (Theme::Nord, tauri::Theme::Light) => NORD_LIGHT,
        (Theme::Nord, _) => NORD_DARK,
        (Theme::One, tauri::Theme::Light) => ONE_LIGHT,
        (Theme::One, _) => ONE_DARK,
        (Theme::RosePine, tauri::Theme::Light) => ROSE_PINE_LIGHT,
        (Theme::RosePine, _) => ROSE_PINE_DARK,
        (Theme::Solarized, tauri::Theme::Light) => SOLARIZED_LIGHT,
        (Theme::Solarized, _) => SOLARIZED_DARK,
        (Theme::TokyoNight, tauri::Theme::Light) => TOKYO_NIGHT_LIGHT,
        (Theme::TokyoNight, _) => TOKYO_NIGHT_DARK,
    }
}

/// Mark a loading page with the saved theme. A reload reruns the creation
/// script with the theme its window was built with, and macOS reloads a page
/// whose content process died. The start of a load can race that script, so
/// the end of the load marks the page again.
fn mark_saved_theme<R: Runtime>(window: &tauri::WebviewWindow<R>) {
    // The first page of a launch starts before settings are managed, and its
    // creation script already carries the saved theme.
    let Some(settings) = window.try_state::<Settings>() else {
        return;
    };
    let marked = settings
        .theme()
        .map_err(|error| error.to_string())
        .and_then(|theme| {
            window
                .eval(theme.script())
                .map_err(|error| error.to_string())
        });
    if let Err(error) = marked {
        log::error!("could not mark the {} window: {error}", window.label());
    }
}

/// Build the main window from its config entry. The config does not create it,
/// so the theme script is in place before the page loads.
fn build_main(app: &tauri::App, theme: Theme) -> tauri::Result<tauri::WebviewWindow> {
    let config = app
        .config()
        .app
        .windows
        .iter()
        .find(|config| config.label == "main")
        .ok_or(tauri::Error::WindowNotFound)?;
    WebviewWindowBuilder::from_config(app, config)?
        .initialization_script(theme.script())
        .on_page_load(|window, _| mark_saved_theme(&window))
        .build()
}

/// macOS 26 raised standard control metrics, so a window built against its SDK
/// gets 16x16 buttons where every older app has 12x14. The property is
/// documented to cover a view's descendants, and the buttons live in the frame
/// view rather than under `contentView`, so it is set on both.
#[cfg(target_os = "macos")]
fn use_compact_window_controls<R: Runtime>(window: &tauri::WebviewWindow<R>) {
    use objc2::available;
    use objc2_app_kit::{NSWindow, NSWindowButton};

    if !available!(macos = 26.0) {
        return;
    }

    let native_window = window.clone();
    if let Err(error) = window.run_on_main_thread(move || {
        let Ok(pointer) = native_window.ns_window() else {
            return;
        };

        // SAFETY: Tauri returns a non-null, aligned NSWindow pointer retained in
        // the current autorelease pool. This closure runs on the main thread,
        // and the borrow ends before returning to the event loop or draining
        // that pool. No native reference escapes the closure.
        let ns_window: &NSWindow = unsafe { &*pointer.cast::<NSWindow>() };

        if let Some(view) = ns_window.contentView() {
            view.setPrefersCompactControlSizeMetrics(true);
        }

        for kind in [
            NSWindowButton::CloseButton,
            NSWindowButton::MiniaturizeButton,
            NSWindowButton::ZoomButton,
        ] {
            if let Some(button) = ns_window.standardWindowButton(kind) {
                button.setPrefersCompactControlSizeMetrics(true);
            }
        }
    }) {
        log::error!("could not update window controls: {error}");
    }
}

#[cfg(not(target_os = "macos"))]
fn use_compact_window_controls<R: Runtime>(_window: &tauri::WebviewWindow<R>) {}

pub(crate) fn show_and_focus<R: Runtime>(window: &tauri::WebviewWindow<R>) {
    let _ = window.show();
    let _ = window.set_focus();
}

pub(crate) fn show_main<R: Runtime>(app: &AppHandle<R>) {
    if let Some(window) = app.get_webview_window("main") {
        show_and_focus(&window);
    }
}

/// The files a launch's `arguments` name, as full paths. A relative one is read
/// from `folder`, where that launch ran, and left out when that is not known.
/// Refused when a path is not valid Unicode, which the window cannot hold.
fn paths_in(
    arguments: impl IntoIterator<Item = OsString>,
    folder: &Path,
) -> Result<Vec<String>, String> {
    arguments
        .into_iter()
        .skip(1)
        .filter(|argument| !argument.as_encoded_bytes().starts_with(b"-"))
        .map(|argument| folder.join(argument))
        .filter(|path| path.is_absolute())
        .map(|path| match path_text(&path) {
            Ok(text) => Ok(text.to_owned()),
            Err(refusal) => Err(format!("{}: {}", refusal.message, path.display())),
        })
        .collect()
}

/// Queue the files this launch's `arguments` name. Full paths still open when
/// the folder it ran in cannot be read.
fn queue_launch<R: Runtime>(
    app: &AppHandle<R>,
    arguments: impl IntoIterator<Item = OsString>,
    folder: std::io::Result<PathBuf>,
) -> Result<(), String> {
    let folder = folder.unwrap_or_else(|error| {
        log::error!("could not read the launch folder: {error}");
        PathBuf::new()
    });
    app.state::<PendingOpens>()
        .add(paths_in(arguments, &folder)?);

    Ok(())
}

/// The arguments an AppImage has to start over with, so that each file they
/// name has a full path. `None` when each already has one, or when the
/// environment `variable` reads does not say that `app` runs from an image and
/// which folder the launch ran in.
#[cfg(target_os = "linux")]
fn appimage_restart_arguments(
    app: &Path,
    variable: impl Fn(&str) -> Option<OsString>,
    arguments: &[OsString],
) -> Option<Vec<OsString>> {
    let image = PathBuf::from(variable("APPDIR")?);
    // `OWD` is meant to name this folder, but an image that extracts itself
    // does not set it.
    let folder = PathBuf::from(variable("PWD")?);
    // An AppImage's variables also reach the programs it starts, and notras
    // can be one of those. `app` has its links resolved, and `image` may not.
    let in_image = image
        .canonicalize()
        .is_ok_and(|image| app.starts_with(image));
    if !in_image || !folder.is_absolute() {
        return None;
    }
    let full: Vec<_> = arguments
        .iter()
        .map(|argument| {
            if argument.as_encoded_bytes().starts_with(b"-") {
                argument.clone()
            } else {
                folder.join(argument).into()
            }
        })
        .collect();
    (full != arguments).then_some(full)
}

/// What starts an AppImage over when it was handed a relative path. Its
/// launcher moves into the image before the app runs, so this launch, and the
/// app it may hand over to, would look for that path in there. Moving back out
/// would break the bundled WebKit, which finds its own programs from that
/// folder.
#[cfg(target_os = "linux")]
fn appimage_restart() -> Option<std::process::Command> {
    let app = std::env::current_exe().ok()?;
    let arguments: Vec<_> = std::env::args_os().skip(1).collect();
    let full = appimage_restart_arguments(&app, |name| std::env::var_os(name), &arguments)?;
    let mut restart = std::process::Command::new(app);
    restart.args(full);
    Some(restart)
}

/// What a restart starts the app with. A restart into an update repeats this
/// launch's arguments, which would open its files again.
fn without_arguments(mut env: Env) -> Env {
    env.args_os.truncate(1);
    env
}

/// Show the main window, and queue `paths` for it to open once each.
fn open_in_main<R: Runtime>(app: &AppHandle<R>, paths: Vec<String>) {
    show_main(app);
    if paths.is_empty() {
        return;
    }
    // The queue alone delivers a path. The event only tells the window to
    // drain it, so a path cannot open twice.
    app.state::<PendingOpens>().add(paths);
    if let Err(error) = app.emit("open-file", ()) {
        log::error!("could not emit {}: {error}", "open-file");
    }
}

pub(crate) fn end_quit<R: Runtime>(app: &AppHandle<R>, ending: Ending) {
    // A quit macOS holds outranks a restart: refusing it would stop a logout, and
    // an installed update still applies on the next launch.
    #[cfg(target_os = "macos")]
    if termination::answer(&app.state::<AppState>().quit, true) {
        return;
    }

    match ending {
        Ending::Exit => app.exit(0),
        Ending::Restart => app.request_restart(),
    }
}

/// Ask the main and capture webviews to flush their unsaved buffers, then end
/// in `ending` once each has answered through `quit_app`. Does nothing while another quit is
/// waiting or settled.
pub(crate) fn begin_quit<R: Runtime>(app: &AppHandle<R>, ending: Ending) {
    let Some(generation) = app.state::<AppState>().quit.begin(
        ending,
        app.webview_windows()
            .into_keys()
            .filter(|label| matches!(label.as_str(), "main" | "capture")),
    ) else {
        return;
    };
    if let Err(error) = (bindings::AppQuit { ending }).emit(app) {
        log::error!("could not emit app-quit: {error}");
    }

    // Backstop for a webview that never answers. It ends only its own quit, so
    // one the frontend called off (a write failed, and ending would lose the
    // buffer) is not ended a moment later, and neither is a quit begun since.
    let fallback = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(5));
        if let Some(expired) = fallback.state::<AppState>().quit.expire(generation) {
            end_quit(&fallback, expired);
        }
    });
}

/// Start a centred window whose page is `index.html?window=<label>`. It paints
/// the saved theme from its first frame, over a background in the main
/// window's scheme.
fn themed_window<'a, R: Runtime>(
    app: &'a AppHandle<R>,
    label: &str,
    title: &str,
    theme: Theme,
) -> WebviewWindowBuilder<'a, R, AppHandle<R>> {
    WebviewWindowBuilder::new(
        app,
        label,
        WebviewUrl::App(format!("index.html?window={label}").into()),
    )
    .title(title)
    .initialization_script(theme.script())
    .on_page_load(|window, _| mark_saved_theme(&window))
    .background_color(background_for(
        theme,
        app.get_webview_window("main")
            .and_then(|window| window.theme().ok())
            .unwrap_or(tauri::Theme::Dark),
    ))
    .center()
}

pub(crate) fn open_capture<R: Runtime>(app: &AppHandle<R>) {
    if let Some(window) = app.get_webview_window("capture") {
        show_and_focus(&window);
        return;
    }
    let theme = match app.state::<Settings>().theme() {
        Ok(theme) => theme,
        Err(error) => {
            log::error!("could not read the theme for quick capture: {error}");
            return;
        }
    };

    let builder = themed_window(app, "capture", "quick capture", theme)
        .inner_size(560.0, 320.0)
        .resizable(false)
        .always_on_top(true)
        .skip_taskbar(true);

    #[cfg(target_os = "macos")]
    let builder = builder
        .title_bar_style(tauri::TitleBarStyle::Overlay)
        .hidden_title(true)
        .traffic_light_position(TRAFFIC_LIGHTS);

    if let Ok(window) = builder.build() {
        use_compact_window_controls(&window);
    }
}

pub(crate) fn open_settings<R: Runtime>(
    app: &AppHandle<R>,
) -> Result<(), notras_core::CommandError> {
    if let Some(window) = app.get_webview_window("settings") {
        show_and_focus(&window);
        return Ok(());
    }

    let theme = app.state::<Settings>().theme()?;

    // The page shows the window once its first section has its values, so
    // the window never appears empty or half filled.
    let builder = themed_window(app, "settings", "settings", theme)
        .inner_size(720.0, 520.0)
        .min_inner_size(480.0, 320.0)
        .visible(false);

    #[cfg(target_os = "macos")]
    let builder = builder
        .title_bar_style(tauri::TitleBarStyle::Overlay)
        .hidden_title(true)
        .traffic_light_position(TRAFFIC_LIGHTS);

    let window = builder.build().map_err(windows::tauri_error)?;
    use_compact_window_controls(&window);
    Ok(())
}

fn open_search<R: Runtime>(app: &AppHandle<R>) -> Result<(), notras_core::CommandError> {
    if let Some(window) = app.get_webview_window("search") {
        window.set_focus().map_err(windows::tauri_error)?;
        return Ok(());
    }

    let theme = app.state::<Settings>().theme()?;

    #[cfg(target_os = "macos")]
    app.state::<windows::SearchOrigin>().record();

    let window = themed_window(app, "search", "search notes", theme)
        .inner_size(560.0, 320.0)
        .resizable(false)
        .decorations(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .build()
        .map_err(windows::tauri_error)?;

    let search = window.clone();
    window.on_window_event(move |event| {
        if !matches!(event, WindowEvent::Focused(false)) {
            return;
        }
        if let Err(error) = search.close() {
            log::error!("could not dismiss search: {error}");
        }
    });

    Ok(())
}

pub(crate) fn show_search<R: Runtime>(app: &AppHandle<R>) {
    let app = app.clone();
    let open = move || {
        #[cfg(windows)]
        let _opening = {
            static OPENING: std::sync::Mutex<()> = std::sync::Mutex::new(());
            OPENING
                .lock()
                .expect("search window creation lock poisoned")
        };

        if let Err(error) = open_search(&app) {
            log::error!("could not open search: {error}");
        }
    };

    // WebView2 creation must wait until the Windows event handler returns.
    #[cfg(windows)]
    tauri::async_runtime::spawn_blocking(open);
    #[cfg(not(windows))]
    open();
}

pub(crate) fn index_cache<R: Runtime>(
    manager: &impl Manager<R>,
) -> tauri::Result<std::path::PathBuf> {
    Ok(manager.path().app_cache_dir()?.join("index"))
}

/// Grant the asset protocol read access to a notes dir. Images inside notes are
/// rendered through `convertFileSrc`, so the scope has to follow the folder the
/// user picked -- the config ships with an empty static scope.
pub fn allow_assets<R: Runtime>(app: &AppHandle<R>, notes_dir: &std::path::Path) {
    if let Err(error) = app.asset_protocol_scope().allow_directory(notes_dir, true) {
        log::error!(
            "could not grant asset access to {}: {error}",
            notes_dir.display()
        );
    }
}

/// The menu bar wants a template image: the alpha carries the shape and macOS
/// picks the colour, so one asset serves both appearances. `tray-icon` scales
/// whatever it is handed to 18pt, which makes 36px the 2x size. Bundled with
/// `include_bytes!` so the tray does not depend on a resource path at runtime.
fn tray_icon() -> tauri::Result<tauri::image::Image<'static>> {
    tauri::image::Image::from_bytes(include_bytes!("../icons/tray.png"))
}

/// The notes folder to read: the one saved in settings, or `notras` in `home`.
pub(crate) fn notes_dir_or_default(
    saved: Option<std::path::PathBuf>,
    home: &std::path::Path,
) -> std::path::PathBuf {
    saved.unwrap_or_else(|| home.join("notras"))
}

/// Everything a launch needs. A failure here reaches the user as a dialog,
/// since no window exists yet to say it in.
fn init(app: &tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    #[cfg(target_os = "macos")]
    writing_tools::suppress_affordance_check();

    queue_launch(app.handle(), std::env::args_os(), std::env::current_dir())?;

    let settings = Settings::load(app.path().app_data_dir()?.join("settings.json"))?;
    let theme = settings.theme()?;
    // The appearance setting is macOS only, so elsewhere the system's scheme
    // stands whatever settings.json says.
    #[cfg(target_os = "macos")]
    app.set_theme(settings.appearance()?.theme());

    // The config paints the window the default theme's dark at creation, before the scheme
    // is known. Correcting it here is what keeps a light-mode launch from
    // flashing dark instead of white.
    let window = build_main(app, theme)?;
    if let Ok(scheme) = window.theme() {
        let _ = window.set_background_color(Some(background_for(theme, scheme)));
    }
    use_compact_window_controls(&window);

    let home = app.path().home_dir()?;
    let requested_dir = notes_dir_or_default(settings.notes_dir()?, &home);
    app.manage(settings);

    let library = Library::open(&requested_dir, &index_cache(app)?)?.with_home(home);
    let notes_dir = library.directory().as_std_path().to_owned();

    // Images are rendered through the asset protocol; the scope follows the
    // notes dir at runtime rather than blanketing $HOME in the config.
    allow_assets(app.handle(), &notes_dir);

    let library_app = app.handle().clone();
    app.manage(AppState {
        library: LibraryOwner::new(library, move |event| {
            notes::announce(&library_app, event);
        }),
        watcher: Mutex::new(None),
        quit: QuitHandshake::default(),
    });

    // Initial scan off the main thread so startup stays instant.
    let scan_app = app.handle().clone();
    std::thread::spawn(move || {
        let state = scan_app.state::<AppState>();
        match state.library.scan() {
            Ok(changed) => {
                if !changed.paths.is_empty() {
                    notes::emit_changed(&scan_app, changed.generation, changed.paths);
                }
            }
            Err(error) => {
                if !state.library.closing() {
                    log::error!("startup scan failed: {error}");
                }
            }
        }
    });

    #[cfg(target_os = "macos")]
    termination::intercept(app.handle());

    app.manage(watcher::WatchFailure::default());
    let state = app.state::<AppState>();
    // Locked before it starts, so the recovery of a failure this early waits for
    // the watcher it replaces.
    let mut watcher = state.watcher();
    *watcher = match watcher::start(app.handle().clone(), notes_dir, 0) {
        Ok(fresh) => Some(fresh),
        Err(error) => {
            log::error!("could not watch the notes dir: {error}");
            watcher::report_failure(app.handle(), error);
            None
        }
    };
    drop(watcher);

    app.manage(windows::PendingJots::default());
    app.manage(windows::PendingSearchResults::default());
    #[cfg(target_os = "macos")]
    app.manage(windows::SearchOrigin::default());

    let open = MenuItem::with_id(app, "open", "open notras", true, None::<&str>)?;
    let new_note = MenuItem::with_id(app, "new-note", "new note", true, None::<&str>)?;
    let capture = MenuItem::with_id(app, "capture", "quick capture", true, None::<&str>)?;
    let search = MenuItem::with_id(app, "search", "search notes", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "quit", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &new_note, &capture, &search, &quit])?;

    TrayIconBuilder::with_id("tray")
        .icon_templated(tray_icon()?)
        .menu(&menu)
        .show_menu_on_left_click(true)
        .on_menu_event(|handle, event| match event.id.as_ref() {
            "open" => show_main(handle),
            "new-note" => {
                show_main(handle);
                if let Err(error) = handle.emit("menu-new-note", ()) {
                    log::error!("could not emit {}: {error}", "menu-new-note");
                }
            }
            "capture" => open_capture(handle),
            "search" => show_search(handle),
            "quit" => handle.exit(0),
            _ => {}
        })
        .build(app)?;

    #[cfg(desktop)]
    {
        app.handle()
            .plugin(tauri_plugin_global_shortcut::Builder::new().build())?;
        let changed = app.state::<Settings>().shortcuts()?;
        if let Err(error) = shortcuts::listen_anywhere(app.handle(), &changed) {
            log::error!("could not register a shortcut that runs from any app: {error:?}");
        }
    }

    Ok(())
}

struct StartupFailed;

fn setup(app: &tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    // A logged stack holds positions in one build's code, so the log has to
    // say which build wrote it.
    log::info!(
        "notras {} on {} {}",
        app.package_info().version,
        std::env::consts::OS,
        std::env::consts::ARCH
    );

    let Err(error) = init(app) else {
        return Ok(());
    };

    log::error!("could not start: {error}");
    app.manage(StartupFailed);
    // A launch that failed before the main window was built still needs a
    // parent. Its webview closes below, so the theme it carries never shows.
    let main = match app.get_webview_window("main") {
        Some(window) => window,
        None => build_main(app, Theme::Default)?,
    };
    let parent = main.as_ref().window();
    // Retain the native parent for the dialog, without a webview that can invoke commands.
    for window in app.webview_windows().values() {
        window.as_ref().close()?;
    }
    let handle = app.handle().clone();
    let dialog = app
        .dialog()
        .message(error.to_string())
        .parent(&parent)
        .title("notras could not start")
        .kind(MessageDialogKind::Error);
    // The modal request must reach the event loop after the setup hook returns.
    std::thread::spawn(move || {
        dialog.blocking_show();
        handle.exit(1);
    });

    Ok(())
}

/// A panic quits a release build at once, so the log takes its thread, place
/// and message first. The hook that was there still writes to the terminal.
fn log_panics() {
    let previous = std::panic::take_hook();

    std::panic::set_hook(Box::new(move |panic| {
        let thread = std::thread::current();

        log::error!("thread '{}' {panic}", thread.name().unwrap_or("<unnamed>"));
        previous(panic);
    }));
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    log_panics();

    #[cfg(target_os = "linux")]
    if let Some(mut restart) = appimage_restart() {
        let error = std::os::unix::process::CommandExt::exec(&mut restart);
        // The log plugin is not up yet.
        eprintln!("could not restart with full paths: {error}");
    }

    let refused = paths_in(
        std::env::args_os(),
        &std::env::current_dir().unwrap_or_default(),
    )
    .is_err();

    // Tauri keeps an `Env` the app manages over its own.
    let mut builder = tauri::Builder::default()
        .manage(PendingOpens::default())
        .manage(without_arguments(Env::default()));

    // Ahead of every other plugin, so a second launch ends before it sets
    // anything up. `tauri dev` shares the installed app's identifier and would
    // hand itself to that app. A refused launch hands nothing over, since the
    // plugin replaces what is not valid Unicode before the running app sees
    // it. It goes on to fail in `init`, which shows why.
    #[cfg(desktop)]
    {
        if !tauri::is_dev() && !refused {
            builder = builder.plugin(tauri_plugin_single_instance::init(
                |app, arguments, folder| {
                    // The plugin sends an empty folder for one it cannot read.
                    if folder.is_empty() {
                        log::error!("could not read the folder of a second launch");
                    }
                    match paths_in(
                        arguments.into_iter().map(OsString::from),
                        Path::new(&folder),
                    ) {
                        Ok(paths) => open_in_main(app, paths),
                        Err(refusal) => log::error!("could not open a second launch: {refusal}"),
                    }
                },
            ));
        }
    }

    // Ahead of the plugins after it, so what they log is caught too.
    builder = builder
        .plugin(
            tauri_plugin_log::Builder::new()
                // The plugin's own limit is 40 KB, and it deletes a full log. A
                // burst of missing images reaches that and takes a crash with it.
                .max_file_size(1_000_000)
                .rotation_strategy(tauri_plugin_log::RotationStrategy::KeepSome(1))
                .targets([
                    tauri_plugin_log::Target::new(tauri_plugin_log::TargetKind::LogDir {
                        file_name: Some("notras".into()),
                    }),
                    tauri_plugin_log::Target::new(tauri_plugin_log::TargetKind::Stdout),
                ])
                .level(log::LevelFilter::Info)
                .build(),
        )
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init());

    #[cfg(feature = "smoke")]
    {
        builder = builder
            .plugin(tauri_plugin_wdio::init())
            .plugin(tauri_plugin_wdio_webdriver::init());
    }

    #[cfg(desktop)]
    {
        builder = builder
            .plugin(tauri_plugin_autostart::init(
                tauri_plugin_autostart::MacosLauncher::LaunchAgent,
                None,
            ))
            .plugin(tauri_plugin_updater::Builder::new().build());
    }

    let bindings = bindings::builder();
    let built = builder
        .register_uri_scheme_protocol(external_image::SCHEME, |_, request| {
            external_image::respond(&request)
        })
        .invoke_handler(bindings.invoke_handler())
        .on_window_event(|window, event| match event {
            // Close-to-tray for the main window. The capture window answers its
            // own close, since closing it saves the jot.
            WindowEvent::CloseRequested { api, .. } if window.label() == "main" => {
                let _ = window.hide();
                api.prevent_close();
            }
            // Switching appearance while notras runs would otherwise leave the
            // window layer painted for the scheme the app started in.
            WindowEvent::ThemeChanged(scheme) => {
                // A launch that failed before settings were managed has none,
                // and its remaining window shows only the error dialog.
                if let Some(settings) = window.try_state::<Settings>() {
                    match settings.theme() {
                        Ok(theme) => {
                            let _ =
                                window.set_background_color(Some(background_for(theme, *scheme)));
                        }
                        Err(error) => log::error!("could not read the theme to paint: {error}"),
                    }
                }
            }
            _ => {}
        })
        .setup(move |app| {
            bindings.mount_events(app)?;
            setup(app)
        })
        .build(tauri::generate_context!());
    let app = match built {
        Ok(app) => app,
        Err(error) => {
            log::error!("could not build the app: {error}");
            std::process::exit(1);
        }
    };

    app.run(|app, event| {
        if app.try_state::<StartupFailed>().is_some() {
            match event {
                // The error dialog owns shutdown while initialization is incomplete.
                RunEvent::ExitRequested {
                    api, code: None, ..
                } => api.prevent_exit(),
                RunEvent::Exit => {
                    if let Some(state) = app.try_state::<AppState>() {
                        state.library.shutdown();
                    }
                }
                _ => {}
            }
            return;
        }
        match event {
            // macOS only: the variant does not exist on the other targets, and an
            // ungated arm is a Linux compile error the macOS gate cannot see.
            #[cfg(target_os = "macos")]
            RunEvent::Reopen { .. } => show_main(app),
            // The tray and `quit_app` funnel through here and are held until the
            // handshake settles. A quit macOS delivers goes through `termination`.
            RunEvent::ExitRequested { api, code, .. } => {
                // The restart a settled `restart_app` handshake ends in arrives here
                // too, and Tauri ignores `prevent_exit` for it, so it passes.
                if code == Some(tauri::RESTART_EXIT_CODE) {
                    return;
                }

                // A settled quit's own exit passes. Any other request is held,
                // so a second quit while windows are still flushing waits for
                // them instead of ending the process under their writes.
                if app.state::<AppState>().quit.is_settled() {
                    return;
                }
                api.prevent_exit();
                begin_quit(app, Ending::Exit);
            }
            #[cfg(target_os = "macos")]
            RunEvent::Opened { urls } => open_in_main(
                app,
                urls.into_iter()
                    .filter_map(|url| url.to_file_path().ok())
                    .map(|path| path.to_string_lossy().to_string())
                    .collect(),
            ),
            RunEvent::Exit => app.state::<AppState>().library.shutdown(),
            _ => {}
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn should_read_a_launch_argument_as_a_path_from_the_launch_folder() {
        let folder = Path::new(if cfg!(windows) { r"C:\work" } else { "/work" });
        let full = if cfg!(windows) {
            r"D:\notes\tea.md"
        } else {
            "/notes/tea.md"
        };
        let arguments = ["notras-app", "cup.md", "--flag", "-x", full].map(OsString::from);

        assert_eq!(
            paths_in(arguments, folder).unwrap(),
            [folder.join("cup.md").to_str().unwrap(), full]
        );
        assert_eq!(
            paths_in(["notras-app".into()], folder).unwrap(),
            Vec::<String>::new()
        );
    }

    #[test]
    fn should_leave_out_a_relative_path_from_a_launch_folder_it_does_not_know() {
        let full = if cfg!(windows) {
            r"D:\notes\tea.md"
        } else {
            "/notes/tea.md"
        };

        assert_eq!(
            paths_in(
                ["notras-app", "cup.md", full].map(OsString::from),
                Path::new("")
            )
            .unwrap(),
            [full]
        );
    }

    #[test]
    fn should_queue_opened_paths_for_the_window_to_take_once() {
        use notras_core::{OpenKind, PendingOpen};
        use tauri::Listener;

        let directory = tempfile::tempdir().unwrap();
        std::fs::write(directory.path().join("one.md"), "# One").unwrap();
        let app = tauri::test::mock_builder()
            .manage(AppState {
                library: LibraryOwner::new(
                    Library::open(directory.path(), &directory.path().join(".index")).unwrap(),
                    |_| {},
                ),
                watcher: Mutex::new(None),
                quit: QuitHandshake::default(),
            })
            .manage(PendingOpens::default())
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        let (sender, signals) = std::sync::mpsc::channel();
        app.listen("open-file", move |_| sender.send(()).unwrap());
        let note = directory.path().join("one.md");

        open_in_main(app.handle(), vec![]);
        assert!(signals.try_recv().is_err());
        open_in_main(app.handle(), vec![note.to_string_lossy().into_owned()]);

        signals.recv_timeout(Duration::from_secs(5)).unwrap();
        let take = || {
            tauri::async_runtime::block_on(notes::pending_open_files(app.handle().clone())).unwrap()
        };
        assert_eq!(
            take(),
            vec![PendingOpen {
                kind: OpenKind::Note,
                path: "one.md".into()
            }]
        );
        assert_eq!(take(), vec![]);
    }

    #[test]
    fn should_keep_files_from_a_launch_that_comes_before_the_library_opens() {
        let app = tauri::test::mock_builder()
            .manage(PendingOpens::default())
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();

        open_in_main(app.handle(), vec!["/notes/tea.md".into()]);

        assert_eq!(app.state::<PendingOpens>().take(), ["/notes/tea.md"]);
    }

    #[test]
    fn should_queue_the_files_the_first_launch_names() {
        let app = tauri::test::mock_builder()
            .manage(PendingOpens::default())
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        let folder = tempfile::tempdir().unwrap();
        let note = folder.path().join("tea.md").to_str().unwrap().to_owned();

        queue_launch(
            app.handle(),
            ["notras-app", "tea.md"].map(OsString::from),
            Ok(folder.path().to_owned()),
        )
        .unwrap();
        assert_eq!(app.state::<PendingOpens>().take(), [note.as_str()]);

        queue_launch(
            app.handle(),
            ["notras-app", "cup.md", &note].map(OsString::from),
            Err(std::io::ErrorKind::NotFound.into()),
        )
        .unwrap();
        assert_eq!(app.state::<PendingOpens>().take(), [note]);
    }

    #[cfg(unix)]
    #[test]
    fn should_refuse_a_launch_that_names_a_path_that_is_not_unicode() {
        use std::os::unix::ffi::OsStrExt as _;

        let bad = std::ffi::OsStr::from_bytes(b"bad\xff.md");
        let app = tauri::test::mock_builder()
            .manage(PendingOpens::default())
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();

        let refusal = queue_launch(
            app.handle(),
            ["notras-app".into(), "/notes/tea.md".into(), bad.into()],
            Ok("/work".into()),
        );

        assert_eq!(
            refusal.unwrap_err(),
            "The path is not valid Unicode: /work/bad\u{fffd}.md"
        );
        assert_eq!(app.state::<PendingOpens>().take(), Vec::<String>::new());
        assert_eq!(
            paths_in(
                ["notras-app".into(), "tea.md".into()],
                Path::new(std::ffi::OsStr::from_bytes(b"/wor\xffk"))
            )
            .unwrap_err(),
            "The path is not valid Unicode: /wor\u{fffd}k/tea.md"
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn should_start_an_appimage_over_only_for_a_relative_path() {
        let directory = tempfile::tempdir().unwrap();
        let image = directory.path().canonicalize().unwrap().join("image");
        std::fs::create_dir(&image).unwrap();
        let link = directory.path().join("link");
        std::os::unix::fs::symlink(&image, &link).unwrap();
        let app = image.join("usr/bin/notras-app");
        let relative = ["cup.md".into(), "--flag".into()];
        let full = vec![OsString::from("/work/cup.md"), "--flag".into()];
        let restart = |mount: Option<&Path>, folder: Option<&str>, arguments: &[OsString]| {
            let variable = |name: &str| match name {
                "APPDIR" => mount.map(OsString::from),
                "OWD" => Some("/another".into()),
                "PWD" => folder.map(OsString::from),
                _ => None,
            };
            appimage_restart_arguments(&app, variable, arguments)
        };

        for path in [&image, &link] {
            assert_eq!(
                restart(Some(path), Some("/work"), &relative),
                Some(full.clone())
            );
        }
        assert_eq!(restart(Some(&image), Some("/work"), &full), None);
        assert_eq!(restart(Some(&image), Some("/work"), &[]), None);
        for unknown in [None, Some("work")] {
            assert_eq!(restart(Some(&image), unknown, &relative), None);
        }
        let other = directory.path().join("other");
        std::fs::create_dir(&other).unwrap();
        for elsewhere in [None, Some(other.as_path())] {
            assert_eq!(restart(elsewhere, Some("/work"), &relative), None);
        }
    }

    #[test]
    fn should_restart_without_the_arguments_of_the_launch() {
        let mut env = Env::default();
        env.args_os = vec!["notras-app".into(), "--flag".into(), "/notes/tea.md".into()];
        let app = tauri::test::mock_builder()
            .manage(without_arguments(env))
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();

        assert_eq!(app.env().args_os, ["notras-app"]);
    }

    #[test]
    fn should_paint_each_theme_and_scheme_with_its_own_background() {
        assert_eq!(
            background_for(Theme::Default, tauri::Theme::Dark),
            DEFAULT_DARK
        );
        assert_eq!(
            background_for(Theme::Default, tauri::Theme::Light),
            DEFAULT_LIGHT
        );
        assert_eq!(background_for(Theme::Ayu, tauri::Theme::Dark), AYU_DARK);
        assert_eq!(background_for(Theme::Ayu, tauri::Theme::Light), AYU_LIGHT);
        assert_eq!(
            background_for(Theme::Catppuccin, tauri::Theme::Dark),
            CATPPUCCIN_DARK
        );
        assert_eq!(
            background_for(Theme::Catppuccin, tauri::Theme::Light),
            CATPPUCCIN_LIGHT
        );
        assert_eq!(
            background_for(Theme::Dracula, tauri::Theme::Dark),
            DRACULA_DARK
        );
        assert_eq!(
            background_for(Theme::Dracula, tauri::Theme::Light),
            DRACULA_LIGHT
        );
        assert_eq!(
            background_for(Theme::Everforest, tauri::Theme::Dark),
            EVERFOREST_DARK
        );
        assert_eq!(
            background_for(Theme::Everforest, tauri::Theme::Light),
            EVERFOREST_LIGHT
        );
        assert_eq!(
            background_for(Theme::Flexoki, tauri::Theme::Dark),
            FLEXOKI_DARK
        );
        assert_eq!(
            background_for(Theme::Flexoki, tauri::Theme::Light),
            FLEXOKI_LIGHT
        );
        assert_eq!(
            background_for(Theme::Github, tauri::Theme::Dark),
            GITHUB_DARK
        );
        assert_eq!(
            background_for(Theme::Github, tauri::Theme::Light),
            GITHUB_LIGHT
        );
        assert_eq!(
            background_for(Theme::Gruvbox, tauri::Theme::Dark),
            GRUVBOX_DARK
        );
        assert_eq!(
            background_for(Theme::Gruvbox, tauri::Theme::Light),
            GRUVBOX_LIGHT
        );
        assert_eq!(background_for(Theme::Nord, tauri::Theme::Dark), NORD_DARK);
        assert_eq!(background_for(Theme::Nord, tauri::Theme::Light), NORD_LIGHT);
        assert_eq!(background_for(Theme::One, tauri::Theme::Dark), ONE_DARK);
        assert_eq!(background_for(Theme::One, tauri::Theme::Light), ONE_LIGHT);
        assert_eq!(
            background_for(Theme::RosePine, tauri::Theme::Dark),
            ROSE_PINE_DARK
        );
        assert_eq!(
            background_for(Theme::RosePine, tauri::Theme::Light),
            ROSE_PINE_LIGHT
        );
        assert_eq!(
            background_for(Theme::Solarized, tauri::Theme::Dark),
            SOLARIZED_DARK
        );
        assert_eq!(
            background_for(Theme::Solarized, tauri::Theme::Light),
            SOLARIZED_LIGHT
        );
        assert_eq!(
            background_for(Theme::TokyoNight, tauri::Theme::Dark),
            TOKYO_NIGHT_DARK
        );
        assert_eq!(
            background_for(Theme::TokyoNight, tauri::Theme::Light),
            TOKYO_NIGHT_LIGHT
        );
    }

    static LOGGED: Mutex<Vec<String>> = Mutex::new(Vec::new());

    struct KeepsLines;

    impl log::Log for KeepsLines {
        fn enabled(&self, _: &log::Metadata<'_>) -> bool {
            true
        }

        fn log(&self, record: &log::Record<'_>) {
            LOGGED.lock().unwrap().push(record.args().to_string());
        }

        fn flush(&self) {}
    }

    #[test]
    fn should_log_a_panic_with_its_thread_place_and_message() {
        log::set_logger(&KeepsLines).unwrap();
        log::set_max_level(log::LevelFilter::Error);
        log_panics();

        let panicked = std::thread::Builder::new()
            .name("indexer".into())
            .spawn(|| panic!("the index lost a row"))
            .unwrap()
            .join();

        assert!(panicked.is_err());

        // A copy, since a failed assertion panics into the logger, which locks this.
        let logged = LOGGED.lock().unwrap().clone();

        assert!(
            logged.iter().any(|line| {
                line.starts_with("thread 'indexer' panicked at ")
                    && line.contains("lib.rs:")
                    && line.ends_with("the index lost a row")
            }),
            "{logged:?}"
        );
    }
}
