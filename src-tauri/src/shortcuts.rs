use std::collections::BTreeMap;

use notras_core::CommandError;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, Runtime};

use crate::bindings::SettingKey;
use crate::settings::Settings;

/// An action a shortcut runs, named as the app shows it. The frontend holds
/// the default chord of each main window action, and [`ANYWHERE`] holds the
/// rest.
#[derive(
    Clone, Copy, Debug, Deserialize, Eq, Ord, PartialEq, PartialOrd, Serialize, specta::Type,
)]
pub enum Shortcut {
    #[serde(rename = "browse folders")]
    BrowseFolders,
    #[serde(rename = "browse history")]
    BrowseHistory,
    #[serde(rename = "browse notes")]
    BrowseNotes,
    #[serde(rename = "browse pinned")]
    BrowsePinned,
    #[serde(rename = "browse tags")]
    BrowseTags,
    #[serde(rename = "close other tabs")]
    CloseOtherTabs,
    #[serde(rename = "close tab")]
    CloseTab,
    #[serde(rename = "find a note")]
    FindANote,
    #[serde(rename = "find in note")]
    FindInNote,
    #[serde(rename = "graph view")]
    GraphView,
    #[serde(rename = "links")]
    Links,
    #[serde(rename = "markdown source")]
    MarkdownSource,
    #[serde(rename = "move tab left")]
    MoveTabLeft,
    #[serde(rename = "move tab right")]
    MoveTabRight,
    #[serde(rename = "new note")]
    NewNote,
    #[serde(rename = "next tab")]
    NextTab,
    #[serde(rename = "note panel")]
    NotePanel,
    #[serde(rename = "outline")]
    Outline,
    #[serde(rename = "pin")]
    Pin,
    #[serde(rename = "previous tab")]
    PreviousTab,
    #[serde(rename = "quick capture")]
    QuickCapture,
    #[serde(rename = "reopen last closed tab")]
    ReopenLastClosedTab,
    #[serde(rename = "run an action")]
    RunAnAction,
    #[serde(rename = "search notes")]
    SearchNotes,
    #[serde(rename = "settings")]
    Settings,
    #[serde(rename = "show tabs")]
    ShowTabs,
    #[serde(rename = "tags")]
    Tags,
}

const MODIFIERS: [&str; 5] = ["Alt", "Control", "Meta", "Mod", "Shift"];

/// A key held with at least one modifier other than Shift, written as the
/// frontend's hotkey library writes it, such as `Mod+Shift+K`. A key alone
/// would fire while typing.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize, specta::Type)]
#[serde(try_from = "String", into = "String")]
pub struct Chord(String);

/// The modifiers a chord holds, in the order written, and what follows them.
fn split_chord(chord: &str) -> (Vec<&str>, &str) {
    let mut key = chord;
    let mut held = Vec::new();
    while let Some((modifier, rest)) = key.split_once('+') {
        if !MODIFIERS.contains(&modifier) || held.contains(&modifier) || rest.is_empty() {
            break;
        }
        held.push(modifier);
        key = rest;
    }
    (held, key)
}

impl Chord {
    /// One spelling for each chord: `Mod` as the key it stands for on this
    /// platform, the modifiers sorted, and a letter in capitals.
    fn canonical(&self) -> String {
        let (held, key) = split_chord(&self.0);
        let command = if cfg!(target_os = "macos") {
            "Meta"
        } else {
            "Control"
        };
        let mut keys: Vec<&str> = held
            .into_iter()
            .map(|modifier| if modifier == "Mod" { command } else { modifier })
            .collect();
        keys.sort_unstable();
        keys.dedup();
        let key = key.to_uppercase();
        keys.push(&key);
        keys.join("+")
    }
}

impl TryFrom<String> for Chord {
    type Error = String;

    fn try_from(chord: String) -> Result<Self, Self::Error> {
        let (held, key) = split_chord(&chord);
        // `+` is a key of its own, as in `Mod++`.
        let named = key == "+" || !(key.is_empty() || key.contains('+'));
        if !named || key.contains(char::is_whitespace) || MODIFIERS.contains(&key) {
            return Err(format!("{chord} is not a key with modifiers"));
        }
        if held.iter().all(|modifier| *modifier == "Shift") {
            return Err("A shortcut needs a modifier other than Shift".into());
        }
        Ok(Self(chord))
    }
}

impl From<Chord> for String {
    fn from(chord: Chord) -> Self {
        chord.0
    }
}

/// Every chord the user changed, by action. No two actions share one, among
/// these and the defaults of [`ANYWHERE`]. The frontend holds the other
/// defaults, so Rust cannot see a change that takes one of those.
pub(crate) type CustomShortcuts = BTreeMap<Shortcut, Chord>;

/// Each action a shortcut runs from any app, with its chord until the user
/// changes it. The system holds these chords, so Rust owns their defaults and
/// the bindings carry them to the frontend.
pub(crate) const ANYWHERE: [(Shortcut, &str); 2] = [
    (Shortcut::QuickCapture, "Mod+Shift+N"),
    (Shortcut::SearchNotes, "Mod+Alt+P"),
];

/// The chord each action in [`ANYWHERE`] runs on, under the user's changes.
fn anywhere_chords(changed: &CustomShortcuts) -> [(Shortcut, Chord); 2] {
    ANYWHERE.map(|(action, default)| {
        let chord = changed
            .get(&action)
            .cloned()
            .unwrap_or_else(|| Chord(default.into()));
        (action, chord)
    })
}

/// Refuse a set that gives one chord to two actions.
pub(crate) fn check_unique(shortcuts: &CustomShortcuts) -> Result<(), CommandError> {
    let unchanged = anywhere_chords(shortcuts)
        .into_iter()
        .filter(|(action, _)| !shortcuts.contains_key(action))
        .map(|(_, chord)| chord);
    let mut seen = std::collections::BTreeSet::new();
    match shortcuts
        .values()
        .cloned()
        .chain(unchanged)
        .find(|chord| !seen.insert(chord.canonical()))
    {
        Some(chord) => Err(format!("The shortcuts give {} to two actions", chord.0).into()),
        None => Ok(()),
    }
}

/// Whether the main window runs `key` in a note whatever is held, as the
/// frontend's hotkey library does. None of these keys types a character.
fn is_non_typing(key: &str) -> bool {
    let function = key
        .strip_prefix('F')
        .filter(|number| !number.starts_with('0'))
        .and_then(|number| number.parse::<u8>().ok())
        .is_some_and(|number| (1..=24).contains(&number));
    function
        || key == "Escape"
        || ["Audio", "Browser", "Launch", "Media"]
            .iter()
            .any(|prefix| key.starts_with(prefix))
}

/// Refuse a chord its action cannot run on. On macOS, Option alone types a
/// character: in a note, and in every app for a chord the system takes. Off
/// macOS, the main window ignores a chord without Control or Meta while the
/// caret is in a note. A main window action may take Option or Alt alone with
/// a key that types nothing.
pub(crate) fn check_modifiers(shortcuts: &CustomShortcuts) -> Result<(), CommandError> {
    let mac = cfg!(target_os = "macos");
    let missing = shortcuts.iter().find(|(action, chord)| {
        let anywhere = ANYWHERE.iter().any(|(each, _)| each == *action);
        let mut parts = chord.0.split('+');
        let command = parts
            .clone()
            .any(|part| ["Control", "Meta", "Mod"].contains(&part));
        let in_note = !anywhere && parts.next_back().is_some_and(is_non_typing);
        !(command || in_note) && (mac || !anywhere)
    });
    match missing {
        Some((_, chord)) if mac => Err(format!("{} needs ⌘ or Control", chord.0).into()),
        Some((_, chord)) => Err(format!("{} needs Ctrl", chord.0).into()),
        None => Ok(()),
    }
}

/// What an action in [`ANYWHERE`] runs.
#[cfg(desktop)]
fn run_anywhere<R: Runtime>(app: &AppHandle<R>, action: Shortcut) {
    match action {
        Shortcut::QuickCapture => crate::open_capture(app),
        Shortcut::SearchNotes => crate::show_search(app),
        other => unreachable!("{other:?} does not run from any app"),
    }
}

/// The chord as the system takes it, or why the system cannot take it.
#[cfg(desktop)]
fn accelerator(chord: &Chord) -> Result<tauri_plugin_global_shortcut::Shortcut, CommandError> {
    let (held, key) = match chord.0.strip_suffix("++") {
        Some(held) => (held, "+"),
        None => chord.0.rsplit_once('+').unwrap_or(("", &chord.0)),
    };
    // The hotkey library writes a key it records by position as `[Code]`.
    let key = key
        .strip_prefix('[')
        .and_then(|code| code.strip_suffix(']'))
        .unwrap_or(key);
    let accelerator = held
        .split('+')
        .map(|modifier| match modifier {
            "Mod" => "CmdOrCtrl",
            "Meta" => "Super",
            other => other,
        })
        .chain([key])
        .collect::<Vec<_>>()
        .join("+");
    accelerator.parse().map_err(|error| {
        CommandError::with_source(format!("{key} cannot work from other apps"), error)
    })
}

/// Run each action in [`ANYWHERE`] on its chord from any app. A chord the
/// system refuses leaves the others registered.
#[cfg(desktop)]
pub(crate) fn listen_anywhere<R: Runtime>(
    app: &AppHandle<R>,
    changed: &CustomShortcuts,
) -> Result<(), CommandError> {
    use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

    anywhere_chords(changed)
        .map(|(action, chord)| {
            app.global_shortcut()
                .on_shortcut(accelerator(&chord)?, move |handle, _, event| {
                    if event.state() == ShortcutState::Pressed {
                        run_anywhere(handle, action);
                    }
                })
                .map_err(|error| {
                    CommandError::with_source("The system refused this shortcut", error)
                })
        })
        .into_iter()
        .fold(Ok(()), Result::and)
}

/// Move the chords that run from any app from `before` to `next`. A chord the
/// system refuses puts `before` back.
#[cfg(desktop)]
fn move_anywhere<R: Runtime>(
    app: &AppHandle<R>,
    before: &CustomShortcuts,
    next: &CustomShortcuts,
) -> Result<(), CommandError> {
    use tauri_plugin_global_shortcut::GlobalShortcutExt;

    let chords = |changed: &CustomShortcuts| anywhere_chords(changed).map(|(_, chord)| chord);
    let taken = chords(next);
    if chords(before) == taken {
        return Ok(());
    }
    // A key the system has no name for is refused before the old chords go.
    taken
        .iter()
        .try_for_each(|chord| accelerator(chord).map(drop))?;
    let release = || {
        app.global_shortcut()
            .unregister_all()
            .map_err(|error| CommandError::with_source("The system kept the old shortcut", error))
    };
    release()?;
    listen_anywhere(app, next).inspect_err(|_| {
        if let Err(error) = release().and_then(|()| listen_anywhere(app, before)) {
            log::error!("could not put back the shortcuts that run from any app: {error:?}");
        }
    })
}

#[tauri::command]
#[specta::specta]
pub fn get_shortcuts<R: Runtime>(app: AppHandle<R>) -> Result<CustomShortcuts, CommandError> {
    app.state::<Settings>().shortcuts()
}

/// Replace the saved chords with these, then tell every window to read them.
/// The set is checked before the system sees it. A chord that runs from any
/// app is then registered before the save, so one the system refuses is never
/// saved.
#[tauri::command]
#[specta::specta]
pub async fn set_shortcuts<R: Runtime>(
    app: AppHandle<R>,
    shortcuts: CustomShortcuts,
) -> Result<(), CommandError> {
    let store_app = app.clone();
    crate::notes::run_blocking(move || {
        check_modifiers(&shortcuts)?;
        check_unique(&shortcuts)?;
        // A settings window reopened mid-save starts a second call, which has
        // to start from the chords the first one saved and registered.
        static SAVING: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let _saving = SAVING
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let settings = store_app.state::<Settings>();
        #[cfg(desktop)]
        let before = settings.shortcuts()?;
        #[cfg(desktop)]
        move_anywhere(&store_app, &before, &shortcuts)?;
        let saved = settings.save_shortcuts(&shortcuts);
        #[cfg(desktop)]
        if saved.is_err() {
            if let Err(error) = move_anywhere(&store_app, &shortcuts, &before) {
                log::error!("could not put back the shortcuts that run from any app: {error:?}");
            }
        }
        saved
    })
    .await?;
    crate::windows::announce(&app, SettingKey::Shortcuts);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn chord(text: &str) -> Result<Chord, String> {
        Chord::try_from(text.to_owned())
    }

    #[test]
    fn should_accept_a_key_held_with_a_modifier() {
        for text in [
            "Mod+K",
            "Mod+Shift+K",
            "Control+Alt+ArrowLeft",
            "Mod++",
            "Alt+[Slash]",
        ] {
            assert_eq!(chord(text), Ok(Chord(text.into())), "{text}");
        }
    }

    #[test]
    fn should_refuse_a_key_without_a_modifier_other_than_shift() {
        for text in ["K", "Shift+K", "Shift+Shift+K"] {
            assert!(chord(text).is_err(), "{text}");
        }
        assert_eq!(
            chord("Shift+K"),
            Err("A shortcut needs a modifier other than Shift".into())
        );
    }

    #[test]
    fn should_refuse_what_is_not_a_key_with_modifiers() {
        for text in [
            "",
            "Mod+",
            "Mod+Shift",
            "Mod+Mod+K",
            "Mod+Hyper+K",
            "Mod+Space Bar",
        ] {
            assert!(chord(text).is_err(), "{text:?}");
        }
    }

    #[cfg(desktop)]
    #[test]
    fn should_hand_the_system_each_chord_as_its_accelerator() {
        for (text, expected) in [
            ("Mod+Shift+N", "CmdOrCtrl+Shift+N"),
            (
                "Control+Alt+Shift+Meta+ArrowLeft",
                "Ctrl+Alt+Shift+Super+ArrowLeft",
            ),
            ("Mod+,", "CmdOrCtrl+Comma"),
            ("Alt+Space", "Alt+Space"),
            ("Mod+Alt+[Slash]", "CmdOrCtrl+Alt+Slash"),
        ] {
            assert_eq!(
                accelerator(&chord(text).unwrap()).unwrap(),
                expected.parse().unwrap(),
                "{text}"
            );
        }
    }

    #[cfg(desktop)]
    #[test]
    fn should_say_which_key_cannot_work_from_other_apps() {
        for (text, reason) in [
            ("Mod++", "+ cannot work from other apps"),
            ("Mod+é", "é cannot work from other apps"),
            ("Mod+Help", "Help cannot work from other apps"),
        ] {
            assert_eq!(
                accelerator(&chord(text).unwrap()).unwrap_err().to_string(),
                reason
            );
        }
    }

    #[test]
    fn should_run_each_action_from_any_app_on_the_users_chord_or_its_default() {
        let changed = CustomShortcuts::from([
            (Shortcut::QuickCapture, Chord("Mod+Shift+U".into())),
            (Shortcut::CloseTab, Chord("Mod+K".into())),
        ]);
        assert_eq!(
            anywhere_chords(&changed).map(|(_, chord)| chord),
            [Chord("Mod+Shift+U".into()), Chord("Mod+Alt+P".into())]
        );
    }

    #[test]
    fn should_refuse_one_chord_for_two_actions() {
        let shared = CustomShortcuts::from([
            (Shortcut::CloseTab, Chord("Mod+K".into())),
            (Shortcut::NewNote, Chord("Mod+K".into())),
        ]);
        assert_eq!(
            serde_json::to_value(check_unique(&shared).unwrap_err()).unwrap(),
            serde_json::json!({"kind": "failed", "message": "The shortcuts give Mod+K to two actions"})
        );
        let distinct = CustomShortcuts::from([(Shortcut::CloseTab, Chord("Mod+K".into()))]);
        assert!(check_unique(&distinct).is_ok());
    }

    #[test]
    fn should_refuse_two_spellings_of_one_chord_for_two_actions() {
        let command = if cfg!(target_os = "macos") {
            "Meta"
        } else {
            "Control"
        };
        for other in [
            "Shift+Mod+K".to_owned(),
            "Mod+Shift+k".to_owned(),
            format!("{command}+Shift+K"),
        ] {
            let shared = CustomShortcuts::from([
                (Shortcut::CloseTab, Chord("Mod+Shift+K".into())),
                (Shortcut::NewNote, Chord(other.clone())),
            ]);
            assert_eq!(
                check_unique(&shared).unwrap_err().to_string(),
                format!("The shortcuts give {other} to two actions")
            );
        }
    }

    #[test]
    fn should_refuse_a_chord_that_an_action_from_any_app_runs_on_by_default() {
        let taken = CustomShortcuts::from([(Shortcut::CloseTab, Chord("Mod+Shift+N".into()))]);
        assert_eq!(
            check_unique(&taken).unwrap_err().to_string(),
            "The shortcuts give Mod+Shift+N to two actions"
        );
        let moved = CustomShortcuts::from([
            (Shortcut::CloseTab, Chord("Mod+Shift+N".into())),
            (Shortcut::QuickCapture, Chord("Mod+Shift+U".into())),
        ]);
        assert!(check_unique(&moved).is_ok());
    }

    #[test]
    #[cfg(target_os = "macos")]
    fn should_refuse_option_with_a_typing_key_for_every_action_on_macos() {
        for action in [Shortcut::QuickCapture, Shortcut::CloseTab] {
            let changed = CustomShortcuts::from([(action, Chord("Alt+K".into()))]);
            assert_eq!(
                check_modifiers(&changed).unwrap_err().to_string(),
                "Alt+K needs ⌘ or Control"
            );
        }
        for chord in [
            "Control+Alt+K",
            "Meta+K",
            "Mod+K",
            "Alt+F5",
            "Alt+F24",
            "Alt+Escape",
            "Alt+AudioVolumeUp",
            "Alt+BrowserBack",
            "Alt+LaunchMail",
            "Alt+MediaPlayPause",
        ] {
            let held = CustomShortcuts::from([(Shortcut::CloseTab, Chord(chord.into()))]);
            assert!(check_modifiers(&held).is_ok(), "{chord}");
        }
        for chord in ["Alt+F25", "Alt+F05"] {
            let typing = CustomShortcuts::from([(Shortcut::CloseTab, Chord(chord.into()))]);
            assert_eq!(
                check_modifiers(&typing).unwrap_err().to_string(),
                format!("{chord} needs ⌘ or Control")
            );
        }
        let capture = CustomShortcuts::from([(Shortcut::QuickCapture, Chord("Alt+F5".into()))]);
        assert_eq!(
            check_modifiers(&capture).unwrap_err().to_string(),
            "Alt+F5 needs ⌘ or Control"
        );
    }

    #[test]
    #[cfg(not(target_os = "macos"))]
    fn should_refuse_alt_with_a_typing_key_only_for_an_action_in_the_main_window() {
        let close = CustomShortcuts::from([(Shortcut::CloseTab, Chord("Alt+K".into()))]);
        assert_eq!(
            check_modifiers(&close).unwrap_err().to_string(),
            "Alt+K needs Ctrl"
        );
        let capture = CustomShortcuts::from([(Shortcut::QuickCapture, Chord("Alt+K".into()))]);
        assert!(check_modifiers(&capture).is_ok());
        for chord in [
            "Control+K",
            "Meta+K",
            "Mod+K",
            "Alt+F5",
            "Alt+F24",
            "Alt+Escape",
            "Alt+AudioVolumeUp",
            "Alt+BrowserBack",
            "Alt+LaunchMail",
            "Alt+MediaPlayPause",
        ] {
            let held = CustomShortcuts::from([(Shortcut::CloseTab, Chord(chord.into()))]);
            assert!(check_modifiers(&held).is_ok(), "{chord}");
        }
        for chord in ["Alt+F25", "Alt+F05"] {
            let typing = CustomShortcuts::from([(Shortcut::CloseTab, Chord(chord.into()))]);
            assert_eq!(
                check_modifiers(&typing).unwrap_err().to_string(),
                format!("{chord} needs Ctrl")
            );
        }
    }
}
