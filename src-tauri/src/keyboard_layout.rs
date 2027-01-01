use std::collections::BTreeMap;

use notras_core::CommandError;
use tauri::{AppHandle, Runtime};
use tauri_specta::Event as _;

use crate::bindings::KeyboardLayoutChanged;

/// Each key whose character depends on the layout: its `KeyboardEvent.code`,
/// its macOS virtual key code, its Windows scan code and its XKB key code.
const KEYS: [(&str, u16, u32, u32); 50] = [
    ("Backquote", 0x32, 0x29, 49),
    ("Backslash", 0x2A, 0x2B, 51),
    ("BracketLeft", 0x21, 0x1A, 34),
    ("BracketRight", 0x1E, 0x1B, 35),
    ("Comma", 0x2B, 0x33, 59),
    ("Digit0", 0x1D, 0x0B, 19),
    ("Digit1", 0x12, 0x02, 10),
    ("Digit2", 0x13, 0x03, 11),
    ("Digit3", 0x14, 0x04, 12),
    ("Digit4", 0x15, 0x05, 13),
    ("Digit5", 0x17, 0x06, 14),
    ("Digit6", 0x16, 0x07, 15),
    ("Digit7", 0x1A, 0x08, 16),
    ("Digit8", 0x1C, 0x09, 17),
    ("Digit9", 0x19, 0x0A, 18),
    ("Equal", 0x18, 0x0D, 21),
    ("IntlBackslash", 0x0A, 0x56, 94),
    ("IntlRo", 0x5E, 0x73, 97),
    ("IntlYen", 0x5D, 0x7D, 132),
    ("KeyA", 0x00, 0x1E, 38),
    ("KeyB", 0x0B, 0x30, 56),
    ("KeyC", 0x08, 0x2E, 54),
    ("KeyD", 0x02, 0x20, 40),
    ("KeyE", 0x0E, 0x12, 26),
    ("KeyF", 0x03, 0x21, 41),
    ("KeyG", 0x05, 0x22, 42),
    ("KeyH", 0x04, 0x23, 43),
    ("KeyI", 0x22, 0x17, 31),
    ("KeyJ", 0x26, 0x24, 44),
    ("KeyK", 0x28, 0x25, 45),
    ("KeyL", 0x25, 0x26, 46),
    ("KeyM", 0x2E, 0x32, 58),
    ("KeyN", 0x2D, 0x31, 57),
    ("KeyO", 0x1F, 0x18, 32),
    ("KeyP", 0x23, 0x19, 33),
    ("KeyQ", 0x0C, 0x10, 24),
    ("KeyR", 0x0F, 0x13, 27),
    ("KeyS", 0x01, 0x1F, 39),
    ("KeyT", 0x11, 0x14, 28),
    ("KeyU", 0x20, 0x16, 30),
    ("KeyV", 0x09, 0x2F, 55),
    ("KeyW", 0x0D, 0x11, 25),
    ("KeyX", 0x07, 0x2D, 53),
    ("KeyY", 0x10, 0x15, 29),
    ("KeyZ", 0x06, 0x2C, 52),
    ("Minus", 0x1B, 0x0C, 20),
    ("Period", 0x2F, 0x34, 60),
    ("Quote", 0x27, 0x28, 48),
    ("Semicolon", 0x29, 0x27, 47),
    ("Slash", 0x2C, 0x35, 61),
];

fn layout_map(layout: &platform::Layout) -> BTreeMap<String, String> {
    KEYS.iter()
        .filter_map(|key| {
            let typed = layout
                .typed(key)
                .filter(|typed| !typed.chars().any(char::is_control))?;
            Some((key.0.to_owned(), typed))
        })
        .collect()
}

fn report_switch<R: Runtime>(app: &AppHandle<R>) {
    if let Err(error) = KeyboardLayoutChanged.emit(app) {
        log::error!("could not emit keyboard-layout-changed: {error}");
    }
}

#[cfg(target_os = "macos")]
mod platform {
    use std::ffi::c_void;
    use std::ptr::{self, NonNull};

    use objc2_core_foundation::{
        CFData, CFDictionary, CFNotificationCenter, CFNotificationName,
        CFNotificationSuspensionBehavior, CFRetained, CFString, CFType,
    };
    use tauri::plugin::TauriPlugin;
    use tauri::{AppHandle, RunEvent, Runtime};

    #[link(name = "Carbon", kind = "framework")]
    extern "C" {
        static kTISNotifySelectedKeyboardInputSourceChanged: &'static CFString;
        static kTISPropertyUnicodeKeyLayoutData: &'static CFString;
        fn TISCopyCurrentKeyboardLayoutInputSource() -> Option<NonNull<CFType>>;
        fn TISGetInputSourceProperty(source: &CFType, key: &CFString) -> Option<NonNull<CFData>>;
        fn LMGetKbdType() -> u8;
        fn UCKeyTranslate(
            layout: *const c_void,
            virtual_key_code: u16,
            key_action: u16,
            modifier_key_state: u32,
            keyboard_type: u32,
            key_translate_options: u32,
            dead_key_state: *mut u32,
            max_string_length: usize,
            actual_string_length: *mut usize,
            unicode_string: *mut u16,
        ) -> i32;
    }

    #[cfg(test)]
    extern "C" {
        static kTISPropertyInputSourceID: &'static CFString;
        fn TISCreateInputSourceList(
            properties: &CFDictionary,
            include_all_installed: u8,
        ) -> Option<NonNull<objc2_core_foundation::CFArray>>;
    }

    const KEY_ACTION_DISPLAY: u16 = 3;
    const NO_DEAD_KEYS: u32 = 1;
    /// Command, shifted down to the byte UCKeyTranslate reads. A layout's
    /// Command level is what macOS menus name a shortcut's key by, and it is
    /// Latin on layouts such as Russian.
    const COMMAND: u32 = 0x100 >> 8;

    unsafe extern "C-unwind" fn input_source_changed<R: Runtime>(
        _center: *mut CFNotificationCenter,
        app: *mut c_void,
        _name: *const CFNotificationName,
        _object: *const c_void,
        _user_info: *const CFDictionary,
    ) {
        // SAFETY: `observe_switches` registered a leaked handle of this type.
        super::report_switch(unsafe { &*app.cast::<AppHandle<R>>() });
    }

    fn observe_switches<R: Runtime>(center: &CFNotificationCenter, app: AppHandle<R>) {
        // SAFETY: the handle is leaked, so it outlives the observer, and the
        // callback reads it as the type it was leaked from. The name is a
        // CFString constant the framework exports.
        unsafe {
            center.add_observer(
                Box::into_raw(Box::new(app)).cast(),
                Some(input_source_changed::<R>),
                Some(kTISNotifySelectedKeyboardInputSourceChanged),
                ptr::null(),
                CFNotificationSuspensionBehavior::DeliverImmediately,
            );
        }
    }

    #[cfg(test)]
    pub fn announce_switch(center: &CFNotificationCenter) {
        // SAFETY: the name is a CFString constant the framework exports, and
        // the notification carries no object or user info.
        unsafe {
            center.post_notification(
                Some(kTISNotifySelectedKeyboardInputSourceChanged),
                ptr::null(),
                None,
                true,
            );
        }
    }

    /// Observes from `Ready` on, because a switch reported before the app
    /// mounts its events panics, and plugins are set up before that.
    pub fn follow_switches<R: Runtime>(
        center: fn() -> Option<CFRetained<CFNotificationCenter>>,
    ) -> TauriPlugin<R> {
        tauri::plugin::Builder::new("keyboard-layout")
            .on_event(move |app, event| {
                if matches!(event, RunEvent::Ready) {
                    match center() {
                        Some(center) => observe_switches(&center, app.clone()),
                        None => log::error!("macOS has no distributed notification center"),
                    }
                }
            })
            .build()
    }

    /// Tells the windows when the active layout changes.
    pub fn follow_active_layout<R: Runtime>() -> TauriPlugin<R> {
        follow_switches(CFNotificationCenter::distributed_center)
    }

    pub struct Layout(CFRetained<CFData>);

    impl Layout {
        fn of(source: &CFType) -> Result<Self, &'static str> {
            // SAFETY: the property key is a CFString constant the framework
            // exports.
            let data =
                unsafe { TISGetInputSourceProperty(source, kTISPropertyUnicodeKeyLayoutData) }
                    .ok_or("macOS reports no data for the keyboard layout")?;
            // SAFETY: the data is a live CFData the source owns.
            Ok(Self(unsafe { CFRetained::retain(data) }))
        }

        pub fn current() -> Result<Self, &'static str> {
            // SAFETY: the call takes no arguments and returns a +1 reference
            // or null, which `from_raw` takes ownership of.
            let source = unsafe { TISCopyCurrentKeyboardLayoutInputSource() }
                .ok_or("macOS reports no keyboard layout")?;
            // SAFETY: the reference is owned, from a Copy function.
            let source = unsafe { CFRetained::from_raw(source) };
            Self::of(&source)
        }

        #[cfg(test)]
        pub fn installed(id: &str) -> Self {
            use objc2_core_foundation::CFArray;

            let id = CFString::from_str(id);
            // SAFETY: the key is a CFString constant the framework exports.
            let key = unsafe { kTISPropertyInputSourceID };
            let filter = CFDictionary::<CFString, CFString>::from_slices(&[key], &[&id]);
            // SAFETY: the filter is a valid dictionary; the list is +1.
            let list = unsafe { TISCreateInputSourceList(filter.as_opaque(), 1) }
                .expect("the input source list");
            // SAFETY: the list is owned, from a Create function, and holds
            // input sources.
            let list: CFRetained<CFArray<CFType>> =
                unsafe { CFRetained::cast_unchecked(CFRetained::from_raw(list)) };
            Self::of(&list.get(0).expect("the layout is installed")).expect("the layout has data")
        }

        pub fn typed(&self, key: &(&str, u16, u32, u32)) -> Option<String> {
            let mut dead_key_state = 0;
            let mut length = 0;
            let mut buffer = [0u16; 4];
            // SAFETY: the data is a UCKeyboardLayout and outlives the call, and
            // the out-pointers point at locals of the stated sizes.
            let status = unsafe {
                UCKeyTranslate(
                    self.0.byte_ptr().cast(),
                    key.1,
                    KEY_ACTION_DISPLAY,
                    COMMAND,
                    u32::from(LMGetKbdType()),
                    NO_DEAD_KEYS,
                    &mut dead_key_state,
                    buffer.len(),
                    &mut length,
                    buffer.as_mut_ptr(),
                )
            };
            (status == 0 && length > 0).then(|| String::from_utf16_lossy(&buffer[..length]))
        }
    }
}

#[cfg(target_os = "windows")]
mod platform {
    use std::time::Duration;
    use std::{mem, process, ptr, thread};

    use tauri::plugin::TauriPlugin;
    use tauri::Runtime;
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        GetKeyboardLayout, MapVirtualKeyExW, ToUnicodeEx, HKL, MAPVK_VSC_TO_VK,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetGUIThreadInfo, GetWindowThreadProcessId, GUITHREADINFO,
    };

    /// Leaves the keyboard state alone, so reading a dead key does not
    /// combine it with the next key the user types.
    const KEEP_KEYBOARD_STATE: u32 = 0x4;

    const FOREGROUND_THREAD: u32 = 0;

    /// The layout that types into the focused window, while `thread` has one of
    /// our windows active. A layout belongs to a thread, and the focused window
    /// is the webview's, in a process of its own.
    pub fn focused_layout(thread: u32) -> Option<HKL> {
        let mut info = GUITHREADINFO {
            cbSize: u32::try_from(mem::size_of::<GUITHREADINFO>()).ok()?,
            ..Default::default()
        };
        // SAFETY: the out-pointer is a local with its size set.
        if unsafe { GetGUIThreadInfo(thread, &mut info) } == 0 {
            return None;
        }
        let mut owner = 0;
        // SAFETY: the calls accept any window handle, null included, and the
        // out-pointer is a local.
        unsafe {
            GetWindowThreadProcessId(info.hwndActive, &mut owner);
            let typing = GetWindowThreadProcessId(info.hwndFocus, ptr::null_mut());
            (owner == process::id() && typing != 0).then(|| GetKeyboardLayout(typing))
        }
    }

    /// Whether `focused` shows that `known` is no longer the active layout. No
    /// layout means that none of our windows is active, which shows nothing.
    pub fn shows_switch(focused: Option<HKL>, known: Option<HKL>) -> bool {
        focused.is_some() && focused != known
    }

    /// Tells the windows when the active layout changes. Windows sends the
    /// change to the focused window, which is the webview's and not ours, so
    /// this looks once a second.
    pub fn follow_active_layout<R: Runtime>() -> TauriPlugin<R> {
        tauri::plugin::Builder::new("keyboard-layout")
            .setup(|app, _| {
                let app = app.clone();
                thread::spawn(move || {
                    let mut known = focused_layout(FOREGROUND_THREAD);
                    loop {
                        thread::sleep(Duration::from_secs(1));
                        let focused = focused_layout(FOREGROUND_THREAD);
                        if shows_switch(focused, known) {
                            known = focused;
                            super::report_switch(&app);
                        }
                    }
                });
                Ok(())
            })
            .build()
    }

    pub struct Layout(pub HKL);

    impl Layout {
        pub fn current() -> Result<Self, &'static str> {
            // SAFETY: thread 0 is the calling thread, the main thread.
            Ok(Self(
                focused_layout(FOREGROUND_THREAD)
                    .unwrap_or_else(|| unsafe { GetKeyboardLayout(0) }),
            ))
        }

        #[cfg(test)]
        pub fn installed(id: &str) -> Self {
            use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
                LoadKeyboardLayoutW, KLF_NOTELLSHELL,
            };

            let id: Vec<u16> = id.encode_utf16().chain([0]).collect();
            // SAFETY: the id is NUL-terminated UTF-16.
            Self(unsafe { LoadKeyboardLayoutW(id.as_ptr(), KLF_NOTELLSHELL) })
        }

        pub fn typed(&self, key: &(&str, u16, u32, u32)) -> Option<String> {
            // SAFETY: the layout handle is valid while loaded.
            let virtual_key = unsafe { MapVirtualKeyExW(key.2, MAPVK_VSC_TO_VK, self.0) };
            let state = [0u8; 256];
            let mut buffer = [0u16; 4];
            // SAFETY: the state is the 256 bytes the call reads, and the
            // buffer length is the one passed.
            let written = unsafe {
                ToUnicodeEx(
                    virtual_key,
                    key.2,
                    state.as_ptr(),
                    buffer.as_mut_ptr(),
                    4,
                    KEEP_KEYBOARD_STATE,
                    self.0,
                )
            };
            let length = match written {
                // A dead key, with its own character in the buffer.
                -1 => 1,
                1.. => usize::try_from(written).ok()?,
                _ => return None,
            };
            (virtual_key != 0).then(|| String::from_utf16_lossy(&buffer[..length]))
        }
    }
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
mod platform {
    use std::sync::atomic::{AtomicU8, Ordering};

    use gtk::gdk::{self, keys::constants as keys};
    use gtk::prelude::*;
    use tauri::plugin::TauriPlugin;
    use tauri::{Manager as _, RunEvent, Runtime, Window};

    /// The active layout's place among the configured ones. GDK tells it only
    /// through key events.
    static ACTIVE_GROUP: AtomicU8 = AtomicU8::new(0);

    fn keymap() -> Option<gdk::Keymap> {
        gdk::Keymap::for_display(&gdk::Display::default()?)
    }

    /// Whether a key press in `group` shows that `active` is no longer the
    /// active layout. Wayland reports a key with one entry for all layouts,
    /// such as Shift, in the first group, so that key shows nothing.
    pub fn shows_switch(keymap: &gdk::Keymap, keycode: u32, group: u8, active: u8) -> bool {
        group != active
            && keymap
                .entries_for_keycode(keycode)
                .iter()
                .any(|(key, _)| key.group() > 0)
    }

    fn report_switches<R: Runtime>(window: Window<R>) -> tauri::Result<()> {
        window
            .gtk_window()?
            .connect_key_press_event(move |_, event| {
                let group = event.group();
                let active = ACTIVE_GROUP.load(Ordering::Relaxed);
                if keymap().is_some_and(|keymap| {
                    shows_switch(&keymap, event.hardware_keycode().into(), group, active)
                }) {
                    ACTIVE_GROUP.store(group, Ordering::Relaxed);
                    super::report_switch(window.app_handle());
                }
                gtk::glib::Propagation::Proceed
            });
        Ok(())
    }

    /// Tells the windows when the active layout changes: when a key press shows
    /// another of the configured ones, or when the system replaces them, which
    /// can leave the group as it was. Replacements are followed from `Ready` on,
    /// because one reported before the app mounts its events panics.
    pub fn follow_active_layout<R: Runtime>() -> TauriPlugin<R> {
        tauri::plugin::Builder::new("keyboard-layout")
            .on_event(|app, event| {
                if matches!(event, RunEvent::Ready) {
                    let app = app.clone();
                    match keymap() {
                        Some(keymap) => {
                            keymap.connect_keys_changed(move |_| super::report_switch(&app));
                        }
                        None => log::error!("GTK reports no keyboard layout to follow"),
                    }
                }
            })
            .on_window_ready(|window| {
                let followed = window.clone();
                if let Err(error) = window.run_on_main_thread(move || {
                    if let Err(error) = report_switches(followed) {
                        log::error!("could not follow the keyboard layout: {error}");
                    }
                }) {
                    log::error!("could not reach the main thread: {error}");
                }
            })
            .build()
    }

    /// The character a dead key adds to the next letter, which GDK has no
    /// Unicode value for.
    fn dead_key_character(key: gdk::keys::Key) -> Option<char> {
        Some(match key {
            keys::dead_abovedot => '˙',
            keys::dead_abovering => '°',
            keys::dead_acute => '´',
            keys::dead_breve => '˘',
            keys::dead_caron => 'ˇ',
            keys::dead_cedilla => '¸',
            keys::dead_circumflex => '^',
            keys::dead_diaeresis => '¨',
            keys::dead_doubleacute => '˝',
            keys::dead_grave => '`',
            keys::dead_macron => '¯',
            keys::dead_ogonek => '˛',
            keys::dead_tilde => '~',
            _ => return None,
        })
    }

    pub struct Layout {
        pub group: u8,
        pub keymap: gdk::Keymap,
    }

    impl Layout {
        pub fn current() -> Result<Self, &'static str> {
            Ok(Self {
                group: ACTIVE_GROUP.load(Ordering::Relaxed),
                keymap: keymap().ok_or("GTK reports no keyboard layout")?,
            })
        }

        pub fn typed(&self, key: &(&str, u16, u32, u32)) -> Option<String> {
            let (keyval, ..) = self.keymap.translate_keyboard_state(
                key.3,
                gdk::ModifierType::empty(),
                self.group.into(),
            )?;
            let typed = gdk::keys::Key::from(keyval);
            typed
                .to_unicode()
                .or_else(|| dead_key_character(typed))
                .map(String::from)
        }
    }
}

pub use platform::follow_active_layout;

/// What each key types on the system's keyboard layout, by
/// `KeyboardEvent.code`, so a chord bound to a key's position names the key
/// the user sees. WebKit has no Keyboard API to read this from. A key that
/// types nothing is left out.
///
/// Sync, so Tauri runs it on the main thread, where the macOS input source and
/// GTK keymap calls have to run.
#[tauri::command]
pub fn keyboard_layout() -> Result<BTreeMap<String, String>, CommandError> {
    Ok(layout_map(&platform::Layout::current()?))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    #[test]
    fn should_follow_the_keyboard_layout_of_the_display() {
        use std::io::{BufRead, BufReader};
        use std::process::{Child, Command, Stdio};
        use std::sync::mpsc;
        use std::time::{Duration, Instant};

        use gtk::{gdk, glib};
        use tauri::plugin::Plugin as _;
        use tauri::{Listener as _, RunEvent};

        struct Server(Child);

        impl Drop for Server {
            fn drop(&mut self) {
                let _ = self.0.kill();
                let _ = self.0.wait();
            }
        }

        // Its own display, so the session running the tests keeps its layout.
        let mut server = Server(
            Command::new("Xvfb")
                .args(["-displayfd", "1", "-noreset"])
                .stdout(Stdio::piped())
                .spawn()
                .expect("Xvfb is installed"),
        );
        let mut number = String::new();
        BufReader::new(server.0.stdout.take().unwrap())
            .read_line(&mut number)
            .unwrap();
        let name = format!(":{}", number.trim());
        let configure = |layouts| {
            let configured = Command::new("setxkbmap")
                .args(["-display", &name, "-layout", layouts])
                .status()
                .expect("setxkbmap is installed");
            assert!(configured.success());
        };
        configure("us,de,pt");

        // SAFETY: this is the only test that uses GDK, so this thread is the
        // one that owns it.
        unsafe { gdk::set_initialized() };
        let display = gdk::Display::open(&name).unwrap();
        let keymap = gdk::Keymap::for_display(&display).unwrap();
        let typed = |group, code: &str| {
            let keymap = keymap.clone();
            layout_map(&platform::Layout { group, keymap })
                .get(code)
                .cloned()
        };

        assert_eq!(typed(0, "Backslash").as_deref(), Some("\\"));
        assert_eq!(typed(1, "Backslash").as_deref(), Some("#"));
        assert_eq!(typed(2, "Backslash").as_deref(), Some("~"));
        assert_eq!(typed(1, "Equal").as_deref(), Some("´"));

        let backslash = 51;
        let shift = 50;
        assert!(platform::shows_switch(&keymap, backslash, 1, 0));
        assert!(platform::shows_switch(&keymap, backslash, 0, 1));
        assert!(!platform::shows_switch(&keymap, backslash, 1, 1));
        assert!(!platform::shows_switch(&keymap, shift, 0, 1));

        gdk::DisplayManager::get().set_default_display(&display);
        crate::bindings::tests::assert_every_window_reads_the_keyboard_layout();

        let app = tauri::test::mock_app();
        let (sender, switches) = mpsc::channel();
        app.listen("keyboard-layout-changed", move |_| sender.send(()).unwrap());
        crate::bindings::builder().mount_events(&app).unwrap();
        let mut plugin = platform::follow_active_layout();
        plugin
            .initialize(app.handle(), serde_json::Value::Null)
            .unwrap();
        plugin.on_event(app.handle(), &RunEvent::Ready);
        let events = glib::MainContext::default();
        while events.iteration(false) {}
        while switches.try_recv().is_ok() {}

        configure("de");
        let deadline = Instant::now() + Duration::from_secs(5);
        while switches.try_recv().is_err() {
            assert!(Instant::now() < deadline, "no switch was reported");
            events.iteration(false);
        }
        assert_eq!(keyboard_layout().unwrap().get("Backslash").unwrap(), "#");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn should_tell_the_windows_when_the_input_source_changes() {
        use std::sync::mpsc;

        use objc2_core_foundation::CFNotificationCenter;
        use tauri::plugin::Plugin as _;
        use tauri::{Listener as _, RunEvent};

        let app = tauri::test::mock_app();
        let (sender, switches) = mpsc::channel();
        app.listen("keyboard-layout-changed", move |_| sender.send(()).unwrap());
        // The process's own center, so the test reaches no other app.
        let center = CFNotificationCenter::local_center().unwrap();
        let mut plugin = platform::follow_switches(CFNotificationCenter::local_center);

        plugin
            .initialize(app.handle(), serde_json::Value::Null)
            .unwrap();
        platform::announce_switch(&center);
        assert!(switches.try_recv().is_err());

        crate::bindings::builder().mount_events(&app).unwrap();
        plugin.on_event(app.handle(), &RunEvent::Ready);
        platform::announce_switch(&center);
        assert_eq!(switches.try_iter().count(), 1);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn should_name_the_key_left_of_return_by_what_german_types() {
        let german = platform::Layout::installed("com.apple.keylayout.German");
        let us = platform::Layout::installed("com.apple.keylayout.US");

        assert_eq!(
            layout_map(&german).get("Backslash").map(String::as_str),
            Some("#")
        );
        assert_eq!(
            layout_map(&us).get("Backslash").map(String::as_str),
            Some("\\")
        );
        assert_eq!(layout_map(&us).get("KeyQ").map(String::as_str), Some("q"));
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn should_follow_the_layout_of_the_thread_with_the_focus() {
        use std::sync::mpsc;
        use std::{ptr, thread};

        use windows_sys::w;
        use windows_sys::Win32::UI::Input::KeyboardAndMouse::{ActivateKeyboardLayout, SetFocus};
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            CreateWindowExW, GetWindowThreadProcessId, WS_POPUP,
        };

        let german = platform::Layout::installed("00000407").0;
        let us = platform::Layout::installed("00000409").0;
        // SAFETY: the layout is loaded.
        assert!(!unsafe { ActivateKeyboardLayout(us, 0) }.is_null());

        let (focus, focused) = mpsc::channel();
        let (finish, finished) = mpsc::channel::<()>();
        let typing = thread::spawn(move || {
            let layout = platform::Layout::installed("00000407").0;
            // SAFETY: the class is a system one, the other pointers may be
            // null, and the window lives until this thread ends.
            unsafe {
                let window = CreateWindowExW(
                    0,
                    w!("STATIC"),
                    ptr::null(),
                    WS_POPUP,
                    0,
                    0,
                    0,
                    0,
                    ptr::null_mut(),
                    ptr::null_mut(),
                    ptr::null_mut(),
                    ptr::null(),
                );
                SetFocus(window);
                assert!(!ActivateKeyboardLayout(layout, 0).is_null());
                focus
                    .send(GetWindowThreadProcessId(window, ptr::null_mut()))
                    .unwrap();
            }
            finished.recv().unwrap();
        });
        let thread = focused.recv().unwrap();

        assert_eq!(platform::focused_layout(thread), Some(german));

        finish.send(()).unwrap();
        typing.join().unwrap();
        assert_eq!(platform::focused_layout(thread), None);

        assert!(platform::shows_switch(Some(german), Some(us)));
        assert!(platform::shows_switch(Some(us), None));
        assert!(!platform::shows_switch(Some(us), Some(us)));
        assert!(!platform::shows_switch(None, Some(us)));
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn should_name_the_key_left_of_return_by_what_german_types() {
        let german = platform::Layout::installed("00000407");
        let us = platform::Layout::installed("00000409");

        assert_eq!(
            layout_map(&german).get("Backslash").map(String::as_str),
            Some("#")
        );
        assert_eq!(
            layout_map(&us).get("Backslash").map(String::as_str),
            Some("\\")
        );
        assert_eq!(layout_map(&us).get("KeyQ").map(String::as_str), Some("q"));
    }
}
