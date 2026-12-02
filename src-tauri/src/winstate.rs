//! The main window opens where, and as large as, it was last closed — on
//! Windows. Elsewhere it opens as configured, exactly as it always did.
//!
//! WHY THIS IS MORE THAN A NICETY. A window that always opens at the size in
//! `tauri.conf.json` is one the user enlarges on every launch — and by then the
//! first shell has drawn its prompt at the small width. With a large font and
//! both side panels open the terminal is some 39 columns wide, so a prompt such
//! as `PS C:\Kodvik\Projects\Financial Statements>` is drawn WRAPPED onto two
//! rows, and PowerShell's PSReadLine mishandles a wrapped prompt that is then
//! widened (it keeps `column % width`): the next key lands in the middle of the
//! prompt and erases the rest. Opening at the size the user wants removes the
//! every-launch case; it does not cure the flaw, which has to be repaired in the
//! shell session.
//!
//! Three parts, each one the answer to something that went wrong in the real
//! app. Change one only with its reason in hand.
//!
//! 1. THE WINDOW IS CREATED HIDDEN AND SHOWN ONCE, by `restore_and_show`,
//!    already in its final state. Tauri creates the config window, then spends
//!    some 400 ms creating the webview, and only then calls `setup()`. A window
//!    visible from creation sat on screen at the configured size for all of
//!    that time, then jumped to the saved position, then to the saved size: it
//!    flashed small, twice, at every start. The show is unconditional — a
//!    window that stays hidden is an app that did not start.
//!
//!    The flag is `"visible": false` in `tauri.windows.conf.json`, NOT in
//!    `tauri.conf.json`: macOS and Linux have nothing to restore, so there the
//!    window is created visible, exactly as it always was, and nothing in this
//!    file touches it. Tauri merges the platform file as a JSON Merge Patch,
//!    which replaces an array whole — so that file has to REPEAT the main
//!    window's entry, and a setting changed in one file only would silently
//!    stop applying on Windows. `the_windows_config_is_the_main_window_made_hidden`
//!    holds the two together.
//!
//! 2. WINDOWS' OWN PLACEMENT (`GetWindowPlacement` / `SetWindowPlacement`), not
//!    Tauri's calls. Two things cannot be had from `maximize()`, `show()` and the
//!    window events:
//!    - A hidden window cannot be maximised quietly. tao's `maximize()` sends
//!      `SW_MAXIMIZE`, which SHOWS the window, and then hides it again because
//!      its own flags say "not visible" — the window flickers on screen at full
//!      size, blank, for ~30 ms. Showing first and maximising after shows it
//!      small. `SetWindowPlacement` takes a hidden window to "maximised, with
//!      this rectangle to return to" in one step.
//!    - The rectangle to return to cannot be followed from `Moved` / `Resized`.
//!      Drag a maximised window to another screen: Windows un-maximises it under
//!      the cursor, it travels at its normal size, and it is maximised again
//!      where it is dropped. Every position on the way was an ordinary move to
//!      an observer — the record ended up with a rectangle hanging off the edge
//!      of the screen, the next start refused that position, and the window
//!      opened on the wrong monitor. Windows keeps the right answer itself;
//!      `os::read` asks for it.
//!
//!    `SetWindowPlacement` also judges the rectangle against the monitors that
//!    exist today (one unplugged since): a window that would be off every
//!    screen is moved onto one by Windows.
//!
//! 3. THE FILE IS REPLACED, NEVER REWRITTEN IN PLACE (`save`), and read with
//!    patience (`load`). Quit and start again at once and the new process reads
//!    while the old one is writing; a file caught truncated was "no record" and
//!    the window opened at the configured size.
//!
//! WHAT. Only the window labelled `main`; a ⌘N window is sized by the code that
//! opens it. Kept: the rectangle the window has while it is neither maximised
//! nor minimised (the one un-maximising returns to) and whether it was
//! maximised. A window closed minimised comes back as it was before that.
//!
//! Nothing here may fail loudly. Every error — no file, a file from another
//! version, a refused write — means "open as configured".

use serde::{Deserialize, Serialize};
use std::sync::atomic::AtomicU64;
use std::sync::Mutex;
use tauri::{WebviewWindow, Window, WindowEvent};

/// The only window whose placement is remembered.
#[cfg_attr(not(windows), allow(dead_code))]
const MAIN: &str = "main";

// `showCmd` and `flags` of a WINDOWPLACEMENT (winuser.h).
#[cfg_attr(not(windows), allow(dead_code))]
const SW_SHOWNORMAL: u32 = 1;
#[cfg_attr(not(windows), allow(dead_code))]
const SW_SHOWMINIMIZED: u32 = 2;
#[cfg_attr(not(windows), allow(dead_code))]
const SW_SHOWMAXIMIZED: u32 = 3;
/// On a minimised window: it was maximised before, and restores to that.
#[cfg_attr(not(windows), allow(dead_code))]
const WPF_RESTORETOMAXIMIZED: u32 = 0x0002;

/// The record. The rectangle is Windows' `rcNormalPosition`, in the "workspace"
/// coordinates it is reported in — never interpreted here, only handed back.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) struct Saved {
    left: i32,
    top: i32,
    right: i32,
    bottom: i32,
    maximized: bool,
}

#[derive(Default)]
#[cfg_attr(not(windows), allow(dead_code))]
pub struct WindowState {
    /// The placement last read from the live window, with its reading number.
    /// `Destroyed` writes this: by then the window can no longer be asked.
    seen: Mutex<Option<(Saved, u64)>>,
    /// The last reading number handed out. Readings are taken on the event
    /// loop, one event at a time, so the numbers follow the window's history.
    readings: AtomicU64,
    /// What the file holds, as far as this process knows — and the lock every
    /// writer holds while it writes. A focus-loss write runs on its own thread
    /// and must not interleave with the one made at close.
    written: Mutex<Written>,
}

/// What the file holds, and the newest reading sent to it.
///
/// A focus-loss or minimise save is written by a thread of its own (a virus
/// scanner can make even a 70-byte write take a while), so it can reach the
/// lock AFTER a later save — the one made at close, which runs inline. Written
/// then, its older placement would replace the newer one, and the window would
/// reopen where it was before it was last moved or maximised. So a reading
/// older than one already sent is dropped.
#[derive(Default)]
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) struct Written {
    saved: Option<Saved>,
    newest: u64,
}

#[cfg_attr(not(windows), allow(dead_code))]
impl Written {
    /// Is `saved`, reading number `reading`, to be written? Claims the reading
    /// whatever the answer, so no older one can follow it. Pure, so the rule
    /// can be tested.
    pub(crate) fn wants(&mut self, saved: Saved, reading: u64) -> bool {
        if reading <= self.newest {
            return false;
        }
        self.newest = reading;
        self.saved != Some(saved)
    }
}

/// What a placement says, as a record. Pure, so the rule can be tested.
///
/// - A MINIMISED window is not "minimised" in the record: nobody wants the app
///   to start in the taskbar. It is whatever it restores to, which Windows
///   reports in the flags.
/// - An empty rectangle is no record at all.
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn saved_from(show_cmd: u32, flags: u32, rect: (i32, i32, i32, i32)) -> Option<Saved> {
    let (left, top, right, bottom) = rect;
    if right <= left || bottom <= top {
        return None;
    }
    let maximized = show_cmd == SW_SHOWMAXIMIZED
        || (show_cmd == SW_SHOWMINIMIZED && flags & WPF_RESTORETOMAXIMIZED != 0);
    Some(Saved {
        left,
        top,
        right,
        bottom,
        maximized,
    })
}

/// The record a file holds, if it holds one. Anything else — an empty or
/// truncated file, another version's fields, an empty rectangle — is `None`.
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn parse(text: &str) -> Option<Saved> {
    serde_json::from_str::<Saved>(text)
        .ok()
        .filter(|s| s.right > s.left && s.bottom > s.top)
}

/// The two calls into Windows, and the only `unsafe` in the app.
#[cfg(windows)]
mod os {
    use super::{Saved, SW_SHOWMAXIMIZED, SW_SHOWNORMAL};
    use std::ffi::c_void;

    #[repr(C)]
    struct Point {
        x: i32,
        y: i32,
    }

    #[repr(C)]
    struct Rect {
        left: i32,
        top: i32,
        right: i32,
        bottom: i32,
    }

    /// `WINDOWPLACEMENT` (winuser.h); its size is pinned by a test.
    #[repr(C)]
    pub(super) struct WindowPlacement {
        length: u32,
        flags: u32,
        show_cmd: u32,
        min_position: Point,
        max_position: Point,
        normal_position: Rect,
    }

    #[link(name = "user32")]
    extern "system" {
        fn GetWindowPlacement(hwnd: *mut c_void, placement: *mut WindowPlacement) -> i32;
        fn SetWindowPlacement(hwnd: *mut c_void, placement: *const WindowPlacement) -> i32;
    }

    fn get(hwnd: *mut c_void) -> Option<WindowPlacement> {
        let mut placement = WindowPlacement {
            length: std::mem::size_of::<WindowPlacement>() as u32,
            flags: 0,
            show_cmd: 0,
            min_position: Point { x: 0, y: 0 },
            max_position: Point { x: 0, y: 0 },
            normal_position: Rect {
                left: 0,
                top: 0,
                right: 0,
                bottom: 0,
            },
        };
        // SAFETY: `placement` is a writable WINDOWPLACEMENT of the size the
        // call is told (`length`), alive for the whole call. A window handle
        // that is no longer valid makes the call fail (0); it is not
        // dereferenced on this side.
        let ok = unsafe { GetWindowPlacement(hwnd, &mut placement) };
        (ok != 0).then_some(placement)
    }

    /// The window's placement as Windows holds it right now.
    pub(super) fn read(hwnd: *mut c_void) -> Option<Saved> {
        let p = get(hwnd)?;
        let r = &p.normal_position;
        super::saved_from(p.show_cmd, p.flags, (r.left, r.top, r.right, r.bottom))
    }

    /// Put the window where `saved` says and SHOW it there, in one step.
    pub(super) fn place(hwnd: *mut c_void, saved: Saved) -> bool {
        // Start from the window's own placement: the minimised and maximised
        // positions in it are Windows' defaults, and stay that way.
        let Some(mut placement) = get(hwnd) else {
            return false;
        };
        placement.flags = 0;
        placement.show_cmd = if saved.maximized {
            SW_SHOWMAXIMIZED
        } else {
            SW_SHOWNORMAL
        };
        placement.normal_position = Rect {
            left: saved.left,
            top: saved.top,
            right: saved.right,
            bottom: saved.bottom,
        };
        // SAFETY: `placement` is a WINDOWPLACEMENT filled in by Windows a
        // moment ago, with three plain fields replaced; it is only read.
        unsafe { SetWindowPlacement(hwnd, &placement) != 0 }
    }
}

#[cfg(windows)]
const FILE: &str = "window-placement.json";

#[cfg(windows)]
fn state_file(app: &tauri::AppHandle) -> Option<std::path::PathBuf> {
    use tauri::Manager;
    app.path().app_config_dir().ok().map(|d| d.join(FILE))
}

/// The saved record, if there is one. A file that cannot be read or does not
/// parse is tried a few more times first: another program can hold it for a
/// moment (a virus scanner; a copy of this app that is just closing), and
/// giving up at once is how a perfectly good record became "none".
#[cfg(windows)]
fn load(app: &tauri::AppHandle) -> Option<Saved> {
    let path = state_file(app)?;
    for attempt in 0..5 {
        match std::fs::read_to_string(&path) {
            Ok(text) => {
                if let Some(saved) = parse(&text) {
                    return Some(saved);
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return None,
            Err(_) => {}
        }
        if attempt < 4 {
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
    }
    None
}

/// Write the record: to a file beside it, then renamed over it, so that a
/// reader finds the old record or the new one and never half of either.
/// One writer at a time, and nothing at all when the file already says so or
/// a newer reading has already been sent (`Written`).
#[cfg(windows)]
fn save(app: &tauri::AppHandle, saved: Saved, reading: u64) {
    use tauri::Manager;
    let state = app.state::<WindowState>();
    let mut written = state.written.lock().unwrap_or_else(|e| e.into_inner());
    if !written.wants(saved, reading) {
        return;
    }
    let Some(path) = state_file(app) else { return };
    let Ok(text) = serde_json::to_string(&saved) else {
        return;
    };
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    let beside = path.with_extension("tmp");
    if std::fs::write(&beside, text).is_ok() && std::fs::rename(&beside, &path).is_ok() {
        written.saved = Some(saved);
    }
}

/// On Windows: show a window that the config created hidden — the main one
/// where it was last closed. Call from `setup()` for every config window:
/// nothing else shows them. Elsewhere the config creates the window visible,
/// and this does nothing at all.
pub fn restore_and_show(window: &WebviewWindow) {
    #[cfg(windows)]
    {
        if window.label() == MAIN {
            use tauri::Manager;
            let app = window.app_handle();
            if let (Some(saved), Ok(hwnd)) = (load(app), window.hwnd()) {
                if os::place(hwnd.0, saved) {
                    let state = app.state::<WindowState>();
                    // Reading 0: what the file already holds, so nothing to send.
                    *state.seen.lock().unwrap_or_else(|e| e.into_inner()) = Some((saved, 0));
                    state.written.lock().unwrap_or_else(|e| e.into_inner()).saved = Some(saved);
                }
            }
        }
        // Always, and last. Where the placement above has already put the
        // window on screen this changes nothing a user can see, but it is what
        // tells tao the window is visible — without it, tao hides the window
        // again the next time any of its flags changes.
        let _ = window.show();
    }
    #[cfg(not(windows))]
    {
        let _ = window;
    }
}

/// Follow the main window: keep its placement as it moves and resizes, and
/// write it out when it loses focus or closes. Called for every window event;
/// anything not about the main window returns at once.
pub fn on_window_event(window: &Window, event: &WindowEvent) {
    #[cfg(windows)]
    {
        use std::sync::atomic::Ordering;
        use tauri::Manager;
        if window.label() != MAIN {
            return;
        }
        let state = window.state::<WindowState>();
        // Ask the window itself, and keep the answer for the moment it can no
        // longer give one. A full-screen window says nothing: its rectangle is
        // the screen, which is not where it goes back to.
        let look = || {
            if window.is_fullscreen().unwrap_or(false) {
                return None;
            }
            let saved = os::read(window.hwnd().ok()?.0)?;
            let reading = state.readings.fetch_add(1, Ordering::Relaxed) + 1;
            *state.seen.lock().unwrap_or_else(|e| e.into_inner()) = Some((saved, reading));
            Some((saved, reading))
        };
        // Off the main thread: a virus scanner can make even a 70-byte write
        // take a while.
        let save_later = |saved: Saved, reading: u64| {
            let app = window.app_handle().clone();
            std::thread::spawn(move || save(&app, saved, reading));
        };
        match event {
            // Going to the taskbar is a save point of its own: the focus event
            // for it is not delivered until the window comes back (it is the
            // webview's, and a minimised webview says nothing), and a window
            // can be ended while it sits there.
            WindowEvent::Moved(_) | WindowEvent::Resized(_) => {
                if let Some((saved, reading)) = look() {
                    if window.is_minimized().unwrap_or(false) {
                        save_later(saved, reading);
                    }
                }
            }
            // Losing focus is the one moment that comes before every other way
            // a window can end without a close request — logging off, the
            // updater's restart, a kill.
            WindowEvent::Focused(false) => {
                if let Some((saved, reading)) = look() {
                    save_later(saved, reading);
                }
            }
            // Inline, because the process may be gone before a thread would run.
            WindowEvent::CloseRequested { .. } => {
                if let Some((saved, reading)) = look() {
                    save(window.app_handle(), saved, reading);
                }
            }
            WindowEvent::Destroyed => {
                let last = *state.seen.lock().unwrap_or_else(|e| e.into_inner());
                if let Some((saved, reading)) = last {
                    save(window.app_handle(), saved, reading);
                }
            }
            _ => {}
        }
    }
    #[cfg(not(windows))]
    {
        let _ = (window, event);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const RECT: (i32, i32, i32, i32) = (-1315, 148, -199, 907);

    fn saved(maximized: bool) -> Saved {
        Saved {
            left: -1315,
            top: 148,
            right: -199,
            bottom: 907,
            maximized,
        }
    }

    #[test]
    fn a_normal_and_a_maximised_window_are_recorded_as_such() {
        assert_eq!(saved_from(SW_SHOWNORMAL, 0, RECT), Some(saved(false)));
        assert_eq!(saved_from(SW_SHOWMAXIMIZED, 0, RECT), Some(saved(true)));
    }

    // Closed from the taskbar while minimised: the record is what the window
    // would have restored to, never "minimised".
    #[test]
    fn a_minimised_window_is_recorded_as_what_it_restores_to() {
        assert_eq!(saved_from(SW_SHOWMINIMIZED, 0, RECT), Some(saved(false)));
        assert_eq!(
            saved_from(SW_SHOWMINIMIZED, WPF_RESTORETOMAXIMIZED, RECT),
            Some(saved(true))
        );
    }

    #[test]
    fn an_empty_rectangle_is_no_record() {
        assert_eq!(saved_from(SW_SHOWNORMAL, 0, (10, 10, 10, 500)), None);
        assert_eq!(saved_from(SW_SHOWNORMAL, 0, (10, 500, 900, 10)), None);
    }

    // Focus is lost (reading 1, written by a thread of its own), then the
    // window is moved and closed (reading 2, written inline). If the thread
    // reaches the lock last, it must not put the older placement back.
    #[test]
    fn an_older_reading_never_replaces_a_newer_one() {
        let mut file = Written::default();
        assert!(file.wants(saved(true), 2));
        file.saved = Some(saved(true));
        assert!(!file.wants(saved(false), 1));
        // The close's `Destroyed` sends the same reading again: nothing to do.
        assert!(!file.wants(saved(true), 2));
        // A newer reading that says what the file says writes nothing either…
        assert!(!file.wants(saved(true), 3));
        // …and one that says something else is written.
        assert!(file.wants(saved(false), 4));
    }

    #[test]
    fn the_record_survives_the_file() {
        for record in [saved(false), saved(true)] {
            let text = serde_json::to_string(&record).unwrap();
            assert_eq!(parse(&text), Some(record));
        }
    }

    // The file is read by whatever version runs next, and may be caught while
    // another program is writing it: anything but a whole record is "open as
    // configured", never a crash and never a window of no size.
    #[test]
    fn an_unreadable_file_is_no_record() {
        assert_eq!(parse(""), None);
        assert_eq!(parse("{\"left\":1,\"top\":2,\"rig"), None);
        // Another shape of record altogether: a position and a size.
        assert_eq!(
            parse("{\"x\":645,\"y\":142,\"width\":1100,\"height\":720,\"maximized\":true}"),
            None
        );
        assert_eq!(
            parse("{\"left\":5,\"top\":5,\"right\":5,\"bottom\":5,\"maximized\":false}"),
            None
        );
        // A field from a later version is ignored, not fatal.
        let later = "{\"left\":1,\"top\":2,\"right\":30,\"bottom\":40,\"maximized\":true,\"later\":5}";
        assert_eq!(
            parse(later),
            Some(Saved {
                left: 1,
                top: 2,
                right: 30,
                bottom: 40,
                maximized: true
            })
        );
    }

    // The struct is handed to Windows as raw memory: its layout is the contract.
    #[cfg(windows)]
    #[test]
    fn the_placement_struct_is_the_size_windows_expects() {
        assert_eq!(std::mem::size_of::<os::WindowPlacement>(), 44);
    }

    // `tauri.windows.conf.json` is merged over `tauri.conf.json` as a JSON Merge
    // Patch, which replaces the `windows` array whole — so it repeats the main
    // window's entry, and a setting changed in one file only would silently
    // stop applying on Windows. It is that entry made hidden, and it carries
    // nothing else. Runs on every platform: it only reads the two files.
    #[test]
    fn the_windows_config_is_the_main_window_made_hidden() {
        let read = |text: &str| serde_json::from_str::<serde_json::Value>(text).unwrap();
        let main = read(include_str!("../tauri.conf.json"));
        let windows = read(include_str!("../tauri.windows.conf.json"));

        let mut expected = main["app"]["windows"].clone();
        assert_eq!(expected.as_array().map(Vec::len), Some(1));
        // Everywhere else the window is visible from creation, as it always was.
        assert!(expected[0].get("visible").is_none());
        expected[0]["visible"] = serde_json::Value::Bool(false);

        assert_eq!(
            windows,
            serde_json::json!({ "app": { "windows": expected } })
        );
    }
}
